/** Plan a non-destructive branch reset at one paused animation frame. */
import type { PoseKey } from './animationTypes'
import type { ProjectDocument } from './document'
import { restPoseForNode } from './animationPose'

export interface AnimationBranchResetPlan {
  readonly clipId: string
  readonly frame: number
  readonly rootNodeId: string
  readonly nodeIds: readonly string[]
  readonly keys: readonly { readonly nodeId: string; readonly key: PoseKey }[]
}

export function animationBranchResetIsCurrent(
  plan: AnimationBranchResetPlan,
  expected: {
    readonly revision: number
    readonly currentRevision: number
    readonly selectedNodeId: string | null
    readonly activeClipId: string | null
    readonly frame: number
    readonly stagedNodeIds: readonly string[]
  },
): boolean {
  return expected.revision === expected.currentRevision &&
    expected.selectedNodeId === plan.rootNodeId &&
    expected.activeClipId === plan.clipId &&
    Math.round(expected.frame) === plan.frame &&
    expected.stagedNodeIds.length === plan.nodeIds.length &&
    plan.nodeIds.every(id => expected.stagedNodeIds.includes(id))
}

/**
 * Select the requested pivot and descendants that already animate in this
 * clip. Unkeyed descendants follow their parent and need no new track.
 */
export function planAnimationBranchReset(
  document: ProjectDocument,
  clipId: string,
  rootNodeId: string,
  frame: number,
): AnimationBranchResetPlan {
  const clip = document.clips.find(candidate => candidate.id === clipId)
  if (!clip) throw new Error('Select an animation clip before resetting a branch.')
  if (!Number.isInteger(frame) || frame < 0 || frame > clip.endFrame) throw new Error('Choose a valid frame in the active clip.')
  const groups = new Map(document.groups.map(group => [group.id, group]))
  const parts = new Map(document.parts.map(part => [part.id, part]))
  const root = groups.get(rootNodeId) ?? parts.get(rootNodeId)
  if (!root) throw new Error('The selected branch no longer exists.')
  const descendants = new Set([rootNodeId])
  if (groups.has(rootNodeId)) {
    let changed = true
    while (changed) {
      changed = false
      for (const node of [...document.groups, ...document.parts]) {
        if (node.parentGroupId !== null && descendants.has(node.parentGroupId) && !descendants.has(node.id)) {
          descendants.add(node.id)
          changed = true
        }
      }
    }
  }
  const tracked = new Set(clip.tracks.map(track => track.nodeId))
  const nodeIds = [...descendants].filter(id => id === rootNodeId || tracked.has(id))
  const keys = nodeIds.map(nodeId => {
    const pose = restPoseForNode(document, nodeId)
    if (!pose) throw new Error(`The reset target ${nodeId} no longer exists.`)
    return { nodeId, key: {
      frame,
      position: { ...pose.position },
      rotation: { ...pose.rotation },
      ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
    } }
  })
  return { clipId, frame, rootNodeId, nodeIds, keys }
}
