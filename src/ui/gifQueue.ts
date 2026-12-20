/**
 * Pure multi-camera GIF queue model and serial runner.
 *
 * The queue shares one frozen export plan (clip, timing, dimensions, palette,
 * dithering, alpha and background) across every selected saved camera; only
 * each item's explicit shot source differs. Helpers here own deterministic
 * filename sanitization/dedup, selection ordering, timing identity, bounded
 * encoded-byte retention, per-item state transitions, cancellation and retry
 * eligibility. The dialog wires React state and the existing capture/encode
 * and save callbacks around this module; no project, camera or history state
 * is touched.
 */

import { gifExportFileName, type GifExportPlan } from '../export/gifPlan'
import {
  shotSourceKey,
  type ShotSource,
} from '../export/shotResolution'
import type { AnimationClip } from '../editor/animationTypes'
import type { NamedCameraRecord } from '../editor/document'
import type {
  GifCaptureSnapshot,
  GifExportProgress,
  GifRenderOptions,
} from '../export/gifRenderer'

export type GifQueueStatus =
  | 'pending'
  | 'running'
  | 'encoded'
  | 'saved'
  | 'cancelled'
  | 'failed'

export interface GifQueueItemSpec {
  readonly cameraId: string
  readonly cameraName: string
  readonly label: string
  /** Explicit saved-camera source; animated lane when the clip keys this camera. */
  readonly source: ShotSource
  /** Stable source identity (`camera:<id>[:animated]`). */
  readonly sourceIdentity: string
  /** Sanitized unique output filename shown before writing. */
  readonly filename: string
  /** Shared plan timing identity (same for every camera in one queue). */
  readonly timingIdentity: string
  /** Per-camera request identity: shared timing plus this source. */
  readonly requestIdentity: string
}

export interface GifQueueItem extends GifQueueItemSpec {
  readonly status: GifQueueStatus
  readonly error: string | null
  readonly savedFilename: string | null
  /**
   * Bounded retained bytes: at most one item in a queue state may hold
   * encoded bytes, kept only while waiting to retry a cancelled/failed save.
   */
  readonly encodedBytes: Uint8Array | null
}

export interface GifQueueState {
  readonly identity: string
  readonly items: readonly GifQueueItem[]
  readonly activeCameraId: string | null
}

const INVALID_FILENAME_CHARACTERS = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]+/g
const MAX_FILENAME_STEM_LENGTH = 80

