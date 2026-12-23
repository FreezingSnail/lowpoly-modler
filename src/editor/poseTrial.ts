/**
 * X14 usability trial: discoverable saved poses.
 *
 * Pure planning layer over the existing pose library (`poseLibrary.ts`).
 * It filters library poses to those compatible with the current Shared Rig,
 * derives left/right counterpart pairs from binding names, and plans a
 * subset apply (optionally mirrored via the existing `mirrorPose` helper)
 * without ever mutating the stored pose. Planning/preview commits nothing;
 * `poseTrialKeyEdit` produces the single ordinary key edit the host applies
 * through one `session.apply`, so one Undo restores the prior clip.
 */
import type { ProjectDocument } from './document'
import { setKeyEdit } from './animationEdits'
import type { DocumentEdit } from './session'
import {
  mirrorPose,
  savedPoses,
  type PoseLibraryPose,
  type SavedPose,
} from './poseLibrary'
import { evaluateSharedRigCompatibility } from './sharedRig'

export interface PoseTrialSkip {
  binding: string
  reason: string
}

export interface PoseTrialPlan {
  /** groupId -> pose entry to stage/key. Locked/unmapped entries are absent. */
  updates: ReadonlyMap<string, PoseLibraryPose>
  skipped: readonly PoseTrialSkip[]
  counterpartPairs: ReadonlyArray<readonly [string, string]>
  /** Non-null when the pose cannot be used at all (stale namespace, changed rig). */
  rejectedReason: string | null
  mirrored: boolean
  /** Pose copy the updates were derived from (the mirrored copy when mirroring). */
  effectivePose: SavedPose
}

export interface PoseTrialCompatibility {
  compatible: SavedPose[]
  excluded: Array<{ pose: SavedPose; reason: string }>
}

/** `left_x` <-> `right_x`, `x_left` <-> `x_right`; anything else has no counterpart. */
export function counterpartBinding(binding: string): string | null {
  if (binding.startsWith('left_')) return `right_${binding.slice('left_'.length)}`
  if (binding.startsWith('right_')) return `left_${binding.slice('right_'.length)}`
  if (binding.endsWith('_left')) return `${binding.slice(0, -'_left'.length)}_right`
  if (binding.endsWith('_right')) return `${binding.slice(0, -'_right'.length)}_left`
  return null
}

export function deriveCounterpartPairs(
  bindings: Iterable<string>,
): Array<readonly [string, string]> {
  const present = new Set(bindings)
  const pairs: Array<readonly [string, string]> = []
  const seen = new Set<string>()
  for (const binding of present) {
    const counterpart = counterpartBinding(binding)
    if (counterpart === null || !present.has(counterpart) || seen.has(binding)) continue
    seen.add(binding)
    seen.add(counterpart)
    pairs.push(binding < counterpart ? [binding, counterpart] : [counterpart, binding])
  }
  return pairs.sort((a, b) => a[0].localeCompare(b[0]))
}

function clonePoseEntry(entry: PoseLibraryPose): PoseLibraryPose {
  return {
    binding: entry.binding,
    position: { ...entry.position },
    rotation: { ...entry.rotation },
    scale: { ...entry.scale },
  }
}

function rejectionReason(document: ProjectDocument, pose: SavedPose): string | null {
  const rig = document.sharedRig
  if (rig === undefined) {
    return 'No Shared Rig is declared in this project, so saved poses cannot be resolved. Set one up in Rig submode first.'
  }
  if (rig.exportNamespace !== pose.rigNamespace) {
    return `Saved pose "${pose.name}" was captured for rig namespace "${pose.rigNamespace}", not the current "${rig.exportNamespace}". Re-capture it on this rig or revise the Shared Rig namespace.`
  }
  if (evaluateSharedRigCompatibility(document)?.status === 'changed') {
    return 'The Shared Rig layout changed since this pose was captured. Revise the Shared Rig (Rig submode) before applying poses.'
  }
  return null
}

export function compatibleSavedPoses(
  document: ProjectDocument,
  poses: readonly SavedPose[] = savedPoses(document),
): PoseTrialCompatibility {
  const compatible: SavedPose[] = []
  const excluded: PoseTrialCompatibility['excluded'] = []
  const rigBindings = new Set(document.sharedRig?.controls.map((c) => c.bindingName) ?? [])
  for (const pose of poses) {
    const reason = rejectionReason(document, pose)
    if (reason !== null) {
      excluded.push({ pose, reason })
    } else if (!pose.poses.some((entry) => rigBindings.has(entry.binding))) {
      excluded.push({
        pose,
        reason: `Saved pose "${pose.name}" shares no bindings with the current rig.`,
      })
    } else {
      compatible.push(pose)
    }
  }
  return { compatible, excluded }
}

export function sharedRigSetupHelp(document: ProjectDocument): string | null {
  const rig = document.sharedRig
  if (rig !== undefined) {
    if (evaluateSharedRigCompatibility(document)?.status === 'changed') {
      return 'The Shared Rig layout changed. Switch to Rig submode, check the diagnostics, then Revise Shared Rig with a distinct namespace so saved poses can resolve again.'
    }
    return null
  }
  return 'Saved poses need a Shared Rig: switch to the Rig submode, select the top-level pivot group in Parts, enter a namespace, then click Create Shared Rig. Poses are stored per project and resolve by rig binding names, so another rig with the same namespace can reuse them.'
}

/**
 * Planner lock contract: `lockedNodeIds` are EXACT node ids the caller has
 * already resolved (the rig tree ancestor-resolves branch locks, and the App
 * host additionally folds in mesh-mask/part-view locks per node via its edit
 * policy). The planner does no hierarchy walk of its own; passing a lone
 * ancestor id does not block descendants — callers must expand it.
 */
