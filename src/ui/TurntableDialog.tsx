/**
 * Keyboard-accessible sprite-sheet export dialog.
 *
 * A snapshot is frozen when the toolbar opens this dialog: document, sampled
 * pose, sampled light clip/frame, hidden parts, editor heading/tilt and shading.
 * Settings changes then recapture from that same snapshot through the
 * export-only renderer. Only the newest capture may publish frames, so rapid
 * edits can never export a stale
 * sheet. Saving encodes the exact frames currently shown in the preview and
 * never touches editor history.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react'
import type { ProjectDocument } from '../editor/document'
import type { PoseOverrideMap } from '../viewport/meshGeometry'
import type { DocumentSceneLightSample } from '../viewport/sceneObjects'
import type { AnimationWorkspaceSnapshot } from './animationWorkspace'
import {
  DEFAULT_TURNTABLE_SETTINGS,
  TURNTABLE_LIMITS,
  spriteSheetCell,
  type TurntableSettings,
  type TurntableSettingsInput,
} from '../export/turntableLayout'
import {
  renderTurntableFrames,
  type TurntableCaptureSnapshot,
  type TurntableFrame,
  type TurntableRenderOptions,
  type TurntableRenderResult,
} from '../export/turntableRenderer'
import {
  composeSpriteSheet,
  encodeSpriteSheetPng,
} from '../export/turntableSpriteSheet'
import {
  LatestTurntableRequest,
  TURNTABLE_SHOT_PRESETS,
  clampTurntableFrame,
  describeTurntableCaptureError,
  formatTurntableAngle,
  nextTurntableFrame,
  planTurntableForm,
  turntableEmptyReason,
  turntableFrameLabel,
  turntableSettingsKey,
  turntableSheetSummary,
} from './turntableDialogModel'

const TURNTABLE_PLAYBACK_FPS = 8

/** Everything frozen when the dialog opens. */
export interface TurntableDialogSnapshot {
  readonly document: ProjectDocument
  /** Project generation at open; late callbacks from a replaced project are ignored. */
  readonly generation: number
  /** Unique operation id; a reopened dialog gets a new id so old callbacks cannot act on it. */
  readonly openId: number
  readonly poseOverrides?: PoseOverrideMap
  /**
   * R04: frozen clip + frame light sample from the active animation workspace,
   * mirroring the live viewport and GIF sample seams. Omitted keeps the legacy
   * posed/authored light evaluation.
   */
  readonly lightSample?: DocumentSceneLightSample
  readonly hiddenPartIds: ReadonlySet<string>
  readonly headingDegrees: number
  readonly tiltDegrees: number
  readonly ditheredLighting: boolean
}

export interface TurntableDialogProps {
  snapshot: TurntableDialogSnapshot
  projectName: string
  onClose: () => void
  onStatus: (message: string) => void
  /** Save finished PNG bytes; null means the user cancelled the save dialog. */
  savePng: (bytes: Uint8Array) => Promise<string | null>
  /** Test seam for the WebGL capture. */
  renderFrames?: (
    snapshot: TurntableCaptureSnapshot,
    options?: TurntableRenderOptions,
  ) => Promise<TurntableRenderResult>
}

interface TurntableFormState extends TurntableSettings {
  tiltDegrees: number
}

interface CapturedPreview {
  readonly key: string
  readonly frames: readonly TurntableFrame[]
  readonly settings: TurntableSettings
  readonly layout: ReturnType<typeof composeSpriteSheet>['layout']
  readonly sheet: Uint8Array
}

function roundAngle(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.round(value * 10) / 10
}

/**
 * Freeze the active clip + whole frame light sample at dialog invocation using
 * the same workspace sample seam as the live viewport and keyed light lanes.
 * Returns undefined outside an active clip so legacy/no-clip captures keep
 * posed/authored evaluation unchanged.
 */
