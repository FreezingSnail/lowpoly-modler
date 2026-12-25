import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import GifExportDialog, {
  GifEncodedPreviewMedia,
  GifGuideOverlay,
  type GifExportDialogSnapshot,
} from './GifExportDialog'
import {
  LatestGifRequest,
  GIF_DIRECTION_OPTIONS,
  GIF_EXPORT_FORMATS,
  GIF_VIEWPORT_ASPECT_LONG_SIDE,
  DEFAULT_GIF_EXPORT_FORMAT,
  DEFAULT_GIF_GUIDES,
  GIF_SAFE_AREA_INSET,
  GifDraftPreviewController,
  animationExportFileName,
  gifExportFormatFromFilename,
  gifExportFormatLabel,
  gifExportFormatOption,
  gifPreviewMimeType,
  canSaveGifEncodedPreview,
  clampGifPreviewSample,
  describeGifCaptureError,
  formatGifByteCount,
  formatGifNumber,
  formatGifSpeed,
  gifDimensionsForAspect,
  gifDialogReuseFromShotPlan,
  gifDisplayedSizeInfo,
  gifDurationText,
  gifEffectiveCadenceText,
  gifEncodeCanPublish,
  gifEncodedPreviewIsCurrent,
  gifEstimateCanPublish,
  gifEstimateSizeText,
  gifExactSizeText,
  gifGuideGeometry,
  gifWebmCapabilityStatus,
  gifWebmDimensionError,
  gifWebpCapabilityStatus,
  gifPlanSummary,
  gifPresetSelectionValue,
  gifPhaseMetricsForPublish,
  gifPhaseMetricsText,
  gifPreviewFrameLabel,
  gifPreviewSampleDelayMs,
  gifSettingsKey,
  gifSourceOptions,
  gifSourceValue,
  hexToRgbTuple,
  idleGifDraftPreviewState,
  initialGifSourceValue,
  nextGifPreviewSample,
  parseGifPresetSelection,
  parseGifSourceValue,
  resolveGifSourceSelection,
  rgbTupleToHex,
  swapGifDimensions,
  toggleGifGuide,
  type GifDialogShotPlanSettings,
  type GifDraftPixels,
  type GifDraftPreviewState,
  type GifDraftSession,
} from './gifDialogModel'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  GIF_EXPORT_PRESET_STORAGE_KEY,
  createGifPortablePresetSettings,
  deleteGifExportPreset,
  planGifExportPresetApply,
  readGifExportPresetLibrary,
  saveGifExportPreset,
  serializeGifExportPresetLibrary,
  type GifPresetStorage,
  type GifPortablePresetSettings,
} from './gifExportPresets'
import {
  DEFAULT_GIF_ALPHA_POLICY,
  DEFAULT_GIF_PALETTE_BUDGET,
  GIF_ALPHA_POLICIES,
  GIF_FPS_PRESETS,
  GIF_PALETTE_BUDGETS,
  GIF_SPEED_PRESETS,
  gifEffectiveFps,
  gifFrameStepForFps,
  gifFpsForFrameStep,
  planGifExport,
} from '../export/gifPlan'
import type {
  GifExportPhaseMetrics,
  GifSizeEstimate,
} from '../export/gifRenderer'
import type { WebpAnimationCapability } from '../export/webpAnimationEncoder'
import {
  WEBM_VIDEO_EXTENSION,
  WEBM_VIDEO_FALLBACK_MESSAGE,
  WEBM_VIDEO_MIME_TYPE,
  type WebmVideoCapability,
} from '../export/webmVideoEncoder'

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
  overrides: {
    activeClipId?: string | null
    presetStorage?: GifPresetStorage | null
    shotPlan?: GifDialogShotPlanSettings
    initialQueueCameraIds?: readonly string[]
    initialFormat?: 'gif' | 'apng' | 'webp' | 'webm'
    webpCapability?: WebpAnimationCapability
    webmCapability?: WebmVideoCapability
  } = {},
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
      ...(overrides.presetStorage === undefined
        ? {}
        : { presetStorage: overrides.presetStorage }),
      ...(overrides.shotPlan === undefined
        ? {}
        : { shotPlan: overrides.shotPlan }),
      ...(overrides.initialQueueCameraIds === undefined
        ? {}
        : { initialQueueCameraIds: overrides.initialQueueCameraIds }),
      ...(overrides.initialFormat === undefined
        ? {}
        : { initialFormat: overrides.initialFormat }),
      ...(overrides.webpCapability === undefined
        ? {}
        : { webpCapability: overrides.webpCapability }),
      ...(overrides.webmCapability === undefined
        ? {}
        : { webmCapability: overrides.webmCapability }),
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

  it('1.12 reflects authored fps in duration and cadence text', () => {
    const document = documentWith([{ ...loopingClip(), fps: 60, endFrame: 60 }])
    const plan = planGifExport(document, 'clip-walk')
    expect(plan.authoredFps).toBe(60)
    expect(plan.fps).toBe(60)
    expect(gifDurationText(plan)).toBe('1.00 s (60 frames at 60 fps)')
    expect(gifPlanSummary(plan)).toContain('1.00 s (60 frames at 60 fps)')
    expect(gifEffectiveCadenceText(1, 1, 60)).toBe('60 fps effective (60 fps sampled at 1×)')
    expect(gifEffectiveCadenceText(2, 2, 30)).toBe('30 fps effective (15 fps sampled at 2×)')
    const stepped = planGifExport(document, 'clip-walk', { frameStep: 2 })
    expect(gifDurationText(stepped)).toBe('1.00 s (30 frames at 60 fps)')
    const reuse = gifDialogReuseFromShotPlan({
      clipId: 'clip-walk', width: 512, height: 512,
      background: { kind: 'transparent' }, repeat: true,
      frameStep: 1, fps: 60, effectiveFps: 60,
      startFrame: 0, endFrame: 60, speed: 1, direction: 'forward',
      paletteBudget: 'high', paletteColors: 256, dither: false,
      alphaPolicy: 'binary', frameCount: 60, durationSeconds: 1,
      totalDelayCs: 100, filename: 'walk.gif', authoredFps: 60,
    })
    expect(reuse.durationText).toBe('1.00 s (60 frames at 60 fps)')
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

  it('formats FPS/frame-step cadence, speed and effective output cadence', () => {
    expect(GIF_FPS_PRESETS).toEqual([24, 12, 8, 6, 4, 3, 2, 1])
    expect(gifFrameStepForFps(12)).toBe(2)
    expect(gifFpsForFrameStep(4)).toBe(6)
    expect(gifEffectiveFps(1, 0.25)).toBeCloseTo(6, 12)
    expect(gifEffectiveFps(1, 2)).toBe(48)
    expect(GIF_SPEED_PRESETS).toContain(0.25)
    expect(GIF_SPEED_PRESETS).toContain(2)
    expect(formatGifNumber(1.5)).toBe('1.5')
    expect(formatGifNumber(1)).toBe('1')
    expect(formatGifSpeed(0.25)).toBe('0.25×')
    expect(formatGifSpeed(2)).toBe('2×')
    expect(gifEffectiveCadenceText(1, 2)).toContain('48 fps effective')
    expect(gifEffectiveCadenceText(4, 1)).toContain('6 fps effective')
    expect(GIF_DIRECTION_OPTIONS.map((option) => option.value)).toEqual([
      'forward',
      'reverse',
      'bounce',
    ])
  })

  it('includes range, fps, speed and direction in settings identity', () => {
    const base = {
      clipId: 'clip-walk',
      width: 512,
      height: 512,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 2,
    }
    // Omitted new fields keep the legacy key shape.
    expect(gifSettingsKey(base)).toBe('clip-walk|512|transparent|repeat|2')
    expect(
      gifSettingsKey({
        ...base,
        startFrame: 24,
        endFrame: 96,
        fps: 12,
        speed: 0.25,
        direction: 'reverse',
        source: 'viewport',
      }),
    ).toBe(
      'clip-walk|512|transparent|repeat|2|range:24-96|fps:12|speed:0.25|direction:reverse|source:viewport',
    )
    const bounce = gifSettingsKey({
      ...base,
      direction: 'bounce',
      speed: 2,
    })
    expect(bounce).not.toBe(gifSettingsKey(base))
    expect(bounce).toContain('speed:2')
    expect(bounce).toContain('direction:bounce')
  })

  it('summarizes trimmed range, direction and speed-scaled effective cadence', () => {
    const longClip: AnimationClip = {
      id: 'clip-walk',
      name: 'Walk Cycle',
      endFrame: 192,
      loop: true,
      tracks: [],
    }
    const document = documentWith([longClip])
    const plan = planGifExport(document, 'clip-walk', {
      startFrame: 24,
      endFrame: 96,
      frameStep: 2,
      fps: 12,
      speed: 2,
      direction: 'reverse',
      repeat: true,
    })
    expect(plan.frameCount).toBe(36)
    expect(plan.totalDelayCs).toBe(150)
    expect(plan.effectiveFps).toBe(24)
    expect(gifDurationText(plan)).toBe(
      '1.50 s (36 frames at 24 fps, 24 fps effective)',
    )
    const summary = gifPlanSummary(plan)
    expect(summary).toContain('frames 24–96')
    expect(summary).toContain('reverse')
    expect(summary).toContain('2× speed')
    expect(summary).toContain('24 fps effective')

    const bounce = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 4,
      direction: 'bounce',
      repeat: true,
    })
    expect(gifPlanSummary(bounce)).toContain('ping-pong')
    expect(gifPlanSummary(bounce)).toContain('24 fps effective')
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

describe('gif palette, dither, alpha policy and size estimate model', () => {
  it('formats phase and bounded-queue metrics for a fresh encoded run', () => {
    const metrics: GifExportPhaseMetrics = {
      paletteSamplingMs: 12.34,
      paletteBuildMs: 1.2,
      captureMs: 4.56,
      readbackMs: 7.89,
      frameEncodeMs: 30.5,
      encodeMs: 31.7,
      finishMs: 0.45,
      totalMs: 56.34,
      executor: 'worker',
      dominantPhase: 'encode',
      frameCount: 24,
      encodedFrames: 24,
      capturedFrames: 88,
      paletteSamples: 64,
      maxOutstandingFrames: 2,
      maxQueueDepth: 2,
      maxQueueBytes: 2 * 512 * 512 * 4,
      frameBytes: 512 * 512 * 4,
      transferredFrameBytes: 24 * 512 * 512 * 4,
    }
    const text = gifPhaseMetricsText(metrics)
    expect(text).toContain('palette 12.3 ms')
    expect(text).toContain('capture 4.6 ms')
    expect(text).toContain('readback 7.9 ms')
    expect(text).toContain('encode 31.7 ms')
    expect(text).toContain('finish 0.5 ms')
    expect(text).toContain('worker encoder')
    expect(text).toContain('max queue 2/2 (2,097,152 bytes)')
    expect(text).toContain('dominant encode')
    const mainText = gifPhaseMetricsText({
      ...metrics,
      executor: 'main',
      maxQueueDepth: 1,
      maxOutstandingFrames: 1,
    })
    expect(mainText).toContain('main encoder')
    expect(mainText).toContain('max queue 1/1')
    // Stale or aborted runs never publish their phase metrics.
    const current = { key: 'clip-walk|512|transparent|repeat|1' }
    expect(
      gifPhaseMetricsForPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: current.key,
        settingsKey: current.key,
        metrics,
      }),
    ).toEqual(metrics)
    for (const stale of [
      { aborted: true, tokenCurrent: true, encodedKey: current.key },
      { aborted: false, tokenCurrent: false, encodedKey: current.key },
      { aborted: false, tokenCurrent: true, encodedKey: 'old-key' },
    ]) {
      expect(
        gifPhaseMetricsForPublish({
          ...stale,
          settingsKey: current.key,
          metrics,
        }),
      ).toBeNull()
    }
  })

  it('includes palette budget, dithering and alpha policy in settings identity only when provided', () => {
    const base = {
      clipId: 'clip-walk',
      width: 512,
      height: 512,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
    }
    expect(gifSettingsKey(base)).toBe('clip-walk|512|transparent|repeat|1')
    expect(
      gifSettingsKey({
        ...base,
        paletteBudget: 'low',
        dither: true,
        alphaPolicy: 'binary',
      }),
    ).toBe(
      'clip-walk|512|transparent|repeat|1|palette:low|dither:ordered|alpha:binary',
    )
    expect(
      gifSettingsKey({
        ...base,
        paletteBudget: 'high',
        dither: false,
        alphaPolicy: 'composite',
      }),
    ).toBe(
      'clip-walk|512|transparent|repeat|1|palette:high|dither:off|alpha:composite',
    )
    expect(
      gifSettingsKey({
        ...base,
        paletteBudget: 'low',
        dither: true,
        alphaPolicy: 'binary',
      }),
    ).not.toBe(gifSettingsKey(base))
  })

  it('summarizes non-default palette, dithering and alpha policy while preserving legacy default copy', () => {
    const document = documentWith([loopingClip()])
    const legacy = planGifExport(document, 'clip-walk')
    expect(gifPlanSummary(legacy)).toBe(
      '512 × 512 px · 24 frames · 1.00 s (24 frames at 24 fps) · loops',
    )
    expect(GIF_PALETTE_BUDGETS.map((budget) => [budget.id, budget.colors])).toEqual([
      ['low', 32],
      ['high', 256],
    ])
    expect(DEFAULT_GIF_PALETTE_BUDGET).toBe('high')
    expect(DEFAULT_GIF_ALPHA_POLICY).toBe('binary')
    expect(GIF_ALPHA_POLICIES.map((policy) => policy.id)).toEqual([
      'binary',
      'composite',
    ])

    const tuned = planGifExport(document, 'clip-walk', {
      paletteBudget: 'low',
      dither: true,
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    const summary = gifPlanSummary(tuned)
    expect(summary).toContain('palette low (32 colors)')
    expect(summary).toContain('ordered dither')
    expect(summary).toContain('composite alpha')
  })

  it('labels approximate estimates honestly, distinguishes raw working bytes and replaces with exact bytes', () => {
    expect(formatGifByteCount(0)).toBe('0 bytes')
    expect(formatGifByteCount(1)).toBe('1 byte')
    expect(formatGifByteCount(1234567)).toBe('1,234,567 bytes')

    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk', { width: 16, height: 16 })
    const estimate: GifSizeEstimate = {
      bytes: 4321,
      headerBytes: 100,
      trailerBytes: 1,
      sampledFrameBytes: 80,
      sampledFrames: 8,
      totalFrames: 24,
      approximate: true,
    }
    const approximateText = gifEstimateSizeText(estimate, plan)
    expect(approximateText).toContain('Approximate GIF size: ~4,321 bytes')
    expect(approximateText).toContain('estimated from 8 of 24 compressed frames')
    expect(approximateText).toContain('101 bytes header/overhead')
    expect(approximateText).toContain(
      `raw working RGBA: ${formatGifByteCount(plan.estimatedRgbaBytes)}`,
    )

    const exactText = gifExactSizeText(4096, plan)
    expect(exactText).toContain('Exact encoded GIF size: 4,096 bytes')
    expect(exactText).not.toContain('Approximate')

    const key = 'clip-walk|16|transparent|repeat|1'
    const rawOnly = gifDisplayedSizeInfo({
      plan,
      settingsKey: key,
      preview: null,
      estimate: null,
    })
    expect(rawOnly.kind).toBe('raw-only')
    expect(rawOnly.text).toContain('Approximate GIF size pending')
    expect(rawOnly.text).toContain('raw working RGBA')

    const approx = gifDisplayedSizeInfo({
      plan,
      settingsKey: key,
      preview: null,
      estimate: { key, estimate },
    })
    expect(approx.kind).toBe('estimate')
    expect(approx.bytes).toBe(4321)

    const staleEstimate = gifDisplayedSizeInfo({
      plan,
      settingsKey: key,
      preview: null,
      estimate: { key: 'old-key', estimate },
    })
    expect(staleEstimate.kind).toBe('raw-only')

    const exact = gifDisplayedSizeInfo({
      plan,
      settingsKey: key,
      preview: { key, bytes: new Uint8Array(4096) },
      estimate: { key, estimate },
    })
    expect(exact.kind).toBe('exact')
    expect(exact.bytes).toBe(4096)
    expect(exact.text).toContain('Exact encoded GIF size: 4,096 bytes')
    expect(exact.text).not.toContain('Approximate')

    const stalePreview = gifDisplayedSizeInfo({
      plan,
      settingsKey: key,
      preview: { key: 'old-key', bytes: new Uint8Array(10) },
      estimate: { key, estimate },
    })
    expect(stalePreview.kind).toBe('estimate')

    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: true,
        estimateKey: key,
        settingsKey: key,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(true)
    expect(
      gifEstimateCanPublish({
        aborted: true,
        tokenCurrent: true,
        estimateKey: key,
        settingsKey: key,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(false)
    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: false,
        estimateKey: key,
        settingsKey: key,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(false)
    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: true,
        estimateKey: 'old-key',
        settingsKey: key,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(false)
    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: true,
        estimateKey: key,
        settingsKey: key,
        hasFreshEncodedPreview: true,
      }),
    ).toBe(false)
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
    expect(initialGifSourceValue(true, 'camera-output')).toBe('camera:camera-output')
    expect(initialGifSourceValue(false, 'camera-output')).toBe('camera:camera-output')
    expect(initialGifSourceValue(true, null)).toBe('viewport')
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

  it('applies a returned shot plan and shows equivalent composition and duration', () => {
    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk', {
      width: 96,
      height: 96,
      background: { kind: 'solid', color: [12, 34, 56] },
      repeat: false,
      frameStep: 2,
      fps: 12,
      startFrame: 2,
      endFrame: 22,
      speed: 1.5,
      direction: 'reverse',
      paletteBudget: 'low',
      dither: true,
      alphaPolicy: 'composite',
    })
    const settings: GifDialogShotPlanSettings = {
      clipId: plan.clipId,
      width: plan.width,
      height: plan.height,
      background: plan.background,
      repeat: plan.repeat,
      frameStep: plan.frameStep,
      fps: plan.fps,
      effectiveFps: plan.effectiveFps,
      startFrame: plan.startFrame,
      endFrame: plan.endFrame,
      speed: plan.speed,
      direction: plan.direction,
      paletteBudget: plan.paletteBudget,
      paletteColors: plan.paletteColors,
      dither: plan.dither,
      alphaPolicy: plan.alphaPolicy,
      frameCount: plan.frameCount,
      durationSeconds: plan.durationSeconds,
      totalDelayCs: plan.totalDelayCs,
      filename: plan.filename,
    }
    const reuse = gifDialogReuseFromShotPlan(settings)
    const markup = renderDialog(snapshotFor(document), { shotPlan: settings })

    expect(markup).toContain('data-gif-shot-plan-reuse=""')
    expect(markup).toContain(`Reused shot plan: ${reuse.compositionText}`)
    expect(reuse.durationText).toContain(
      `${plan.durationSeconds.toFixed(2)} s`,
    )
    // The dialog replans the consumed settings to the same normalized plan
    // summary (composition, frames, duration, cadence and options).
    expect(markup).toContain(gifPlanSummary(plan))
    expect(markup).toMatch(/data-gif-width=""[^>]*value="96"/)
    expect(markup).toMatch(/data-gif-height=""[^>]*value="96"/)
    expect(markup).toMatch(/data-gif-start-frame=""[^>]*value="2"/)
    expect(markup).toMatch(/data-gif-end-frame=""[^>]*value="22"/)
    expect(markup).toMatch(/value="2"[^>]*selected[^>]*>Every 2th frame/)
    expect(markup).toMatch(/value="1\.5"[^>]*selected[^>]*>1\.5×/)
    expect(markup).toMatch(/value="reverse"[^>]*selected[^>]*>Reverse/)
    expect(markup).toMatch(/data-gif-background-solid=""[^>]*checked/)
    expect(markup).toMatch(/data-gif-background-color=""[^>]*value="#0c2238"/)
    expect(markup).toMatch(/value="low"[^>]*selected[^>]*>Low · 32 colors/)
    expect(markup).toMatch(/data-gif-dither=""[^>]*checked/)
    expect(markup).not.toMatch(/data-gif-repeat=""[^>]*checked/)
    expect(markup).toContain('value="clip-walk" selected')
  })

  it('offers range, FPS/frame-step, speed, direction and effective cadence controls', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-range=""')
    expect(markup).toContain('data-gif-start-frame=""')
    expect(markup).toContain('data-gif-end-frame=""')
    expect(markup).toMatch(/data-gif-start-frame=""[^>]*value="0"/)
    expect(markup).toMatch(/data-gif-end-frame=""[^>]*value="24"/)
    expect(markup).toContain('Every frame · 24 fps')
    expect(markup).toContain('data-gif-effective-cadence=""')
    expect(markup).toContain('24 fps effective')
    expect(markup).toContain('data-gif-speed=""')
    expect(markup).toMatch(/value="1"[^>]*selected[^>]*>1×/)
    expect(markup).toContain('0.25×')
    expect(markup).toContain('2×')
    expect(markup).toContain('data-gif-direction=""')
    expect(markup).toMatch(/value="forward"[^>]*selected[^>]*>Forward/)
    expect(markup).toContain('Reverse')
    expect(markup).toContain('Ping-pong')
    expect(markup).toContain('Loop samples [start, end)')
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

  it('renders the clean scrub controls and UI-only guide toggles', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(
      snapshotFor(document, { viewport: VIEWPORT_POSE }),
    )
    expect(markup).toContain('data-gif-scrubber=""')
    expect(markup).toContain('data-gif-play-toggle=""')
    expect(markup).toContain('data-gif-scrubber-range=""')
    expect(markup).toContain('data-gif-scrubber-label=""')
    expect(markup).toContain('Source frame 0 · sample 1 of 24')
    expect(markup).toContain('data-gif-source-frame="0"')
    expect(markup).toContain('data-gif-guides=""')
    expect(markup).toContain('data-gif-guides-thirds=""')
    expect(markup).toContain('data-gif-guides-safe=""')
    expect(markup).toMatch(/data-gif-guides-thirds=""[^>]*checked/)
    expect(markup).not.toMatch(/data-gif-guides-safe=""[^>]*checked/)
    expect(markup).toContain('Overlay only')
    // No capture has run during SSR: encoded/draft preview elements absent.
    expect(markup).not.toContain('data-gif-preview=""')
    expect(markup).not.toContain('data-gif-draft-preview=""')
    expect(markup).not.toContain('data-gif-guide-overlay=""')
  })

  it('offers palette budget, ordered dithering, alpha policy and a labeled size estimate area', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-palette=""')
    expect(markup).toMatch(/value="high"[^>]*selected[^>]*>High · 256 colors/)
    expect(markup).toContain('Low · 32 colors')
    expect(markup).toContain('data-gif-dither=""')
    expect(markup).not.toMatch(/data-gif-dither=""[^>]*checked/)
    expect(markup).toContain('Ordered dithering')
    expect(markup).toContain('separate from authored lighting grain')
    expect(markup).toContain('data-gif-alpha-policy=""')
    expect(markup).toMatch(
      /data-gif-alpha-policy=""[^>]*>[\s\S]*?value="binary"[^>]*selected/,
    )
    expect(markup).toContain('Composite onto solid color')
    expect(markup).toContain('data-gif-size=""')
    expect(markup).toContain('data-gif-size-kind="raw-only"')
    expect(markup).toContain('Approximate GIF size pending')
    expect(markup).toContain('raw working RGBA')
    // Estimate is absent on initial SSR: no exact encoded preview yet.
    expect(markup).not.toContain('data-gif-preview=""')
  })
})

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushTasks = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

describe('gif clean scrub preview model', () => {
  it('clamps scrub samples, advances playback by schedule and labels source frames', () => {
    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk')
    expect(clampGifPreviewSample(-3, 24)).toBe(0)
    expect(clampGifPreviewSample(99, 24)).toBe(23)
    expect(clampGifPreviewSample(Number.NaN, 24)).toBe(0)
    expect(clampGifPreviewSample(2, 0)).toBe(0)
    expect(nextGifPreviewSample(0, 24, true)).toBe(1)
    expect(nextGifPreviewSample(23, 24, true)).toBe(0)
    expect(nextGifPreviewSample(23, 24, false)).toBe(23)
    expect(nextGifPreviewSample(4, 5, false)).toBe(4)
    expect(nextGifPreviewSample(0, 0, true)).toBe(0)
    expect(gifPreviewFrameLabel(0, plan)).toBe(
      'Source frame 0 · sample 1 of 24',
    )
    expect(gifPreviewFrameLabel(23, plan)).toBe(
      'Source frame 23 · sample 24 of 24',
    )
    expect(gifPreviewFrameLabel(999, plan)).toBe(
      'Source frame 23 · sample 24 of 24',
    )
    expect(gifPreviewSampleDelayMs(plan, 0)).toBe(40)
    expect(gifPreviewSampleDelayMs({ delaysCs: [] }, 0)).toBe(0)

    const stepped = planGifExport(document, 'clip-walk', { frameStep: 4 })
    expect(gifPreviewFrameLabel(2, stepped)).toBe(
      'Source frame 8 · sample 3 of 6',
    )
  })

  it('derives thirds and safe-area guide geometry and toggles without touching settings identity', () => {
    const geometry = gifGuideGeometry()
    expect(geometry.thirds).toHaveLength(4)
    expect(geometry.thirds[0].x1).toBeCloseTo(1 / 3, 12)
    expect(geometry.thirds[0].y1).toBe(0)
    expect(geometry.thirds[0].x2).toBeCloseTo(1 / 3, 12)
    expect(geometry.thirds[0].y2).toBe(1)
    expect(geometry.thirds[1].x1).toBeCloseTo(2 / 3, 12)
    expect(geometry.thirds[2].y1).toBeCloseTo(1 / 3, 12)
    expect(geometry.thirds[3].y1).toBeCloseTo(2 / 3, 12)
    expect(GIF_SAFE_AREA_INSET).toBe(0.05)
    expect(geometry.safe).toEqual({
      x: 0.05,
      y: 0.05,
      width: 0.9,
      height: 0.9,
    })

    expect(DEFAULT_GIF_GUIDES).toEqual({ thirds: true, safe: false })
    const thirdsOff = toggleGifGuide(DEFAULT_GIF_GUIDES, 'thirds')
    expect(thirdsOff).toEqual({ thirds: false, safe: false })
    const bothOn = toggleGifGuide(thirdsOff, 'safe')
    expect(bothOn).toEqual({ thirds: false, safe: true })
    expect(toggleGifGuide(bothOn, 'safe', false)).toEqual({
      thirds: false,
      safe: false,
    })

    // Guides are UI-only: the capture settings/preview identity is unchanged.
    const base = {
      clipId: 'clip-walk',
      width: 540,
      height: 960,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
      source: 'viewport',
    }
    const key = gifSettingsKey(base)
    expect(gifSettingsKey(base)).toBe(key)

    const thirdsOnly = renderToStaticMarkup(
      createElement(GifGuideOverlay, {
        guides: { thirds: true, safe: false },
      }),
    )
    expect(thirdsOnly).toContain('data-gif-guide-overlay=""')
    expect(thirdsOnly).toContain('data-gif-guide="thirds"')
    expect(thirdsOnly).not.toContain('data-gif-guide="safe"')
    expect(thirdsOnly).not.toContain('<img')
    const both = renderToStaticMarkup(
      createElement(GifGuideOverlay, { guides: { thirds: true, safe: true } }),
    )
    expect(both).toContain('data-gif-guide="safe"')
    expect(both).toContain('x="5"')
    expect(both).toContain('width="90"')
    expect((both.match(/data-gif-guide="thirds"/g) ?? []).length).toBe(4)
    expect(
      renderToStaticMarkup(
        createElement(GifGuideOverlay, {
          guides: { thirds: false, safe: false },
        }),
      ),
    ).toBe('')
  })

  it('keeps Save tied to fresh encoded bytes and rejects stale/aborted publishes', () => {
    const current = { key: 'clip|540x960|transparent|repeat|1|source:viewport' }
    expect(gifEncodedPreviewIsCurrent(current, current.key)).toBe(true)
    expect(gifEncodedPreviewIsCurrent(null, current.key)).toBe(false)
    expect(gifEncodedPreviewIsCurrent(current, 'other')).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: current,
        settingsKey: current.key,
        running: false,
        saving: false,
      }),
    ).toBe(true)
    expect(
      canSaveGifEncodedPreview({
        preview: null,
        settingsKey: current.key,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: current,
        settingsKey: current.key,
        running: true,
        saving: false,
      }),
    ).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: current,
        settingsKey: current.key,
        running: false,
        saving: true,
      }),
    ).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: { key: 'old-key' },
        settingsKey: current.key,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: current.key,
        settingsKey: current.key,
      }),
    ).toBe(true)
    expect(
      gifEncodeCanPublish({
        aborted: true,
        tokenCurrent: true,
        encodedKey: current.key,
        settingsKey: current.key,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: false,
        encodedKey: current.key,
        settingsKey: current.key,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: 'old-key',
        settingsKey: current.key,
      }),
    ).toBe(false)
  })

  it('coalesces rapid scrubs into one active capture and latest pending sample with URL revocation', async () => {
    const captureCalls: number[] = []
    const activeSignals: AbortSignal[] = []
    const firstGate = deferred<Uint8Array>()
    let inFlight = 0
    let maxInFlight = 0
    const disposed = vi.fn()
    const session: GifDraftSession = {
      captureFrame: async (frame) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        captureCalls.push(frame)
        try {
          if (frame === 0) {
            return await firstGate.promise
          }
          return new Uint8Array([frame, 7])
        } finally {
          inFlight -= 1
        }
      },
      dispose: disposed,
    }
    const pixels: GifDraftPixels[] = []
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlCounter = 0
    const states: GifDraftPreviewState[] = []
    const controller = new GifDraftPreviewController({
      createUrl: (value) => {
        pixels.push(value)
        const url = `blob:draft-${(urlCounter += 1)}`
        createdUrls.push(url)
        return url
      },
      revokeUrl: (url) => revokedUrls.push(url),
      onState: (state) => states.push(state),
    })
    let openCalls = 0
    controller.configure({
      settingsKey: 'key-portrait',
      width: 54,
      height: 96,
      sampleFrames: [0, 24, 48, 72, 96],
      openSession: async (signal) => {
        openCalls += 1
        activeSignals.push(signal)
        return session
      },
    })

    controller.requestSample(0)
    controller.requestSample(1)
    controller.requestSample(2)
    controller.requestSample(3)
    controller.requestSample(4)
    await flushTasks()
    expect(openCalls).toBe(1)
    expect(captureCalls).toEqual([0])
    const midState = controller.currentState
    expect(midState.activeSampleIndex).toBe(0)
    expect(midState.pendingSampleIndex).toBe(4)
    expect(midState.status).toBe('loading')

    firstGate.resolve(new Uint8Array([0, 6]))
    await controller.whenIdle()
    expect(captureCalls).toEqual([0, 96])
    expect(maxInFlight).toBe(1)
    expect(pixels.map((value) => [value.width, value.height])).toEqual([
      [54, 96],
      [54, 96],
    ])
    expect(pixels[1].rgba).toEqual(new Uint8Array([96, 7]))
    expect(createdUrls).toEqual(['blob:draft-1', 'blob:draft-2'])
    expect(revokedUrls).toEqual(['blob:draft-1'])
    expect(disposed).not.toHaveBeenCalled()
    expect(states.at(-1)).toMatchObject({
      status: 'ready',
      key: 'key-portrait',
      sampleIndex: 4,
      sourceFrame: 96,
      url: 'blob:draft-2',
      error: null,
    })

    // Repeating the already displayed sample does not recapture or re-open.
    controller.requestSample(4)
    await controller.whenIdle()
    expect(captureCalls).toEqual([0, 96])
    expect(openCalls).toBe(1)

    // Dragging back to the active sample cancels the pending intermediate.
    const secondGate = deferred<Uint8Array>()
    let gateFrame = -1
    session.captureFrame = async (frame) => {
      captureCalls.push(frame)
      if (frame === 24) {
        gateFrame = frame
        return await secondGate.promise
      }
      return new Uint8Array([frame, 7])
    }
    controller.requestSample(1)
    await flushTasks()
    controller.requestSample(3)
    controller.requestSample(1)
    expect(gateFrame).toBe(24)
    secondGate.resolve(new Uint8Array([24, 7]))
    await controller.whenIdle()
    expect(captureCalls).toEqual([0, 96, 24])
    expect(controller.currentState.sourceFrame).toBe(24)

    controller.dispose()
    expect(disposed).toHaveBeenCalledTimes(1)
    expect(revokedUrls).toContain('blob:draft-3')
    expect(controller.currentState).toEqual(idleGifDraftPreviewState())
    expect(activeSignals[0].aborted).toBe(true)
    // dispose is idempotent and suppresses later work.
    controller.dispose()
    expect(disposed).toHaveBeenCalledTimes(1)
    controller.requestSample(0)
    await flushTasks()
    expect(captureCalls).toEqual([0, 96, 24])
  })

  it('cancels active/pending work, aborts, revokes URLs and disposes sessions on reset', async () => {
    const gate = deferred<Uint8Array>()
    const signals: AbortSignal[] = []
    let captures = 0
    const firstDispose = vi.fn()
    const secondDispose = vi.fn()
    let sessionCount = 0
    const revoked: string[] = []
    let urlCounter = 0
    const controller = new GifDraftPreviewController({
      createUrl: () => `blob:${(urlCounter += 1)}`,
      revokeUrl: (url) => revoked.push(url),
    })
    const context = {
      settingsKey: 'key-a',
      width: 10,
      height: 20,
      sampleFrames: [0, 1, 2],
      openSession: async (signal: AbortSignal) => {
        signals.push(signal)
        sessionCount += 1
        const dispose = sessionCount === 1 ? firstDispose : secondDispose
        return {
          captureFrame: async () => {
            captures += 1
            return await gate.promise
          },
          dispose,
        }
      },
    }
    controller.configure(context)
    controller.requestSample(0)
    await flushTasks()
    expect(captures).toBe(1)
    controller.requestSample(2)
    controller.reset()
    expect(signals[0].aborted).toBe(true)
    expect(firstDispose).toHaveBeenCalledTimes(1)
    expect(controller.currentState).toEqual(idleGifDraftPreviewState())
    gate.resolve(new Uint8Array([9]))
    await flushTasks()
    expect(urlCounter).toBe(0)
    expect(revoked).toEqual([])

    // A fresh request after reset opens a new session at the same context.
    const secondGate = deferred<Uint8Array>()
    sessionCount = 1
    Object.defineProperty(context, 'openSession', {
      value: async (signal: AbortSignal) => {
        signals.push(signal)
        sessionCount += 1
        return {
          captureFrame: async () => await secondGate.promise,
          dispose: secondDispose,
        } satisfies GifDraftSession
      },
    })
    controller.requestSample(1)
    await flushTasks()
    secondGate.resolve(new Uint8Array([3]))
    await controller.whenIdle()
    expect(revoked).toEqual([])
    expect(controller.currentState.url).toBe('blob:1')
    controller.reset()
    expect(secondDispose).toHaveBeenCalledTimes(1)
    expect(revoked).toEqual(['blob:1'])
  })

  it('aborts stale work and disposes late-opened sessions on project replacement', async () => {
    const oldOpen = deferred<GifDraftSession>()
    const newOpen = deferred<GifDraftSession>()
    const oldSessionDispose = vi.fn()
    const newSessionDispose = vi.fn()
    const revoked: string[] = []
    const errors: Array<string | null> = []
    let urlCounter = 0
    const controller = new GifDraftPreviewController({
      createUrl: () => `blob:${(urlCounter += 1)}`,
      revokeUrl: (url) => revoked.push(url),
      describeError: (error) => {
        errors.push(String(error))
        return null
      },
    })
    const signals: AbortSignal[] = []
    controller.configure({
      settingsKey: 'project-a',
      width: 8,
      height: 8,
      sampleFrames: [0, 1],
      openSession: (signal) => {
        signals.push(signal)
        return oldOpen.promise
      },
    })
    controller.requestSample(1)
    await flushTasks()
    expect(signals).toHaveLength(1)

    // Project replacement: freeze a new context while the old open is pending.
    controller.configure({
      settingsKey: 'project-b',
      width: 12,
      height: 14,
      sampleFrames: [0, 1],
      openSession: (signal) => {
        signals.push(signal)
        return newOpen.promise
      },
    })
    expect(signals[0].aborted).toBe(true)
    oldOpen.resolve({
      captureFrame: vi.fn(() => new Uint8Array([1])),
      dispose: oldSessionDispose,
    })
    await flushTasks()
    expect(oldSessionDispose).toHaveBeenCalledTimes(1)
    expect(urlCounter).toBe(0)

    controller.requestSample(0)
    await flushTasks()
    newOpen.resolve({
      captureFrame: () => new Uint8Array([2]),
      dispose: newSessionDispose,
    })
    await controller.whenIdle()
    expect(controller.currentState).toMatchObject({
      status: 'ready',
      key: 'project-b',
      width: 12,
      height: 14,
      url: 'blob:1',
    })
    expect(errors).toEqual([])
    controller.dispose()
    expect(newSessionDispose).toHaveBeenCalledTimes(1)
    expect(revoked).toEqual(['blob:1'])
  })

  it('reports draft capture errors without leaking URLs and retries on the next scrub', async () => {
    const disposed = vi.fn()
    const revoked: string[] = []
    let fail = true
    const controller = new GifDraftPreviewController({
      createUrl: () => 'blob:ok',
      revokeUrl: (url) => revoked.push(url),
    })
    controller.configure({
      settingsKey: 'key-error',
      width: 4,
      height: 4,
      sampleFrames: [0, 1],
      openSession: async () => ({
        captureFrame: () => {
          if (fail) {
            fail = false
            throw new Error('draft render failed')
          }
          return new Uint8Array([5])
        },
        dispose: disposed,
      }),
    })
    controller.requestSample(0)
    await controller.whenIdle()
    expect(controller.currentState).toMatchObject({
      status: 'error',
      error: 'draft render failed',
      url: null,
    })
    expect(revoked).toEqual([])
    controller.requestSample(1)
    await controller.whenIdle()
    expect(controller.currentState).toMatchObject({
      status: 'ready',
      sampleIndex: 1,
      sourceFrame: 1,
      url: 'blob:ok',
      error: null,
    })
    controller.dispose()
    expect(revoked).toEqual(['blob:ok'])
    expect(disposed).toHaveBeenCalledTimes(1)
  })
})

