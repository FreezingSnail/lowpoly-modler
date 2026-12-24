/**
 * Animate-mode Rig / Pose pane.
 *
 * The parts tree stays visible beside this panel so a beginner can select a
 * part or shared pivot group. Animate has two explicit editing submodes:
 * Pose owns animation transforms, reusable poses, target previews and
 * explicit key/bake actions; Rig owns pivot creation/set-pivot, attachment,
 * detachment, geometry parenting and shared-rig/rest changes. Both sets of
 * controls stay visible with disabled/aria states and user-facing reasons so
 * an unavailable action is never silently missing or accidentally invoked.
 */

import type { NodeRecord, ProjectDocument } from '../editor/document'
import { useId, useState, type ReactNode } from 'react'
import {
  evaluateSharedRigCompatibility,
  isSkeletalSharedRig,
  sharedRigBindingNameForLabel,
  validateSharedRigSlots,
  type SharedRigSlot,
} from '../editor/sharedRig'
import {
  planSkeletalConversion,
  skeletalExportBlockReason,
  type SkeletalConversionPlan,
} from '../editor/skeletalRig'
import {
  buildRigRestGuide,
  decodeRigProjectSource,
  isRigReferencePart,
  previewRigProject,
  rigProjectSourceSummary,
  type CreateRigProjectOptions,
} from '../editor/rigProject'
import { decodeProjectArchive } from '../storage/projectArchive'
import { savedPoses } from '../editor/poseLibrary'
import {
  compatibleSavedPoses,
  deriveCounterpartPairs,
  sharedRigSetupHelp,
} from '../editor/poseTrial'
import {
  DEFAULT_ANIMATION_EDIT_SUBMODE,
  evaluateAnimationEditPolicy,
  type AnimationEditBlocker,
  type AnimationEditIntent,
  type AnimationEditModeContext,
  type AnimationEditPolicyContext,
  type AnimationEditSubmode,
  type AnimationEditTargetState,
} from './animationEditPolicy'

export const ANIMATION_RIG_PANEL_ACTION_INTENTS = {
  addPivot: 'rig-add-pivot',
  setPivot: 'rig-set-pivot',
  beginAttach: 'rig-begin-attach',
  detach: 'rig-detach',
  createSharedRig: 'rig-create-shared-rig',
  reviseSharedRig: 'rig-revise-shared-rig',
  clearSharedRig: 'rig-clear-shared-rig',
  setKey: 'key-set',
  poseCapture: 'pose-capture',
  posePreview: 'pose-preview',
  poseApply: 'pose-apply',
  resetBranch: 'pose-reset-branch',
  poseRemove: 'pose-remove',
  poseMirror: 'pose-mirror-preview',
} as const satisfies Record<string, AnimationEditIntent>

export type AnimationRigPanelActionKey =
  | keyof typeof ANIMATION_RIG_PANEL_ACTION_INTENTS
  | 'autoKey'

export type AnimationRigPanelActionReasons = Record<
  AnimationRigPanelActionKey,
  string | null
>

/**
 * Evaluate the shared .18 policy once for every visible Rig/Pose control so
 * the panel's disabled/title/aria state and App's action handlers agree.
 */
export function animationRigPanelActionReasons(
  contextBase: Omit<AnimationEditPolicyContext, 'intent' | 'target'>,
  target: AnimationEditTargetState,
): AnimationRigPanelActionReasons {
  const reason = (intent: AnimationEditIntent): string | null => {
    const decision = evaluateAnimationEditPolicy({
      ...contextBase,
      intent,
      target,
    })
    return decision.allowed ? null : decision.reason
  }
  const reasons = {} as AnimationRigPanelActionReasons
  for (const [key, intent] of Object.entries(
    ANIMATION_RIG_PANEL_ACTION_INTENTS,
  ) as Array<[Exclude<AnimationRigPanelActionKey, 'autoKey'>, AnimationEditIntent]>) {
    reasons[key] = reason(intent)
  }
  reasons.autoKey = reason(
    contextBase.autoKey === true ? 'auto-key-disable' : 'auto-key-enable',
  )
  return reasons
}

export interface AnimationAnimateExitBlock {
  readonly blocker: AnimationEditBlocker
  readonly reason: string
}

/**
 * Pending Animate work that must be resolved before leaving Animate for
 * Model, Paint, Render or a project replacement confirmation. Mirrors the
 * .18 switch guards so staging, previews and rig tools are never implicitly
 * baked or discarded when changing workspaces.
 */
export function animationAnimateExitBlockReason(
  context: AnimationEditModeContext = {},
): AnimationAnimateExitBlock | null {
  if (context.activeGesture === true || context.activeEdit === true) {
    return {
      blocker: 'active-gesture',
      reason:
        'Finish the active gesture or press Escape before leaving Animate.',
    }
  }
  if (context.stagedPose === true) {
    return {
      blocker: 'staged-pose',
      reason:
        'Add Keyframe to save or discard the staged pose before leaving Animate.',
    }
  }
  if (context.stagedPreview === true) {
    return {
      blocker: 'staged-preview',
      reason: 'Commit or cancel the IK preview before leaving Animate.',
    }
  }
  if (context.pivotEnabled === true || context.attachPending === true) {
    return {
      blocker: 'pending-rig-tool',
      reason: 'Cancel Set Pivot or Attach before leaving Animate.',
    }
  }
  return null
}

