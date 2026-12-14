/**
 * Read-only socket-fit planner (2qk.1).
 *
 * Resolves two validated socket groups (A2 `extras.socket`) and one
 * explicit moving assembly, then solves the moving root's parent-local
 * pose that mates the moving socket to the target socket. The same pure
 * result feeds the `socket-fit` preview query and the `snap-sockets`
 * revision-pinned command, so a previewed pose and a committed pose are
 * the same computation.
 *
 * ## Mating convention
 *
 * A socket's local **+Y is its mating axis** and its local +X is the roll
 * reference. Two sockets mate with their mating axes anti-parallel (the
 * authored outward normals face each other): the moving socket's world
 * basis is the target's with local Y and Z negated — a proper 180°
 * rotation about the socket's local X.
 *
 * - `rollDegrees` (default 0) then rotates the moving socket about its own
 *   local +Y (the mating normal); positive roll follows the right-hand
 *   rule. Roll 0 aligns the moving socket's +X with the target socket's +X.
 * - `offset` (default zero) translates the moving socket origin in the
 *   **target socket's local axes**, so `{x:0,y:0.05,z:0}` leaves a 5 cm
 *   clearance along the target's mating axis.
 *
 * The moving assembly is translated and rotated rigidly: its authored
 * local scale (and pivot) is preserved exactly. The result is converted
 * through the moving root's parent frame and verified by reconstructing
 * the world matrix (relative 1e-6); a mirrored, sheared or keyed frame is
 * rejected instead of approximated.
 */

import * as THREE from 'three'
import {
  socketOf,
  type AssetSocket,
  type AssetSocketRole,
  type GroupRecord,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import {
  analyzeWorldMatrix,
  createNodeWorldMatrix,
  createParentWorldMatrix,
} from './sceneMath'

/** Stable refusal codes shared by the preview query and the command. */
export type SocketFitErrorCode =
  | 'unknown-socket'
  | 'unknown-moving-root'
  | 'moving-socket-outside-root'
  | 'target-in-moving-subtree'
  | 'role-mismatch'
  | 'animated-target'
  | 'part-locked'
  | 'transform-not-representable'
  | 'invalid-roll'
  | 'invalid-offset'

export interface SocketFitError {
  ok: false
  code: SocketFitErrorCode
  /** Field reported to the DSL issue envelope. */
  field:
    | 'movingRootId'
    | 'movingSocketId'
    | 'targetSocketId'
    | 'rollDegrees'
    | 'offset'
  message: string
}

/** Authored socket spans (meters); `differenceM` is moving minus target. */
export interface SocketSpanReport {
  movingM: number | null
  targetM: number | null
  differenceM: number | null
}

/** Solved parent-local pose of the moving assembly root. */
export interface SocketFitPlan {
  position: Vec3
  rotation: Quaternion
  /** The moving root's authored local scale, unchanged. */
  scale: Vec3
}

export interface SocketFitSuccess {
  ok: true
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  movingRole: AssetSocketRole
  targetRole: AssetSocketRole
  /** World distance the moving socket origin must travel to mate. */
  distanceM: number
  /** Degrees the moving assembly must rotate to mate (0..180). */
  angleDegrees: number
  span: SocketSpanReport
  /** Effective roll used by the plan. */
  rollDegrees: number
  plan: SocketFitPlan
  /** False when the solved pose equals the current local pose. */
  changed: boolean
  /** Verified post-fit residual (world), for the preview report. */
  residual: {
    distanceM: number
    angleDegrees: number
  }
}

export type SocketFitResult = SocketFitSuccess | SocketFitError

export interface SocketFitOptions {
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  rollDegrees?: number
  offset?: Vec3
}

/**
 * Compatibility of two socket roles under the documented mating rule:
 * `mount` and `hitch` are the complementary pair (either direction), while
 * the reference roles `placement` and `ground-contact` mate only with the
 * same role. Every other combination is a role mismatch.
 */
export function socketRolesMate(
  movingRole: AssetSocketRole,
  targetRole: AssetSocketRole,
): boolean {
  if (
    (movingRole === 'mount' && targetRole === 'hitch') ||
    (movingRole === 'hitch' && targetRole === 'mount')
  ) {
    return true
  }
  return (
    movingRole === targetRole &&
    (movingRole === 'mount' ||
      movingRole === 'placement' ||
      movingRole === 'ground-contact')
  )
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function vec3Equal(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

function quaternionEqual(left: Quaternion, right: Quaternion): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.w === right.w
  )
}

/** Every descendant id of `rootId` (groups and parts), including the root. */
function subtreeNodeIds(document: ProjectDocument, rootId: string): Set<string> {
  const ids = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const group of document.groups) {
      if (group.parentGroupId === current && !ids.has(group.id)) {
        ids.add(group.id)
        queue.push(group.id)
      }
    }
    for (const part of document.parts) {
      if (part.parentGroupId === current && !ids.has(part.id)) {
        ids.add(part.id)
      }
    }
  }
  return ids
}

