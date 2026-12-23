/**
 * Pure Rig versus Pose action-permission policy for the Animate workspace
 * (vxdf.18).
 *
 * Pose owns animation transforms, reusable poses, explicit/animated keys and
 * target bakes; Rig owns rest hierarchy edits (pivots, attachment/detachment
 * and shared-rig definition). Switching between them defaults to Pose on entry
 * and never bakes or discards pending work: callers must resolve or cancel the
 * active gesture, staged pose, staged IK preview or pending rig tool first.
 *
 * The policy mirrors existing session semantics without touching the document
 * or the workspace controller: `stagedPose` matches
 * `AnimationWorkspaceSnapshot.stagedNodeIds.length > 0`, `playing` matches
 * `snapshot.playing`, `stagedPreview` tracks a pending chain-bake plan, and
 * cancellation / discard are always allowed. Navigation, clip authoring and
 * camera-lane operations stay available in both submodes so Rig editing never
 * blankets unrelated timeline work.
 */

export const ANIMATION_EDIT_SUBMODES = ['pose', 'rig'] as const
export type AnimationEditSubmode = (typeof ANIMATION_EDIT_SUBMODES)[number]

/** Animate always opens in Pose; choosing Rig is an explicit action. */
export const DEFAULT_ANIMATION_EDIT_SUBMODE: AnimationEditSubmode = 'pose'

export type AnimationEditCategory =
  | 'transform'
  | 'rig'
  | 'pose-library'
  | 'key'
  | 'bake'
  | 'cancel'
  | 'navigation'
  | 'clip'
  | 'camera'

export const ANIMATION_EDIT_INTENTS = [
  'transform',
  'rig-add-pivot',
  'rig-set-pivot',
  'rig-move-pivot',
  'rig-begin-attach',
  'rig-attach',
  'rig-detach',
  'rig-create-shared-rig',
  'rig-revise-shared-rig',
  'rig-clear-shared-rig',
  'pose-preview',
  'pose-mirror-preview',
  'pose-apply',
  'pose-reset-branch',
  'pose-capture',
  'pose-remove',
  'key-set',
  'key-delete',
  'key-move',
  'auto-key-enable',
  'auto-key-disable',
  'bake-preview',
  'bake-commit',
  'cancel',
  'discard-staged-pose',
  'select-node',
  'select-camera',
  'select-clip',
  'scrub',
  'play',
  'pause',
  'clip-edit',
  'camera-key',
  'camera-cut',
  'camera-motion-apply',
  'camera-path-edit',
] as const
export type AnimationEditIntent = (typeof ANIMATION_EDIT_INTENTS)[number]

export interface AnimationEditIntentClassification {
  readonly category: AnimationEditCategory
  /** Submode the action belongs to, or null when available in both. */
  readonly requiredSubmode: AnimationEditSubmode | null
}

const INTENT_CLASSIFICATION: Record<
  AnimationEditIntent,
  AnimationEditIntentClassification