export function turntableLightSample(
  document: Pick<ProjectDocument, 'clips'>,
  sample: Pick<AnimationWorkspaceSnapshot, 'active' | 'activeClipId' | 'frame'>,
): DocumentSceneLightSample | undefined {
  if (!sample.active || sample.activeClipId === null) {
    return undefined
  }
  const clip = document.clips.find(
    (candidate) => candidate.id === sample.activeClipId,
  )
  if (clip === undefined) {
    return undefined
  }
  const frame = Number.isFinite(sample.frame) ? Math.round(sample.frame) : 0
  return { clip, frame }
}

function initialForm(snapshot: TurntableDialogSnapshot): TurntableFormState {
  return {
    ...DEFAULT_TURNTABLE_SETTINGS,
    // Frame zero defaults to the current editor view.
    startAngleDegrees: 0,
    tiltDegrees: roundAngle(snapshot.tiltDegrees),
  }
}

function settingsFromForm(form: TurntableFormState): TurntableSettingsInput {
  return {
    shotCount: form.shotCount,
    cellWidth: form.cellWidth,
    cellHeight: form.cellHeight,
    columns: form.columns,
    gap: form.gap,
    startAngleDegrees: form.startAngleDegrees,
  }
}

function readNumber(event: ChangeEvent<HTMLInputElement>): number {
  return Number(event.target.value)
}

function integerText(value: number): string {
  return Number.isFinite(value) ? String(Math.trunc(value)) : ''
}

