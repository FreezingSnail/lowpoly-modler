import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import TurntableDialog from './TurntableDialog'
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