> = {
  transform: { category: 'transform', requiredSubmode: 'pose' },
  'rig-add-pivot': { category: 'rig', requiredSubmode: 'rig' },
  'rig-set-pivot': { category: 'rig', requiredSubmode: 'rig' },
  'rig-move-pivot': { category: 'rig', requiredSubmode: 'rig' },
  'rig-begin-attach': { category: 'rig', requiredSubmode: 'rig' },
  'rig-attach': { category: 'rig', requiredSubmode: 'rig' },
  'rig-detach': { category: 'rig', requiredSubmode: 'rig' },
  'rig-create-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
  'rig-revise-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
  'rig-clear-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
  'pose-preview': { category: 'pose-library', requiredSubmode: 'pose' },
  'pose-mirror-preview': { category: 'pose-library', requiredSubmode: 'pose' },
  'pose-apply': { category: 'pose-library', requiredSubmode: 'pose' },
  'pose-reset-branch': { category: 'transform', requiredSubmode: 'pose' },
  'pose-capture': { category: 'pose-library', requiredSubmode: 'pose' },
  'pose-remove': { category: 'pose-library', requiredSubmode: 'pose' },
  'key-set': { category: 'key', requiredSubmode: 'pose' },
  'key-delete': { category: 'key', requiredSubmode: 'pose' },
  'key-move': { category: 'key', requiredSubmode: 'pose' },
  'auto-key-enable': { category: 'key', requiredSubmode: 'pose' },
  // Disarming Auto Key is cleanup and stays available from either submode.
  'auto-key-disable': { category: 'key', requiredSubmode: null },
  'bake-preview': { category: 'bake', requiredSubmode: 'pose' },
  'bake-commit': { category: 'bake', requiredSubmode: 'pose' },
  cancel: { category: 'cancel', requiredSubmode: null },
  'discard-staged-pose': { category: 'cancel', requiredSubmode: null },
  'select-node': { category: 'navigation', requiredSubmode: null },
  'select-camera': { category: 'navigation', requiredSubmode: null },
  'select-clip': { category: 'navigation', requiredSubmode: null },
  scrub: { category: 'navigation', requiredSubmode: null },
  play: { category: 'navigation', requiredSubmode: null },
  pause: { category: 'navigation', requiredSubmode: null },
  'clip-edit': { category: 'clip', requiredSubmode: null },
  'camera-key': { category: 'camera', requiredSubmode: null },
  'camera-cut': { category: 'camera', requiredSubmode: null },
  'camera-motion-apply': { category: 'camera', requiredSubmode: null },
  'camera-path-edit': { category: 'camera', requiredSubmode: null },
}

/** Category and submode ownership for one action intent. */
export function classifyAnimationEditIntent(
  intent: AnimationEditIntent,
): AnimationEditIntentClassification {
  const classification = INTENT_CLASSIFICATION[intent]
  return {
    category: classification.category,
    requiredSubmode: classification.requiredSubmode,
  }
}

export type AnimationEditTargetKind = 'node' | 'camera' | 'none'

/**
 * Session view of the active target. `kind: 'camera'` is a camera target, not
 * a node target, so pose/key/rig intents never mistake it for a selected part
 * or pivot. For multi-control pose or bake actions a node target's `locked`
 * flag may describe any affected branch.
 */
export interface AnimationEditTargetState {
  readonly kind: AnimationEditTargetKind
  readonly id?: string | null
  /** Locked part/branch or locked camera, from session-only view state. */
  readonly locked?: boolean
  /** Hidden part; groups containing hidden parts remain transformable. */
  readonly hidden?: boolean
  /** Selected node owns authored keys in at least one clip. */
  readonly hasAuthoredKeys?: boolean
  /** Selected node already sits at the scene root. */
  readonly atRoot?: boolean
  /** Selected node is a top-level pivot group. */
  readonly isTopLevelGroup?: boolean
}

export const NO_ANIMATION_TARGET: AnimationEditTargetState = { kind: 'none' }

export interface AnimationEditPolicyContext {
  readonly submode: AnimationEditSubmode
  readonly intent: AnimationEditIntent
  /** Active selection; omitted means nothing is selected. */
  readonly target?: AnimationEditTargetState | null
  /** Whether an active clip exists. Defaults false so callers cannot forget it. */
  readonly activeClip?: boolean
  /** Whether the document declares a shared rig. Defaults false. */
  readonly sharedRig?: boolean
  /** Viewport/session gesture or open edit is in progress. */
  readonly activeGesture?: boolean
  /** Alias for an open EditorSession edit that is not a viewport gesture. */
  readonly activeEdit?: boolean
  readonly playing?: boolean
  /** Unkeyed pose staging exists (`stagedNodeIds.length > 0`). */
  readonly stagedPose?: boolean
  /** A pending IK/two-bone range preview plan is staged. */
  readonly stagedPreview?: boolean
  /** Set Pivot tool is waiting for or dragging a rest pivot. */
  readonly pivotEnabled?: boolean
  /** Attach-to-pivot tool is waiting for a parent group click. */
  readonly attachPending?: boolean
  /** Auto Key session switch is armed. */
  readonly autoKey?: boolean
}

