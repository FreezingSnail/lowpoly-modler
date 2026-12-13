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

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { SheetOpError } from '../paint/sheetOps'
import {
  PATTERN_PRESETS,
  applySheetRequest,
  buildPatternPresetCommand,
  computeSheetPreview,
  previewPatternPreset,
  sheetFaceResolution,
  sheetLockControl,
  sheetPanelAvailability,
  sheetWarningsFor,
  uniqueSheetTextureId,
  type PatternPresetId,
  type SheetPanelRequest,
  type SheetPreview,
} from './sheetPanelModel'
import {
  SheetPreviewController,
  decodePngImage,
  type PngDecoder,
  type SheetPreviewState,
} from './sheetPreview'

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
  /** Report the active alternate-PNG preview payload to the canvas/App. */
  onPaintJobPreviewChange?: (
    preview: {
      textureId: string
      pixels: Uint8Array
      width: number
      height: number
    } | null,
  ) => void
  /** Session generation; a change resets any active PNG preview. */
  sheetPreviewGeneration?: number
  /** Texture id of the active external live link, if any. */
  sheetPreviewLinkTextureId?: string | null
  /** Injectable PNG decoder for tests; defaults to the browser decoder. */
  decodePng?: PngDecoder
}

type PreviewKind = 'project' | 'transform' | 'pattern'

