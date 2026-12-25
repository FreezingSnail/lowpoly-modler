/**
 * Single state owner for the Animate timeline surfaces.
 *
 * Transport, tracks and inspector are presentational components that read the
 * same controller instance. Draft inputs (clip name, clip length, camera
 * preset/follow/flythrough fields), selected key/cut state, pointer drag state
 * and playback callback dispatch live here so moving or remounting a surface
 * never drops in-progress drafts or selection.
 */

import { withAnimationLayerMuted } from '../editor/animationLayers'
import { bakeClipAnimationLayers } from '../editor/animationPose'
import {
  SUPPORTED_CLIP_FPS,
  type AnimationClip,
  type CameraCut,
  type CameraKeyEasing,
  type ClipFps,
  type PoseKey,
} from '../editor/animationTypes'
import type { ProjectDocument, Vec3 } from '../editor/document'
import { seekPlaybackFrame } from '../editor/clipClock'
import type { DocumentEdit } from '../editor/session'
import {
  deriveShotRegions,
  ensureShotCutIds,
  planClipRateConversion,
  planShotReorder,
  planShotStretch,
  resolveShotRegion,
  setShotGroup,
  shotRegionAtFrame,
  splitShotRegion,
  renameShotRegion,
  type ClipRateConversionPlan,
  type ShotRegion,
  type ShotReorderPlan,
  type ShotStretchPlan,
} from '../editor/shotRegions'
import {
  evaluateLoopClosure,
  type LoopClosureMismatch,
} from '../editor/animationPose'
import {
  CAMERA_MOTION_PRESET_KINDS,
  cameraMotionPresetLabel,
  defaultCameraMotionAxis,
  planCameraMotionPreset,
  type CameraMotionAxis,
  type CameraMotionPresetKind,
  type CameraMotionPresetRequest,
} from '../editor/cameraMotionPresets'
import {
  planCameraFollowPreset,
  planCameraSplineFlythrough,
  type CameraFollowPresetRequest,
  type CameraSplineFlythroughRequest,
} from '../editor/cameraFlythroughs'
import {
  buildTimelineRouteRows,
  buildTimelineRows,
  frameAtPointer,
  keyMoveError,
  planGroupedKeyMove,
  rowLockKey,
  rulerTicks,
  snapFrame,
  snapFrameToMarkers,
  visibleTimelineRows,
  type TimelineRouteRow,
  type TimelineRouteStation,
  type TimelineRow,
} from './animationTimelineRows'
import { CAMERA_RIG_VERSION, type CameraRigRecord } from '../editor/cameraRigs'
import { applyCameraBezierFlythroughEdit } from '../editor/cameraFlythroughs'
import type { EditCommand } from '../scripting/editDsl'
import {
  submitCameraCutInsert,
  submitCameraCutRemove,
  submitCameraCutRetime,
} from './animationTimelineCuts'
import type { AnimationTimelineProps } from './animationTimelineTypes'
import {
  capturePoseClipboard,
  planPosePaste,
  type PastePlan,
  type PoseClipboard,
} from '../editor/poseClipboardTrial'
import {
  planMotionPreset,
  type MotionPresetAxis,
  type MotionPresetKind,
  type MotionPresetPlan,
  type MotionPresetRepeat,
} from '../editor/motionPresetTrial'

export function clampFrame(frame: number, endFrame: number): number {
  return snapFrame(frame, endFrame)
}

/** Sane range-loop default start: current frame clamped so start < end whenever the clip has length. */
export function defaultRangeLoopStart(frame: number, endFrame: number): number {
  if (!Number.isFinite(endFrame) || endFrame <= 0) return 0
  return Math.min(Math.max(0, Math.round(frame)), endFrame - 1)
}

/** X17 trial: disclosed default strength per preset kind (spin degrees / bob+shake metres / swing degrees). */
export function defaultMotionPresetStrength(kind: MotionPresetKind): string {
  switch (kind) {
    case 'spin': return '360'
    case 'bob': return '0.25'
    case 'swing': return '30'
    case 'shake': return '0.1'
  }
}

/** Strict integer draft parse: Number() based, so "6.9"/"6x"/"" are invalid (no parseInt truncation). */
export function parseIntegerDraft(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : null
}

export function frameLabel(frame: number): string {
  return String(Math.round(frame))
}

export function formatScale(scale: Vec3): string {
  const round = (component: number): number =>
    Math.round(component * 1000) / 1000
  return `${round(scale.x)}, ${round(scale.y)}, ${round(scale.z)}`
}

export type ScaleKeyState = 'none' | 'no-key' | 'rest' | 'keyed'

export function scaleKeyState(
  activeClip: AnimationClip | null,
  selectedNodeId: string | null,
  frame: number,
): ScaleKeyState {
  if (activeClip === null || selectedNodeId === null) {
    return 'none'
  }
  const current = trackKeys(activeClip, selectedNodeId).find(
    (key) => key.frame === clampFrame(frame, activeClip.endFrame),
  )
  if (current === undefined) {
    return 'no-key'
  }
  return current.scale === undefined ? 'rest' : 'keyed'
}

export function scaleKeyStateLabel(state: ScaleKeyState): string {
  switch (state) {
    case 'keyed':
      return 'Scale key at this frame'
    case 'rest':
      return 'Key here inherits rest scale'
    case 'no-key':
      return 'No scale key at this frame'
    case 'none':
      return 'No target'
  }
}

export function trackKeys(
  clip: AnimationClip | null,
  nodeId: string | null,
): PoseKey[] {
  if (clip === null || nodeId === null) {
    return []
  }
  return clip.tracks.find((track) => track.nodeId === nodeId)?.keys ?? []
}

function mismatchChannels(mismatch: LoopClosureMismatch): string {
  const channels: string[] = []
  if (mismatch.position) {
    channels.push('position')
  }
  if (mismatch.rotation) {
    channels.push('rotation')
  }
  if (mismatch.scale) {
    channels.push('scale')
  }
  return channels.join(', ')
}

export function mismatchSummary(
  mismatches: readonly LoopClosureMismatch[],
): string {
  return mismatches
    .map(
      (mismatch) =>
        `${mismatch.nodeName} (${mismatch.nodeId}): ${mismatchChannels(mismatch)}`,
    )
    .join(' · ')
}

export interface SelectedKey {
  readonly targetKind: 'node' | 'camera'
  readonly nodeId: string
  readonly frame: number
}

export function rowTargetKey(targetKind: 'node' | 'camera', id: string): string {
  return `${targetKind}:${id}`
}

/**
 * Session-only playback speed ladder (M05 keyboard transport). Speeds are
 * multipliers on elapsed wall-clock time, independent of the authored
 * clip fps: stepping speed never derives from, or changes, the clip rate.
 */
export const PLAYBACK_SPEED_LADDER = [0.25, 0.5, 1, 2, 4] as const

/** Marker-snap reach in frames when marker snapping is enabled (M05). */
export const MARKER_SNAP_TOLERANCE_FRAMES = 3

/**
 * Minimal keyboard-event shape for transport handling (M05). The React
 * layer adapts real events, flagging form fields (inputs/selects/range)
 * and key buttons, which own their arrow-key behavior already.
 */
export interface TimelineKeyboardEventLike {
  readonly key: string
  readonly shiftKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  /** Event originated in an input/select/textarea/contentEditable. */
  readonly formField?: boolean
  /** Event originated on a key button (arrows nudge that key there). */
  readonly keyTarget?: boolean
}

export function cameraAxisLabel(axis: CameraMotionAxis): string {
  switch (axis) {
    case 'x':
      return 'X axis'
    case 'y':
      return 'Y axis'
    case 'z':
      return 'Z axis'
    case 'forward':
      return 'View forward'
    case 'right':
      return 'Camera right'
  }
}

function parseNumberDraft(
  raw: string,
  label: string,
  required: boolean,
): { readonly value?: number; readonly error?: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return required
      ? { error: `${label} is required` }
      : { value: undefined }
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    return { error: `${label} must be a finite number` }
  }
  return { value }
}

function parseOptionalVec3(
  raws: readonly [string, string, string],
  label: string,
): { readonly value?: Vec3; readonly error?: string } {
  if (!raws.some((raw) => raw.trim().length > 0)) {
    return { value: undefined }
  }
  const components: number[] = []
  for (const [index, raw] of raws.entries()) {
    const parsed = parseNumberDraft(raw, `${label} ${'XYZ'[index]}`, true)
    if (parsed.error !== undefined) {
      return { error: parsed.error }
    }
    components.push(parsed.value as number)
  }
  return {
    value: { x: components[0], y: components[1], z: components[2] },
  }
}

type DragState = {
  targetKind: 'node' | 'camera'
  nodeId: string
  fromFrame: number
}

type FollowStringField =
  | 'followStart'
  | 'followEnd'
  | 'followRideX'
  | 'followRideY'
  | 'followRideZ'
  | 'followAimX'
  | 'followAimY'
  | 'followAimZ'
  | 'followRoll'

type PathStringField =
  | 'pathStart'
  | 'pathEnd'
  | 'pathMaxGap'
  | 'pathTargetX'
  | 'pathTargetY'
  | 'pathTargetZ'

export type StringDraftField =
  | 'newClipName'
  | 'clipNameDraft'
  | 'cutFrameDraft'
  | 'cutCameraDraft'
  | 'cutRetimeDraft'
  | 'shotNameDraft'
  | 'shotGroupDraft'
  | 'groupMoveDelta'
  | 'stretchDurationDraft'
  | 'rateTargetFps'
  | 'moveTarget'
  | 'rangeLoopStart'
  | 'rangeLoopEnd'
  | 'motionDuration'
  | 'motionStrength'
  | 'motionSeed'
  | 'lengthDraft'
  | 'presetStart'
  | 'presetEnd'
  | 'presetAmplitude'
  | 'presetPivotX'
  | 'presetPivotY'
  | 'presetPivotZ'
  | 'presetSweep'
  | 'followRideNodeId'
  | 'followAimNodeId'
  | FollowStringField
  | PathStringField

/** Optional host seam for dispatching 1.17 catalog commands as one undo. */
export interface RouteCatalogEditHostProps {
  /**
   * Dispatch one ordered catalog command batch (`create-camera-rig` +
   * `bake-camera-rig`) as a single host transaction with one undo step.
   */
  onRouteCatalogEdit?: (commands: readonly EditCommand[], label: string) => void
}

/** Deterministic path-to-keys bake plan over existing 1.17 catalog commands. */
export interface RouteBakePlan {
  readonly ok: boolean
  readonly reason: string | null
  readonly commands: readonly EditCommand[]
  readonly label: string
  readonly row: TimelineRouteRow | undefined
  readonly cameraId: string | null
  readonly startFrame: number
  readonly endFrame: number
  readonly rigId: string | null
  readonly usesExistingRig: boolean
}

export class AnimationTimelineController {
  private props: AnimationTimelineProps
  private listeners = new Set<() => void>()
  private lastClipId: string | null
  private lastClipName: string | null
  private lastEndFrame: number
  private rowsCache: { document: ProjectDocument; clip: AnimationClip | null; selectedNodeId: string | null; selectedCameraId: string | null; value: TimelineRow[] } | null = null
  private routeRowsCache: { document: ProjectDocument; clip: AnimationClip | null; value: TimelineRouteRow[] } | null = null
  private loopClosureCache: { document: ProjectDocument; clip: AnimationClip; value: ReturnType<typeof evaluateLoopClosure> } | null = null
  // X17: memo of the live drafts plan (pure planner result for exact inputs),
  // following the rows/loop-closure cache pattern. Keyed by document+clip
  // identity plus the full draft params (incl. overwrite, though the plan
  // itself ignores it); planMotionPresetDrafts does not consult
  // locked/hidden (blocked) state — that gate lives in the structural
  // reason — so no editability input belongs in the key.
  private motionPresetPlanCache: {
    document: ProjectDocument
    clip: AnimationClip
    cacheKey: string
    value: { plan: MotionPresetPlan; key: string } | null
  } | null = null

  // Persistent clip/transport drafts.
  newClipName = ''
  clipNameDraft = ''
  lengthDraft = '0'

  // Key selection, drag and move drafts.
  selectedKey: SelectedKey | null = null
  keyError: string | null = null
  moveTarget = '0'
  dragState: DragState | null = null
  dragFrame: number | null = null
  private suppressClick = false

  // Camera cut drafts and selection.
  selectedCutFrame: number | null = null
  cutFrameDraft = '0'
  cutCameraDraft = ''
  cutRetimeDraft = '0'
  cutError: string | null = null

  // M05 grouped editing session state. Collapse, locks, key-set selection,
  // marker snapping and playback speed are session-local UI state: they
  // survive frame changes and playback ticks (syncProps never resets them
  // on frame-only updates) and are never written into the document.
  collapsedGroupIds: ReadonlySet<string> = new Set()
  lockedRowKeys: ReadonlySet<string> = new Set()
  selectedKeys: SelectedKey[] = []
  markerSnapEnabled = false
  playbackSpeed = 1
  groupMoveDelta = '1'
  // M05 shot-region drafts and selection. Shots derive from cameraCuts;
  // `selectedShotId` holds a persisted shot id or a derived id.
  selectedShotId: string | null = null
  shotNameDraft = ''
  shotGroupDraft = ''
  shotError: string | null = null
  shotReorderPreview: ShotReorderPlan | null = null
  stretchDurationDraft = ''
  rateTargetFps = '60'
  timelineEditStatus: string | null = null
  private remapPreviewCache: {
    clip: AnimationClip
    key: string
    stretch: ShotStretchPlan | null
    rate: ClipRateConversionPlan | null
  } | null = null

  // X15 trial: generation-scoped pose clipboard (local UI state only, never
  // in the document), its staged paste preview, and range-loop drafts.
  poseClipboard: PoseClipboard | null = null
  posePastePreview: PastePlan | null = null
  /** True after scrub/play moved away from a previewed frame; paste stays blocked until re-preview. */
  posePasteStale = false
  poseTrialStatus: string | null = null
  private lastDocument: ProjectDocument | null = null
  rangeLoopStart = '0'
  rangeLoopEnd = '0'

  // X17 trial: motion preset drafts + staged preview (local UI state only).
  // The preset generates keys from the sampled pose at the current frame;
  // preview stages the plan's most-displaced key pose and writes no keys.
  motionPresetKind: MotionPresetKind = 'spin'
  motionDuration = '24'
  motionAxis: MotionPresetAxis = 'y'
  motionStrength = '360'
  motionRepeat: MotionPresetRepeat = 'once'
  motionSeed = '17'
  motionOverwrite = false
  motionPresetPreview: MotionPresetPlan | null = null
  private motionPresetPreviewKey: string | null = null
  motionPresetStatus: string | null = null

