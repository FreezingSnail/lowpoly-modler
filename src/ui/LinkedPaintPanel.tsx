/**
 * Linked-copy paint panel (REI.4).
 *
 * Sits beside the existing paint tools. It never authors pixels itself: it
 * names the copy whose faces the current selection belongs to, lets the
 * artist mark mapped faces copy-local (or release them) through the normal
 * DSL commands, shows the source face behind every marking, and preflights a
 * refresh so an incompatible source cannot silently drop authored paint.
 */

import { useState } from 'react'
import {
  paintLinkCopyScope,
  paintLinkRefreshRisk,
  paintLinkSourceScope,
  type PaintLinkCopyRow,
  type PaintLinkedModel,
} from './linkedPaintModel'

/** Result of one panel action, rendered inline and mirrored to the status bar. */
export interface PaintLinkedFeedback {
  ok: boolean
  /** Stable DSL issue code, e.g. `paint-override-conflict`. */
  code?: string
  message: string
}

export interface PaintLinkedPanelProps {
  model: PaintLinkedModel
  initialFeedback?: PaintLinkedFeedback | null
  /** Mark selected copy faces as copy-local (set-instance-paint-override). */
  onProtectFaces: (copyRootId: string, faceIds: string[]) => PaintLinkedFeedback
  /** Release listed faces, or every marking when `faceIds` is omitted. */
  onResetFaces: (copyRootId: string, faceIds?: string[]) => PaintLinkedFeedback
  /** Preflight, then refresh only when the source layout is compatible. */
  onRefresh: (copyRootId: string) => PaintLinkedFeedback
  onDetach: (copyRootId: string) => PaintLinkedFeedback
  onSelectSource: (copyRootId: string) => void
  onSelectCopy: (copyRootId: string) => void
}

const CONFLICT_CODES = new Set([
  'paint-override-conflict',
  'unknown-instance',
  'topology-mismatch',
  'linked-instance',
])

function faceLabel(row: PaintLinkCopyRow['faces'][number]): string {
  const copy =
    row.copyFaceIndex > 0
      ? `${row.copyPartName} · face ${row.copyFaceIndex}`
      : row.copyPartName
  const source =
    row.sourceFaceIndex > 0
      ? `${row.sourcePartName} · face ${row.sourceFaceIndex}`
      : row.sourcePartName
  return `${copy} ← ${source}`
}

function Feedback({ feedback }: { feedback: PaintLinkedFeedback | null }) {
  if (feedback === null) return null
  return (
    <p
      className={
        feedback.ok
          ? 'panel-hint paint-link-feedback'
          : 'panel-hint paint-link-feedback paint-link-feedback--error'
      }
      role="status"
      aria-live="polite"
      data-paint-link-feedback={feedback.ok ? 'ok' : 'error'}
      data-paint-link-code={feedback.code ?? ''}
    >
      {feedback.message}
    </p>
  )
}

