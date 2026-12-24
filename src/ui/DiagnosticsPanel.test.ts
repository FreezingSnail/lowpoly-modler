// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'

import {
  presentationForClass,
  type DiagnosticEventRow,
} from '../scripting/diagnosticsExposure'
import { DiagnosticsPanel } from './DiagnosticsPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeEvent(overrides: Partial<DiagnosticEventRow> = {}): DiagnosticEventRow {
  const cls = overrides.class ?? 'subpixel-thin-strip'
  return {
    id: 'subpixel-thin-strip|panel|panel-f0|front',
    key: 'subpixel-thin-strip|panel|panel-f0|front',
    source: 'fragile-surface',
    class: cls,
    severity: 'risk',
    severityRank: 2,
    defectClaim: false,
    candidate: true,
    partIds: ['panel'],
    faceIds: ['panel-f0'],
    cameraId: 'front',
    shotKey: 'front',
    textureId: null,
    clipId: 'dolly',
    sampleKind: 'clip',
    firstFrame: 0,
    worstFrame: 4,
    lastFrame: 4,
    observedFrames: [0, 4],
    observedCount: 2,
    witnessPoint: { x: 0, y: 0, z: 0 },
    detail: 'width 1px < 2px',
    measurements: { min: { widthPx: 1 }, max: { widthPx: 1 }, atWorst: { widthPx: 1 } },
    thresholdPx: 2,
    thresholdNdc: null,
    intentional: false,
    intentionalReason: null,
    annotationId: null,
    presentation: presentationForClass(cls),
    ...overrides,
  }
}

function render(el: React.ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(el))
  return { host, unmount: () => act(() => root.unmount()) }
}

describe('DiagnosticsPanel', () => {
  it('shows the empty state before a run', () => {
    const { host, unmount } = render(createElement(DiagnosticsPanel, { events: null }))
    expect(host.querySelector('[data-testid="diagnostics-empty"]')!.textContent).toContain('No diagnostics')
    unmount()
  })

  it('jumps to worst/first frames, isolates and reruns from row actions', () => {
    const event = makeEvent()
    const onJumpToWorst = vi.fn()
    const onJumpToFirst = vi.fn()
    const onIsolate = vi.fn()
    const onRerun = vi.fn()
    const onSelect = vi.fn()
    const { host, unmount } = render(createElement(DiagnosticsPanel, {
      events: [event],
      selectedKeys: [event.key],
      onSelect,
      onJumpToWorst,
      onJumpToFirst,
      onIsolate,
      onRerun,
    }))
    const row = host.querySelector('[data-testid="diagnostic-event"]')!
    expect(row.getAttribute('data-selected')).toBe('true')
    expect(row.textContent).toContain('panel')
    expect(row.textContent).toContain('frame 4')
    expect(row.textContent).toContain('first frame 0')

    act(() => (host.querySelector('[data-testid="diagnostic-select"]') as HTMLButtonElement).click())
    expect(onSelect).toHaveBeenCalledWith(event)

    act(() => (host.querySelector('[data-testid="diagnostic-jump-worst"]') as HTMLButtonElement).click())
    expect(onJumpToWorst).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'worst', frame: 4, clipId: 'dolly', partIds: ['panel'],
    }), event)

    act(() => (host.querySelector('[data-testid="diagnostic-jump-first"]') as HTMLButtonElement).click())
    expect(onJumpToFirst).toHaveBeenCalledWith(expect.objectContaining({ kind: 'first', frame: 0 }), event)

    act(() => (host.querySelector('[data-testid="diagnostic-isolate"]') as HTMLButtonElement).click())
    expect(onIsolate).toHaveBeenCalledWith(expect.objectContaining({
      isolateNodeIds: ['panel'], frame: 4,
    }), event)

    act(() => (host.querySelector('[data-testid="diagnostic-rerun"]') as HTMLButtonElement).click())
    expect(onRerun).toHaveBeenCalledWith(event)
    unmount()
  })

  it('filters by query and hides intentional rows on request', () => {
    const thin = makeEvent()
    const intended = makeEvent({
      id: 'intentional-contact|a|b|rest',
      key: 'intentional-contact|a|b|rest',
      source: 'posed-surface',
      class: 'intentional-contact',
      severity: 'intentional',
      severityRank: 0,
      intentional: true,
      intentionalReason: 'grip grasp',
      clipId: null,
      sampleKind: 'rest',
      firstFrame: null,
      worstFrame: null,
      lastFrame: null,
      partIds: ['wall', 'mover'],
      faceIds: [],
      presentation: presentationForClass('intentional-contact'),
    })
    const { host, unmount } = render(createElement(DiagnosticsPanel, { events: [thin, intended] }))
    expect(host.querySelectorAll('[data-testid="diagnostic-event"]')).toHaveLength(2)
    expect(host.textContent).toContain('grip grasp')

    const hide = host.querySelector('[data-testid="diagnostics-filter-intentional"]') as HTMLInputElement
    act(() => hide.click())
    expect(host.querySelectorAll('[data-testid="diagnostic-event"]')).toHaveLength(1)
    expect(host.textContent).toContain('panel')

    const query = host.querySelector('[data-testid="diagnostics-filter-query"]') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(query, 'no-such-part')
      query.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelector('[data-testid="diagnostics-no-matches"]')).not.toBeNull()
    unmount()
  })

  it('shows incomplete coverage without all-clear language', () => {
    const { host, unmount } = render(createElement(DiagnosticsPanel, {
      events: [makeEvent()],
      incompleteReasons: ['fragile: issue list truncated at maxIssues=2'],
      suppressedEvents: 3,
    }))
    const alert = host.querySelector('[data-testid="diagnostics-incomplete"]')!
    expect(alert.textContent).toContain('not an all-clear')
    expect(alert.textContent).toContain('3 event(s) suppressed')
    expect(host.querySelector('[data-testid="diagnostics-page-info"]')!.textContent).toContain('suppressed by budget')
    unmount()
  })
})