  // FL8.12 camera motion preset preview controls.
  presetKind: CameraMotionPresetKind = 'orbit'
  presetStart = '0'
  presetEnd = '0'
  presetAmplitude = '1'
  presetAxis: CameraMotionAxis = defaultCameraMotionAxis('orbit')
  presetPivotX = ''
  presetPivotY = ''
  presetPivotZ = ''
  presetSweep = '360'
  presetEasing: CameraKeyEasing = 'linear'
  presetLoop = true
  presetConfirmKey: string | null = null

  // FL8.13 follow preset controls.
  followRideNodeId = ''
  followAimNodeId = ''
  followStart = '0'
  followEnd = '0'
  followRideSpace: 'local' | 'world' = 'local'
  followAimSpace: 'local' | 'world' = 'local'
  followRideX = ''
  followRideY = ''
  followRideZ = ''
  followAimX = ''
  followAimY = ''
  followAimZ = ''
  followRoll = ''
  followEasing: CameraKeyEasing = 'linear'
  followConfirmKey: string | null = null

  // FL8.13 spline flythrough controls.
  pathStart = '0'
  pathEnd = '0'
  pathMaxGap = '24'
  pathEasing: CameraKeyEasing = 'linear'
  pathTargetX = ''
  pathTargetY = ''
  pathTargetZ = ''
  pathConfirmKey: string | null = null

  // M08 session-local rail/path disclosure and deterministic station
  // selection. Never persisted into the document.
  collapsedRouteIds: ReadonlySet<string> = new Set()
  selectedRouteId: string | null = null
  selectedRouteStationIndex: number | null = null
  routeStatus: string | null = null

  constructor(props: AnimationTimelineProps) {
    this.props = props
    const endFrame = props.activeClip?.endFrame ?? 0
    this.lastClipId = props.activeClip?.id ?? null
    this.lastClipName = props.activeClip?.name ?? null
    this.lastEndFrame = endFrame
    this.clipNameDraft = props.activeClip?.name ?? ''
    this.lengthDraft = String(endFrame)
    this.presetEnd = String(endFrame)
    this.followEnd = String(endFrame)
    this.pathEnd = String(endFrame)
    this.rangeLoopStart = String(defaultRangeLoopStart(props.frame, endFrame))
    this.rangeLoopEnd = String(endFrame)
    this.lastDocument = props.document
    // M05: adopt the workspace speed when the shell wired one (the
    // workspace is the playback-loop owner; the controller mirrors it).
    this.playbackSpeed =
      typeof props.animationWorkspace?.getPlaybackSpeed === 'function'
        ? (props.animationWorkspace.getPlaybackSpeed() ?? 1)
        : 1
  }

  get timelineProps(): AnimationTimelineProps {
    return this.props
  }

  get activeClip(): AnimationClip | null {
    return this.props.activeClip
  }

  get selectedCameraId(): string | null {
    return this.props.selectedCameraId ?? null
  }

  get selectedCameraName(): string | null {
    return this.props.selectedCameraName ?? null
  }

  get selectedCameraLocked(): boolean {
    return this.props.selectedCameraLocked ?? false
  }

  get cameraPathEditing(): boolean {
    return this.props.cameraPathEditing ?? false
  }

  get cameraPathPoints(): readonly Vec3[] {
    return this.props.cameraPathPoints ?? []
  }

  get cameraPathClosed(): boolean {
    return this.props.cameraPathClosed ?? false
  }

  get cameraPathSelectedIndex(): number | null {
    return this.props.cameraPathSelectedIndex ?? null
  }

  get document(): ProjectDocument {
    return this.props.document
  }

  get frame(): number {
    return this.props.frame
  }

  /** F2 live workspace when the shell wired one (see AnimationTimelineProps). */
  get animationWorkspace() {
    return this.props.animationWorkspace ?? null
  }

  get playing(): boolean {
    return this.props.playing
  }

  get staged(): boolean {
    return this.props.staged
  }

  get endFrame(): number {
    return this.props.activeClip?.endFrame ?? 0
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }

  /**
   * Keep the latest props and reset clip-scoped drafts only when the clip
   * identity/name/length actually changes. Ordinary parent re-renders keep
   * every draft and selection intact.
   */
  syncProps(next: AnimationTimelineProps): void {
    const nextClipId = next.activeClip?.id ?? null
    const nextClipName = next.activeClip?.name ?? null
    const nextEndFrame = next.activeClip?.endFrame ?? 0
    const clipChanged = nextClipId !== this.lastClipId
    const nameChanged = nextClipName !== this.lastClipName
    const endFrameChanged = nextEndFrame !== this.lastEndFrame
    const documentChanged = this.lastDocument !== null && next.document !== this.lastDocument
    this.lastDocument = next.document
    this.props = next

    // M08: session-local route disclosure/selection is pruned against the
    // live document; a clip switch clears the clip-specific station only.
    if (documentChanged || clipChanged) {
      const routeIds = new Set(
        (next.document.bezierRoutes ?? []).map((route) => route.id),
      )
      this.collapsedRouteIds = new Set(
        [...this.collapsedRouteIds].filter((id) => routeIds.has(id)),
      )
      if (this.selectedRouteId !== null && !routeIds.has(this.selectedRouteId)) {
        this.selectedRouteId = null
        this.selectedRouteStationIndex = null
      }
    }

    // X15/L1: document identity change (project replacement or any commit
    // producing a new snapshot) invalidates the local clipboard/preview.
    if (documentChanged && !clipChanged) {
      this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId) ?? this.poseClipboard?.entries.map((e) => e.nodeId))
      this.poseClipboard = null
      this.posePastePreview = null
      this.posePasteStale = false
      this.clearMotionPresetPreview()
    }

    if (clipChanged) {
      this.selectedKey = null
      this.selectedKeys = []
      this.selectedShotId = null
      this.shotNameDraft = ''
      this.shotGroupDraft = ''
      this.shotError = null
      this.shotReorderPreview = null
      this.keyError = null
      this.dragState = null
      this.dragFrame = null
      this.selectedCutFrame = null
      this.cutError = null
      this.cutFrameDraft = String(next.frame)
      this.cutRetimeDraft = '0'
      // X15: clipboard is generation/clip-scoped local state — a new clip
      // invalidates both the copied pose and any staged paste preview.
      this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId) ?? this.poseClipboard?.entries.map((e) => e.nodeId))
      this.poseClipboard = null
      this.posePastePreview = null
      this.posePasteStale = false
      this.poseTrialStatus = null
      this.clearMotionPresetPreview()
      this.motionPresetStatus = null
      this.rangeLoopStart = String(defaultRangeLoopStart(next.frame, nextEndFrame))
      this.rangeLoopEnd = String(nextEndFrame)
      this.selectedRouteStationIndex = null
      this.routeStatus = null
    }
    // X15/M2: scrubbing/playback away from the previewed frame invalidates
    // the staged paste preview (workspace staging is cleared wholesale by
    // setFrame; we scoped-clear our ids and block paste until re-preview).
    if (!clipChanged && !documentChanged && this.posePastePreview !== null
      && clampFrame(Math.round(next.frame), nextEndFrame) !== this.posePastePreview.frame) {
      this.scopedClearPoseStaging(this.posePastePreview.updates.map((u) => u.nodeId))
      this.posePastePreview = null
      this.posePasteStale = true
      this.poseTrialStatus = 'Paste preview stale — scrubbing invalidated it. Preview again before applying.'
    }
    // X17: scrubbing away from the previewed start frame invalidates the
    // motion preview (its base pose was sampled at that frame).
    if (!clipChanged && !documentChanged && this.motionPresetPreview !== null
      && clampFrame(Math.round(next.frame), nextEndFrame) !== this.motionPresetPreview.rangeStart) {
      this.clearMotionPresetPreview()
      this.motionPresetStatus = 'Motion preview stale — scrubbing invalidated it. Preview again before applying.'
    }
    if (clipChanged || nameChanged) {
      this.clipNameDraft = nextClipName ?? ''
    }
    if (clipChanged || endFrameChanged) {
      this.lengthDraft = String(nextEndFrame)
      this.presetEnd = String(nextEndFrame)
      this.followEnd = String(nextEndFrame)
      this.pathEnd = String(nextEndFrame)
      this.presetConfirmKey = null
      this.followConfirmKey = null
      this.pathConfirmKey = null
    }
    this.lastClipId = nextClipId
    this.lastClipName = nextClipName
    this.lastEndFrame = nextEndFrame

    // Drop selections whose backing keys or cuts no longer exist.
    if (this.selectedCutFrame !== null) {
      const cuts = next.activeClip?.cameraCuts ?? []
      if (!cuts.some((cut) => cut.frame === this.selectedCutFrame)) {
        this.selectedCutFrame = null
      }
    }
    if (this.selectedKey !== null) {
      const rows = this.rows
      const row = this.rowForKey(this.selectedKey, rows)
      if (row === undefined || !row.frames.includes(this.selectedKey.frame)) {
        this.selectedKey = null
      }
    }
    // M05: prune the key set and shot selection against the new clip, but
    // never on frame-only changes — playback/scrub keeps every selection,
    // folder disclosure and lock exactly as the user left them.
    if (this.selectedKeys.length > 0) {
      const rows = this.rows
      this.selectedKeys = this.selectedKeys.filter((selected) => {
        const row = this.rowForKey(selected, rows)
        return row !== undefined && row.frames.includes(selected.frame)
      })
    }
    if (this.selectedShotId !== null) {
      const clip = next.activeClip
      const regions = clip === null ? [] : deriveShotRegions(clip)
      if (!regions.some(
        (region) =>
          region.shotId === this.selectedShotId ||
          region.derivedId === this.selectedShotId,
      )) {
        this.selectedShotId = null
      }
    }
  }

  /** Effects that historically ran once after the timeline mounted. */
  mount(): void {
    this.selectedKey = null
    this.keyError = null
    this.dragState = null
    this.dragFrame = null
    this.selectedCutFrame = null
    this.cutError = null
    this.cutFrameDraft = String(this.props.frame)
    this.cutRetimeDraft = '0'
    this.notify()
  }

  // ------------------------------------------------------------------ derived

  get keys(): PoseKey[] {
    return trackKeys(this.props.activeClip, this.props.selectedNodeId)
  }

  get scaleState(): ScaleKeyState {
    return scaleKeyState(
      this.props.activeClip,
      this.props.selectedNodeId,
      this.props.frame,
    )
  }

  get loopClosure() {
    const clip = this.props.activeClip
    if (clip === null) return null
    const document = this.props.document
    if (this.loopClosureCache?.document === document && this.loopClosureCache.clip === clip) {
      return this.loopClosureCache.value
    }
    const value = evaluateLoopClosure(document, clip)
    this.loopClosureCache = { document, clip, value }
    return value
  }

  get loopOpen(): boolean {
    const closure = this.loopClosure
    return (
      this.props.activeClip?.loop === true &&
      closure !== null &&
      !closure.closed
    )
  }

  get loopState(): 'none' | 'off' | 'open' | 'closed' {
    if (this.props.activeClip === null) {
      return 'none'
    }
    if (!this.props.activeClip.loop) {
      return 'off'
    }
    return this.loopOpen ? 'open' : 'closed'
  }

  get selectedEditableNodeId(): string | null {
    return this.props.selectedNodeId !== null && this.props.selectedNodeEditable
      ? this.props.selectedNodeId
      : null
  }

  get rows(): TimelineRow[] {
    const document = this.props.document
    const clip = this.props.activeClip
    const selectedNodeId = this.selectedEditableNodeId
    const selectedCameraId = this.props.selectedCameraId ?? null
    const cached = this.rowsCache
    if (cached?.document === document && cached.clip === clip && cached.selectedNodeId === selectedNodeId && cached.selectedCameraId === selectedCameraId) return cached.value
    const value = buildTimelineRows(document, clip, selectedNodeId, selectedCameraId)
    this.rowsCache = { document, clip, selectedNodeId, selectedCameraId, value }
    return value
  }

  get ticks(): readonly number[] {
    return rulerTicks(this.endFrame)
  }

  // --------------------------------------------------------- M08 rail/path state

  /** Rail/path rows derived from the document's persisted `bezierRoutes`. */
  get routeRows(): TimelineRouteRow[] {
    const document = this.props.document
    const clip = this.props.activeClip
    const cached = this.routeRowsCache
    if (cached?.document === document && cached.clip === clip) {
      return cached.value
    }
    const value = buildTimelineRouteRows(document, clip)
    this.routeRowsCache = { document, clip, value }
    return value
  }

  get selectedRouteRow(): TimelineRouteRow | undefined {
    return this.selectedRouteId === null
      ? undefined
      : this.routeRows.find((row) => row.routeId === this.selectedRouteId)
  }

  get selectedRouteStation(): TimelineRouteStation | undefined {
    const row = this.selectedRouteRow
    if (row === undefined || this.selectedRouteStationIndex === null) {
      return undefined
    }
    return row.stations[this.selectedRouteStationIndex]
  }

  isRouteCollapsed(routeId: string): boolean {
    return this.collapsedRouteIds.has(routeId)
  }

  toggleRouteCollapsed(routeId: string): void {
    const next = new Set(this.collapsedRouteIds)
    if (next.has(routeId)) {
      next.delete(routeId)
    } else {
      next.add(routeId)
    }
    this.collapsedRouteIds = next
    this.notify()
  }

  selectRoute(routeId: string | null): void {
    if (routeId !== null && !this.routeRows.some((row) => row.routeId === routeId)) {
      return
    }
    this.selectedRouteId = routeId
    this.selectedRouteStationIndex = null
    this.notify()
  }

  /** Deterministic jump-to-station: same route + station index → same frame. */
  selectRouteStation(routeId: string, index: number): TimelineRouteStation | null {
    const row = this.routeRows.find((candidate) => candidate.routeId === routeId)
    const station = row?.stations[index]
    if (row === undefined || station === undefined) {
      return null
    }
    this.selectedRouteId = routeId
    this.selectedRouteStationIndex = index
    this.scrub(station.frame)
    this.notify()
    return station
  }

  /** Keyboard-accessible station navigation (arrows, Home/End, Enter/Space). */
  handleRouteStationKeyDown(routeId: string, index: number, key: string): boolean {
    const row = this.routeRows.find((candidate) => candidate.routeId === routeId)
    if (row === undefined || row.stations.length === 0) {
      return false
    }
    const last = row.stations.length - 1
    let target: number | null = null
    switch (key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        target = Math.max(0, index - 1)
        break
      case 'ArrowRight':
      case 'ArrowDown':
        target = Math.min(last, index + 1)
        break
      case 'Home':
        target = 0
        break
      case 'End':
        target = last
        break
      case 'Enter':
      case ' ':
        target = index
        break
      default:
        return false
    }
    return this.selectRouteStation(routeId, target) !== null
  }

  /** Block reason for the route bake control, or null when it can run. */
  routeBakeReason(routeId: string): string | null {
    const plan = this.routeBakePlan(routeId)
    return plan.ok ? null : plan.reason
  }

  /**
   * Build the minimal path-to-keys bake over existing 1.17 catalog commands:
   * `create-camera-rig` (only when no rail rig owns the route) followed by
   * `bake-camera-rig`, so both edits commit as one atomic undo step.
   */
  routeBakePlan(routeId: string): RouteBakePlan {
    const empty: RouteBakePlan = {
      ok: false,
      reason: null,
      commands: [],
      label: 'Bake rail path to keys',
      row: undefined,
      cameraId: null,
      startFrame: 0,
      endFrame: 0,
      rigId: null,
      usesExistingRig: false,
    }
    const clip = this.props.activeClip
    const row = this.routeRows.find((candidate) => candidate.routeId === routeId)
    if (clip === null || row === undefined) {
      return { ...empty, reason: 'Select a route and a clip before baking' }
    }
    const cameras = this.props.document.cameras ?? []
    const selectedCamera = this.props.selectedCameraId
    const cameraId =
      selectedCamera !== null &&
      selectedCamera !== undefined &&
      cameras.some((camera) => camera.id === selectedCamera)
        ? selectedCamera
        : (cameras[0]?.id ?? null)
    if (cameraId === null || cameraId.length === 0) {
      return { ...empty, row, reason: 'Select a saved camera before baking a route to keys' }
    }
    const existing = (this.props.document.cameraRigs ?? []).find(
      (rig) =>
        rig.profile === 'rail' &&
        (rig.clipId === undefined || rig.clipId === clip.id) &&
        rig.cameraId === cameraId &&
        rig.position.kind === 'path' &&
        rig.position.routeId === routeId,
    )
    const rigId = existing?.id ?? `rail-${routeId}-${cameraId}`
    const commands: EditCommand[] = []
    if (existing === undefined) {
      const rig: CameraRigRecord = {
        version: CAMERA_RIG_VERSION,
        id: rigId,
        name: `Rail · ${row.name}`,
        cameraId,
        clipId: clip.id,
        profile: 'rail',
        startFrame: row.startFrame,
        endFrame: row.endFrame,
        position: {
          kind: 'path',
          routeId,
          startFrame: row.startFrame,
          endFrame: row.endFrame,
        },
        aim: { kind: 'path-tangent', routeId },
        lens: { kind: 'saved' },
        shift: { kind: 'saved' },
      }
      commands.push({ type: 'create-camera-rig', rig })
    }
    commands.push({
      type: 'bake-camera-rig',
      rigId,
      clipId: clip.id,
      confirmReplace: true,
    })
    return {
      ok: true,
      reason: null,
      commands,
      label: `Bake rail path ${row.name} to camera keys`,
      row,
      cameraId,
      startFrame: row.startFrame,
      endFrame: row.endFrame,
      rigId,
      usesExistingRig: existing !== undefined,
    }
  }

  /**
   * Trigger one path-to-keys bake. The catalog seam is preferred when the
   * host wires it; otherwise the existing `applyClipEdit` bridge applies the
   * one-undo `applyCameraBezierFlythroughEdit` plan for the same route span.
   */
  bakeRouteToKeys(routeId: string): boolean {
    const plan = this.routeBakePlan(routeId)
    if (!plan.ok || plan.row === undefined || plan.cameraId === null) {
      this.routeStatus = plan.reason ?? 'Cannot bake this route'
      this.notify()
      return false
    }
    const host = this.props as AnimationTimelineProps & Partial<RouteCatalogEditHostProps>
    if (typeof host.onRouteCatalogEdit === 'function') {
      try {
        host.onRouteCatalogEdit(plan.commands, plan.label)
        this.routeStatus = `Baked ${plan.row.name} to camera keys · Cmd/Ctrl+Z to undo`
        this.notify()
        return true
      } catch (error) {
        this.routeStatus =
          error instanceof Error ? error.message : 'Could not bake route to keys'
        this.notify()
        return false
      }
    }
    if (typeof this.props.applyClipEdit === 'function') {
      const record = (this.props.document.bezierRoutes ?? []).find(
        (candidate) => candidate.id === routeId,
      )
      if (record === undefined) {
        this.routeStatus = `Route "${routeId}" is missing from the document`
        this.notify()
        return false
      }
      try {
        this.props.applyClipEdit(
          applyCameraBezierFlythroughEdit(
            this.props.activeClip!.id,
            plan.cameraId,
            { route: record, startFrame: plan.startFrame, endFrame: plan.endFrame },
            { confirmReplace: true },
          ),
        )
        this.routeStatus = `Baked ${plan.row.name} to camera keys · Cmd/Ctrl+Z to undo`
        this.notify()
        return true
      } catch (error) {
        this.routeStatus =
          error instanceof Error ? error.message : 'Could not bake route to keys'
        this.notify()
        return false
      }
    }
    this.routeStatus = 'Route bake is unavailable until a host edit seam is wired'
    this.notify()
    return false
  }

  // ------------------------------------------------- M06 layer authoring gestures

  /**
   * M06 pose-layer row decision: `buildTimelineRows` emits property-layer
   * rows carrying `TimelineRow.layerId` only. Pose-layer rows are deliberately
   * NOT emitted because a layer pose track shares the base node's `nodeId`
   * and key identity; duplicating it would collide with base pose row
   * selection, drag and lock semantics until a dedicated `(layerId, nodeId)`
   * key-routing path is introduced. Layer mute and bake gestures therefore
   * attach to property-layer rows (identified by `row.layerId`) and a
   * clip-level bake control, so pose-only layers remain bakeable.
   */
  animationLayerRowMuted(layerId: string): boolean {
    return this.props.activeClip?.layers?.find((layer) => layer.id === layerId)?.muted === true
  }

  /** Block reason for one layer's mute toggle, or null when it can run. */
  animationLayerMuteReason(layerId: string): string | null {
    const clip = this.props.activeClip
    if (clip === null) return 'Select a clip before muting a layer'
    if (!(clip.layers ?? []).some((layer) => layer.id === layerId)) {
      return `Clip "${clip.id}" has no animation layer "${layerId}"`
    }
    return null
  }

  /** Block reason for the clip's bake-layers control, or null when it can run. */
  animationLayerBakeReason(): string | null {
    const clip = this.props.activeClip
    if (clip === null) return 'Select a clip before baking animation layers'
    if ((clip.layers ?? []).length === 0) return 'This clip has no animation layers to bake'
    return null
  }

  /**
   * Dispatch one whole-clip layer mute edit as a single undo step. The
   * catalog seam (`set-animation-layer-muted`) is preferred; when unwired,
   * the `applyClipEdit` bridge applies `withAnimationLayerMuted` to the
   * working document with the same one-undo semantics.
   */
  toggleAnimationLayerMuted(layerId: string): boolean {
    const reason = this.animationLayerMuteReason(layerId)
    const clip = this.props.activeClip
    if (reason !== null || clip === null) {
      this.timelineEditStatus = reason ?? 'Cannot mute this animation layer'
      this.notify()
      return false
    }
    const muted = !this.animationLayerRowMuted(layerId)
    const label = `${muted ? 'Mute' : 'Unmute'} animation layer ${layerId}`
    const host = this.props as AnimationTimelineProps & Partial<RouteCatalogEditHostProps>
    if (typeof host.onRouteCatalogEdit === 'function') {
      try {
        host.onRouteCatalogEdit(
          [{ type: 'set-animation-layer-muted', clipId: clip.id, layerId, muted }],
          label,
        )
        this.timelineEditStatus = `${label} · Cmd/Ctrl+Z to undo.`
        this.notify()
        return true
      } catch (error) {
        this.timelineEditStatus =
          error instanceof Error ? error.message : 'Could not update animation layer mute'
        this.notify()
        return false
      }
    }
    if (typeof this.props.applyClipEdit === 'function') {
      try {
        this.props.applyClipEdit((document) => {
          const working = document.clips.find((candidate) => candidate.id === clip.id)
          if (working === undefined) return document
          const nextClip = withAnimationLayerMuted(working, layerId, muted)
          return {
            ...document,
            clips: document.clips.map((candidate) =>
              candidate.id === working.id ? nextClip : candidate,
            ),
          }
        })
        this.timelineEditStatus = `${label} · Cmd/Ctrl+Z to undo.`
        this.notify()
        return true
      } catch (error) {
        this.timelineEditStatus =
          error instanceof Error ? error.message : 'Could not update animation layer mute'
        this.notify()
        return false
      }
    }
    this.timelineEditStatus = 'Layer mute is unavailable until a host edit seam is wired'
    this.notify()
    return false
  }

  /**
   * Bake the active clip's composed base + effective layers into a layer-free
   * clip as one undo step. Default `mode` is `'replace'` (same clip id, layers
   * removed, one undo restores them); `'new-clip'` appends a baked clip.
   * Prefers the catalog command (`bake-animation-layers`, carrying residuals),
   * falling back to `bakeClipAnimationLayers` over `applyClipEdit`.
   */
  bakeAnimationLayers(mode: 'replace' | 'new-clip' = 'replace'): boolean {
    const reason = this.animationLayerBakeReason()
    const clip = this.props.activeClip
    if (reason !== null || clip === null) {
      this.timelineEditStatus = reason ?? 'Cannot bake these animation layers'
      this.notify()
      return false
    }
    const label = `Bake animation layers (${mode === 'replace' ? 'replace' : 'new clip'})`
    const host = this.props as AnimationTimelineProps & Partial<RouteCatalogEditHostProps>
    if (typeof host.onRouteCatalogEdit === 'function') {
      try {
        host.onRouteCatalogEdit(
          [
            {
              type: 'bake-animation-layers',
              clipId: clip.id,
              ...(mode === 'new-clip'
                ? { mode: 'new-clip', newClipId: `${clip.id}-baked` }
                : { mode: 'replace' }),
            },
          ],
          label,
        )
        this.timelineEditStatus = `${label} · Cmd/Ctrl+Z to undo.`
        this.notify()
        return true
      } catch (error) {
        this.timelineEditStatus =
          error instanceof Error ? error.message : 'Could not bake animation layers'
        this.notify()
        return false
      }
    }
    if (typeof this.props.applyClipEdit === 'function') {
      try {
        this.props.applyClipEdit((document) => {
          const working = document.clips.find((candidate) => candidate.id === clip.id)
          if (working === undefined || (working.layers ?? []).length === 0) return document
          const baked = bakeClipAnimationLayers(document, working, {
            id: mode === 'replace' ? working.id : `${working.id}-baked`,
            name: mode === 'replace' ? working.name : `${working.name} (baked)`,
          })
          return mode === 'replace'
            ? {
                ...document,
                clips: document.clips.map((candidate) =>
                  candidate.id === working.id ? baked.clip : candidate,
                ),
              }
            : { ...document, clips: [...document.clips, baked.clip] }
        })
        this.timelineEditStatus = `${label} · Cmd/Ctrl+Z to undo.`
        this.notify()
        return true
      } catch (error) {
        this.timelineEditStatus =
          error instanceof Error ? error.message : 'Could not bake animation layers'
        this.notify()
        return false
      }
    }
    this.timelineEditStatus = 'Layer bake is unavailable until a host edit seam is wired'
    this.notify()
    return false
  }

  // ------------------------------------------------- M05 grouped editing state

  /** Rows after folder disclosure: descendants of collapsed groups hide. */
  get visibleRows(): TimelineRow[] {
    return visibleTimelineRows(this.rows, this.collapsedGroupIds)
  }

  /** Shot regions derived from the active clip's cut lane (M05). */
  get shotRegions(): ShotRegion[] {
    const clip = this.props.activeClip
    return clip === null ? [] : deriveShotRegions(clip)
  }

  get selectedShot(): ShotRegion | undefined {
    return this.selectedShotId === null
      ? undefined
      : resolveShotRegion(this.shotRegions, this.selectedShotId)
  }

  isGroupCollapsed(groupId: string): boolean {
    return this.collapsedGroupIds.has(groupId)
  }

  toggleGroupCollapsed(groupId: string): void {
    const next = new Set(this.collapsedGroupIds)
    if (next.has(groupId)) {
      next.delete(groupId)
    } else {
      next.add(groupId)
    }
    this.collapsedGroupIds = next
    this.notify()
  }

  isRowLocked(row: TimelineRow): boolean {
    return this.lockedRowKeys.has(rowLockKey(row))
  }

  setMarkerSnapEnabled(enabled: boolean): void {
    this.markerSnapEnabled = enabled
    this.timelineEditStatus = enabled
      ? `Marker snapping on (within ${MARKER_SNAP_TOLERANCE_FRAMES} frames).`
      : 'Marker snapping off.'
    this.notify()
  }

  toggleRowLock(row: TimelineRow): void {
    const key = rowLockKey(row)
    const next = new Set(this.lockedRowKeys)
    if (next.has(key)) {
      next.delete(key)
    } else {
      next.add(key)
    }
    this.lockedRowKeys = next
    this.notify()
  }

  isKeyInSet(targetKind: 'node' | 'camera', nodeId: string, frame: number): boolean {
    return this.selectedKeys.some(
      (selected) =>
        selected.targetKind === targetKind &&
        selected.nodeId === nodeId &&
        selected.frame === frame,
    )
  }

  /** Time-remap lane ids locked for previews: session lane locks that exist on this clip, plus document-locked cameras (M04 document-planner parity). */
  get remapLockedLaneIds(): string[] {
    const clip = this.props.activeClip
    if (clip === null) return []
    const laneExists = (laneId: string): boolean => {
      if (laneId.startsWith('pose:')) {
        const nodeId = laneId.slice('pose:'.length)
        return (clip.tracks ?? []).some((track) => track.nodeId === nodeId)
      }
      if (laneId.startsWith('camera:')) {
        const cameraId = laneId.slice('camera:'.length)
        return (clip.cameraTracks ?? []).some((track) => track.cameraId === cameraId)
      }
      if (laneId.startsWith('property:')) {
        const parts = laneId.split(':')
        return (clip.propertyTracks ?? []).some(
          (track) =>
            track.targetKind === parts[1] &&
            track.targetId === parts[2] &&
            track.property === parts[3],
        )
      }
      return false
    }
    const ids = new Set<string>()
    for (const key of this.lockedRowKeys) {
      const laneId = key.startsWith('node:')
        ? `pose:${key.slice('node:'.length)}`
        : key
      if (laneExists(laneId)) ids.add(laneId)
    }
    for (const camera of this.props.document.cameras ?? []) {
      if (camera.locked === true) {
        const laneId = `camera:${camera.id}`
        if (laneExists(laneId)) ids.add(laneId)
      }
    }
    return [...ids]
  }

  /** Explicit selected-lane scope from the key set, or undefined for all lanes. */
  get remapScopeLaneIds(): string[] | undefined {
    if (this.selectedKeys.length === 0) return undefined
    const laneIds = new Set<string>()
    for (const selected of this.selectedKeys) {
      laneIds.add(
        selected.targetKind === 'camera'
          ? `camera:${selected.nodeId}`
          : `pose:${selected.nodeId}`,
      )
    }
    return [...laneIds]
  }

  private planRemapPreviews(): {
    stretch: ShotStretchPlan | null
    rate: ClipRateConversionPlan | null
  } {
    const clip = this.props.activeClip
    if (clip === null) return { stretch: null, rate: null }
    const region = this.selectedShot
    const duration = parseIntegerDraft(this.stretchDurationDraft)
    const targetFpsRaw = Number(this.rateTargetFps)
    const targetFps = (SUPPORTED_CLIP_FPS as readonly number[]).includes(targetFpsRaw)
      ? (targetFpsRaw as ClipFps)
      : null
    const scopeKey = this.remapScopeLaneIds?.join(',') ?? 'all'
    const lockKey = this.remapLockedLaneIds.join(',')
    const key = [
      region?.shotId ?? region?.derivedId ?? '',
      this.stretchDurationDraft,
      this.rateTargetFps,
      scopeKey,
      lockKey,
    ].join('|')
    const cached = this.remapPreviewCache
    if (cached !== null && cached.clip === clip && cached.key === key) {
      return cached
    }
    const scope = this.remapScopeLaneIds
    const options = {
      lockedLaneIds: this.remapLockedLaneIds,
      ...(scope === undefined ? {} : { scope: { kind: 'selected' as const, laneIds: scope } }),
    }
    const stretch =
      region !== undefined && duration !== null
        ? planShotStretch(clip, region.shotId ?? region.derivedId, duration, options)
        : null
    const rate =
      targetFps === null
        ? null
        : planClipRateConversion(clip, targetFps, { lockedLaneIds: options.lockedLaneIds })
    this.remapPreviewCache = { clip, key, stretch, rate }
    return { stretch, rate }
  }

  /** Dry-run stretch preview for the selected shot (M04 planner math). */
  get stretchPreview(): ShotStretchPlan | null {
    return this.planRemapPreviews().stretch
  }

  /** Dry-run rate-conversion preview for the whole clip (M04 planner math). */
  get ratePreview(): ClipRateConversionPlan | null {
    return this.planRemapPreviews().rate
  }

  get stretchPreviewSummary(): string | null {
    const preview = this.stretchPreview
    if (preview === null) return null
    if (!preview.ok || preview.plan === null) {
      return `Stretch preview refused: ${preview.errors.join(' ')}`
    }
    const plan = preview.plan
    return [
      `Stretch shot frames ${preview.startFrame}-${preview.endFrameExclusive} to ${preview.durationFrames} frames`,
      `${plan.counts.movedKeys} key(s) move across ${plan.counts.inScopeLanes} lane(s)`,
      plan.before === null || plan.after === null
        ? null
        : `clip ${plan.before.endFrame}@${plan.before.fps ?? '?'} -> ${plan.after.endFrame}@${plan.after.fps ?? '?'}`,
      plan.collisions.length > 0 ? `${plan.collisions.length} collision(s)` : null,
      plan.warnings.length > 0 ? `${plan.warnings.length} warning(s)` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · ')
  }

  get ratePreviewSummary(): string | null {
    const preview = this.ratePreview
    if (preview === null) return null
    if (!preview.ok || preview.plan === null) {
      return `Rate preview refused: ${preview.errors.join(' ')}`
    }
    const plan = preview.plan
    if (plan.before === null || plan.after === null) return null
    return [
      `Convert ${plan.before.endFrame}@${plan.before.fps ?? '?'} -> ${plan.after.endFrame}@${plan.after.fps ?? '?'}`,
      'duration preserved',
      `${plan.counts.movedKeys} key(s) move`,
      plan.collisions.length > 0 ? `${plan.collisions.length} collision(s)` : null,
      plan.warnings.length > 0 ? `${plan.warnings.length} warning(s)` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · ')
  }

  /** Why the grouped move cannot run right now, or null when it can. */
  get groupedMoveReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.props.playing) return 'Pause playback to move keys.'
    if (this.selectedKeys.length === 0) return 'Select at least one key first (Shift-click adds keys to the set).'
    const delta = parseIntegerDraft(this.groupMoveDelta)
    if (delta === null) return 'Move-by delta must be a whole number of frames (e.g. 2 or -3).'
    if (delta === 0) return 'Move-by delta is zero — nothing to move.'
    for (const selected of this.selectedKeys) {
      const row = this.rowForKey(selected)
      if (row !== undefined && this.isRowLocked(row)) {
        return `Lane "${row.name}" is locked; unlock it before moving its keys.`
      }
    }
    return null
  }

  get splitShotReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.props.playing) return 'Pause playback to split a shot.'
    const frame = clampFrame(Math.round(this.props.frame), this.endFrame)
    if ((this.props.activeClip.cameraCuts ?? []).some((cut) => cut.frame === frame)) {
      return `Frame ${frame} already has a camera cut.`
    }
    return null
  }

  get presetCamera() {
    return this.props.selectedCameraId === null ||
      this.props.selectedCameraId === undefined
      ? undefined
      : (this.props.document.cameras ?? []).find(
          (camera) => camera.id === this.props.selectedCameraId,
        )
  }

  get presetPeriodic(): boolean {
    return this.presetKind === 'orbit' || this.presetKind === 'drift'
  }

  get followNodes(): {
    readonly id: string
    readonly name: string
    readonly kind: string
  }[] {
    return [
      ...this.props.document.groups.map((group) => ({
        id: group.id,
        name: group.name,
        kind: 'Group',
      })),
      ...this.props.document.parts.map((part) => ({
        id: part.id,
        name: part.name,
        kind: 'Part',
      })),
    ]
  }

  get presetPreview(): {
    readonly request: CameraMotionPresetRequest | null
    readonly plan: ReturnType<typeof planCameraMotionPreset> | null
    readonly error: string | null
  } {
    const { activeClip, document } = this.props
    const selectedCameraId = this.props.selectedCameraId ?? null
    const presetCamera = this.presetCamera
    if (
      activeClip === null ||
      selectedCameraId === null ||
      presetCamera === undefined
    ) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(this.presetStart, 'Start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(this.presetEnd, 'End frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const amplitude = parseNumberDraft(this.presetAmplitude, 'Amplitude', true)
    if (amplitude.error !== undefined) {
      return { request: null, plan: null, error: amplitude.error }
    }
    let pivot: Vec3 | undefined
    const rawPivot = [this.presetPivotX, this.presetPivotY, this.presetPivotZ]
    if (rawPivot.some((entry) => entry.trim().length > 0)) {
      const fallback = presetCamera.target
      const parsedPivot: number[] = []
      for (const [index, raw] of rawPivot.entries()) {
        const component = parseNumberDraft(
          raw,
          `Pivot ${index === 0 ? 'X' : index === 1 ? 'Y' : 'Z'}`,
          false,
        )
        if (component.error !== undefined) {
          return { request: null, plan: null, error: component.error }
        }
        parsedPivot.push(
          component.value ??
            (index === 0
              ? fallback.x
              : index === 1
                ? fallback.y
                : fallback.z),
        )
      }
      pivot = { x: parsedPivot[0], y: parsedPivot[1], z: parsedPivot[2] }
    }
    let sweepDegrees: number | undefined
    if (this.presetPeriodic) {
      const sweep = parseNumberDraft(this.presetSweep, 'Sweep', true)
      if (sweep.error !== undefined) {
        return { request: null, plan: null, error: sweep.error }
      }
      sweepDegrees = sweep.value
    }
    const request: CameraMotionPresetRequest = {
      kind: this.presetKind,
      startFrame: start.value as number,
      endFrame: end.value as number,
      amplitude: amplitude.value as number,
      axis: this.presetAxis,
      ...(pivot === undefined ? {} : { pivot }),
      ...(sweepDegrees === undefined ? {} : { sweepDegrees }),
      ...(this.presetEasing === 'linear' ? {} : { easing: this.presetEasing }),
      ...(this.presetPeriodic ? { loop: this.presetLoop } : {}),
    }
    try {
      const plan = planCameraMotionPreset(
        document,
        activeClip.id,
        selectedCameraId,
        request,
      )
      return { request, plan, error: null }
    } catch (error) {
      return {
        request,
        plan: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  get presetConflictKey(): string {
    const plan = this.presetPreview.plan
    return plan === null
      ? ''
      : `${plan.cameraId}:${plan.replacement.conflicts.join(',')}:${plan.range.startFrame}-${plan.range.endFrame}:${plan.keyFrames.join(',')}`
  }

  get presetConfirmed(): boolean {
    return (
      this.presetConflictKey.length > 0 &&
      this.presetConfirmKey === this.presetConflictKey
    )
  }

  get followPreview(): {
    readonly request: CameraFollowPresetRequest | null
    readonly plan: ReturnType<typeof planCameraFollowPreset> | null
    readonly error: string | null
  } {
    const { activeClip, document } = this.props
    const selectedCameraId = this.props.selectedCameraId ?? null
    if (
      activeClip === null ||
      selectedCameraId === null ||
      this.followRideNodeId.trim().length === 0
    ) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(this.followStart, 'Follow start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(this.followEnd, 'Follow end frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const rideOffset = parseOptionalVec3(
      [this.followRideX, this.followRideY, this.followRideZ],
      'Ride offset',
    )
    if (rideOffset.error !== undefined) {
      return { request: null, plan: null, error: rideOffset.error }
    }
    const aimNode = this.followAimNodeId.trim()
    let aimOffset: { value?: Vec3; error?: string } = { value: undefined }
    if (aimNode.length > 0) {
      aimOffset = parseOptionalVec3(
        [this.followAimX, this.followAimY, this.followAimZ],
        'Aim offset',
      )
      if (aimOffset.error !== undefined) {
        return { request: null, plan: null, error: aimOffset.error }
      }
    }
    let rollDegrees: number | undefined
    if (this.followRoll.trim().length > 0) {
      const roll = parseNumberDraft(this.followRoll, 'Follow roll', true)
      if (roll.error !== undefined) {
        return { request: null, plan: null, error: roll.error }
      }
      rollDegrees = roll.value
    }
    const request: CameraFollowPresetRequest = {
      startFrame: start.value as number,
      endFrame: end.value as number,
      attachment: {
        nodeId: this.followRideNodeId.trim(),
        space: this.followRideSpace,
        ...(rideOffset.value === undefined
          ? {}
          : { offset: rideOffset.value }),
      },
      ...(aimNode.length === 0
        ? {}
        : {
            aim: {
              nodeId: aimNode,
              space: this.followAimSpace,
              ...(aimOffset.value === undefined
                ? {}
                : { offset: aimOffset.value }),
            },
          }),
      ...(rollDegrees === undefined ? {} : { rollDegrees }),
      ...(this.followEasing === 'linear' ? {} : { easing: this.followEasing }),
    }
    try {
      const plan = planCameraFollowPreset(
        document,
        activeClip.id,
        selectedCameraId,
        request,
      )
      return { request, plan, error: null }
    } catch (error) {
      return {
        request,
        plan: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  get followConflictKey(): string {
    const plan = this.followPreview.plan
    return plan === null
      ? ''
      : `${plan.cameraId}:${plan.replacement.conflicts.join(',')}:${plan.range.startFrame}-${plan.range.endFrame}:${plan.keyFrames.join(',')}`
  }

  get followConfirmed(): boolean {
    return (
      this.followConflictKey.length > 0 &&
      this.followConfirmKey === this.followConflictKey
    )
  }

  get flythroughPreview(): {
    readonly request: CameraSplineFlythroughRequest | null
    readonly plan: ReturnType<typeof planCameraSplineFlythrough> | null
    readonly error: string | null
  } {
    const { activeClip, document } = this.props
    const selectedCameraId = this.props.selectedCameraId ?? null
    if (activeClip === null || selectedCameraId === null) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(this.pathStart, 'Path start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(this.pathEnd, 'Path end frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const maxGap = parseNumberDraft(this.pathMaxGap, 'Path max gap', true)
    if (maxGap.error !== undefined) {
      return { request: null, plan: null, error: maxGap.error }
    }
    const target = parseOptionalVec3(
      [this.pathTargetX, this.pathTargetY, this.pathTargetZ],
      'Aim target',
    )
    if (target.error !== undefined) {
      return { request: null, plan: null, error: target.error }
    }
    const request: CameraSplineFlythroughRequest = {
      points: this.props.cameraPathPoints ?? [],
      closed: this.props.cameraPathClosed ?? false,
      startFrame: start.value as number,
      endFrame: end.value as number,
      maxFrameStep: maxGap.value as number,
      ...(target.value === undefined ? {} : { target: target.value }),
      ...(this.pathEasing === 'linear' ? {} : { easing: this.pathEasing }),
    }
    try {
      const plan = planCameraSplineFlythrough(
        document,
        activeClip.id,
        selectedCameraId,
        request,
      )
      return { request, plan, error: null }
    } catch (error) {
      return {
        request,
        plan: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  get flythroughConflictKey(): string {
    const plan = this.flythroughPreview.plan
    return plan === null
      ? ''
      : `${plan.cameraId}:${plan.replacement.conflicts.join(',')}:${plan.range.startFrame}-${plan.range.endFrame}:${plan.keyFrames.join(',')}`
  }

  get flythroughConfirmed(): boolean {
    return (
      this.flythroughConflictKey.length > 0 &&
      this.pathConfirmKey === this.flythroughConflictKey
    )
  }

  get clipCuts(): readonly CameraCut[] {
    return this.props.activeClip?.cameraCuts ?? []
  }

  get cameraOptions() {
    return this.props.document.cameras ?? []
  }

  get effectiveCutCameraId(): string {
    return this.cutCameraDraft.length > 0
      ? this.cutCameraDraft
      : (this.props.selectedCameraId ?? this.cameraOptions[0]?.id ?? '')
  }

  get selectedCut(): CameraCut | undefined {
    return this.selectedCutFrame === null
      ? undefined
      : this.clipCuts.find((cut) => cut.frame === this.selectedCutFrame)
  }

  get canRename(): boolean {
    return (
      this.props.activeClip !== null &&
      this.clipNameDraft.trim().length > 0 &&
      this.clipNameDraft.trim() !== this.props.activeClip.name
    )
  }

  get playheadPct(): number {
    return (
      (clampFrame(this.props.frame, this.endFrame) /
        Math.max(this.endFrame, 1)) *
      100
    )
  }

  rowForKey(
    selected: SelectedKey | null,
    rows: readonly TimelineRow[] = this.rows,
  ): TimelineRow | undefined {
    return selected === null
      ? undefined
      : rows.find((row) =>
          row.kind === 'camera'
            ? selected.targetKind === 'camera' &&
              row.cameraId === selected.nodeId
            : selected.targetKind === 'node' &&
              row.nodeId === selected.nodeId,
        )
  }

  get selectedRow(): TimelineRow | undefined {
    return this.rowForKey(this.selectedKey)
  }

  // ----------------------------------------------------------- draft setters

  setDraft(field: StringDraftField, value: string): void {
    this[field] = value
    this.notify()
  }

  setPresetKind(kind: CameraMotionPresetKind): void {
    this.presetKind = kind
    this.presetAxis = defaultCameraMotionAxis(kind)
    this.presetConfirmKey = null
    this.notify()
  }

  setPresetAxis(axis: CameraMotionAxis): void {
    this.presetAxis = axis
    this.notify()
  }

  setPresetEasing(easing: CameraKeyEasing): void {
    this.presetEasing = easing
    this.notify()
  }

  setPresetLoop(loop: boolean): void {
    this.presetLoop = loop
    this.notify()
  }

  setPresetConfirmKey(key: string | null): void {
    this.presetConfirmKey = key
    this.notify()
  }

  setFollowRideNodeId(nodeId: string): void {
    this.followRideNodeId = nodeId
    this.followConfirmKey = null
    this.notify()
  }

  setFollowAimNodeId(nodeId: string): void {
    this.followAimNodeId = nodeId
    this.followConfirmKey = null
    this.notify()
  }

  setFollowSpace(field: 'followRideSpace' | 'followAimSpace', value: 'local' | 'world'): void {
    this[field] = value
    this.notify()
  }

  setFollowDraft(field: FollowStringField, value: string): void {
    this[field] = value
    this.followConfirmKey = null
    this.notify()
  }

  setFollowEasing(easing: CameraKeyEasing): void {
    this.followEasing = easing
    this.notify()
  }

  setFollowConfirmKey(key: string | null): void {
    this.followConfirmKey = key
    this.notify()
  }

  setPathDraft(field: PathStringField, value: string): void {
    this[field] = value
    this.pathConfirmKey = null
    this.notify()
  }

  setPathEasing(easing: CameraKeyEasing): void {
    this.pathEasing = easing
    this.notify()
  }

  setPathConfirmKey(key: string | null): void {
    this.pathConfirmKey = key
    this.notify()
  }

  // -------------------------------------------------------------- clip moves

  createClip(): void {
    const fallback = `Clip ${this.props.document.clips.length + 1}`
    const trimmed = this.newClipName.trim()
    const name = trimmed.length === 0 ? fallback : trimmed
    this.props.onCreateClip(name)
    this.newClipName = ''
    this.notify()
  }

  renameClip(): void {
    const name = this.clipNameDraft.trim()
    if (
      this.props.activeClip === null ||
      name.length === 0 ||
      name === this.props.activeClip.name
    ) {
      return
    }
    this.props.onRenameClip(name)
  }

  selectClip(clipId: string): void {
    if (clipId.length > 0) {
      this.props.onSelectClip(clipId)
    }
  }

  deleteClip(): void {
    if (this.props.activeClip !== null) {
      this.props.onDeleteClip()
    }
  }

  commitLength(): void {
    const next = Number.parseInt(this.lengthDraft, 10)
    if (!Number.isSafeInteger(next) || next <= 0) {
      this.lengthDraft = String(this.endFrame)
      this.notify()
      return
    }
    if (next !== this.endFrame) {
      this.props.onSetLength(next)
    }
  }

  // ------------------------------------------------------------- transport

  togglePlay(): void {
    this.props.onTogglePlay()
  }

  toggleLoop(): void {
    this.props.onToggleLoop()
  }

  toggleAutoKey(): void {
    this.props.onToggleAutoKey(!this.props.autoKey)
  }

  toggleVertexSnap(): void {
    this.props.onToggleVertexSnap()
  }

  scrub(nextFrame: number): void {
    this.props.onScrub(nextFrame)
  }

  scrubFromInput(raw: string): void {
    this.props.onScrub(clampFrame(Number(raw), this.endFrame))
  }

  // ------------------------------------------------------- M05 keyboard transport

  /**
   * Step the playhead by whole source frames (M05). Stepping is in clip
   * frames on the authored clock — never in output samples — so it means
   * the same ±1 frame at 24 fps and at 60 fps; loop wrap vs terminal hold
   * follows the shared `seekPlaybackFrame` policy.
   */
  stepFrameBy(delta: number): void {
    const clip = this.props.activeClip
    if (clip === null || !Number.isSafeInteger(delta) || delta === 0) {
      return
    }
    const current = clampFrame(Math.round(this.props.frame), this.endFrame)
    this.props.onScrub(seekPlaybackFrame(current + delta, clip.endFrame, clip.loop))
  }

  /** Set the session playback speed multiplier (finite, positive). */
  setPlaybackSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) {
      this.timelineEditStatus = `Playback speed must be a finite positive multiplier; received ${String(speed)}.`
      this.notify()
      return
    }
    this.playbackSpeed = speed
    const workspace = this.props.animationWorkspace
    if (workspace !== undefined && workspace !== null) {
      workspace.setPlaybackSpeed(speed)
    }
    this.timelineEditStatus = `Playback speed ${speed}× (authored clip rate unchanged).`
    this.notify()
  }

  /** Step along {@link PLAYBACK_SPEED_LADDER} by one rung. */
  stepPlaybackSpeed(direction: 1 | -1): void {
    const ladder = PLAYBACK_SPEED_LADDER as readonly number[]
    let index = ladder.indexOf(this.playbackSpeed)
    if (index < 0) {
      index = ladder.findIndex((value) => value >= this.playbackSpeed)
      if (index < 0) index = ladder.length - 1
      else if (direction === 1) index -= 1
    }
    const next = Math.min(Math.max(index + direction, 0), ladder.length - 1)
    this.setPlaybackSpeed(ladder[next])
  }

  /**
   * Keyboard transport (M05): arrows / `,` / `.` step one source frame
   * (Shift: ten), Home/End jump to the ends, `+`/`-` step playback speed.
   * Returns true when the event was consumed. Form fields and key buttons
   * keep their own arrow behavior; modified shortcuts are left alone.
   * Focus and selections live on this controller, so playback-time steps
   * never disturb them.
   */
  handleTransportKeyDown(event: TimelineKeyboardEventLike): boolean {
    if (
      event.formField === true ||
      event.keyTarget === true ||
      event.ctrlKey === true ||
      event.metaKey === true ||
      event.altKey === true
    ) {
      return false
    }
    const step = event.shiftKey === true ? 10 : 1
    switch (event.key) {
      case 'ArrowLeft':
      case ',':
        this.stepFrameBy(-step)
        return true
      case 'ArrowRight':
      case '.':
        this.stepFrameBy(step)
        return true
      case 'Home':
        if (this.props.activeClip !== null) this.props.onScrub(0)
        return true
      case 'End': {
        const clip = this.props.activeClip
        if (clip !== null) {
          this.props.onScrub(seekPlaybackFrame(clip.endFrame, clip.endFrame, clip.loop))
        }
        return true
      }
      case '+':
      case '=':
        this.stepPlaybackSpeed(1)
        return true
      case '-':
      case '_':
        this.stepPlaybackSpeed(-1)
        return true
      default:
        return false
    }
  }

  // ---------------------------------------------------------- M05 grouped moves

  /**
   * Toggle one key in the selected key set (Shift/Ctrl/Cmd-click). Adding
   * makes it the primary selection (scrub + node/camera select, like
   * `selectKey`); removing it falls the primary back to the last remaining
   * set key so the existing single-key surfaces keep working.
   */
  toggleKeySelection(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void {
    const existing = this.selectedKeys.findIndex(
      (selected) =>
        selected.targetKind === targetKind &&
        selected.nodeId === targetId &&
        selected.frame === keyFrame,
    )
    if (existing >= 0) {
      this.selectedKeys = this.selectedKeys.filter((_, index) => index !== existing)
      if (
        this.selectedKey?.targetKind === targetKind &&
        this.selectedKey.nodeId === targetId &&
        this.selectedKey.frame === keyFrame
      ) {
        const fallback = this.selectedKeys[this.selectedKeys.length - 1] ?? null
        this.selectedKey = fallback
        this.moveTarget = fallback === null ? '0' : String(fallback.frame)
      }
      this.notify()
      return
    }
    const entry: SelectedKey = { targetKind, nodeId: targetId, frame: keyFrame }
    this.selectedKeys = [...this.selectedKeys, entry]
    this.selectedKey = entry
    this.moveTarget = String(keyFrame)
    this.keyError = null
    if (targetKind === 'camera') {
      this.props.onSelectCamera?.(targetId)
    } else {
      this.props.onSelectNode(targetId)
    }
    this.props.onScrub(keyFrame)
    this.notify()
  }

  clearKeySelection(): void {
    this.selectedKeys = []
    this.selectedKey = null
    this.notify()
  }

  /**
   * Commit one whole-clip replacement as a single session edit (preferred
   * `applyClipEdit`, falling back to the shell's generic `applyTextureEdit`
   * DocumentEdit applier). One edit = one undo step that restores the
   * original keys and clock together.
   */
  private applyNextClip(nextClip: AnimationClip, label: string): boolean {
    const apply =
      this.props.applyClipEdit ?? this.props.applyTextureEdit
    if (apply === undefined) {
      this.timelineEditStatus =
        `${label} is planned but this shell cannot commit clip edits yet (no clip-edit applier wired).`
      this.notify()
      return false
    }
    const edit: DocumentEdit = (document) => ({
      ...document,
      clips: document.clips.map((clip) =>
        clip.id === nextClip.id ? nextClip : clip,
      ),
    })
    try {
      apply(edit)
    } catch (error) {
      this.timelineEditStatus =
        error instanceof Error ? error.message : `${label} could not be applied.`
      this.notify()
      return false
    }
    return true
  }

  /**
   * Move every key in the selected set by the move-by delta as one
   * transaction (M05). Marker snapping (when enabled) snaps each
   * destination to the nearest marker in reach before planning; the pure
   * grouped-move planner then refuses collisions, locked lanes and
   * out-of-range targets without writing anything.
   */
  moveSelectedKeysByDelta(): void {
    const clip = this.props.activeClip
    const reason = this.groupedMoveReason
    if (reason !== null || clip === null) {
      this.keyError = reason
      this.notify()
      return
    }
    const delta = parseIntegerDraft(this.groupMoveDelta) as number
    const markerFrames = (clip.markers ?? []).map((marker) => marker.frame)
    const moves = this.selectedKeys.map((selected) => {
      const raw = selected.frame + delta
      const toFrame = this.markerSnapEnabled
        ? snapFrameToMarkers(raw, markerFrames, MARKER_SNAP_TOLERANCE_FRAMES)
        : raw
      return {
        targetKind: selected.targetKind,
        nodeId: selected.nodeId,
        fromFrame: selected.frame,
        toFrame,
      }
    })
    const plan = planGroupedKeyMove(clip, moves, {
      lockedRowKeys: this.lockedRowKeys,
    })
    if (!plan.ok || plan.nextClip === null) {
      this.keyError = plan.errors.join(' ')
      this.notify()
      return
    }
    if (plan.moves.length === 0) {
      this.keyError = null
      this.timelineEditStatus = 'Grouped move unchanged — every selected key already sits at its destination.'
      this.notify()
      return
    }
    if (!this.applyNextClip(plan.nextClip, 'Grouped move')) {
      return
    }
    const remap = new Map(
      plan.moves.map((move) => [
        `${move.targetKind}:${move.nodeId}@${move.fromFrame}`,
        move.toFrame,
      ]),
    )
    this.selectedKeys = this.selectedKeys.map((selected) => {
      const mapped = remap.get(
        `${selected.targetKind}:${selected.nodeId}@${selected.frame}`,
      )
      return mapped === undefined ? selected : { ...selected, frame: mapped }
    })
    if (this.selectedKey !== null) {
      const mapped = remap.get(
        `${this.selectedKey.targetKind}:${this.selectedKey.nodeId}@${this.selectedKey.frame}`,
      )
      if (mapped !== undefined) {
        this.selectedKey = { ...this.selectedKey, frame: mapped }
        this.moveTarget = String(mapped)
      }
    }
    this.keyError = null
    const snappedNote = this.markerSnapEnabled ? ' (marker-snapped)' : ''
    this.timelineEditStatus =
      `Moved ${plan.moves.length} selected key(s) by ${delta > 0 ? '+' : ''}${delta} frame(s)${snappedNote} · Cmd/Ctrl+Z to undo.`
    this.notify()
  }

  closeLoop(): void {
    this.props.onCloseLoop()
  }

  // ---------------------------------------------------------- X15 pose trial

  /** Node track the trial actions act on: selected node key wins, else selected node. */
  get poseTrialNodeId(): string | null {
    if (this.selectedKey?.targetKind === 'node') return this.selectedKey.nodeId
    return this.props.selectedNodeId ?? null
  }

  get copyPoseReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.poseTrialNodeId === null) return 'Select a node target first.'
    if (this.props.playing) return 'Pause playback to copy a pose.'
    return null
  }

  /** Previewing is allowed even when stale (it re-stages); applying is not. */
  get previewPoseReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.poseClipboard === null) return 'Copy a pose first.'
    if (this.props.onPastePoseClipboard === undefined) return 'Paste is unavailable in this shell.'
    if (this.props.playing) return 'Pause playback to preview a paste.'
    return null
  }

  get pastePoseReason(): string | null {
    const base = this.previewPoseReason
    if (base !== null) return base
    if (this.posePasteStale) return 'Paste preview stale — scrubbing invalidated it. Preview again before applying.'
    return null
  }

  /** Structural blockers only (selection/clip/handler) — these disable the range inputs. */
  get closeRangeLoopStructuralReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.selectedKey?.targetKind === 'camera') return 'Select a node track, not a camera key.'
    if (this.poseTrialNodeId === null) return 'Select a node track first.'
    if (this.props.onCloseRangeLoop === undefined) return 'Range loop closure is unavailable in this shell.'
    if (!this.props.selectedNodeEditable && this.selectedEditableNodeId === null && this.poseTrialNodeId === this.props.selectedNodeId) {
      return 'Selected node is not editable right now.'
    }
    const clip = this.props.activeClip
    const nodeId = this.poseTrialNodeId
    if (!clip.tracks.some((t) => t.nodeId === nodeId)) return `Selected node "${nodeId}" has no track to close.`
    return null
  }

  /** Draft-validity blockers — inputs stay editable so the user can fix them. */
  get closeRangeLoopValidityReason(): string | null {
    if (this.closeRangeLoopStructuralReason !== null) return null
    const clip = this.props.activeClip!
    const nodeId = this.poseTrialNodeId!
    const start = parseIntegerDraft(this.rangeLoopStart)
    const end = parseIntegerDraft(this.rangeLoopEnd)
    if (start === null || end === null) return 'Range start and end must be whole-number frames (e.g. 6, not 6.9).'
    if (end <= start) return 'Range end must be after range start.'
    if (start < 0 || end > this.endFrame) return `Range must stay within 0-${this.endFrame}.`
    const track = clip.tracks.find((t) => t.nodeId === nodeId)
    if (track !== undefined && !track.keys.some((k) => k.frame <= start)) {
      return `No key at or before frame ${start} on "${nodeId}" — choose a later start.`
    }
    return null
  }

  get closeRangeLoopReason(): string | null {
    return this.closeRangeLoopStructuralReason ?? this.closeRangeLoopValidityReason
  }

  /** Disclosure when applying would replace an existing key at the range end. */
  get closeRangeLoopReplaceNote(): string | null {
    if (this.closeRangeLoopReason !== null) return null
    const clip = this.props.activeClip
    const nodeId = this.poseTrialNodeId
    const end = parseIntegerDraft(this.rangeLoopEnd)
    if (clip === null || nodeId === null || end === null) return null
    return clip.tracks.find((t) => t.nodeId === nodeId)?.keys.some((k) => k.frame === end)
      ? `Replaces the existing key at frame ${end} on "${nodeId}".`
      : null
  }

  /** Scoped staging clear for exactly these node ids; other staged nodes survive. */
  private scopedClearPoseStaging(nodeIds: readonly string[] | undefined): void {
    if (nodeIds === undefined || nodeIds.length === 0) return
    const workspace = this.props.animationWorkspace
    if (workspace !== undefined && workspace !== null) {
      workspace.clearStagedNodeIds(nodeIds)
    }
  }

  get poseClipboardSummary(): string | null {
    if (this.poseClipboard === null) return null
    const ids = this.poseClipboard.entries.map((e) => e.nodeId).join(', ')
    return `Copied pose from frame ${this.poseClipboard.frame}: ${ids}`
  }

  copyPose(): void {
    const reason = this.copyPoseReason
    if (reason !== null || this.props.activeClip === null || this.poseTrialNodeId === null) {
      this.poseTrialStatus = reason
      this.notify()
      return
    }
    try {
      const frame = clampFrame(Math.round(this.props.frame), this.endFrame)
      const { clipboard, skipped } = capturePoseClipboard(
        this.props.document, this.props.activeClip.id, frame, [this.poseTrialNodeId],
      )
      // M2c: a new copy supersedes any staged preview — clear its staging first.
      this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId))
      this.poseClipboard = clipboard
      this.posePastePreview = null
      this.posePasteStale = false
      this.poseTrialStatus = skipped.length > 0
        ? skipped.map((s) => s.reason).join(' ')
        : `Copied pose at frame ${frame} for ${clipboard.entries.map((e) => e.nodeId).join(', ')}. Scrub to a destination frame, then preview the paste.`
    } catch (error) {
      this.poseTrialStatus = error instanceof Error ? error.message : 'Could not copy pose.'
    }
    this.notify()
  }

  private stagePastePreview(plan: PastePlan): void {
    const workspace = this.props.animationWorkspace
    if (workspace === undefined || workspace === null) return
    this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId) ?? this.poseClipboard?.entries.map((e) => e.nodeId))
    workspace.stagePoses(plan.updates.map((e) => ({ nodeId: e.nodeId, pose: e.pose })))
  }

  previewPosePaste(): void {
    const reason = this.previewPoseReason
    if (reason !== null || this.props.activeClip === null || this.poseClipboard === null) {
      this.poseTrialStatus = reason
      this.notify()
      return
    }
    try {
      const frame = clampFrame(Math.round(this.props.frame), this.endFrame)
      const plan = planPosePaste(this.props.document, this.poseClipboard, this.props.activeClip.id, frame)
      this.stagePastePreview(plan)
      this.posePastePreview = plan
      this.posePasteStale = false
      const parts = [`Previewing paste at frame ${frame} for ${plan.updates.map((e) => e.nodeId).join(', ') || 'no valid targets'}.`]
      if (plan.collisions.length > 0) parts.push(`Existing keys there will be overwritten on apply: ${plan.collisions.join(', ')}.`)
      if (plan.skipped.length > 0) parts.push(plan.skipped.map((s) => s.reason).join(' '))
      this.poseTrialStatus = parts.join(' ')
    } catch (error) {
      this.poseTrialStatus = error instanceof Error ? error.message : 'Could not preview paste.'
    }
    this.notify()
  }

  discardPosePastePreview(): void {
    this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId) ?? this.poseClipboard?.entries.map((e) => e.nodeId))
    this.posePastePreview = null
    this.posePasteStale = false
    this.poseTrialStatus = 'Paste preview discarded · no key written.'
    this.notify()
  }

  applyPosePaste(): void {
    const frame = clampFrame(Math.round(this.props.frame), this.endFrame)
    // M2b: never paste past a stale/moved preview — collisions were only
    // disclosed for the previewed frame. Block, auto-clear, require re-preview.
    if (this.posePasteStale || (this.posePastePreview !== null && this.posePastePreview.frame !== frame)) {
      this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId))
      this.posePastePreview = null
      this.posePasteStale = true
      this.poseTrialStatus = 'Paste blocked: preview stale — scrubbing invalidated it. Preview again before applying.'
      this.notify()
      return
    }
    const reason = this.pastePoseReason
    if (reason !== null || this.props.activeClip === null || this.poseClipboard === null || this.props.onPastePoseClipboard === undefined) {
      this.poseTrialStatus = reason
      this.notify()
      return
    }
    try {
      const refusal = this.props.onPastePoseClipboard(this.props.activeClip.id, frame, this.poseClipboard.entries)
      if (refusal !== null) {
        this.poseTrialStatus = refusal
      } else {
        this.scopedClearPoseStaging(this.posePastePreview?.updates.map((u) => u.nodeId) ?? this.poseClipboard.entries.map((e) => e.nodeId))
        this.posePastePreview = null
        this.posePasteStale = false
        this.poseTrialStatus = `Pasted pose at frame ${frame} · Cmd/Ctrl+Z to undo.`
      }
    } catch (error) {
      this.poseTrialStatus = error instanceof Error ? error.message : 'Could not paste pose.'
    }
    this.notify()
  }

  closeSelectedRangeLoop(): void {
    const reason = this.closeRangeLoopReason
    const nodeId = this.poseTrialNodeId
    if (reason !== null || this.props.activeClip === null || nodeId === null || this.props.onCloseRangeLoop === undefined) {
      this.poseTrialStatus = reason
      this.notify()
      return
    }
    const start = parseIntegerDraft(this.rangeLoopStart)
    const end = parseIntegerDraft(this.rangeLoopEnd)
    if (start === null || end === null) {
      this.poseTrialStatus = 'Range start and end must be whole-number frames (e.g. 6, not 6.9).'
      this.notify()
      return
    }
    const replaceNote = this.closeRangeLoopReplaceNote
    try {
      const refusal = this.props.onCloseRangeLoop(this.props.activeClip.id, [nodeId], start, end)
      this.poseTrialStatus = refusal ?? (end > start
        ? `Closed loop on "${nodeId}" over ${start}-${end}${replaceNote !== null ? ` · ${replaceNote}` : ''} · Cmd/Ctrl+Z to undo.`
        : null)
    } catch (error) {
      this.poseTrialStatus = error instanceof Error ? error.message : 'Could not close range loop.'
    }
    this.notify()
  }

  // ---------------------------------------------------------- X17 motion presets

  /** Clear the staged motion preview (scoped to its target); writes no keys. */
  private clearMotionPresetPreview(): void {
    if (this.motionPresetPreview !== null) {
      this.scopedClearPoseStaging([this.motionPresetPreview.nodeId])
    }
    this.motionPresetPreview = null
    this.motionPresetPreviewKey = null
    this.motionOverwrite = false
  }

  /** Structural blockers for previewing a preset (draft validity excluded). */
  get motionPresetStructuralReason(): string | null {
    if (this.props.activeClip === null) return 'Choose a clip first.'
    if (this.selectedKey?.targetKind === 'camera') return 'Select a node target, not a camera key.'
    if (this.poseTrialNodeId === null) return 'Select a node target first.'
    if (this.props.onApplyMotionPreset === undefined) return 'Motion presets are unavailable in this shell.'
    // L2: gate on the TRIAL target's editability, not only the selected
    // node's. A target resolved from a selected key may differ from
    // selectedNodeId, and selectedNodeEditable describes only the latter.
    // The shell's per-node nodeEditable (App edit-policy target) is
    // authoritative when wired; without it, a non-selected trial target
    // cannot be proven editable here, so preview refuses (App still
    // re-checks at apply).
    const trialId = this.poseTrialNodeId
    const trialEditable = this.props.nodeEditable !== undefined
      ? this.props.nodeEditable(trialId)
      : trialId === this.props.selectedNodeId
        ? this.props.selectedNodeEditable
        : false
    if (!trialEditable) {
      return trialId === this.props.selectedNodeId
        ? 'Selected node is not editable right now (locked or hidden).'
        : `Motion target "${trialId}" is not editable right now (locked or hidden, or not the selected node). Select it in the tree first.`
    }
    if (this.props.playing) return 'Pause playback to preview a motion preset.'
    return null
  }

  private motionPresetParamsKey(startFrame: number): string {
    return [
      this.props.activeClip?.id ?? '',
      this.poseTrialNodeId ?? '',
      this.motionPresetKind,
      String(startFrame),
      this.motionDuration,
      this.motionAxis,
      this.motionStrength,
      this.motionRepeat,
      this.motionSeed,
    ].join(':')
  }

  /**
   * Live plan for the current drafts (null when drafts/target are not yet
   * usable). Pure: planning commits and stages nothing.
   */
  private planMotionPresetDrafts(): { plan: MotionPresetPlan; key: string } | null {
    const clip = this.props.activeClip
    const nodeId = this.poseTrialNodeId
    if (clip === null || nodeId === null) return null
    const duration = parseIntegerDraft(this.motionDuration)
    const seed = parseIntegerDraft(this.motionSeed)
    const strengthRaw = this.motionStrength.trim()
    const strength = strengthRaw.length > 0 ? Number(strengthRaw) : Number.NaN
    if (duration === null || seed === null || !Number.isFinite(strength)) return null
    const startFrame = clampFrame(Math.round(this.props.frame), this.endFrame)
    // Cache key is the preview params key plus the overwrite flag; the
    // stored preview key itself excludes overwrite so ticking the checkbox
    // never stales a preview. Document/clip identity are checked by
    // reference alongside the string key.
    const key = this.motionPresetParamsKey(startFrame)
    const cacheKey = `${key}:${this.motionOverwrite ? 'overwrite' : 'keep'}`
    const cached = this.motionPresetPlanCache
    if (
      cached !== null &&
      cached.document === this.props.document &&
      cached.clip === clip &&
      cached.cacheKey === cacheKey
    ) {
      return cached.value
    }
    let value: { plan: MotionPresetPlan; key: string } | null = null
    try {
      const plan = planMotionPreset(this.props.document, clip.id, nodeId, {
        kind: this.motionPresetKind,
        startFrame,
        durationFrames: duration,
        axis: this.motionAxis,
        strength,
        repeat: this.motionRepeat,
        seed,
      })
      value = { plan, key }
    } catch {
      value = null // planner refusals are deterministic for these inputs; cache the null too
    }
    this.motionPresetPlanCache = { document: this.props.document, clip, cacheKey, value }
    return value
  }

  /** Collision summary for the live drafts, or null when no plan is usable. */
  get motionPresetCollisionSummary(): string | null {
    const live = this.planMotionPresetDrafts()
    if (live === null) return null
    const { plan } = live
    return plan.collisions.length > 0
      ? `${plan.collisions.length} existing key(s) on "${plan.nodeId}" in frames ${plan.rangeStart}-${plan.rangeEnd} would be replaced (frames ${plan.collisions.join(', ')}). Tick Overwrite existing keys to allow this.`
      : `No existing keys on "${plan.nodeId}" in frames ${plan.rangeStart}-${plan.rangeEnd} will be replaced.`
  }

  /** Warning when applying the live drafts would open the clip-loop seam. */
  get motionPresetClipLoopWarning(): string | null {
    const live = this.planMotionPresetDrafts()
    if (live === null || live.plan.clipLoop !== 'opened') return null
    const { plan } = live
    return `Warning: applying this motion opens the clip loop — the pose at clip end would no longer match frame 0 on "${plan.nodeId}" (loop wrap jumps end → 0 with no interpolation). Close the loop or choose another range if the seam must stay closed.`
  }

  /** Dynamic note when the trial target has no track yet in the active clip. */
  get motionPresetUntrackedNote(): string | null {
    const clip = this.props.activeClip
    const nodeId = this.poseTrialNodeId
    if (clip === null || nodeId === null) return null
    return clip.tracks.some((t) => t.nodeId === nodeId)
      ? null
      : `"${nodeId}" has no track in this clip yet — the preset will create a new track starting from its rest pose.`
  }

  get motionPresetSummary(): string | null {
    const live = this.planMotionPresetDrafts()
    if (live === null) return null
    const { plan } = live
    const clipLoopNote = plan.clipLoop === 'opened'
      ? ' · WARNING: opens the clip-loop seam (end pose would differ from frame 0)'
      : plan.clipLoop === 'already-open'
        ? ' · clip-loop seam is already open on this target'
        : ''
    return `${plan.kind} frames ${plan.rangeStart}-${plan.rangeEnd} · ${plan.keys.length} keys · ${plan.samplingRule}` +
      (plan.repeat === 'loop-fill' ? ` · ${plan.cycles} cycles` : '') +
      clipLoopNote
  }

  /** Whether Apply is currently armed (previewed, unchanged, overwrite satisfied). */
  get motionPresetApplyReason(): string | null {
    const structural = this.motionPresetStructuralReason
    if (structural !== null) return structural
    if (this.motionPresetPreview === null) return 'Preview the motion first.'
    const startFrame = clampFrame(Math.round(this.props.frame), this.endFrame)
    if (this.paramsKeyForPreview(startFrame) !== this.motionPresetPreviewKey) {
      return 'Motion preview stale — parameters or frame changed. Preview again before applying.'
    }
    if (this.motionPresetPreview.requiresConfirmation && !this.motionOverwrite) {
      return 'Existing keys in range — tick Overwrite existing keys to replace them.'
    }
    return null
  }

  private paramsKeyForPreview(startFrame: number): string {
    return this.motionPresetParamsKey(startFrame)
  }

  setMotionPresetKind(kind: MotionPresetKind): void {
    this.clearMotionPresetPreview()
    this.motionPresetKind = kind
    this.motionStrength = defaultMotionPresetStrength(kind)
    this.motionPresetStatus = null
    this.notify()
  }

  setMotionPresetAxis(axis: MotionPresetAxis): void {
    this.clearMotionPresetPreview()
    this.motionAxis = axis
    this.motionPresetStatus = null
    this.notify()
  }

  setMotionPresetRepeat(repeat: MotionPresetRepeat): void {
    this.clearMotionPresetPreview()
    this.motionRepeat = repeat
    this.motionPresetStatus = null
    this.notify()
  }

  setMotionPresetDraft(field: 'motionDuration' | 'motionStrength' | 'motionSeed', value: string): void {
    this.clearMotionPresetPreview()
    this[field] = value
    this.motionPresetStatus = null
    this.notify()
  }

  setMotionOverwrite(overwrite: boolean): void {
    this.motionOverwrite = overwrite
    this.notify()
  }

  /**
   * Stage the plan's most-displaced key pose as the preview (no keys
   * written). The staged pose is `plan.previewKey` (max deviation from the
   * base pose), disclosed in the status; scrubbing or changing any
   * parameter invalidates it.
   */
  previewMotionPreset(): void {
    const reason = this.motionPresetStructuralReason
    if (reason !== null) {
      this.motionPresetStatus = reason
      this.notify()
      return
    }
    const live = this.planMotionPresetDrafts()
    if (live === null) {
      // Surface the planner's own refusal (bounds/strength) for the drafts.
      const clip = this.props.activeClip
      const nodeId = this.poseTrialNodeId
      if (clip !== null && nodeId !== null) {
        const duration = parseIntegerDraft(this.motionDuration)
        const seed = parseIntegerDraft(this.motionSeed)
        const strength = Number(this.motionStrength)
        if (duration === null) {
          this.motionPresetStatus = 'Motion duration must be a whole number of frames (e.g. 24, not 24.5).'
          this.notify()
          return
        }
        if (seed === null || !Number.isFinite(strength)) {
          this.motionPresetStatus = 'Motion strength and seed must be finite numbers.'
          this.notify()
          return
        }
        try {
          planMotionPreset(this.props.document, clip.id, nodeId, {
            kind: this.motionPresetKind,
            startFrame: clampFrame(Math.round(this.props.frame), this.endFrame),
            durationFrames: duration,
            axis: this.motionAxis,
            strength,
            repeat: this.motionRepeat,
            seed,
          })
        } catch (error) {
          this.motionPresetStatus = error instanceof Error ? error.message : 'Could not plan motion preset.'
          this.notify()
          return
        }
      }
      this.motionPresetStatus = 'Motion preset drafts are not usable yet.'
      this.notify()
      return
    }
    const { plan, key } = live
    // Replace only a prior motion-preview staging on this target.
    this.clearMotionPresetPreview()
    const workspace = this.props.animationWorkspace
    if (workspace !== undefined && workspace !== null) {
      workspace.stagePoses([{
        nodeId: plan.nodeId,
        pose: {
          position: { ...plan.previewKey.position },
          rotation: { ...plan.previewKey.rotation },
          ...(plan.previewKey.scale ? { scale: { ...plan.previewKey.scale } } : {}),
        },
      }])
    }
    this.motionPresetPreview = plan
    this.motionPresetPreviewKey = key
    this.motionOverwrite = false
    const parts = [
      `Previewing ${plan.kind} on "${plan.nodeId}" frames ${plan.rangeStart}-${plan.rangeEnd} (${plan.keys.length} keys; ${plan.samplingRule}) — staged pose is the most-displaced key at frame ${plan.previewKey.frame}. No keys written yet.`,
    ]
    if (plan.collisions.length > 0) {
      parts.push(`${plan.collisions.length} existing key(s) in range would be replaced (frames ${plan.collisions.join(', ')}); tick Overwrite existing keys to allow it.`)
    }
    if (plan.clipLoop === 'opened') {
      parts.push('Warning: applying opens the clip-loop seam (end pose would differ from frame 0).')
    }
    this.motionPresetStatus = parts.join(' ')
    this.notify()
  }

  /** Cancel/restore: clears staging and preview; document/revision untouched. */
  cancelMotionPreset(): void {
    this.clearMotionPresetPreview()
    this.motionPresetStatus = 'Motion preview cancelled · no key written.'
    this.notify()
  }

  applyMotionPreset(): void {
    const reason = this.motionPresetApplyReason
    const plan = this.motionPresetPreview
    if (reason !== null || plan === null || this.props.onApplyMotionPreset === undefined) {
      this.motionPresetStatus = reason
      this.notify()
      return
    }
    try {
      const refusal = this.props.onApplyMotionPreset(plan, {
        confirmReplace: this.motionOverwrite,
      })
      if (refusal !== null) {
        this.motionPresetStatus = refusal
      } else {
        const autoKeyNote = this.props.autoKey
          ? 'Auto Key is on, but presets write their keys directly regardless'
          : 'Auto Key is off, but presets write their keys directly regardless'
        this.motionPresetStatus =
          `Applied ${plan.kind} on "${plan.nodeId}" frames ${plan.rangeStart}-${plan.rangeEnd} (${plan.keys.length} keys) · ${autoKeyNote} · keys are ordinary timeline keys · Cmd/Ctrl+Z to undo.`
        this.clearMotionPresetPreview()
      }
    } catch (error) {
      this.motionPresetStatus = error instanceof Error ? error.message : 'Could not apply motion preset.'
    }
    this.notify()
  }

  /**
   * Session lane locks refuse every key write on the lane — add, move,
   * drag and delete (M05 repair) — with an explanatory `keyError` and no
   * document change. Unlocking the lane restores all four. (The document
   * camera `locked` flag remains the shell's separate camera-key gate.)
   */
  private lockedRowForTarget(
    targetKind: 'node' | 'camera',
    targetId: string,
  ): TimelineRow | undefined {
    const row = this.rowForKey({ targetKind, nodeId: targetId, frame: 0 })
    return row !== undefined && this.isRowLocked(row) ? row : undefined
  }

  addKey(): void {
    const nodeId = this.props.selectedNodeId
    if (nodeId !== null) {
      const locked = this.lockedRowForTarget('node', nodeId)
      if (locked !== undefined) {
        this.keyError = `Lane "${locked.name}" is locked; unlock it before adding keys.`
        this.notify()
        return
      }
    }
    this.props.onSetKey()
  }

  addCameraKey(): void {
    const cameraId = this.props.selectedCameraId ?? null
    if (cameraId !== null) {
      const locked = this.lockedRowForTarget('camera', cameraId)
      if (locked !== undefined) {
        this.keyError = `Lane "${locked.name}" is locked; unlock it before adding keys.`
        this.notify()
        return
      }
    }
    this.props.onSetCameraKey?.()
  }

  selectNode(nodeId: string): void {
    this.props.onSelectNode(nodeId)
  }

  selectCamera(cameraId: string): void {
    this.props.onSelectCamera?.(cameraId)
  }

  // -------------------------------------------------------------- key moves

  selectKey(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void {
    this.selectedKey = { targetKind, nodeId: targetId, frame: keyFrame }
    // Plain selection resets the M05 key set; Shift/Ctrl-click extends it
    // via toggleKeySelection instead.
    this.selectedKeys = [{ targetKind, nodeId: targetId, frame: keyFrame }]
    this.moveTarget = String(keyFrame)
    this.keyError = null
    if (targetKind === 'camera') {
      this.props.onSelectCamera?.(targetId)
    } else {
      this.props.onSelectNode(targetId)
    }
    this.props.onScrub(keyFrame)
    this.notify()
  }

  private moveKeyForTarget(
    targetKind: 'node' | 'camera',
    targetId: string,
    fromFrame: number,
    toFrame: number,
  ): void {
    if (targetKind === 'camera') {
      this.props.onMoveCameraKey?.(targetId, fromFrame, toFrame)
    } else {
      this.props.onMoveKey(targetId, fromFrame, toFrame)
    }
  }

  private deleteKeyForTarget(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void {
    if (targetKind === 'camera') {
      this.props.onDeleteCameraKey?.(targetId, keyFrame)
    } else {
      this.props.onDeleteKey(targetId, keyFrame)
    }
  }

  /**
   * Attempt one key move. An occupied or out-of-range destination keeps both
   * keys in place and explains why; a legal move is a single edit when the
   * pointer or keyboard gesture finishes.
   */
  attemptMove(
    row: TimelineRow,
    fromFrame: number,
    toFrame: number,
  ): boolean {
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId =
      row.kind === 'camera' ? row.cameraId ?? row.nodeId : row.nodeId
    if (toFrame === fromFrame) {
      return true
    }
    if (this.isRowLocked(row)) {
      this.keyError = `Lane "${row.name}" is locked; unlock it before moving its keys.`
      this.selectedKey = { targetKind, nodeId: targetId, frame: fromFrame }
      this.moveTarget = String(fromFrame)
      this.notify()
      return false
    }
    const error = keyMoveError(
      row.frames,
      fromFrame,
      toFrame,
      this.endFrame,
      row.name,
    )
    if (error !== null) {
      this.keyError = error
      this.selectedKey = { targetKind, nodeId: targetId, frame: fromFrame }
      this.moveTarget = String(fromFrame)
      this.notify()
      return false
    }
    this.moveKeyForTarget(targetKind, targetId, fromFrame, toFrame)
    this.selectedKey = { targetKind, nodeId: targetId, frame: toFrame }
    // Keep the M05 key set tracking the moved key at its new frame.
    this.selectedKeys = this.selectedKeys.map((selected) =>
      selected.targetKind === targetKind &&
      selected.nodeId === targetId &&
      selected.frame === fromFrame
        ? { ...selected, frame: toFrame }
        : selected,
    )
    this.moveTarget = String(toFrame)
    this.keyError = null
    this.notify()
    return true
  }

  moveSelectedKey(): void {
    const selectedKey = this.selectedKey
    if (selectedKey === null) {
      return
    }
    const next = Number.parseInt(this.moveTarget, 10)
    if (!Number.isSafeInteger(next) || next < 0 || next > this.endFrame) {
      this.keyError = `Frame ${this.moveTarget} is outside the clip (0–${this.endFrame})`
      this.moveTarget = String(selectedKey.frame)
      this.notify()
      return
    }
    const row = this.rowForKey(selectedKey)
    if (row === undefined) {
      return
    }
    this.attemptMove(row, selectedKey.frame, next)
  }

  deleteKey(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void {
    const locked = this.lockedRowForTarget(targetKind, targetId)
    if (locked !== undefined) {
      this.keyError = `Lane "${locked.name}" is locked; unlock it before deleting keys.`
      this.selectedKey = { targetKind, nodeId: targetId, frame: keyFrame }
      this.notify()
      return
    }
    this.deleteKeyForTarget(targetKind, targetId, keyFrame)
    this.selectedKeys = this.selectedKeys.filter(
      (selected) =>
        !(
          selected.targetKind === targetKind &&
          selected.nodeId === targetId &&
          selected.frame === keyFrame
        ),
    )
    this.selectedKey = null
    this.keyError = null
    this.notify()
  }

  deleteSelectedKey(): void {
    if (this.selectedKey === null || this.props.playing) {
      return
    }
    this.deleteKey(
      this.selectedKey.targetKind,
      this.selectedKey.nodeId,
      this.selectedKey.frame,
    )
  }

  beginKeyDrag(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void {
    if (this.props.playing || this.props.activeClip === null) {
      return
    }
    const row = this.rows.find((candidate) =>
      candidate.kind === 'camera'
        ? targetKind === 'camera' && candidate.cameraId === targetId
        : targetKind === 'node' && candidate.nodeId === targetId,
    )
    if (row !== undefined && this.isRowLocked(row)) {
      this.keyError = `Lane "${row.name}" is locked; unlock it before moving its keys.`
      this.notify()
      return
    }
    this.dragState = { targetKind, nodeId: targetId, fromFrame: keyFrame }
    this.dragFrame = keyFrame
    this.selectedKey = { targetKind, nodeId: targetId, frame: keyFrame }
    if (!this.selectedKeys.some(
      (selected) =>
        selected.targetKind === targetKind &&
        selected.nodeId === targetId &&
        selected.frame === keyFrame,
    )) {
      this.selectedKeys = [{ targetKind, nodeId: targetId, frame: keyFrame }]
    }
    this.moveTarget = String(keyFrame)
    this.notify()
  }

  updateKeyDrag(clientX: number, trackLeft: number, trackWidth: number): void {
    if (this.dragState === null) {
      return
    }
    this.dragFrame = frameAtPointer(
      clientX,
      trackLeft,
      trackWidth,
      this.endFrame,
    )
    this.notify()
  }

  isDraggingKey(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): boolean {
    return (
      this.dragState?.targetKind === targetKind &&
      this.dragState?.nodeId === targetId &&
      this.dragState?.fromFrame === keyFrame &&
      this.dragFrame !== null
    )
  }

  isSelectedKey(
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): boolean {
    // Primary selection or M05 key-set membership (the primary is always
    // in the set, so single-key behavior is unchanged).
    return (
      (this.selectedKey?.targetKind === targetKind &&
        this.selectedKey?.nodeId === targetId &&
        this.selectedKey?.frame === keyFrame) ||
      this.isKeyInSet(targetKind, targetId, keyFrame)
    )
  }

  finishKeyDrag(): void {
    const drag = this.dragState
    this.dragState = null
    const target = this.dragFrame
    this.dragFrame = null
    if (drag === null || target === null || target === drag.fromFrame) {
      this.notify()
      return
    }
    const rows = this.rows
    const row = rows.find((candidate) =>
      candidate.kind === 'camera'
        ? drag.targetKind === 'camera' && candidate.cameraId === drag.nodeId
        : drag.targetKind === 'node' && candidate.nodeId === drag.nodeId,
    )
    if (row === undefined) {
      this.notify()
      return
    }
    this.suppressClick = true
    this.attemptMove(row, drag.fromFrame, target)
  }

  cancelKeyDrag(): void {
    this.dragState = null
    this.dragFrame = null
    this.notify()
  }

  consumeSuppressedClick(): boolean {
    if (this.suppressClick) {
      this.suppressClick = false
      return true
    }
    return false
  }

  handleKeyDown(
    row: TimelineRow,
    keyFrame: number,
    key: string,
  ): void {
    if (this.props.playing) {
      return
    }
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId =
      row.kind === 'camera' ? row.cameraId ?? row.nodeId : row.nodeId
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const delta = key === 'ArrowLeft' ? -1 : 1
      const toFrame = snapFrame(keyFrame + delta, this.endFrame)
      this.selectedKey = { targetKind, nodeId: targetId, frame: keyFrame }
      this.attemptMove(row, keyFrame, toFrame)
    } else if (key === 'Delete' || key === 'Backspace') {
      this.deleteKey(targetKind, targetId, keyFrame)
    }
  }

  // -------------------------------------------------------------- cut edits

  selectCut(cut: CameraCut): void {
    this.selectedCutFrame = cut.frame
    this.cutRetimeDraft = String(cut.frame)
    this.cutError = null
    this.props.onScrub(cut.frame)
    this.notify()
  }

  commitInsertCut(): void {
    const result = submitCameraCutInsert({
      clip: this.props.activeClip,
      playing: this.props.playing,
      frameDraft: this.cutFrameDraft,
      cameraId: this.effectiveCutCameraId,
      cuts: this.clipCuts,
      ...(this.props.onInsertCameraCut === undefined
        ? {}
        : { onInsert: this.props.onInsertCameraCut }),
    })
    this.cutError = result.error
    if (result.frame !== null) {
      this.selectedCutFrame = result.frame
      this.cutRetimeDraft = String(result.frame)
    }
    this.notify()
  }

  commitRetimeCut(): void {
    const result = submitCameraCutRetime({
      clip: this.props.activeClip,
      playing: this.props.playing,
      selectedCut: this.selectedCut,
      frameDraft: this.cutRetimeDraft,
      cuts: this.clipCuts,
      ...(this.props.onRetimeCameraCut === undefined
        ? {}
        : { onRetime: this.props.onRetimeCameraCut }),
    })
    this.cutError = result.error
    if (result.frame !== null) {
      this.selectedCutFrame = result.frame
      this.cutRetimeDraft = String(result.frame)
    }
    this.notify()
  }

  commitRemoveCut(): void {
    const result = submitCameraCutRemove({
      clip: this.props.activeClip,
      playing: this.props.playing,
      selectedCut: this.selectedCut,
      cuts: this.clipCuts,
      ...(this.props.onRemoveCameraCut === undefined
        ? {}
        : { onRemove: this.props.onRemoveCameraCut }),
    })
    this.cutError = result.error
    if (result.frame !== null) {
      this.selectedCutFrame = null
    }
    this.notify()
  }

  // ---------------------------------------------------------- M05 shot editing

  /** Select a shot region by persisted or derived id and scrub to its start. */
  selectShotRegion(shotIdOrDerivedId: string): void {
    const region = resolveShotRegion(this.shotRegions, shotIdOrDerivedId)
    if (region === undefined) {
      return
    }
    this.selectedShotId = region.shotId ?? region.derivedId
    this.shotNameDraft = region.name ?? ''
    this.shotGroupDraft = region.groupId ?? ''
    this.shotError = null
    this.props.onScrub(region.startFrame)
    this.notify()
  }

  /**
   * Split the selected shot (or the shot containing the playhead) at the
   * current frame. The pure split planner inserts the cut with its own
   * deterministic shot id; committing the replacement clip is one edit.
   */
  splitSelectedShot(): void {
    const clip = this.props.activeClip
    const reason = this.splitShotReason
    if (reason !== null || clip === null) {
      this.shotError = reason
      this.notify()
      return
    }
    const atFrame = clampFrame(Math.round(this.props.frame), this.endFrame)
    // The new cut inherits the CONTAINING region's camera (the shot the
    // playhead is in), never the merely-selected shot's camera. The
    // selected/effective camera is only the fallback for the implicit
    // no-cuts shot, whose region has no camera of its own.
    const containing = shotRegionAtFrame(this.shotRegions, atFrame, this.endFrame)
    const selected = this.selectedShot
    const cameraId =
      containing.cameraId ??
      (selected !== undefined && selected.index === containing.index
        ? (selected.cameraId ?? this.effectiveCutCameraId)
        : this.effectiveCutCameraId)
    const result = splitShotRegion(clip, {
      atFrame,
      ...(cameraId.length === 0 ? {} : { cameraId }),
    })
    if (!result.ok || result.nextClip === null) {
      this.shotError = result.errors.join(' ')
      this.notify()
      return
    }
    if (!this.applyNextClip(result.nextClip, 'Shot split')) {
      return
    }
    this.shotError = null
    if (result.shotId !== undefined) {
      this.selectedShotId = result.shotId
    }
    this.timelineEditStatus =
      `Split shot at frame ${atFrame} · Cmd/Ctrl+Z to undo.`
    this.notify()
  }

  /**
   * Save the selected shot's name/group drafts as one edit. Legacy shots
   * without persisted ids gain deterministic ids in the same replacement
   * clip (ensure-then-edit client-side), so rename never needs a second
   * transaction. Blank drafts clear the fields.
   */
  commitSelectedShotMetadata(): void {
    const clip = this.props.activeClip
    if (clip === null || this.props.playing) {
      this.shotError = this.props.playing
        ? 'Pause playback to edit shot metadata.'
        : 'Choose a clip first.'
      this.notify()
      return
    }
    const region = this.selectedShot
    if (region === undefined) {
      this.shotError = 'Select a shot region first.'
      this.notify()
      return
    }
    let base = clip
    let targetId = region.shotId
    if (targetId === null) {
      base = ensureShotCutIds(clip)
      const ensured = resolveShotRegion(deriveShotRegions(base), region.derivedId)
      targetId = ensured?.shotId ?? null
      if (targetId === null) {
        this.shotError = 'Could not assign a persistent shot id.'
        this.notify()
        return
      }
    }
    const renamed = renameShotRegion(base, targetId, this.shotNameDraft)
    if (!renamed.ok || renamed.nextClip === null) {
      this.shotError = renamed.errors.join(' ')
      this.notify()
      return
    }
    const grouped = setShotGroup(renamed.nextClip, targetId, this.shotGroupDraft)
    if (!grouped.ok || grouped.nextClip === null) {
      this.shotError = grouped.errors.join(' ')
      this.notify()
      return
    }
    if (!this.applyNextClip(grouped.nextClip, 'Shot metadata')) {
      return
    }
    this.selectedShotId = targetId
    this.shotError = null
    this.timelineEditStatus = 'Saved shot name/group · Cmd/Ctrl+Z to undo.'
    this.notify()
  }

  /**
   * Move the selected shot one position earlier/later (M05 reorder). The
   * pure reorder plan (with its boundary preview) is computed first; a
   * refused plan writes nothing and explains why.
   */
  moveSelectedShot(direction: -1 | 1): void {
    const clip = this.props.activeClip
    if (clip === null || this.props.playing) {
      this.shotError = this.props.playing
        ? 'Pause playback to reorder shots.'
        : 'Choose a clip first.'
      this.notify()
      return
    }
    const region = this.selectedShot
    if (region === undefined) {
      this.shotError = 'Select a shot region first.'
      this.notify()
      return
    }
    let base = clip
    let targetId = region.shotId
    if (targetId === null) {
      base = ensureShotCutIds(clip)
      const ensured = resolveShotRegion(deriveShotRegions(base), region.derivedId)
      targetId = ensured?.shotId ?? null
      if (targetId === null) {
        this.shotError = 'Could not assign a persistent shot id.'
        this.notify()
        return
      }
    }
    const regions = deriveShotRegions(base)
    const ids = regions.flatMap((entry) =>
      entry.shotId === null ? [] : [entry.shotId],
    )
    const index = ids.indexOf(targetId)
    if (index < 0) {
      this.shotError = `Shot "${targetId}" is not in the derived shot order.`
      this.notify()
      return
    }
    const swapWith = index + direction
    if (swapWith < 0 || swapWith >= ids.length) {
      this.shotError = direction < 0
        ? 'This shot is already first.'
        : 'This shot is already last.'
      this.notify()
      return
    }
    const order = [...ids]
    const held = order[index]
    order[index] = order[swapWith]
    order[swapWith] = held
    const plan = planShotReorder(base, order)
    this.shotReorderPreview = plan
    if (!plan.ok || plan.nextClip === null) {
      this.shotError = plan.errors.map((issue) => issue.message).join(' ')
      this.notify()
      return
    }
    if (!this.applyNextClip(plan.nextClip, 'Shot reorder')) {
      return
    }
    const change = plan.boundaryChanges.find((entry) => entry.shotId === targetId)
    this.selectedShotId = targetId
    this.shotError = null
    this.timelineEditStatus = change === undefined
      ? 'Reordered shots · Cmd/Ctrl+Z to undo.'
      : `Moved shot "${targetId}" from frames ${change.fromStartFrame}-${change.fromEndFrameExclusive} to ${change.toStartFrame}-${change.toEndFrameExclusive} · Cmd/Ctrl+Z to undo.`
    this.notify()
  }

  /** Apply the stretch dry-run (M04 planner replacement clip) as one edit. */
  applyStretchPreview(): void {
    const preview = this.stretchPreview
    if (preview === null || !preview.ok || preview.plan?.nextClip == null) {
      this.timelineEditStatus = preview === null
        ? 'Enter a stretch duration for the selected shot first.'
        : `Stretch refused: ${preview.errors.join(' ')}`
      this.notify()
      return
    }
    if (!this.applyNextClip(preview.plan.nextClip, 'Stretch')) {
      return
    }
    this.timelineEditStatus =
      `Stretched shot frames ${preview.startFrame}-${preview.endFrameExclusive} to ${preview.durationFrames} frames (${preview.plan.counts.movedKeys} key(s) moved) · Cmd/Ctrl+Z to undo.`
    this.notify()
  }

  /** Apply the rate-conversion dry-run (M04 planner replacement clip) as one edit. */
  applyRatePreview(): void {
    const preview = this.ratePreview
    if (preview === null || !preview.ok || preview.plan?.nextClip == null) {
      this.timelineEditStatus = preview === null
        ? 'Choose a supported target rate first.'
        : `Rate conversion refused: ${preview.errors.join(' ')}`
      this.notify()
      return
    }
    if (!this.applyNextClip(preview.plan.nextClip, 'Rate conversion')) {
      return
    }
    const after = preview.plan.after
    this.timelineEditStatus =
      `Converted clip clock to ${preview.targetFps} fps${after === null ? '' : ` (ends frame ${after.endFrame})`} · Cmd/Ctrl+Z to undo.`
    this.notify()
  }

  // -------------------------------------------------------- camera actions

  applyCameraPreset(): void {
    const presetPreview = this.presetPreview
    const presetPlan = presetPreview.plan
    const selectedCameraId = this.props.selectedCameraId ?? null
    if (
      presetPlan === null ||
      presetPreview.request === null ||
      selectedCameraId === null
    ) {
      return
    }
    this.props.onApplyCameraPreset?.(
      selectedCameraId,
      presetPreview.request,
      { confirmReplace: presetPlan.replacement.requiresConfirmation },
    )
  }

  applyCameraFollow(): void {
    const followPreview = this.followPreview
    const followPlan = followPreview.plan
    const selectedCameraId = this.props.selectedCameraId ?? null
    if (
      followPlan === null ||
      followPreview.request === null ||
      selectedCameraId === null
    ) {
      return
    }
    this.props.onApplyCameraFollow?.(
      selectedCameraId,
      followPreview.request,
      { confirmReplace: followPlan.replacement.requiresConfirmation },
    )
  }

  applyCameraFlythrough(): void {
    const flythroughPreview = this.flythroughPreview
    const flythroughPlan = flythroughPreview.plan
    const selectedCameraId = this.props.selectedCameraId ?? null
    if (
      flythroughPlan === null ||
      flythroughPreview.request === null ||
      selectedCameraId === null
    ) {
      return
    }
    this.props.onApplyCameraFlythrough?.(
      selectedCameraId,
      flythroughPreview.request,
      { confirmReplace: flythroughPlan.replacement.requiresConfirmation },
    )
  }

  setCameraPathClosed(closed: boolean): void {
    this.props.onCameraPathClosedChange?.(closed)
    this.pathConfirmKey = null
    this.notify()
  }

  toggleCameraPathEditing(): void {
    this.props.onToggleCameraPathEditing?.()
  }

  selectCameraPathPoint(index: number | null): void {
    this.props.onCameraPathSelectPoint?.(index)
  }

  addCameraPathPoint(): void {
    this.props.onCameraPathAddPoint?.()
  }

  removeCameraPathPoint(index: number): void {
    this.props.onCameraPathRemovePoint?.(index)
  }

  resetCameraPath(): void {
    this.props.onCameraPathReset?.()
  }
}

export { CAMERA_MOTION_PRESET_KINDS, cameraMotionPresetLabel }
