/**
 * View-model for the pose-motion authoring panel (A1 repair).
 *
 * Pure builder over `editor/poseMotionAuthoring`: plans a two-bone or
 * planted-point bake, applies it hypothetically to a clone, and reviews the
 * result at every presentation rate (24/30/60/120 Hz) so sampling density is
 * the only thing that changes — never duration, contact times, or drift.
 * The panel renders this model; App wiring stays with the integration
 * specialist via the `onBake` callback contract in PoseMotionAuthoringPanel.
 */
import type { ProjectDocument, Vec3 } from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  PLANTED_DRIFT_TOLERANCE, PRESENTATION_HZ, bakePoseMotionEdit, planPlantedPointBake,
  planTwoBoneBake, reviewPlantedContacts, reviewPoseMotion,
  type PlantedContactReview, type PoseMotionPlan, type PoseMotionReview,
} from '../editor/poseMotionAuthoring'
import * as THREE from 'three'

export type PoseMotionMode = 'two-bone' | 'planted'

export interface PoseMotionAuthoringInput {
  document: ProjectDocument
  activeClipId?: string | null
  /** Currently selected node; seeds the tip (two-bone) or planted node. */
  selectedNodeId?: string | null
  mode?: PoseMotionMode
  /** Two-bone chain; omitted parts are inferred from `selectedNodeId`/tip. */
  rootId?: string
  jointId?: string
  tipId?: string
  /** Planted mode node (defaults to selected node). */
  nodeId?: string
  startFrame?: number
  endFrame?: number
  /** World-space target / planted point (constant or per-frame). Defaults to tip/node rest world point. */
  target?: Vec3 | ((frame: number) => Vec3)
  /** World-space pole (constant or per-frame). Defaults to 2 m above joint rest world point. */
  pole?: Vec3 | ((frame: number) => Vec3)
  localPoint?: Vec3
  hz?: number
  overwrite?: boolean
  lockedNodeIds?: readonly string[]
  disabledReason?: string
  /** Revision pinned into the bake edit; App passes the session revision. */
  baseRevision?: number
}

export interface PlantedRateSummary {
  hz: number
  durationSeconds: number
  startSecond: number
  endSecond: number
  sampleCount: number
  maxDrift: number
  withinTolerance: boolean
}

export interface PoseMotionViewModel {
  mode: PoseMotionMode
  clipId: string | null
  ready: boolean
  /** Human-readable blocker; empty when ready. */
  disabledReason: string
  error: string | null
  startFrame: number
  endFrame: number
  target: Vec3 | null
  pole: Vec3 | null
  affectedNodeIds: readonly string[]
  replacedKeyCount: number
  requiresOverwrite: boolean
  overwrite: boolean
  canBake: boolean
  bakeLabel: string
  /** Per-frame two-bone status/pole/target/error (planted: constant). */
  diagnostics: PoseMotionPlan['diagnostics']
  reachableCount: number
  unreachableCount: number
  maxTargetError: number
  motionArcs: readonly { nodeId: string; arcLength: number; pointCount: number }[]
  markerTimesSeconds: PoseMotionPlan['markerTimesSeconds']
  loopClosed: boolean
  loopMismatchNodeIds: readonly string[]
  rootDisplacement: PoseMotionReview['rootDisplacement'] | null
  rootDisplacementDistance: number | null
  durationSeconds: number | null
  intervalsByHz: Readonly<Record<number, number>>
  plantedByHz: readonly PlantedRateSummary[]
  /** Full-rate planted review detail for the selected Hz. */
  plantedReview: PlantedContactReview | null
  plan: PoseMotionPlan | null
  review: PoseMotionReview | null
}

type AnyNode = ProjectDocument['groups'][number] | ProjectDocument['parts'][number]

function findNode(document: ProjectDocument, id: string): AnyNode | undefined {
  return document.groups.find((g) => g.id === id) ?? document.parts.find((p) => p.id === id)
}

function restWorldPoint(document: ProjectDocument, nodeId: string, localPoint?: Vec3): Vec3 {
  const node = findNode(document, nodeId)
  if (!node) throw new Error(`unknown node "${nodeId}"`)
  const matrix = createNodeWorldMatrix(node, document, new Map())
  const p = new THREE.Vector3().copy(localPoint ?? node.pivot).applyMatrix4(matrix)
  return { x: p.x, y: p.y, z: p.z }
}

