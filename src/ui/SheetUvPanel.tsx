/**
 * Paint-mode panel for custom paint sheets and numeric UV editing
 * (create-paint-sheet / project-uv / transform-uv). All operations run
 * through the shared pure ops in `../paint/sheetOps` (the same code the
 * MCP planner wraps); this component owns only form state, preview
 * computation and commit hand-off. Preview is reversible: it runs the
 * pure op on the committed document and shows the resulting loops as
 * an overlay, applied with one session commit or discarded by Cancel
 * or a selection change. Slot painting and pointer drawing elsewhere
 * in the texture canvas are untouched.
 */

import { useEffect, useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { SheetOpError } from '../paint/sheetOps'
import {
  applySheetRequest,
  computeSheetPreview,
  sheetLockControl,
  sheetPanelAvailability,
  sheetWarningsFor,
  uniqueSheetTextureId,
  type SheetPanelRequest,
  type SheetPreview,
} from './sheetPanelModel'

export interface SheetUvPreviewPolygon {
  faceId: string
  points: Array<{ x: number; y: number }>
}

export interface SheetUvPanelProps {
  document: ProjectDocument
  partId: string | null
  partIds: readonly string[]
  faceIds: readonly string[]
  viewState: PartViewState
  /** Commit the next document as one undo step; returns whether it applied. */
  onCommit: (next: ProjectDocument) => boolean
  /** Report the active preview overlay (texture + polygons) to the canvas. */
  onPreviewChange?: (
    preview: { textureId: string; polygons: SheetUvPreviewPolygon[] } | null,
  ) => void
  /** Report warning-highlight polygons for the target sheet to the canvas. */
  onWarningsChange?: (
    highlight: { textureId: string; polygons: SheetUvPreviewPolygon[] } | null,
  ) => void
}

type PreviewKind = 'project' | 'transform'

function numberOr(value: string, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export default function SheetUvPanel({
  document,
  partId,
  partIds,
  faceIds,
  viewState,
  onCommit,
  onPreviewChange,
  onWarningsChange,
}: SheetUvPanelProps) {
  const [createName, setCreateName] = useState('Paint Sheet')
  const [createWidth, setCreateWidth] = useState('1024')
  const [createHeight, setCreateHeight] = useState('512')
  const [createBg, setCreateBg] = useState('#2080ff')
  const [projectTextureId, setProjectTextureId] = useState('')
  const [plane, setPlane] = useState<'XY' | 'XZ' | 'ZY'>('XY')
  const [rectX, setRectX] = useState('0')
  const [rectY, setRectY] = useState('0')
  const [rectW, setRectW] = useState('512')
  const [rectH, setRectH] = useState('256')
  const [flipU, setFlipU] = useState(false)
  const [flipV, setFlipV] = useState(false)
  const [pivotX, setPivotX] = useState('0')
  const [pivotY, setPivotY] = useState('0')
  const [scaleX, setScaleX] = useState('1')
  const [scaleY, setScaleY] = useState('1')
  const [turns, setTurns] = useState('0')
  const [offsetX, setOffsetX] = useState('0')
  const [offsetY, setOffsetY] = useState('0')
  const [previewKind, setPreviewKind] = useState<PreviewKind | null>(null)
  const [commitError, setCommitError] = useState<string | null>(null)

  const availability = useMemo(
    () =>
      sheetPanelAvailability(
        document,
        { partId, partIds, faceIds },
        viewState,
      ),
    [document, partId, partIds, faceIds, viewState],
  )

  const selectionKey = `${partId ?? ''}|${faceIds.join(',')}`
  useEffect(() => {
    setPreviewKind(null)
    setCommitError(null)
  }, [selectionKey])

  const projectRequest: Extract<SheetPanelRequest, { kind: 'project' }> | null =
    partId === null
      ? null
      : {
          kind: 'project',
          partId,
          faceIds: [...faceIds],
          textureId:
            availability.sheetTextureId ??
            (projectTextureId !== '' ? projectTextureId : (availability.targetTextureIds[0] ?? '')),
          plane,
          rect: {
            x: Math.trunc(numberOr(rectX, 0)),
            y: Math.trunc(numberOr(rectY, 0)),
            width: Math.max(1, Math.trunc(numberOr(rectW, 1))),
            height: Math.max(1, Math.trunc(numberOr(rectH, 1))),
          },
          flipU,
          flipV,
        }

  const transformRequest: Extract<SheetPanelRequest, { kind: 'transform' }> | null =
    partId === null
      ? null
      : {
          kind: 'transform',
          partId,
          faceIds: [...faceIds],
          pivotPx: { x: numberOr(pivotX, 0), y: numberOr(pivotY, 0) },
          scale: { x: numberOr(scaleX, 1), y: numberOr(scaleY, 1) },
          quarterTurns: Math.trunc(numberOr(turns, 0)),
          offsetPx: {
            x: Math.trunc(numberOr(offsetX, 0)),
            y: Math.trunc(numberOr(offsetY, 0)),
          },
        }

  const preview: SheetPreview | null = useMemo(() => {
    if (previewKind === 'project' && projectRequest !== null) {
      return computeSheetPreview(document, projectRequest)
    }
    if (previewKind === 'transform' && transformRequest !== null) {
      return computeSheetPreview(document, transformRequest)
    }
    return null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKind, document, partId, faceIds.join(','), plane, rectX, rectY, rectW, rectH, flipU, flipV, pivotX, pivotY, scaleX, scaleY, turns, offsetX, offsetY, projectTextureId, availability.sheetTextureId])

  useEffect(() => {
    if (preview !== null && preview.ok) {
      onPreviewChange?.({
        textureId: preview.textureId,
        polygons: preview.polygons,
      })
    } else {
      onPreviewChange?.(null)
    }
  }, [preview, onPreviewChange])

  const warningsTextureId =
    availability.sheetTextureId ?? availability.targetTextureIds[0] ?? null
  const warnings = useMemo(
    () => sheetWarningsFor(document, warningsTextureId),
    [document, warningsTextureId],
  )
  const lockControl = useMemo(
    () => sheetLockControl(document, warningsTextureId),
    [document, warningsTextureId],
  )

  useEffect(() => {
    if (warnings !== null && warnings.highlightPolygons.length > 0) {
      onWarningsChange?.({
        textureId: warnings.textureId,
        polygons: warnings.highlightPolygons,
      })
    } else {
      onWarningsChange?.(null)
    }
  }, [warnings, onWarningsChange])

  const commit = (request: SheetPanelRequest) => {
    setCommitError(null)
    try {
      const next = applySheetRequest(document, request)
      if (onCommit(next)) {
        setPreviewKind(null)
      }
    } catch (error) {
      setCommitError(
        error instanceof SheetOpError ? error.message : 'UV edit failed',
      )
    }
  }

  const createEnabled = availability.createEnabled && partId !== null
  const onlyFaceId = faceIds.length === 1 ? faceIds[0] : null

  return (
    <div className="sheet-uv-panel" data-sheet-panel="">
      <div className="sheet-uv-section" data-sheet-create="">
        <h4>Paint sheet</h4>
        <label>
          Name
          <input
            data-sheet-name=""
            value={createName}
            onChange={(event) => setCreateName(event.target.value)}
            disabled={!createEnabled}
          />
        </label>
        <label>
          Width
          <input
            data-sheet-width=""
            inputMode="numeric"
            value={createWidth}
            onChange={(event) => setCreateWidth(event.target.value)}
            disabled={!createEnabled}
          />
        </label>
        <label>
          Height
          <input
            data-sheet-height=""
            value={createHeight}
            onChange={(event) => setCreateHeight(event.target.value)}
            disabled={!createEnabled}
          />
        </label>
        <label>
          Background
          <input
            type="color"
            data-sheet-background=""
            value={createBg}
            onChange={(event) => setCreateBg(event.target.value)}
            disabled={!createEnabled}
          />
        </label>
        <button
          type="button"
          data-sheet-create-apply=""
          disabled={!createEnabled || onlyFaceId === null}
          onClick={() => {
            if (partId === null || onlyFaceId === null) return
            const hex = /^#([0-9a-f]{6})$/i.exec(createBg)
            const background: [number, number, number, number] = hex
              ? [
                  parseInt(hex[1].slice(0, 2), 16),
                  parseInt(hex[1].slice(2, 4), 16),
                  parseInt(hex[1].slice(4, 6), 16),
                  255,
                ]
              : [32, 64, 128, 255]
            commit({
              kind: 'create',
              textureId: uniqueSheetTextureId(document, createName),
              name: createName,
              partId,
              faceId: onlyFaceId,
              width: Math.trunc(numberOr(createWidth, 1)),
              height: Math.trunc(numberOr(createHeight, 1)),
              background,
            })
          }}
        >
          Create sheet
        </button>
        {!availability.createEnabled && availability.createReason && (
          <span className="sheet-uv-reason" data-sheet-create-reason="">
            {availability.createReason}
          </span>
        )}
      </div>

      <div className="sheet-uv-section" data-sheet-project="">
        <h4>Project UVs</h4>
        <label>
          Sheet
          <select
            data-sheet-project-texture=""
            value={availability.sheetTextureId ?? projectTextureId}
            onChange={(event) => setProjectTextureId(event.target.value)}
            disabled={!availability.projectEnabled}
          >
            {availability.targetTextureIds.map((textureId) => (
              <option key={textureId} value={textureId}>
                {textureId}
              </option>
            ))}
          </select>
        </label>
        <label>
          Plane
          <select
            data-sheet-project-plane=""
            value={plane}
            onChange={(event) => setPlane(event.target.value as 'XY' | 'XZ' | 'ZY')}
            disabled={!availability.projectEnabled}
          >
            <option value="XY">XY</option>
            <option value="XZ">XZ</option>
            <option value="ZY">ZY</option>
          </select>
        </label>
        <label>
          X <input data-sheet-project-rect-x="" inputMode="numeric" value={rectX} onChange={(e) => setRectX(e.target.value)} disabled={!availability.projectEnabled} />
        </label>
        <label>
          Y <input data-sheet-project-rect-y="" inputMode="numeric" value={rectY} onChange={(e) => setRectY(e.target.value)} disabled={!availability.projectEnabled} />
        </label>
        <label>
          W <input data-sheet-project-rect-width="" inputMode="numeric" value={rectW} onChange={(e) => setRectW(e.target.value)} disabled={!availability.projectEnabled} />
        </label>
        <label>
          H <input data-sheet-project-rect-height="" inputMode="numeric" value={rectH} onChange={(e) => setRectH(e.target.value)} disabled={!availability.projectEnabled} />
        </label>
        <label>
          <input type="checkbox" data-sheet-project-flip-u="" checked={flipU} onChange={(e) => setFlipU(e.target.checked)} disabled={!availability.projectEnabled} />
          Flip U
        </label>
        <label>
          <input type="checkbox" data-sheet-project-flip-v="" checked={flipV} onChange={(e) => setFlipV(e.target.checked)} disabled={!availability.projectEnabled} />
          Flip V
        </label>
        <button
          type="button"
          data-sheet-project-preview=""
          disabled={!availability.projectEnabled}
          onClick={() => setPreviewKind('project')}
        >
          Preview
        </button>
        <button
          type="button"
          data-sheet-project-apply=""
          disabled={
            !availability.projectEnabled ||
            previewKind !== 'project' ||
            preview === null ||
            !preview.ok
          }
          onClick={() => {
            if (projectRequest !== null) commit(projectRequest)
          }}
        >
          Apply projection
        </button>
        {!availability.projectEnabled && availability.projectReason && (
          <span className="sheet-uv-reason" data-sheet-project-reason="">
            {availability.projectReason}
          </span>
        )}
      </div>

      <div className="sheet-uv-section" data-sheet-transform="">
        <h4>Transform UVs</h4>
        <label>
          Pivot X <input data-sheet-transform-pivot-x="" inputMode="numeric" value={pivotX} onChange={(e) => setPivotX(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <label>
          Pivot Y <input data-sheet-transform-pivot-y="" inputMode="numeric" value={pivotY} onChange={(e) => setPivotY(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <label>
          Scale X <input data-sheet-transform-scale-x="" inputMode="numeric" value={scaleX} onChange={(e) => setScaleX(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <label>
          Scale Y <input data-sheet-transform-scale-y="" inputMode="numeric" value={scaleY} onChange={(e) => setScaleY(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <label>
          Quarter turns
          <select data-sheet-transform-turns="" value={turns} onChange={(e) => setTurns(e.target.value)} disabled={!availability.transformEnabled}>
            <option value="0">0°</option>
            <option value="1">90° CW</option>
            <option value="2">180°</option>
            <option value="3">270° CW</option>
          </select>
        </label>
        <label>
          Offset X <input data-sheet-transform-offset-x="" inputMode="numeric" value={offsetX} onChange={(e) => setOffsetX(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <label>
          Offset Y <input data-sheet-transform-offset-y="" inputMode="numeric" value={offsetY} onChange={(e) => setOffsetY(e.target.value)} disabled={!availability.transformEnabled} />
        </label>
        <button
          type="button"
          data-sheet-transform-preview=""
          disabled={!availability.transformEnabled}
          onClick={() => setPreviewKind('transform')}
        >
          Preview
        </button>
        <button
          type="button"
          data-sheet-transform-apply=""
          disabled={
            !availability.transformEnabled ||
            previewKind !== 'transform' ||
            preview === null ||
            !preview.ok
          }
          onClick={() => {
            if (transformRequest !== null) commit(transformRequest)
          }}
        >
          Apply transform
        </button>
        {!availability.transformEnabled && availability.transformReason && (
          <span className="sheet-uv-reason" data-sheet-transform-reason="">
            {availability.transformReason}
          </span>
        )}
      </div>

      {previewKind !== null && preview !== null && !preview.ok && (
        <div className="sheet-uv-error" data-sheet-preview-error="" role="alert">
          {preview.error}
        </div>
      )}
      {previewKind !== null && (
        <button
          type="button"
          data-sheet-cancel=""
          onClick={() => setPreviewKind(null)}
        >
          Cancel preview
        </button>
      )}
      {commitError !== null && (
        <div className="sheet-uv-error" data-sheet-commit-error="" role="alert">
          {commitError}
        </div>
      )}
      {warnings !== null && (
        <div className="sheet-uv-section" data-sheet-warnings="">
          <h4>Layout warnings</h4>
          <span data-sheet-warnings-summary="">
            {warnings.outOfRangeFaceIds.length} out of range ·{' '}
            {warnings.degenerateFaceIds.length} degenerate ·{' '}
            {warnings.overlapPairCount} overlapping pairs
            {warnings.truncated ? ' · overlap search truncated' : ''}
          </span>
          {warnings.outOfRangeFaceIds.length > 0 && (
            <span data-sheet-warning-oob="">
              Out of range: {warnings.outOfRangeFaceIds.slice(0, 6).join(', ')}
              {warnings.outOfRangeFaceIds.length > 6 ? '…' : ''}
            </span>
          )}
          {warnings.degenerateFaceIds.length > 0 && (
            <span data-sheet-warning-degenerate="">
              Degenerate: {warnings.degenerateFaceIds.slice(0, 6).join(', ')}
              {warnings.degenerateFaceIds.length > 6 ? '…' : ''}
            </span>
          )}
          {warnings.overlapFaceIds.length > 0 && (
            <span data-sheet-warning-overlap="">
              Overlapping: {warnings.overlapFaceIds.slice(0, 6).join(', ')}
              {warnings.overlapFaceIds.length > 6 ? '…' : ''}
            </span>
          )}
          <button
            type="button"
            data-sheet-lock-toggle=""
            disabled={!lockControl.canToggle || warningsTextureId === null}
            onClick={() => {
              if (warningsTextureId === null) return
              const texture = document.textures.find(
                (candidate) => candidate.id === warningsTextureId,
              )
              commit({
                kind: 'set-layout',
                textureId: warningsTextureId,
                regions: (texture?.layout?.regions ?? []).map((region) => ({
                  ...region,
                })),
                locked: !lockControl.locked,
              })
            }}
          >
            {lockControl.locked ? 'Unlock layout' : 'Lock layout'}
          </button>
          {!lockControl.canToggle && lockControl.reason && (
            <span className="sheet-uv-reason" data-sheet-lock-reason="">
              {lockControl.reason}
            </span>
          )}
        </div>
      )}
      <span className="sheet-uv-target" data-sheet-target="">
        {availability.sheetTextureId ?? availability.targetTextureIds[0] ?? 'no sheet'}
      </span>
    </div>
  )
}