function presetMemoryStorage(initial: string | null = null): {
  readonly storage: GifPresetStorage
  raw(): string | null
} {
  let value = initial
  return {
    storage: {
      getItem: (key) =>
        key === GIF_EXPORT_PRESET_STORAGE_KEY ? value : null,
      setItem: (key, next) => {
        if (key !== GIF_EXPORT_PRESET_STORAGE_KEY) {
          throw new Error(`unexpected key ${key}`)
        }
        value = next
      },
      removeItem: (key) => {
        if (key === GIF_EXPORT_PRESET_STORAGE_KEY) value = null
      },
    },
    raw: () => value,
  }
}

function presetProject(options: {
  readonly name: string
  readonly clips: AnimationClip[]
  readonly cameras?: NonNullable<ProjectDocument['cameras']>
  readonly outputCameraId?: string
}): ProjectDocument {
  return createProject({
    name: options.name,
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips: options.clips,
    ...(options.cameras === undefined ? {} : { cameras: options.cameras }),
    ...(options.outputCameraId === undefined
      ? {}
      : { presentation: { outputCameraId: options.outputCameraId } }),
  })
}

const PORTABLE_PORTRAIT_LOOP: GifPortablePresetSettings = {
  width: 540,
  height: 960,
  background: { kind: 'transparent' },
  alphaPolicy: 'binary',
  frameStep: 2,
  speed: 0.5,
  direction: 'bounce',
  repeat: true,
  range: { kind: 'clip' },
  paletteBudget: 'low',
  dither: true,
  source: { kind: 'camera' },
}