/** Sanitize one filename segment; path separators and controls never leak. */
export function sanitizeGifQueueSegment(
  value: string,
  fallback: string,
  maxLength: number = MAX_FILENAME_STEM_LENGTH,
): string {
  const sanitized = value
    .trim()
    .replace(INVALID_FILENAME_CHARACTERS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
    .slice(0, Math.max(1, maxLength))
    .trim()
  return sanitized.length > 0 ? sanitized : fallback
}

function truncateStem(value: string): string {
  const trimmed = value.slice(0, MAX_FILENAME_STEM_LENGTH).trim()
  return trimmed.length > 0 ? trimmed : 'project-clip-camera'
}

/** Camera display label: authored name, falling back to its id. */
export function gifQueueCameraLabel(
  camera: Pick<NamedCameraRecord, 'id' | 'name'>,
): string {
  return camera.name.trim().length > 0 ? camera.name : camera.id
}

/**
 * Canonical selection order: saved-camera document order, de-duplicated.
 * Unknown ids are ignored so stale selections never invent cameras.
 */
export function orderedGifQueueCameras(
  cameras: readonly NamedCameraRecord[],
  selectedCameraIds: readonly string[],
): NamedCameraRecord[] {
  const selected = new Set(selectedCameraIds)
  const seen = new Set<string>()
  const ordered: NamedCameraRecord[] = []
  for (const camera of cameras) {
    if (!selected.has(camera.id) || seen.has(camera.id)) {
      continue
    }
    seen.add(camera.id)
    ordered.push(camera)
  }
  return ordered
}

/** Toggle one camera and return the canonical ordered selection ids. */
export function toggleGifQueueCameraSelection(
  selectedCameraIds: readonly string[],
  cameras: readonly NamedCameraRecord[],
  cameraId: string,
  checked: boolean,
): string[] {
  const known = cameras.some((camera) => camera.id === cameraId)
  const next = new Set(selectedCameraIds)
  if (checked && known) {
    next.add(cameraId)
  } else {
    next.delete(cameraId)
  }
  return orderedGifQueueCameras(cameras, [...next]).map((camera) => camera.id)
}

/** Stable timing identity shared by every camera exported from one plan. */
export function gifQueueTimingIdentity(
  plan: Pick<
    GifExportPlan,
    | 'clipId'
    | 'width'
    | 'height'
    | 'background'
    | 'repeat'
    | 'frameStep'
    | 'fps'
    | 'effectiveFps'
    | 'startFrame'
    | 'endFrame'
    | 'direction'
    | 'speed'
    | 'paletteBudget'
    | 'dither'
    | 'alphaPolicy'
    | 'sampleFrames'
    | 'holdsTicks'
    | 'delaysCs'
    | 'totalDelayCs'
  >,
): string {
  const background =
    plan.background.kind === 'transparent'
      ? 'transparent'
      : `solid:${plan.background.color.join(',')}`
  return [
    `clip:${plan.clipId}`,
    `gate:${plan.width}x${plan.height}`,
    `bg:${background}`,
    `repeat:${plan.repeat ? 'repeat' : 'once'}`,
    `step:${plan.frameStep}`,
    `fps:${plan.fps}`,
    `effectiveFps:${plan.effectiveFps}`,
    `speed:${plan.speed}`,
    `direction:${plan.direction}`,
    `range:${plan.startFrame}-${plan.endFrame}`,
    `palette:${plan.paletteBudget}`,
    `dither:${plan.dither ? 'ordered' : 'off'}`,
    `alpha:${plan.alphaPolicy}`,
    `samples:${plan.sampleFrames.join(',')}`,
    `holds:${plan.holdsTicks.join(',')}`,
    `delays:${plan.delaysCs.join(',')}`,
    `totalCs:${plan.totalDelayCs}`,
  ].join('|')
}

/** Per-camera request identity: shared timing identity plus explicit source. */
export function gifQueueItemRequestIdentity(
  timingIdentity: string,
  sourceIdentity: string,
): string {
  return `${timingIdentity}|source:${sourceIdentity}`
}

/**
 * Snapshot identity used to reject stale queue results: shared timing,
 * frozen snapshot incarnation and ordered camera selection all participate.
 */
export function gifQueueStateIdentity(input: {
  readonly timingIdentity: string
  readonly generation: number
  readonly openId: number
  readonly revision: number
  readonly cameraIds: readonly string[]
}): string {
  return [
    input.timingIdentity,
    `generation:${input.generation}`,
    `open:${input.openId}`,
    `revision:${input.revision}`,
    `cameras:${input.cameraIds.join(',')}`,
  ].join('|')
}

export interface GifQueueBuildInput {
  readonly projectName: string
  readonly clipName: string
  readonly cameras: readonly NamedCameraRecord[]
  readonly selectedCameraIds: readonly string[]
  readonly clip?: AnimationClip | null
  readonly timingIdentity?: string
}

function baseExportStem(projectName: string, clipName: string): string {
  const base = gifExportFileName(projectName, clipName)
  const stem = base.endsWith('.gif') ? base.slice(0, -'.gif'.length) : base
  return sanitizeGifQueueSegment(stem, 'project-clip')
}

function uniqueQueueStems(
  entries: readonly {
    readonly base: string
    readonly cameraId: string
  }[],
): string[] {
  const safeIds = entries.map((entry) =>
    sanitizeGifQueueSegment(entry.cameraId, 'camera', 24),
  )
  const counts = new Map<string, number>()
  for (const entry of entries) {
    const key = entry.base.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  // Duplicate sanitized names are disambiguated deterministically by source id,
  // independent of selection iteration order.
  const preliminary = entries.map((entry, index) => {
    const needsId = (counts.get(entry.base.toLowerCase()) ?? 0) > 1
    const withId = needsId ? `${entry.base}-${safeIds[index]}` : entry.base
    return truncateStem(withId)
  })
  const used = new Set<string>()
  return preliminary.map((stem) => {
    let candidate = stem
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase())
      return candidate
    }
    let suffix = 2
    for (;;) {
      const suffixText = `-${suffix}`
      const available =
        MAX_FILENAME_STEM_LENGTH - suffixText.length
      candidate = `${stem.slice(0, Math.max(1, available)).trim()}${suffixText}`
      if (!used.has(candidate.toLowerCase())) {
        used.add(candidate.toLowerCase())
        return candidate
      }
      suffix += 1
    }
  })
}

