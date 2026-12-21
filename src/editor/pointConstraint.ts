/** Pure rigid point/axis constraint preview for attached rig nodes. */
import * as THREE from 'three'
import type { Quaternion, Vec3 } from './document'
export interface PointConstraintInput { origin: Vec3; rotation: Quaternion; localPoint: Vec3; worldTarget: Vec3; localAxis?: Vec3; desiredWorldDirection?: Vec3 }
export interface PointConstraintResult { status: 'reachable' | 'invalid-direction'; position: Vec3; rotation: Quaternion; achievedPoint: Vec3; pointError: number; angleErrorDegrees: number }
const v = (a: Vec3) => new THREE.Vector3(a.x, a.y, a.z)
const vec = (a: THREE.Vector3): Vec3 => ({ x: a.x, y: a.y, z: a.z })
const quat = (a: THREE.Quaternion): Quaternion => ({ x: a.x, y: a.y, z: a.z, w: a.w })

/** Align an optional local axis, then translate so the local point reaches the world target. */
export function previewPointConstraint(input: PointConstraintInput): PointConstraintResult {
  const rotation = new THREE.Quaternion(input.rotation.x, input.rotation.y, input.rotation.z, input.rotation.w).normalize()
  let angleErrorDegrees = 0
  if ((input.localAxis === undefined) !== (input.desiredWorldDirection === undefined)) return { status: 'invalid-direction', position: { ...input.origin }, rotation: quat(rotation), achievedPoint: { ...input.origin }, pointError: Infinity, angleErrorDegrees: Infinity }
  if (input.localAxis && input.desiredWorldDirection) {
    const local = v(input.localAxis), desired = v(input.desiredWorldDirection)
    if (local.lengthSq() < 1e-18 || desired.lengthSq() < 1e-18 || ![...local.toArray(), ...desired.toArray()].every(Number.isFinite)) return { status: 'invalid-direction', position: { ...input.origin }, rotation: quat(rotation), achievedPoint: { ...input.origin }, pointError: Infinity, angleErrorDegrees: Infinity }
    const from = local.normalize().applyQuaternion(rotation), to = desired.normalize()
    const delta = new THREE.Quaternion().setFromUnitVectors(from, to)
    rotation.premultiply(delta).normalize()
  }
  const point = v(input.localPoint).applyQuaternion(rotation)
  const target = v(input.worldTarget)
  const position = target.clone().sub(point)
  const achieved = point.clone().add(position)
  if (input.localAxis && input.desiredWorldDirection) {
    const actual = v(input.localAxis).normalize().applyQuaternion(rotation)
    const desired = v(input.desiredWorldDirection).normalize()
    angleErrorDegrees = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(actual.dot(desired), -1, 1)))
  }
  return { status: 'reachable', position: vec(position), rotation: quat(rotation), achievedPoint: vec(achieved), pointError: achieved.distanceTo(target), angleErrorDegrees }
}
