/**
 * Animated-GIF clip export dialog.
 *
 * A snapshot is frozen when the toolbar opens this dialog: document, clip
 * list, active clip, hidden parts, editor heading/tilt, shading, revision
 * and project generation. Settings changes only re-plan (pure); capture and
 * encoding run on demand through the export-only renderer and the GIF
 * encoder, with progress and cancellation. The preview is an object URL
 * over the actual encoded GIF bytes; it is revoked whenever the bytes are
 * replaced or the dialog closes. Saving never touches editor history,
 * revision, selection, playback, staging or the live viewport.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ProjectDocument } from '../editor/document'
import {
  DEFAULT_GIF_FRAME_STEP,
  GIF_EXPORT_SIZES,
  GIF_FRAME_STEPS,
  planGifExport,
  type GifBackground,
  type GifExportPlan,
} from '../export/gifPlan'
import {
  exportAnimationGif,
  type GifCaptureSnapshot,
  type GifExportProgress,
  type GifRenderOptions,
} from '../export/gifRenderer'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  LatestGifRequest,
  describeGifCaptureError,
  gifPlanSummary,
  gifSettingsKey,
  gifSourceOptions,
  initialGifSourceValue,
  resolveGifSourceSelection,
  hexToRgbTuple,
} from './gifDialogModel'

/** Everything frozen when the dialog opens. */
export interface GifExportDialogSnapshot {
  readonly document: ProjectDocument
  /** Project generation at open; late callbacks from a replaced project are ignored. */
  readonly generation: number
  /** Unique operation id; a reopened dialog gets a new id. */
  readonly openId: number
  /** Editor revision at open. */
  readonly revision: number
  /** Active animation clip at open, or null when none is active. */
  readonly activeClipId: string | null
  readonly hiddenPartIds: ReadonlySet<string>
  readonly headingDegrees: number
  readonly tiltDegrees: number
  /** Frozen full viewport camera captured when the dialog opened. */
  readonly viewport?: ShotCameraPose | null
  readonly ditheredLighting: boolean
  /** Unkeyed staged poses exist; they are never exported. */
  readonly hasStagedPoses: boolean
}

export interface GifExportDialogProps {
  snapshot: GifExportDialogSnapshot
  onClose: () => void
  onStatus: (message: string) => void
  /** Save finished GIF bytes under `filename`; null means the user cancelled. */
  saveGif: (bytes: Uint8Array, filename: string) => Promise<string | null>
  /** Test seam for the capture+encode pipeline. */
  renderGif?: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<Uint8Array>
}

interface EncodedPreview {
  readonly key: string
  readonly bytes: Uint8Array
  readonly filename: string
  readonly url: string | null
}

function initialClipId(snapshot: GifExportDialogSnapshot): string {
  if (
    snapshot.activeClipId !== null &&
    snapshot.document.clips.some((clip) => clip.id === snapshot.activeClipId)
  ) {
    return snapshot.activeClipId
  }
  return snapshot.document.clips[0]?.id ?? ''
}

function initialRepeat(snapshot: GifExportDialogSnapshot, clipId: string): boolean {
  return (
    snapshot.document.clips.find((clip) => clip.id === clipId)?.loop ?? false
  )
}

function createPreviewUrl(bytes: Uint8Array): string | null {
  if (typeof URL.createObjectURL !== 'function') {
    return null
  }
  try {
    return URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'image/gif' }))
  } catch {
    return null
  }
}

