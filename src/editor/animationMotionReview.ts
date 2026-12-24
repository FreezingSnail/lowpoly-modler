import * as THREE from 'three'
import type { ProjectDocument, Vec3 } from './document'
import type { AnimationClip } from './animationTypes'
import { clipPoseOverrides } from './animationPose'
import { collectGroupPartIds, findNode } from './groupNodes'
import { createNodeWorldMatrix } from '../scene/sceneMath'

// A2 actual-configuration clearance review lives in animatedClearanceReview
// (shared sampled palettes/bounds, bounded exact pair tests, explicit
// coverage); re-exported here beside the trail sampler for discoverability.
export {
  AnimatedClearanceError,
  assertAnimatedClearanceFresh,
  reviewAnimatedClearance,
  type AnimatedClearanceErrorCode,
  type AnimatedClearanceFinding,
  type AnimatedClearanceOptions,
  type AnimatedClearancePairRow,
  type AnimatedClearanceReview,
  type AnimatedClearanceSpec,
} from './animatedClearanceReview'

export type MotionReviewSample = {
  frame: number
  pivot: Vec3
  /** Consecutive local-space mesh edge endpoints transformed to world space. */
  wireSegments: readonly Vec3[]
}

/** Sample a bounded set of clip frames without mutating the project. */
export function sampleMotionReview(
  document: ProjectDocument,
  clip: AnimationClip,
  nodeId: string,
  currentFrame: number,
  localOffset: Vec3,
  previousCount: number,
  nextCount: number,
): { trail: readonly Vec3[]; previous: readonly MotionReviewSample[]; next: readonly MotionReviewSample[] } {
  const node = findNode(document, nodeId)
  if (node === undefined) throw new Error(`Unknown motion review node "${nodeId}"`)
  for (const [label, count] of [['previous', previousCount], ['next', nextCount]] as const) {
    if (!Number.isInteger(count) || count < 0 || count > 12) throw new Error(`${label} pose count must be an integer from 0 to 12`)
  }
  const frame = Math.max(0, Math.min(clip.endFrame, Math.round(currentFrame)))
  const partIds = 'mesh' in node ? [node.id] : collectGroupPartIds(document, node.id)
  const groups = new Map(document.groups.map((group) => [group.id, group]))
  const sample = (at: number): MotionReviewSample => {
    const overrides = clipPoseOverrides(document, clip, at)
    const pivot3 = new THREE.Vector3(node.pivot.x + localOffset.x, node.pivot.y + localOffset.y, node.pivot.z + localOffset.z).applyMatrix4(createNodeWorldMatrix(node, document, overrides, groups))
    const wireSegments: Vec3[] = []
    for (const partId of partIds) {
      const part = document.parts.find((candidate) => candidate.id === partId)!
      const matrix = createNodeWorldMatrix(part, document, overrides, groups)
      const byId = new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
      for (const face of part.mesh.faces) for (let index = 0; index < face.vertexIds.length; index += 1) {
        const a = byId.get(face.vertexIds[index]), b = byId.get(face.vertexIds[(index + 1) % face.vertexIds.length])
        if (a === undefined || b === undefined) continue
        for (const point of [a, b]) {
          const p = new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(matrix)
          wireSegments.push({ x: p.x, y: p.y, z: p.z })
        }
      }
    }
    return { frame: at, pivot: { x: pivot3.x, y: pivot3.y, z: pivot3.z }, wireSegments }
  }
  const samples: MotionReviewSample[] = []
  for (let at = Math.max(0, frame - previousCount); at <= Math.min(clip.endFrame, frame + nextCount); at++) {
    samples.push(sample(at))
  }
  return {
    trail: samples.map((entry) => entry.pivot),
    previous: samples.filter((entry) => entry.frame < frame).reverse(),
    next: samples.filter((entry) => entry.frame > frame),
  }
}