/**
 * Build ordered queue specs with deterministic sanitized unique filenames.
 * Every item carries one explicit saved-camera source (honoring its animated
 * clip lane; clip camera cuts are ignored), and shares the same plan timing
 * identity.
 */
export function buildGifQueueItems(input: GifQueueBuildInput): GifQueueItemSpec[] {
  const cameras = orderedGifQueueCameras(input.cameras, input.selectedCameraIds)
  if (cameras.length === 0) {
    return []
  }
  const projectClipStem = baseExportStem(input.projectName, input.clipName)
  const timingIdentity = input.timingIdentity ?? ''
  const entries = cameras.map((camera) => {
    const name = gifQueueCameraLabel(camera)
    const cameraSegment = sanitizeGifQueueSegment(
      name,
      sanitizeGifQueueSegment(camera.id, 'camera', 24),
      48,
    )
    return {
      camera,
      name,
      base: truncateStem(`${projectClipStem}-${cameraSegment}`),
      cameraId: camera.id,
    }
  })
  const stems = uniqueQueueStems(
    entries.map((entry) => ({ base: entry.base, cameraId: entry.cameraId })),
  )
  return entries.map((entry, index) => {
    const camera = entry.camera
    const animated =
      input.clip?.cameraTracks?.some(
        (track) => track.cameraId === camera.id && track.keys.length > 0,
      ) === true
    const source: ShotSource = {
      kind: 'camera',
      cameraId: camera.id,
      ...(animated ? { animated: true } : {}),
    }
    const sourceIdentity = shotSourceKey(source)
    return {
      cameraId: camera.id,
      cameraName: camera.name,
      label: entry.name,
      source,
      sourceIdentity,
      filename: `${stems[index]}.gif`,
      timingIdentity,
      requestIdentity: gifQueueItemRequestIdentity(
        timingIdentity,
        sourceIdentity,
      ),
    }
  })
}

/** Create a fresh pending queue state from ordered specs. */
export function createGifQueueState(
  items: readonly GifQueueItemSpec[],
  identity: string,
): GifQueueState {
  return {
    identity,
    activeCameraId: null,
    items: items.map((item) => ({
      ...item,
      status: 'pending',
      error: null,
      savedFilename: null,
      encodedBytes: null,
    })),
  }
}

/** True when a stored state belongs to the current frozen snapshot/plan. */
export function gifQueueStateMatchesIdentity(
  state: GifQueueState | null,
  identity: string,
): boolean {
  return state !== null && state.identity === identity
}

function updateItem(
  state: GifQueueState,
  cameraId: string,
  update: (item: GifQueueItem) => GifQueueItem,
): GifQueueState {
  let changed = false
  const items = state.items.map((item) => {
    if (item.cameraId !== cameraId) {
      return item
    }
    changed = true
    return update(item)
  })
  return changed ? { ...state, items } : state
}

/** Mark one item running, clearing any stale error. */
export function markGifQueueItemRunning(
  state: GifQueueState,
  cameraId: string,
): GifQueueState {
  const next = updateItem(state, cameraId, (item) => ({
    ...item,
    status: 'running',
    error: null,
  }))
  return next === state ? state : { ...next, activeCameraId: cameraId }
}

