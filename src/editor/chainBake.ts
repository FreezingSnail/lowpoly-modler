import { Matrix4, Quaternion, Vector3, MathUtils } from 'three'
import { createNodeWorldMatrix, createParentWorldMatrix } from '../scene/sceneMath'
import type { NodeRecord, ProjectDocument, Quaternion as Rotation, Vec3 } from './document'
import { findNode } from './groupNodes'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import { previewTargetBake, type SolvedPoseKey } from './animationTargetEdits'
import { solveTwoBoneTarget } from './twoBoneSolver'
import { previewPointConstraint } from './pointConstraint'

export interface ChainRequest {
  clipId: string
  rootId: string
  jointId: string
  tipId: string
  startFrame: number
  endFrame: number
  /** Null holds the sampled world point from the first frame. */
  target: Vec3 | null
  pole: Vec3
  /** Offset from the tip pivot in its own local axes. */
  offset: Vec3
  aim?: { axis: Vec3; direction: Vec3 }
}

const vec = (v: Vec3) => new Vector3(v.x, v.y, v.z)
const quat = (q: Rotation) => new Quaternion(q.x, q.y, q.z, q.w)
const plain = ({ x, y, z, w }: Quaternion) => ({ x, y, z, w })
const origin = (node: NodeRecord, matrix: Matrix4) => vec(node.pivot).applyMatrix4(matrix)

/** Sample the original clip for every frame. No intermediate result enters the document. */
export function planChainBake(doc: ProjectDocument, revision: number, spec: ChainRequest) {
  const { rootId, jointId, tipId, clipId, startFrame, endFrame } = spec
  const clip = doc.clips.find((item) => item.id === clipId)
  if (!clip || !Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) ||
      startFrame < 0 || endFrame < startFrame || endFrame > clip.endFrame || endFrame - startFrame > 120) {
    throw new Error('Select an inclusive range of up to 121 frames in the active clip.')
  }
  const root = findNode(doc, rootId), joint = findNode(doc, jointId), tip = findNode(doc, tipId)
  if (!root || !joint || !tip || joint.parentGroupId !== rootId || tip.parentGroupId !== jointId) {
    throw new Error('Choose a root, its child joint and a tip directly attached to that joint.')
  }
  const tracks = resolveClipTracks(doc, clip)
  const keys: SolvedPoseKey[] = []
  let previousBend: Vector3 | undefined
  let target = spec.target && vec(spec.target)
  let pointError = 0, angleError = 0
  let worstPointFrame = startFrame, worstAngleFrame = startFrame
  for (let frame = startFrame; frame <= endFrame; frame++) {
    const poses = new Map(sampleClipPose(tracks, frame))
    const world = (node: NodeRecord) => createNodeWorldMatrix(node, doc, poses)
    const pivot = (node: NodeRecord) => origin(node, world(node))
    const pose = (node: NodeRecord) => {
      const p = poses.get(node.id) ?? node
      return { position: p.position, rotation: p.rotation, scale: p.scale ?? node.scale }
    }
    const a = pose(root), b = pose(joint), c = pose(tip)
    for (const { scale } of [a, b]) {
      if (scale.x <= 0 || Math.max(Math.abs(scale.x - scale.y), Math.abs(scale.x - scale.z)) > 1e-7) {
        throw new Error(`Frame ${frame} · Use positive uniform scales on the two rotating joints.`)
      }
    }
    const parent = createParentWorldMatrix(root, doc, poses)
    if (Math.abs(parent.determinant()) < 1e-12) throw new Error(`Frame ${frame} · Singular chain parent`)
    const inverse = parent.clone().invert()
    const localPoint = vec(tip.pivot).add(vec(spec.offset))
    target ??= localPoint.clone().applyMatrix4(world(tip))
    // Keep the tool rigid. Compute the wrist goal in the common parent
    // before rotating either segment. Never translate the tip independently.
    const orientation = quat(a.rotation).multiply(quat(b.rotation)).multiply(quat(c.rotation))
    const aim = spec.aim
    const desired = previewPointConstraint({
      origin: pivot(tip).applyMatrix4(inverse), rotation: plain(orientation),
      localPoint: vec(spec.offset).multiply(vec(c.scale)).multiplyScalar(a.scale.x * b.scale.x),
      worldTarget: target.clone().applyMatrix4(inverse),
      ...(aim && { localAxis: vec(aim.axis).multiply(vec(c.scale)),
        desiredWorldDirection: vec(aim.direction).transformDirection(inverse) }),
    })
    if (desired.status !== 'reachable') throw new Error(`Frame ${frame} · Provide nonzero aim directions.`)
    const solve = solveTwoBoneTarget({
      root: pivot(root), joint: pivot(joint), tip: pivot(tip),
      target: vec(desired.position).applyMatrix4(parent), pole: spec.pole,
      rootRotation: a.rotation, jointRotation: b.rotation, parentWorld: parent.toArray(), previousBend,
    })
    if (solve.status !== 'reachable') {
      throw new Error(`Frame ${frame} · ${solve.status} · residual ${solve.error.toFixed(4)} m`)
    }
    const record = (nodeId: string, base: typeof a, rotation: Rotation) => {
      const key = { frame, ...base, rotation }
      keys.push({ nodeId, key })
      poses.set(nodeId, key)
    }
    record(rootId, a, solve.rootRotation)
    record(jointId, b, solve.jointRotation)
    if (aim || vec(spec.offset).lengthSq() > 0) {
      const parentOrientation = quat(solve.rootRotation).multiply(quat(solve.jointRotation))
      record(tipId, c, plain(parentOrientation.invert().multiply(quat(desired.rotation)).normalize()))
    }
    previousBend = pivot(joint)
    const actual = world(tip)
    const distance = localPoint.applyMatrix4(actual).distanceTo(target)
    if (distance > pointError) worstPointFrame = frame
    pointError = Math.max(pointError, distance)
    if (aim) {
      const angle = MathUtils.radToDeg(vec(aim.axis).transformDirection(actual).angleTo(vec(aim.direction)))
      if (angle > angleError) worstAngleFrame = frame
      angleError = Math.max(angleError, angle)
    }
    if (!(pointError <= 0.001 && angleError <= 0.5)) {
      throw new Error(`Frame ${frame} · residual ${pointError.toFixed(4)} m / ${angleError.toFixed(2)}°`)
    }
  }
  const plan = { clipId, keys, baseRevision: revision, currentRevision: revision }
  return { ...plan, ...previewTargetBake(doc, plan), pointError, angleError, worstPointFrame, worstAngleFrame }
}