export interface AnimationRigPanelProps {
  document: ProjectDocument
  selectedNodeId: string | null
  setPivotEnabled: boolean
  attachPending: boolean
  preserveMotionOnReparent: boolean
  onPreserveMotionOnReparentChange: (value: boolean) => void
  onToggleSetPivot: () => void
  onAddPivot: () => void
  onBeginAttach: () => void
  onCancelAttach: () => void
  onDetach: () => void
  sharedRigNamespace: string
  onSharedRigNamespaceChange: (value: string) => void
  onCreateSharedRig: () => void
  onReviseSharedRig: () => void
  onClearSharedRig: () => void
  reusablePoseNames?: readonly { id: string; name: string }[]
  onCapturePose?: (name: string, subset: string) => void
  onRemovePose?: (id: string) => void
  onPreviewPose?: (id: string, subsetBindings?: readonly string[]) => void
  onApplyPose?: (id: string, subsetBindings?: readonly string[]) => void
  onMirrorPose?: (id: string, mapping: string, subsetBindings?: readonly string[]) => void
  /** Session rig-tree locked node ids; locked bindings are excluded from pose plans. */
  lockedPoseNodeIds?: ReadonlySet<string> | readonly string[]
  targetPreview?: ReactNode
  /** Explicit Rig/Pose choice; defaults to Pose. */
  editSubmode?: AnimationEditSubmode
  /** Reason the inactive submode cannot be selected right now. */
  switchBlockReason?: string | null
  onSelectEditSubmode?: (submode: AnimationEditSubmode) => void
  /** Policy-derived reasons; when omitted, only the submode is enforced. */
  actionReasons?: Partial<AnimationRigPanelActionReasons>
  autoKey?: boolean
  onToggleAutoKey?: (enabled: boolean) => void
  onSetKey?: () => void
  stagedPose?: boolean
  onDiscardStagedPose?: () => void
  onStageBranchReset?: () => void
  onApplyBranchReset?: () => void
  branchResetSummary?: string | null
  /** Optional visible key/bake reason surfaced near the Pose actions. */
  keyActionReason?: string | null
  /**
   * R4 App-integration contract (later App wiring owns persistence/session):
   * - `rigProjectSourceDocument`: explicitly chosen rig source (current doc
   *   or a picked native project); `null` = none chosen yet.
   * - `onPickRigProjectSource(source|null)`: picker/cancel reports the new
   *   explicit source; App stores it (e.g. in state) without touching the
   *   live document until creation.
   * - `onCreateRigProject(source, options)`: App calls
   *   `createProjectFromRig(source, {...options, projectId})` and installs
   *   the result via project lifecycle (new project / save dialog there).
   * - `rigProjectClipIds`/`onRigProjectClipIdsChange`: regular source clip
   *   selection (passed as `clipIds`); library selection passes `libraryClipIds`.
   * - `onRemoveRigReferenceGeometry`: App applies removeRigReferenceGeometry.
   * - `rigProjectLibraryClipIds`/`onRigProjectLibraryClipIdsChange` and
   *   `rigProjectIncludeReferenceGeometry`/`on...Change`: controlled
   *   library-clip + reference-geometry selection; uncontrolled (local
   *   state) when the change callback is omitted.
   * - `onCancelRigProject`: explicit cancel; App clears its stored source.
   * - `decodeRigProjectArchive`: injectable archive decoder for the picker
   *   (defaults to storage `decodeProjectArchive`).
   */
  rigProjectSourceDocument?: ProjectDocument | null
  onPickRigProjectSource?: (source: ProjectDocument | null) => void
  onCreateRigProject?: (source: ProjectDocument, options: CreateRigProjectOptions) => void
  onCancelRigProject?: () => void
  rigProjectLibraryClipIds?: readonly string[]
  onRigProjectLibraryClipIdsChange?: (ids: readonly string[]) => void
  /** Regular (non-library) source clip ids selected for the created project; uncontrolled when callback omitted. */
  rigProjectClipIds?: readonly string[]
  onRigProjectClipIdsChange?: (ids: readonly string[]) => void
  /**
   * Remove all `extras.rigReference` parts from the current document
   * (App applies `removeRigReferenceGeometry` as one undoable edit).
   * Omitted = button visible but disabled with a not-wired reason.
   */
  onRemoveRigReferenceGeometry?: () => void
  rigProjectIncludeReferenceGeometry?: boolean
  onRigProjectIncludeReferenceGeometryChange?: (value: boolean) => void
  decodeRigProjectArchive?: (bytes: Uint8Array) => ProjectDocument
  onDeclareRigSlot?: (slot: SharedRigSlot) => void
  /**
   * S1 skeletal conversion: App applies the dry-run plan as one undoable
   * edit (e.g. `applySkeletalConversion`). Omitted = preview-only, Apply
   * disabled with a reason. Cancel only clears the local preview.
   */
  onApplySkeletalPlan?: (plan: SkeletalConversionPlan) => void
}

export interface RigProjectSourcePickerProps {
  /** Currently chosen source; shown by name/id/namespace. */
  sourceDocument?: ProjectDocument | null
  /** Reports a decoded picked source, or null on cancel/clear. */
  onPick?: (source: ProjectDocument | null) => void
  /** Archive decoder; defaults to storage decodeProjectArchive. */
  decodeArchive?: (bytes: Uint8Array) => ProjectDocument
}

/**
 * Reusable native-source picker for R4 rig projects: accepts a picked
 * native `.lowpoly` archive (File/bytes via the OS picker), decodes and
 * validates it with {@link decodeRigProjectSource}, and reports the
 * decoded document. No App/session coupling.
 */
export function RigProjectSourcePicker({
  sourceDocument = null,
  onPick,
  decodeArchive = decodeProjectArchive,
}: RigProjectSourcePickerProps) {
  const [error, setError] = useState<string | null>(null)
  const summary = sourceDocument === null ? null : rigProjectSourceSummary(sourceDocument)
  return (
    <div data-rig-project-source-picker="">
      <label>
        Rig source project (.lowpoly)
        <input
          type="file"
          accept=".lowpoly,application/octet-stream"
          aria-label="Rig source project file"
          data-rig-project-source-file=""
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file === undefined) return
            void file.arrayBuffer().then((buffer) => {
              try {
                const decoded = decodeRigProjectSource(new Uint8Array(buffer), decodeArchive)
                setError(null)
                onPick?.(decoded)
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e))
                onPick?.(null)
              }
            })
          }}
        />
      </label>
      {summary !== null && (
        <p data-rig-project-source="">
          Source: {summary.name} ({summary.id}) · rig {summary.namespace} · {summary.controlCount} controls · {summary.libraryClipCount} library clip(s)
        </p>
      )}
      {error !== null && <p role="status" data-rig-project-source-error="">{error}</p>}
    </div>
  )
}

function selectedNode(
  document: ProjectDocument,
  nodeId: string | null,
): NodeRecord | null {
  if (nodeId === null) {
    return null
  }
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId) ??
    null
  )
}