export type AnimationEditBlocker =
  | 'wrong-submode'
  | 'auto-key-armed'
  | 'playback'
  | 'active-gesture'
  | 'pending-rig-tool'
  | 'staged-pose'
  | 'staged-preview'
  | 'no-node-target'
  | 'camera-target'
  | 'locked-target'
  | 'hidden-target'
  | 'authored-keys'
  | 'root-target'
  | 'not-top-level-group'
  | 'no-active-clip'
  | 'no-shared-rig'
  | 'no-preview'
  | 'not-attach-pending'
  | 'no-camera-target'
  | 'locked-camera'

export type AnimationEditDecision =
  | {
      readonly allowed: true
      readonly reason: null
      readonly blocker: null
      readonly category: AnimationEditCategory
      readonly requiredSubmode: AnimationEditSubmode | null
    }
  | {
      readonly allowed: false
      readonly reason: string
      readonly blocker: AnimationEditBlocker
      readonly category: AnimationEditCategory
      readonly requiredSubmode: AnimationEditSubmode | null
    }

function allowedDecision(
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  return {
    allowed: true,
    reason: null,
    blocker: null,
    category: classification.category,
    requiredSubmode: classification.requiredSubmode,
  }
}

function blockedDecision(
  classification: AnimationEditIntentClassification,
  blocker: AnimationEditBlocker,
  reason: string,
): AnimationEditDecision {
  return {
    allowed: false,
    reason,
    blocker,
    category: classification.category,
    requiredSubmode: classification.requiredSubmode,
  }
}

interface PolicyBlock {
  readonly blocker: AnimationEditBlocker
  readonly reason: string
}

function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function nodeTargetBlock(
  context: AnimationEditPolicyContext,
  messages: {
    readonly camera: string
    readonly none: string
    readonly hidden?: string
    readonly locked: string
  },
): PolicyBlock | null {
  const target = context.target ?? null
  if (target === null || target.kind !== 'node' || !hasText(target.id)) {
    if (target !== null && target.kind === 'camera') {
      return { blocker: 'camera-target', reason: messages.camera }
    }
    return { blocker: 'no-node-target', reason: messages.none }
  }
  if (messages.hidden !== undefined && target.hidden === true) {
    return { blocker: 'hidden-target', reason: messages.hidden }
  }
  if (target.locked === true) {
    return { blocker: 'locked-target', reason: messages.locked }
  }
  return null
}

function branchLockedBlock(
  target: AnimationEditTargetState | null | undefined,
  reason: string,
): PolicyBlock | null {
  return target?.kind === 'node' && target.locked === true
    ? { blocker: 'locked-target', reason }
    : null
}

function wrongSubmodeReason(
  intent: AnimationEditIntent,
  requiredSubmode: AnimationEditSubmode,
): string {
  if (requiredSubmode === 'rig') {
    switch (intent) {
      case 'rig-add-pivot':
        return 'Switch to Rig to add a pivot.'
      case 'rig-set-pivot':
        return 'Switch to Rig to set a rest pivot.'
      case 'rig-move-pivot':
        return 'Switch to Rig to move a rest pivot.'
      case 'rig-begin-attach':
      case 'rig-attach':
        return 'Switch to Rig to attach nodes.'
      case 'rig-detach':
        return 'Switch to Rig to detach nodes.'
      case 'rig-create-shared-rig':
      case 'rig-revise-shared-rig':
      case 'rig-clear-shared-rig':
        return 'Switch to Rig to manage the shared rig.'
      default:
        return 'Switch to Rig to edit the rig.'
    }
  }

  switch (intent) {
    case 'transform':
      return 'Switch to Pose to transform animated targets.'
    case 'pose-preview':
    case 'pose-mirror-preview':
      return 'Switch to Pose to preview reusable poses.'
    case 'pose-apply':
      return 'Switch to Pose to apply reusable poses.'
    case 'pose-capture':
      return 'Switch to Pose to save reusable poses.'
    case 'pose-remove':
      return 'Switch to Pose to edit the pose library.'
    case 'auto-key-enable':
      return 'Switch to Pose to enable Auto Key.'
    case 'key-set':
    case 'key-delete':
    case 'key-move':
      return 'Switch to Pose to edit animation keys.'
    case 'bake-preview':
      return 'Switch to Pose to preview a target bake.'
    case 'bake-commit':
      return 'Switch to Pose to commit a target bake.'
    default:
      return 'Switch to Pose to edit animation poses.'
  }
}

function evaluateCameraIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.playing === true) {
    return block('playback', 'Pause playback before editing camera animation.')
  }

  switch (context.intent) {
    case 'camera-key':
      if (context.target?.kind !== 'camera' || !hasText(context.target.id)) {
        return block(
          'no-camera-target',
          'Select a saved camera before keying its animation.',
        )
      }
      if (context.target.locked === true) {
        return block(
          'locked-camera',
          'Unlock the camera before keying its animation.',
        )
      }
      return allow()
    case 'camera-motion-apply':
      if (context.target?.kind !== 'camera' || !hasText(context.target.id)) {
        return block(
          'no-camera-target',
          'Select a saved camera before applying camera motion.',
        )
      }
      if (context.target.locked === true) {
        return block(
          'locked-camera',
          'Unlock the camera before changing its animation.',
        )
      }
      return allow()
    case 'camera-cut':
    case 'camera-path-edit':
    default:
      return allow()
  }
}

function evaluateRigIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.attachPending === true && context.intent !== 'rig-attach') {
    return block(
      'pending-rig-tool',
      'Finish or cancel Attach before another rig edit.',
    )
  }
  if (context.pivotEnabled === true && context.intent !== 'rig-move-pivot') {
    return block(
      'pending-rig-tool',
      'Finish or cancel Set Pivot before another rig edit.',
    )
  }
  if (context.stagedPreview === true) {
    return block(
      'staged-preview',
      'Commit or cancel the IK preview before editing the rig.',
    )
  }
  if (context.stagedPose === true) {
    return block(
      'staged-pose',
      'Add Keyframe to save or discard the staged pose before editing the rig.',
    )
  }

  const rigNodeMessages = {
    camera: 'A camera is selected · select a part or pivot group to edit in Rig.',
    none: 'Select a part or pivot group to edit in Rig.',
    hidden: 'Hidden part · show it before editing the rig.',
    locked: 'Locked branch · unlock it before editing the rig.',
  }

  switch (context.intent) {
    case 'rig-add-pivot':
      return allow()
    case 'rig-set-pivot':
    case 'rig-move-pivot': {
      const targetBlock = nodeTargetBlock(context, rigNodeMessages)
      if (targetBlock !== null) {
        return block(targetBlock.blocker, targetBlock.reason)
      }
      if (context.target?.hasAuthoredKeys === true) {
        return block(
          'authored-keys',
          'Cannot move the pivot of a keyed node · remove its animation keys first.',
        )
      }
      return allow()
    }
    case 'rig-begin-attach':
    case 'rig-attach': {
      if (
        context.intent === 'rig-attach' &&
        context.attachPending !== true
      ) {
        return block(
          'not-attach-pending',
          'Start Attach to Pivot before choosing a parent group.',
        )
      }
      const targetBlock = nodeTargetBlock(context, {
        camera: rigNodeMessages.camera,
        none:
          context.intent === 'rig-attach'
            ? 'Select the node target to attach.'
            : 'Select a part or pivot group to attach.',
        locked: rigNodeMessages.locked,
      })
      if (targetBlock !== null) {
        return block(targetBlock.blocker, targetBlock.reason)
      }
      return allow()
    }
    case 'rig-detach': {
      const targetBlock = nodeTargetBlock(context, {
        camera: rigNodeMessages.camera,
        none: 'Select a part or pivot group to detach.',
        locked: rigNodeMessages.locked,
      })
      if (targetBlock !== null) {
        return block(targetBlock.blocker, targetBlock.reason)
      }
      if (context.target?.atRoot === true) {
        return block('root-target', 'Node is already at the scene root.')
      }
      return allow()
    }
    case 'rig-create-shared-rig': {
      const targetBlock = nodeTargetBlock(context, {
        camera: rigNodeMessages.camera,
        none: 'Select a top-level pivot group to create a shared rig.',
        locked: rigNodeMessages.locked,
      })
      if (targetBlock !== null) {
        return block(targetBlock.blocker, targetBlock.reason)
      }
      if (context.target?.isTopLevelGroup !== true) {
        return block(
          'not-top-level-group',
          'Select a top-level pivot group to create a shared rig.',
        )
      }
      return allow()
    }
    case 'rig-revise-shared-rig':
    case 'rig-clear-shared-rig': {
      const locked = branchLockedBlock(
        context.target,
        'Locked branch · unlock it before editing the rig.',
      )
      if (locked !== null) {
        return block(locked.blocker, locked.reason)
      }
      if (context.sharedRig !== true) {
        return block(
          'no-shared-rig',
          context.intent === 'rig-clear-shared-rig'
            ? 'No shared rig is declared.'
            : 'Declare a shared rig before revising it.',
        )
      }
      return allow()
    }
    default:
      return allow()
  }
}

function evaluatePoseLibraryIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.pivotEnabled === true || context.attachPending === true) {
    return block(
      'pending-rig-tool',
      'Cancel Set Pivot or Attach before using reusable poses.',
    )
  }
  if (context.stagedPreview === true) {
    return block(
      'staged-preview',
      'Commit or cancel the IK preview before using reusable poses.',
    )
  }
  if (context.intent === 'pose-remove' && context.stagedPose === true) {
    return block(
      'staged-pose',
      'Add Keyframe to save or discard the staged pose before changing the pose library.',
    )
  }
  const locked = branchLockedBlock(
    context.target,
    'Locked branch · unlock it before using reusable poses.',
  )
  if (locked !== null) {
    return block(locked.blocker, locked.reason)
  }

  switch (context.intent) {
    case 'pose-preview':
    case 'pose-mirror-preview':
      if (context.activeClip !== true) {
        return block(
          'no-active-clip',
          'Select an animation clip before previewing a reusable pose.',
        )
      }
      if (context.sharedRig !== true) {
        return block(
          'no-shared-rig',
          'Declare a shared rig before previewing reusable poses.',
        )
      }
      return allow()
    case 'pose-apply':
      if (context.activeClip !== true) {
        return block(
          'no-active-clip',
          'Select an animation clip before applying a pose at the playhead.',
        )
      }
      if (context.sharedRig !== true) {
        return block(
          'no-shared-rig',
          'Declare a shared rig before applying reusable poses.',
        )
      }
      return allow()
    case 'pose-capture':
      if (context.sharedRig !== true) {
        return block(
          'no-shared-rig',
          'Declare a shared rig before saving a reusable pose.',
        )
      }
      return allow()
    case 'pose-remove':
      return allow()
    default:
      return allow()
  }
}

function evaluateKeyIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.pivotEnabled === true || context.attachPending === true) {
    return block(
      'pending-rig-tool',
      'Cancel Set Pivot or Attach before editing animation keys.',
    )
  }
  if (context.stagedPreview === true) {
    return block(
      'staged-preview',
      'Commit or cancel the IK preview before editing animation keys.',
    )
  }
  const targetBlock = nodeTargetBlock(context, {
    camera:
      'A camera is selected · select a part or pivot group to edit its keys.',
    none: 'Select a part or pivot group to edit its keys.',
    hidden: 'Hidden part · show it before editing its keys.',
    locked: 'Locked branch · unlock it before keying.',
  })
  if (targetBlock !== null) {
    return block(targetBlock.blocker, targetBlock.reason)
  }
  if (context.activeClip !== true) {
    return block(
      'no-active-clip',
      'Select an animation clip before editing animation keys.',
    )
  }
  return allow()
}

function evaluateTransformIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.pivotEnabled === true || context.attachPending === true) {
    return block(
      'pending-rig-tool',
      'Cancel Set Pivot or Attach before transforming animated targets.',
    )
  }
  if (context.stagedPreview === true) {
    return block(
      'staged-preview',
      'Commit or cancel the IK preview before transforming animated targets.',
    )
  }
  const targetBlock = nodeTargetBlock(context, {
    camera:
      'A camera is selected · select a part or pivot group to transform its pose.',
    none: 'Select a part or pivot group to transform its pose.',
    hidden: 'Hidden part · show it before posing.',
    locked: 'Locked branch · unlock it before transforming or keying.',
  })
  if (targetBlock !== null) {
    return block(targetBlock.blocker, targetBlock.reason)
  }
  if (context.activeClip !== true) {
    return block('no-active-clip', 'Select an animation clip before posing.')
  }
  return allow()
}