/**
 * Publish encoded bytes for one item. Any previously retained bytes on other
 * items are released so at most one encoded buffer is alive.
 */
export function markGifQueueItemEncoded(
  state: GifQueueState,
  cameraId: string,
  bytes: Uint8Array,
): GifQueueState {
  const items = state.items.map((item) => {
    if (item.cameraId === cameraId) {
      return {
        ...item,
        status: 'encoded' as const,
        error: null,
        encodedBytes: bytes,
      }
    }
    return item.encodedBytes === null ? item : { ...item, encodedBytes: null }
  })
  return { ...state, items, activeCameraId: cameraId }
}

/** Mark one item saved and release its encoded bytes immediately. */
export function markGifQueueItemSaved(
  state: GifQueueState,
  cameraId: string,
  savedFilename: string,
): GifQueueState {
  const next = updateItem(state, cameraId, (item) => ({
    ...item,
    status: 'saved',
    error: null,
    savedFilename,
    encodedBytes: null,
  }))
  return {
    ...next,
    activeCameraId:
      next.activeCameraId === cameraId ? null : next.activeCameraId,
  }
}

/** Mark one item cancelled; save-cancellation can retain bytes for retry. */
export function markGifQueueItemCancelled(
  state: GifQueueState,
  cameraId: string,
  options: { readonly retainBytes?: boolean; readonly error?: string | null } = {},
): GifQueueState {
  const retain = options.retainBytes === true
  const next = updateItem(state, cameraId, (item) => ({
    ...item,
    status: 'cancelled',
    error: options.error ?? null,
    encodedBytes: retain ? item.encodedBytes : null,
  }))
  return {
    ...next,
    activeCameraId:
      next.activeCameraId === cameraId ? null : next.activeCameraId,
  }
}

/** Mark one item failed; render failures drop bytes, save failures retain. */
export function markGifQueueItemFailed(
  state: GifQueueState,
  cameraId: string,
  error: string,
  options: { readonly retainBytes?: boolean } = {},
): GifQueueState {
  const retain = options.retainBytes === true
  const next = updateItem(state, cameraId, (item) => ({
    ...item,
    status: 'failed',
    error,
    encodedBytes: retain ? item.encodedBytes : null,
  }))
  return {
    ...next,
    activeCameraId:
      next.activeCameraId === cameraId ? null : next.activeCameraId,
  }
}

/** Cancel every pending/running/encoded item, keeping saved items untouched. */
export function cancelGifQueuePending(state: GifQueueState): GifQueueState {
  let changed = false
  const items = state.items.map((item) => {
    if (item.status === 'saved' || item.status === 'failed') {
      return item
    }
    if (item.status === 'cancelled' && item.encodedBytes === null) {
      return item
    }
    changed = true
    return {
      ...item,
      status: 'cancelled' as const,
      error: null,
      encodedBytes: null,
    }
  })
  return changed ? { ...state, items, activeCameraId: null } : state
}

/**
 * Retry eligibility: every item that is not already saved. Saved files are
 * never rerun or rewritten; failed/cancelled/pending items are retryable.
 */
export function gifQueueRetryCandidates(state: GifQueueState): GifQueueItem[] {
  return state.items.filter((item) => item.status !== 'saved')
}

/** Reset retryable items to pending while preserving retained save bytes. */
export function prepareGifQueueRetry(state: GifQueueState): GifQueueState {
  return {
    ...state,
    activeCameraId: null,
    items: state.items.map((item) => {
      if (item.status === 'saved') {
        return item
      }
      return {
        ...item,
        status: 'pending' as const,
        error: null,
      }
    }),
  }
}

/** Release every retained encoded buffer (dialogs use this on cleanup). */
export function releaseGifQueueBytes(state: GifQueueState): GifQueueState {
  if (state.items.every((item) => item.encodedBytes === null)) {
    return state
  }
  return {
    ...state,
    items: state.items.map((item) =>
      item.encodedBytes === null ? item : { ...item, encodedBytes: null },
    ),
  }
}