function emptyVm(input: PoseMotionAuthoringInput, reason: string, error: string | null = null): PoseMotionViewModel {
  return {
    mode: input.mode ?? 'two-bone', clipId: input.activeClipId ?? null, ready: false,
    disabledReason: reason, error, startFrame: input.startFrame ?? 0, endFrame: input.endFrame ?? 0,
    target: (typeof input.target === 'function' ? input.target(input.startFrame ?? 0) : input.target) ?? null,
    pole: (typeof input.pole === 'function' ? input.pole(input.startFrame ?? 0) : input.pole) ?? null, affectedNodeIds: [], replacedKeyCount: 0,
    requiresOverwrite: false, overwrite: input.overwrite === true, canBake: false,
    bakeLabel: 'Bake pose motion', diagnostics: [], reachableCount: 0, unreachableCount: 0,
    maxTargetError: 0, motionArcs: [], markerTimesSeconds: [], loopClosed: false,
    loopMismatchNodeIds: [], rootDisplacement: null, rootDisplacementDistance: null,
    durationSeconds: null, intervalsByHz: {}, plantedByHz: [], plantedReview: null, plan: null, review: null,
  }
}

/** Infer root>joint>tip from a tip (or its ancestors) when not given explicitly. */
export function inferTwoBoneChain(
  document: ProjectDocument,
  spec: { rootId?: string; jointId?: string; tipId?: string; selectedNodeId?: string | null },
): { rootId: string; jointId: string; tipId: string } {
  const tipId = spec.tipId ?? spec.selectedNodeId ?? undefined
  if (!tipId) throw new Error('select a tip node, or pass root/joint/tip ids')
  const tip = findNode(document, tipId)
  if (!tip) throw new Error(`unknown node "${tipId}"`)
  const jointId = spec.jointId ?? tip.parentGroupId ?? undefined
  if (!jointId) throw new Error(`"${tipId}" has no parent joint; select a nested tip or pass jointId`)
  const joint = findNode(document, jointId)
  if (!joint) throw new Error(`unknown node "${jointId}"`)
  const rootId = spec.rootId ?? joint.parentGroupId ?? undefined
  if (!rootId) throw new Error(`"${jointId}" has no parent root; select a deeper chain or pass rootId`)
  return { rootId, jointId, tipId }
}