/** `nodeId` plus its group ancestor chain (cycle-safe). */
function nodeAndAncestorIds(document: ProjectDocument, nodeId: string): string[] {
  const ids = [nodeId]
  const seen = new Set(ids)
  let current =
    document.groups.find((group) => group.id === nodeId)?.parentGroupId ??
    document.parts.find((part) => part.id === nodeId)?.parentGroupId ??
    null
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    ids.push(current)
    current =
      document.groups.find((group) => group.id === current)?.parentGroupId ?? null
  }
  return ids
}

/** First node id carrying authored keys in any clip, or null. */
function firstKeyedNode(
  document: ProjectDocument,
  nodeIds: ReadonlySet<string>,
): { nodeId: string; clipId: string } | null {
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (nodeIds.has(track.nodeId) && track.keys.length > 0) {
        return { nodeId: track.nodeId, clipId: clip.id }
      }
    }
  }
  return null
}

function quaternionAngleDegrees(
  left: THREE.Quaternion,
  right: THREE.Quaternion,
): number {
  const dot = Math.min(
    1,
    Math.abs(
      left.x * right.x +
        left.y * right.y +
        left.z * right.z +
        left.w * right.w,
    ),
  )
  return (2 * Math.acos(dot) * 180) / Math.PI
}

/**
 * Plan the moving root's parent-local pose that mates `movingSocketId`
 * with `targetSocketId`. Pure: reads the document hierarchy, never mutates.
 */