/**
 * Invalidate stale/closed queue work: clear retained buffers and mark any
 * unfinished item cancelled, while preserving already-saved outcomes.
 */
export function invalidateGifQueueState(state: GifQueueState): GifQueueState {
  return {
    ...state,
    activeCameraId: null,
    items: state.items.map((item) => {
      if (item.status === 'saved') {
        return item.encodedBytes === null
          ? item
          : { ...item, encodedBytes: null }
      }
      return {
        ...item,
        status: 'cancelled' as const,
        error: null,
        encodedBytes: null,
      }
    }),
  }
}

/** True when at most one item holds encoded bytes. */
export function gifQueueRetainedByteOwners(state: GifQueueState): string[] {
  return state.items
    .filter((item) => item.encodedBytes !== null)
    .map((item) => item.cameraId)
}

/** Human-readable per-item outcome for the dialog queue list. */
export function gifQueueItemStatusText(
  item: Pick<GifQueueItem, 'status' | 'error' | 'savedFilename'>,
): string {
  switch (item.status) {
    case 'pending':
      return 'Pending'
    case 'running':
      return 'Rendering…'
    case 'encoded':
      return 'Encoded — ready to save'
    case 'saved':
      return `Saved as ${item.savedFilename ?? 'GIF'}`
    case 'cancelled':
      return 'Cancelled — retry available'
    case 'failed':
      return `Failed: ${item.error ?? 'unknown error'}`
  }
}

/** Outcome summary for counts reported after a queue run. */
export function gifQueueSummaryText(state: GifQueueState): string {
  const saved = state.items.filter((item) => item.status === 'saved').length
  const failed = state.items.filter((item) => item.status === 'failed').length
  const cancelled = state.items.filter(
    (item) => item.status === 'cancelled',
  ).length
  const pending = state.items.filter((item) => item.status === 'pending').length
  const total = state.items.length
  const parts = [`${saved} of ${total} GIF${total === 1 ? '' : 's'} saved`]
  if (failed > 0) parts.push(`${failed} failed`)
  if (cancelled > 0) parts.push(`${cancelled} cancelled`)
  if (pending > 0) parts.push(`${pending} pending`)
  return parts.join(' · ')
}

/** Coarse queue UI state derived from item outcomes and run status. */
export function gifQueueOutcomeState(
  state: GifQueueState,
  running: boolean,
): 'idle' | 'pending' | 'running' | 'error' | 'cancelled' | 'done' {
  if (running) return 'running'
  if (state.items.length === 0) return 'idle'
  if (state.items.some((item) => item.status === 'failed')) return 'error'
  if (state.items.every((item) => item.status === 'saved')) return 'done'
  if (state.items.some((item) => item.status === 'cancelled')) {
    return 'cancelled'
  }
  if (
    state.items.every(
      (item) => item.status === 'pending' || item.status === 'encoded',
    )
  ) {
    return 'pending'
  }
  return 'running'
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || /cancel/i.test(error.message))
  )
}

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim().length > 0) {
    return error
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }
  return fallback
}

export interface GifQueueRunOptions {
  readonly initialState: GifQueueState
  /** Build the per-item capture snapshot from the shared frozen plan. */
  readonly getSnapshot: (item: GifQueueItem) => GifCaptureSnapshot
  readonly render: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<Uint8Array>
  readonly save: (bytes: Uint8Array, filename: string) => Promise<string | null>
  readonly signal: AbortSignal
  /** Stale-result guard tied to the frozen snapshot/plan/selection. */
  readonly isCurrent?: () => boolean
  readonly onUpdate?: (state: GifQueueState) => void
  readonly onProgress?: (
    cameraId: string,
    progress: GifExportProgress,
  ) => void
}