function deepFreezePreset<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreezePreset(child)
    }
  }
  return value
}

describe('gif dialog portable export presets', () => {
  it('renders named preset controls and saved options beside the GIF settings', () => {
    const memory = presetMemoryStorage()
    expect(
      saveGifExportPreset(memory.storage, {
        name: 'Portrait Loop',
        settings: PORTABLE_PORTRAIT_LOOP,
      }).ok,
    ).toBe(true)
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document), {
      presetStorage: memory.storage,
    })
    expect(markup).toContain('data-gif-presets=""')
    expect(markup).toContain('Export presets')
    expect(markup).toContain('data-gif-preset-select=""')
    expect(markup).toContain('value="Portrait Loop"')
    expect(markup).toContain('data-gif-preset-name=""')
    expect(markup).toContain('data-gif-preset-apply=""')
    expect(markup).toContain('data-gif-preset-save=""')
    expect(markup).toContain('data-gif-preset-delete=""')
    expect(markup).toContain('Save preset')
    expect(markup).toContain('Apply preset')
    expect(markup).toContain('Delete preset')
    expect(markup).toContain('Portable settings only')
    expect(markup).toContain('Camera, sequence and')
    expect(markup).toContain('credentials are never stored')
    expect(markup).not.toContain('data-gif-preset-storage-warning=""')
    expect(markup).not.toMatch(/data-gif-preset-save=""[^>]*disabled/)
  })

  it('reports unavailable storage and future settings in the dialog', () => {
    const document = documentWith([loopingClip()])
    const unavailable = renderDialog(snapshotFor(document), {
      presetStorage: null,
    })
    expect(unavailable).toContain('data-gif-preset-storage-warning=""')
    expect(unavailable).toContain('storage is unavailable')
    expect(unavailable).toMatch(/data-gif-preset-save=""[^>]*disabled/)
    expect(unavailable).toContain('No saved presets')

    const futureMemory = presetMemoryStorage(
      JSON.stringify({ version: 2, presets: [] }),
    )
    const future = renderDialog(snapshotFor(document), {
      presetStorage: futureMemory.storage,
    })
    expect(future).toContain('data-gif-preset-storage-warning=""')
    expect(future).toContain('newer format version (2)')
    expect(future).toMatch(/data-gif-preset-save=""[^>]*disabled/)

    const malformedMemory = presetMemoryStorage('{not json')
    const malformed = renderDialog(snapshotFor(document), {
      presetStorage: malformedMemory.storage,
    })
    expect(malformed).toContain('data-gif-preset-storage-warning=""')
    expect(malformed).toContain('malformed')
    expect(malformed).not.toMatch(/data-gif-preset-save=""[^>]*disabled/)

    expect(
      readGifExportPresetLibrary(presetMemoryStorage().storage).presets,
    ).toEqual([])
  })

  it('round-trips a portrait looping preset into another project through validated controls', () => {
    const projectA = presetProject({
      name: 'Project A',
      clips: [{ ...loopingClip(), id: 'clip-long', endFrame: 192 }],
      cameras: [
        {
          id: 'camera-a',
          name: 'Camera A',
          position: { x: 1, y: 2, z: 7 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      outputCameraId: 'camera-a',
    })
    const captured = createGifPortablePresetSettings({
      width: 540,
      height: 960,
      background: { kind: 'transparent' },
      alphaPolicy: 'binary',
      frameStep: 2,
      speed: 0.5,
      direction: 'bounce',
      repeat: true,
      clip: projectA.clips[0],
      startFrame: 0,
      endFrame: 192,
      paletteBudget: 'low',
      dither: true,
      sourceValue: 'camera:camera-a',
      cameras: projectA.cameras,
    })
    const memory = presetMemoryStorage()
    expect(
      saveGifExportPreset(memory.storage, {
        name: 'Portrait Loop',
        settings: captured,
      }).ok,
    ).toBe(true)
    const loaded = readGifExportPresetLibrary(memory.storage).presets[0]

    const projectB = presetProject({
      name: 'Project B',
      clips: [{ ...loopingClip(), id: 'clip-short', endFrame: 24, loop: false }],
      cameras: [
        {
          id: 'camera-b',
          name: 'Camera B',
          position: { x: -2, y: 1, z: 9 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      outputCameraId: 'camera-b',
    })
    const snapshot = snapshotFor(projectB, {
      revision: 7,
      activeClipId: 'clip-short',
      viewport: { ...VIEWPORT_POSE, aspect: 9 / 16 },
    })
    const frozen = deepFreezePreset(projectB)
    const before = JSON.stringify(frozen)
    const result = planGifExportPresetApply({
      preset: loaded,
      document: snapshot.document,
      clipId: snapshot.activeClipId!,
      hiddenPartIds: snapshot.hiddenPartIds,
      viewport: snapshot.viewport ?? null,
      currentSourceValue: initialGifSourceValue(true, 'camera-b'),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.form).toMatchObject({
      sourceValue: 'camera:camera-b',
      widthText: '540',
      heightText: '960',
      backgroundKind: 'transparent',
      frameStep: 2,
      startFrameText: '0',
      endFrameText: '24',
      speed: 0.5,
      direction: 'bounce',
      repeat: true,
      paletteBudget: 'low',
      dither: true,
      customMode: false,
    })
    expect(result.plan.width).toBe(540)
    expect(result.plan.height).toBe(960)
    expect(result.plan.repeat).toBe(true)
    expect(result.plan.frameStep).toBe(2)
    expect(result.plan.speed).toBe(0.5)
    expect(result.plan.direction).toBe('bounce')
    expect(result.plan.endFrame).toBe(24)
    expect(result.explanations.join(' ')).toContain('output camera "Camera B"')

    // Preview supersession and no project revision/document impact.
    const previousKey = 'clip-short|512|transparent|once|1'
    expect(previousKey).not.toBe(result.settingsKey)
    expect(gifEncodedPreviewIsCurrent({ key: previousKey }, result.settingsKey)).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: { key: previousKey },
        settingsKey: result.settingsKey,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: true,
        estimateKey: previousKey,
        settingsKey: result.settingsKey,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(false)
    expect(
      gifEstimateCanPublish({
        aborted: false,
        tokenCurrent: true,
        estimateKey: result.settingsKey,
        settingsKey: result.settingsKey,
        hasFreshEncodedPreview: false,
      }),
    ).toBe(true)
    expect(snapshot.revision).toBe(7)
    expect(JSON.stringify(projectB)).toBe(before)
    expect(projectB.clips).toHaveLength(1)
    expect(projectB.clips[0].tracks).toEqual([])
  })

  it('handles conflicting names, delete, shorter clips and missing cameras without form replacement', () => {
    const memory = presetMemoryStorage()
    expect(
      saveGifExportPreset(memory.storage, {
        name: 'Portrait Loop',
        settings: PORTABLE_PORTRAIT_LOOP,
      }).ok,
    ).toBe(true)
    const conflict = saveGifExportPreset(memory.storage, {
      name: ' portrait loop ',
      settings: PORTABLE_PORTRAIT_LOOP,
    })
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('already exists')

    const document = presetProject({
      name: 'Short',
      clips: [{ ...loopingClip(), id: 'clip-short', endFrame: 12 }],
    })
    const markup = renderDialog(snapshotFor(document), {
      presetStorage: memory.storage,
    })
    expect(markup).toContain('value="Portrait Loop"')
    expect(deleteGifExportPreset(memory.storage, 'Portrait Loop').ok).toBe(true)
    const afterDelete = renderDialog(snapshotFor(document), {
      presetStorage: memory.storage,
    })
    expect(afterDelete).toContain('No saved presets')
    expect(afterDelete).not.toContain('value="Portrait Loop"')
    expect(readGifExportPresetLibrary(memory.storage).presets).toEqual([])

    const trimmed = planGifExportPresetApply({
      preset: {
        name: 'Long Trim',
        settings: {
          ...PORTABLE_PORTRAIT_LOOP,
          range: { kind: 'frames', startFrame: 0, endFrame: 48 },
        },
      },
      document,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(trimmed.ok).toBe(false)
    if (trimmed.ok) return
    expect('form' in trimmed).toBe(false)
    expect(trimmed.error).toContain('0 ≤ start < end ≤ 12')

    const missingCamera = planGifExportPresetApply({
      preset: { name: 'Portrait Loop', settings: PORTABLE_PORTRAIT_LOOP },
      document,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'camera:missing-camera',
    })
    expect(missingCamera.ok).toBe(true)
    if (!missingCamera.ok) return
    expect(missingCamera.form.sourceValue).toBe('viewport')
    expect(missingCamera.explanations.join(' ')).toContain(
      'no usable saved camera',
    )
    expect(missingCamera.form.endFrame).toBe(12)
  })

  it('serialized library excludes ids and paths even when dialog source is a named camera', () => {
    const project = presetProject({
      name: 'Project With Ids',
      clips: [{ ...loopingClip(), id: 'clip-secret', endFrame: 24 }],
      cameras: [
        {
          id: 'camera-secret',
          name: 'Camera Secret',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    const settings = createGifPortablePresetSettings({
      width: 540,
      height: 960,
      background: { kind: 'transparent' },
      alphaPolicy: 'binary',
      frameStep: 1,
      speed: 1,
      direction: 'forward',
      repeat: true,
      clip: project.clips[0],
      startFrame: 0,
      endFrame: 24,
      paletteBudget: 'high',
      dither: false,
      sourceValue: 'camera:camera-secret',
      cameras: project.cameras,
    })
    const raw = serializeGifExportPresetLibrary([
      { name: 'Portable', settings },
    ])
    expect(raw).not.toContain('camera-secret')
    expect(raw).not.toContain('clip-secret')
    expect(raw).not.toContain('Project With Ids')
    expect(raw).not.toContain('/tmp')
    expect(settings.source).toEqual({ kind: 'camera' })
  })
})

describe('animated camera source resolution (FL8.10)', () => {
  const camera = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 0, y: 2, z: 10 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 50,
  }

  it('marks a camera with a clip camera track as animated and includes it in the identity', () => {
    const clip: AnimationClip = {
      id: 'clip-camera',
      name: 'Camera move',
      endFrame: 24,
      loop: false,
      tracks: [],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            {
              frame: 0,
              eye: { x: 0, y: 2, z: 10 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              focus: 10,
              fovDegrees: 50,
            },
          ],
        },
      ],
    }
    const animated = resolveGifSourceSelection('camera:camera-hero', {
      cameras: [camera],
      viewport: null,
      clip,
    })
    expect(animated.source).toEqual({
      kind: 'camera',
      cameraId: 'camera-hero',
      animated: true,
    })
    expect(animated.identity).toBe('camera:camera-hero:animated')
    expect(
      gifSettingsKey({
        clipId: clip.id,
        width: 256,
        height: 256,
        background: { kind: 'transparent' },
        repeat: false,
        frameStep: 1,
        source: animated.source!,
      }),
    ).toContain(`source:${animated.identity}`)

    // Same clip without the camera track (or another clip) stays static.
    const staticClip: AnimationClip = { ...clip, id: 'clip-static', cameraTracks: undefined }
    const staticSelection = resolveGifSourceSelection('camera:camera-hero', {
      cameras: [camera],
      viewport: null,
      clip: staticClip,
    })
    expect(staticSelection.source).toEqual({
      kind: 'camera',
      cameraId: 'camera-hero',
    })
    expect(staticSelection.identity).toBe('camera:camera-hero')

    // A track for a different camera leaves the selected camera static.
    const otherTrack: AnimationClip = {
      ...clip,
      cameraTracks: [
        {
          cameraId: 'camera-other',
          keys: [
            {
              frame: 0,
              eye: { x: 0, y: 0, z: 5 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              focus: 5,
              fovDegrees: 45,
            },
          ],
        },
      ],
    }
    const otherSelection = resolveGifSourceSelection('camera:camera-hero', {
      cameras: [camera],
      viewport: null,
      clip: otherTrack,
    })
    expect(otherSelection.source).toEqual({
      kind: 'camera',
      cameraId: 'camera-hero',
    })
    expect(otherSelection.identity).toBe('camera:camera-hero')
  })
})

describe('hard-cut sequence source selection (FL8.19)', () => {
  const CAMERAS = [
    {
      id: 'camera-a',
      name: 'Wide',
      position: { x: 0, y: 2, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 45,
    },
    {
      id: 'camera-b',
      name: 'Escort',
      position: { x: 3, y: 1.5, z: 8 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    },
  ]
  const CUT_CLIP: AnimationClip = {
    id: 'clip-cuts',
    name: 'Cut sequence',
    endFrame: 24,
    loop: true,
    tracks: [],
    cameraCuts: [
      { frame: 0, cameraId: 'camera-a' },
      { frame: 12, cameraId: 'camera-b' },
    ],
  }

  it('parses and values the stable sequence selection separately from existing options', () => {
    expect(parseGifSourceValue('sequence')).toEqual({ kind: 'sequence' })
    expect(gifSourceValue({ kind: 'sequence' })).toBe('sequence')

    const withoutCuts = gifSourceOptions({
      cameras: CAMERAS,
      viewportAvailable: true,
      clip: { ...CUT_CLIP, cameraCuts: undefined },
    })
    expect(withoutCuts.map((option) => option.value)).toEqual([
      'viewport',
      'camera:camera-a',
      'camera:camera-b',
      'fit',
    ])
    const withCuts = gifSourceOptions({
      cameras: CAMERAS,
      viewportAvailable: true,
      clip: CUT_CLIP,
    })
    expect(withCuts.map((option) => option.value)).toEqual([
      'viewport',
      'camera:camera-a',
      'camera:camera-b',
      'sequence',
      'fit',
    ])
    const option = withCuts.find((candidate) => candidate.value === 'sequence')!
    expect(option.label).toBe('Camera sequence (cuts)')
    expect(option.available).toBe(true)

    const resolved = resolveGifSourceSelection('sequence', {
      cameras: CAMERAS,
      viewport: VIEWPORT_POSE,
      clip: CUT_CLIP,
    })
    expect(resolved.source).toEqual({ kind: 'sequence' })
    expect(resolved.identity).toBe('sequence')
    expect(resolved.label).toBe('Camera sequence (cuts)')
    expect(resolved.error).toBeNull()
    expect(
      gifSettingsKey({
        clipId: CUT_CLIP.id,
        width: 256,
        height: 256,
        background: { kind: 'transparent' },
        repeat: true,
        frameStep: 1,
        source: resolved.source!,
      }),
    ).toContain('source:sequence')
  })

  it('explains missing clip, missing cuts and unresolved cut cameras', () => {
    expect(
      resolveGifSourceSelection('sequence', {
        cameras: CAMERAS,
        viewport: VIEWPORT_POSE,
        clip: null,
      }).error,
    ).toContain('active clip')
    expect(
      resolveGifSourceSelection('sequence', {
        cameras: CAMERAS,
        viewport: VIEWPORT_POSE,
        clip: { ...CUT_CLIP, cameraCuts: undefined },
      }).error,
    ).toContain('no camera cuts')
    expect(
      resolveGifSourceSelection('sequence', {
        cameras: CAMERAS,
        viewport: VIEWPORT_POSE,
        clip: {
          ...CUT_CLIP,
          cameraCuts: [{ frame: 0, cameraId: 'missing-camera' }],
        },
      }).error,
    ).toContain('unknown camera')
    expect(
      resolveGifSourceSelection('sequence', {
        cameras: CAMERAS,
        viewport: VIEWPORT_POSE,
        clip: {
          ...CUT_CLIP,
          cameraCuts: [{ frame: 4, cameraId: 'camera-a' }],
        },
      }).error,
    ).toContain('frame 0')
  })

  it('offers the sequence option in dialog markup only when the selected clip has cuts', () => {
    const withCuts = createProject({
      name: 'Sequence dialog',
      parts: [createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' })],
      cameras: CAMERAS,
      clips: [CUT_CLIP],
    })
    const markup = renderDialog(snapshotFor(withCuts), {
      activeClipId: CUT_CLIP.id,
    })
    expect(markup).toContain('value="sequence"')
    expect(markup).toContain('Camera sequence (cuts)')
    // Existing defaults are preserved: sequence is not selected automatically.
    expect(markup).not.toMatch(/value="sequence"[^>]*selected/)

    const plain = createProject({
      name: 'Plain dialog',
      parts: [createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' })],
      cameras: CAMERAS,
      clips: [{ ...CUT_CLIP, cameraCuts: undefined }],
    })
    const plainMarkup = renderDialog(snapshotFor(plain), {
      activeClipId: CUT_CLIP.id,
    })
    expect(plainMarkup).not.toContain('value="sequence"')
  })
})

describe('multi-camera GIF queue dialog markup (FL8.20)', () => {
  const QUEUE_CAMERAS = [
    {
      id: 'camera-wide',
      name: 'Wide',
      position: { x: 0, y: 2, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 45,
    },
    {
      id: 'camera-escort',
      name: 'Escort',
      position: { x: 3, y: 1.5, z: 8 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    },
    {
      id: 'camera-dock',
      name: '../Dock: Reveal',
      position: { x: -2, y: 2, z: 6 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 48,
    },
  ]

  function queueDocument(): ProjectDocument {
    return createProject({
      name: 'Storefront',
      parts: [
        createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
      ],
      clips: [loopingClip()],
      cameras: QUEUE_CAMERAS,
    })
  }

  it('shows ordered checkboxes and sanitized unique filenames before writing', () => {
    const document = queueDocument()
    const markup = renderDialog(snapshotFor(document), {
      initialQueueCameraIds: ['camera-dock', 'camera-wide'],
    })
    expect(markup).toContain('data-gif-queue=""')
    expect(markup).toContain('data-gif-queue-camera="camera-wide"')
    expect(markup).toContain('data-gif-queue-camera="camera-escort"')
    expect(markup).toContain('data-gif-queue-camera="camera-dock"')
    expect(markup).toMatch(
      /data-gif-queue-camera="camera-wide"[^>]*checked/,
    )
    expect(markup).toMatch(
      /data-gif-queue-camera="camera-dock"[^>]*checked/,
    )
    expect(markup).not.toMatch(
      /data-gif-queue-camera="camera-escort"[^>]*checked/,
    )
    // Canonical saved-camera order regardless of initial selection order.
    expect(markup).toContain('1. Wide')
    expect(markup).toContain('2. ../Dock: Reveal')
    expect(markup).toContain('data-gif-queue-item="camera-wide"')
    expect(markup).toContain('data-gif-queue-order="1"')
    expect(markup).toContain('data-gif-queue-item="camera-dock"')
    expect(markup).toContain('data-gif-queue-order="2"')
    expect(markup).toContain('data-gif-queue-status="pending"')
    const plannedFilenames = [
      ...markup.matchAll(/data-gif-queue-planned-filename="([^"]*)"/g),
    ].map((match) => match[1])
    expect(plannedFilenames).toEqual([
      'Storefront-Walk Cycle-Wide.gif',
      'Storefront-Walk Cycle--Dock- Reveal.gif',
    ])
    // Raw camera labels may appear beside checkboxes, but planned filenames
    // never carry path characters or traversal segments.
    for (const filename of plannedFilenames) {
      expect(filename).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/)
      expect(filename).not.toContain('..')
    }
    expect(markup).toContain('data-gif-queue-run=""')
    expect(markup).toContain('data-gif-queue-retry=""')
    expect(markup).toMatch(/data-gif-queue-retry=""[^>]*disabled/)
    expect(markup).toContain('refuse to overwrite an existing destination')
    // Existing single-view flow remains present and unchanged by the queue.
    expect(markup).toContain('data-gif-source=""')
    expect(markup).toContain('data-gif-export=""')
    expect(markup).toContain('data-gif-save=""')
  })

  it('defaults to no queued cameras and keeps single-view export enabled', () => {
    const document = queueDocument()
    const markup = renderDialog(snapshotFor(document), {
      activeClipId: 'clip-walk',
    })
    expect(markup).not.toMatch(
      /data-gif-queue-camera="[^"]+"[^>]*checked/,
    )
    expect(markup).toMatch(/data-gif-queue-run=""[^>]*disabled/)
    expect(markup).not.toContain('data-gif-queue-list=""')
    expect(markup).toMatch(/data-gif-export=""[^>]*>/)
    expect(markup).not.toMatch(/data-gif-export=""[^>]*disabled/)
  })

  it('explains when no saved cameras exist to queue', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-queue-empty=""')
    expect(markup).toContain('No saved cameras to queue')
    expect(markup).toMatch(/data-gif-queue-run=""[^>]*disabled/)
  })
})

describe('APNG format choice and request identity (FL8.21)', () => {
  it('keeps GIF as the default format and describes all format options', () => {
    expect(DEFAULT_GIF_EXPORT_FORMAT).toBe('gif')
    expect(GIF_EXPORT_FORMATS.map((option) => option.id)).toEqual([
      'gif',
      'apng',
      'webp',
      'webm',
    ])
    expect(gifExportFormatLabel('gif')).toBe('GIF')
    expect(gifExportFormatLabel('apng')).toBe('APNG')
    expect(gifExportFormatOption('gif')).toMatchObject({
      mimeType: 'image/gif',
      extension: '.gif',
    })
    expect(gifExportFormatOption('apng')).toMatchObject({
      mimeType: 'image/apng',
      extension: '.apng',
    })
    expect(gifPreviewMimeType('gif')).toBe('image/gif')
    expect(gifPreviewMimeType('apng')).toBe('image/apng')
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.gif')).toBe('gif')
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.apng')).toBe(
      'apng',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.APNG')).toBe(
      'apng',
    )
    expect(animationExportFileName('gif', 'Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.gif',
    )
    expect(animationExportFileName('apng', 'Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.apng',
    )

    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-format="gif"')
    expect(markup).toContain('data-gif-format-select=""')
    expect(markup).toMatch(
      /data-gif-format-select=""[^>]*>[\s\S]*?value="gif"[^>]*selected/,
    )
    expect(markup).toContain('Animated GIF (default)')
    expect(markup).toContain('Animated PNG (APNG, lossless)')
    expect(markup).toContain('Save GIF')
    expect(markup).toContain('Export Animated GIF')
    expect(markup).toContain('data-gif-queue=""')
  })

  it('renders APNG summary, lossless format markup and hides the GIF queue', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document), {
      initialFormat: 'apng',
    })
    expect(markup).toContain('data-gif-format="apng"')
    expect(markup).toMatch(
      /data-gif-format-select=""[^>]*>[\s\S]*?value="apng"[^>]*selected/,
    )
    expect(markup).toContain('APNG · 512 × 512 px · 24 frames · 1.00 s')
    expect(markup).toContain('Save APNG')
    expect(markup).toContain('Export Animated APNG')
    expect(markup).toContain('image/apng')
    expect(markup).toContain('Approximate APNG size pending')
    expect(markup).not.toContain('data-gif-queue=""')
    expect(markup).toContain('data-gif-export=""')
    expect(markup).toContain('data-gif-save=""')
  })

  it('includes format in settings identity so stale previews cannot cross formats', () => {
    const base = {
      clipId: 'clip-walk',
      width: 512,
      height: 512,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
      paletteBudget: 'high' as const,
      dither: false,
      alphaPolicy: 'binary' as const,
    }
    const gifKey = gifSettingsKey({ ...base, format: 'gif' })
    const apngKey = gifSettingsKey({ ...base, format: 'apng' })
    expect(gifKey).not.toBe(apngKey)
    expect(gifKey).toContain('format:gif')
    expect(apngKey).toContain('format:apng')
    // Omitting format preserves the legacy GIF key shape.
    expect(gifSettingsKey(base)).not.toContain('format:')
    const preview = { key: gifKey, bytes: new Uint8Array([1]) }
    expect(gifEncodedPreviewIsCurrent(preview, gifKey)).toBe(true)
    expect(gifEncodedPreviewIsCurrent(preview, apngKey)).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview,
        settingsKey: apngKey,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: gifKey,
        settingsKey: apngKey,
      }),
    ).toBe(false)

    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk')
    expect(gifPlanSummary(plan, 'apng')).toContain('APNG · ')
    expect(gifPlanSummary(plan, 'gif')).toBe(gifPlanSummary(plan))
    expect(
      gifDisplayedSizeInfo({
        plan,
        settingsKey: apngKey,
        preview: { key: apngKey, bytes: new Uint8Array(7) },
        estimate: null,
        format: 'apng',
      }).text,
    ).toContain('Exact encoded APNG size: 7 bytes')
  })
})

function testWebpCapability(
  overrides: Partial<WebpAnimationCapability> = {},
): WebpAnimationCapability {
  const encoder = {
    id: 'test-webp',
    alphaSupported: true,
    encode: () => new Uint8Array([1]),
  }
  return {
    mimeType: 'image/webp',
    extension: '.webp',
    supported: true,
    alphaSupported: true,
    status: 'supported',
    reason: null,
    message: 'Animated WebP encoding is available on this target.',
    encoder,
    ...overrides,
  }
}

const WEBP_MISSING_ENCODER_MESSAGE =
  'Animated WebP is unavailable on this target: the canvas runtime cannot encode static WebP frames (toBlob/convertToBlob is missing). Use GIF export or a browser/WebView with WebP canvas encoding.'
const WEBP_ALPHA_UNAVAILABLE_MESSAGE =
  'Animated WebP transparency is unavailable on this target: the canvas WebP encoder did not preserve alpha. Disable transparency for opaque animated WebP, use GIF export, or use a target with WebP alpha encoding.'

describe('animated WebP format choice, capability reporting and request identity (FL8.22)', () => {
  it('keeps GIF as the default and reports WebP label, MIME, extension and filename', () => {
    expect(DEFAULT_GIF_EXPORT_FORMAT).toBe('gif')
    expect(gifExportFormatLabel('webp')).toBe('WebP')
    expect(gifExportFormatOption('webp')).toEqual({
      id: 'webp',
      label: 'WebP',
      title: 'Animated WebP (full color)',
      mimeType: 'image/webp',
      extension: '.webp',
    })
    expect(gifPreviewMimeType('webp')).toBe('image/webp')
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.webp')).toBe(
      'webp',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.WEBP')).toBe(
      'webp',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.apng')).toBe(
      'apng',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.gif')).toBe('gif')
    expect(animationExportFileName('webp', 'Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.webp',
    )
    expect(animationExportFileName('webp', '  ../my:project  ', '...')).toBe(
      '-my-project-clip.webp',
    )
    expect(() => gifExportFormatLabel('mp4' as never)).toThrow(
      /gif, apng, webp or webm/,
    )
  })

  it('includes WebP in settings identity so stale previews and publishes cannot cross formats', () => {
    const base = {
      clipId: 'clip-walk',
      width: 512,
      height: 512,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
      paletteBudget: 'high' as const,
      dither: false,
      alphaPolicy: 'binary' as const,
    }
    const gifKey = gifSettingsKey({ ...base, format: 'gif' })
    const apngKey = gifSettingsKey({ ...base, format: 'apng' })
    const webpKey = gifSettingsKey({ ...base, format: 'webp' })
    expect(new Set([gifKey, apngKey, webpKey]).size).toBe(3)
    expect(webpKey).toContain('format:webp')
    expect(gifSettingsKey(base)).not.toContain('format:')

    const webpPreview = { key: webpKey, bytes: new Uint8Array([1, 2]) }
    expect(gifEncodedPreviewIsCurrent(webpPreview, webpKey)).toBe(true)
    expect(gifEncodedPreviewIsCurrent(webpPreview, gifKey)).toBe(false)
    expect(gifEncodedPreviewIsCurrent(webpPreview, apngKey)).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: webpPreview,
        settingsKey: gifKey,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: webpKey,
        settingsKey: apngKey,
      }),
    ).toBe(false)
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: webpKey,
        settingsKey: webpKey,
      }),
    ).toBe(true)

    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk')
    expect(gifPlanSummary(plan, 'webp')).toMatch(/^WebP · /)
    expect(gifPlanSummary(plan, 'apng')).toMatch(/^APNG · /)
    expect(gifPlanSummary(plan, 'gif')).toBe(gifPlanSummary(plan))
    expect(
      gifDisplayedSizeInfo({
        plan,
        settingsKey: webpKey,
        preview: { key: webpKey, bytes: new Uint8Array(9) },
        estimate: null,
        format: 'webp',
      }).text,
    ).toContain('Exact encoded WebP size: 9 bytes')
    expect(
      gifDisplayedSizeInfo({
        plan,
        settingsKey: webpKey,
        preview: null,
        estimate: null,
        format: 'webp',
      }).text,
    ).toContain('Approximate WebP size pending')
  })

  it('reports WebP capability status before capture for transparent and solid jobs', () => {
    const checking = gifWebpCapabilityStatus(null, true)
    expect(checking).toMatchObject({
      state: 'checking',
      available: false,
      capabilityStatus: null,
    })
    expect(checking.message).toContain('Checking WebP encoding support')

    const supported = testWebpCapability()
    expect(gifWebpCapabilityStatus(supported, true)).toMatchObject({
      state: 'ready',
      available: true,
      capabilityStatus: 'supported',
    })
    expect(gifWebpCapabilityStatus(supported, false).message).toContain(
      'Animated WebP is available on this target: transparency supported',
    )

    const opaqueOnly = testWebpCapability({
      alphaSupported: false,
      status: 'opaque-only',
      reason: 'alpha-unsupported',
      message: WEBP_ALPHA_UNAVAILABLE_MESSAGE,
    })
    expect(gifWebpCapabilityStatus(opaqueOnly, true)).toMatchObject({
      state: 'unavailable',
      available: false,
      message: WEBP_ALPHA_UNAVAILABLE_MESSAGE,
      capabilityStatus: 'opaque-only',
    })
    expect(gifWebpCapabilityStatus(opaqueOnly, false)).toMatchObject({
      state: 'ready',
      available: true,
      capabilityStatus: 'opaque-only',
    })
    expect(gifWebpCapabilityStatus(opaqueOnly, false).message).toContain(
      'opaque backgrounds only',
    )

    const unavailable = testWebpCapability({
      supported: false,
      alphaSupported: false,
      status: 'unavailable',
      reason: 'missing-encoder',
      message: WEBP_MISSING_ENCODER_MESSAGE,
      encoder: null,
    })
    expect(gifWebpCapabilityStatus(unavailable, true)).toMatchObject({
      state: 'unavailable',
      available: false,
      message: WEBP_MISSING_ENCODER_MESSAGE,
      capabilityStatus: 'unavailable',
    })
  })

  it('renders WebP summary/preview labels and hides the GIF queue for supported targets', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document), {
      initialFormat: 'webp',
      webpCapability: testWebpCapability(),
    })
    expect(markup).toContain('data-gif-format="webp"')
    expect(markup).toMatch(
      /data-gif-format-select=""[^>]*>[\s\S]*?value="webp"[^>]*selected/,
    )
    expect(markup).toContain('Animated WebP (full color)')
    expect(markup).toContain('WebP · 512 × 512 px · 24 frames · 1.00 s')
    expect(markup).toContain('Save WebP')
    expect(markup).toContain('Export Animated WebP')
    expect(markup).toContain('image/webp')
    expect(markup).toContain('Approximate WebP size pending')
    expect(markup).toContain('data-gif-webp-capability="ready"')
    expect(markup).toContain('Animated WebP is available on this target')
    expect(markup).not.toContain('data-gif-queue=""')
    expect(markup).toContain('data-gif-export=""')
    expect(markup).not.toMatch(/data-gif-export=""[^>]*disabled/)
    expect(markup).toContain('data-gif-save=""')
  })

  it('shows checking and unavailable-target messages and disables run before capture', () => {
    const document = documentWith([loopingClip()])

    const checkingMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'webp',
    })
    expect(checkingMarkup).toContain('data-gif-webp-capability="checking"')
    expect(checkingMarkup).toContain('Checking WebP encoding support')
    expect(checkingMarkup).toMatch(/data-gif-export=""[^>]*disabled/)

    const unavailableMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'webp',
      webpCapability: testWebpCapability({
        supported: false,
        alphaSupported: false,
        status: 'unavailable',
        reason: 'missing-encoder',
        message: WEBP_MISSING_ENCODER_MESSAGE,
        encoder: null,
      }),
    })
    expect(unavailableMarkup).toContain(
      'data-gif-webp-capability="unavailable"',
    )
    expect(unavailableMarkup).toContain(WEBP_MISSING_ENCODER_MESSAGE)
    expect(unavailableMarkup).toContain('data-gif-webp-message=""')
    expect(unavailableMarkup).toMatch(/data-gif-export=""[^>]*disabled/)

    const alphaMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'webp',
      webpCapability: testWebpCapability({
        alphaSupported: false,
        status: 'opaque-only',
        reason: 'alpha-unsupported',
        message: WEBP_ALPHA_UNAVAILABLE_MESSAGE,
      }),
    })
    expect(alphaMarkup).toContain(WEBP_ALPHA_UNAVAILABLE_MESSAGE)
    expect(alphaMarkup).toContain(
      'data-gif-webp-capability-status="opaque-only"',
    )
    expect(alphaMarkup).toMatch(/data-gif-export=""[^>]*disabled/)
  })
})

