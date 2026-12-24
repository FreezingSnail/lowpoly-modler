/**
 * G3 (lowpoly-modler-5pss.5.3): presentational diagnostics event panel.
 *
 * Mirrors `AnimatedClearanceReviewPanel`'s props contract: it receives
 * bounded `DiagnosticEventRow`s (from `runDiagnosticsExposure` or a
 * `toDiagnosticsInspectionPage` result — never a document) and forwards
 * explicit intents to the host:
 * - `onSelect(event)`: row chosen (host selects parts/faces).
 * - `onJumpToWorst(target)` / `onJumpToFirst(target)`: host moves the
 *   playhead to `target.frame` (null = rest, no frame change) and
 *   highlights `target.partIds`/`target.faceIds`. This shape adapts
 *   one-to-one onto the clearance panel's
 *   `onJumpToFrame(frame, partIds, faceIds)` host callback.
 * - `onIsolate(target)`: host isolates `target.isolateNodeIds` at the
 *   worst sample (the render `isolateNodeIds` shape).
 * - `onRerun(event)`: host re-runs `buildRerunRequest(request, event)`
 *   at the current revision — the recheck-after-repair path.
 * - `onAnnotateIntentional(event)`: optional; host authors a scoped
 *   intent annotation (`createDiagnosticIntentAnnotation`) which expires
 *   on topology change.
 *
 * Filtering/paging state is local and pure (the helpers in
 * `diagnosticsExposure.ts`); the panel never writes to the document,
 * and diagnostic overlays are editor-only descriptors built by the host
 * from the same rows — nothing here can leak into capture/delivery.
 */
import { useEffect, useMemo, useState } from 'react'

import {
  filterDiagnosticEvents,
  jumpToFirstSample,
  jumpToWorstSample,
  isolateForEvent,
  sortDiagnosticEvents,
  type DiagnosticEventRow,
  type DiagnosticIsolateTarget,
  type DiagnosticJumpTarget,
} from '../scripting/diagnosticsExposure'

export interface DiagnosticsPanelProps {
  events: readonly DiagnosticEventRow[] | null
  incompleteReasons?: readonly string[]
  suppressedEvents?: number
  selectedKeys?: readonly string[]
  pageSize?: number
  onSelect?: (event: DiagnosticEventRow) => void
  onJumpToWorst?: (target: DiagnosticJumpTarget, event: DiagnosticEventRow) => void
  onJumpToFirst?: (target: DiagnosticJumpTarget, event: DiagnosticEventRow) => void
  onIsolate?: (target: DiagnosticIsolateTarget, event: DiagnosticEventRow) => void
  onRerun?: (event: DiagnosticEventRow) => void
  onAnnotateIntentional?: (event: DiagnosticEventRow) => void
}

