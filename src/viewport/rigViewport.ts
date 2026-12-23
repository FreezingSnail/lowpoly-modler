/**
 * Pure viewport integration helpers for the editor-only rig overlay (vxdf.7).
 *
 * Consumes the stable ids published by `rigDisplayModel` (vxdf.6) and the
 * explicit hit targets published by `rigOverlay`/`rigPicking` (vxdf.16).
 * Nothing here mutates the project document, undo stack, export materials or
 * scene graph. All state is derived from the session display preferences and
 * existing session part visibility/lock masks.
 */

import type { ProjectDocument } from '../editor/document'
import { groupIdsWithLockedDescendantParts } from '../editor/editability'
import type { EffectiveViewportDisplay } from '../ui/viewportDisplay'
import type { RigDisplayModel } from './rigDisplayModel'
import type { RigBoneStyle, RigHitTarget } from './rigOverlay'
import {
  pickRigTarget,
  type RigPickOptions,
  type RigPickResult,
} from './rigPicking'

export const RIG_BONE_STYLES: readonly RigBoneStyle[] = [
  'stick',
  'octahedral',
  'wire',
]

export const RIG_BONE_STYLE_LABELS: Readonly<Record<RigBoneStyle, string>> = {
  stick: 'Stick',
  octahedral: 'Octahedral',
  wire: 'Wire',
}

export function isRigBoneStyle(value: unknown): value is RigBoneStyle {
  return value === 'stick' || value === 'octahedral' || value === 'wire'
}

/** Session-only editor overlay preferences for bones (never persisted). */
export interface RigViewportPreferences {
  readonly style: RigBoneStyle
  readonly boneXray: boolean
  readonly showJoints: boolean
  readonly showLabels: boolean
  readonly showAxes: boolean
}

export type RigViewportPreferencesPatch = Partial<RigViewportPreferences>

export const DEFAULT_RIG_VIEWPORT_PREFERENCES: RigViewportPreferences = {
  style: 'octahedral',
  boneXray: false,
  showJoints: true,
  showLabels: false,
  showAxes: false,
}

/**
 * Merge one preference patch, rejecting invalid values and returning the same
 * object when nothing changed.
 */
export function mergeRigViewportPreferences(
  current: RigViewportPreferences,
  patch: RigViewportPreferencesPatch,
): RigViewportPreferences {
  const style = isRigBoneStyle(patch.style) ? patch.style : current.style
  const boneXray =
    typeof patch.boneXray === 'boolean' ? patch.boneXray : current.boneXray
  const showJoints =
    typeof patch.showJoints === 'boolean' ? patch.showJoints : current.showJoints
  const showLabels =
    typeof patch.showLabels === 'boolean' ? patch.showLabels : current.showLabels
  const showAxes =
    typeof patch.showAxes === 'boolean' ? patch.showAxes : current.showAxes
  if (
    style === current.style &&
    boneXray === current.boneXray &&
    showJoints === current.showJoints &&
    showLabels === current.showLabels &&
    showAxes === current.showAxes
  ) {
    return current
  }
  return { style, boneXray, showJoints, showLabels, showAxes }
}

export type RigViewportEditorMode = 'object' | 'shape' | 'paint' | 'animate'

export type RigViewportGateReason =
  | 'clean-view'
  | 'bones-off'
  | 'rig-overlay-off'
  | 'outside-animate'
  | null

export interface RigViewportGate {
  /** Overlay geometry is drawn (bones stay visible outside Animate). */
  readonly visible: boolean
  /** Rig controls accept pointer picking (only inside Animate). */
  readonly pickable: boolean
  readonly reason: RigViewportGateReason
}

export interface RigViewportGateInput {
  readonly mode: RigViewportEditorMode
  readonly display: Pick<
    EffectiveViewportDisplay,
    'bones' | 'overlays' | 'cleanView'
  >
}

/**
 * Resolve overlay visibility and picking eligibility. Clean View, the global
 * Bones switch and the Rig overlay preference suppress both drawing and
 * picking; outside Animate bones remain visual only. Mesh Wireframe / X-Ray
 * modes are deliberately absent: bone X-Ray is an independent preference.
 */
export function resolveRigViewportGate(
  input: RigViewportGateInput,
): RigViewportGate {
  if (input.display.cleanView) {
    return { visible: false, pickable: false, reason: 'clean-view' }
  }
  if (!input.display.bones) {
    return { visible: false, pickable: false, reason: 'bones-off' }
  }
  if (!input.display.overlays.rig) {
    return { visible: false, pickable: false, reason: 'rig-overlay-off' }
  }
  if (input.mode !== 'animate') {
    return { visible: true, pickable: false, reason: 'outside-animate' }
  }
  return { visible: true, pickable: true, reason: null }
}