function evaluateBakeIntent(
  context: AnimationEditPolicyContext,
  classification: AnimationEditIntentClassification,
): AnimationEditDecision {
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  if (context.pivotEnabled === true || context.attachPending === true) {
    return block(
      'pending-rig-tool',
      'Cancel Set Pivot or Attach before baking targets.',
    )
  }
  if (context.stagedPose === true) {
    return block(
      'staged-pose',
      context.intent === 'bake-commit'
        ? 'Add Keyframe to save or discard the staged pose before committing a bake.'
        : 'Add Keyframe to save or discard the staged pose before previewing a bake.',
    )
  }
  if (context.intent === 'bake-commit' && context.stagedPreview !== true) {
    return block('no-preview', 'Preview a range before committing its keys.')
  }
  const locked = branchLockedBlock(
    context.target,
    'Locked branch · unlock it before previewing or committing a bake.',
  )
  if (locked !== null) {
    return block(locked.blocker, locked.reason)
  }
  if (context.activeClip !== true) {
    return block(
      'no-active-clip',
      context.intent === 'bake-commit'
        ? 'Select an animation clip before committing a bake.'
        : 'Select an animation clip before previewing a bake.',
    )
  }
  return allow()
}

/**
 * Evaluate one action against the current Rig/Pose submode, target lock and
 * selection state, playback, staging, previews and pending tools. Never
 * mutates the document, workspace controller or context.
 */
export function evaluateAnimationEditPolicy(
  context: AnimationEditPolicyContext,
): AnimationEditDecision {
  const classification = classifyAnimationEditIntent(context.intent)
  const allow = () => allowedDecision(classification)
  const block = (blocker: AnimationEditBlocker, reason: string) =>
    blockedDecision(classification, blocker, reason)

  // Cancellation/cleanup, navigation and clip authoring are never gated by
  // Rig/Pose permissions or pending work.
  if (
    classification.category === 'cancel' ||
    classification.category === 'navigation' ||
    classification.category === 'clip'
  ) {
    return allow()
  }

  if (classification.category === 'camera') {
    return evaluateCameraIntent(context, classification)
  }

  // Auto Key can always be disarmed, including from Rig, to clean up.
  if (context.intent === 'auto-key-disable') {
    return allow()
  }

  if (
    classification.requiredSubmode !== null &&
    context.submode !== classification.requiredSubmode
  ) {
    return block(
      'wrong-submode',
      wrongSubmodeReason(context.intent, classification.requiredSubmode),
    )
  }

  // Arming Auto Key is session-only and allowed in Pose even while a clip is
  // absent or playback is running, matching the timeline control.
  if (context.intent === 'auto-key-enable') {
    return allow()
  }

  // Turning off a pending Rig tool is cancellation and stays available even
  // under playback, locks or a missing selection.
  if (context.intent === 'rig-set-pivot' && context.pivotEnabled === true) {
    return allow()
  }
  if (context.intent === 'rig-begin-attach' && context.attachPending === true) {
    return allow()
  }

  if (context.playing === true) {
    return block(
      'playback',
      classification.category === 'rig'
        ? 'Pause playback before editing the rig.'
        : 'Pause playback before editing animation.',
    )
  }

  // The first failing example: keep Auto Key from being armed while a rest
  // pivot or other Rig edit runs.
  if (classification.category === 'rig' && context.autoKey === true) {
    return block('auto-key-armed', 'Turn off Auto Key before editing the rig.')
  }

  if (context.activeGesture === true || context.activeEdit === true) {
    return block(
      'active-gesture',
      classification.category === 'rig'
        ? 'Finish the active gesture or press Escape before editing the rig.'
        : 'Finish the active gesture or press Escape before editing animation.',
    )
  }

  if (context.intent === 'pose-reset-branch' && context.stagedPose === true) {
    return block('staged-pose', 'Apply or discard the staged pose before resetting a branch.')
  }

  switch (classification.category) {
    case 'rig':
      return evaluateRigIntent(context, classification)
    case 'pose-library':
      return evaluatePoseLibraryIntent(context, classification)
    case 'key':
      return evaluateKeyIntent(context, classification)
    case 'transform':
      return evaluateTransformIntent(context, classification)
    case 'bake':
      return evaluateBakeIntent(context, classification)
    default:
      return allow()
  }
}

