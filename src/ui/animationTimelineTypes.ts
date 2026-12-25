import type { ReactNode } from 'react'
import type { AnimationClip } from '../editor/animationTypes'
import type { ProjectDocument, Vec3 } from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import type {
  CameraMotionPresetRequest,
} from '../editor/cameraMotionPresets'
import type { AnimationWorkspaceController } from './animationWorkspace'
import type {
  CameraFollowPresetRequest,
  CameraSplineFlythroughRequest,
} from '../editor/cameraFlythroughs'
import type { PoseClipboardEntry } from '../editor/poseClipboardTrial'
import type { MotionPresetPlan } from '../editor/motionPresetTrial'
import type { EditCommand } from '../scripting/editDsl'

export interface AnimationTimelineProps {
  document: ProjectDocument
  activeClip: AnimationClip | null
  selectedNodeId: string | null
  selectedNodeName: string | null
  /** Current model selection offered as the default repeat-track scope. */
  repeatSelectedNodeIds?: readonly string[]
  /** Commit a preflighted native repeat as one editor transaction. */
  onRepeatNodeTracks?: (sourceClipId: string, targetName: string, cycles: number, nodeIds: readonly string[]) => string | null
  /** Whether the selected node can be transformed (editable) right now. */
  selectedNodeEditable: boolean
  /**
   * X17: per-node editability for motion-preset targets resolved from a
   * selected key (whose node may differ from `selectedNodeId`). When
   * provided, the preset preview gate consults it for the trial target;
   * when absent, a trial target other than the selected node is refused.
   */
  nodeEditable?: (nodeId: string) => boolean
  /** Current sampled or staged scale of the selected target, when available. */
  selectedScale: Vec3 | null
  frame: number
  playing: boolean
  staged: boolean
  /** Session-only Auto Key switch; visibly armed while a completed drag keys. */
  autoKey: boolean
  /**
   * F2: optional live workspace. When wired (App shell), the transport
   * frame input, scale readout, track playhead/scrub and panel
   * `data-animation-frame` subscribe to the full snapshot directly so the
   * shell renders only structural changes. `frame`/`playing` props remain
   * the structural fallback (tests, static renders) and are rewired fresh
   * on every structural publish (pause, scrub, clip switch).
   */
  animationWorkspace?: AnimationWorkspaceController
  onToggleAutoKey: (enabled: boolean) => void
  onCreateClip: (name: string) => void
  applyTextureEdit?: (edit: DocumentEdit) => void
  /**
   * M05: commit one whole-clip replacement (shot split/rename/reorder,
   * grouped key move, remap apply) as a single session edit — one undo
   * step. When omitted, the controller falls back to `applyTextureEdit`,
   * the generic `DocumentEdit` applier the shell already wires.
   */
  applyClipEdit?: (edit: DocumentEdit) => void
  geometryReview?: ReactNode
  onEditMarker?: (id: string | null, name: string | null, frame: number) => void
  onRenameClip: (name: string) => void
  onDeleteClip: () => void
  onSelectClip: (clipId: string) => void
  onSelectNode: (nodeId: string) => void
  onScrub: (frame: number) => void
  onTogglePlay: () => void
  onToggleLoop: () => void
  onCloseLoop: () => void
  /** X15 trial: commit a pose-clipboard paste as one session edit; return a refusal reason or null. */
  onPastePoseClipboard?: (clipId: string, frame: number, entries: readonly PoseClipboardEntry[]) => string | null
  /** X15 trial: close selected node tracks over a range; return a refusal reason or null. */
  onCloseRangeLoop?: (clipId: string, nodeIds: readonly string[], start: number, end: number) => string | null
  /**
   * X17 trial: commit a previewed motion preset as one session edit.
   * `confirmReplace` is true only after the previewed collisions were
   * explicitly acknowledged. Returns a refusal reason or null. Presets
   * write keys directly regardless of Auto Key.
   */
  onApplyMotionPreset?: (plan: MotionPresetPlan, options: { confirmReplace: boolean }) => string | null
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
  /** Dispatch 1.17 catalog commands (route-to-keys bake) as one host undo step. */
  onRouteCatalogEdit?: (
    commands: readonly EditCommand[],
    label: string,
  ) => void
}
