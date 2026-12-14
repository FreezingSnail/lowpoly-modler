/**
 * Shared fit-between pose planner (N12).
 *
 * A centered primitive part is stretched and aimed so its long local axis
 * spans two world points: the pivot lands on the midpoint, the long axis
 * aligns to the endpoint direction by shortest arc, and only that canonical
 * dimension scales (measured world extents) so the extents meet both
 * endpoints. The result is converted into the part's parent space and
 * verified by reconstruction (relative 1e-6) before it is returned.
 *
 * `liveEditorApi` uses this for the `fit-between` command and the VUB.5
 * radial-assembly planner uses it for attached spoke endpoints, so both
 * paths share one implementation.
 */

import * as THREE from 'three'
import type {
  GroupRecord,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from '../editor/document'
import {
  analyzeWorldMatrix,
  axisAlignedBounds,
  axisExtentOfPoints,
  canonicalAxisIndex,
  createNodeLocalMatrix,
  createNodeWorldMatrix,
  shortestArcQuaternion,
  worldMatrixToLocalTransform,
} from './sceneMath'

/** Stable refusal codes shared by the command and the assembly planner. */
export type FitPartBetweenErrorCode =
  | 'invalid-axis'
  | 'zero-extent'
  | 'transform-not-representable'

export interface FitPartBetweenError {
  ok: false
  code: FitPartBetweenErrorCode
  /** Field reported to the DSL issue envelope (`axis` or `nodeId`). */
  field: 'axis' | 'nodeId'
  message: string
}

export interface FitPartBetweenSuccess {
  ok: true
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  /** False when the computed pose equals the current local pose. */
  changed: boolean
}

export type FitPartBetweenResult =
  | FitPartBetweenSuccess
  | FitPartBetweenError

function vec3Equal(left: Vec3, right: Vec3): boolean {
  return (
    left.x === right.x && left.y === right.y && left.z === right.z
  )
}

function quaternionEqual(left: Quaternion, right: Quaternion): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.w === right.w
  )
}

/**
 * Plan the parent-local pose that fits `part` between two world points along
 * its canonical long axis. Pure: reads the document hierarchy, never mutates.
 */