/** Boolean convenience for callers that only need an enable/disable flag. */
export function canPerformAnimationEdit(
  context: AnimationEditPolicyContext,
): boolean {
  return evaluateAnimationEditPolicy(context).allowed
}

/** User-facing block reason, or null when the action is allowed. */
export function animationEditBlockReason(
  context: AnimationEditPolicyContext,
): string | null {
  return evaluateAnimationEditPolicy(context).reason
}

/** Current Rig/Pose selection; entry and project replacement default to Pose. */
export interface AnimationEditModeState {
  readonly submode: AnimationEditSubmode
}

export function createAnimationEditModeState(): AnimationEditModeState {
  return { submode: DEFAULT_ANIMATION_EDIT_SUBMODE }
}

export type AnimationEditModeAction =
  | { readonly type: 'enter-animate' }
  | { readonly type: 'select-submode'; readonly submode: AnimationEditSubmode }
  | { readonly type: 'project-replaced' }

/** Pending work that switching between Rig and Pose must not discard or bake. */
export interface AnimationEditModeContext {
  readonly activeGesture?: boolean
  readonly activeEdit?: boolean
  readonly stagedPose?: boolean
  readonly stagedPreview?: boolean
  readonly pivotEnabled?: boolean
  readonly attachPending?: boolean
  readonly autoKey?: boolean
}

export type AnimationEditModeTransitionResult =
  | {
      readonly ok: true
      readonly changed: boolean
      readonly state: AnimationEditModeState
      readonly reason: null
      readonly blocker: null
    }
  | {
      readonly ok: false
      readonly changed: false
      readonly state: AnimationEditModeState
      readonly reason: string
      readonly blocker: AnimationEditBlocker
    }

/**
 * Reduce one Rig/Pose transition. Entering Animate and replacing the project
 * return to the Pose default. Switching with pending work is blocked with an
 * actionable reason and keeps the current state; cancellation or explicit
 * commit/discard is required first, so a switch never bakes or discards.
 */
export function reduceAnimationEditMode(
  state: AnimationEditModeState,
  action: AnimationEditModeAction,
  context: AnimationEditModeContext = {},
): AnimationEditModeTransitionResult {
  if (action.type === 'enter-animate' || action.type === 'project-replaced') {
    const next: AnimationEditModeState = {
      submode: DEFAULT_ANIMATION_EDIT_SUBMODE,
    }
    if (state.submode === next.submode) {
      return {
        ok: true,
        changed: false,
        state,
        reason: null,
        blocker: null,
      }
    }
    return {
      ok: true,
      changed: true,
      state: next,
      reason: null,
      blocker: null,
    }
  }

  if (action.submode === state.submode) {
    return {
      ok: true,
      changed: false,
      state,
      reason: null,
      blocker: null,
    }
  }

  const reject = (
    blocker: AnimationEditBlocker,
    reason: string,
  ): AnimationEditModeTransitionResult => ({
    ok: false,
    changed: false,
    state,
    reason,
    blocker,
  })

  if (context.activeGesture === true || context.activeEdit === true) {
    return reject(
      'active-gesture',
      'Finish the active gesture or press Escape before switching between Rig and Pose.',
    )
  }
  if (context.stagedPose === true) {
    return reject(
      'staged-pose',
      'Add Keyframe to save or discard the staged pose before switching between Rig and Pose.',
    )
  }
  if (context.stagedPreview === true) {
    return reject(
      'staged-preview',
      'Commit or cancel the IK preview before switching between Rig and Pose.',
    )
  }
  if (context.pivotEnabled === true || context.attachPending === true) {
    return reject(
      'pending-rig-tool',
      'Cancel Set Pivot or Attach before switching between Rig and Pose.',
    )
  }
  if (action.submode === 'rig' && context.autoKey === true) {
    return reject(
      'auto-key-armed',
      'Turn off Auto Key before switching to Rig.',
    )
  }

  return {
    ok: true,
    changed: true,
    state: { submode: action.submode },
    reason: null,
    blocker: null,
  }
}