export function planSocketFit(
  document: ProjectDocument,
  options: SocketFitOptions,
  groupsById?: ReadonlyMap<string, GroupRecord>,
): SocketFitResult {
  const rollDegrees = options.rollDegrees ?? 0
  if (!Number.isFinite(rollDegrees)) {
    return {
      ok: false,
      code: 'invalid-roll',
      field: 'rollDegrees',
      message: 'rollDegrees must be a finite number',
    }
  }
  const offset = options.offset ?? { x: 0, y: 0, z: 0 }
  if (
    !Number.isFinite(offset.x) ||
    !Number.isFinite(offset.y) ||
    !Number.isFinite(offset.z)
  ) {
    return {
      ok: false,
      code: 'invalid-offset',
      field: 'offset',
      message: 'offset must be a finite { x, y, z } vector',
    }
  }

  const lookup = groupsById ?? new Map(document.groups.map((g) => [g.id, g]))
  const resolveSocket = (
    socketId: string,
    field: 'movingSocketId' | 'targetSocketId',
  ): { group: GroupRecord; socket: AssetSocket } | SocketFitError => {
    const group = lookup.get(socketId)
    if (group === undefined) {
      return {
        ok: false,
        code: 'unknown-socket',
        field,
        message: `unknown socket group "${socketId}"`,
      }
    }
    const socket = socketOf(group)
    if (socket === null) {
      return {
        ok: false,
        code: 'unknown-socket',
        field,
        message: `group "${socketId}" does not carry a valid socket`,
      }
    }
    return { group, socket }
  }

  const moving = resolveSocket(options.movingSocketId, 'movingSocketId')
  if (!('group' in moving)) return moving
  const target = resolveSocket(options.targetSocketId, 'targetSocketId')
  if (!('group' in target)) return target

  const movingRootPart = document.parts.find(
    (part) => part.id === options.movingRootId,
  )
  const movingRootGroup = lookup.get(options.movingRootId)
  if (movingRootPart === undefined && movingRootGroup === undefined) {
    return {
      ok: false,
      code: 'unknown-moving-root',
      field: 'movingRootId',
      message: `unknown moving assembly root "${options.movingRootId}"`,
    }
  }
  const movingRoot: NodeRecord = movingRootPart ?? movingRootGroup!

  const movingRootSubtree = subtreeNodeIds(document, options.movingRootId)
  if (!movingRootSubtree.has(options.movingSocketId)) {
    return {
      ok: false,
      code: 'moving-socket-outside-root',
      field: 'movingSocketId',
      message: `socket "${options.movingSocketId}" is not inside moving assembly "${options.movingRootId}"`,
    }
  }
  if (movingRootSubtree.has(options.targetSocketId)) {
    return {
      ok: false,
      code: 'target-in-moving-subtree',
      field: 'targetSocketId',
      message: `target socket "${options.targetSocketId}" is inside moving assembly "${options.movingRootId}"; it would move with the fit`,
    }
  }

  if (!socketRolesMate(moving.socket.role, target.socket.role)) {
    return {
      ok: false,
      code: 'role-mismatch',
      field: 'targetSocketId',
      message: `socket roles do not mate: moving is "${moving.socket.role}", target is "${target.socket.role}" (mount/hitch pair, or placement/ground-contact with the same role)`,
    }
  }

  const candidateIds = new Set<string>([
    ...nodeAndAncestorIds(document, options.movingRootId),
    ...nodeAndAncestorIds(document, options.movingSocketId),
    ...nodeAndAncestorIds(document, options.targetSocketId),
  ])
  const keyed = firstKeyedNode(document, candidateIds)
  if (keyed !== null) {
    return {
      ok: false,
      code: 'animated-target',
      field: 'movingRootId',
      message: `node "${keyed.nodeId}" has authored keys in clip "${keyed.clipId}"; socket fit requires static rest transforms`,
    }
  }

  const worldOf = (node: NodeRecord): THREE.Matrix4 =>
    createNodeWorldMatrix(node, document, undefined, lookup)

  const movingSocketWorld = worldOf(moving.group)
  const movingAnalysis = analyzeWorldMatrix(movingSocketWorld)
  if (movingAnalysis.trs === null || movingAnalysis.determinant <= 0) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'movingSocketId',
      message: `world transform of socket "${options.movingSocketId}" is not a positive TRS (${movingAnalysis.trs === null ? movingAnalysis.diagnostic : 'mirrored basis'})`,
    }
  }
  const targetSocketWorld = worldOf(target.group)
  const targetAnalysis = analyzeWorldMatrix(targetSocketWorld)
  if (targetAnalysis.trs === null || targetAnalysis.determinant <= 0) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'targetSocketId',
      message: `world transform of socket "${options.targetSocketId}" is not a positive TRS (${targetAnalysis.trs === null ? targetAnalysis.diagnostic : 'mirrored basis'})`,
    }
  }

  const rootWorld = worldOf(movingRoot)
  const oldSocketPosition = new THREE.Vector3(
    movingAnalysis.trs.position.x,
    movingAnalysis.trs.position.y,
    movingAnalysis.trs.position.z,
  )
  const oldSocketRotation = new THREE.Quaternion(
    movingAnalysis.trs.rotation.x,
    movingAnalysis.trs.rotation.y,
    movingAnalysis.trs.rotation.z,
    movingAnalysis.trs.rotation.w,
  )
  const targetPosition = new THREE.Vector3(
    targetAnalysis.trs.position.x,
    targetAnalysis.trs.position.y,
    targetAnalysis.trs.position.z,
  )
  const targetRotation = new THREE.Quaternion(
    targetAnalysis.trs.rotation.x,
    targetAnalysis.trs.rotation.y,
    targetAnalysis.trs.rotation.z,
    targetAnalysis.trs.rotation.w,
  )

  // Mating basis: target +X stays, target +Y/+Z flip (anti-parallel normal).
  const flip = new THREE.Quaternion(1, 0, 0, 0)
  const rollRadians = (rollDegrees * Math.PI) / 180
  const roll = new THREE.Quaternion(
    0,
    Math.sin(rollRadians / 2),
    0,
    Math.cos(rollRadians / 2),
  )
  const desiredRotation = targetRotation
    .clone()
    .multiply(flip)
    .multiply(roll)
    .normalize()
  const align = desiredRotation
    .clone()
    .multiply(oldSocketRotation.clone().invert())
    .normalize()

  const offsetWorld = new THREE.Vector3(offset.x, offset.y, offset.z)
    .applyQuaternion(targetRotation)
  const newSocketPosition = targetPosition.clone().add(offsetWorld)

  const rigid = new THREE.Matrix4()
    .compose(newSocketPosition, align, new THREE.Vector3(1, 1, 1))
    .multiply(
      new THREE.Matrix4().makeTranslation(
        -oldSocketPosition.x,
        -oldSocketPosition.y,
        -oldSocketPosition.z,
      ),
    )
  const expectedWorld = rigid.clone().multiply(rootWorld)

  const parentInverse = createParentWorldMatrix(
    movingRoot,
    document,
    undefined,
  ).invert()
  const handleWorld = parentInverse
    .clone()
    .multiply(expectedWorld)
    .multiply(
      new THREE.Matrix4().makeTranslation(
        movingRoot.pivot.x,
        movingRoot.pivot.y,
        movingRoot.pivot.z,
      ),
    )

  const localPosition = new THREE.Vector3()
  const localRotation = new THREE.Quaternion()
  const decomposedScale = new THREE.Vector3()
  handleWorld.decompose(localPosition, localRotation, decomposedScale)
  localRotation.normalize()

  const plan: SocketFitPlan = {
    position: toVec3(localPosition),
    rotation: toQuaternion(localRotation),
    // Preserve the authored scale exactly; verification below rejects a
    // frame where that scale cannot reproduce the solved world pose.
    scale: { ...movingRoot.scale },
  }
  const finite = [
    plan.position.x,
    plan.position.y,
    plan.position.z,
    plan.rotation.x,
    plan.rotation.y,
    plan.rotation.z,
    plan.rotation.w,
  ].every((value) => Number.isFinite(value))
  if (!finite) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'movingRootId',
      message: `fit for "${options.movingRootId}" produced a non-finite local pose`,
    }
  }

  const candidate: NodeRecord = {
    ...movingRoot,
    position: plan.position,
    rotation: plan.rotation,
    scale: plan.scale,
  }
  const candidateDocument: ProjectDocument =
    movingRootPart === undefined
      ? {
          ...document,
          groups: document.groups.map((group) =>
            group.id === movingRoot.id ? candidate : group,
          ),
        }
      : {
          ...document,
          parts: document.parts.map((part) =>
            part.id === movingRoot.id ? (candidate as PartRecord) : part,
          ),
        }
  const candidateLookup = new Map(
    candidateDocument.groups.map((group) => [group.id, group]),
  )
  const candidateRootWorld = createNodeWorldMatrix(
    candidate,
    candidateDocument,
    undefined,
    candidateLookup,
  )
  const magnitudes = expectedWorld.elements.map((value) => Math.abs(value))
  const tolerance = 1e-6 * Math.max(1, ...magnitudes)
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(
        worst,
        Math.abs(value - candidateRootWorld.elements[elementIndex]),
      ),
    0,
  )
  if (!(maxDifference <= tolerance)) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'movingRootId',
      message: `fit for "${options.movingRootId}" is not representable in its parent space at the authored scale (shear or singular parent)`,
    }
  }

  let residualDistanceM = 0
  let residualAngleDegrees = 0
  const candidateSocketNode =
    options.movingSocketId === options.movingRootId ? candidate : moving.group
  const candidateSocketWorld = createNodeWorldMatrix(
    candidateSocketNode,
    candidateDocument,
    undefined,
    candidateLookup,
  )
  const candidateAnalysis = analyzeWorldMatrix(candidateSocketWorld)
  if (candidateAnalysis.trs === null || candidateAnalysis.determinant <= 0) {
    return {
      ok: false,
      code: 'transform-not-representable',
      field: 'movingRootId',
      message: `fit for "${options.movingRootId}" leaves socket "${options.movingSocketId}" in a non-positive TRS (shear or singular parent)`,
    }
  }
  residualDistanceM = Math.hypot(
    candidateAnalysis.trs.position.x - newSocketPosition.x,
    candidateAnalysis.trs.position.y - newSocketPosition.y,
    candidateAnalysis.trs.position.z - newSocketPosition.z,
  )
  residualAngleDegrees = quaternionAngleDegrees(
    new THREE.Quaternion(
      candidateAnalysis.trs.rotation.x,
      candidateAnalysis.trs.rotation.y,
      candidateAnalysis.trs.rotation.z,
      candidateAnalysis.trs.rotation.w,
    ),
    desiredRotation,
  )

  const movingSpan = moving.socket.spanM ?? null
  const targetSpan = target.socket.spanM ?? null

  return {
    ok: true,
    movingRootId: options.movingRootId,
    movingSocketId: options.movingSocketId,
    targetSocketId: options.targetSocketId,
    movingRole: moving.socket.role,
    targetRole: target.socket.role,
    distanceM: oldSocketPosition.distanceTo(newSocketPosition),
    angleDegrees: quaternionAngleDegrees(oldSocketRotation, desiredRotation),
    span: {
      movingM: movingSpan,
      targetM: targetSpan,
      differenceM:
        movingSpan !== null && targetSpan !== null
          ? movingSpan - targetSpan
          : null,
    },
    rollDegrees,
    plan,
    changed:
      !vec3Equal(plan.position, movingRoot.position) ||
      !quaternionEqual(plan.rotation, movingRoot.rotation) ||
      !vec3Equal(plan.scale, movingRoot.scale),
    residual: {
      distanceM: residualDistanceM,
      angleDegrees: residualAngleDegrees,
    },
  }
}