export default function PaintLinkedPanel({
  model,
  initialFeedback = null,
  onProtectFaces,
  onResetFaces,
  onRefresh,
  onDetach,
  onSelectSource,
  onSelectCopy,
}: PaintLinkedPanelProps) {
  const [feedback, setFeedback] = useState<PaintLinkedFeedback | null>(
    initialFeedback,
  )
  const [pickedFaceId, setPickedFaceId] = useState('')

  if (model.kind === 'none') return null

  const act = (run: () => PaintLinkedFeedback): void => {
    let next: PaintLinkedFeedback
    try {
      next = run()
    } catch (error) {
      next = {
        ok: false,
        message:
          error instanceof Error ? error.message : 'The linked paint action failed',
      }
    }
    setFeedback(next)
  }

  const conflict = feedback !== null && !feedback.ok &&
    feedback.code !== undefined && CONFLICT_CODES.has(feedback.code)
  const risk = paintLinkRefreshRisk(model)

  if (model.kind === 'source') {
    return (
      <section
        className="panel-section paint-link-panel"
        aria-label="Linked source paint"
        data-paint-linked-panel="source"
        data-paint-linked-source={model.sourceGroupId}
      >
        <h2>Linked source paint</h2>
        <p className="panel-hint" data-paint-link-scope="source">
          {paintLinkSourceScope(model)}
        </p>
        {model.missingSourceFaceCount > 0 && (
          <p
            className="panel-hint paint-link-feedback paint-link-feedback--error"
            data-paint-link-missing-sources={model.missingSourceFaceCount}
          >
            {risk.blocked ? risk.reason : ''}
          </p>
        )}
        <ul className="paint-link-copy-list" aria-label="Linked copies">
          {model.copies.map((copy) => (
            <li
              key={copy.copyRootId}
              data-paint-link-copy-row={copy.copyRootId}
              data-paint-link-status={copy.status}
            >
              <span className="paint-link-copy-name">{copy.copyName}</span>
              <span className="paint-link-copy-meta">
                {copy.status} · {copy.overrideCount} copy-local{' '}
                {copy.overrideCount === 1 ? 'face' : 'faces'}
              </span>
              <button
                type="button"
                data-paint-link-select-copy={copy.copyRootId}
                onClick={() => onSelectCopy(copy.copyRootId)}
              >
                Select copy
              </button>
            </li>
          ))}
        </ul>
        <p className="panel-hint">
          Select a copy to mark or release copy-local faces. Paint made here
          follows every unprotected copy on refresh.
        </p>
      </section>
    )
  }

  const { copy } = model
  const mappedRows = copy.faces.filter(
    (row) => row.copyMapped && row.sourceMapped,
  )
  const protectedRows = copy.faces.filter((row) => row.protected)
  const pickedRow =
    pickedFaceId === ''
      ? null
      : (mappedRows.find((row) => row.copyFaceId === pickedFaceId) ?? null)
  const selectedCount = model.selectedMappedFaceIds.length

  return (
    <section
      className="panel-section paint-link-panel"
      aria-label="Linked copy paint"
      data-paint-linked-panel="copy"
      data-paint-linked-copy={copy.copyRootId}
      data-paint-linked-status={copy.status}
    >
      <h2>Linked copy paint</h2>
      <p className="panel-hint" data-paint-link-scope="copy">
        {paintLinkCopyScope(model)}
      </p>

      <div className="paint-link-actions" role="group" aria-label="Copy local markings">
        <button
          type="button"
          data-paint-link-protect-selected=""
          disabled={selectedCount === 0}
          title={
            selectedCount === 0
              ? 'Select one or more mapped faces in the viewport or 2D canvas'
              : 'Keep these copy pixels when the source refreshes'
          }
          onClick={() =>
            act(() => onProtectFaces(copy.copyRootId, model.selectedMappedFaceIds))
          }
        >
          Mark {selectedCount === 0 ? 'selected' : `${selectedCount} selected`}{' '}
          face{selectedCount === 1 ? '' : 's'} copy-local
        </button>
        <button
          type="button"
          data-paint-link-source=""
          onClick={() => onSelectSource(copy.copyRootId)}
        >
          Show source
        </button>
        <button
          type="button"
          data-paint-link-reset-all=""
          disabled={copy.overrideCount === 0}
          onClick={() => act(() => onResetFaces(copy.copyRootId))}
        >
          Reset all markings
        </button>
        <button
          type="button"
          data-paint-link-refresh=""
          disabled={risk.blocked}
          title={
            risk.blocked
              ? risk.reason
              : 'Check the source layout, then copy source paint into unprotected faces'
          }
          onClick={() => act(() => onRefresh(copy.copyRootId))}
        >
          Refresh from source
        </button>
        <button
          type="button"
          data-paint-link-detach=""
          onClick={() => act(() => onDetach(copy.copyRootId))}
        >
          Detach copy
        </button>
      </div>

      {risk.blocked && (
        <p
          className="panel-hint paint-link-feedback paint-link-feedback--error"
          data-paint-link-risk="missing-source"
        >
          {risk.reason}
        </p>
      )}

      <label className="paint-link-picker">
        <span>Copy face</span>
        <select
          aria-label="Mapped copy face"
          data-paint-link-face-picker=""
          value={pickedFaceId}
          disabled={mappedRows.length === 0}
          onChange={(event) => setPickedFaceId(event.target.value)}
        >
          <option value="">
            {mappedRows.length === 0 ? 'No mapped faces' : 'Choose a mapped face…'}
          </option>
          {mappedRows.map((row) => (
            <option
              key={row.copyFaceId}
              value={row.copyFaceId}
              data-paint-link-face-option={row.copyFaceId}
            >
              {row.protected ? '✓ ' : ''}
              {faceLabel(row)}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-paint-link-protect-picked=""
          disabled={pickedRow === null || pickedRow.protected}
          onClick={() => act(() => onProtectFaces(copy.copyRootId, [pickedRow!.copyFaceId]))}
        >
          Mark face copy-local
        </button>
      </label>

      {copy.facesTruncated && (
        <p className="panel-hint" data-paint-link-truncated="">
          Showing the first {copy.faces.length} of {copy.mappedFaceCount} mapped
          faces; select faces in the viewport for the rest.
        </p>
      )}

      {protectedRows.length > 0 && (
        <ul className="paint-link-marking-list" aria-label="Copy-local markings">
          {protectedRows.map((row) => (
            <li
              key={`${row.sourcePartId}:${row.sourceFaceId}`}
              data-paint-link-row={`${row.sourcePartId}/${row.sourceFaceId}`}
              data-paint-link-row-protected="true"
              data-paint-link-row-missing={
                row.sourcePresent && row.copyPresent ? undefined : 'true'
              }
            >
              <span className="paint-link-row-label">{faceLabel(row)}</span>
              {!row.sourcePresent && (
                <span className="paint-link-row-warning">
                  source face missing — refresh blocked
                </span>
              )}
              {row.copyFaceId !== '' && (
                <button
                  type="button"
                  data-paint-link-reset={row.copyFaceId}
                  onClick={() =>
                    act(() => onResetFaces(copy.copyRootId, [row.copyFaceId]))
                  }
                >
                  Reset
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {copy.overrideCount === 0 && (
        <p className="panel-hint" data-paint-link-empty="">
          No copy-local markings yet. Painting this copy follows the source
          until a face is marked here.
        </p>
      )}

      <Feedback feedback={feedback} />
      {conflict && (
        <p className="panel-hint" data-paint-link-resolution="">
          Resolve before refresh: release the conflicting markings or detach the
          copy. Other copies are untouched either way.
        </p>
      )}
    </section>
  )
}