export function DiagnosticsPanel({
  events,
  incompleteReasons = [],
  suppressedEvents = 0,
  selectedKeys = [],
  pageSize = 10,
  onSelect,
  onJumpToWorst,
  onJumpToFirst,
  onIsolate,
  onRerun,
  onAnnotateIntentional,
}: DiagnosticsPanelProps) {
  const [query, setQuery] = useState('')
  const [classFilter, setClassFilter] = useState('all')
  const [hideIntentional, setHideIntentional] = useState(false)
  const [defectOnly, setDefectOnly] = useState(false)
  const [page, setPage] = useState(0)

  const classes = useMemo(() => {
    const seen = new Set<string>()
    for (const event of events ?? []) seen.add(event.class)
    return [...seen].sort()
  }, [events])

  const filtered = useMemo(() => {
    if (events === null) return []
    const rows = filterDiagnosticEvents(events, {
      ...(classFilter !== 'all' ? { classes: [classFilter] } : {}),
      ...(hideIntentional ? { hideIntentional: true } : {}),
      ...(defectOnly ? { defectOnly: true } : {}),
      ...(query.trim().length > 0 ? { query: query.trim() } : {}),
    })
    return sortDiagnosticEvents(rows, 'severity')
  }, [events, classFilter, hideIntentional, defectOnly, query])

  useEffect(() => {
    setPage(0)
  }, [query, classFilter, hideIntentional, defectOnly, events])

  if (events === null) return <div data-testid="diagnostics-empty">No diagnostics run yet.</div>

  const effectivePageSize = Math.max(1, Math.floor(pageSize) || 10)
  const pageCount = Math.max(1, Math.ceil(filtered.length / effectivePageSize))
  const currentPage = Math.min(page, pageCount - 1)
  const pageRows = filtered.slice(currentPage * effectivePageSize, (currentPage + 1) * effectivePageSize)
  const selected = new Set(selectedKeys)
  const frameText = (frame: number | null): string => (frame === null ? 'rest' : `frame ${frame}`)

  return (
    <div data-testid="diagnostics-panel">
      {incompleteReasons.length > 0 ? (
        <div role="alert" data-testid="diagnostics-incomplete">
          Incomplete coverage — not an all-clear. {incompleteReasons.join('; ')}
          {suppressedEvents > 0 ? ` ${suppressedEvents} event(s) suppressed by budget.` : ''}
        </div>
      ) : null}
      <div data-testid="diagnostics-filters">
        <input
          data-testid="diagnostics-filter-query"
          type="search"
          value={query}
          placeholder="Filter key, class, part…"
          onChange={(change) => setQuery(change.target.value)}
        />
        <select
          data-testid="diagnostics-filter-class"
          value={classFilter}
          onChange={(change) => setClassFilter(change.target.value)}
        >
          <option value="all">All classes</option>
          {classes.map((cls) => (
            <option key={cls} value={cls}>{cls}</option>
          ))}
        </select>
        <label>
          <input
            data-testid="diagnostics-filter-intentional"
            type="checkbox"
            checked={hideIntentional}
            onChange={(change) => setHideIntentional(change.target.checked)}
          />
          Hide intentional
        </label>
        <label>
          <input
            data-testid="diagnostics-filter-defect"
            type="checkbox"
            checked={defectOnly}
            onChange={(change) => setDefectOnly(change.target.checked)}
          />
          Defects only
        </label>
      </div>
      {filtered.length === 0 ? (
        <div data-testid="diagnostics-no-matches">No diagnostic events match.</div>
      ) : (
        <ul data-testid="diagnostics-events">
          {pageRows.map((event) => (
            <li
              key={event.key}
              data-testid="diagnostic-event"
              data-key={event.key}
              data-class={event.class}
              data-selected={selected.has(event.key) ? 'true' : 'false'}
            >
              <span
                data-testid="diagnostic-swatch"
                style={{ background: event.presentation.color }}
                aria-hidden="true"
              >
                {event.presentation.icon}
              </span>
              <button
                type="button"
                data-testid="diagnostic-select"
                onClick={() => onSelect?.(event)}
              >
                {event.presentation.label} ({event.class}) @ {frameText(event.worstFrame)}
                {event.firstFrame !== event.worstFrame ? ` (first ${frameText(event.firstFrame)})` : ''}:{' '}
                {event.partIds.join(' + ')}
                {event.faceIds.length > 0 ? ` [${event.faceIds.join(', ')}]` : ''}
                {' '}— {event.severity}
                {event.intentional ? ` (intentional${event.intentionalReason ? `: ${event.intentionalReason}` : ''})` : ''}
                {event.detail ? ` — ${event.detail}` : ''}
              </button>
              <button
                type="button"
                data-testid="diagnostic-jump-worst"
                onClick={() => onJumpToWorst?.(jumpToWorstSample(event), event)}
              >
                Jump worst
              </button>
              {event.firstFrame !== event.worstFrame ? (
                <button
                  type="button"
                  data-testid="diagnostic-jump-first"
                  onClick={() => onJumpToFirst?.(jumpToFirstSample(event), event)}
                >
                  Jump first
                </button>
              ) : null}
              <button
                type="button"
                data-testid="diagnostic-isolate"
                onClick={() => onIsolate?.(isolateForEvent(event), event)}
              >
                Isolate
              </button>
              {onRerun !== undefined ? (
                <button
                  type="button"
                  data-testid="diagnostic-rerun"
                  onClick={() => onRerun(event)}
                >
                  Rerun
                </button>
              ) : null}
              {onAnnotateIntentional !== undefined && !event.intentional ? (
                <button
                  type="button"
                  data-testid="diagnostic-annotate"
                  onClick={() => onAnnotateIntentional(event)}
                >
                  Mark intentional
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <div data-testid="diagnostics-page-info">
        Page {currentPage + 1} of {pageCount} — {filtered.length} event(s)
        {suppressedEvents > 0 ? ` (${suppressedEvents} suppressed by budget)` : ''}
      </div>
      <button
        type="button"
        data-testid="diagnostics-page-prev"
        disabled={currentPage <= 0}
        onClick={() => setPage(Math.max(0, currentPage - 1))}
      >
        Previous
      </button>
      <button
        type="button"
        data-testid="diagnostics-page-next"
        disabled={currentPage >= pageCount - 1}
        onClick={() => setPage(Math.min(pageCount - 1, currentPage + 1))}
      >
        Next
      </button>
    </div>
  )
}

export default DiagnosticsPanel
