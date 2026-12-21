/**
 * Animate-mode Timeline pane.
 *
 * The pane is presentational: App owns the session edits and the workspace
 * controller owns the playhead, playback and staged pose. One shared ruler
 * shows a row per keyed target in scene-tree order (see
 * `animationTimelineRows`), plus the selected editable target when unkeyed.
 * Selecting a row selects the same node in the Parts tree and viewport;
 * selecting a key also moves the shared playhead. Keys move by drag, by the
 * frame field, or by arrow keys, and delete by button or Delete key. Every
 * finished move, delete, rename, create or clip delete is one session edit.
 */

import TextureKeyLane from './TextureKeyLane'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AnimationClip,
  CameraCut,
  CameraKeyEasing,
  PoseKey,
} from '../editor/animationTypes'
import type { Vec3 } from '../editor/document'
import {
  evaluateLoopClosure,
  type LoopClosureMismatch,
} from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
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
  buildTimelineRows,
  frameAtPointer,
  keyMoveError,
  rulerTicks,
  snapFrame,
  type TimelineRow,
} from './animationTimelineRows'

export interface AnimationTimelineProps {
  document: ProjectDocument
  activeClip: AnimationClip | null
  selectedNodeId: string | null
  selectedNodeName: string | null
  /** Whether the selected node can be transformed (editable) right now. */
  selectedNodeEditable: boolean
  /** Current sampled or staged scale of the selected target, when available. */
  selectedScale: Vec3 | null
  frame: number
  playing: boolean
  staged: boolean
  /** Session-only Auto Key switch; visibly armed while a completed drag keys. */
  autoKey: boolean
  onToggleAutoKey: (enabled: boolean) => void
  onCreateClip: (name: string) => void
  applyTextureEdit?: (edit: import('../editor/session').DocumentEdit) => void
  geometryReview?: React.ReactNode
  onEditMarker?: (id: string | null, name: string | null, frame: number) => void
  onRenameClip: (name: string) => void
  onDeleteClip: () => void
  onSelectClip: (clipId: string) => void
  onSelectNode: (nodeId: string) => void
  onScrub: (frame: number) => void
  onTogglePlay: () => void
  onToggleLoop: () => void
  onCloseLoop: () => void
  /** Session-only preview; applies while a selected clip is playing or paused. */
  vertexSnapEnabled: boolean
  onToggleVertexSnap: () => void
  onSetLength: (endFrame: number) => void
  onSetKey: () => void
  onMoveKey: (nodeId: string, fromFrame: number, toFrame: number) => void
  onDeleteKey: (nodeId: string, frame: number) => void
  /** Selected saved camera for the dedicated camera lane (FL8.10). */
  selectedCameraId?: string | null
  selectedCameraName?: string | null
  selectedCameraLocked?: boolean
  onSelectCamera?: (cameraId: string) => void
  onSetCameraKey?: () => void
  onMoveCameraKey?: (
    cameraId: string,
    fromFrame: number,
    toFrame: number,
  ) => void
  onDeleteCameraKey?: (cameraId: string, frame: number) => void
  /** Hard-cut lane edits (FL8.19); each callback is one session edit. */
  onInsertCameraCut?: (frame: number, cameraId: string) => void
  onRetimeCameraCut?: (fromFrame: number, toFrame: number) => void
  onRemoveCameraCut?: (frame: number) => void
  /**
   * Commit one previewed camera motion preset as one session edit (FL8.12).
   * `confirmReplace` is true only after the previewed key conflicts were
   * explicitly acknowledged.
   */
  onApplyCameraPreset?: (
    cameraId: string,
    request: CameraMotionPresetRequest,
    options?: { confirmReplace?: boolean },
  ) => void
  /** FL8.13 follow preset preview/apply over ride+aim bindings. */
  onApplyCameraFollow?: (
    cameraId: string,
    request: CameraFollowPresetRequest,
    options?: { confirmReplace?: boolean },
  ) => void
  /** FL8.13 flythrough control-point editing and preview/apply controls. */
  onApplyCameraFlythrough?: (
    cameraId: string,
    request: CameraSplineFlythroughRequest,
    options?: { confirmReplace?: boolean },
  ) => void
  cameraPathEditing?: boolean
  cameraPathPoints?: readonly Vec3[]
  cameraPathClosed?: boolean
  cameraPathSelectedIndex?: number | null
  onToggleCameraPathEditing?: () => void
  onCameraPathClosedChange?: (closed: boolean) => void
  onCameraPathSelectPoint?: (index: number | null) => void
  onCameraPathAddPoint?: () => void
  onCameraPathRemovePoint?: (index: number) => void
  onCameraPathReset?: () => void
}

function clampFrame(frame: number, endFrame: number): number {
  return snapFrame(frame, endFrame)
}

function frameLabel(frame: number): string {
  return String(Math.round(frame))
}

function formatScale(scale: Vec3): string {
  const round = (component: number): number =>
    Math.round(component * 1000) / 1000
  return `${round(scale.x)}, ${round(scale.y)}, ${round(scale.z)}`
}

type ScaleKeyState = 'none' | 'no-key' | 'rest' | 'keyed'

