/**
 * GLB export choices dialog (Model + Animations / Model Only / Animation
 * Library).
 *
 * The snapshot is frozen when the toolbar Export GLB button opens this
 * dialog: one committed document, read for eligibility at open. Exporting
 * sends that exact snapshot through the same exporter and save path as the
 * previous one-click bundled export — browser download or the desktop
 * native save — so web and desktop runs validate identically and any staged
 * viewport pose (kept outside the committed document) cannot leak into the
 * rest model or the exported keys. A cancelled desktop save or a failed
 * export keeps the dialog open with the outcome inline; only a completed
 * save (or Cancel/Escape) closes it.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type {
  ExportProjectGlbOptions,
  GlbExportMode,
} from '../export/sharedRigExport'
import { glbFileName } from './exportFile'
import {
  GLB_EXPORT_CHOICES,
  assetCheckRootOptions,
  buildGlbDeliveryCheck,
  buildGlbExportPlan,
  gameDeliveryIssueTarget,
  canExportGlb,
  defaultGlbLibrarySelection,
  glbExportRequest,
  summarizeAssetCheck,
  summarizeAssetCheckCoverage,
  toggleGlbLibraryClip,
  type GlbExportPlan,
} from './glbExportDialogModel'
import {
  AssetCheckError,
  analyzeAsset,
  type AssetCheckLimits,
} from '../scripting/assetCheck'

/** Everything frozen when the dialog opens. */
export interface GlbExportDialogSnapshot {
  readonly document: ProjectDocument
  /** Project generation at open; a replacement closes the dialog. */
  readonly generation: number
}

/** Outcome of one save attempt handed back by the host app. */
export type GlbExportOutcome =
  | { status: 'exported'; filename: string }
  | { status: 'cancelled' }

export interface GlbExportDialogProps {
  snapshot: GlbExportDialogSnapshot
  /** Initial mode; defaults to the bundled Model + Animations export. */
  initialMode?: GlbExportMode
  onClose: () => void
  onStatus: (message: string) => void
  /** R6: focus/select a node (or clip) named by a delivery-check finding. */
  onFocusNode?: (nodeId: string, issueId: string) => void
  /**
   * Export the frozen snapshot with these options. Resolves with the saved
   * filename, or `cancelled` when the desktop save dialog was dismissed;
   * rejects with the exporter/native message on failure.
   */
  onExport: (options: ExportProjectGlbOptions) => Promise<GlbExportOutcome>
}

