/** Pure analytic two segment IK preview. Inputs and target are world-space. */
import * as THREE from 'three'
import type { Quaternion, Vec3 } from './document'

export type TwoBoneStatus = 'reachable' | 'unreachable' | 'zero-length' | 'singular-transform' | 'unsupported-shear' | 'ambiguous-pole'
export interface TwoBoneInput {
  /** World positions of root, joint and tip in the rest pose. */
  root: Vec3
  joint: Vec3
  tip: Vec3
  target: Vec3
  pole: Vec3
  /** World matrix of the common parent, used to report parent-local rotations. */
  parentWorld: readonly number[]
  previousBend?: Vec3
  rootRotation?: Quaternion
  jointRotation?: Quaternion
}
export interface TwoBoneResult {
  status: TwoBoneStatus
  rootRotation: Quaternion
  jointRotation: Quaternion
  achieved: Vec3
  error: number
  lengths: readonly [number, number]
}
const vec = (v: Vec3) => new THREE.Vector3(v.x, v.y, v.z)
const qout = (q: THREE.Quaternion): Quaternion => ({ x: q.x, y: q.y, z: q.z, w: q.w })
const vout = (v: THREE.Vector3): Vec3 => ({ x: v.x, y: v.y, z: v.z })
const identity = { x: 0, y: 0, z: 0, w: 1 }

/** Solve without changing inputs. No stretching is applied for unreachable targets. */
export function solveTwoBoneTarget(input: TwoBoneInput): TwoBoneResult {
  const parent = new THREE.Matrix4().fromArray([...input.parentWorld])
  const failure = (status: TwoBoneStatus): TwoBoneResult => ({
    status, rootRotation: input.rootRotation ?? identity, jointRotation: input.jointRotation ?? identity,
    achieved: { ...input.tip }, error: vec(input.tip).distanceTo(vec(input.target)),
    lengths: [vec(input.root).distanceTo(vec(input.joint)), vec(input.joint).distanceTo(vec(input.tip))],
  })
  if (input.parentWorld.length !== 16 || !parent.elements.every(Number.isFinite) ||
      Math.abs(parent.determinant()) < 1e-12) return failure('singular-transform')
  const x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3()
  parent.extractBasis(x, y, z)
  x.normalize()
  y.normalize()
  z.normalize()
  if (Math.max(Math.abs(x.dot(y)), Math.abs(x.dot(z)), Math.abs(y.dot(z))) > 1e-7) {
    return failure('unsupported-shear')
  }
  // Work in the common parent space so even a nonuniform ancestor scale
  // cannot distort the lengths or the bend plane during the analytic solve.
  const inverse = parent.clone().invert()
  const local = (p: Vec3) => vec(p).applyMatrix4(inverse)
  const root = local(input.root), joint = local(input.joint), tip = local(input.tip)
  const target = local(input.target)
  const first = joint.clone().sub(root), second = tip.clone().sub(joint)
  const a = first.length(), b = second.length()
  if (a < 1e-9 || b < 1e-9) return failure('zero-length')
  const axis = target.clone().sub(root)
  const distance = axis.length()
  if (distance < 1e-10) axis.copy(first)
  axis.normalize()
  const reach = THREE.MathUtils.clamp(distance, Math.abs(a - b), a + b)
  const along = reach < 1e-10 ? 0 : (a * a - b * b + reach * reach) / (2 * reach)
  const height = Math.sqrt(Math.max(0, a * a - along * along))
  const project = (p: THREE.Vector3) => p.addScaledVector(axis, -p.dot(axis))
  const bend = project(local(input.pole).sub(root))
  if (bend.lengthSq() < 1e-14 && input.previousBend) {
    bend.copy(project(local(input.previousBend).sub(root)))
  }
  if (bend.lengthSq() < 1e-14) bend.copy(project(first.clone()))
  if (bend.lengthSq() < 1e-14 && height > 1e-7) return failure('ambiguous-pole')
  const nextFirst = axis.clone().multiplyScalar(along).addScaledVector(bend.normalize(), height)
  const nextSecond = axis.clone().multiplyScalar(reach).sub(nextFirst)
  const rotation = (q: Quaternion = identity) => new THREE.Quaternion(q.x, q.y, q.z, q.w).normalize()
  const oldRoot = rotation(input.rootRotation)
  const oldJoint = oldRoot.clone().multiply(rotation(input.jointRotation))
  const align = (before: THREE.Vector3, after: THREE.Vector3) =>
    new THREE.Quaternion().setFromUnitVectors(before.clone().normalize(), after.clone().normalize())
  const newRoot = align(first, nextFirst).multiply(oldRoot)
  const newJoint = align(second, nextSecond).multiply(oldJoint)
  // Joint rotation must account for the parent's newly solved rotation.
  const jointLocal = newRoot.clone().invert().multiply(newJoint).normalize()
  const achieved = root.clone()
    .add(first.applyQuaternion(oldRoot.invert()).applyQuaternion(newRoot))
    .add(second.applyQuaternion(oldJoint.invert()).applyQuaternion(jointLocal).applyQuaternion(newRoot))
    .applyMatrix4(parent)
  return {
    status: Math.abs(distance - reach) > 1e-9 ? 'unreachable' : 'reachable',
    rootRotation: qout(newRoot.normalize()), jointRotation: qout(jointLocal),
    achieved: vout(achieved), error: achieved.distanceTo(vec(input.target)), lengths: [a, b],
  }
}

export const previewTwoBoneTarget = solveTwoBoneTarget