function numberOr(value: string, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function hexToRgba(hexColor: string): [number, number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(hexColor)
  return hex
    ? [
        parseInt(hex[1].slice(0, 2), 16),
        parseInt(hex[1].slice(2, 4), 16),
        parseInt(hex[1].slice(4, 6), 16),
        255,
      ]
    : [200, 30, 30, 255]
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
  onPaintJobPreviewChange,
  sheetPreviewGeneration,
  sheetPreviewLinkTextureId = null,
  decodePng = decodePngImage,
}: SheetUvPanelProps) {
  const [createName, setCreateName] = useState('Paint Sheet')
  const [createWidth, setCreateWidth] = useState('1024')
  const [createHeight, setCreateHeight] = useState('512')
  const [createBg, setCreateBg] = useState('#2080ff')
  const [createFill, setCreateFill] = useState(false)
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
  const [patternPresetId, setPatternPresetId] = useState<PatternPresetId>('window-grid')
  const [patternSeed, setPatternSeed] = useState('1')
  const [patternColorA, setPatternColorA] = useState('#c81e1e')
  const [patternColorB, setPatternColorB] = useState('#46505a')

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

  // Alternate-PNG preview against the locked target sheet. The
  // controller owns the decoded pixels + GPU texture; this component
  // mirrors its lifecycle into canvas/App report callbacks.
  const previewControllerRef = useRef<SheetPreviewController | null>(null)
  if (previewControllerRef.current === null) {
    previewControllerRef.current = new SheetPreviewController()
  }
  const previewController = previewControllerRef.current
  const [paintJobPreview, setPaintJobPreview] =
    useState<SheetPreviewState | null>(null)
  const [paintJobError, setPaintJobError] = useState<string | null>(null)
  const [paintJobNotice, setPaintJobNotice] = useState<string | null>(null)
  const pngInputRef = useRef<HTMLInputElement | null>(null)
  const previewTargetTextureId =
    availability.sheetTextureId ?? availability.targetTextureIds[0] ?? null
  const previewTargetLocked =
    previewTargetTextureId !== null &&
    document.textures.find((t) => t.id === previewTargetTextureId)?.layout
      ?.locked === true

  const reportPaintJob = (state: SheetPreviewState | null) => {
    setPaintJobPreview(state)
    onPaintJobPreviewChange?.(
      state === null
        ? null
        : {
            textureId: state.textureId,
            pixels: state.pixels,
            width: state.width,
            height: state.height,
          },
    )
  }

  // Layout drift on any newer document ends the preview.
  const documentRefForPreview = useRef(document)
  documentRefForPreview.current = document
  useEffect(() => {
    if (previewController.checkDrift(document)) {
      setPaintJobPreview(null)
      setPaintJobNotice(previewController.notice)
      onPaintJobPreviewChange?.(null)
    }
    // Runs on every committed document change while mounted.
  })

  // Project replacement (generation change) ends the preview.
  const prevGenerationRef = useRef(sheetPreviewGeneration)
  useEffect(() => {
    if (prevGenerationRef.current !== sheetPreviewGeneration) {
      prevGenerationRef.current = sheetPreviewGeneration
      previewController.resetForReplacement()
      setPaintJobPreview(null)
      setPaintJobNotice(previewController.notice)
      onPaintJobPreviewChange?.(null)
    }
  }, [sheetPreviewGeneration, previewController, onPaintJobPreviewChange])

  // Live-link change for the previewed texture ends the preview.
  const prevLinkTextureIdRef = useRef<string | null>(sheetPreviewLinkTextureId)
  useEffect(() => {
    const previous = prevLinkTextureIdRef.current
    if (previous !== sheetPreviewLinkTextureId) {
      prevLinkTextureIdRef.current = sheetPreviewLinkTextureId
      if (previous !== null) {
        previewController.resetForLinkChange(previous)
        if (previewController.preview === null) {
          setPaintJobPreview(null)
          setPaintJobNotice(previewController.notice)
          onPaintJobPreviewChange?.(null)
        }
      }
    }
  }, [sheetPreviewLinkTextureId, previewController, onPaintJobPreviewChange])

  useEffect(
    () => () => {
      previewController.dispose()
      onPaintJobPreviewChange?.(null)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  const startPaintJobPreview = async (file: File | Blob) => {
    if (previewTargetTextureId === null) {
      return
    }
    setPaintJobError(null)
    setPaintJobNotice(null)
    try {
      const state = await previewController.start(
        document,
        previewTargetTextureId,
        () => decodePng(file),
      )
      if (state !== null) {
        reportPaintJob(state)
      }
    } catch (error) {
      setPaintJobError(
        error instanceof Error ? error.message : 'Preview PNG failed to load',
      )
    }
  }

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
  const faceResolution = onlyFaceId === null
    ? null
    : sheetFaceResolution(document, onlyFaceId)
  const patternCommand = onlyFaceId === null
    ? null
    : buildPatternPresetCommand(patternPresetId, onlyFaceId, {
        seed: Math.trunc(numberOr(patternSeed, 1)),
        colorA: hexToRgba(patternColorA),
        colorB: hexToRgba(patternColorB),
      })
  const patternPreview = useMemo(() => {
    if (previewKind !== 'pattern' || patternCommand === null) return null
    return previewPatternPreset(document, viewState, patternCommand)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKind, document, onlyFaceId, patternPresetId, patternSeed, patternColorA, patternColorB])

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
        <label>
          Fill whole sheet
          <input
            type="checkbox"
            data-sheet-create-fill=""
            checked={createFill}
            onChange={(event) => setCreateFill(event.target.checked)}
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
              fill: createFill,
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

      <div className="sheet-uv-section" data-sheet-pattern="">
        <h4>Pattern preset</h4>
        <label>
          Preset
          <select
            data-sheet-pattern-preset=""
            value={patternPresetId}
            onChange={(event) => setPatternPresetId(event.target.value as PatternPresetId)}
            disabled={onlyFaceId === null}
          >
            {PATTERN_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Seed
          <input
            data-sheet-pattern-seed=""
            inputMode="numeric"
            value={patternSeed}
            onChange={(event) => setPatternSeed(event.target.value)}
            disabled={onlyFaceId === null}
          />
        </label>
        <label>
          Color A
          <input
            type="color"
            data-sheet-pattern-color-a=""
            value={patternColorA}
            onChange={(event) => setPatternColorA(event.target.value)}
            disabled={onlyFaceId === null}
          />
        </label>
        <label>
          Color B
          <input
            type="color"
            data-sheet-pattern-color-b=""
            value={patternColorB}
            onChange={(event) => setPatternColorB(event.target.value)}
            disabled={onlyFaceId === null}
          />
        </label>
        <button
          type="button"
          data-sheet-pattern-preview=""
          disabled={onlyFaceId === null}
          onClick={() => setPreviewKind('pattern')}
        >
          Preview preset
        </button>
        <button
          type="button"
          data-sheet-pattern-apply=""
          disabled={
            previewKind !== 'pattern' || patternPreview === null || !patternPreview.ok
          }
          onClick={() => {
            if (patternPreview !== null && patternPreview.ok && onCommit(patternPreview.document)) {
              setPreviewKind(null)
            }
          }}
        >
          Apply preset
        </button>
        {previewKind === 'pattern' && patternPreview !== null && !patternPreview.ok && (
          <span className="sheet-uv-error" data-sheet-pattern-error="" role="alert">
            {patternPreview.error}
          </span>
        )}
        {previewKind === 'pattern' && patternPreview !== null && patternPreview.ok && (
          <span className="sheet-uv-notice" data-sheet-pattern-notice="">
            Preview — not applied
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
      <div className="sheet-uv-section" data-sheet-png-preview-section="">
        <h4>Alternate paint job preview</h4>
        <input
          ref={pngInputRef}
          type="file"
          accept="image/png"
          data-sheet-png-input=""
          style={{ display: 'none' }}
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file !== undefined && file !== null) {
              void startPaintJobPreview(file)
            }
          }}
        />
        <button
          type="button"
          data-sheet-png-preview=""
          disabled={!previewTargetLocked}
          onClick={() => pngInputRef.current?.click()}
        >
          Preview alternate PNG
        </button>
        {!previewTargetLocked && (
          <span className="sheet-uv-reason" data-sheet-png-preview-reason="">
            Lock the sheet layout to preview an alternate paint job
          </span>
        )}
        {paintJobPreview !== null && (
          <>
            <span className="sheet-uv-preview-banner" data-sheet-preview-banner="">
              PREVIEW — alternate PNG paint job ({paintJobPreview.label}) · not
              saved
            </span>
            <button
              type="button"
              data-sheet-png-cancel=""
              onClick={() => {
                previewController.cancel()
                reportPaintJob(null)
                setPaintJobNotice(null)
              }}
            >
              Cancel preview
            </button>
          </>
        )}
        {paintJobError !== null && (
          <span className="sheet-uv-error" data-sheet-png-preview-error="" role="alert">
            {paintJobError}
          </span>
        )}
        {paintJobNotice !== null && (
          <span className="sheet-uv-reason" data-sheet-png-preview-notice="">
            {paintJobNotice}
          </span>
        )}
      </div>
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
      {faceResolution !== null && (
        <span className="sheet-uv-face-resolution" data-sheet-face-resolution="">
          Face resolution:{' '}
          {faceResolution.textureId === null
            ? 'unmapped'
            : faceResolution.paintBounds === null
              ? `${faceResolution.textureId} (no paint bounds)`
              : `${faceResolution.paintBounds.width} × ${faceResolution.paintBounds.height} texels (${faceResolution.textureId})`}
        </span>
      )}
      <span className="sheet-uv-target" data-sheet-target="">
        {availability.sheetTextureId ?? availability.targetTextureIds[0] ?? 'no sheet'}
      </span>
    </div>
  )
}