function isBlocked(
  groupId: string,
  blockedNodeIds: ReadonlySet<string>,
): boolean {
  return blockedNodeIds.has(groupId)
}

export interface PlanPoseTrialOptions {
  /** Bindings to include; omitted means every entry in the pose. */
  subsetBindings?: readonly string[]
  /**
   * Exact node ids to skip (caller-resolved locks/hidden per the planner
   * contract above). Skipped bindings are reported, never applied.
   */
  lockedNodeIds?: ReadonlySet<string> | readonly string[]
  /** Mirror through existing counterpart pairs (on a copy; original preserved). */
  mirror?: boolean
  /** Explicit counterpart pairs overriding left/right name derivation. */
  counterpartPairs?: readonly (readonly [string, string])[]
}

export function planPoseTrial(
  document: ProjectDocument,
  pose: SavedPose,
  options: PlanPoseTrialOptions = {},
): PoseTrialPlan {
  const rig = document.sharedRig
  const rigBindings = new Map(
    (rig?.controls ?? []).map((c) => [c.bindingName, c.groupId] as const),
  )
  // Explicit pairs override name derivation; an empty explicit list means
  // "no manual pairs" and falls back to derived left/right pairs.
  const explicitPairs = (options.counterpartPairs ?? []).filter(([a, b]) => a && b)
  const derivedPairs = deriveCounterpartPairs(rigBindings.keys())
  const pairs = explicitPairs.length > 0 ? explicitPairs : derivedPairs
  const subset = options.subsetBindings === undefined ? null : new Set(options.subsetBindings)
  const locked = new Set(options.lockedNodeIds ?? [])
  const base: Omit<PoseTrialPlan, 'updates' | 'effectivePose'> = {
    skipped: [],
    counterpartPairs: pairs,
    rejectedReason: null,
    mirrored: options.mirror === true,
  }

  const rejected = rejectionReason(document, pose)
  if (rejected !== null) {
    return {
      ...base,
      rejectedReason: rejected,
      updates: new Map(),
      effectivePose: { ...pose, poses: pose.poses.map(clonePoseEntry) },
    }
  }

  const skipped: PoseTrialSkip[] = []
  const selected = pose.poses.filter((entry) => {
    if (subset !== null && !subset.has(entry.binding)) return false
    return true
  })

  let effectivePose: SavedPose
  if (options.mirror === true) {
    const present = new Set(selected.map((e) => e.binding))
    // Effective mapping IS `pairs`: explicit pairs REPLACE derived seeding
    // when present (deleting a pair from the mirror text removes it from
    // scope); only an empty explicit list uses the derived pairs. Entries
    // outside an explicit mapping are simply out of mirror scope.
    const mapping: Record<string, string> = {}
    for (const [a, b] of pairs) {
      mapping[a] = b
      mapping[b] = a
    }
    const eligible: PoseLibraryPose[] = []
    for (const entry of selected) {
      if (explicitPairs.length > 0 && mapping[entry.binding] === undefined) {
        continue // out of explicit mirror scope: no update, no skip reason
      }
      const counterpart = mapping[entry.binding]
      if (counterpart === undefined) {
        skipped.push({ binding: entry.binding, reason: `No matched counterpart pair for "${entry.binding}" (no explicit pair and no left/right counterpart in this rig); skipped.` })
      } else if (!rigBindings.has(counterpart)) {
        skipped.push({ binding: entry.binding, reason: `Counterpart "${counterpart}" for "${entry.binding}" is not in this rig; skipped.` })
      } else if (mapping[counterpart] !== entry.binding) {
        skipped.push({ binding: entry.binding, reason: `Counterpart mapping for "${entry.binding}" is not symmetric: "${counterpart}" maps to ${mapping[counterpart] === undefined ? 'nothing' : `"${mapping[counterpart]}"`}; skipped.` })
      } else if (!present.has(counterpart)) {
        skipped.push({ binding: entry.binding, reason: `Pose/subset is missing counterpart "${counterpart}" for "${entry.binding}"; skipped.` })
      } else {
        eligible.push(clonePoseEntry(entry))
      }
    }
    // Delegate the handedness math to the existing helper on a copy.
    effectivePose = eligible.length > 0
      ? mirrorPose({ ...pose, poses: eligible }, mapping)
      : { ...pose, id: `${pose.id}-mirrored`, name: `${pose.name} mirrored`, poses: [] }
  } else {
    effectivePose = { ...pose, poses: selected.map(clonePoseEntry) }
  }

  const updates = new Map<string, PoseLibraryPose>()
  for (const entry of effectivePose.poses) {
    const groupId = rigBindings.get(entry.binding)
    if (groupId === undefined) {
      skipped.push({ binding: entry.binding, reason: `Binding "${entry.binding}" is not mapped in this rig; skipped.` })
      continue
    }
    if (isBlocked(groupId, locked)) {
      skipped.push({ binding: entry.binding, reason: `Binding "${entry.binding}" targets a locked or hidden node; skipped.` })
      continue
    }
    updates.set(groupId, entry)
  }
  // Mirror-mode skips were recorded against source bindings; keep order stable.
  return { ...base, skipped, updates, effectivePose }
}

/**
 * One ordinary key edit writing every planned update at `frame`.
 * The host applies it in a single `session.apply`, i.e. one Undo step.
 */
export function poseTrialKeyEdit(
  clipId: string,
  frame: number,
  plan: PoseTrialPlan,
): DocumentEdit {
  return (document) =>
    Array.from(plan.updates).reduce(
      (next, [nodeId, item]) =>
        setKeyEdit(clipId, nodeId, {
          frame,
          position: item.position,
          rotation: item.rotation,
          scale: item.scale,
        })(next),
      document,
    )
}
