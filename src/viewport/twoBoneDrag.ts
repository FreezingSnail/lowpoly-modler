/**
 * X16 trial: direct two-joint endpoint dragging in Pose (lowpoly-modler-c6e1.16).
 *
 * Pure planning layer between the viewport pointer and the existing analytic
 * solver (`twoBoneSolver`). It adds no new IK math: eligibility (rigid
 * root->joint->terminal chain, Pose submode, lock-free rotating joints) and a
 * drag session whose preview is recomputed per move and whose release yields
 * exactly one outcome — commit (reachable), reject (unreachable, preview was
 * clamped by the solver), or none (cancel / no move). Cancelling never
 * produces rotations to apply, so no transient keys can be written.
 *
 * Bend direction (disclosed trial choice): the bend plane is anchored at the
 * joint's world position when the drag starts (pole = joint, previousBend =
 * joint). The elbow/knee therefore keeps bending toward its current side;
 * the solver's own fallback (projected first segment) covers a straight limb
 * whose target is not collinear, and a collinear target forces height 0.
 */
import type { ProjectDocument, Quaternion, Vec3 } from '../editor/document'
import type { TargetBakePlan } from '../editor/animationTargetEdits'
import { findNode } from '../editor/groupNodes'
import { solveTwoBoneTarget, type TwoBoneResult } from '../editor/twoBoneSolver'
import { createParentWorldMatrix, type PoseOverrideMap } from '../scene/sceneMath'
import type { RigDisplayModel } from './rigDisplayModel'

export type TwoBoneDragBlockReason =
  | 'wrong-submode'
  | 'not-a-terminal-joint'
  | 'chain-too-short'
  | 'zero-length-segment'
  | 'locked-joint'
  | 'non-uniform-scale'
  | 'missing-node'

export interface TwoBoneChainSpec {
  readonly rootId: string
  readonly jointId: string
  readonly tipId: string
  /** World positions at drag start (current posed pivots). */
  readonly root: Vec3
  readonly joint: Vec3
  readonly tip: Vec3
  /** World matrix of the root's common parent (column-major). */
  readonly parentWorld: readonly number[]
  /** Current local rotations of the two rotating joints. */
  readonly rootRotation: Quaternion
  readonly jointRotation: Quaternion
  readonly lengths: readonly [number, number]
  /**
   * Effective local poses at drag start (manual staging included via
   * poseOverrides, else document values). Commit keys are built from this
   * snapshot plus the final preview rotations — never re-solved at release.
   */
  readonly startPoses: {
    readonly root: { readonly position: Vec3; readonly rotation: Quaternion; readonly scale: Vec3 }
    readonly joint: { readonly position: Vec3; readonly rotation: Quaternion; readonly scale: Vec3 }
  }
}

/** Distinct author-facing label per solver status (X16 repair). */
export function twoBoneStatusLabel(status: TwoBoneResult['status']): string {
  switch (status) {
    case 'reachable': return 'Within reach'
    case 'unreachable': return 'Beyond reach · endpoint clamped at the limb limit'
    case 'ambiguous-pole': return 'Cannot pose here (ambiguous bend)'
    case 'singular-transform': return 'Cannot pose here (singular parent transform)'
    case 'unsupported-shear': return 'Cannot pose here (sheared parent transform)'
    case 'zero-length': return 'Cannot pose here (zero-length segment)'
  }
}

export type TwoBoneChainResolution =
  | { readonly ok: true; readonly chain: TwoBoneChainSpec }
  | { readonly ok: false; readonly reason: TwoBoneDragBlockReason; readonly message: string }

export interface TwoBoneDragResolveInput {
  readonly document: ProjectDocument
  readonly model: RigDisplayModel
  readonly tipJointId: string
  /** True only in the Pose animation submode (Viewport gates on animateTool). */
  readonly poseSubmode: boolean
  readonly lockedJointIds?: readonly string[]
  readonly poseOverrides?: PoseOverrideMap
}

const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const finiteQuat = (q: Quaternion) => [q.x, q.y, q.z, q.w].every(Number.isFinite)

function fail(reason: TwoBoneDragBlockReason, message: string): TwoBoneChainResolution {
  return { ok: false, reason, message }
}