function revokePreviewUrl(url: string | null): void {
  if (url !== null && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export default function GifExportDialog({
  snapshot,
  onClose,
  onStatus,
  saveGif,
  renderGif = exportAnimationGif,
}: GifExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const requestRef = useRef(new LatestGifRequest())
  const abortRef = useRef<AbortController | null>(null)
  const previewRef = useRef<EncodedPreview | null>(null)

  const cameras = snapshot.document.cameras ?? []
  const viewport = snapshot.viewport ?? null
  const [clipId, setClipId] = useState(() => initialClipId(snapshot))
  const [sourceValue, setSourceValue] = useState(() =>
    initialGifSourceValue(viewport !== null),
  )
  const [size, setSize] = useState(512)
  const [frameStep, setFrameStep] = useState<number>(DEFAULT_GIF_FRAME_STEP)
  const [backgroundKind, setBackgroundKind] = useState<'transparent' | 'solid'>(
    'transparent',
  )
  const [backgroundColor, setBackgroundColor] = useState('#ffffff')
  const [repeat, setRepeat] = useState(() =>
    initialRepeat(snapshot, initialClipId(snapshot)),
  )
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<GifExportProgress | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [preview, setPreview] = useState<EncodedPreview | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<string | null>(null)

  const background: GifBackground = useMemo(() => {
    if (backgroundKind === 'transparent') {
      return { kind: 'transparent' }
    }
    return { kind: 'solid', color: hexToRgbTuple(backgroundColor) ?? [255, 255, 255] }
  }, [backgroundKind, backgroundColor])

  const sourceOptions = useMemo(
    () =>
      gifSourceOptions({
        cameras,
        viewportAvailable: viewport !== null,
      }),
    [cameras, viewport],
  )
  const sourceResolution = useMemo(
    () => resolveGifSourceSelection(sourceValue, { cameras, viewport }),
    [cameras, sourceValue, viewport],
  )
  const settingsKey = gifSettingsKey({
    clipId,
    size,
    background,
    repeat,
    frameStep,
    source: sourceResolution.identity,
  })

  const plan = useMemo<{
    plan: GifExportPlan | null
    error: string | null
  }>(() => {
    if (snapshot.document.clips.length === 0) {
      return {
        plan: null,
        error: 'This project has no animation clips. Create a clip, then export a GIF.',
      }
    }
    if (clipId.length === 0) {
      return { plan: null, error: 'Select an animation clip to export.' }
    }
    try {
      return {
        plan: planGifExport(
          snapshot.document,
          clipId,
          { size, background, repeat, frameStep },
          snapshot.hiddenPartIds,
        ),
        error: null,
      }
    } catch (error) {
      return {
        plan: null,
        error:
          error instanceof Error ? error.message : 'Invalid GIF export settings.',
      }
    }
  }, [snapshot.document, snapshot.hiddenPartIds, clipId, size, background, repeat, frameStep])

  const dialogError = plan.error ?? sourceResolution.error
  const currentPreview =
    preview !== null && preview.key === settingsKey ? preview : null
  const canRun =
    plan.plan !== null && sourceResolution.source !== null && !running && !saving
  const canSave = currentPreview !== null && !running && !saving

  const clearPreview = (): void => {
    revokePreviewUrl(previewRef.current?.url ?? null)
    previewRef.current = null
    setPreview(null)
  }

  // Supersede in-flight work whenever settings change; a stale run can never
  // publish bytes for settings the user has already moved away from.
  const invalidateRun = (): void => {
    requestRef.current.invalidate()
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    setProgress(null)
    setRunError(null)
    clearPreview()
    setSaveError(null)
    setSaveStatus(null)
  }

  const handleClipChange = (nextClipId: string): void => {
    invalidateRun()
    setClipId(nextClipId)
    setRepeat(initialRepeat(snapshot, nextClipId))
  }

  // Native modal dialog: Escape routes through the same close path.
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
      revokePreviewUrl(previewRef.current?.url ?? null)
      previewRef.current = null
      if (dialog.open) {
        dialog.close()
      }
    }
  }, [])

  const handleRun = async (): Promise<void> => {
    if (plan.plan === null || sourceResolution.source === null || running) {
      return
    }
    const activePlan = plan.plan
    const activeSource = sourceResolution.source
    const token = requestRef.current.begin()
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    clearPreview()
    setRunning(true)
    setProgress(null)
    setRunError(null)
    setSaveError(null)
    setSaveStatus(null)

    const captureSnapshot: GifCaptureSnapshot = {
      document: snapshot.document,
      clip: activePlan.clip,
      hiddenPartIds: snapshot.hiddenPartIds,
      headingDegrees: snapshot.headingDegrees,
      tiltDegrees: snapshot.tiltDegrees,
      ditheredLighting: snapshot.ditheredLighting,
      plan: activePlan,
      source: activeSource,
    }

    try {
      const bytes = await renderGif(captureSnapshot, {
        signal: controller.signal,
        onProgress: (next) => {
          if (
            !controller.signal.aborted &&
            requestRef.current.isCurrent(token)
          ) {
            setProgress(next)
          }
        },
      })
      if (
        controller.signal.aborted ||
        !requestRef.current.isCurrent(token)
      ) {
        return
      }
      const url = createPreviewUrl(bytes)
      const encoded: EncodedPreview = {
        key: settingsKey,
        bytes,
        filename: activePlan.filename,
        url,
      }
      previewRef.current = encoded
      setPreview(encoded)
      setRunning(false)
      setProgress(null)
    } catch (error) {
      if (
        controller.signal.aborted ||
        !requestRef.current.isCurrent(token)
      ) {
        return
      }
      setRunError(describeGifCaptureError(error))
      setRunning(false)
      setProgress(null)
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
    }
  }

  const handleCancelRun = (): void => {
    requestRef.current.invalidate()
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    setProgress(null)
  }

  const handleSave = async (): Promise<void> => {
    if (!canSave || currentPreview === null) {
      return
    }
    setSaving(true)
    setSaveError(null)
    setSaveStatus(null)
    let savedName: string | null
    try {
      savedName = await saveGif(currentPreview.bytes, currentPreview.filename)
    } catch (error) {
      setSaveError(
        error instanceof Error ? error.message : 'Could not save the GIF.',
      )
      onStatus('GIF export failed · editor unchanged')
      setSaving(false)
      return
    }
    setSaving(false)
    if (savedName === null) {
      setSaveStatus('Save cancelled · preview kept open.')
      onStatus('GIF save cancelled · preview kept')
      return
    }
    onStatus(`Exported ${savedName}`)
    onClose()
  }

  const progressText = progress === null
    ? 'Capturing and encoding…'
    : progress.stage === 'capture'
      ? `Capturing frame ${progress.completed} of ${progress.total}…`
      : `Encoding frame ${progress.completed} of ${progress.total}…`

  return (
    <dialog
      ref={dialogRef}
      className="turntable-dialog gif-dialog"
      aria-labelledby="gif-dialog-title"
      data-gif-dialog=""
      data-gif-state={
        dialogError !== null
          ? 'invalid'
          : running
            ? 'running'
            : currentPreview !== null
              ? 'ready'
              : runError !== null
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
            <h2 id="gif-dialog-title">Export Animated GIF</h2>
            <p className="turntable-dialog-subtitle">
              Active clip at 24 fps · transparent edges or solid background
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="turntable-close"
            data-gif-close=""
            disabled={saving}
            onClick={onClose}
          >
            Close
          </button>
        </header>

        <div className="turntable-layout">
          <section className="turntable-preview-panel" aria-label="GIF preview">
            <div
              className="turntable-preview-frame"
              data-gif-preview-frame=""
              aria-busy={running}
            >
              {currentPreview !== null && currentPreview.url !== null ? (
                <img
                  className="turntable-preview-canvas"
                  data-gif-preview=""
                  src={currentPreview.url}
                  alt={`Encoded GIF preview of ${currentPreview.filename}`}
                />
              ) : (
                <p className="turntable-preview-empty">
                  {dialogError !== null
                    ? 'Fix the settings to preview.'
                    : running
                      ? progressText
                      : 'Export to see the encoded GIF preview.'}
                </p>
              )}
            </div>
            <div className="turntable-summary" data-gif-summary="" role="status" aria-live="polite">
              {plan.plan !== null
                ? gifPlanSummary(plan.plan)
                : 'Adjust the settings until the export is valid.'}
            </div>
            {snapshot.hasStagedPoses && (
              <p className="turntable-message" data-gif-staged-warning="" role="status">
                Exports committed clip keys only — unkeyed staged poses are not
                included.
              </p>
            )}
          </section>

          <section className="turntable-settings" aria-label="GIF settings">
            <label className="turntable-field">
              <span>Clip</span>
              <select
                data-gif-clip=""
                value={clipId}
                disabled={running || saving}
                onChange={(event) => handleClipChange(event.target.value)}
              >
                {snapshot.document.clips.map((clip) => (
                  <option key={clip.id} value={clip.id}>
                    {clip.name}
                  </option>
                ))}
              </select>
              <small>Defaults to the active clip</small>
            </label>

            <label className="turntable-field">
              <span>View</span>
              <select
                data-gif-source=""
                value={sourceValue}
                disabled={running || saving}
                onChange={(event) => {
                  invalidateRun()
                  setSourceValue(event.target.value)
                }}
              >
                {sourceOptions.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    disabled={!option.available}
                    title={option.reason ?? undefined}
                  >
                    {option.available
                      ? option.label
                      : `${option.label} (unavailable)`}
                  </option>
                ))}
              </select>
              <small>
                {sourceResolution.error ??
                  `Framing: ${sourceResolution.label} · saved cameras never recenter`}
              </small>
            </label>

            <label className="turntable-field">
              <span>Size</span>
              <select
                data-gif-size=""
                value={size}
                disabled={running || saving}
                onChange={(event) => {
                  invalidateRun()
                  setSize(Number(event.target.value))
                }}
              >
                {GIF_EXPORT_SIZES.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate} × {candidate}
                  </option>
                ))}
              </select>
            </label>

            <label className="turntable-field">
              <span>Frame step</span>
              <select
                data-gif-frame-step=""
                value={frameStep}
                disabled={running || saving}
                onChange={(event) => {
                  invalidateRun()
                  setFrameStep(Number(event.target.value))
                }}
              >
                {GIF_FRAME_STEPS.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate === 1 ? 'Every frame' : `Every ${candidate}th frame`}
                  </option>
                ))}
              </select>
              <small>Keeps full clip duration · samples fewer frames</small>
            </label>

            <fieldset className="turntable-presets">
              <legend>Background</legend>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="radio"
                  name="gif-background"
                  data-gif-background-transparent=""
                  checked={backgroundKind === 'transparent'}
                  disabled={running || saving}
                  onChange={() => {
                    invalidateRun()
                    setBackgroundKind('transparent')
                  }}
                />
                <span>Transparent</span>
              </label>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="radio"
                  name="gif-background"
                  data-gif-background-solid=""
                  checked={backgroundKind === 'solid'}
                  disabled={running || saving}
                  onChange={() => {
                    invalidateRun()
                    setBackgroundKind('solid')
                  }}
                />
                <span>Solid color</span>
              </label>
              {backgroundKind === 'solid' && (
                <label className="turntable-field turntable-field--inline">
                  <span>Color</span>
                  <input
                    type="color"
                    data-gif-background-color=""
                    value={backgroundColor}
                    disabled={running || saving}
                    onChange={(event) => {
                      invalidateRun()
                      setBackgroundColor(event.target.value)
                    }}
                  />
                </label>
              )}
            </fieldset>

            <label className="turntable-field turntable-field--inline">
              <input
                type="checkbox"
                data-gif-repeat=""
                checked={repeat}
                disabled={running || saving}
                onChange={(event) => {
                  invalidateRun()
                  setRepeat(event.target.checked)
                }}
              />
              <span>Repeat (loop)</span>
              <small>Defaults to the clip loop setting</small>
            </label>

            {dialogError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-error=""
                role="alert"
              >
                {dialogError}
              </p>
            )}
            {runError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-run-error=""
                role="alert"
              >
                {runError}
              </p>
            )}
            {running && (
              <p
                className="turntable-message"
                data-gif-progress=""
                role="status"
                aria-live="polite"
              >
                {progressText}
              </p>
            )}
            {saveError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-save-error=""
                role="alert"
              >
                {saveError}
              </p>
            )}
            {saveStatus !== null && (
              <p
                className="turntable-message"
                data-gif-save-status=""
                role="status"
                aria-live="polite"
              >
                {saveStatus}
              </p>
            )}

            <div className="turntable-actions">
              <button
                type="button"
                data-gif-export=""
                disabled={!canRun}
                aria-busy={running}
                onClick={() => void handleRun()}
              >
                {running ? 'Exporting…' : 'Capture & Encode'}
              </button>
              {running && (
                <button
                  type="button"
                  data-gif-cancel-run=""
                  onClick={handleCancelRun}
                >
                  Cancel export
                </button>
              )}
              <button
                type="button"
                data-gif-save=""
                disabled={!canSave}
                aria-busy={saving}
                onClick={() => void handleSave()}
              >
                {saving ? 'Saving…' : 'Save GIF'}
              </button>
              <button
                type="button"
                data-gif-cancel=""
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