/**
 * Run the queue serially: render one item, save it, release its bytes, then
 * advance. Chooser cancellation or save failure stops the queue, keeps the
 * bounded encoded bytes for a retry without re-render, and leaves remaining
 * items pending. Explicit abort cancels the current and pending items while
 * preserving already-saved outcomes.
 */
export async function runGifQueue(
  options: GifQueueRunOptions,
): Promise<GifQueueState> {
  let state = options.initialState
  const isCurrent = (): boolean => options.isCurrent?.() !== false
  const publish = (next: GifQueueState): void => {
    state = next
    options.onUpdate?.(next)
  }
  const invalidate = (): GifQueueState => {
    state = invalidateGifQueueState(state)
    return state
  }
  const cancelAll = (activeId?: string): GifQueueState => {
    let next = state
    if (activeId !== undefined) {
      next = markGifQueueItemCancelled(next, activeId, { retainBytes: false })
    }
    next = cancelGifQueuePending(next)
    publish(next)
    return state
  }

  for (const initialItem of options.initialState.items) {
    if (initialItem.status === 'saved') {
      continue
    }
    if (!isCurrent()) {
      return invalidate()
    }
    if (options.signal.aborted) {
      return cancelAll()
    }
    const cameraId = initialItem.cameraId
    let item = state.items.find((candidate) => candidate.cameraId === cameraId)
    if (item === undefined || item.status === 'saved') {
      continue
    }
    if (item.encodedBytes === null) {
      let snapshot: GifCaptureSnapshot
      try {
        snapshot = options.getSnapshot(item)
      } catch (error) {
        publish(
          markGifQueueItemFailed(
            state,
            cameraId,
            errorMessage(error, 'Could not prepare the camera export.'),
          ),
        )
        return state
      }
      publish(markGifQueueItemRunning(state, cameraId))
      let bytes: Uint8Array
      try {
        bytes = await options.render(snapshot, {
          signal: options.signal,
          onProgress: (progress) => {
            if (isCurrent() && !options.signal.aborted) {
              options.onProgress?.(cameraId, progress)
            }
          },
        })
      } catch (error) {
        if (!isCurrent()) {
          return invalidate()
        }
        if (options.signal.aborted || isAbortError(error)) {
          return cancelAll(cameraId)
        }
        publish(
          markGifQueueItemFailed(
            state,
            cameraId,
            errorMessage(error, 'Could not render the GIF.'),
          ),
        )
        return state
      }
      if (!isCurrent()) {
        return invalidate()
      }
      if (options.signal.aborted) {
        return cancelAll(cameraId)
      }
      publish(markGifQueueItemEncoded(state, cameraId, bytes))
    } else {
      // Retained bytes from a cancelled/failed save: retry save only.
      publish(markGifQueueItemEncoded(state, cameraId, item.encodedBytes))
    }
    item = state.items.find((candidate) => candidate.cameraId === cameraId)
    const encodedBytes = item?.encodedBytes ?? null
    if (item === undefined || encodedBytes === null) {
      publish(
        markGifQueueItemFailed(
          state,
          cameraId,
          'Encoded GIF bytes were released before saving.',
        ),
      )
      return state
    }
    if (!isCurrent()) {
      return invalidate()
    }
    if (options.signal.aborted) {
      return cancelAll(cameraId)
    }
    let savedName: string | null
    try {
      savedName = await options.save(encodedBytes, item.filename)
    } catch (error) {
      if (!isCurrent()) {
        return invalidate()
      }
      publish(
        markGifQueueItemFailed(
          state,
          cameraId,
          errorMessage(error, 'Could not save the GIF.'),
          { retainBytes: true },
        ),
      )
      return state
    }
    if (!isCurrent()) {
      return invalidate()
    }
    if (savedName === null) {
      if (options.signal.aborted) {
        return cancelAll(cameraId)
      }
      publish(
        markGifQueueItemCancelled(state, cameraId, { retainBytes: true }),
      )
      return state
    }
    publish(markGifQueueItemSaved(state, cameraId, savedName))
  }
  return state
}