export function planFitPartBetween(
  document: ProjectDocument,
  part: PartRecord,
  axis: Vec3,
  from: Vec3,
  to: Vec3,
  groupsById?: ReadonlyMap<string, GroupRecord>,
): FitPartBetweenResult {
  const axisLength = Math.hypot(axis.x, axis.y, axis.z)
  const axisNorm = {
    x: axis.x / axisLength,
    y: axis.y / axisLength,
    z: axis.z / axisLength,
  }
  const canonical = canonicalAxisIndex(axis)
  if (canonical === null) {
    return {
      ok: false,
      code: 'invalid-axis',
      field: 'axis',
      message: 'fit-between axis must align with a canonical X, Y or Z axis',
    }
  }

  // Measured local extents in the part's parent frame, relative to the
  // pivot (its local position): centered parts span symmetric extents.
  const localMatrix = createNodeLocalMatrix(part)
  const relPoints: Vec3[] = []
  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(localMatrix)
    relPoints.push({
      x: point.x - part.position.x,
      y: point.y - part.position.y,
      z: point.z - part.position.z,
    })
  }
  const localExtent = axisExtentOfPoints(relPoints, axisNorm)
  if (localExtent === null || !(localExtent.length > 1e-12)) {
    return {
      ok: false,
      code: 'zero-extent',
      field: 'axis',
      message: `part "${part.id}" has zero extent along the fit axis`,
    }
  }
  const relBounds = axisAlignedBounds(relPoints)
  const boundsCenter =
    relBounds === null
      ? { x: 0, y: 0, z: 0 }
      : {
          x: (relBounds.min.x + relBounds.max.x) / 2,
          y: (relBounds.min.y + relBounds.max.y) / 2,
          z: (relBounds.min.z + relBounds.max.z) / 2,
        }
  const centerOffset = Math.hypot(
    boundsCenter.x,
    boundsCenter.y,
    boundsCenter.z,
  )
  if (centerOffset > 1e-6 * Math.max(1, localExtent.length)) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'nodeId',
      message: `part "${part.id}" is not centered on its pivot; fit-between requires a centered primitive`,
    }
  }

  const currentWorld = createNodeWorldMatrix(part, document, undefined, groupsById)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'nodeId',
      message: `current world transform of "${part.id}" is not representable as TRS (${analysis.diagnostic})`,
    }
  }
  const elements = currentWorld.elements
  const axisWorld = new THREE.Vector3(
    elements[0] * axisNorm.x + elements[4] * axisNorm.y + elements[8] * axisNorm.z,
    elements[1] * axisNorm.x + elements[5] * axisNorm.y + elements[9] * axisNorm.z,
    elements[2] * axisNorm.x + elements[6] * axisNorm.y + elements[10] * axisNorm.z,
  )
  const axisWorldLength = axisWorld.length()
  if (!(axisWorldLength > 0) || !Number.isFinite(axisWorldLength)) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'nodeId',
      message: `axis of "${part.id}" has no world direction (degenerate world scale)`,
    }
  }
  const axisWorldUnit = {
    x: axisWorld.x / axisWorldLength,
    y: axisWorld.y / axisWorldLength,
    z: axisWorld.z / axisWorldLength,
  }
  const worldPoints: Vec3[] = []
  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(currentWorld)
    worldPoints.push({ x: point.x, y: point.y, z: point.z })
  }
  const worldExtent = axisExtentOfPoints(worldPoints, axisWorldUnit)
  if (worldExtent === null || !(worldExtent.length > 1e-12)) {
    return {
      ok: false,
      code: 'zero-extent',
      field: 'axis',
      message: `part "${part.id}" has zero world extent along the fit axis`,
    }
  }

  const direction = {
    x: to.x - from.x,
    y: to.y - from.y,
    z: to.z - from.z,
  }
  const span = Math.hypot(direction.x, direction.y, direction.z)
  const midpoint = {
    x: (from.x + to.x) / 2,
    y: (from.y + to.y) / 2,
    z: (from.z + to.z) / 2,
  }
  const turn = shortestArcQuaternion(axisWorldUnit, direction)
  const worldRotation = new THREE.Quaternion(
    turn.x,
    turn.y,
    turn.z,
    turn.w,
  ).multiply(
    new THREE.Quaternion(
      analysis.trs.rotation.x,
      analysis.trs.rotation.y,
      analysis.trs.rotation.z,
      analysis.trs.rotation.w,
    ),
  )
  const worldScale = { ...analysis.trs.scale }
  const scaleKeys = ['x', 'y', 'z'] as const
  worldScale[scaleKeys[canonical]] *= span / worldExtent.length
  const handleWorld = new THREE.Matrix4().compose(
    new THREE.Vector3(midpoint.x, midpoint.y, midpoint.z),
    worldRotation,
    new THREE.Vector3(worldScale.x, worldScale.y, worldScale.z),
  )
  const local = worldMatrixToLocalTransform(part, document, handleWorld)
  const localValid =
    Number.isFinite(local.position.x) &&
    Number.isFinite(local.position.y) &&
    Number.isFinite(local.position.z) &&
    Number.isFinite(local.rotation.x) &&
    Number.isFinite(local.rotation.y) &&
    Number.isFinite(local.rotation.z) &&
    Number.isFinite(local.rotation.w) &&
    Number.isFinite(local.scale.x) &&
    Number.isFinite(local.scale.y) &&
    Number.isFinite(local.scale.z) &&
    local.scale.x !== 0 &&
    local.scale.y !== 0 &&
    local.scale.z !== 0
  if (!localValid) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'nodeId',
      message: `fit for "${part.id}" is not representable in its parent space (degenerate local scale)`,
    }
  }
  const candidate: NodeRecord = {
    ...part,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
  }
  const expectedWorld = handleWorld
    .clone()
    .multiply(
      new THREE.Matrix4().makeTranslation(
        -part.pivot.x,
        -part.pivot.y,
        -part.pivot.z,
      ),
    )
  const actualWorld = createNodeWorldMatrix(candidate, document, undefined, groupsById)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'nodeId',
      message: `fit for "${part.id}" is not representable in its parent space (shear)`,
    }
  }
  return {
    ok: true,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
    changed:
      !vec3Equal(local.position, part.position) ||
      !quaternionEqual(local.rotation, part.rotation) ||
      !vec3Equal(local.scale, part.scale),
  }
}