export default function TurntableDialog({
  snapshot,
  projectName,
  onClose,
  onStatus,
  savePng,
  renderFrames = renderTurntableFrames,
}: TurntableDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement>(null)
  const requestRef = useRef(new LatestTurntableRequest())
  const abortRef = useRef<AbortController | null>(null)

  const [form, setForm] = useState(() => initialForm(snapshot))
  const [selectedFrame, setSelectedFrame] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [preview, setPreview] = useState<CapturedPreview | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<string | null>(null)

  const settingsInput = settingsFromForm(form)
  // Tilt is frozen into the capture camera, so it participates in staleness
  // even though the shared planner does not own it.
  const settingsKey = `${turntableSettingsKey(settingsInput)}|${form.tiltDegrees}`
  const plan = useMemo(
    () => planTurntableForm(settingsInput),
    // Primitive fields keep the plan stable between unrelated renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      form.shotCount,
      form.cellWidth,
      form.cellHeight,
      form.columns,
      form.gap,
      form.startAngleDegrees,
    ],
  )
  const layout = 'layout' in plan ? plan.layout : null
  const emptyReason = useMemo(
    () => turntableEmptyReason(snapshot.document, snapshot.hiddenPartIds),
    [snapshot.document, snapshot.hiddenPartIds],
  )
  const currentPreview = preview !== null && preview.key === settingsKey
  const previewReady =
    currentPreview && layout !== null && !capturing && emptyReason === null
  const canExport =
    previewReady && captureError === null && !saving && preview !== null
  const displayError =
    emptyReason ?? ('error' in plan ? plan.error : captureError)
  const frameCount = currentPreview
    ? preview.frames.length
    : (layout?.shotCount ?? 0)
  const displayShotCount = currentPreview
    ? preview.settings.shotCount
    : form.shotCount
  const displayStartAngle = currentPreview
    ? preview.settings.startAngleDegrees
    : form.startAngleDegrees

  // Native modal dialog: background clicks and focus are blocked while open,
  // and Escape routes through the same close path as the Cancel button.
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
      requestRef.current.invalidate()
      abortRef.current?.abort()
      if (dialog.open) {
        dialog.close()
      }
    }
  }, [])

  // Capture the newest settings from the frozen snapshot. Invalid settings and
  // empty/hidden-only models never reach the WebGL renderer.
  useEffect(() => {
    const request = requestRef.current.begin()
    abortRef.current?.abort()

    if (emptyReason !== null || layout === null) {
      setCapturing(false)
      setCaptureError(null)
      setPreview(null)
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    setCapturing(true)
    setCaptureError(null)
    setPreview(null)

    const captureSnapshot: TurntableCaptureSnapshot = {
      document: snapshot.document,
      poseOverrides: snapshot.poseOverrides,
      lightSample: snapshot.lightSample,
      hiddenPartIds: snapshot.hiddenPartIds,
      headingDegrees: snapshot.headingDegrees,
      tiltDegrees: form.tiltDegrees,
      ditheredLighting: snapshot.ditheredLighting,
      settings: settingsInput,
    }

    void renderFrames(captureSnapshot, { signal: controller.signal })
      .then((result) => {
        if (
          controller.signal.aborted ||
          !requestRef.current.isCurrent(request)
        ) {
          return
        }
        const composed = composeSpriteSheet(result.frames, result.settings)
        setPreview({
          key: settingsKey,
          frames: result.frames,
          settings: result.settings,
          layout: composed.layout,
          sheet: composed.data,
        })
        setCaptureError(null)
        setCapturing(false)
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          !requestRef.current.isCurrent(request)
        ) {
          return
        }
        setPreview(null)
        setCaptureError(describeTurntableCaptureError(error))
        setCapturing(false)
      })

    return () => {
      requestRef.current.invalidate()
      controller.abort()
    }
    // The form values are represented by settingsKey; snapshot is frozen when
    // the dialog opens, and retryNonce requests a fresh capture after failure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsKey, retryNonce, emptyReason, layout, renderFrames, snapshot])

  useEffect(() => {
    setSelectedFrame((current) => clampTurntableFrame(current, frameCount))
  }, [frameCount])

  useEffect(() => {
    if (!playing || preview === null || preview.frames.length === 0) {
      return
    }
    const frameDuration = 1000 / TURNTABLE_PLAYBACK_FPS
    let handle = 0
    let last = performance.now()
    const tick = (now: number): void => {
      if (now - last >= frameDuration) {
        last = now
        setSelectedFrame((current) =>
          nextTurntableFrame(current, preview.frames.length),
        )
      }
      handle = requestAnimationFrame(tick)
    }
    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [playing, preview])

  useEffect(() => {
    const canvas = previewCanvasRef.current
    if (canvas === null || preview === null) {
      return
    }
    canvas.width = preview.layout.width
    canvas.height = preview.layout.height
    const context = canvas.getContext('2d')
    if (context === null) {
      return
    }
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.putImageData(
      new ImageData(
        new Uint8ClampedArray(preview.sheet),
        preview.layout.width,
        preview.layout.height,
      ),
      0,
      0,
    )
    if (selectedFrame < preview.frames.length) {
      const cell = spriteSheetCell(preview.layout, selectedFrame)
      context.strokeStyle = '#ffb547'
      context.lineWidth = 1
      context.strokeRect(
        cell.x + 0.5,
        cell.y + 0.5,
        Math.max(0, cell.width - 1),
        Math.max(0, cell.height - 1),
      )
    }
  }, [preview, selectedFrame])

  const updateForm = (patch: Partial<TurntableFormState>): void => {
    setSaveError(null)
    setSaveStatus(null)
    // Clear the previous sheet before the next capture effect runs so a click
    // between commit and effect cannot export frames from old settings.
    setPreview(null)
    setCaptureError(null)
    setForm((current) => ({ ...current, ...patch }))
  }

  const applyShotCount = (next: number): void => {
    setSaveError(null)
    setSaveStatus(null)
    setPreview(null)
    setCaptureError(null)
    setForm((current) => {
      const normalized = Number.isFinite(next)
        ? Math.max(1, Math.trunc(next))
        : current.columns
      return {
        ...current,
        shotCount: next,
        columns: Math.max(
          TURNTABLE_LIMITS.minColumns,
          Math.min(current.columns, normalized),
        ),
      }
    })
  }

  const handleSlider = (event: ChangeEvent<HTMLInputElement>): void => {
    setPlaying(false)
    setSelectedFrame(clampTurntableFrame(readNumber(event), frameCount))
  }

  const handleExport = async (): Promise<void> => {
    if (!canExport || preview === null) {
      return
    }
    setSaving(true)
    setSaveError(null)
    setSaveStatus(null)

    let savedName: string | null
    try {
      const bytes = encodeSpriteSheetPng(preview.frames, preview.settings)
      savedName = await savePng(bytes)
    } catch (error) {
      setSaveError(
        error instanceof Error
          ? error.message
          : 'Could not export the sprite sheet.',
      )
      onStatus('Sprite sheet export failed · editor unchanged')
      setSaving(false)
      return
    }

    setSaving(false)
    if (savedName === null) {
      setSaveStatus('Save cancelled · preview kept open.')
      onStatus('Sprite sheet save cancelled · preview kept')
      return
    }

    onStatus(`Exported ${savedName}`)
    onClose()
  }

  const sheetSummary = layout === null ? null : turntableSheetSummary(layout)

  return (
    <dialog
      ref={dialogRef}
      className="turntable-dialog"
      aria-labelledby="turntable-dialog-title"
      data-turntable-dialog=""
      data-turntable-state={
        emptyReason !== null
          ? 'empty'
          : layout === null
            ? 'invalid'
            : capturing
              ? 'capturing'
              : previewReady
                ? 'ready'
                : captureError !== null
                  ? 'error'
                  : 'pending'
      }
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="turntable-dialog-body">
        <header className="turntable-dialog-header">
          <div>
            <h2 id="turntable-dialog-title">Export Sprite Sheet</h2>
            <p className="turntable-dialog-subtitle">
              {projectName} · transparent PNG turntable
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="turntable-close"
            data-turntable-close=""
            onClick={onClose}
          >
            Close
          </button>
        </header>

        <div className="turntable-layout">
          <section
            className="turntable-preview-panel"
            aria-label="Sprite sheet preview"
          >
            <div
              className="turntable-preview-frame"
              data-turntable-preview-frame=""
              aria-busy={capturing}
            >
              {preview !== null ? (
                <canvas
                  ref={previewCanvasRef}
                  className="turntable-preview-canvas"
                  data-turntable-preview=""
                  aria-label={`Sprite sheet preview of ${preview.layout.shotCount} frames`}
                  role="img"
                />
              ) : (
                <p className="turntable-preview-empty">
                  {emptyReason !== null
                    ? 'No visible parts to preview.'
                    : layout === null
                      ? 'Fix the settings to preview.'
                      : capturing
                        ? 'Rendering frames…'
                        : 'Preview unavailable.'}
                </p>
              )}
            </div>

            <div className="turntable-scrubber">
              <button
                type="button"
                data-turntable-play=""
                aria-pressed={playing}
                disabled={!previewReady || frameCount < 2}
                onClick={() => setPlaying((current) => !current)}
              >
                {playing ? 'Pause' : 'Play'}
              </button>
              <label className="turntable-scrubber-range">
                <span>Frame</span>
                <input
                  type="range"
                  data-turntable-scrubber=""
                  min={0}
                  max={Math.max(0, frameCount - 1)}
                  step={1}
                  value={clampTurntableFrame(selectedFrame, frameCount)}
                  disabled={!previewReady || frameCount < 2}
                  aria-valuetext={turntableFrameLabel(
                    displayShotCount,
                    displayStartAngle,
                    selectedFrame,
                  )}
                  onChange={handleSlider}
                />
              </label>
              <output
                className="turntable-frame-readout"
                data-turntable-frame-readout=""
              >
                {turntableFrameLabel(
                  displayShotCount,
                  displayStartAngle,
                  selectedFrame,
                )}
              </output>
            </div>
          </section>

          <section
            className="turntable-settings"
            aria-label="Sprite sheet settings"
          >
            <label className="turntable-field">
              <span>Start angle</span>
              <input
                type="number"
                data-turntable-start-angle=""
                step={1}
                value={Number.isFinite(form.startAngleDegrees)
                  ? form.startAngleDegrees
                  : 0}
                onChange={(event) =>
                  updateForm({ startAngleDegrees: readNumber(event) })
                }
              />
              <small>Relative to the current view</small>
            </label>

            <label className="turntable-field">
              <span>Camera tilt</span>
              <input
                type="number"
                data-turntable-tilt=""
                step={1}
                value={Number.isFinite(form.tiltDegrees) ? form.tiltDegrees : 0}
                onChange={(event) =>
                  updateForm({ tiltDegrees: readNumber(event) })
                }
              />
              <small>{formatTurntableAngle(form.tiltDegrees)} pitch</small>
            </label>

            <fieldset className="turntable-presets">
              <legend>Shots</legend>
              <div className="turntable-preset-row">
                {TURNTABLE_SHOT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    data-turntable-preset={preset}
                    aria-pressed={form.shotCount === preset}
                    onClick={() => applyShotCount(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <label className="turntable-field turntable-field--inline">
                <span>Custom count</span>
                <input
                  type="number"
                  data-turntable-shot-count=""
                  min={TURNTABLE_LIMITS.minShotCount}
                  max={TURNTABLE_LIMITS.maxShotCount}
                  step={1}
                  value={integerText(form.shotCount)}
                  onChange={(event) => applyShotCount(readNumber(event))}
                />
              </label>
            </fieldset>

            <div className="turntable-pair">
              <label className="turntable-field">
                <span>Cell width</span>
                <input
                  type="number"
                  data-turntable-cell-width=""
                  min={TURNTABLE_LIMITS.minCellSize}
                  max={TURNTABLE_LIMITS.maxCellSize}
                  step={1}
                  value={integerText(form.cellWidth)}
                  onChange={(event) =>
                    updateForm({ cellWidth: readNumber(event) })
                  }
                />
              </label>
              <label className="turntable-field">
                <span>Cell height</span>
                <input
                  type="number"
                  data-turntable-cell-height=""
                  min={TURNTABLE_LIMITS.minCellSize}
                  max={TURNTABLE_LIMITS.maxCellSize}
                  step={1}
                  value={integerText(form.cellHeight)}
                  onChange={(event) =>
                    updateForm({ cellHeight: readNumber(event) })
                  }
                />
              </label>
            </div>

            <div className="turntable-pair">
              <label className="turntable-field">
                <span>Columns</span>
                <input
                  type="number"
                  data-turntable-columns=""
                  min={TURNTABLE_LIMITS.minColumns}
                  max={TURNTABLE_LIMITS.maxShotCount}
                  step={1}
                  value={integerText(form.columns)}
                  onChange={(event) =>
                    updateForm({ columns: readNumber(event) })
                  }
                />
              </label>
              <label className="turntable-field">
                <span>Pixel gap</span>
                <input
                  type="number"
                  data-turntable-gap=""
                  min={0}
                  max={TURNTABLE_LIMITS.maxGap}
                  step={1}
                  value={integerText(form.gap)}
                  onChange={(event) => updateForm({ gap: readNumber(event) })}
                />
              </label>
            </div>

            <div
              className="turntable-summary"
              data-turntable-summary=""
              role="status"
              aria-live="polite"
            >
              {sheetSummary ??
                'Adjust the settings until the sheet dimensions are valid.'}
            </div>

            {displayError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-turntable-error=""
                role="alert"
              >
                {displayError}
              </p>
            )}
            {captureError !== null && emptyReason === null && (
              <button
                type="button"
                data-turntable-retry=""
                onClick={() => setRetryNonce((current) => current + 1)}
              >
                Retry preview
              </button>
            )}
            {emptyReason !== null && (
              <p
                className="turntable-message"
                data-turntable-empty=""
                role="status"
              >
                Close the dialog to edit the project, then export again.
              </p>
            )}
            {capturing && (
              <p
                className="turntable-message"
                data-turntable-capturing=""
                role="status"
                aria-live="polite"
              >
                Rendering {form.shotCount} frames…
              </p>
            )}
            {saveError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-turntable-save-error=""
                role="alert"
              >
                {saveError}
              </p>
            )}
            {saveStatus !== null && (
              <p
                className="turntable-message"
                data-turntable-save-status=""
                role="status"
                aria-live="polite"
              >
                {saveStatus}
              </p>
            )}

            <div className="turntable-actions">
              <button
                type="button"
                data-turntable-export=""
                disabled={!canExport}
                aria-busy={saving}
                onClick={() => void handleExport()}
              >
                {saving ? 'Exporting…' : 'Export PNG'}
              </button>
              <button
                type="button"
                data-turntable-cancel=""
                disabled={saving}
                onClick={onClose}
              >
                Cancel
              </button>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  )
}
