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
  describeGifCaptureError,
  gifDurationText,
  gifPlanSummary,
  gifSettingsKey,
  hexToRgbTuple,
  rgbTupleToHex,
} from './gifDialogModel'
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
})