/** Resolve a rigid two-joint chain ending at `tipJointId`, or explain why not. */
export function resolveTwoBoneDragChain(input: TwoBoneDragResolveInput): TwoBoneChainResolution {
  if (!input.poseSubmode) {
    return fail('wrong-submode', 'Two-joint drag is available in Pose · switch from Rig to pose the limb')
  }
  const byId = new Map(input.model.joints.map((joint) => [joint.id, joint]))
  const tip = byId.get(input.tipJointId)
  if (tip === undefined) {
    return fail('missing-node', 'Dragged joint is not part of the rig')
  }
  if (!tip.isTerminal) {
    return fail('not-a-terminal-joint', 'Grab a hand or foot endpoint · this joint carries further joints')
  }
  if (tip.parentJointId === null) return fail('chain-too-short', 'Endpoint has no parent joint to pose with')
  const joint = byId.get(tip.parentJointId)
  if (joint === undefined || joint.parentJointId === null) {
    return fail('chain-too-short', 'Endpoint needs a parent joint and a root joint')
  }
  const root = byId.get(joint.parentJointId)
  if (root === undefined) return fail('missing-node', 'Limb root joint is missing')

  const locked = new Set(input.lockedJointIds ?? [])
  if (locked.has(root.id) || locked.has(joint.id)) {
    return fail('locked-joint', `Locked joint · unlock ${locked.has(root.id) ? root.name : joint.name} before posing the limb`)
  }
  if (joint.coincidentWithParent || tip.coincidentWithParent) {
    return fail('zero-length-segment', 'Limb segment has no length · joints share a pivot')
  }
  const a = dist(root.worldPosition, joint.worldPosition)
  const b = dist(joint.worldPosition, tip.worldPosition)
  if (!(a > 1e-9) || !(b > 1e-9)) {
    return fail('zero-length-segment', 'Limb segment has no length · joints share a pivot')
  }

  const rootNode = findNode(input.document, root.id)
  const jointNode = findNode(input.document, joint.id)
  const tipNode = findNode(input.document, tip.id)
  if (rootNode === undefined || jointNode === undefined || tipNode === undefined) {
    return fail('missing-node', 'Limb joint node is missing')
  }
  // Rigid chain in the chainBake sense: direct parent attachment, one node
  // per segment, so the existing bake commit path can apply the result.
  if (jointNode.parentGroupId !== root.id || tipNode.parentGroupId !== joint.id) {
    return fail('chain-too-short', 'Limb joints must be directly parented (root→joint→endpoint)')
  }
  const scaleOf = (id: string, node: typeof rootNode) => input.poseOverrides?.get(id)?.scale ?? node.scale
  for (const [id, node] of [[root.id, rootNode], [joint.id, jointNode]] as const) {
    const scale = scaleOf(id, node)
    if (scale.x <= 0 || Math.max(Math.abs(scale.x - scale.y), Math.abs(scale.x - scale.z)) > 1e-7) {
      return fail('non-uniform-scale', 'Use positive uniform scales on the two rotating joints')
    }
  }
  const rotationOf = (id: string, node: typeof rootNode) =>
    input.poseOverrides?.get(id)?.rotation ?? node.rotation
  const rootRotation = rotationOf(root.id, rootNode)
  const jointRotation = rotationOf(joint.id, jointNode)
  if (!finiteQuat(rootRotation) || !finiteQuat(jointRotation)) {
    return fail('missing-node', 'Limb joint rotation is not finite')
  }
  const parentWorld = createParentWorldMatrix(rootNode, input.document, input.poseOverrides)
  const startPoseOf = (id: string, node: typeof rootNode) => {
    const staged = input.poseOverrides?.get(id)
    return {
      position: { ...(staged?.position ?? node.position) },
      rotation: { ...(staged?.rotation ?? node.rotation) },
      scale: { ...(staged?.scale ?? node.scale) },
    }
  }
  return {
    ok: true,
    chain: {
      rootId: root.id,
      jointId: joint.id,
      tipId: tip.id,
      root: { ...root.worldPosition },
      joint: { ...joint.worldPosition },
      tip: { ...tip.worldPosition },
      parentWorld: parentWorld.toArray(),
      rootRotation: { ...rootRotation },
      jointRotation: { ...jointRotation },
      lengths: [a, b],
      startPoses: { root: startPoseOf(root.id, rootNode), joint: startPoseOf(joint.id, jointNode) },
    },
  }
}

export type TwoBoneDragOutcome =
  | {
      readonly kind: 'commit'
      readonly preview: TwoBoneResult
      /** Requested pointer target (world). */
      readonly target: Vec3
    }
  | { readonly kind: 'reject'; readonly preview: TwoBoneResult; readonly target: Vec3; readonly reason: string }
  | { readonly kind: 'none'; readonly reason: 'cancelled' | 'no-move' }