export type RigViewportIdCollection =
  | ReadonlySet<string>
  | readonly string[]

/** Session-only overlay filter; never changes document hierarchy. */
export type RigDisplayScope =
  | { readonly kind: 'all' }
  | {
      readonly kind: 'hierarchy'
      readonly rootJointId: string
      readonly excludeRootPivot: boolean
    }

export function selectedHierarchyScope(
  model: RigDisplayModel,
  groupId: string | null,
  partId: string | null,
): Extract<RigDisplayScope, { kind: 'hierarchy' }> | null {
  for (const id of [groupId, partId]) {
    if (id === null) continue
    const joint = model.joints.find(candidate => candidate.id === id)
    if (joint) {
      // A leaf has no descendant to display if its own pivot is excluded.
      return { kind: 'hierarchy', rootJointId: id, excludeRootPivot: !joint.isTerminal }
    }
  }
  return null
}

function toIdSet(
  ids: RigViewportIdCollection | null | undefined,
): ReadonlySet<string> {
  if (ids === undefined || ids === null) {
    return new Set<string>()
  }
  return ids instanceof Set ? ids : new Set(ids)
}

function uniqueInOrder(ids: Iterable<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

export interface RigViewportMaskInput {
  readonly document: ProjectDocument
  readonly model: RigDisplayModel
  readonly hiddenPartIds?: RigViewportIdCollection
  readonly lockedPartIds?: RigViewportIdCollection
  readonly hiddenJointIds?: RigViewportIdCollection
  readonly hiddenSegmentIds?: RigViewportIdCollection
  /** Effective isolation allowlist; hidden ids still win. */
  readonly visibleJointIds?: RigViewportIdCollection
  /** Convenience inclusive-branch isolation root from the rig tree (.8). */
  readonly isolatedJointId?: string | null
  /** Optional display-only selected hierarchy scope, intersected with masks. */
  readonly displayScope?: RigDisplayScope
  readonly lockedJointIds?: RigViewportIdCollection
  readonly lockedSegmentIds?: RigViewportIdCollection
}

export interface RigViewportMasks {
  readonly hiddenJointIds: readonly string[]
  readonly hiddenSegmentIds: readonly string[]
  /** Undefined means no isolation allowlist is active. */
  readonly visibleJointIds: readonly string[] | undefined
  readonly lockedJointIds: readonly string[]
  readonly lockedSegmentIds: readonly string[]
}

function branchJointIds(
  model: RigDisplayModel,
  rootJointId: string,
): string[] {
  const jointById = new Map(model.joints.map((joint) => [joint.id, joint]))
  if (!jointById.has(rootJointId)) {
    return []
  }
  const result: string[] = []
  const seen = new Set<string>()
  const stack = [rootJointId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (seen.has(current)) continue
    seen.add(current)
    const joint = jointById.get(current)
    if (joint === undefined) continue
    result.push(current)
    for (let index = joint.childJointIds.length - 1; index >= 0; index -= 1) {
      stack.push(joint.childJointIds[index] as string)
    }
  }
  return result
}

/**
 * Translate session part visibility/lock masks plus optional rig hierarchy
 * masks into overlay ids. Explicit/derived hidden ids inherit to descendants
 * independent of joint ordering. Locked part joints indicate a visible lock;
 * a group bone is locked when any part anywhere below it is locked, matching
 * `groupHasLockedPart`/`canTransformNode`.
 */
export function resolveRigViewportMasks(
  input: RigViewportMaskInput,
): RigViewportMasks {
  const { model } = input
  const hiddenPartIds = toIdSet(input.hiddenPartIds)
  const lockedPartIds = toIdSet(input.lockedPartIds)
  const explicitHidden = toIdSet(input.hiddenJointIds)
  const explicitLocked = toIdSet(input.lockedJointIds)
  const explicitHiddenSegments = toIdSet(input.hiddenSegmentIds)
  const explicitLockedSegments = toIdSet(input.lockedSegmentIds)

  const hiddenSeeds = new Set<string>()
  for (const joint of model.joints) {
    if (
      explicitHidden.has(joint.id) ||
      (joint.kind === 'part' && hiddenPartIds.has(joint.id))
    ) {
      hiddenSeeds.add(joint.id)
    }
  }
  const hiddenSet = new Set<string>(hiddenSeeds)
  let changed = true
  while (changed) {
    changed = false
    for (const joint of model.joints) {
      if (hiddenSet.has(joint.id)) continue
      const parentHidden =
        joint.parentJointId !== null && hiddenSet.has(joint.parentJointId)
      if (parentHidden) {
        hiddenSet.add(joint.id)
        changed = true
      }
    }
  }

  // A group bone is locked by any locked part in its full descendant
  // hierarchy (document group tree), so ancestors match group edit policy.
  // Computed once per call (memoized by document + locked profile in
  // editability) instead of rescanning descendants per group joint.
  const lockedGroupIds = groupIdsWithLockedDescendantParts(
    input.document,
    lockedPartIds,
  )
  const lockedSet = new Set<string>()
  for (const joint of model.joints) {
    if (explicitLocked.has(joint.id)) {
      lockedSet.add(joint.id)
      continue
    }
    if (joint.kind === 'part') {
      if (lockedPartIds.has(joint.id)) {
        lockedSet.add(joint.id)
      }
      continue
    }
    if (lockedGroupIds.has(joint.id)) {
      lockedSet.add(joint.id)
    }
  }

  let visibleJointIds: string[] | undefined
  let existingAllowlist: Set<string> | null = null
  if (
    typeof input.isolatedJointId === 'string' &&
    input.isolatedJointId !== ''
  ) {
    existingAllowlist = new Set(branchJointIds(model, input.isolatedJointId))
  }
  if (input.visibleJointIds !== undefined) {
    const visibleAllowlist = new Set(toIdSet(input.visibleJointIds))
    existingAllowlist = existingAllowlist === null
      ? visibleAllowlist
      : new Set([...existingAllowlist].filter((id) => visibleAllowlist.has(id)))
  }
  const scope = input.displayScope
  if (scope?.kind === 'hierarchy') {
    const scopedIds = new Set(branchJointIds(model, scope.rootJointId))
    if (scope.excludeRootPivot) scopedIds.delete(scope.rootJointId)
    visibleJointIds = [...scopedIds].filter(
      (id) => existingAllowlist === null || existingAllowlist.has(id),
    )
  } else if (existingAllowlist !== null) {
    visibleJointIds = uniqueInOrder(existingAllowlist)
  }

  const hiddenJointIds = model.joints
    .filter((joint) => hiddenSet.has(joint.id))
    .map((joint) => joint.id)
  const lockedJointIds = model.joints
    .filter((joint) => lockedSet.has(joint.id))
    .map((joint) => joint.id)
  const hiddenSegmentIds = uniqueInOrder(
    model.segmentIds.filter((segmentId) =>
      explicitHiddenSegments.has(segmentId),
    ),
  )
  const lockedSegmentIds = uniqueInOrder(
    model.segmentIds.filter((segmentId) =>
      explicitLockedSegments.has(segmentId),
    ),
  )

  return {
    hiddenJointIds,
    hiddenSegmentIds,
    visibleJointIds,
    lockedJointIds,
    lockedSegmentIds,
  }
}

/**
 * Map selected live node ids to stable rig joint ids for overlay selection.
 * A selected geometry part highlights the joint that owns it; unassociated
 * unrigged parts map to nothing and stay ordinary mesh selections.
 */
export function resolveRigSelectedIds(
  model: RigDisplayModel,
  selectedNodeIds: readonly string[],
): string[] {
  const jointIds = new Set(model.jointIds)
  const ownerByGeometryId = new Map<string, string>()
  for (const joint of model.joints) {
    for (const geometryId of joint.geometryIds) {
      if (!ownerByGeometryId.has(geometryId)) {
        ownerByGeometryId.set(geometryId, joint.id)
      }
    }
  }
  const result: string[] = []
  const seen = new Set<string>()
  for (const nodeId of selectedNodeIds) {
    const mapped = jointIds.has(nodeId)
      ? nodeId
      : ownerByGeometryId.get(nodeId) ?? null
    if (mapped === null || seen.has(mapped)) continue
    seen.add(mapped)
    result.push(mapped)
  }
  return result
}

export interface RigViewportPickInput {
  readonly gate: RigViewportGate
  readonly clickButton: boolean
  readonly targets: readonly RigHitTarget[]
  readonly pickOptions: RigPickOptions
}

/**
 * Viewport rig picking gate. Only a plain selection click inside Animate with
 * an eligible (visible, unlocked, non-isolated) rig overlay can return a rig
 * target; paint/shape/other-mode pointer paths receive null and keep their
 * existing mesh/tool hit results.
 */
export function pickRigViewportTarget(
  input: RigViewportPickInput,
): RigPickResult | null {
  if (!input.clickButton || !input.gate.visible || !input.gate.pickable) {
    return null
  }
  const hit = pickRigTarget(input.targets, input.pickOptions)
  if (hit === null) {
    return null
  }
  const target = input.targets.find((candidate) => candidate.id === hit.id)
  if (target === undefined || target.locked) {
    return null
  }
  return hit
}