function testWebmCapability(
  overrides: Partial<WebmVideoCapability> = {},
): WebmVideoCapability {
  return {
    supported: true,
    container: 'webm',
    mimeType: WEBM_VIDEO_MIME_TYPE,
    extension: WEBM_VIDEO_EXTENSION,
    codec: 'vp8',
    codecString: 'vp8',
    codecId: 'V_VP8',
    fallback: WEBM_VIDEO_FALLBACK_MESSAGE,
    message:
      'WebM video export is supported (VP8, video/webm, 512 x 512).',
    ...overrides,
  }
}

describe('WebM video format choice, preview, capability and save identity (FL8.23)', () => {
  it('keeps GIF as the default and reports WebM label, MIME, extension and filename', () => {
    expect(DEFAULT_GIF_EXPORT_FORMAT).toBe('gif')
    expect(gifExportFormatLabel('webm')).toBe('WebM video')
    expect(gifExportFormatOption('webm')).toEqual({
      id: 'webm',
      label: 'WebM video',
      title: 'WebM video (VP8/VP9)',
      mimeType: 'video/webm',
      extension: '.webm',
    })
    expect(gifPreviewMimeType('webm')).toBe('video/webm')
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.webm')).toBe(
      'webm',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.WEBM')).toBe(
      'webm',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.webp')).toBe(
      'webp',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.apng')).toBe(
      'apng',
    )
    expect(gifExportFormatFromFilename('Storefront-Walk Cycle.gif')).toBe('gif')
    expect(animationExportFileName('webm', 'Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.webm',
    )
    expect(animationExportFileName('webm', '  ../my:project  ', '...')).toBe(
      '-my-project-clip.webm',
    )
    expect(() => gifExportFormatLabel('mp4' as never)).toThrow(
      /gif, apng, webp or webm/,
    )
    expect(() =>
      gifSettingsKey({
        clipId: 'clip-walk',
        width: 512,
        height: 512,
        background: { kind: 'transparent' },
        repeat: true,
        frameStep: 1,
        format: 'mp4' as never,
      }),
    ).toThrow(/gif, apng, webp or webm/)
  })

  it('includes WebM in settings identity so stale previews and publishes cannot cross formats', () => {
    const base = {
      clipId: 'clip-walk',
      width: 512,
      height: 512,
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
      paletteBudget: 'high' as const,
      dither: false,
      alphaPolicy: 'binary' as const,
    }
    const gifKey = gifSettingsKey({ ...base, format: 'gif' })
    const apngKey = gifSettingsKey({ ...base, format: 'apng' })
    const webpKey = gifSettingsKey({ ...base, format: 'webp' })
    const webmKey = gifSettingsKey({ ...base, format: 'webm' })
    expect(new Set([gifKey, apngKey, webpKey, webmKey]).size).toBe(4)
    expect(webmKey).toContain('format:webm')
    expect(gifSettingsKey(base)).not.toContain('format:')

    const webmPreview = { key: webmKey, bytes: new Uint8Array([0x1a, 0x45]) }
    expect(gifEncodedPreviewIsCurrent(webmPreview, webmKey)).toBe(true)
    for (const other of [gifKey, apngKey, webpKey]) {
      expect(gifEncodedPreviewIsCurrent(webmPreview, other)).toBe(false)
      expect(
        canSaveGifEncodedPreview({
          preview: webmPreview,
          settingsKey: other,
          running: false,
          saving: false,
        }),
      ).toBe(false)
      expect(
        gifEncodeCanPublish({
          aborted: false,
          tokenCurrent: true,
          encodedKey: webmKey,
          settingsKey: other,
        }),
      ).toBe(false)
    }
    expect(
      gifEncodeCanPublish({
        aborted: false,
        tokenCurrent: true,
        encodedKey: webmKey,
        settingsKey: webmKey,
      }),
    ).toBe(true)

    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk')
    expect(gifPlanSummary(plan, 'webm')).toMatch(/^WebM video · /)
    expect(gifPlanSummary(plan, 'webm')).toContain('single pass (non-looping)')
    expect(gifPlanSummary(plan, 'gif')).toBe(gifPlanSummary(plan))
    expect(
      gifDisplayedSizeInfo({
        plan,
        settingsKey: webmKey,
        preview: { key: webmKey, bytes: new Uint8Array(12) },
        estimate: null,
        format: 'webm',
      }).text,
    ).toContain('Exact encoded WebM video size: 12 bytes')
    expect(
      gifDisplayedSizeInfo({
        plan,
        settingsKey: webmKey,
        preview: null,
        estimate: null,
        format: 'webm',
      }).text,
    ).toContain('Approximate WebM video size pending')
  })

  it('reports WebM capability status and odd-dimension errors before capture', () => {
    expect(gifWebmCapabilityStatus(null)).toMatchObject({
      state: 'checking',
      available: false,
      codec: null,
      mimeType: 'video/webm',
      extension: '.webm',
    })
    expect(gifWebmCapabilityStatus(null).message).toContain(
      'Checking WebM video encoding support',
    )

    const ready = gifWebmCapabilityStatus(testWebmCapability())
    expect(ready).toMatchObject({
      state: 'ready',
      available: true,
      codec: 'vp8',
      codecId: 'V_VP8',
    })
    expect(ready.message).toContain('video/webm')

    const unavailable = gifWebmCapabilityStatus(
      testWebmCapability({
        supported: false,
        codec: undefined,
        codecString: undefined,
        codecId: undefined,
        reason: 'no vp8/vp9',
        message: `WebM video export is unavailable on this target (no vp8/vp9). ${WEBM_VIDEO_FALLBACK_MESSAGE}`,
      }),
    )
    expect(unavailable).toMatchObject({
      state: 'unavailable',
      available: false,
      codec: null,
    })
    expect(unavailable.message).toContain('animated GIF')

    expect(gifWebmDimensionError(512, 512)).toBeNull()
    expect(gifWebmDimensionError(960, 540)).toBeNull()
    expect(gifWebmDimensionError(513, 512)).toMatch(/even/i)
    expect(gifWebmDimensionError(512, 3)).toMatch(/even/i)
    expect(gifWebmDimensionError(0, 512)).toMatch(/integer/i)
  })

  it('renders WebM summary, preview markup, format metadata and hides the GIF queue', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document), {
      initialFormat: 'webm',
      webmCapability: testWebmCapability(),
    })
    expect(markup).toContain('data-gif-format="webm"')
    expect(markup).toMatch(
      /data-gif-format-select=""[^>]*>[\s\S]*?value="webm"[^>]*selected/,
    )
    expect(markup).toContain('WebM video (VP8/VP9)')
    expect(markup).toContain('WebM video · 512 × 512 px · 24 frames')
    expect(markup).toContain('single pass (non-looping)')
    expect(markup).toContain('Save WebM video')
    expect(markup).toContain('Export WebM video (VP8/VP9)')
    expect(markup).toContain('video/webm')
    expect(markup).toContain('.webm')
    expect(markup).toContain('Approximate WebM video size pending')
    expect(markup).toContain('data-gif-webm-capability="ready"')
    expect(markup).toContain('data-gif-webm-codec="vp8"')
    expect(markup).toContain('data-gif-webm-mime="video/webm"')
    expect(markup).toContain('data-gif-webm-extension=".webm"')
    expect(markup).toContain('WebM video export is supported (VP8')
    expect(markup).toContain('data-gif-webm-background=""')
    expect(markup).toContain('transparent pixels composite onto black')
    expect(markup).not.toContain('data-gif-queue=""')
    expect(markup).toContain('data-gif-export=""')
    expect(markup).not.toMatch(/data-gif-export=""[^>]*disabled/)
    expect(markup).toContain('data-gif-save=""')

    const videoMarkup = renderToStaticMarkup(
      createElement(GifEncodedPreviewMedia, {
        format: 'webm',
        url: 'blob:muxed-webm',
        filename: 'Gif test-Walk Cycle.webm',
      }),
    )
    expect(videoMarkup).toContain('<video')
    expect(videoMarkup).toContain('src="blob:muxed-webm"')
    expect(videoMarkup).toContain('data-gif-preview=""')
    expect(videoMarkup).toContain('data-gif-preview-video=""')
    expect(videoMarkup).toContain('data-gif-preview-mime="video/webm"')
    expect(videoMarkup).toMatch(/controls=""/)
    expect(videoMarkup).toContain('playsInline')
    expect(videoMarkup).not.toContain('autoplay')
    expect(videoMarkup).not.toMatch(/\sloop=/)
    expect(videoMarkup).toContain(
      'aria-label="Encoded WebM video preview of Gif test-Walk Cycle.webm"',
    )

    const imageMarkup = renderToStaticMarkup(
      createElement(GifEncodedPreviewMedia, {
        format: 'gif',
        url: 'blob:gif',
        filename: 'Gif test-Walk Cycle.gif',
      }),
    )
    expect(imageMarkup).toContain('<img')
    expect(imageMarkup).toContain('data-gif-preview-mime="image/gif"')
    expect(imageMarkup).not.toContain('data-gif-preview-video')
  })

  it('shows checking and unavailable-target fallback messages and disables run before capture', () => {
    const document = documentWith([loopingClip()])

    const checkingMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'webm',
    })
    expect(checkingMarkup).toContain('data-gif-webm-capability="checking"')
    expect(checkingMarkup).toContain('Checking WebM video encoding support')
    expect(checkingMarkup).toMatch(/data-gif-export=""[^>]*disabled/)

    const unavailableMessage = `WebM video export is unavailable on this target (no supported VP8/VP9 WebCodecs encoder). ${WEBM_VIDEO_FALLBACK_MESSAGE}`
    const unavailableMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'webm',
      webmCapability: testWebmCapability({
        supported: false,
        codec: undefined,
        codecString: undefined,
        codecId: undefined,
        reason: 'no supported VP8/VP9 WebCodecs encoder',
        message: unavailableMessage,
      }),
    })
    expect(unavailableMarkup).toContain('data-gif-webm-capability="unavailable"')
    expect(unavailableMarkup).toContain(unavailableMessage)
    expect(unavailableMarkup).toContain('Export an animated GIF instead.')
    expect(unavailableMarkup).toContain('data-gif-webm-message=""')
    expect(unavailableMarkup).toMatch(/data-gif-export=""[^>]*disabled/)
  })

  it('surfaces odd WebM dimensions as an invalid plan and disables run', () => {
    const document = documentWith([loopingClip()])
    const plan = planGifExport(document, 'clip-walk', {
      width: 513,
      height: 512,
    })
    const settings: GifDialogShotPlanSettings = {
      clipId: plan.clipId,
      width: plan.width,
      height: plan.height,
      background: plan.background,
      repeat: plan.repeat,
      frameStep: plan.frameStep,
      fps: plan.fps,
      effectiveFps: plan.effectiveFps,
      startFrame: plan.startFrame,
      endFrame: plan.endFrame,
      speed: plan.speed,
      direction: plan.direction,
      paletteBudget: plan.paletteBudget,
      paletteColors: plan.paletteColors,
      dither: plan.dither,
      alphaPolicy: plan.alphaPolicy,
      frameCount: plan.frameCount,
      durationSeconds: plan.durationSeconds,
      totalDelayCs: plan.totalDelayCs,
      filename: plan.filename,
    }
    const markup = renderDialog(snapshotFor(document), {
      initialFormat: 'webm',
      webmCapability: testWebmCapability(),
      shotPlan: settings,
    })
    expect(markup).toContain('data-gif-error=""')
    expect(markup).toContain('WebM video dimensions must be even')
    expect(markup).toMatch(/data-gif-export=""[^>]*disabled/)

    // GIF keeps accepting the same odd clip dimensions (WebM-only gate).
    const gifMarkup = renderDialog(snapshotFor(document), {
      initialFormat: 'gif',
      shotPlan: settings,
    })
    expect(gifMarkup).not.toContain('WebM video dimensions must be even')
  })
})