export interface TwoBoneDragSession {
  readonly chain: TwoBoneChainSpec
  /** Deterministic bend anchor disclosed to the author: the start joint. */
  readonly bendAnchor: Vec3
  /** Whole frame captured at drag start; commit only applies at this frame. */
  readonly capturedFrame: number
  /** Clip + document revision captured at drag start; commit gates on both. */
  readonly capturedClipId: string
  readonly capturedRevision: number
  move(targetWorld: Vec3): TwoBoneResult
  lastPreview(): TwoBoneResult | null
  /** True once any move produced a preview the host staged poses for. */
  hasPreviewed(): boolean
  /** Release outcome: exactly one commit path, or none. */
  release(): TwoBoneDragOutcome
  cancel(): TwoBoneDragOutcome
}

export function createTwoBoneDragSession(
  chain: TwoBoneChainSpec,
  capturedFrame = 0,
  capturedClipId = '',
  capturedRevision = -1,
): TwoBoneDragSession {
  let last: TwoBoneResult | null = null
  let lastTarget: Vec3 | null = null
  let moved = false
  let previewed = false
  const bendAnchor = { ...chain.joint }
  return {
    chain,
    bendAnchor,
    capturedFrame,
    capturedClipId,
    capturedRevision,
    move(targetWorld) {
      const result = solveTwoBoneTarget({
        root: chain.root,
        joint: chain.joint,
        tip: chain.tip,
        target: { ...targetWorld },
        pole: bendAnchor,
        parentWorld: chain.parentWorld,
        previousBend: bendAnchor,
        rootRotation: chain.rootRotation,
        jointRotation: chain.jointRotation,
      })
      last = result
      lastTarget = { ...targetWorld }
      previewed = true
      if (dist(targetWorld, chain.tip) > 1e-9) moved = true
      return result
    },
    lastPreview: () => last,
    hasPreviewed: () => previewed,
    release() {
      if (last === null || lastTarget === null || !moved) return { kind: 'none', reason: 'no-move' }
      if (last.status === 'reachable') return { kind: 'commit', preview: last, target: lastTarget }
      return {
        kind: 'reject',
        preview: last,
        target: lastTarget,
        reason: `${twoBoneStatusLabel(last.status)} · no key written`,
      }
    },
    cancel() {
      last = null
      lastTarget = null
      moved = false
      previewed = false
      return { kind: 'none', reason: 'cancelled' }
    },
  }
}

/** Payload handed to the host on preview/commit/cancel of one drag. */
export interface TwoBoneDragPayload {
  readonly rootId: string
  readonly jointId: string
  readonly tipId: string
  readonly status: TwoBoneResult['status']
  /** True when the solver clamped the endpoint short of the request. */
  readonly limited: boolean
  readonly rootRotation: Quaternion
  readonly jointRotation: Quaternion
  readonly achieved: Vec3
  readonly requested: Vec3
  readonly error: number
  readonly lengths: readonly [number, number]
  /** Bend anchor (drag-start joint world) — the disclosed pole choice. */
  readonly bendAnchor: Vec3
  /** Whole frame captured at drag start (snapPausedFrame semantics). */
  readonly frame: number
  /** Effective start poses captured at drag start (manual staging included). */
  readonly startPoses: TwoBoneChainSpec['startPoses']
  /** Distinct label for this preview's solver status. */
  readonly statusLabel: string
  /** Clip + document revision captured at drag start. */
  readonly clipId: string
  readonly revision: number
}

export function twoBoneDragPayload(
  chain: TwoBoneChainSpec,
  target: Vec3,
  preview: TwoBoneResult,
  capturedFrame = 0,
  capturedClipId = '',
  capturedRevision = -1,
): TwoBoneDragPayload {
  return {
    rootId: chain.rootId,
    jointId: chain.jointId,
    tipId: chain.tipId,
    status: preview.status,
    limited: preview.status !== 'reachable',
    rootRotation: preview.rootRotation,
    jointRotation: preview.jointRotation,
    achieved: preview.achieved,
    requested: { ...target },
    error: preview.error,
    lengths: preview.lengths,
    bendAnchor: { ...chain.joint },
    frame: capturedFrame,
    startPoses: chain.startPoses,
    statusLabel: twoBoneStatusLabel(preview.status),
    clipId: capturedClipId,
    revision: capturedRevision,
  }
}

