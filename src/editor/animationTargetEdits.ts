/** Atomic ordinary-key baking helpers for solved rig target previews. */
import type { PoseKey } from './animationTypes'
import type { ProjectDocument } from './document'
import type { DocumentEdit } from './session'
import { setKey } from './animationEdits'
import type { SetKeyCommand } from '../scripting/editDsl'

export interface SolvedPoseKey { nodeId: string; key: PoseKey }
export interface TargetBakePlan {
  clipId: string
  keys: readonly SolvedPoseKey[]
  /** Captured session revision; checked immediately before mutation. */
  baseRevision: number
  currentRevision: number
  cancelled?: boolean
}
export interface TargetBakePreview { clipId: string; frameCount: number; affectedNodeIds: string[]; replacedKeyCount: number; keys: readonly SolvedPoseKey[] }
/** Validate and describe a target bake without touching the document. */
export function previewTargetBake(document: ProjectDocument, plan: TargetBakePlan): TargetBakePreview {
  if (plan.cancelled) throw new Error('Target bake was cancelled')
  if (plan.baseRevision !== plan.currentRevision) throw new Error('Target bake preview is stale')
  const clip = document.clips.find((item) => item.id === plan.clipId)
  if (!clip) throw new Error(`Cannot find animation clip "${plan.clipId}"`)
  const seen = new Set<string>()
  let replacedKeyCount = 0
  for (const { nodeId, key } of plan.keys) {
    if (seen.has(`${nodeId}:${key.frame}`)) throw new Error('Target bake contains duplicate node/frame keys')
    seen.add(`${nodeId}:${key.frame}`)
    if (!Number.isSafeInteger(key.frame) || key.frame < 0 || key.frame > clip.endFrame || ![key.position.x, key.position.y, key.position.z, key.rotation.x, key.rotation.y, key.rotation.z, key.rotation.w].every(Number.isFinite)) throw new Error('Target bake contains an invalid pose key')
    if (clip.tracks.find((track) => track.nodeId === nodeId)?.keys.some((existing) => existing.frame === key.frame)) replacedKeyCount++
  }
  return { clipId: clip.id, frameCount: new Set(plan.keys.map(({ key }) => key.frame)).size, affectedNodeIds: [...new Set(plan.keys.map(({ nodeId }) => nodeId))], replacedKeyCount, keys: plan.keys }
}

/** Convert a reviewed plan to ordinary edit DSL set-key commands. */
export function targetBakeSetKeyCommands(preview: TargetBakePreview): SetKeyCommand[] {
  return preview.keys.map(({ nodeId, key }) => ({ type: 'set-key', clipId: preview.clipId, nodeId, frame: key.frame, position: { ...key.position }, rotation: { ...key.rotation }, ...(key.scale ? { scale: { ...key.scale } } : {}) }))
}

/** Make one revision guarded document edit. Tracks, scales and attachments not named in the plan are retained. */
export function bakeTargetKeysEdit(plan: TargetBakePlan, expectedRevision = plan.baseRevision): DocumentEdit {
  return (document) => {
    if (plan.baseRevision !== expectedRevision || plan.currentRevision !== expectedRevision) throw new Error('Target bake preview is stale')
    if (plan.cancelled) throw new Error('Target bake was cancelled')
    previewTargetBake(document, plan)
    return plan.keys.reduce((next, { nodeId, key }) => {
      const track = document.clips.find((clip) => clip.id === plan.clipId)
        ?.tracks.find((candidate) => candidate.nodeId === nodeId)
      const previous = track?.keys.find((old) => old.frame === key.frame)
      return setKey(next, plan.clipId, nodeId, {
        ...key, scale: key.scale ?? previous?.scale,
      })
    }, document)
  }
}