function scaleKeyState(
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

function scaleKeyStateLabel(state: ScaleKeyState): string {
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

function trackKeys(clip: AnimationClip | null, nodeId: string | null): PoseKey[] {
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

function mismatchSummary(mismatches: readonly LoopClosureMismatch[]): string {
  return mismatches
    .map(
      (mismatch) =>
        `${mismatch.nodeName} (${mismatch.nodeId}): ${mismatchChannels(mismatch)}`,
    )
    .join(' · ')
}

interface SelectedKey {
  readonly targetKind: 'node' | 'camera'
  readonly nodeId: string
  readonly frame: number
}

function rowTargetKey(targetKind: 'node' | 'camera', id: string): string {
  return `${targetKind}:${id}`
}

function cameraAxisLabel(axis: CameraMotionAxis): string {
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

/** Result of one camera-cut control submission (FL8.19). */
export interface CameraCutSubmitResult {
  readonly frame: number | null
  readonly error: string | null
}

/** Validate and invoke the timeline's insert-cut callback. */
export function submitCameraCutInsert(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly frameDraft: string
  readonly cameraId: string
  readonly cuts: readonly CameraCut[]
  readonly onInsert?: (frame: number, cameraId: string) => void
}): CameraCutSubmitResult {
  if (input.clip === null || input.playing) {
    return { frame: null, error: null }
  }
  const nextFrame = Number.parseInt(input.frameDraft, 10)
  if (!Number.isSafeInteger(nextFrame) || nextFrame < 0) {
    return { frame: null, error: 'Cut frame must be a non-negative integer' }
  }
  if (nextFrame > input.clip.endFrame) {
    return {
      frame: null,
      error: `Cut frame ${nextFrame} is outside the clip (0–${input.clip.endFrame})`,
    }
  }
  if (input.cameraId.length === 0) {
    return { frame: null, error: 'Select a saved camera for the cut' }
  }
  if (input.onInsert === undefined) {
    return { frame: null, error: null }
  }
  if (input.cuts.some((cut) => cut.frame === nextFrame)) {
    return {
      frame: null,
      error: `Frame ${nextFrame} already has a camera cut`,
    }
  }
  if (input.cuts.length === 0 && nextFrame !== 0) {
    return { frame: null, error: 'The first camera cut must be at frame 0' }
  }
  try {
    input.onInsert(nextFrame, input.cameraId)
    return { frame: nextFrame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not insert camera cut',
    }
  }
}

/** Validate and invoke the timeline's retime-cut callback. */
export function submitCameraCutRetime(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly selectedCut: CameraCut | undefined
  readonly frameDraft: string
  readonly cuts: readonly CameraCut[]
  readonly onRetime?: (fromFrame: number, toFrame: number) => void
}): CameraCutSubmitResult {
  if (
    input.clip === null ||
    input.selectedCut === undefined ||
    input.playing
  ) {
    return { frame: null, error: null }
  }
  const nextFrame = Number.parseInt(input.frameDraft, 10)
  if (!Number.isSafeInteger(nextFrame) || nextFrame < 0) {
    return { frame: null, error: 'Retime frame must be a non-negative integer' }
  }
  if (nextFrame > input.clip.endFrame) {
    return {
      frame: null,
      error: `Retime frame ${nextFrame} is outside the clip (0–${input.clip.endFrame})`,
    }
  }
  if (input.selectedCut.frame === 0 && nextFrame !== 0) {
    return {
      frame: null,
      error: 'The frame-0 camera cut must stay at frame 0',
    }
  }
  if (
    nextFrame !== input.selectedCut.frame &&
    input.cuts.some((cut) => cut.frame === nextFrame)
  ) {
    return {
      frame: null,
      error: `Frame ${nextFrame} already has a camera cut`,
    }
  }
  if (input.onRetime === undefined) {
    return { frame: null, error: null }
  }
  try {
    input.onRetime(input.selectedCut.frame, nextFrame)
    return { frame: nextFrame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not retime camera cut',
    }
  }
}

/** Validate and invoke the timeline's remove-cut callback. */
export function submitCameraCutRemove(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly selectedCut: CameraCut | undefined
  readonly cuts: readonly CameraCut[]
  readonly onRemove?: (frame: number) => void
}): CameraCutSubmitResult {
  if (
    input.clip === null ||
    input.selectedCut === undefined ||
    input.playing
  ) {
    return { frame: null, error: null }
  }
  if (input.selectedCut.frame === 0 && input.cuts.length > 1) {
    return {
      frame: null,
      error: 'Remove later cuts before removing the frame-0 camera cut',
    }
  }
  if (input.onRemove === undefined) {
    return { frame: null, error: null }
  }
  try {
    input.onRemove(input.selectedCut.frame)
    return { frame: input.selectedCut.frame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not remove camera cut',
    }
  }
}

export default function AnimationTimeline({
  document,
  activeClip,
  selectedNodeId,
  selectedNodeName,
  selectedNodeEditable,
  selectedScale,
  frame,
  playing,
  staged,
  autoKey,
  onToggleAutoKey,
  onCreateClip,
  applyTextureEdit,
  geometryReview,
  onEditMarker,
  onRenameClip,
  onDeleteClip,
  onSelectClip,
  onSelectNode,
  onScrub,
  onTogglePlay,
  onToggleLoop,
  onCloseLoop,
  vertexSnapEnabled,
  onToggleVertexSnap,
  onSetLength,
  onSetKey,
  onMoveKey,
  onDeleteKey,
  selectedCameraId = null,
  selectedCameraName = null,
  selectedCameraLocked = false,
  onSelectCamera,
  onSetCameraKey,
  onMoveCameraKey,
  onDeleteCameraKey,
  onInsertCameraCut,
  onRetimeCameraCut,
  onRemoveCameraCut,
  onApplyCameraPreset,
  onApplyCameraFollow,
  onApplyCameraFlythrough,
  cameraPathEditing = false,
  cameraPathPoints = [],
  cameraPathClosed = false,
  cameraPathSelectedIndex = null,
  onToggleCameraPathEditing,
  onCameraPathClosedChange,
  onCameraPathSelectPoint,
  onCameraPathAddPoint,
  onCameraPathRemovePoint,
  onCameraPathReset,
}: AnimationTimelineProps) {
  const endFrame = activeClip?.endFrame ?? 0
  const keys = trackKeys(activeClip, selectedNodeId)
  const scaleState = scaleKeyState(activeClip, selectedNodeId, frame)
  const loopClosure = useMemo(
    () =>
      activeClip === null
        ? null
        : evaluateLoopClosure(document, activeClip),
    [activeClip, document],
  )
  const loopOpen =
    activeClip?.loop === true &&
    loopClosure !== null &&
    !loopClosure.closed
  const loopState =
    activeClip === null
      ? 'none'
      : !activeClip.loop
        ? 'off'
        : loopOpen
          ? 'open'
          : 'closed'

  const selectedEditableNodeId =
    selectedNodeId !== null && selectedNodeEditable ? selectedNodeId : null
  const rows = useMemo(
    () =>
      buildTimelineRows(
        document,
        activeClip,
        selectedEditableNodeId,
        selectedCameraId,
      ),
    [document, activeClip, selectedEditableNodeId, selectedCameraId],
  )
  const ticks = useMemo(() => rulerTicks(endFrame), [endFrame])

  const [newClipName, setNewClipName] = useState('')
  const [clipNameDraft, setClipNameDraft] = useState(activeClip?.name ?? '')
  const [selectedKey, setSelectedKey] = useState<SelectedKey | null>(null)
  const [selectedCutFrame, setSelectedCutFrame] = useState<number | null>(null)
  const [cutFrameDraft, setCutFrameDraft] = useState('0')
  const [cutCameraDraft, setCutCameraDraft] = useState('')
  const [cutRetimeDraft, setCutRetimeDraft] = useState('0')
  const [cutError, setCutError] = useState<string | null>(null)
  const [moveTarget, setMoveTarget] = useState('0')
  const [lengthDraft, setLengthDraft] = useState(String(endFrame))
  const [keyError, setKeyError] = useState<string | null>(null)
  const [dragFrame, setDragFrame] = useState<number | null>(null)
  const dragRef = useRef<{
    targetKind: 'node' | 'camera'
    nodeId: string
    fromFrame: number
  } | null>(null)
  const suppressClickRef = useRef(false)

  // FL8.12 camera motion preset preview controls.
  const [presetKind, setPresetKind] =
    useState<CameraMotionPresetKind>('orbit')
  const [presetStart, setPresetStart] = useState('0')
  const [presetEnd, setPresetEnd] = useState(String(endFrame))
  const [presetAmplitude, setPresetAmplitude] = useState('1')
  const [presetAxis, setPresetAxis] =
    useState<CameraMotionAxis>(defaultCameraMotionAxis('orbit'))
  const [presetPivotX, setPresetPivotX] = useState('')
  const [presetPivotY, setPresetPivotY] = useState('')
  const [presetPivotZ, setPresetPivotZ] = useState('')
  const [presetSweep, setPresetSweep] = useState('360')
  const [presetEasing, setPresetEasing] = useState<CameraKeyEasing>('linear')
  const [presetLoop, setPresetLoop] = useState(true)
  const [presetConfirmKey, setPresetConfirmKey] = useState<string | null>(null)

  // FL8.13 follow preset controls.
  const [followRideNodeId, setFollowRideNodeId] = useState('')
  const [followAimNodeId, setFollowAimNodeId] = useState('')
  const [followStart, setFollowStart] = useState('0')
  const [followEnd, setFollowEnd] = useState(String(endFrame))
  const [followRideSpace, setFollowRideSpace] =
    useState<'local' | 'world'>('local')
  const [followAimSpace, setFollowAimSpace] =
    useState<'local' | 'world'>('local')
  const [followRideX, setFollowRideX] = useState('')
  const [followRideY, setFollowRideY] = useState('')
  const [followRideZ, setFollowRideZ] = useState('')
  const [followAimX, setFollowAimX] = useState('')
  const [followAimY, setFollowAimY] = useState('')
  const [followAimZ, setFollowAimZ] = useState('')
  const [followRoll, setFollowRoll] = useState('')
  const [followEasing, setFollowEasing] = useState<CameraKeyEasing>('linear')
  const [followConfirmKey, setFollowConfirmKey] = useState<string | null>(null)

  // FL8.13 spline flythrough controls.
  const [pathStart, setPathStart] = useState('0')
  const [pathEnd, setPathEnd] = useState(String(endFrame))
  const [pathMaxGap, setPathMaxGap] = useState('24')
  const [pathEasing, setPathEasing] = useState<CameraKeyEasing>('linear')
  const [pathTargetX, setPathTargetX] = useState('')
  const [pathTargetY, setPathTargetY] = useState('')
  const [pathTargetZ, setPathTargetZ] = useState('')
  const [pathConfirmKey, setPathConfirmKey] = useState<string | null>(null)

  const presetCamera =
    selectedCameraId === null
      ? undefined
      : (document.cameras ?? []).find(
          (camera) => camera.id === selectedCameraId,
        )
  const presetPeriodic = presetKind === 'orbit' || presetKind === 'drift'

  useEffect(() => {
    setLengthDraft(String(endFrame))
    setPresetEnd(String(endFrame))
    setFollowEnd(String(endFrame))
    setPathEnd(String(endFrame))
    setPresetConfirmKey(null)
    setFollowConfirmKey(null)
    setPathConfirmKey(null)
  }, [activeClip?.id, endFrame])

  const presetPreview = useMemo<{
    readonly request: CameraMotionPresetRequest | null
    readonly plan: ReturnType<typeof planCameraMotionPreset> | null
    readonly error: string | null
  }>(() => {
    if (
      activeClip === null
      || selectedCameraId === null
      || presetCamera === undefined
    ) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(presetStart, 'Start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(presetEnd, 'End frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const amplitude = parseNumberDraft(presetAmplitude, 'Amplitude', true)
    if (amplitude.error !== undefined) {
      return { request: null, plan: null, error: amplitude.error }
    }
    let pivot: Vec3 | undefined
    const rawPivot = [presetPivotX, presetPivotY, presetPivotZ]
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
          component.value
          ?? (index === 0
            ? fallback.x
            : index === 1
              ? fallback.y
              : fallback.z),
        )
      }
      pivot = { x: parsedPivot[0], y: parsedPivot[1], z: parsedPivot[2] }
    }
    let sweepDegrees: number | undefined
    if (presetPeriodic) {
      const sweep = parseNumberDraft(presetSweep, 'Sweep', true)
      if (sweep.error !== undefined) {
        return { request: null, plan: null, error: sweep.error }
      }
      sweepDegrees = sweep.value
    }
    const request: CameraMotionPresetRequest = {
      kind: presetKind,
      startFrame: start.value as number,
      endFrame: end.value as number,
      amplitude: amplitude.value as number,
      axis: presetAxis,
      ...(pivot === undefined ? {} : { pivot }),
      ...(sweepDegrees === undefined ? {} : { sweepDegrees }),
      ...(presetEasing === 'linear' ? {} : { easing: presetEasing }),
      ...(presetPeriodic ? { loop: presetLoop } : {}),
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
  }, [
    activeClip,
    document,
    presetAmplitude,
    presetAxis,
    presetEasing,
    presetEnd,
    presetKind,
    presetLoop,
    presetPeriodic,
    presetPivotX,
    presetPivotY,
    presetPivotZ,
    presetStart,
    presetSweep,
    presetCamera,
    selectedCameraId,
  ])

  const presetPlan = presetPreview.plan
  const presetConflictKey =
    presetPlan === null
      ? ''
      : `${presetPlan.cameraId}:${presetPlan.replacement.conflicts.join(',')}:${presetPlan.range.startFrame}-${presetPlan.range.endFrame}:${presetPlan.keyFrames.join(',')}`
  const presetConfirmed =
    presetConflictKey.length > 0 && presetConfirmKey === presetConflictKey

  const followNodes = useMemo(
    () => [
      ...document.groups.map((group) => ({
        id: group.id,
        name: group.name,
        kind: 'Group',
      })),
      ...document.parts.map((part) => ({
        id: part.id,
        name: part.name,
        kind: 'Part',
      })),
    ],
    [document.groups, document.parts],
  )

  const followPreview = useMemo<{
    readonly request: CameraFollowPresetRequest | null
    readonly plan: ReturnType<typeof planCameraFollowPreset> | null
    readonly error: string | null
  }>(() => {
    if (
      activeClip === null
      || selectedCameraId === null
      || followRideNodeId.trim().length === 0
    ) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(followStart, 'Follow start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(followEnd, 'Follow end frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const rideOffset = parseOptionalVec3(
      [followRideX, followRideY, followRideZ],
      'Ride offset',
    )
    if (rideOffset.error !== undefined) {
      return { request: null, plan: null, error: rideOffset.error }
    }
    const aimNode = followAimNodeId.trim()
    let aimOffset: { value?: Vec3; error?: string } = { value: undefined }
    if (aimNode.length > 0) {
      aimOffset = parseOptionalVec3(
        [followAimX, followAimY, followAimZ],
        'Aim offset',
      )
      if (aimOffset.error !== undefined) {
        return { request: null, plan: null, error: aimOffset.error }
      }
    }
    let rollDegrees: number | undefined
    if (followRoll.trim().length > 0) {
      const roll = parseNumberDraft(followRoll, 'Follow roll', true)
      if (roll.error !== undefined) {
        return { request: null, plan: null, error: roll.error }
      }
      rollDegrees = roll.value
    }
    const request: CameraFollowPresetRequest = {
      startFrame: start.value as number,
      endFrame: end.value as number,
      attachment: {
        nodeId: followRideNodeId.trim(),
        space: followRideSpace,
        ...(rideOffset.value === undefined
          ? {}
          : { offset: rideOffset.value }),
      },
      ...(aimNode.length === 0
        ? {}
        : {
            aim: {
              nodeId: aimNode,
              space: followAimSpace,
              ...(aimOffset.value === undefined
                ? {}
                : { offset: aimOffset.value }),
            },
          }),
      ...(rollDegrees === undefined ? {} : { rollDegrees }),
      ...(followEasing === 'linear' ? {} : { easing: followEasing }),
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
  }, [
    activeClip,
    document,
    followAimNodeId,
    followAimSpace,
    followAimX,
    followAimY,
    followAimZ,
    followEasing,
    followEnd,
    followRideNodeId,
    followRideSpace,
    followRideX,
    followRideY,
    followRideZ,
    followRoll,
    followStart,
    selectedCameraId,
  ])

  const followPlan = followPreview.plan
  const followConflictKey =
    followPlan === null
      ? ''
      : `${followPlan.cameraId}:${followPlan.replacement.conflicts.join(',')}:${followPlan.range.startFrame}-${followPlan.range.endFrame}:${followPlan.keyFrames.join(',')}`
  const followConfirmed =
    followConflictKey.length > 0 && followConfirmKey === followConflictKey

  const flythroughPreview = useMemo<{
    readonly request: CameraSplineFlythroughRequest | null
    readonly plan: ReturnType<typeof planCameraSplineFlythrough> | null
    readonly error: string | null
  }>(() => {
    if (activeClip === null || selectedCameraId === null) {
      return { request: null, plan: null, error: null }
    }
    const start = parseNumberDraft(pathStart, 'Path start frame', true)
    if (start.error !== undefined) {
      return { request: null, plan: null, error: start.error }
    }
    const end = parseNumberDraft(pathEnd, 'Path end frame', true)
    if (end.error !== undefined) {
      return { request: null, plan: null, error: end.error }
    }
    const maxGap = parseNumberDraft(pathMaxGap, 'Path max gap', true)
    if (maxGap.error !== undefined) {
      return { request: null, plan: null, error: maxGap.error }
    }
    const target = parseOptionalVec3(
      [pathTargetX, pathTargetY, pathTargetZ],
      'Aim target',
    )
    if (target.error !== undefined) {
      return { request: null, plan: null, error: target.error }
    }
    const request: CameraSplineFlythroughRequest = {
      points: cameraPathPoints,
      closed: cameraPathClosed,
      startFrame: start.value as number,
      endFrame: end.value as number,
      maxFrameStep: maxGap.value as number,
      ...(target.value === undefined ? {} : { target: target.value }),
      ...(pathEasing === 'linear' ? {} : { easing: pathEasing }),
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
  }, [
    activeClip,
    cameraPathClosed,
    cameraPathPoints,
    document,
    pathEasing,
    pathEnd,
    pathMaxGap,
    pathStart,
    pathTargetX,
    pathTargetY,
    pathTargetZ,
    selectedCameraId,
  ])

  const flythroughPlan = flythroughPreview.plan
  const flythroughConflictKey =
    flythroughPlan === null
      ? ''
      : `${flythroughPlan.cameraId}:${flythroughPlan.replacement.conflicts.join(',')}:${flythroughPlan.range.startFrame}-${flythroughPlan.range.endFrame}:${flythroughPlan.keyFrames.join(',')}`
  const flythroughConfirmed =
    flythroughConflictKey.length > 0
    && pathConfirmKey === flythroughConflictKey

  useEffect(() => {
    setClipNameDraft(activeClip?.name ?? '')
  }, [activeClip?.id, activeClip?.name])

  useEffect(() => {
    setSelectedKey(null)
    setKeyError(null)
    dragRef.current = null
    setDragFrame(null)
    setSelectedCutFrame(null)
    setCutError(null)
    setCutFrameDraft(String(frame))
    setCutRetimeDraft('0')
  }, [activeClip?.id])

  const clipCuts = activeClip?.cameraCuts ?? []
  const cameraOptions = document.cameras ?? []
  const effectiveCutCameraId =
    cutCameraDraft.length > 0
      ? cutCameraDraft
      : (selectedCameraId ?? cameraOptions[0]?.id ?? '')
  const selectedCut =
    selectedCutFrame === null
      ? undefined
      : clipCuts.find((cut) => cut.frame === selectedCutFrame)

  useEffect(() => {
    if (
      selectedCutFrame !== null &&
      !clipCuts.some((cut) => cut.frame === selectedCutFrame)
    ) {
      setSelectedCutFrame(null)
    }
  }, [clipCuts, selectedCutFrame])

  useEffect(() => {
    if (selectedKey === null) {
      return
    }
    const row = rows.find(
      (candidate) =>
        candidate.kind === 'camera'
          ? selectedKey.targetKind === 'camera' &&
            candidate.cameraId === selectedKey.nodeId
          : selectedKey.targetKind === 'node' &&
            candidate.nodeId === selectedKey.nodeId,
    )
    if (row === undefined || !row.frames.includes(selectedKey.frame)) {
      setSelectedKey(null)
    }
  }, [rows, selectedKey])

  const commitLength = (): void => {
    const next = Number.parseInt(lengthDraft, 10)
    if (!Number.isSafeInteger(next) || next <= 0) {
      setLengthDraft(String(endFrame))
      return
    }
    if (next !== endFrame) {
      onSetLength(next)
    }
  }

  const rowForKey = (selected: SelectedKey | null): TimelineRow | undefined =>
    selected === null
      ? undefined
      : rows.find((row) =>
          row.kind === 'camera'
            ? selected.targetKind === 'camera' &&
              row.cameraId === selected.nodeId
            : selected.targetKind === 'node' &&
              row.nodeId === selected.nodeId,
        )

  const selectKey = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    setSelectedKey({ targetKind, nodeId: targetId, frame: keyFrame })
    setMoveTarget(String(keyFrame))
    setKeyError(null)
    if (targetKind === 'camera') {
      onSelectCamera?.(targetId)
    } else {
      onSelectNode(targetId)
    }
    onScrub(keyFrame)
  }

  const moveKeyForTarget = (
    targetKind: 'node' | 'camera',
    targetId: string,
    fromFrame: number,
    toFrame: number,
  ): void => {
    if (targetKind === 'camera') {
      onMoveCameraKey?.(targetId, fromFrame, toFrame)
    } else {
      onMoveKey(targetId, fromFrame, toFrame)
    }
  }

  const deleteKeyForTarget = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    if (targetKind === 'camera') {
      onDeleteCameraKey?.(targetId, keyFrame)
    } else {
      onDeleteKey(targetId, keyFrame)
    }
  }

  /**
   * Attempt one key move. An occupied or out-of-range destination keeps both
   * keys in place and explains why; a legal move is a single edit when the
   * pointer or keyboard gesture finishes.
   */
  const attemptMove = (
    row: TimelineRow,
    fromFrame: number,
    toFrame: number,
  ): boolean => {
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId = row.kind === 'camera'
      ? row.cameraId ?? row.nodeId
      : row.nodeId
    if (toFrame === fromFrame) {
      return true
    }
    const error = keyMoveError(row.frames, fromFrame, toFrame, endFrame, row.name)
    if (error !== null) {
      setKeyError(error)
      setSelectedKey({ targetKind, nodeId: targetId, frame: fromFrame })
      setMoveTarget(String(fromFrame))
      return false
    }
    moveKeyForTarget(targetKind, targetId, fromFrame, toFrame)
    setSelectedKey({ targetKind, nodeId: targetId, frame: toFrame })
    setMoveTarget(String(toFrame))
    setKeyError(null)
    return true
  }

  const moveSelectedKey = (): void => {
    if (selectedKey === null) {
      return
    }
    const next = Number.parseInt(moveTarget, 10)
    if (!Number.isSafeInteger(next) || next < 0 || next > endFrame) {
      setKeyError(`Frame ${moveTarget} is outside the clip (0–${endFrame})`)
      setMoveTarget(String(selectedKey.frame))
      return
    }
    const row = rowForKey(selectedKey)
    if (row === undefined) {
      return
    }
    attemptMove(row, selectedKey.frame, next)
  }

  const deleteKey = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    deleteKeyForTarget(targetKind, targetId, keyFrame)
    setSelectedKey(null)
    setKeyError(null)
  }

  const commitInsertCut = (): void => {
    const result = submitCameraCutInsert({
      clip: activeClip,
      playing,
      frameDraft: cutFrameDraft,
      cameraId: effectiveCutCameraId,
      cuts: clipCuts,
      ...(onInsertCameraCut === undefined
        ? {}
        : { onInsert: onInsertCameraCut }),
    })
    setCutError(result.error)
    if (result.frame !== null) {
      setSelectedCutFrame(result.frame)
      setCutRetimeDraft(String(result.frame))
    }
  }

  const commitRetimeCut = (): void => {
    const result = submitCameraCutRetime({
      clip: activeClip,
      playing,
      selectedCut,
      frameDraft: cutRetimeDraft,
      cuts: clipCuts,
      ...(onRetimeCameraCut === undefined
        ? {}
        : { onRetime: onRetimeCameraCut }),
    })
    setCutError(result.error)
    if (result.frame !== null) {
      setSelectedCutFrame(result.frame)
      setCutRetimeDraft(String(result.frame))
    }
  }

  const commitRemoveCut = (): void => {
    const result = submitCameraCutRemove({
      clip: activeClip,
      playing,
      selectedCut,
      cuts: clipCuts,
      ...(onRemoveCameraCut === undefined
        ? {}
        : { onRemove: onRemoveCameraCut }),
    })
    setCutError(result.error)
    if (result.frame !== null) {
      setSelectedCutFrame(null)
    }
  }

  const createClip = (): void => {
    const fallback = `Clip ${document.clips.length + 1}`
    const name = newClipName.trim().length === 0 ? fallback : newClipName.trim()
    onCreateClip(name)
    setNewClipName('')
  }

  const renameClip = (): void => {
    const name = clipNameDraft.trim()
    if (activeClip === null || name.length === 0 || name === activeClip.name) {
      return
    }
    onRenameClip(name)
  }

  const finishDrag = (): void => {
    const drag = dragRef.current
    dragRef.current = null
    const target = dragFrame
    setDragFrame(null)
    if (drag === null || target === null || target === drag.fromFrame) {
      return
    }
    const row = rows.find((candidate) =>
      candidate.kind === 'camera'
        ? drag.targetKind === 'camera' &&
          candidate.cameraId === drag.nodeId
        : drag.targetKind === 'node' && candidate.nodeId === drag.nodeId,
    )
    if (row === undefined) {
      return
    }
    suppressClickRef.current = true
    attemptMove(row, drag.fromFrame, target)
  }

  const handleKeyPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    const drag = dragRef.current
    if (drag === null) {
      return
    }
    const track = event.currentTarget.closest<HTMLElement>(
      '[data-animation-key-track]',
    )
    if (track === null) {
      return
    }
    const rect = track.getBoundingClientRect()
    setDragFrame(
      frameAtPointer(event.clientX, rect.left, rect.width, endFrame),
    )
  }

  const handleKeyDown = (
    row: TimelineRow,
    keyFrame: number,
    event: React.KeyboardEvent<HTMLButtonElement>,
  ): void => {
    if (playing) {
      return
    }
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId = row.kind === 'camera'
      ? row.cameraId ?? row.nodeId
      : row.nodeId
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? -1 : 1
      const toFrame = snapFrame(keyFrame + delta, endFrame)
      setSelectedKey({ targetKind, nodeId: targetId, frame: keyFrame })
      attemptMove(row, keyFrame, toFrame)
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      deleteKey(targetKind, targetId, keyFrame)
    }
  }

  const selectedRow = rowForKey(selectedKey)
  const canRename =
    activeClip !== null &&
    clipNameDraft.trim().length > 0 &&
    clipNameDraft.trim() !== activeClip.name
  const playheadPct = (clampFrame(frame, endFrame) / Math.max(endFrame, 1)) * 100

  return (
    <section
      className="timeline-panel"
      aria-label="Animation timeline"
      data-animation-timeline=""
      data-active-clip-id={activeClip?.id ?? ''}
      data-animation-frame={frameLabel(frame)}
      data-animation-playing={playing ? 'true' : 'false'}
      data-animation-staged={staged ? 'true' : 'false'}
      data-animation-auto-key-state={autoKey ? 'true' : 'false'}
      data-animation-target-id={selectedNodeId ?? ''}
      data-animation-target-scale={
        selectedScale === null ? '' : formatScale(selectedScale)
      }
      data-animation-scale-key-state={scaleState}
      data-animation-key-count={keys.length}
      data-animation-loop-state={loopState}
      data-animation-loop-mismatch-count={
        loopClosure?.mismatches.length ?? 0
      }
      data-animation-vertex-snap-state={vertexSnapEnabled ? 'true' : 'false'}
      data-animation-row-count={rows.length}
      data-animation-selected-key-frame={selectedKey?.frame ?? ''}
      data-animation-selected-key-node-id={
        selectedKey?.targetKind === 'node' ? selectedKey.nodeId : ''
      }
      data-animation-selected-key-camera-id={
        selectedKey?.targetKind === 'camera' ? selectedKey.nodeId : ''
      }
      data-animation-selected-key-kind={selectedKey?.targetKind ?? ''}
      data-animation-camera-target-id={selectedCameraId ?? ''}
      data-animation-cut-count={clipCuts.length}
      data-animation-cut-frames={clipCuts.map((cut) => cut.frame).join(',')}
      data-animation-cut-camera-ids={clipCuts
        .map((cut) => cut.cameraId)
        .join(',')}
      data-animation-selected-cut-frame={selectedCut?.frame ?? ''}
      data-animation-selected-cut-camera-id={selectedCut?.cameraId ?? ''}
    >
      <div className="panel-section-heading">
        <h3>Timeline</h3>
        <span className="tool-readout" data-animation-target>
          {selectedNodeName === null ? 'No target' : selectedNodeName}
        </span>
      </div>

      <div className="timeline-clip-row">
        <label className="timeline-field">
          <span>Clip</span>
          <select
            value={activeClip?.id ?? ''}
            data-animation-clip-picker=""
            onChange={(event) => {
              if (event.target.value.length > 0) {
                onSelectClip(event.target.value)
              }
            }}
          >
            <option value="">
              {document.clips.length === 0 ? 'No clips' : 'Choose a clip'}
            </option>
            {document.clips.map((clip) => (
              <option key={clip.id} value={clip.id}>
                {clip.name}
              </option>
            ))}
          </select>
        </label>
        <input
          className="timeline-new-clip"
          aria-label="New clip name"
          placeholder="New clip"
          value={newClipName}
          data-animation-new-clip-name=""
          onChange={(event) => setNewClipName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              createClip()
            }
          }}
        />
        <button type="button" data-animation-create-clip="" onClick={createClip}>
          Add Clip
        </button>
      </div>

      <div className="timeline-clip-row timeline-clip-manage-row">
        <input
          className="timeline-clip-name-input"
          aria-label="Active clip name"
          value={clipNameDraft}
          data-animation-clip-name-input=""
          disabled={activeClip === null}
          onChange={(event) => setClipNameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              renameClip()
            }
          }}
        />
        <button
          type="button"
          data-animation-rename-clip=""
          disabled={!canRename}
          onClick={renameClip}
        >
          Rename Clip
        </button>
        <button
          type="button"
          data-animation-delete-clip=""
          disabled={activeClip === null}
          onClick={onDeleteClip}
        >
          Delete Clip
        </button>
      </div>

      <div className="timeline-transport" role="group" aria-label="Playback">
        <button
          type="button"
          data-animation-play=""
          aria-pressed={playing}
          disabled={activeClip === null}
          onClick={onTogglePlay}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <button
          type="button"
          data-animation-loop=""
          aria-pressed={activeClip?.loop ?? false}
          disabled={activeClip === null}
          onClick={onToggleLoop}
        >
          Loop
        </button>
        <button
          type="button"
          data-animation-auto-key=""
          aria-pressed={autoKey}
          title="When armed, a completed Move, Rotate or Resize drag writes one key at the current frame"
          onClick={() => onToggleAutoKey(!autoKey)}
        >
          Auto Key
        </button>
        <button
          type="button"
          data-animation-vertex-snap=""
          aria-pressed={vertexSnapEnabled}
          title="Round animated model vertices to a PS1-style screen grid while previewing the selected clip"
          onClick={onToggleVertexSnap}
        >
          Vertex Snap
        </button>
        <label className="timeline-field">
          <span>Frame</span>
          <input
            type="number"
            min={0}
            max={endFrame}
            step={1}
            aria-label="Current frame"
            data-animation-frame-input=""
            value={frameLabel(frame)}
            disabled={activeClip === null}
            onChange={(event) => {
              onScrub(clampFrame(Number(event.target.value), endFrame))
            }}
          />
        </label>
        <label className="timeline-field">
          <span>Length</span>
          <input
            type="number"
            min={1}
            step={1}
            aria-label="Clip length"
            data-animation-length-input=""
            value={lengthDraft}
            disabled={activeClip === null}
            onChange={(event) => setLengthDraft(event.target.value)}
            onBlur={commitLength}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitLength()
              }
            }}
          />
        </label>
      </div>

      <div className="timeline-scale-row">
        <span className="timeline-scale-label">Scale</span>
        <span className="timeline-scale-value" data-animation-scale-value="">
          {selectedScale === null ? '—' : formatScale(selectedScale)}
        </span>
        <span
          className="timeline-scale-state"
          data-animation-scale-state-label=""
        >
          {scaleKeyStateLabel(scaleState)}
        </span>
      </div>

      {loopOpen && loopClosure !== null && (
        <div
          className="timeline-loop-warning"
          role="status"
          aria-live="polite"
          data-animation-loop-warning=""
        >
          <span data-animation-loop-mismatches="">
            Loop seam open · {mismatchSummary(loopClosure.mismatches)}
          </span>
          <button
            type="button"
            data-animation-close-loop=""
            onClick={onCloseLoop}
          >
            Close Loop
          </button>
        </div>
      )}

      <div className="timeline-scroll">
        <input
          className="timeline-frame-range"
          type="range"
          min={0}
          max={Math.max(endFrame, 1)}
          step={1}
          aria-label="Scrub animation frame"
          data-animation-scrub=""
          value={clampFrame(frame, Math.max(endFrame, 1))}
          disabled={activeClip === null}
          onChange={(event) => onScrub(Number(event.target.value))}
        />
        <div
          className="timeline-grid"
          data-animation-rows=""
          data-animation-row-count={rows.length}
        >
          <div className="timeline-row timeline-ruler-row">
            <span className="timeline-row-spacer" aria-hidden="true">
              Target
            </span>
            <div className="timeline-ruler" aria-hidden="true">
              {ticks.map((tick) => (
                <span
                  key={tick}
                  className="timeline-tick"
                  style={{ left: `${(tick / Math.max(endFrame, 1)) * 100}%` }}
                >
                  {tick}
                </span>
              ))}
            </div>
          </div>
          <div className="timeline-rows">
            {rows.map((row) => {
              const targetKind = row.kind === 'camera' ? 'camera' : 'node'
              const targetId = row.kind === 'camera'
                ? row.cameraId ?? row.nodeId
                : row.nodeId
              const rowKey = rowTargetKey(targetKind, targetId)
              const rowSelected = row.kind === 'camera'
                ? selectedCameraId === targetId
                : selectedNodeId === row.nodeId
              return (
                <div
                  key={rowKey}
                  className="timeline-row"
                  data-animation-row-kind={row.kind}
                  data-animation-row-node-id={
                    row.kind === 'camera' ? '' : row.nodeId
                  }
                  data-animation-row-camera-id={
                    row.kind === 'camera' ? targetId : ''
                  }
                  data-animation-row-keyed={row.keyed ? 'true' : 'false'}
                  data-animation-row-depth={row.depth}
                >
                  <button
                    type="button"
                    className="timeline-row-label"
                    style={{ paddingLeft: `${4 + row.depth * 10}px` }}
                    aria-pressed={rowSelected}
                    aria-label={`Select ${row.name}`}
                    data-animation-row-label=""
                    data-animation-row-node-id={
                      row.kind === 'camera' ? '' : row.nodeId
                    }
                    data-animation-row-camera-id={
                      row.kind === 'camera' ? targetId : ''
                    }
                    onClick={() => {
                      if (row.kind === 'camera') {
                        onSelectCamera?.(targetId)
                      } else {
                        onSelectNode(row.nodeId)
                      }
                    }}
                  >
                    {row.name}
                  </button>
                  <div
                    className="timeline-key-row"
                    data-animation-key-row=""
                    data-animation-key-track=""
                    data-animation-row-node-id={
                      row.kind === 'camera' ? '' : row.nodeId
                    }
                    data-animation-row-camera-id={
                      row.kind === 'camera' ? targetId : ''
                    }
                    data-animation-key-frames={row.frames.join(',')}
                  >
                    {row.frames.map((keyFrame) => {
                      const isDragging =
                        dragRef.current?.targetKind === targetKind &&
                        dragRef.current?.nodeId === targetId &&
                        dragRef.current?.fromFrame === keyFrame &&
                        dragFrame !== null
                      const shownFrame = isDragging ? dragFrame : keyFrame
                      const isSelected =
                        selectedKey?.targetKind === targetKind &&
                        selectedKey?.nodeId === targetId &&
                        selectedKey?.frame === keyFrame
                      return (
                        <button
                          key={keyFrame}
                          type="button"
                          className={
                            isDragging
                              ? 'timeline-key timeline-key--dragging'
                              : 'timeline-key'
                          }
                          style={{
                            left: `${(shownFrame / Math.max(endFrame, 1)) * 100}%`,
                          }}
                          aria-label={`Key for ${row.name} at frame ${keyFrame}`}
                          aria-pressed={isSelected}
                          disabled={playing}
                          data-animation-key-frame={keyFrame}
                          data-animation-key-target-kind={targetKind}
                          data-animation-key-node-id={
                            row.kind === 'camera' ? '' : row.nodeId
                          }
                          data-animation-key-camera-id={
                            row.kind === 'camera' ? targetId : ''
                          }
                          onClick={() => {
                            if (suppressClickRef.current) {
                              suppressClickRef.current = false
                              return
                            }
                            selectKey(targetKind, targetId, keyFrame)
                          }}
                          onPointerDown={(event) => {
                            if (playing || activeClip === null) {
                              return
                            }
                            dragRef.current = {
                              targetKind,
                              nodeId: targetId,
                              fromFrame: keyFrame,
                            }
                            setDragFrame(keyFrame)
                            setSelectedKey({
                              targetKind,
                              nodeId: targetId,
                              frame: keyFrame,
                            })
                            setMoveTarget(String(keyFrame))
                            try {
                              event.currentTarget.setPointerCapture(
                                event.pointerId,
                              )
                            } catch {
                              // Pointer capture is a drag nicety; capture loss
                              // still leaves click/keyboard selection working.
                            }
                          }}
                          onPointerMove={handleKeyPointerMove}
                          onPointerUp={finishDrag}
                          onPointerCancel={() => {
                            dragRef.current = null
                            setDragFrame(null)
                          }}
                          onKeyDown={(event) =>
                            handleKeyDown(row, keyFrame, event)
                          }
                        />
                      )
                    })}
                  </div>
                </div>
              )
            })}
            {activeClip !== null && rows.length === 0 && (
              <p className="timeline-empty" data-animation-rows-empty="">
                No keyed targets · select a part or pivot, then Add Keyframe
              </p>
            )}
          </div>
          {activeClip !== null && (
            <div className="timeline-playhead-band" aria-hidden="true">
              <span
                className="timeline-playhead"
                style={{ left: `${playheadPct}%` }}
                data-animation-playhead=""
              />
            </div>
          )}
        </div>
      </div>

      {keyError !== null && (
        <p
          className="timeline-key-error"
          role="alert"
          data-animation-key-error=""
        >
          {keyError}
        </p>
      )}

      <div className="timeline-key-actions">
        <button
          type="button"
          data-animation-set-key=""
          disabled={
            activeClip === null ||
            selectedNodeId === null ||
            !selectedNodeEditable ||
            playing
          }
          onClick={onSetKey}
        >
          Add Keyframe
        </button>
        <button
          type="button"
          data-animation-set-camera-key=""
          disabled={
            activeClip === null ||
            selectedCameraId === null ||
            selectedCameraLocked ||
            playing ||
            onSetCameraKey === undefined
          }
          title={
            selectedCameraLocked
              ? 'Unlock the camera before keying its animation'
              : 'Key the selected saved camera pose at this frame'
          }
          onClick={() => onSetCameraKey?.()}
        >
          Add Camera Key
        </button>
        <button
          type="button"
          data-animation-delete-key=""
          disabled={selectedKey === null || playing}
          onClick={() => {
            if (selectedKey !== null) {
              deleteKey(
                selectedKey.targetKind,
                selectedKey.nodeId,
                selectedKey.frame,
              )
            }
          }}
        >
          Delete Key
        </button>
        <label className="timeline-field timeline-move-field">
          <span>Move to</span>
          <input
            type="number"
            min={0}
            max={endFrame}
            step={1}
            aria-label="Move key to frame"
            data-animation-move-target=""
            value={moveTarget}
            disabled={activeClip === null}
            onChange={(event) => setMoveTarget(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                moveSelectedKey()
              }
            }}
          />
        </label>
        <button
          type="button"
          data-animation-move-key=""
          disabled={selectedKey === null || playing}
          onClick={moveSelectedKey}
        >
          Move Key
        </button>
      </div>
      {applyTextureEdit && activeClip && (
        <TextureKeyLane pages={document.textures} clip={activeClip} frame={frame}
          disabled={playing || staged} apply={applyTextureEdit} scrub={onScrub} />
      )}
      {geometryReview}
      {activeClip && onEditMarker && (
        <details className="timeline-camera-cuts">
          <summary>Markers ({activeClip.markers?.length ?? 0})</summary>
          <form className="timeline-cut-track" onSubmit={(event) => {
            event.preventDefault()
            const name = String(new FormData(event.currentTarget).get('name') ?? '').trim()
            if (name) {
              onEditMarker(null, name, frame)
              event.currentTarget.reset()
            }
          }}>
            <input name="name" aria-label="New marker name" placeholder="Marker name" required disabled={playing} />
            <button disabled={playing}>Add at {frame}</button>
          </form>
          {activeClip.markers?.map((marker) => (
            <form key={JSON.stringify([activeClip.id, marker])} className="timeline-cut-track"
              onSubmit={(event) => {
                event.preventDefault()
                const fields = new FormData(event.currentTarget)
                onEditMarker(marker.id, String(fields.get('name')), Number(fields.get('frame')))
              }}>
              <button type="button" disabled={playing} onClick={() => onScrub(marker.frame)}>Go to {marker.frame}</button>
              <input aria-label="Marker name" name="name" defaultValue={marker.name} required disabled={playing} />
              <input aria-label="Marker frame" type="number" name="frame" defaultValue={marker.frame}
                min={0} max={activeClip.endFrame} required disabled={playing} />
              <button disabled={playing}>Update</button>
              <button type="button" disabled={playing} onClick={() => onEditMarker(marker.id, null, marker.frame)}>Remove</button>
            </form>
          ))}
        </details>
      )}
      {activeClip !== null && (
        <section
          className="timeline-camera-cuts"
          aria-label="Camera cut lane"
          data-animation-cut-lane=""
          data-animation-cut-count={clipCuts.length}
        >
          <div className="panel-section-heading">
            <h3>Camera Cuts</h3>
            <span className="tool-readout" data-animation-cut-summary="">
              {clipCuts.length === 0
                ? 'No cuts'
                : `${clipCuts.length} cut${clipCuts.length === 1 ? '' : 's'} · sequence`}
            </span>
          </div>
          <div
            className="timeline-cut-track"
            data-animation-cut-track=""
            data-animation-cut-frames={clipCuts.map((cut) => cut.frame).join(',')}
          >
            {clipCuts.map((cut) => {
              const camera = cameraOptions.find(
                (candidate) => candidate.id === cut.cameraId,
              )
              const label =
                camera?.name.trim().length
                  ? camera.name
                  : cut.cameraId
              const pct =
                (cut.frame / Math.max(endFrame, 1)) * 100
              return (
                <button
                  key={`${cut.frame}:${cut.cameraId}`}
                  type="button"
                  className={
                    selectedCutFrame === cut.frame
                      ? 'timeline-cut timeline-cut--selected'
                      : 'timeline-cut'
                  }
                  style={{ left: `${pct}%` }}
                  aria-label={`Camera cut to ${label} at frame ${cut.frame}`}
                  aria-pressed={selectedCutFrame === cut.frame}
                  data-animation-cut=""
                  data-animation-cut-frame={cut.frame}
                  data-animation-cut-camera-id={cut.cameraId}
                  onClick={() => {
                    setSelectedCutFrame(cut.frame)
                    setCutRetimeDraft(String(cut.frame))
                    setCutError(null)
                    onScrub(cut.frame)
                  }}
                >
                  {cut.frame}
                </button>
              )
            })}
          </div>
          <div className="timeline-cut-actions">
            <label className="timeline-field">
              <span>Cut frame</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                aria-label="Insert cut frame"
                data-animation-cut-frame-input=""
                value={cutFrameDraft}
                disabled={activeClip === null || playing}
                onChange={(event) => setCutFrameDraft(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>Camera</span>
              <select
                aria-label="Cut camera"
                data-animation-cut-camera=""
                value={effectiveCutCameraId}
                disabled={cameraOptions.length === 0 || playing}
                onChange={(event) => setCutCameraDraft(event.target.value)}
              >
                {cameraOptions.length === 0 && (
                  <option value="">No saved cameras</option>
                )}
                {cameraOptions.map((camera) => (
                  <option key={camera.id} value={camera.id}>
                    {camera.name.trim().length > 0 ? camera.name : camera.id}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              data-animation-insert-cut=""
              disabled={
                activeClip === null ||
                playing ||
                cameraOptions.length === 0 ||
                onInsertCameraCut === undefined
              }
              onClick={commitInsertCut}
            >
              Add Cut
            </button>
            <label className="timeline-field">
              <span>Retime to</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                aria-label="Retime selected cut frame"
                data-animation-cut-retime-input=""
                value={cutRetimeDraft}
                disabled={selectedCut === undefined || playing}
                onChange={(event) => setCutRetimeDraft(event.target.value)}
              />
            </label>
            <button
              type="button"
              data-animation-retime-cut=""
              disabled={
                selectedCut === undefined ||
                playing ||
                onRetimeCameraCut === undefined
              }
              onClick={commitRetimeCut}
            >
              Retime Cut
            </button>
            <button
              type="button"
              data-animation-remove-cut=""
              disabled={
                selectedCut === undefined ||
                playing ||
                onRemoveCameraCut === undefined ||
                (selectedCut.frame === 0 && clipCuts.length > 1)
              }
              onClick={commitRemoveCut}
            >
              Remove Cut
            </button>
          </div>
          {selectedCut !== undefined && (
            <p
              className="timeline-selected-cut"
              data-animation-selected-cut=""
              data-animation-selected-cut-frame={selectedCut.frame}
              data-animation-selected-cut-camera-id={selectedCut.cameraId}
            >
              Cut at frame {selectedCut.frame} · camera{' '}
              {selectedCut.cameraId}
            </p>
          )}
          {cutError !== null && (
            <p
              className="timeline-key-error"
              role="alert"
              data-animation-cut-error=""
            >
              {cutError}
            </p>
          )}
        </section>
      )}
      {selectedRow !== undefined && selectedKey !== null && (
        <p className="timeline-selected-key" data-animation-selected-key="">
          Key for {selectedRow.name} at frame {selectedKey.frame}
          {selectedRow.kind === 'camera' ? ' · camera lane' : ''}
          {selectedRow.frames.length > 1
            ? ` · ${selectedRow.frames.length} keys`
            : ''}
        </p>
      )}
      {selectedCameraId !== null && (
        <p className="timeline-selected-camera" data-animation-selected-camera="">
          Camera: {selectedCameraName ?? selectedCameraId}
          {selectedCameraLocked ? ' · locked' : ''}
        </p>
      )}

      {activeClip !== null && selectedCameraId !== null && (
        <section
          className="timeline-camera-motion"
          data-camera-preset-panel=""
          aria-label="Camera motion preset"
        >
          <div className="panel-section-heading">
            <h3>Camera Move</h3>
            <span className="tool-readout" data-camera-preset-summary="">
              {cameraMotionPresetLabel(presetKind)}
            </span>
          </div>
          <div className="timeline-camera-motion-grid">
            <label className="timeline-field">
              <span>Preset</span>
              <select
                data-camera-preset-kind=""
                value={presetKind}
                onChange={(event) => {
                  const next = event.target.value as CameraMotionPresetKind
                  setPresetKind(next)
                  setPresetAxis(defaultCameraMotionAxis(next))
                  setPresetConfirmKey(null)
                }}
              >
                {CAMERA_MOTION_PRESET_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {cameraMotionPresetLabel(kind)}
                  </option>
                ))}
              </select>
            </label>
            <label className="timeline-field">
              <span>Start</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-preset-start=""
                value={presetStart}
                onChange={(event) => setPresetStart(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>End</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-preset-end=""
                value={presetEnd}
                onChange={(event) => setPresetEnd(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>{presetKind === 'orbit' || presetKind === 'drift' ? 'Radius' : 'Distance'}</span>
              <input
                type="number"
                min={0}
                step={0.1}
                data-camera-preset-amplitude=""
                value={presetAmplitude}
                onChange={(event) => setPresetAmplitude(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>Axis</span>
              <select
                data-camera-preset-axis=""
                value={presetAxis}
                onChange={(event) =>
                  setPresetAxis(event.target.value as CameraMotionAxis)
                }
              >
                {(presetPeriodic
                  ? (['x', 'y', 'z'] as const)
                  : (['forward', 'right', 'x', 'y', 'z'] as const)
                ).map((axis) => (
                  <option key={axis} value={axis}>
                    {cameraAxisLabel(axis)}
                  </option>
                ))}
              </select>
            </label>
            {presetPeriodic && (
              <label className="timeline-field">
                <span>Sweep°</span>
                <input
                  type="number"
                  step={15}
                  data-camera-preset-sweep=""
                  value={presetSweep}
                  onChange={(event) => setPresetSweep(event.target.value)}
                />
              </label>
            )}
            <label className="timeline-field">
              <span>Easing</span>
              <select
                data-camera-preset-easing=""
                value={presetEasing}
                onChange={(event) =>
                  setPresetEasing(event.target.value as CameraKeyEasing)
                }
              >
                <option value="linear">Linear</option>
                <option value="eased">Eased</option>
              </select>
            </label>
            <label className="timeline-field">
              <span>Pivot X</span>
              <input
                type="number"
                step={0.1}
                placeholder={
                  presetCamera === undefined
                    ? ''
                    : String(presetCamera.target.x)
                }
                data-camera-preset-pivot-x=""
                value={presetPivotX}
                onChange={(event) => setPresetPivotX(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>Pivot Y</span>
              <input
                type="number"
                step={0.1}
                placeholder={
                  presetCamera === undefined
                    ? ''
                    : String(presetCamera.target.y)
                }
                data-camera-preset-pivot-y=""
                value={presetPivotY}
                onChange={(event) => setPresetPivotY(event.target.value)}
              />
            </label>
            <label className="timeline-field">
              <span>Pivot Z</span>
              <input
                type="number"
                step={0.1}
                placeholder={
                  presetCamera === undefined
                    ? ''
                    : String(presetCamera.target.z)
                }
                data-camera-preset-pivot-z=""
                value={presetPivotZ}
                onChange={(event) => setPresetPivotZ(event.target.value)}
              />
            </label>
            <label className="timeline-field timeline-camera-motion-loop">
              <input
                type="checkbox"
                data-camera-preset-loop=""
                checked={presetPeriodic && presetLoop}
                disabled={!presetPeriodic}
                onChange={(event) => setPresetLoop(event.target.checked)}
              />
              <span>Loop intent</span>
            </label>
          </div>

          {presetPreview.error !== null && (
            <p
              className="timeline-key-error"
              role="alert"
              data-camera-preset-error=""
            >
              {presetPreview.error}
            </p>
          )}

          {presetPlan !== null && (
            <div
              className="timeline-camera-motion-preview"
              data-camera-preset-preview=""
              data-camera-preset-key-count={presetPlan.keys.length}
              data-camera-preset-key-frames={presetPlan.keyFrames.join(',')}
              data-camera-preset-range={`${presetPlan.range.startFrame}-${presetPlan.range.endFrame}`}
              data-camera-preset-conflicts={presetPlan.replacement.conflicts.join(',')}
              data-camera-preset-preserved={presetPlan.replacement.preservedFrames.join(',')}
              data-camera-preset-closure={
                presetPlan.closure.closed ? 'closed' : 'open'
              }
              data-camera-preset-duration={presetPlan.durationSeconds.toFixed(2)}
              data-camera-preset-max-rotation-step={
                presetPlan.closure.maxRotationStepDegrees.toFixed(2)
              }
            >
              <p className="timeline-camera-motion-line">
                Preview: {presetPlan.keys.length} editable key
                {presetPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                {presetPlan.keyFrames.join(', ')}
              </p>
              <p className="timeline-camera-motion-line">
                {presetPlan.durationFrames} frames ·{' '}
                {presetPlan.durationSeconds.toFixed(2)} s ·{' '}
                {cameraMotionPresetLabel(presetPlan.kind)} ·{' '}
                {cameraAxisLabel(presetPlan.axis)} ·{' '}
                {presetPlan.amplitude.toFixed(2)} m
              </p>
              <p className="timeline-camera-motion-line">
                Pivot ({presetPlan.pivot.x.toFixed(3)},{' '}
                {presetPlan.pivot.y.toFixed(3)},{' '}
                {presetPlan.pivot.z.toFixed(3)}) · sweep{' '}
                {presetPlan.sweepDegrees.toFixed(1)}° · easing{' '}
                {presetPlan.easing} ·{' '}
                {presetPlan.closure.closed ? 'closed loop' : 'open path'}
              </p>
              <p className="timeline-camera-motion-line">
                Replace range {presetPlan.range.startFrame}–
                {presetPlan.range.endFrame} · max arc{' '}
                {presetPlan.closure.maxRotationStepDegrees.toFixed(1)}° · max gap{' '}
                {presetPlan.closure.maxFrameStep} frame
                {presetPlan.closure.maxFrameStep === 1 ? '' : 's'}
              </p>
              {presetPlan.replacement.conflicts.length > 0 ? (
                <p
                  className="timeline-camera-motion-conflict"
                  data-camera-preset-conflict-text=""
                >
                  Key conflict: replaces existing camera key
                  {presetPlan.replacement.conflicts.length === 1 ? '' : 's'} at
                  frames {presetPlan.replacement.conflicts.join(', ')} · keeps
                  outside frames{' '}
                  {presetPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : presetPlan.replacement.preservedFrames.join(', ')}
                </p>
              ) : (
                <p className="timeline-camera-motion-line" data-camera-preset-conflict-text="">
                  No key conflicts · keeps outside frames{' '}
                  {presetPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : presetPlan.replacement.preservedFrames.join(', ')}
                </p>
              )}
              {presetPlan.replacement.requiresConfirmation && (
                <label className="timeline-field timeline-camera-motion-confirm">
                  <input
                    type="checkbox"
                    data-camera-preset-confirm-replacement=""
                    checked={presetConfirmed}
                    onChange={(event) =>
                      setPresetConfirmKey(
                        event.target.checked ? presetConflictKey : null,
                      )
                    }
                  />
                  <span>
                    Confirm replacing {presetPlan.replacement.conflicts.length}{' '}
                    key
                    {presetPlan.replacement.conflicts.length === 1 ? '' : 's'}{' '}
                    in range
                  </span>
                </label>
              )}
            </div>
          )}

          <button
            type="button"
            data-camera-preset-apply=""
            disabled={
              presetPlan === null
              || presetPreview.error !== null
              || presetPreview.request === null
              || playing
              || onApplyCameraPreset === undefined
              || (presetPlan.replacement.requiresConfirmation
                && !presetConfirmed)
            }
            title={
              presetPlan?.replacement.requiresConfirmation === true
                ? 'Confirm the replacement range before applying'
                : 'Apply the previewed camera move as one undoable edit'
            }
            onClick={() => {
              if (
                presetPlan === null
                || presetPreview.request === null
                || selectedCameraId === null
              ) {
                return
              }
              onApplyCameraPreset?.(
                selectedCameraId,
                presetPreview.request,
                { confirmReplace: presetPlan.replacement.requiresConfirmation },
              )
            }}
          >
            Apply Camera Move
          </button>
        </section>
      )}

      {activeClip !== null && selectedCameraId !== null && (
        <section
          className="timeline-camera-motion timeline-camera-follow"
          data-camera-follow-panel=""
          aria-label="Camera follow preset"
        >
          <div className="panel-section-heading">
            <h3>Camera Follow</h3>
            <span className="tool-readout" data-camera-follow-summary="">
              Follow
            </span>
          </div>
          <div className="timeline-camera-motion-grid">
            <label className="timeline-field">
              <span>Ride node</span>
              <select
                data-camera-follow-ride-node=""
                value={followRideNodeId}
                onChange={(event) => {
                  setFollowRideNodeId(event.target.value)
                  setFollowConfirmKey(null)
                }}
              >
                <option value="">Select node</option>
                {followNodes.map((node) => (
                  <option key={`ride-${node.id}`} value={node.id}>
                    {node.name} ({node.kind})
                  </option>
                ))}
              </select>
            </label>
            <label className="timeline-field">
              <span>Aim node</span>
              <select
                data-camera-follow-aim-node=""
                value={followAimNodeId}
                onChange={(event) => {
                  setFollowAimNodeId(event.target.value)
                  setFollowConfirmKey(null)
                }}
              >
                <option value="">Ride node center</option>
                {followNodes.map((node) => (
                  <option key={`aim-${node.id}`} value={node.id}>
                    {node.name} ({node.kind})
                  </option>
                ))}
              </select>
            </label>
            <label className="timeline-field">
              <span>Start</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-follow-start=""
                value={followStart}
                onChange={(event) => {
                  setFollowStart(event.target.value)
                  setFollowConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>End</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-follow-end=""
                value={followEnd}
                onChange={(event) => {
                  setFollowEnd(event.target.value)
                  setFollowConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>Ride space</span>
              <select
                data-camera-follow-ride-space=""
                value={followRideSpace}
                onChange={(event) =>
                  setFollowRideSpace(
                    event.target.value === 'world' ? 'world' : 'local',
                  )
                }
              >
                <option value="local">Local</option>
                <option value="world">World</option>
              </select>
            </label>
            {(
              [
                ['Ride X', 'camera-follow-ride-x', followRideX, setFollowRideX],
                ['Ride Y', 'camera-follow-ride-y', followRideY, setFollowRideY],
                ['Ride Z', 'camera-follow-ride-z', followRideZ, setFollowRideZ],
              ] as const
            ).map(([label, attr, value, setter]) => (
              <label key={attr} className="timeline-field">
                <span>{label}</span>
                <input
                  type="number"
                  step={0.1}
                  placeholder="blank preserves pose"
                  {...{ [`data-${attr}`]: '' }}
                  value={value}
                  onChange={(event) => {
                    setter(event.target.value)
                    setFollowConfirmKey(null)
                  }}
                />
              </label>
            ))}
            <label className="timeline-field">
              <span>Aim space</span>
              <select
                data-camera-follow-aim-space=""
                value={followAimSpace}
                disabled={followAimNodeId.trim().length === 0}
                onChange={(event) =>
                  setFollowAimSpace(
                    event.target.value === 'world' ? 'world' : 'local',
                  )
                }
              >
                <option value="local">Local</option>
                <option value="world">World</option>
              </select>
            </label>
            {(
              [
                ['Aim X', 'camera-follow-aim-x', followAimX, setFollowAimX],
                ['Aim Y', 'camera-follow-aim-y', followAimY, setFollowAimY],
                ['Aim Z', 'camera-follow-aim-z', followAimZ, setFollowAimZ],
              ] as const
            ).map(([label, attr, value, setter]) => (
              <label key={attr} className="timeline-field">
                <span>{label}</span>
                <input
                  type="number"
                  step={0.1}
                  placeholder="blank preserves pose"
                  {...{ [`data-${attr}`]: '' }}
                  value={value}
                  disabled={followAimNodeId.trim().length === 0}
                  onChange={(event) => {
                    setter(event.target.value)
                    setFollowConfirmKey(null)
                  }}
                />
              </label>
            ))}
            <label className="timeline-field">
              <span>Roll°</span>
              <input
                type="number"
                step={5}
                data-camera-follow-roll=""
                value={followRoll}
                onChange={(event) => {
                  setFollowRoll(event.target.value)
                  setFollowConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>Easing</span>
              <select
                data-camera-follow-easing=""
                value={followEasing}
                onChange={(event) =>
                  setFollowEasing(event.target.value as CameraKeyEasing)
                }
              >
                <option value="linear">Linear</option>
                <option value="eased">Eased</option>
              </select>
            </label>
          </div>

          {followPreview.error !== null && (
            <p
              className="timeline-key-error"
              role="alert"
              data-camera-follow-error=""
            >
              {followPreview.error}
            </p>
          )}

          {followPlan !== null && (
            <div
              className="timeline-camera-motion-preview"
              data-camera-follow-preview=""
              data-camera-follow-key-count={followPlan.keys.length}
              data-camera-follow-key-frames={followPlan.keyFrames.join(',')}
              data-camera-follow-range={`${followPlan.range.startFrame}-${followPlan.range.endFrame}`}
              data-camera-follow-conflicts={followPlan.replacement.conflicts.join(',')}
              data-camera-follow-preserved={followPlan.replacement.preservedFrames.join(',')}
              data-camera-follow-duration={followPlan.durationSeconds.toFixed(2)}
              data-camera-follow-distance={followPlan.distance.toFixed(3)}
              data-camera-follow-ride-node={followPlan.attachmentNodeId}
              data-camera-follow-aim-node={followPlan.aimNodeId}
              data-camera-follow-max-rotation-step={
                followPlan.closure.maxRotationStepDegrees.toFixed(2)
              }
            >
              <p className="timeline-camera-motion-line">
                Preview: {followPlan.keys.length} editable key
                {followPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                {followPlan.keyFrames.join(', ')}
              </p>
              <p className="timeline-camera-motion-line">
                {followPlan.durationFrames} frames ·{' '}
                {followPlan.durationSeconds.toFixed(2)} s · Follow · ride{' '}
                {followPlan.attachmentNodeId} → aim {followPlan.aimNodeId} ·{' '}
                {followPlan.distance.toFixed(2)} m
              </p>
              <p className="timeline-camera-motion-line">
                Target ({followPlan.target.x.toFixed(3)},{' '}
                {followPlan.target.y.toFixed(3)},{' '}
                {followPlan.target.z.toFixed(3)}) · ride offset (
                {followPlan.attachmentOffset.x.toFixed(3)},{' '}
                {followPlan.attachmentOffset.y.toFixed(3)},{' '}
                {followPlan.attachmentOffset.z.toFixed(3)}) · aim offset (
                {followPlan.aimOffset.x.toFixed(3)},{' '}
                {followPlan.aimOffset.y.toFixed(3)},{' '}
                {followPlan.aimOffset.z.toFixed(3)}) · roll{' '}
                {followPlan.rollDegrees.toFixed(1)}°
              </p>
              <p className="timeline-camera-motion-line">
                Replace range {followPlan.range.startFrame}–
                {followPlan.range.endFrame} · max arc{' '}
                {followPlan.closure.maxRotationStepDegrees.toFixed(1)}° · max
                gap {followPlan.closure.maxFrameStep} frame
                {followPlan.closure.maxFrameStep === 1 ? '' : 's'}
              </p>
              {followPlan.replacement.conflicts.length > 0 ? (
                <p
                  className="timeline-camera-motion-conflict"
                  data-camera-follow-conflict-text=""
                >
                  Key conflict: replaces existing camera key
                  {followPlan.replacement.conflicts.length === 1 ? '' : 's'} at
                  frames {followPlan.replacement.conflicts.join(', ')} · keeps
                  outside frames{' '}
                  {followPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : followPlan.replacement.preservedFrames.join(', ')}
                </p>
              ) : (
                <p
                  className="timeline-camera-motion-line"
                  data-camera-follow-conflict-text=""
                >
                  No key conflicts · keeps outside frames{' '}
                  {followPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : followPlan.replacement.preservedFrames.join(', ')}
                </p>
              )}
              {followPlan.replacement.requiresConfirmation && (
                <label className="timeline-field timeline-camera-motion-confirm">
                  <input
                    type="checkbox"
                    data-camera-follow-confirm-replacement=""
                    checked={followConfirmed}
                    onChange={(event) =>
                      setFollowConfirmKey(
                        event.target.checked ? followConflictKey : null,
                      )
                    }
                  />
                  <span>
                    Confirm replacing {followPlan.replacement.conflicts.length}{' '}
                    key
                    {followPlan.replacement.conflicts.length === 1 ? '' : 's'}{' '}
                    in range
                  </span>
                </label>
              )}
            </div>
          )}

          <button
            type="button"
            data-camera-follow-apply=""
            disabled={
              followPlan === null
              || followPreview.error !== null
              || followPreview.request === null
              || playing
              || onApplyCameraFollow === undefined
              || (followPlan.replacement.requiresConfirmation
                && !followConfirmed)
            }
            title={
              followPlan?.replacement.requiresConfirmation === true
                ? 'Confirm the replacement range before applying'
                : 'Apply the previewed follow move as one undoable edit'
            }
            onClick={() => {
              if (
                followPlan === null
                || followPreview.request === null
                || selectedCameraId === null
              ) {
                return
              }
              onApplyCameraFollow?.(
                selectedCameraId,
                followPreview.request,
                { confirmReplace: followPlan.replacement.requiresConfirmation },
              )
            }}
          >
            Apply Camera Follow
          </button>
        </section>
      )}

      {activeClip !== null && selectedCameraId !== null && (
        <section
          className="timeline-camera-motion timeline-camera-flythrough"
          data-camera-flythrough-panel=""
          aria-label="Camera flythrough path"
        >
          <div className="panel-section-heading">
            <h3>Flythrough Path</h3>
            <span className="tool-readout" data-camera-flythrough-summary="">
              {cameraPathPoints.length} point
              {cameraPathPoints.length === 1 ? '' : 's'} ·{' '}
              {cameraPathClosed ? 'closed' : 'open'}
            </span>
          </div>
          <div className="timeline-camera-motion-grid">
            <label className="timeline-field timeline-camera-motion-loop">
              <input
                type="checkbox"
                data-camera-path-editing=""
                checked={cameraPathEditing}
                onChange={() => onToggleCameraPathEditing?.()}
              />
              <span>Path preview</span>
            </label>
            <label className="timeline-field">
              <span>Start</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-flythrough-start=""
                value={pathStart}
                onChange={(event) => {
                  setPathStart(event.target.value)
                  setPathConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>End</span>
              <input
                type="number"
                min={0}
                max={endFrame}
                step={1}
                data-camera-flythrough-end=""
                value={pathEnd}
                onChange={(event) => {
                  setPathEnd(event.target.value)
                  setPathConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>Max gap</span>
              <input
                type="number"
                min={1}
                step={1}
                data-camera-flythrough-max-gap=""
                value={pathMaxGap}
                onChange={(event) => {
                  setPathMaxGap(event.target.value)
                  setPathConfirmKey(null)
                }}
              />
            </label>
            <label className="timeline-field">
              <span>Easing</span>
              <select
                data-camera-flythrough-easing=""
                value={pathEasing}
                onChange={(event) =>
                  setPathEasing(event.target.value as CameraKeyEasing)
                }
              >
                <option value="linear">Linear</option>
                <option value="eased">Eased</option>
              </select>
            </label>
            <label className="timeline-field timeline-camera-motion-loop">
              <input
                type="checkbox"
                data-camera-path-closed=""
                checked={cameraPathClosed}
                onChange={(event) => {
                  onCameraPathClosedChange?.(event.target.checked)
                  setPathConfirmKey(null)
                }}
              />
              <span>Closed</span>
            </label>
            {(
              [
                ['Aim X', 'camera-flythrough-target-x', pathTargetX, setPathTargetX],
                ['Aim Y', 'camera-flythrough-target-y', pathTargetY, setPathTargetY],
                ['Aim Z', 'camera-flythrough-target-z', pathTargetZ, setPathTargetZ],
              ] as const
            ).map(([label, attr, value, setter]) => (
              <label key={attr} className="timeline-field">
                <span>{label}</span>
                <input
                  type="number"
                  step={0.1}
                  placeholder="blank looks along path"
                  {...{ [`data-${attr}`]: '' }}
                  value={value}
                  onChange={(event) => {
                    setter(event.target.value)
                    setPathConfirmKey(null)
                  }}
                />
              </label>
            ))}
          </div>
          <div className="timeline-camera-motion-grid">
            <button
              type="button"
              data-camera-path-add-point=""
              disabled={cameraPathPoints.length >= 32}
              onClick={() => onCameraPathAddPoint?.()}
            >
              Add Point
            </button>
            <button
              type="button"
              data-camera-path-remove-point=""
              disabled={
                cameraPathSelectedIndex === null
                || cameraPathPoints.length <= (cameraPathClosed ? 3 : 2)
              }
              onClick={() => {
                if (cameraPathSelectedIndex !== null) {
                  onCameraPathRemovePoint?.(cameraPathSelectedIndex)
                }
              }}
            >
              Remove Selected
            </button>
            <button
              type="button"
              data-camera-path-reset=""
              onClick={() => onCameraPathReset?.()}
            >
              Reset Path
            </button>
          </div>
          {cameraPathPoints.length > 0 && (
            <div className="timeline-camera-motion-grid" data-camera-path-points="">
              {cameraPathPoints.map((_point, index) => (
                <button
                  key={index}
                  type="button"
                  data-camera-path-select={String(index)}
                  aria-pressed={
                    cameraPathSelectedIndex === index ? 'true' : 'false'
                  }
                  onClick={() => onCameraPathSelectPoint?.(index)}
                >
                  Point {index + 1}
                </button>
              ))}
            </div>
          )}
          {cameraPathSelectedIndex !== null
            && cameraPathPoints[cameraPathSelectedIndex] !== undefined && (
              <p
                className="timeline-camera-motion-line"
                data-camera-path-selected-coordinates=""
              >
                Selected point {cameraPathSelectedIndex + 1}: (
                {cameraPathPoints[cameraPathSelectedIndex].x.toFixed(3)},{' '}
                {cameraPathPoints[cameraPathSelectedIndex].y.toFixed(3)},{' '}
                {cameraPathPoints[cameraPathSelectedIndex].z.toFixed(3)}) · drag
                its handle in the viewport
              </p>
            )}

          {flythroughPreview.error !== null && (
            <p
              className="timeline-key-error"
              role="alert"
              data-camera-flythrough-error=""
            >
              {flythroughPreview.error}
            </p>
          )}

          {flythroughPlan !== null && (
            <div
              className="timeline-camera-motion-preview"
              data-camera-flythrough-preview=""
              data-camera-flythrough-key-count={flythroughPlan.keys.length}
              data-camera-flythrough-key-frames={flythroughPlan.keyFrames.join(',')}
              data-camera-flythrough-range={`${flythroughPlan.range.startFrame}-${flythroughPlan.range.endFrame}`}
              data-camera-flythrough-conflicts={flythroughPlan.replacement.conflicts.join(',')}
              data-camera-flythrough-preserved={flythroughPlan.replacement.preservedFrames.join(',')}
              data-camera-flythrough-closure={
                flythroughPlan.closure.closed ? 'closed' : 'open'
              }
              data-camera-flythrough-duration={flythroughPlan.durationSeconds.toFixed(2)}
              data-camera-flythrough-arc-length={flythroughPlan.arcLength.toFixed(3)}
              data-camera-flythrough-points={flythroughPlan.points.length}
              data-camera-flythrough-closed={flythroughPlan.closed ? 'true' : 'false'}
              data-camera-flythrough-look-mode={flythroughPlan.lookMode}
              data-camera-flythrough-max-rotation-step={
                flythroughPlan.closure.maxRotationStepDegrees.toFixed(2)
              }
            >
              <p className="timeline-camera-motion-line">
                Preview: {flythroughPlan.keys.length} editable key
                {flythroughPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                {flythroughPlan.keyFrames.join(', ')}
              </p>
              <p className="timeline-camera-motion-line">
                {flythroughPlan.durationFrames} frames ·{' '}
                {flythroughPlan.durationSeconds.toFixed(2)} s · Flythrough ·{' '}
                {flythroughPlan.points.length} control points ·{' '}
                {flythroughPlan.arcLength.toFixed(2)} m ·{' '}
                {flythroughPlan.closed ? 'closed loop' : 'open path'}
              </p>
              <p className="timeline-camera-motion-line">
                Aim: {flythroughPlan.lookMode === 'target'
                  ? `target (${flythroughPlan.target!.x.toFixed(3)}, ${flythroughPlan.target!.y.toFixed(3)}, ${flythroughPlan.target!.z.toFixed(3)})`
                  : 'path tangent'} · focus{' '}
                {flythroughPlan.focusDistance.toFixed(2)} m · easing{' '}
                {flythroughPlan.easing}
              </p>
              <p className="timeline-camera-motion-line">
                Replace range {flythroughPlan.range.startFrame}–
                {flythroughPlan.range.endFrame} · max arc{' '}
                {flythroughPlan.closure.maxRotationStepDegrees.toFixed(1)}° ·
                max gap {flythroughPlan.closure.maxFrameStep} frame
                {flythroughPlan.closure.maxFrameStep === 1 ? '' : 's'}
              </p>
              {flythroughPlan.replacement.conflicts.length > 0 ? (
                <p
                  className="timeline-camera-motion-conflict"
                  data-camera-flythrough-conflict-text=""
                >
                  Key conflict: replaces existing camera key
                  {flythroughPlan.replacement.conflicts.length === 1
                    ? ''
                    : 's'}{' '}
                  at frames {flythroughPlan.replacement.conflicts.join(', ')} ·
                  keeps outside frames{' '}
                  {flythroughPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : flythroughPlan.replacement.preservedFrames.join(', ')}
                </p>
              ) : (
                <p
                  className="timeline-camera-motion-line"
                  data-camera-flythrough-conflict-text=""
                >
                  No key conflicts · keeps outside frames{' '}
                  {flythroughPlan.replacement.preservedFrames.length === 0
                    ? 'none'
                    : flythroughPlan.replacement.preservedFrames.join(', ')}
                </p>
              )}
              {flythroughPlan.replacement.requiresConfirmation && (
                <label className="timeline-field timeline-camera-motion-confirm">
                  <input
                    type="checkbox"
                    data-camera-flythrough-confirm-replacement=""
                    checked={flythroughConfirmed}
                    onChange={(event) =>
                      setPathConfirmKey(
                        event.target.checked ? flythroughConflictKey : null,
                      )
                    }
                  />
                  <span>
                    Confirm replacing{' '}
                    {flythroughPlan.replacement.conflicts.length} key
                    {flythroughPlan.replacement.conflicts.length === 1
                      ? ''
                      : 's'}{' '}
                    in range
                  </span>
                </label>
              )}
            </div>
          )}

          <button
            type="button"
            data-camera-flythrough-apply=""
            disabled={
              flythroughPlan === null
              || flythroughPreview.error !== null
              || flythroughPreview.request === null
              || playing
              || onApplyCameraFlythrough === undefined
              || (flythroughPlan.replacement.requiresConfirmation
                && !flythroughConfirmed)
            }
            title={
              flythroughPlan?.replacement.requiresConfirmation === true
                ? 'Confirm the replacement range before applying'
                : 'Bake the previewed flythrough path as one undoable edit'
            }
            onClick={() => {
              if (
                flythroughPlan === null
                || flythroughPreview.request === null
                || selectedCameraId === null
              ) {
                return
              }
              onApplyCameraFlythrough?.(
                selectedCameraId,
                flythroughPreview.request,
                {
                  confirmReplace:
                    flythroughPlan.replacement.requiresConfirmation,
                },
              )
            }}
          >
            Apply Flythrough Path
          </button>
        </section>
      )}

      <p className="timeline-hint" data-animation-hint="">
        {activeClip === null
          ? 'Add a clip to start. Keys save the selected part or pivot at the current frame.'
          : staged
            ? 'Pose staged in memory · Add Keyframe saves it · scrubbing discards it'
            : autoKey
              ? selectedNodeId === null
                ? 'Auto Key armed · select a part or pivot to key completed drags.'
                : 'Auto Key armed · a completed drag writes one key at this frame.'
              : selectedNodeId === null
                ? 'Select a part or pivot in Parts, then move it and Add Keyframe.'
                : 'Move, rotate or resize the selected target, then Add Keyframe at this frame.'}
      </p>
    </section>
  )
}