export default function GlbExportDialog({
  snapshot,
  initialMode = 'model-with-animations',
  onClose,
  onStatus,
  onFocusNode,
  onExport,
}: GlbExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)

  const plan: GlbExportPlan = useMemo(
    () => buildGlbExportPlan(snapshot.document),
    [snapshot.document],
  )
  const [mode, setMode] = useState<GlbExportMode>(initialMode)
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>(() =>
    defaultGlbLibrarySelection(plan),
  )
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [cancelMessage, setCancelMessage] = useState<string | null>(null)

  const canExport = canExportGlb(plan, mode, selectedClipIds)
  const filename = glbFileName(snapshot.document.name, mode)

  const assetRoots = useMemo(
    () => assetCheckRootOptions(snapshot.document),
    [snapshot.document],
  )
  const [assetRootId, setAssetRootId] = useState<string | null>(
    assetRoots[0] ?? null,
  )
  const [assetMaxSpan, setAssetMaxSpan] = useState('')
  const [assetMaxMeshes, setAssetMaxMeshes] = useState('')
  const [assetMaxSurfaces, setAssetMaxSurfaces] = useState('')
  const [assetMaxTriangles, setAssetMaxTriangles] = useState('')
  const [assetMaxMaterials, setAssetMaxMaterials] = useState('')
  const [assetMaxTextures, setAssetMaxTextures] = useState('')
  const [assetRefreshTick, setAssetRefreshTick] = useState(0)
  const deliveryInputKey = [assetRootId ?? '', assetMaxSpan, assetMaxMeshes, assetMaxSurfaces, assetMaxTriangles, assetMaxMaterials, assetMaxTextures, mode, mode === 'animation-library' ? selectedClipIds.join(',') : ''].join('|')
  const [checkedDeliveryKey, setCheckedDeliveryKey] = useState(deliveryInputKey)
  const deliveryStale = checkedDeliveryKey !== deliveryInputKey
  const delivery = useMemo(
    () =>
      buildGlbDeliveryCheck(snapshot.document, {
        rootGroupId: assetRootId,
        mode,
        profile: 'game',
        rawLimits: {
          maxSpan: assetMaxSpan,
          maxMeshes: assetMaxMeshes,
          maxSurfaces: assetMaxSurfaces,
          maxTriangles: assetMaxTriangles,
          maxMaterials: assetMaxMaterials,
          maxTextures: assetMaxTextures,
        },
        selectedClipIds: mode === 'animation-library' ? selectedClipIds : undefined,
        checkedContextHash: deliveryStale ? 'stale-inputs' : undefined,
      }),
    // checkedDeliveryKey/deliveryStale MUST be deps: Refresh clears the
    // stale banner by setting checkedDeliveryKey, and the memo then has to
    // recompute a fresh (non-stale) verdict instead of returning the cached
    // stale one.
    [snapshot.document, assetRootId, assetMaxSpan, assetMaxMeshes, assetMaxSurfaces, assetMaxTriangles, assetMaxMaterials, assetMaxTextures, mode, selectedClipIds, checkedDeliveryKey, deliveryStale, assetRefreshTick],
  )
  const assetReport = useMemo(() => {
    void assetRefreshTick
    if (assetRootId === null) {
      return null
    }
    const limits: AssetCheckLimits = {}
    const span = Number(assetMaxSpan)
    if (assetMaxSpan.trim() !== '' && Number.isFinite(span) && span > 0) {
      limits.maxSpanM = span
    }
    const meshes = Number(assetMaxMeshes)
    if (
      assetMaxMeshes.trim() !== '' &&
      Number.isSafeInteger(meshes) &&
      meshes >= 0
    ) {
      limits.maxMeshes = meshes
    }
    const surfaces = Number(assetMaxSurfaces)
    if (
      assetMaxSurfaces.trim() !== '' &&
      Number.isSafeInteger(surfaces) &&
      surfaces >= 0
    ) {
      limits.maxSurfaces = surfaces
    }
    try {
      return analyzeAsset(snapshot.document, assetRootId, limits)
    } catch (error) {
      return {
        error:
          error instanceof AssetCheckError || error instanceof Error
            ? error.message
            : 'Asset check failed',
      } as const
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    snapshot.document,
    assetRootId,
    assetMaxSpan,
    assetMaxMeshes,
    assetMaxSurfaces,
    assetRefreshTick,
  ])

  // Native modal dialog, matching the turntable dialog: background clicks
  // and focus are blocked while open, and Escape routes through Cancel.
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) {
      return
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
    closeButtonRef.current?.focus()
    return () => {
      if (dialog.open) {
        dialog.close()
      }
    }
  }, [])

  const chooseMode = (next: GlbExportMode): void => {
    setExportError(null)
    setCancelMessage(null)
    setMode(next)
  }

  const handleExport = async (): Promise<void> => {
    if (!canExport || exporting) {
      return
    }
    setExporting(true)
    setExportError(null)
    setCancelMessage(null)

    let outcome: GlbExportOutcome
    try {
      outcome = await onExport(
        glbExportRequest(plan, mode, selectedClipIds),
      )
    } catch (error) {
      setExportError(
        error instanceof Error ? error.message : 'Could not export GLB',
      )
      onStatus('Export failed · project preserved')
      setExporting(false)
      return
    }

    setExporting(false)
    if (outcome.status === 'cancelled') {
      // No file was written and the previous status is kept, matching the
      // one-click export's cancelled-dialog behavior; the dialog stays open
      // so the user can retry a save or change the choice.
      setCancelMessage('Save cancelled · no file was written.')
      return
    }

    onStatus(`Exported ${outcome.filename}`)
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      className="glb-export-dialog"
      aria-labelledby="glb-export-dialog-title"
      aria-describedby="glb-export-dialog-description"
      data-glb-export-dialog=""
      data-glb-export-mode={mode}
      onCancel={(event) => {
        event.preventDefault()
        if (!exporting) {
          onClose()
        }
      }}
    >
      <div className="glb-export-dialog-body">
        <header className="glb-export-dialog-header">
          <div>
            <h2 id="glb-export-dialog-title">Export GLB</h2>
            {snapshot.document.clips.some((clip) => clip.textureKeys?.length) && (
              <p role="note">GLB uses base paint. Animated texture changes stay in the native project.</p>
            )}
            <p className="glb-export-dialog-subtitle">
              {snapshot.document.name} · committed snapshot — a staged
              viewport pose is not included
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="glb-export-close"
            data-glb-export-close=""
            disabled={exporting}
            onClick={onClose}
          >
            Close
          </button>
        </header>

        <p id="glb-export-dialog-description" className="glb-export-text">
          Choose what the GLB contains. All three shapes run the same
          exporter validation; the web download and the desktop save write
          the same bytes.
        </p>

        <fieldset className="glb-export-modes">
          <legend>Contents</legend>
          {GLB_EXPORT_CHOICES.map((choice) => (
            <label key={choice.mode} className="glb-export-choice">
              <input
                type="radio"
                name="glb-export-mode"
                data-glb-export-mode-option={choice.mode}
                value={choice.mode}
                checked={mode === choice.mode}
                disabled={exporting}
                onChange={() => chooseMode(choice.mode)}
              />
              <span>
                <strong>{choice.label}</strong>
                <small>{choice.description}</small>
              </span>
            </label>
          ))}
        </fieldset>

        {plan.rigProblems.length > 0 && (
          <div
            className="glb-export-message glb-export-message--error"
            data-glb-export-rig-problems=""
            role="alert"
          >
            {plan.rigProblems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </div>
        )}

        {plan.libraryGateNote !== null && (
          <p className="glb-export-text" data-glb-export-profile-note="">
            Export profile: <strong>{plan.profile}</strong> — {plan.libraryGateNote}
          </p>
        )}

        {mode === 'animation-library' && (
          <fieldset className="glb-export-clips">
            <legend>Clips for the animation library</legend>
            {plan.clipRows.length === 0 ? (
              <p className="glb-export-text" data-glb-export-no-clips="">
                This project has no clips. Create and key a clip on a rig
                control first.
              </p>
            ) : (
              plan.clipRows.map((row) => (
                <label key={row.clipId} className="glb-export-clip">
                  <input
                    type="checkbox"
                    data-glb-export-clip={row.clipId}
                    checked={selectedClipIds.includes(row.clipId)}
                    disabled={!row.eligible || exporting}
                    onChange={() =>
                      setSelectedClipIds((current) =>
                        toggleGlbLibraryClip(plan, current, row.clipId),
                      )
                    }
                  />
                  <span>
                    <strong>{row.clipName}</strong>
                    {row.runtimeName !== null &&
                      row.runtimeName !== row.clipName && (
                        <small> exports as “{row.runtimeName}”</small>
                      )}
                    {row.reason !== null && (
                      <small
                        className="glb-export-clip-reason"
                        data-glb-export-clip-reason={row.clipId}
                      >
                        {row.reason}
                      </small>
                    )}
                  </span>
                </label>
              ))
            )}
            {plan.clipRows.length > 0 &&
              plan.eligibleClipIds.length === 0 && (
                <p className="glb-export-text" data-glb-export-no-eligible="">
                  No clip is eligible yet — an animation library needs at
                  least one clip whose targets are all registered shared rig
                  controls.
                </p>
              )}
          </fieldset>
        )}

          <fieldset className="glb-export-asset-check" data-asset-check="">
            <legend>Asset check</legend>
            {assetRoots.length === 0 && (
              <p className="glb-export-text" data-asset-check-no-root="" role="status">
                No top-level root group — delivery check below covers the
                delivered document (an empty project fails it).
              </p>
            )}
            <label>
              Root
              <select
                data-asset-check-root=""
                value={assetRootId ?? ''}
                disabled={assetRoots.length === 0}
                onChange={(event) => setAssetRootId(event.target.value)}
              >
                {assetRoots.map((rootId) => (
                  <option key={rootId} value={rootId}>
                    {rootId}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Max span (m)
              <input
                data-asset-check-max-span=""
                inputMode="decimal"
                value={assetMaxSpan}
                onChange={(event) => setAssetMaxSpan(event.target.value)}
              />
            </label>
            <label>
              Max meshes
              <input
                data-asset-check-max-meshes=""
                inputMode="numeric"
                value={assetMaxMeshes}
                onChange={(event) => setAssetMaxMeshes(event.target.value)}
              />
            </label>
            <label>
              Max surfaces
              <input
                data-asset-check-max-surfaces=""
                inputMode="numeric"
                value={assetMaxSurfaces}
                onChange={(event) => setAssetMaxSurfaces(event.target.value)}
              />
            </label>
            <label>
              Max triangles
              <input
                data-asset-check-max-triangles=""
                inputMode="numeric"
                value={assetMaxTriangles}
                onChange={(event) => setAssetMaxTriangles(event.target.value)}
              />
            </label>
            <label>
              Max materials
              <input
                data-asset-check-max-materials=""
                inputMode="numeric"
                value={assetMaxMaterials}
                onChange={(event) => setAssetMaxMaterials(event.target.value)}
              />
            </label>
            <label>
              Max textures
              <input
                data-asset-check-max-textures=""
                inputMode="numeric"
                value={assetMaxTextures}
                onChange={(event) => setAssetMaxTextures(event.target.value)}
              />
            </label>
            <button
              type="button"
              data-asset-check-refresh=""
              onClick={() => {
                setAssetRefreshTick((tick) => tick + 1)
                setCheckedDeliveryKey(deliveryInputKey)
              }}
            >
              Refresh check
            </button>
            {deliveryStale && (
              <p
                className="glb-export-message"
                data-game-delivery-stale=""
                role="status"
                aria-live="polite"
              >
                Delivery check is stale — root, limits or mode changed since it ran. Refresh to re-check.
              </p>
            )}
            <div data-game-delivery="" data-game-delivery-verdict={delivery.verdict}>
              <p className="glb-export-text" data-game-delivery-summary="">
                Game delivery: <strong>{delivery.verdict}</strong> ({delivery.profile}) —{' '}
                scope {delivery.scope}, coverage {delivery.coverage}
                {delivery.legacyPass !== null ? `, legacy asset-check ${delivery.legacyPass ? 'pass' : 'fail'}` : ''}
              </p>
              <p className="glb-export-text" data-game-delivery-counts="">
                {delivery.counts.meshes ?? '?'} meshes · {delivery.counts.surfaces ?? '?'} surfaces ·{' '}
                {delivery.counts.triangles ?? '?'} triangles · {delivery.counts.materials ?? '?'} materials ·{' '}
                {delivery.counts.textures ?? '?'} textures · {delivery.counts.joints} joints ·{' '}
                {delivery.counts.tracks} tracks
              </p>
              <ul className="glb-export-asset-check-items" data-game-delivery-issues="">
                {delivery.issues.map((issue) => {
                  const target = gameDeliveryIssueTarget(issue)
                  return (
                    <li key={issue.id} data-game-delivery-issue={issue.code} data-game-delivery-severity={issue.severity}>
                      {target !== null ? (
                        <button
                          type="button"
                          data-game-delivery-issue-button={issue.id}
                          aria-label={`Select ${target}: ${issue.message}`}
                          onClick={() => onFocusNode?.(target, issue.id)}
                        >
                          {issue.severity}: {issue.message} [{target}]
                        </button>
                      ) : (
                        <span>{issue.severity}: {issue.message}</span>
                      )}
                    </li>
                  )
                })}
                {delivery.issues.length === 0 && (
                  <li data-game-delivery-issue="none">No delivery issues.</li>
                )}
              </ul>
              <ul className="glb-export-asset-check-items" data-game-delivery-checks="">
                {delivery.checks
                  .filter((check) => check.status !== 'pass')
                  .map((check) => (
                    <li key={check.id} data-game-delivery-check={check.id} data-game-delivery-check-state={check.status}>
                      {check.id} {check.status.toUpperCase()} — {check.message}
                    </li>
                  ))}
              </ul>
            </div>
            {assetReport !== null && 'error' in assetReport && (
              <p
                className="glb-export-message glb-export-message--error"
                data-asset-check-error=""
                role="alert"
              >
                {assetReport.error}
              </p>
            )}
            {assetReport !== null && !('error' in assetReport) && (
              <>
                <p
                  className="glb-export-text"
                  data-asset-check-coverage=""
                  data-asset-check-coverage-state={assetReport.coverage}
                  data-asset-check-measurement-state={assetReport.measurement.state}
                >
                  {summarizeAssetCheckCoverage(assetReport)}
                </p>
                <ul className="glb-export-asset-check-items" data-asset-check-items="">
                  {summarizeAssetCheck(assetReport).map((line) => (
                    <li key={line} data-asset-check-item="">
                      {line}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </fieldset>

        <p className="glb-export-text" data-glb-export-filename="">
          File: <strong>{filename}</strong>
        </p>

        {exportError !== null && (
          <p
            className="glb-export-message glb-export-message--error"
            data-glb-export-error=""
            role="alert"
          >
            {exportError}
          </p>
        )}
        {cancelMessage !== null && (
          <p
            className="glb-export-message"
            data-glb-export-cancelled=""
            role="status"
            aria-live="polite"
          >
            {cancelMessage}
          </p>
        )}

        <div className="glb-export-actions">
          <button
            type="button"
            data-glb-export-confirm=""
            disabled={!canExport || exporting}
            aria-busy={exporting}
            onClick={() => void handleExport()}
          >
            {exporting ? 'Exporting…' : 'Export GLB'}
          </button>
          <button
            type="button"
            data-glb-export-cancel=""
            disabled={exporting}
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
      </div>
    </dialog>
  )
}
