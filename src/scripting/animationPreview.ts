import { planPoseTransition } from '../editor/poseTransition'
import { previewTargetBake, targetBakeSetKeyCommands, type TargetBakePreview } from '../editor/animationTargetEdits'
import { planChainBake } from '../editor/chainBake'
import type { ProjectDocument } from '../editor/document'
import { mirrorPose, resolvePoseBindings, savedPoses } from '../editor/poseLibrary'
import {
  InspectionError, MAX_BATCH_CHUNKS, MAX_BATCH_COMMANDS, validateEditBatchTransaction,
  type AnimationPreviewQuery, type AnimationPreviewResult,
} from './editDsl'

function describeKeys(plan: TargetBakePreview, revision: number) {
  if (plan.keys.length > MAX_BATCH_CHUNKS * MAX_BATCH_COMMANDS) {
    throw new Error(`Preview exceeds the ${MAX_BATCH_CHUNKS * MAX_BATCH_COMMANDS} key transaction limit.`)
  }
  const commands = targetBakeSetKeyCommands(plan)
  const chunks = []
  for (let i = 0; i < commands.length; i += MAX_BATCH_COMMANDS) {
    chunks.push({ commands: commands.slice(i, i + MAX_BATCH_COMMANDS) })
  }
  const issues = validateEditBatchTransaction({ dslVersion: 1, baseRevision: revision, chunks })
  if (issues.length) throw new Error(issues[0].message)
  const { frameCount, clipId, replacedKeyCount, affectedNodeIds } = plan
  return { revision, clipId, affectedNodeIds, frameCount, replacedKeyCount, commands }
}

export function inspectAnimationPreview(
  document: ProjectDocument, revision: number, query: AnimationPreviewQuery,
): AnimationPreviewResult {
  const { kind, baseRevision } = query
  if (baseRevision !== revision) {
    throw new InspectionError('stale-revision', `${kind} expected revision ${baseRevision}, current revision is ${revision}.`)
  }
  try {
    if (query.kind === 'saved-poses') {
      return { kind: query.kind, revision, items: savedPoses(document).map(({ id, name, rigNamespace, poses }) =>
        ({ id, name, rigNamespace, bindings: poses.map(item => item.binding) })) }
    }
    if (query.kind === 'target-preview') {
      const plan = planChainBake(document, revision, query)
      const { pointError, angleError, worstPointFrame, worstAngleFrame } = plan
      return { kind: query.kind, ...describeKeys(plan, revision), pointError, angleError, worstPointFrame, worstAngleFrame }
    }
    const { clipId, frame, poseId, counterparts } = query
    const source = savedPoses(document).find(pose => pose.id === poseId)
    if (!source) throw new Error(`Unknown saved pose "${poseId}".`)
    if (counterparts) {
      const names = new Set(source.poses.map(item => item.binding))
      for (const name of Object.keys(counterparts)) {
        if (!names.has(name)) throw new Error(`Unknown pose binding "${name}".`)
      }
    }
    const pose = counterparts ? mirrorPose(source, Object.assign(Object.create(null), counterparts)) : source
    const updates = resolvePoseBindings(document, pose)
    if (query.toPoseId && query.endFrame !== undefined) {
      const planned = planPoseTransition(document, { fromPoseId: poseId, toPoseId: query.toPoseId,
        clipId, start: frame, end: query.endFrame, overwrite: query.overwrite })
      const clip = planned.clips.find(item => item.id === clipId)!
      const keys = clip.tracks.filter(track => updates.has(track.nodeId)).flatMap(track =>
        track.keys.filter(key => key.frame >= frame && key.frame <= query.endFrame!)
          .map(key => ({ nodeId: track.nodeId, key })))
      const plan = previewTargetBake(document, { clipId, keys, baseRevision, currentRevision: revision })
      return { kind: query.kind, ...describeKeys(plan, revision) }
    }
    const keys = Array.from(updates, ([nodeId, { position, rotation, scale }]) =>
      ({ nodeId, key: { frame, position, rotation, scale } }))
    const plan = previewTargetBake(document, { clipId, keys, baseRevision, currentRevision: revision })
    return { kind: query.kind, ...describeKeys(plan, revision) }
  } catch (error) {
    const chain = query.kind === 'target-preview' ? ` (${query.rootId}, ${query.jointId}, ${query.tipId})` : ''
    throw new InspectionError('invalid-arguments', `${kind}${chain}: ${error instanceof Error ? error.message : 'Invalid request'}`)
  }
}