export function buildPoseMotionViewModel(input: PoseMotionAuthoringInput): PoseMotionViewModel {
  const { document } = input
  if (input.disabledReason) return emptyVm(input, input.disabledReason)
  const clipId = input.activeClipId ?? document.clips[0]?.id ?? null
  if (!clipId) return emptyVm(input, 'No animation clip is active. Create or select a clip first.')
  const clip = document.clips.find((c) => c.id === clipId)
  if (!clip) return emptyVm(input, `Unknown clip "${clipId}".`)
  const startFrame = input.startFrame ?? 0
  const endFrame = input.endFrame ?? clip.endFrame
  const hz = input.hz ?? 60
  const mode = input.mode ?? 'two-bone'
  const baseRevision = input.baseRevision ?? 0
  try {
    let plan: PoseMotionPlan
    let contactNodeId: string
    let worldPoint: Vec3
    let pole: Vec3 | ((frame: number) => Vec3) | null = null
    let affected: string[]
    if (mode === 'planted') {
      const nodeId = input.nodeId ?? input.selectedNodeId ?? undefined
      if (!nodeId) throw new Error('select a root-level node to plant, or pass nodeId')
      worldPoint = (typeof input.target === 'function' ? input.target(startFrame) : input.target) ?? restWorldPoint(document, nodeId, input.localPoint)
      plan = planPlantedPointBake(document, {
        clipId, nodeId, startFrame, endFrame, worldPoint,
        ...(input.localPoint ? { localPoint: input.localPoint } : {}),
      })
      contactNodeId = nodeId
      affected = [nodeId]
    } else {
      const chain = inferTwoBoneChain(document, input)
      worldPoint = (typeof input.target === 'function' ? input.target(startFrame) : input.target) ?? restWorldPoint(document, chain.tipId)
      const jointWorld = restWorldPoint(document, chain.jointId)
      pole = input.pole ?? { x: jointWorld.x, y: jointWorld.y + 2, z: jointWorld.z }
      plan = planTwoBoneBake(document, {
        clipId, ...chain, startFrame, endFrame,
        target: typeof input.target === 'function' ? input.target : worldPoint, pole,
      })
      contactNodeId = chain.tipId
      affected = [chain.rootId, chain.jointId]
    }
    const locked = (input.lockedNodeIds ?? []).filter((id) => affected.includes(id))
    const requiresOverwrite = plan.replacedKeyCount > 0
    const overwrite = input.overwrite === true
    // Hypothetical baked document for review only; the real bake goes through onBake.
    const baked = bakePoseMotionEdit(plan, { baseRevision, currentRevision: baseRevision, overwrite: true })(
      structuredClone(document),
    )
    const plantedByHz: PlantedRateSummary[] = (PRESENTATION_HZ as readonly number[]).map((rate) => {
      const review = reviewPlantedContacts(baked, clipId, [{
        nodeId: contactNodeId, startFrame, endFrame, worldPoint,
        ...(input.localPoint && mode === 'planted' ? { localPoint: input.localPoint } : {}),
      }], rate)[0]!
      return {
        hz: rate, durationSeconds: review.endSecond - review.startSecond,
        startSecond: review.startSecond, endSecond: review.endSecond,
        sampleCount: review.samples.length, maxDrift: review.maxDrift,
        withinTolerance: review.withinTolerance,
      }
    })
    const plantedReview = reviewPlantedContacts(baked, clipId, [{
      nodeId: contactNodeId, startFrame, endFrame, worldPoint,
      ...(input.localPoint && mode === 'planted' ? { localPoint: input.localPoint } : {}),
    }], hz)[0] ?? null
    const review = reviewPoseMotion(baked, clipId, { contactNodeIds: [contactNodeId], rootNodeId: affected[0] })
    const blocked = locked.length > 0
      ? `Locked node(s) ${locked.join(', ')} cannot be baked.`
      : requiresOverwrite && !overwrite
        ? `${plan.replacedKeyCount} existing key(s) would be replaced — tick overwrite to bake.`
        : ''
    const reachableCount = plan.diagnostics.filter((d) => d.reachable).length
    return {
      mode, clipId, ready: !blocked, disabledReason: blocked, error: null,
      startFrame, endFrame, target: worldPoint, pole: (typeof pole === 'function' ? pole(startFrame) : pole),
      affectedNodeIds: affected, replacedKeyCount: plan.replacedKeyCount,
      requiresOverwrite, overwrite, canBake: !blocked,
      bakeLabel: mode === 'planted' ? 'Bake planted point (one undo step)' : 'Bake two-bone reach (one undo step)',
      diagnostics: plan.diagnostics, reachableCount,
      unreachableCount: plan.diagnostics.length - reachableCount,
      maxTargetError: plan.diagnostics.reduce((m, d) => Math.max(m, d.error), 0),
      motionArcs: plan.motionArcs.map((a) => ({ nodeId: a.nodeId, arcLength: a.arcLength, pointCount: a.points.length })),
      markerTimesSeconds: plan.markerTimesSeconds,
      loopClosed: review.loopClosure.closed,
      loopMismatchNodeIds: review.loopClosure.mismatches.map((m) => m.nodeId),
      rootDisplacement: review.rootDisplacement,
      rootDisplacementDistance: review.endpoints.root?.distance ?? null,
      durationSeconds: review.durationSeconds, intervalsByHz: review.intervalsByHz,
      plantedByHz, plantedReview, plan, review,
    }
  } catch (err) {
    return emptyVm(input, err instanceof Error ? err.message : String(err), err instanceof Error ? err.message : String(err))
  }
}

/**
 * Build the single undoable bake edit for a ready view-model. Throws when the
 * model is not bakeable or replacements lack explicit overwrite consent.
 */
export function buildPoseMotionBakeEdit(
  vm: PoseMotionViewModel,
  baseRevision: number,
): { edit: DocumentEdit; label: string } {
  if (!vm.plan) throw new Error(vm.disabledReason || 'pose motion plan is not ready')
  if (vm.replacedKeyCount > 0 && !vm.overwrite) {
    throw new Error(`bake would replace ${vm.replacedKeyCount} key(s); confirm overwrite explicitly`)
  }
  return {
    edit: bakePoseMotionEdit(vm.plan, { baseRevision, currentRevision: baseRevision, overwrite: vm.overwrite }),
    label: vm.bakeLabel,
  }
}

export { PLANTED_DRIFT_TOLERANCE }