function round(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

function resolveReason(
  reasons: Partial<AnimationRigPanelActionReasons> | undefined,
  key: AnimationRigPanelActionKey,
  fallback: string | null,
): string | null {
  if (reasons !== undefined && Object.prototype.hasOwnProperty.call(reasons, key)) {
    return reasons[key] ?? null
  }
  return fallback
}

export default function AnimationRigPanel({
  document,
  selectedNodeId,
  setPivotEnabled,
  attachPending,
  preserveMotionOnReparent,
  onPreserveMotionOnReparentChange,
  onToggleSetPivot,
  onAddPivot,
  onBeginAttach,
  onCancelAttach,
  onDetach,
  sharedRigNamespace,
  onSharedRigNamespaceChange,
  onCreateSharedRig,
  onReviseSharedRig,
  onClearSharedRig,
  targetPreview,
  reusablePoseNames = [],
  onCapturePose,
  onRemovePose,
  onPreviewPose,
  onApplyPose,
  onMirrorPose,
  lockedPoseNodeIds = [],
  editSubmode = DEFAULT_ANIMATION_EDIT_SUBMODE,
  switchBlockReason = null,
  onSelectEditSubmode,
  actionReasons,
  autoKey = false,
  onToggleAutoKey,
  onSetKey,
  stagedPose = false,
  onDiscardStagedPose,
  onStageBranchReset,
  onApplyBranchReset,
  branchResetSummary = null,
  keyActionReason = null,
  rigProjectSourceDocument = null,
  onPickRigProjectSource,
  onCreateRigProject,
  onCancelRigProject,
  rigProjectLibraryClipIds,
  onRigProjectLibraryClipIdsChange,
  rigProjectClipIds,
  onRigProjectClipIdsChange,
  onRemoveRigReferenceGeometry,
  rigProjectIncludeReferenceGeometry,
  onRigProjectIncludeReferenceGeometryChange,
  decodeRigProjectArchive,
  onDeclareRigSlot,
  onApplySkeletalPlan,
}: AnimationRigPanelProps) {
  const [skeletalPreview, setSkeletalPreview] = useState<SkeletalConversionPlan | null>(null)
  const [skeletalIncludeIntervening, setSkeletalIncludeIntervening] = useState(false)
  const [pickedSource, setPickedSource] = useState<ProjectDocument | null>(null)
  const [localLibraryClipIds, setLocalLibraryClipIds] = useState<readonly string[]>([])
  const [localClipIds, setLocalClipIds] = useState<readonly string[]>([])
  const [localIncludeReference, setLocalIncludeReference] = useState(false)
  const [subset, setSubset] = useState('')
  const [poseName, setPoseName] = useState('')
  const [poseId, setPoseId] = useState('')
  const [counterpartMap, setCounterpartMap] = useState('left_arm:right_arm')
  // X14 trial: null means "all bindings of the selected pose".
  const [subsetSelection, setSubsetSelection] = useState<readonly string[] | null>(null)
  const [slotId, setSlotId] = useState('')
  const [slotAnchor, setSlotAnchor] = useState('')
  const [slotKind, setSlotKind] = useState<'rigid' | 'skin'>('rigid')
  const [slotRequired, setSlotRequired] = useState(false)
  const switchReasonId = useId()
  const poseReasonsId = useId()
  const rigReasonsId = useId()
  const node = selectedNode(document, selectedNodeId)
  const isPart = node !== null && 'mesh' in node
  const sharedRig = document.sharedRig
  const sharedRigCompatibility = evaluateSharedRigCompatibility(document)
  const poseCompatibility = compatibleSavedPoses(document)
  const poseSetupHelp = sharedRigSetupHelp(document)
  const selectedSavedPose =
    poseCompatibility.compatible.find((pose) => pose.id === poseId) ?? null
  const selectedPoseBindings = selectedSavedPose?.poses.map((entry) => entry.binding) ?? []
  const selectedSubset =
    subsetSelection === null
      ? selectedPoseBindings
      : selectedPoseBindings.filter((binding) => subsetSelection.includes(binding))
  const allCounterpartPairs =
    selectedSavedPose === null
      ? []
      : deriveCounterpartPairs([
          ...new Set([
            ...(sharedRig?.controls.map((control) => control.bindingName) ?? []),
            ...selectedPoseBindings,
          ]),
        ]).filter(
          ([a, b]) =>
            selectedPoseBindings.includes(a) && selectedPoseBindings.includes(b),
        )
  // Subset-aware: only pairs with BOTH sides in the current subset mirror.
  const matchedCounterpartPairs = allCounterpartPairs.filter(
    ([a, b]) => selectedSubset.includes(a) && selectedSubset.includes(b),
  )
  const unpairedSubsetBindings = selectedSubset.filter((binding) =>
    allCounterpartPairs.some(([a, b]) =>
      (a === binding && !selectedSubset.includes(b)) ||
      (b === binding && !selectedSubset.includes(a))),
  )
  const lockedPoseCount = new Set(lockedPoseNodeIds).size
  const selectedIsTopLevelGroup =
    node !== null && !isPart && node.parentGroupId === null
  const sharedRigRootExists =
    sharedRig !== undefined &&
    document.groups.some((group) => group.id === sharedRig.rootGroupId)
  const namespaceSuggestion =
    node !== null && !isPart
      ? sharedRigBindingNameForLabel(node.name)
      : 'rig'
  const parentName =
    node?.parentGroupId === null || node === null
      ? null
      : document.groups.find((group) => group.id === node.parentGroupId)?.name ??
        null

  const rigModeBlocked: string | null =
    editSubmode === 'rig' ? null : 'Switch to Rig to edit the rig.'
  const poseModeBlocked: string | null =
    editSubmode === 'pose'
      ? null
      : 'Switch to Pose to transform, preview poses or edit animation keys.'
  const rigReason = (
    key: Exclude<AnimationRigPanelActionKey, 'autoKey'>,
  ): string | null => resolveReason(actionReasons, key, rigModeBlocked)
  const poseReason = (
    key: Exclude<AnimationRigPanelActionKey, 'autoKey'>,
  ): string | null => resolveReason(actionReasons, key, poseModeBlocked)
  const autoKeyReason = resolveReason(actionReasons, 'autoKey', poseModeBlocked)

  const addPivotReason = rigReason('addPivot')
  const setPivotReason = rigReason('setPivot')
  const beginAttachReason = rigReason('beginAttach')
  const detachReason = rigReason('detach')
  const createSharedRigReason = rigReason('createSharedRig')
  const reviseSharedRigReason = rigReason('reviseSharedRig')
  const clearSharedRigReason = rigReason('clearSharedRig')
  const setKeyReason =
    resolveReason(actionReasons, 'setKey', keyActionReason ?? poseModeBlocked)
  const poseCaptureReason = poseReason('poseCapture')
  const posePreviewReason = poseReason('posePreview')
  const poseApplyReason = poseReason('poseApply')
  const resetBranchReason = poseReason('resetBranch')
  const poseRemoveReason = poseReason('poseRemove')
  const poseMirrorReason = poseReason('poseMirror')

  const rigActionReasons = [
    addPivotReason,
    setPivotReason,
    beginAttachReason,
    detachReason,
    createSharedRigReason,
    reviseSharedRigReason,
    clearSharedRigReason,
  ].filter((reason): reason is string => reason !== null)
  const poseActionReasons = [
    autoKeyReason,
    setKeyReason,
    poseCaptureReason,
    posePreviewReason,
    poseApplyReason,
    poseRemoveReason,
    poseMirrorReason,
  ].filter((reason): reason is string => reason !== null)
  const uniqueRigReasons = [...new Set(rigActionReasons)]
  const uniquePoseReasons = [...new Set(poseActionReasons)]

  const hint =
    editSubmode === 'pose'
      ? 'Pose editing · drag handles to stage, preview reusable poses, then Add Keyframe or Commit keys.'
      : node === null
        ? 'Select a part or pivot group in Parts to start rigging.'
        : attachPending
          ? 'Click a group row in Parts to attach the selected node there.'
          : setPivotEnabled
            ? 'Drag the amber pivot handle. Snap applies to the same axes as Move.'
            : 'Set Pivot moves the hinge without moving the mesh. Add Pivot starts an empty shared group.'

  const inactiveChoiceDisabled = switchBlockReason !== null

  return (
    <section
      className="rig-panel"
      aria-label="Rig and Pose controls"
      data-rig-panel=""
      data-animation-edit-submode={editSubmode}
      data-rig-node-id={node?.id ?? ''}
      data-rig-node-kind={node === null ? '' : isPart ? 'part' : 'group'}
      data-rig-node-empty={
        node !== null && !isPart
          ? document.parts.some((part) => part.parentGroupId === node.id) ||
            document.groups.some((group) => group.parentGroupId === node.id)
            ? 'false'
            : 'true'
          : ''
      }
      data-set-pivot-enabled={setPivotEnabled ? 'true' : 'false'}
      data-attach-pending={attachPending ? 'true' : 'false'}
    >
      <div className="panel-section-heading">
        <h3>{editSubmode === 'rig' ? 'Rig' : 'Pose'}</h3>
        <span className="tool-readout" data-rig-selection>
          {node === null
            ? 'No target'
            : `${isPart ? 'Part' : 'Pivot'} · ${node.name}`}
        </span>
      </div>

      <div
        className="rig-submode-switch"
        role="group"
        aria-label="Animate editing submode"
        data-animation-edit-submode-switch=""
      >
        {(['pose', 'rig'] as const).map((submode) => {
          const active = editSubmode === submode
          const disabled = !active && inactiveChoiceDisabled
          const reason = disabled ? switchBlockReason : null
          return (
            <button
              key={submode}
              type="button"
              data-animation-edit-submode-choice={submode}
              aria-pressed={active}
              disabled={disabled}
              aria-describedby={reason !== null ? switchReasonId : undefined}
              title={reason ?? undefined}
              onClick={() => {
                if (!active) onSelectEditSubmode?.(submode)
              }}
            >
              {submode === 'pose' ? 'Pose' : 'Rig'}
            </button>
          )
        })}
      </div>
      <p
        className="rig-submode-description"
        data-animation-edit-submode-description=""
      >
        {editSubmode === 'pose'
          ? 'Pose: transform animated targets, reset a selected branch to authored rest, preview reusable poses, and key or bake animation.'
          : 'Rig: create and set pivots, attach or detach geometry, and edit the shared rig.'}
      </p>
      {switchBlockReason !== null && (
        <p
          id={switchReasonId}
          className="rig-mode-reason"
          role="status"
          data-animation-edit-switch-reason=""
        >
          {switchBlockReason}
        </p>
      )}

      <section
        className="rig-mode-section"
        aria-label="Pose actions"
        data-rig-pose-section=""
        data-rig-pose-enabled={editSubmode === 'pose' ? 'true' : 'false'}
      >
        <h4>Pose actions</h4>
        <div className="rig-actions" role="group" aria-label="Pose actions">
          {onToggleAutoKey && (
            <button
              type="button"
              data-rig-pose-auto-key=""
              aria-pressed={autoKey}
              disabled={autoKeyReason !== null}
              title={autoKeyReason ?? undefined}
              aria-describedby={
                autoKeyReason !== null ? poseReasonsId : undefined
              }
              onClick={() => onToggleAutoKey(!autoKey)}
            >
              Auto Key
            </button>
          )}
          {onSetKey && (
            <button
              type="button"
              data-rig-pose-set-key=""
              disabled={setKeyReason !== null}
              title={setKeyReason ?? undefined}
              aria-describedby={
                setKeyReason !== null ? poseReasonsId : undefined
              }
              onClick={onSetKey}
            >
              Add Keyframe
            </button>
          )}
          {onDiscardStagedPose && (
            <button
              type="button"
              data-rig-pose-discard-staged=""
              disabled={!stagedPose}
              title={
                stagedPose
                  ? 'Discard the staged pose without keying it'
                  : 'No staged pose to discard'
              }
              onClick={onDiscardStagedPose}
            >
              Discard Staged Pose
            </button>
          )}
          {onStageBranchReset && (
            <button
              type="button"
              data-rig-pose-reset-branch=""
              disabled={resetBranchReason !== null}
              title={resetBranchReason ?? undefined}
              aria-describedby={resetBranchReason !== null ? poseReasonsId : undefined}
              onClick={onStageBranchReset}
            >
              Reset Branch
            </button>
          )}
        </div>
        {branchResetSummary !== null && onApplyBranchReset && (
          <div className="rig-branch-reset-summary" data-rig-branch-reset-summary="">
            <p>{branchResetSummary}</p>
            <button
              type="button"
              data-rig-pose-apply-branch-reset=""
              disabled={setKeyReason !== null}
              title={setKeyReason ?? undefined}
              aria-describedby={setKeyReason !== null ? poseReasonsId : undefined}
              onClick={onApplyBranchReset}
            >
              Key Reset at Frame
            </button>
          </div>
        )}
        {uniquePoseReasons.length > 0 && (
          <p
            id={poseReasonsId}
            className="rig-action-reasons"
            role="status"
            data-rig-pose-action-reasons=""
          >
            {uniquePoseReasons.join(' · ')}
          </p>
        )}

        {targetPreview}

        {onCapturePose && onPreviewPose && onApplyPose && onMirrorPose && (
          <div className="panel-section" aria-label="Reusable poses">
            <h4>Reusable poses</h4>
            <label>
              Name
              <input
                aria-label="Reusable pose name"
                value={poseName}
                onChange={(event) => setPoseName(event.target.value)}
              />
            </label>
            <label>
              Bindings (empty for all)
              <input
                value={subset}
                placeholder="left_arm, right_arm"
                onChange={(event) => setSubset(event.target.value)}
              />
            </label>
            <button
              type="button"
              data-rig-pose-capture=""
              onClick={() => onCapturePose(poseName, subset)}
              disabled={poseCaptureReason !== null}
              title={poseCaptureReason ?? undefined}
              aria-describedby={
                poseCaptureReason !== null ? poseReasonsId : undefined
              }
            >
              Capture current pose
            </button>
            {poseSetupHelp !== null && (
              <p className="rig-mode-reason" role="status" data-rig-pose-setup-help="">
                {poseSetupHelp}
              </p>
            )}
            <label>
              Saved pose
              <select
                aria-label="Saved reusable pose"
                value={poseId}
                onChange={(event) => {
                  const nextId = event.target.value
                  setPoseId(nextId)
                  setSubsetSelection(null)
                  const nextPose = poseCompatibility.compatible.find((pose) => pose.id === nextId)
                  if (nextPose !== undefined) {
                    const rigBindings = sharedRig?.controls.map((c) => c.bindingName) ?? []
                    const poseBindings = nextPose.poses.map((e) => e.binding)
                    const pairs = deriveCounterpartPairs([...new Set([...rigBindings, ...poseBindings])]).filter(
                      ([a, b]) => poseBindings.includes(a) && poseBindings.includes(b),
                    )
                    if (pairs.length > 0) {
                      setCounterpartMap(pairs.map(([a, b]) => `${a}:${b}`).join(', '))
                    }
                  }
                }}
              >
                <option value="">Choose a pose</option>
                {(savedPoses(document).length > 0
                  ? poseCompatibility.compatible
                  : reusablePoseNames
                ).map((pose) => (
                  <option key={pose.id} value={pose.id}>
                    {pose.name}
                  </option>
                ))}
              </select>
            </label>
            {poseCompatibility.excluded.length > 0 && (
              <p className="rig-mode-reason" role="status" data-rig-pose-incompatible="">
                {poseCompatibility.compatible.length === 0 && savedPoses(document).length > 0
                  ? 'No saved pose is compatible with this rig. '
                  : ''}
                {poseCompatibility.excluded.length} saved pose(s) hidden —{' '}
                {poseCompatibility.excluded.map((entry) => `"${entry.pose.name}": ${entry.reason}`).join('; ')}
              </p>
            )}
            {selectedSavedPose !== null && (
              <fieldset data-rig-pose-subset="">
                <legend>Apply subset</legend>
                {selectedPoseBindings.map((binding) => (
                  <label key={binding}>
                    <input
                      type="checkbox"
                      data-rig-pose-subset-binding={binding}
                      checked={selectedSubset.includes(binding)}
                      onChange={(event) => {
                        const next = event.target.checked
                          ? [...new Set([...selectedSubset, binding])]
                          : selectedSubset.filter((item) => item !== binding)
                        setSubsetSelection(next)
                      }}
                    />
                    <span>{binding}</span>
                  </label>
                ))}
                {matchedCounterpartPairs.length > 0 && (
                  <p data-rig-pose-counterpart-pairs="">
                    Matched pairs in subset: {matchedCounterpartPairs.map(([a, b]) => `${a} ↔ ${b}`).join(', ')}
                  </p>
                )}
                {unpairedSubsetBindings.length > 0 && (
                  <p data-rig-pose-counterpart-warning="">
                    Mirror preview will skip {unpairedSubsetBindings.join(', ')}: counterpart not in subset.
                  </p>
                )}
                {allCounterpartPairs.length === 0 && (
                  <p data-rig-pose-counterpart-pairs="">
                    No matched left/right counterpart pairs in this pose.
                  </p>
                )}
                {lockedPoseCount > 0 && (
                  <p data-rig-pose-locked-note="">
                    Locked or hidden targets are skipped per binding in pose previews and applies.
                    If the selected node itself is locked, these buttons stay disabled — unlock it or select another target.
                  </p>
                )}
              </fieldset>
            )}
            <label>
              Mirror pairs (binding:counterpart, ...; empty = derived left/right pairs)
              <input
                aria-label="Pose mirror binding pairs"
                value={counterpartMap}
                onChange={(event) => setCounterpartMap(event.target.value)}
              />
            </label>
            <div className="panel-button-row">
              <button
                type="button"
                data-rig-pose-preview=""
                disabled={!poseId || posePreviewReason !== null}
                title={posePreviewReason ?? undefined}
                aria-describedby={
                  posePreviewReason !== null ? poseReasonsId : undefined
                }
                onClick={() => onPreviewPose(poseId, selectedSubset)}
              >
                Preview
              </button>
              <button
                type="button"
                data-rig-pose-apply=""
                disabled={!poseId || poseApplyReason !== null}
                title={poseApplyReason ?? undefined}
                aria-describedby={
                  poseApplyReason !== null ? poseReasonsId : undefined
                }
                onClick={() => onApplyPose(poseId, selectedSubset)}
              >
                Apply
              </button>
              {onRemovePose && (
                <button
                  type="button"
                  data-rig-pose-remove=""
                  disabled={!poseId || poseRemoveReason !== null}
                  title={poseRemoveReason ?? undefined}
                  aria-describedby={
                    poseRemoveReason !== null ? poseReasonsId : undefined
                  }
                  onClick={() => {
                    onRemovePose(poseId)
                    setPoseId('')
                    setSubsetSelection(null)
                  }}
                >
                  Remove pose
                </button>
              )}
              <button
                type="button"
                data-rig-pose-mirror=""
                disabled={!poseId || poseMirrorReason !== null}
                title={poseMirrorReason ?? undefined}
                aria-describedby={
                  poseMirrorReason !== null ? poseReasonsId : undefined
                }
                onClick={() => onMirrorPose(poseId, counterpartMap, selectedSubset)}
              >
                Mirror preview
              </button>
            </div>
          </div>
        )}
      </section>

      <section
        className="rig-mode-section"
        aria-label="Rig actions"
        data-rig-rig-section=""
        data-rig-rig-enabled={editSubmode === 'rig' ? 'true' : 'false'}
      >
        <div className="rig-readout" data-rig-pivot-readout="">
          <span>Pivot</span>
          <code>
            {node === null
              ? '—'
              : `${round(node.pivot.x)}, ${round(node.pivot.y)}, ${round(node.pivot.z)}`}
          </code>
        </div>

        <div className="rig-actions" role="group" aria-label="Rig actions">
          <button
            type="button"
            data-add-pivot=""
            disabled={addPivotReason !== null}
            title={addPivotReason ?? undefined}
            aria-describedby={
              addPivotReason !== null ? rigReasonsId : undefined
            }
            onClick={onAddPivot}
          >
            Add Pivot
          </button>
          <button
            type="button"
            data-set-pivot-toggle=""
            aria-pressed={setPivotEnabled}
            disabled={setPivotReason !== null}
            title={setPivotReason ?? undefined}
            aria-describedby={
              setPivotReason !== null ? rigReasonsId : undefined
            }
            onClick={onToggleSetPivot}
          >
            Set Pivot
          </button>
          <button
            type="button"
            data-attach-pivot=""
            aria-pressed={attachPending}
            disabled={beginAttachReason !== null}
            title={beginAttachReason ?? undefined}
            aria-describedby={
              beginAttachReason !== null ? rigReasonsId : undefined
            }
            onClick={attachPending ? onCancelAttach : onBeginAttach}
          >
            {attachPending ? 'Cancel Attach' : 'Attach to Pivot'}
          </button>
          <button
            type="button"
            data-detach-pivot=""
            disabled={detachReason !== null}
            title={detachReason ?? undefined}
            aria-describedby={
              detachReason !== null ? rigReasonsId : undefined
            }
            onClick={onDetach}
          >
            Detach
          </button>
        </div>
        {uniqueRigReasons.length > 0 && (
          <p
            id={rigReasonsId}
            className="rig-action-reasons"
            role="status"
            data-rig-rig-action-reasons=""
          >
            {uniqueRigReasons.join(' · ')}
          </p>
        )}

        <label className="rig-preserve-motion">
          <input
            type="checkbox"
            data-preserve-motion-on-reparent=""
            checked={preserveMotionOnReparent}
            onChange={(event) =>
              onPreserveMotionOnReparentChange(event.target.checked)
            }
          />
          <span>Preserve motion on attach/detach</span>
        </label>

        {(() => {
          const refCount = document.parts.filter(isRigReferencePart).length
          const removeRefReason =
            onRemoveRigReferenceGeometry === undefined
              ? 'Removing reference geometry is not wired yet.'
              : refCount === 0
                ? 'No rig reference geometry in the current document.'
                : null
          return (
            <div data-rig-reference-geometry-remove="">
              <button
                type="button"
                data-remove-rig-reference-geometry=""
                disabled={removeRefReason !== null}
                title={removeRefReason ?? undefined}
                onClick={onRemoveRigReferenceGeometry}
              >
                Remove reference geometry{refCount > 0 ? ` (${refCount})` : ''}
              </button>
              {removeRefReason !== null && (
                <p role="status" data-remove-rig-reference-geometry-reason="">{removeRefReason}</p>
              )}
            </div>
          )
        })()}

        <div
          className="rig-shared"
          data-shared-rig=""
          data-shared-rig-status={sharedRigCompatibility?.status ?? 'none'}
        >
          <div className="rig-readout">
            <span>Shared Rig</span>
            <code data-shared-rig-readout="">
              {sharedRig === undefined
                ? 'none declared'
                : `${sharedRig.exportNamespace} · ${sharedRigCompatibility?.status ?? ''}`}
            </code>
          </div>
          <label className="rig-shared-namespace">
            <span>Namespace</span>
            <input
              type="text"
              aria-label="Shared rig namespace"
              data-shared-rig-namespace=""
              value={sharedRigNamespace}
              placeholder={
                sharedRig === undefined
                  ? namespaceSuggestion
                  : 'distinct name to revise'
              }
              onChange={(event) =>
                onSharedRigNamespaceChange(event.target.value)
              }
            />
          </label>
          {sharedRig === undefined ? (
            <button
              type="button"
              data-create-shared-rig=""
              disabled={
                !selectedIsTopLevelGroup || createSharedRigReason !== null
              }
              title={
                createSharedRigReason ??
                (!selectedIsTopLevelGroup
                  ? 'Select a top-level pivot group to create a shared rig.'
                  : undefined)
              }
              onClick={onCreateSharedRig}
            >
              Create Shared Rig
            </button>
          ) : (
            <div className="rig-shared-actions">
              <button
                type="button"
                data-revise-shared-rig=""
                disabled={!sharedRigRootExists || reviseSharedRigReason !== null}
                title={
                  reviseSharedRigReason ??
                  (!sharedRigRootExists
                    ? 'The shared rig root group is missing.'
                    : undefined)
                }
                onClick={onReviseSharedRig}
              >
                Revise Shared Rig
              </button>
              <button
                type="button"
                data-clear-shared-rig=""
                disabled={clearSharedRigReason !== null}
                title={clearSharedRigReason ?? undefined}
                onClick={onClearSharedRig}
              >
                Remove Shared Rig
              </button>
            </div>
          )}
          {sharedRig !== undefined && (
            <p className="rig-shared-bindings" data-shared-rig-bindings="">
              {sharedRig.controls
                .map((control) => control.bindingName)
                .join(', ')}
            </p>
          )}
          <div data-skeletal-rig-section="">
            <h4>Skeletal profile</h4>
            {isSkeletalSharedRig(sharedRig) && sharedRig !== undefined ? (
              <>
                <p data-skeletal-profile-status="">
                  skin-v1 · root {sharedRig.skeletal!.rootBinding} ·{' '}
                  {sharedRig.skeletal!.joints.length} joint(s)
                </p>
                <p role="status" data-skeletal-export-block="">
                  {skeletalExportBlockReason(sharedRig)}
                </p>
              </>
            ) : (
              <p data-skeletal-profile-status="">rigid-v1 (legacy carrier)</p>
            )}
            {(() => {
              const rootCandidate =
                sharedRig?.rootGroupId ??
                (selectedIsTopLevelGroup && node !== null ? node.id : null)
              const previewReason =
                rootCandidate === null
                  ? 'Select a top-level pivot group (or capture a shared rig) as the explicit skeletal root.'
                  : onApplySkeletalPlan === undefined
                    ? 'Skeletal conversion apply is not wired yet; dry-run preview only.'
                    : rigReason('createSharedRig')
              return (
                <>
                  <label>
                    <input
                      type="checkbox"
                      data-skeletal-include-intervening=""
                      checked={skeletalIncludeIntervening}
                      onChange={(e) => setSkeletalIncludeIntervening(e.target.checked)}
                    />{' '}
                    Include intervening ancestor groups
                  </label>
                  <div className="rig-shared-actions">
                    <button
                      type="button"
                      data-skeletal-preview=""
                      disabled={rootCandidate === null}
                      title={rootCandidate === null ? 'Select a top-level pivot group first.' : undefined}
                      onClick={() => {
                        setSkeletalPreview(
                          planSkeletalConversion(document, {
                            rootGroupId: rootCandidate ?? undefined,
                            includeIntervening: skeletalIncludeIntervening,
                          }),
                        )
                      }}
                    >
                      Preview skeletal conversion
                    </button>
                    <button
                      type="button"
                      data-skeletal-apply=""
                      disabled={
                        skeletalPreview === null ||
                        !skeletalPreview.ok ||
                        previewReason !== null
                      }
                      title={
                        previewReason ??
                        (skeletalPreview !== null && !skeletalPreview.ok
                          ? 'Conversion has blocking diagnostics; see preview below.'
                          : undefined)
                      }
                      onClick={() => {
                        if (skeletalPreview !== null && skeletalPreview.ok) {
                          onApplySkeletalPlan?.(skeletalPreview)
                          setSkeletalPreview(null)
                        }
                      }}
                    >
                      Apply skeletal profile
                    </button>
                    <button
                      type="button"
                      data-skeletal-cancel=""
                      disabled={skeletalPreview === null}
                      onClick={() => setSkeletalPreview(null)}
                    >
                      Cancel conversion
                    </button>
                  </div>
                  {previewReason !== null && onApplySkeletalPlan !== undefined && (
                    <p role="status" data-skeletal-reason="">{previewReason}</p>
                  )}
                  {skeletalPreview !== null && (
                    <div data-skeletal-preview-result="">
                      <p data-skeletal-preview-summary="">
                        {skeletalPreview.ok ? 'Ready' : 'Blocked'}: {skeletalPreview.mapping.length} joint(s)
                        {skeletalPreview.mapping.length > 0 &&
                          ` · ${skeletalPreview.mapping.map((m) => m.bindingName).join(', ')}`}
                      </p>
                      <ul data-skeletal-preview-diagnostics="">
                        {skeletalPreview.diagnostics.map((d, i) => (
                          <li key={`${d.kind}-${i}`} data-skeletal-diagnostic-kind={d.kind} data-skeletal-diagnostic-severity={d.severity}>
                            {d.message}
                          </li>
                        ))}
                      </ul>
                      {skeletalPreview.excludedGroupIds.length > 0 && (
                        <p data-skeletal-excluded="">
                          Excluded: {skeletalPreview.excludedGroupIds.join(', ')}
                        </p>
                      )}
                    </div>
                  )}
                </>
              )
            })()}
          </div>
          {sharedRigCompatibility !== null &&
            sharedRigCompatibility.status === 'changed' && (
              <ul
                className="rig-shared-diagnostics"
                data-shared-rig-diagnostics=""
              >
                {sharedRigCompatibility.diagnostics.map((diagnostic) => (
                  <li
                    key={`${diagnostic.groupId}-${diagnostic.kind}-${diagnostic.field ?? ''}`}
                  >
                    {diagnostic.message}
                  </li>
                ))}
              </ul>
            )}
          {(onCreateRigProject || onDeclareRigSlot || onPickRigProjectSource) && (
            <div data-rig-project-section="">
              <h4>Reusable rig project &amp; slots</h4>
              {(() => {
                const source = rigProjectSourceDocument ?? pickedSource ?? document
                const selectedLibraryClipIds = rigProjectLibraryClipIds ?? localLibraryClipIds
                const selectedClipIds = rigProjectClipIds ?? localClipIds
                const includeReference = rigProjectIncludeReferenceGeometry ?? localIncludeReference
                const preview = previewRigProject(source, { projectId: 'preview', clipIds: selectedClipIds, libraryClipIds: selectedLibraryClipIds, includeReferenceGeometry: includeReference })
                const restGuide = buildRigRestGuide(source)
                const libraryClips = source.sharedRig?.libraryClips ?? []
                const createReason =
                  source.sharedRig === undefined
                    ? 'Source project has no shared rig to copy.'
                    : preview.issues[0] ?? null
                const anchor = slotAnchor || sharedRig?.controls[0]?.bindingName || ''
                const draft: SharedRigSlot = { id: slotId.trim(), anchorBinding: anchor, kinds: [slotKind], required: slotRequired }
                const draftIssue: string | null = sharedRig === undefined ? 'No shared rig.' : (validateSharedRigSlots([draft], new Set(sharedRig.controls.map((c) => c.bindingName)))[0]?.message ?? null)
                const slotReason = !onDeclareRigSlot ? 'Slot declaring is unavailable.' : draftIssue
                const fmtVec = (v: { x: number; y: number; z: number }) => `${round(v.x)}, ${round(v.y)}, ${round(v.z)}`
                return (
                  <>
                    <RigProjectSourcePicker
                      sourceDocument={source}
                      decodeArchive={decodeRigProjectArchive}
                      onPick={(picked) => {
                        setPickedSource(picked)
                        onPickRigProjectSource?.(picked)
                      }}
                    />
                    <p data-rig-project-preview="">
                      {source.sharedRig === undefined
                        ? 'No rig source selected.'
                        : `Source ${source.name} (${source.id}) · rig ${source.sharedRig.exportNamespace}: ${preview.controls.filter((c) => c.included).length}/${preview.controls.length} controls, ${preview.slots.filter((s) => s.included).length} slot(s). Socket subtrees excluded.`}
                    </p>
                    <ul data-rig-project-controls="">
                      {preview.controls.map((c) => (
                        <li key={c.bindingName} data-rig-project-control={c.bindingName}>
                          {c.bindingName} · parent {c.parentBinding ?? '—'} · {c.included ? 'included' : `excluded: ${c.excludedReason ?? 'excluded'}`}
                        </li>
                      ))}
                    </ul>
                    <ul data-rig-project-rest-guide="">
                      {restGuide.map((row) => (
                        <li key={row.bindingName}>
                          {row.bindingName} · parent {row.parentBinding ?? '—'} · pos {fmtVec(row.position)} · pivot {fmtVec(row.pivot)} · scale {fmtVec(row.scale)}
                        </li>
                      ))}
                    </ul>
                    {preview.socketSlots.length > 0 && (
                      <p data-rig-project-socket-slots="">
                        Socket slots: {preview.socketSlots.map((s) => `${s.id}→${s.anchorBinding}${s.required ? ' (required)' : ''}`).join(', ')}
                      </p>
                    )}
                    {preview.clips.length > 0 && (
                      <ul data-rig-project-clip-rows="">
                        {preview.clips.map((clip) => (
                          <li key={`${clip.source}:${clip.id}`} data-rig-project-clip-row={clip.id} data-rig-project-clip-source={clip.source}>
                            {clip.name} ({clip.source}) · {clip.included ? 'included' : `excluded: ${clip.reason ?? 'excluded'}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {preview.poses.length > 0 && (
                      <ul data-rig-project-poses="">
                        {preview.poses.map((pose) => (
                          <li key={pose.id} data-rig-project-pose={pose.id}>
                            {pose.name} · {pose.included ? 'pose included' : `pose omitted: ${pose.reason ?? 'incompatible'}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {source.clips.length > 0 && (
                      <fieldset data-rig-project-clips="">
                        <legend>Clips to copy</legend>
                        {source.clips.map((clip) => (
                          <label key={clip.id}>
                            <input
                              type="checkbox"
                              data-rig-clip={clip.id}
                              checked={selectedClipIds.includes(clip.id)}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...selectedClipIds, clip.id]
                                  : selectedClipIds.filter((id) => id !== clip.id)
                                if (onRigProjectClipIdsChange) onRigProjectClipIdsChange(next)
                                else setLocalClipIds(next)
                              }}
                            />
                            <span>{clip.name}</span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                    {libraryClips.length > 0 && (
                      <fieldset data-rig-project-library-clips="">
                        <legend>Library clips to copy</legend>
                        {libraryClips.map((clip) => (
                          <label key={clip.id}>
                            <input
                              type="checkbox"
                              data-rig-library-clip={clip.id}
                              checked={selectedLibraryClipIds.includes(clip.id)}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...selectedLibraryClipIds, clip.id]
                                  : selectedLibraryClipIds.filter((id) => id !== clip.id)
                                if (onRigProjectLibraryClipIdsChange) onRigProjectLibraryClipIdsChange(next)
                                else setLocalLibraryClipIds(next)
                              }}
                            />
                            <span>{clip.name}</span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                    <label>
                      <input
                        type="checkbox"
                        data-rig-project-reference-geometry=""
                        checked={includeReference}
                        onChange={(e) => {
                          if (onRigProjectIncludeReferenceGeometryChange) onRigProjectIncludeReferenceGeometryChange(e.target.checked)
                          else setLocalIncludeReference(e.target.checked)
                        }}
                      />
                      <span>Copy removable reference geometry ({preview.referenceParts.filter((p) => p.included).length} part(s))</span>
                    </label>
                    {onCreateRigProject && (
                      <button type="button" data-create-rig-project="" disabled={createReason !== null} title={createReason ?? undefined} onClick={() => onCreateRigProject(source, { projectId: `${source.id}-rig-copy`, clipIds: selectedClipIds, libraryClipIds: selectedLibraryClipIds, includeReferenceGeometry: includeReference, deriveSocketSlots: true })}>
                        Create project from rig
                      </button>
                    )}
                    <button
                      type="button"
                      data-cancel-rig-project=""
                      onClick={() => {
                        setPickedSource(null)
                        onPickRigProjectSource?.(null)
                        onCancelRigProject?.()
                      }}
                    >
                      Cancel rig project
                    </button>
                    {createReason !== null && source.sharedRig !== undefined && <p role="status" data-rig-project-reason="">{createReason}</p>}
                    {onDeclareRigSlot && (
                      <div>
                        <label>Slot id<input aria-label="Rig slot id" data-rig-slot-id="" value={slotId} onChange={(e) => setSlotId(e.target.value)} /></label>
                        <label>Anchor binding<select aria-label="Rig slot anchor" data-rig-slot-anchor="" value={anchor} onChange={(e) => setSlotAnchor(e.target.value)}>{(sharedRig?.controls ?? []).map((c) => <option key={c.bindingName} value={c.bindingName}>{c.bindingName}</option>)}</select></label>
                        <label>Kind<select aria-label="Rig slot kind" data-rig-slot-kind="" value={slotKind} onChange={(e) => setSlotKind(e.target.value as 'rigid' | 'skin')}><option value="rigid">rigid</option><option value="skin">skin</option></select></label>
                        <label><input type="checkbox" data-rig-slot-required="" checked={slotRequired} onChange={(e) => setSlotRequired(e.target.checked)} /> Required</label>
                        <button type="button" data-declare-rig-slot="" disabled={slotReason !== null} title={slotReason ?? undefined} onClick={() => onDeclareRigSlot(draft)}>Add slot</button>
                        {slotReason !== null && slotId.trim() !== '' && <p role="status" data-rig-slot-reason="">{slotReason}</p>}
                      </div>
                    )}
                    {sharedRig !== undefined && (sharedRig.slots?.length ?? 0) > 0 && (
                      <p data-rig-slots="">{sharedRig.slots!.map((s) => `${s.id}→${s.anchorBinding}`).join(', ')}</p>
                    )}
                  </>
                )
              })()}
            </div>
          )}
        </div>
      </section>

      <p className="rig-hint" data-rig-hint="">
        {hint}
      </p>
      {node !== null && (
        <p className="rig-parent" data-rig-parent="">
          {parentName === null ? 'At scene root' : `Attached to ${parentName}`}
        </p>
      )}
    </section>
  )
}