/** Scoped cancel: carries the chain ids so hosts clear only their own staging. */
export interface TwoBoneDragCancelPayload {
  readonly reason: string
  readonly rootId: string
  readonly jointId: string
  readonly tipId: string
  /** False for a sub-threshold click (nothing was staged by this drag). */
  readonly previewed: boolean
}

export function twoBoneDragCancelPayload(
  chain: TwoBoneChainSpec,
  reason: string,
  previewed: boolean,
): TwoBoneDragCancelPayload {
  return { reason, rootId: chain.rootId, jointId: chain.jointId, tipId: chain.tipId, previewed }
}

/**
 * Fresh-context commit decision (X16 repair BLOCKER 1). Deliberately NOT the
 * bake-commit policy intent: that reads render-time context (stagedPose /
 * stagedPreview) which is stale precisely because this drag staged a preview.
 * The host supplies values from the live workspace snapshot at release.
 */
export interface TwoBoneCommitContext {
  readonly capturedFrame: number
  readonly currentFrame: number
  readonly playing: boolean
  readonly hasClip: boolean
  readonly sessionEditing: boolean
  readonly status: TwoBoneResult['status']
  /** Root or joint locked OR hidden per current per-node checks. */
  readonly chainLockedOrHidden: boolean
  /** Clip + document revision captured at drag start vs fresh at release. */
  readonly capturedClipId: string
  readonly currentClipId: string | null
  readonly capturedRevision: number
  readonly currentRevision: number
}

export type TwoBoneCommitDecision =
  | { readonly decision: 'commit' }
  | { readonly decision: 'reject'; readonly reason: string }

export function evaluateTwoBoneCommit(ctx: TwoBoneCommitContext): TwoBoneCommitDecision {
  if (!ctx.hasClip) return { decision: 'reject', reason: 'No active clip · limb drag not keyed' }
  if (ctx.playing) return { decision: 'reject', reason: 'Playback is running · limb drag not keyed' }
  if (ctx.sessionEditing) return { decision: 'reject', reason: 'Finish the current edit · limb drag not keyed' }
  if (ctx.currentClipId !== ctx.capturedClipId || ctx.currentRevision !== ctx.capturedRevision) {
    return { decision: 'reject', reason: 'Clip or document changed during the drag · limb drag not keyed' }
  }
  if (Math.round(ctx.currentFrame) !== ctx.capturedFrame) {
    return {
      decision: 'reject',
      reason: `Frame changed during the drag (now ${Math.round(ctx.currentFrame)}, drag started at ${ctx.capturedFrame}) · limb drag not keyed`,
    }
  }
  if (ctx.chainLockedOrHidden) return { decision: 'reject', reason: 'Locked or hidden joint · limb drag not keyed' }
  if (ctx.status !== 'reachable') {
    return { decision: 'reject', reason: `${twoBoneStatusLabel(ctx.status)} · limb drag not keyed` }
  }
  return { decision: 'commit' }
}

/**
 * Build the one key-pair bake plan from the captured snapshot + final preview
 * rotations. No re-solve at release: the applied pose is the previewed pose.
 */
export function buildTwoBoneCommitPlan(
  payload: TwoBoneDragPayload,
  clipId: string,
  revision: number,
): TargetBakePlan {
  const key = (
    start: TwoBoneChainSpec['startPoses']['root'],
    rotation: Quaternion,
  ) => ({
    frame: payload.frame,
    position: { ...start.position },
    rotation: { ...rotation },
    scale: { ...start.scale },
  })
  return {
    clipId,
    keys: [
      { nodeId: payload.rootId, key: key(payload.startPoses.root, payload.rootRotation) },
      { nodeId: payload.jointId, key: key(payload.startPoses.joint, payload.jointRotation) },
    ],
    baseRevision: revision,
    currentRevision: revision,
  }
}

/**
 * Blur path (MAJOR 3): given the session active at blur time, produce the
 * single scoped cancel payload, or null when no two-bone drag is active.
 * Nulling the caller's session reference makes a second blur a no-op.
 */
export function twoBoneBlurCancel(
  session: TwoBoneDragSession | null,
): TwoBoneDragCancelPayload | null {
  if (session === null) return null
  const previewed = session.hasPreviewed()
  session.cancel()
  return twoBoneDragCancelPayload(
    session.chain,
    'Two-joint drag cancelled (window lost focus) · no key written',
    previewed,
  )
}
