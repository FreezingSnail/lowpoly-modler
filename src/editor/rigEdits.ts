/**
 * Plain document commands for rigid rig edits: placing pivots and attaching or
 * detaching nodes in the existing part/group hierarchy.
 *
 * Every command receives a committed `ProjectDocument` and returns a new
 * snapshot without mutating the input. Callers route finished commands through
 * `EditorSession.apply`, so a pivot move or a reparent is exactly one undo
 * step. All validation runs before a snapshot is built, so a rejected edit
 * leaves the project untouched.
 *
 * A node's local matrix is `translate(position) * rotate(rotation) *
 * scale(scale) * translate(-pivot)`. The pivot is expressed in the node's
 * local space and its parent-space location is `position`, so moving the saved
 * pivot compensates `position` by `rotate * scale * (newPivot - oldPivot)` to
 * keep the resting placement unchanged.
 *
 * Reparenting a node only changes `parentGroupId` and its local transform. The
 * new local transform is `inverse(newParentWorld) * oldWorld`; the existing
 * `worldMatrixToLocalTransform` conversion absorbs the saved pivot before
 * decomposition. The result is recomposed and compared with the desired matrix
 * so a transform that would need shear is rejected instead of silently
 * dropping geometry.
 *
 * Existing identity grouping stays valid: the group inserted by
 * `groupSiblings` has an identity local matrix, so attaching to it preserves
 * the attached node's world placement with no extra compensation.
 */

import * as THREE from 'three'
import type {
  GroupRecord,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import {
  analyzeWorldMatrix,
  createNodeLocalMatrix,
  createNodeWorldMatrix,
  createParentWorldMatrix,
  worldMatrixToLocalTransform,
} from '../scene/sceneMath'
import type { DocumentEdit } from './session'
import type { AnimationClip, PoseKey } from './animationTypes'
import { normalizeQuaternion } from './animationPose'
import { skinBlockReasonForIds, skinnedPartIdsForNodeIds } from './partSkin'

function assertSkinNodeAllowed(
  document: ProjectDocument,
  nodeId: string,
  operation: 'rest-move' | 'reparent',
): void {
  const reason = skinBlockReasonForIds(
    document,
    skinnedPartIdsForNodeIds(document, [nodeId]),
    operation,
  )
  if (reason !== null) throw new Error(reason)
}

/** Relative tolerance for comparing a recomposed matrix with the desired one. */
const MATRIX_EPSILON = 1e-6

/** Determinant magnitude below which a parent transform is treated singular. */
const SINGULAR_EPSILON = 1e-9

function isPart(node: NodeRecord): node is PartRecord {
  return 'mesh' in node
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

function requireNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord {
  const node = findNode(document, nodeId)
  if (node === undefined) {
    throw new Error(`Cannot edit unknown node "${nodeId}"`)
  }
  return node
}

function requireFiniteVec3(value: Vec3, label: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(value[axis])) {
      throw new Error(`${label}.${axis} must be a finite number`)
    }
  }
}

function sameVec3(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

/** Apply a node rotation and scale to a local-space offset. */
function rotateScaleVector(
  rotation: Quaternion,
  scale: Vec3,
  vector: Vec3,
): Vec3 {
  const scaled = new THREE.Vector3(
    vector.x * scale.x,
    vector.y * scale.y,
    vector.z * scale.z,
  )
  scaled.applyQuaternion(
    new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
  )
  return { x: scaled.x, y: scaled.y, z: scaled.z }
}

/** Every group id below `groupId`, including the group itself. */
function collectGroupSubtree(
  document: ProjectDocument,
  groupId: string,
): Set<string> {
  const subtree = new Set<string>([groupId])
  let expanded = true

  while (expanded) {
    expanded = false
    for (const group of document.groups) {
      if (
        group.parentGroupId !== null &&
        subtree.has(group.parentGroupId) &&
        !subtree.has(group.id)
      ) {
        subtree.add(group.id)
        expanded = true
      }
    }
  }

  return subtree
}

/**
 * The node id plus every descendant group and part. Parts cannot be parents, so
 * a part resolves to just itself.
 */
function collectSubtreeNodeIds(
  document: ProjectDocument,
  node: PartRecord | GroupRecord,
): Set<string> {
  if (isPart(node)) {
    return new Set<string>([node.id])
  }

  const groupIds = collectGroupSubtree(document, node.id)
  const ids = new Set<string>(groupIds)
  for (const part of document.parts) {
    if (part.parentGroupId !== null && groupIds.has(part.parentGroupId)) {
      ids.add(part.id)
    }
  }
  return ids
}

function hasAuthoredKeys(document: ProjectDocument, nodeId: string): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some(
      (track) => track.nodeId === nodeId && track.keys.length > 0,
    ),
  )
}

function subtreeHasAuthoredKeys(
  document: ProjectDocument,
  nodeIds: ReadonlySet<string>,
): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some(
      (track) => nodeIds.has(track.nodeId) && track.keys.length > 0,
    ),
  )
}

/**
 * Opt-in behaviour for {@link reparentNode}. The default (omitted or false)
 * is the strict legacy move: keyed subtrees and any conversion that needs a
 * non-uniform frame are rejected.
 */
export interface ReparentNodeOptions {
  /**
   * Convert the moved root's rest transform and its own authored keys from
   * the old parent frame into the new one so its world motion survives.
   * Requires static old and new ancestor chains and a static positive
   * uniform-scale frame conversion; descendant-local tracks are untouched.
   */
  preserveMotion?: boolean
}

/** Maximum unit-length error accepted for a converted rest rotation. */
const UNIT_ROTATION_EPSILON = 1e-6

/** Every group id in `parentGroupId`'s ancestor chain, nearest first. */
function collectAncestorGroupIds(
  document: ProjectDocument,
  parentGroupId: string | null,
): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  let current = parentGroupId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    ids.push(current)
    current =
      document.groups.find((group) => group.id === current)?.parentGroupId ??
      null
  }
  return ids
}

/**
 * First ancestor group that carries authored keys in any clip, with the clip
 * that animates it. A time-varying ancestor makes a single constant frame
 * conversion impossible.
 */
function findAnimatedAncestor(
  document: ProjectDocument,
  ancestorIds: readonly string[],
): { groupId: string; clipId: string } | null {
  const ids = new Set(ancestorIds)
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (ids.has(track.nodeId) && track.keys.length > 0) {
        return { groupId: track.nodeId, clipId: clip.id }
      }
    }
  }
  return null
}

/**
 * Static frame conversion between the old and new parent frames:
 * `inverse(newParentWorld) * oldParentWorld`. Motion preservation only
 * supports a positive uniform scale (one `k`), so interpolation stays exact.
 */
interface FrameConversion {
  readonly matrix: THREE.Matrix4
  readonly translation: THREE.Vector3
  readonly rotation: THREE.Quaternion
  readonly scale: number
}

function requireFrameConversion(
  nodeId: string,
  matrix: THREE.Matrix4,
): FrameConversion {
  const analysis = analyzeWorldMatrix(matrix)
  if (analysis.trs === null) {
    throw new Error(
      `Cannot reparent node "${nodeId}" while preserving motion: ${
        analysis.diagnostic ?? 'the frame conversion is not representable'
      }`,
    )
  }

  const { position, rotation, scale } = analysis.trs
  const largest = Math.max(1, Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z))
  const uniform =
    Math.abs(scale.x - scale.y) <= MATRIX_EPSILON * largest &&
    Math.abs(scale.x - scale.z) <= MATRIX_EPSILON * largest
  const positive = scale.x > 0 && scale.y > 0 && scale.z > 0
  if (uniform && positive) {
    return {
      matrix,
      translation: new THREE.Vector3(position.x, position.y, position.z),
      rotation: new THREE.Quaternion(
        rotation.x,
        rotation.y,
        rotation.z,
        rotation.w,
      ),
      scale: scale.x,
    }
  }

  const reason = positive
    ? `a non-uniform scale (${scale.x}, ${scale.y}, ${scale.z})`
    : `a mirroring or non-positive scale (${scale.x}, ${scale.y}, ${scale.z})`
  throw new Error(
    `Cannot reparent node "${nodeId}" while preserving motion: the frame conversion has ${reason}, so interpolation cannot preserve the world poses`,
  )
}

/** Convert a pivot position across a positive uniform-scale frame change. */
function convertMotionPosition(
  conversion: FrameConversion,
  position: Vec3,
): Vec3 {
  const converted = new THREE.Vector3(
    position.x,
    position.y,
    position.z,
  )
    .multiplyScalar(conversion.scale)
    .applyQuaternion(conversion.rotation)
  return {
    x: converted.x + conversion.translation.x,
    y: converted.y + conversion.translation.y,
    z: converted.z + conversion.translation.z,
  }
}

/** Convert one authored key of the moved root; frames and ids are untouched. */
function convertPoseKey(
  conversion: FrameConversion,
  key: PoseKey,
): PoseKey {
  const rotation = normalizeQuaternion(key.rotation)
  const convertedRotation = new THREE.Quaternion(
    rotation.x,
    rotation.y,
    rotation.z,
    rotation.w,
  ).premultiply(conversion.rotation)
  return {
    frame: key.frame,
    position: convertMotionPosition(conversion, key.position),
    rotation: normalizeQuaternion({
      x: convertedRotation.x,
      y: convertedRotation.y,
      z: convertedRotation.z,
      w: convertedRotation.w,
    }),
    ...(key.scale === undefined
      ? {}
      : {
          scale: {
            x: key.scale.x * conversion.scale,
            y: key.scale.y * conversion.scale,
            z: key.scale.z * conversion.scale,
          },
        }),
  }
}

/**
 * Rewrite the moved root's own tracks across every clip; other tracks and
 * clip identity are reused unchanged. Returns the input array when the root
 * has no authored track anywhere.
 */
function convertMovedRootClips(
  document: ProjectDocument,
  nodeId: string,
  conversion: FrameConversion,
): AnimationClip[] {
  let changed = false
  const clips = document.clips.map((clip) => {
    let clipChanged = false
    const tracks = clip.tracks.map((track) => {
      if (track.nodeId !== nodeId || track.keys.length === 0) {
        return track
      }
      clipChanged = true
      return {
        nodeId: track.nodeId,
        keys: track.keys.map((key) => convertPoseKey(conversion, key)),
      }
    })
    if (!clipChanged) {
      return clip
    }
    changed = true
    return { ...clip, tracks }
  })
  return changed ? clips : document.clips
}

/** Non-finite-safe quaternion unit check for the moved root's rest rotation. */
function isUnitRotation(rotation: Quaternion): boolean {
  const length = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w)
  return Number.isFinite(length) && Math.abs(length - 1) <= UNIT_ROTATION_EPSILON
}

function isInvertible(matrix: THREE.Matrix4): boolean {
  return Math.abs(matrix.determinant()) > SINGULAR_EPSILON
}

function matricesClose(
  left: THREE.Matrix4,
  right: THREE.Matrix4,
): boolean {
  const leftElements = left.elements
  const rightElements = right.elements

  for (let index = 0; index < 16; index += 1) {
    const expected = leftElements[index]
    const actual = rightElements[index]
    if (!Number.isFinite(expected) || !Number.isFinite(actual)) {
      return false
    }
    const tolerance =
      MATRIX_EPSILON * Math.max(1, Math.abs(expected), Math.abs(actual))
    if (Math.abs(actual - expected) > tolerance) {
      return false
    }
  }

  return true
}

function replaceNodeTransform(
  document: ProjectDocument,
  nodeId: string,
  update: (node: PartRecord | GroupRecord) => PartRecord | GroupRecord,
): ProjectDocument {
  if (document.parts.some((part) => part.id === nodeId)) {
    return {
      ...document,
      parts: document.parts.map((part) =>
        part.id === nodeId ? (update(part) as PartRecord) : part,
      ),
    }
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    return {
      ...document,
      groups: document.groups.map((group) =>
        group.id === nodeId ? (update(group) as GroupRecord) : group,
      ),
    }
  }

  throw new Error(`Cannot edit unknown node "${nodeId}"`)
}

/**
 * Move a node's saved pivot to `pivot` (in the node's local space) and
 * compensate its parent-space `position` so the resting local matrix, and thus
 * the world pose of the node and all of its children, is unchanged.
 *
 * Pivot changes on a node that already owns authored keys are rejected: keys
 * store the pivot's parent-space position, so the same keys would describe a
 * different local motion after the pivot moved.
 */
export function setNodePivot(
  document: ProjectDocument,
  nodeId: string,
  pivot: Vec3,
): ProjectDocument {
  requireFiniteVec3(pivot, 'pivot')
  const node = requireNode(document, nodeId)

  if (sameVec3(node.pivot, pivot)) {
    return document
  }

  assertSkinNodeAllowed(document, nodeId, 'rest-move')

  if (hasAuthoredKeys(document, nodeId)) {
    throw new Error(
      `Cannot move the pivot of keyed node "${nodeId}": remove its animation keys first`,
    )
  }

  const offset = rotateScaleVector(node.rotation, node.scale, {
    x: pivot.x - node.pivot.x,
    y: pivot.y - node.pivot.y,
    z: pivot.z - node.pivot.z,
  })

  const nextNode: PartRecord | GroupRecord = {
    ...node,
    position: {
      x: node.position.x + offset.x,
      y: node.position.y + offset.y,
      z: node.position.z + offset.z,
    },
    pivot: { x: pivot.x, y: pivot.y, z: pivot.z },
  }

  // Keeping rotation, scale and the compensated position must leave the local
  // matrix untouched. This can only fail through numeric corruption, not shear,
  // but checking here keeps the command's invariant explicit.
  if (!matricesClose(createNodeLocalMatrix(nextNode), createNodeLocalMatrix(node))) {
    throw new Error(`Cannot move the pivot of node "${nodeId}": transform is not representable`)
  }

  return replaceNodeTransform(document, nodeId, () => nextNode)
}

/**
 * Attach a node to `newParentGroupId`, or detach it by passing `null`.
 *
 * The node's world transform is preserved at rest by deriving the new local
 * transform from `inverse(newParentWorld) * oldWorld` and keeping the saved
 * pivot. Cycles, missing parents, singular parent transforms, keyed subtrees
 * and transforms that would require shear are rejected before any snapshot is
 * built.
 */
export function reparentNode(
  document: ProjectDocument,
  nodeId: string,
  newParentGroupId: string | null,
  options?: ReparentNodeOptions,
): ProjectDocument {
  const node = requireNode(document, nodeId)

  if (newParentGroupId === node.parentGroupId) {
    return document
  }

  assertSkinNodeAllowed(document, nodeId, 'reparent')

  let newParent: GroupRecord | null = null
  if (newParentGroupId !== null) {
    const candidate = document.groups.find(
      (group) => group.id === newParentGroupId,
    )
    if (candidate === undefined) {
      throw new Error(
        `Cannot reparent node "${nodeId}": unknown parent group "${newParentGroupId}"`,
      )
    }
    newParent = candidate

    if (!isPart(node)) {
      const descendants = collectGroupSubtree(document, node.id)
      if (descendants.has(newParentGroupId)) {
        throw new Error(
          `Cannot reparent group "${nodeId}" under its own descendant "${newParentGroupId}"`,
        )
      }
    }
  }

  if (options?.preserveMotion === true) {
    return reparentNodePreservingMotion(
      document,
      node,
      newParent,
      newParentGroupId,
    )
  }

  const subtree = collectSubtreeNodeIds(document, node)
  if (subtreeHasAuthoredKeys(document, subtree)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": its subtree contains animation keys`,
    )
  }

  const newParentWorld =
    newParent === null
      ? new THREE.Matrix4()
      : createNodeWorldMatrix(newParent, document)
  if (!isInvertible(newParentWorld)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": parent "${
        newParent?.id ?? 'root'
      }" has a non-invertible transform`,
    )
  }

  const oldWorld = createNodeWorldMatrix(node, document)
  const handleWorld = oldWorld
    .clone()
    .multiply(
      new THREE.Matrix4().makeTranslation(
        node.pivot.x,
        node.pivot.y,
        node.pivot.z,
      ),
    )

  // Reuse the viewport conversion with the candidate parent substituted, so the
  // pivot is absorbed before decomposition exactly like a handle gesture.
  const candidateNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
  }
  const transform = worldMatrixToLocalTransform(
    candidateNode,
    document,
    handleWorld,
  )

  const desiredLocal = newParentWorld.clone().invert().multiply(oldWorld)
  const recomposed = createNodeLocalMatrix({
    ...node,
    position: transform.position,
    rotation: transform.rotation,
    scale: transform.scale,
  })
  if (!matricesClose(recomposed, desiredLocal)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": the new parent transform would require shear`,
    )
  }

  const nextNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
    position: { ...transform.position },
    rotation: { ...transform.rotation },
    scale: { ...transform.scale },
  }

  return replaceNodeTransform(document, nodeId, () => nextNode)
}

/**
 * Opt-in reparent that keeps the moved root's world motion across time.
 *
 * The old and new parent chains must be static (no authored ancestor keys)
 * and `inverse(newParentWorld) * oldParentWorld` must be a positive uniform
 * scale with any rotation and translation. Under that constant conversion the
 * moved root's rest transform and every one of its own keys are rewritten;
 * descendant-local tracks, pivots and clip/track ids stay untouched. Each
 * converted rest pose and key is verified against the old local matrix, so
 * non-unit rotations and interpolation-unsafe frames reject before any
 * snapshot is built.
 */
function reparentNodePreservingMotion(
  document: ProjectDocument,
  node: PartRecord | GroupRecord,
  newParent: GroupRecord | null,
  newParentGroupId: string | null,
  allowAnimatedAncestors = false,
): ProjectDocument {
  const nodeId = node.id
  const oldAncestors = collectAncestorGroupIds(document, node.parentGroupId)
  const newAncestors = collectAncestorGroupIds(document, newParent?.id ?? null)
  const animated = allowAnimatedAncestors
    ? null
    : findAnimatedAncestor(document, [
        ...oldAncestors,
        ...newAncestors,
      ])
  if (animated !== null) {
    throw new Error(
      `Cannot reparent node "${nodeId}" while preserving motion: ancestor group "${animated.groupId}" is time-varying in clip "${animated.clipId}", so no single frame conversion can preserve its world motion`,
    )
  }

  if (!isUnitRotation(node.rotation)) {
    throw new Error(
      `Cannot reparent node "${nodeId}" while preserving motion: its rest rotation is not unit-length, so its keyed motion cannot be converted`,
    )
  }

  const newParentWorld =
    newParent === null
      ? new THREE.Matrix4()
      : createNodeWorldMatrix(newParent, document)
  if (!isInvertible(newParentWorld)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": parent "${
        newParent?.id ?? 'root'
      }" has a non-invertible transform`,
    )
  }

  const oldParentWorld = createParentWorldMatrix(node, document)
  const conversion = requireFrameConversion(
    nodeId,
    newParentWorld.clone().invert().multiply(oldParentWorld),
  )

  const oldWorld = oldParentWorld
    .clone()
    .multiply(createNodeLocalMatrix(node))
  const handleWorld = oldWorld
    .clone()
    .multiply(
      new THREE.Matrix4().makeTranslation(
        node.pivot.x,
        node.pivot.y,
        node.pivot.z,
      ),
    )
  const candidateNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
  }
  const transform = worldMatrixToLocalTransform(
    candidateNode,
    document,
    handleWorld,
  )

  const desiredLocal = newParentWorld.clone().invert().multiply(oldWorld)
  const nextNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
    position: { ...transform.position },
    rotation: { ...transform.rotation },
    scale: { ...transform.scale },
  }
  if (!matricesClose(createNodeLocalMatrix(nextNode), desiredLocal)) {
    throw new Error(
      `Cannot reparent node "${nodeId}" while preserving motion: the converted rest transform does not reproduce the old world pose`,
    )
  }

  verifyConvertedMotionKeys(document, node, nextNode, conversion)
  const clips = convertMovedRootClips(document, nodeId, conversion)

  const moved = replaceNodeTransform(document, nodeId, () => nextNode)
  return clips === document.clips ? moved : { ...moved, clips }
}

/** Reject a key whose converted local matrix does not match the old pose. */
function verifyConvertedMotionKeys(
  document: ProjectDocument,
  node: PartRecord | GroupRecord,
  nextNode: PartRecord | GroupRecord,
  conversion: FrameConversion,
): void {
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (track.nodeId !== node.id || track.keys.length === 0) {
        continue
      }
      for (const key of track.keys) {
        const rotation = normalizeQuaternion(key.rotation)
        const desired = conversion.matrix
          .clone()
          .multiply(
            createNodeLocalMatrix(node, {
              position: key.position,
              rotation,
              ...(key.scale === undefined ? {} : { scale: key.scale }),
            }),
          )
        const converted = convertPoseKey(conversion, key)
        const actual = createNodeLocalMatrix(nextNode, {
          position: converted.position,
          rotation: converted.rotation,
          ...(converted.scale === undefined ? {} : { scale: converted.scale }),
        })
        if (!matricesClose(actual, desired)) {
          throw new Error(
            `Cannot reparent node "${node.id}" while preserving motion: key at frame ${key.frame} of clip "${clip.id}" cannot be converted into the new parent frame`,
          )
        }
      }
    }
  }
}

/**
 * Reparent a node under `newParentGroupId` so it FOLLOWS that parent's later
 * posing, while its rest world pose is preserved. This is the attach
 * counterpart of {@link reparentNode}: an animated new parent is the point,
 * not a conflict, so the frame conversion is taken between the old and new
 * parent REST frames.
 *
 * The moved root's own authored keys are converted by that constant rest
 * frame conversion (which must be a positive uniform scale, exactly as for
 * `preserveMotion`); descendant-local tracks are untouched because their
 * local frames do not change. A keyed root whose conversion would need a
 * non-uniform/mirroring/sheared frame, or whose rest rotation is not unit
 * length, is rejected and the caller must refuse the attach with that
 * reason. Keyed descendants never block this operation.
 */
export function reparentNodeToFollow(
  document: ProjectDocument,
  nodeId: string,
  newParentGroupId: string,
): ProjectDocument {
  const node = requireNode(document, nodeId)
  if (newParentGroupId === node.parentGroupId) {
    return document
  }
  assertSkinNodeAllowed(document, nodeId, 'reparent')
  const candidate = document.groups.find(
    (group) => group.id === newParentGroupId,
  )
  if (candidate === undefined) {
    throw new Error(
      `Cannot reparent node "${nodeId}": unknown parent group "${newParentGroupId}"`,
    )
  }
  if (!isPart(node)) {
    const descendants = collectGroupSubtree(document, node.id)
    if (descendants.has(newParentGroupId)) {
      throw new Error(
        `Cannot reparent group "${nodeId}" under its own descendant "${newParentGroupId}"`,
      )
    }
  }
  if (hasAuthoredKeys(document, nodeId)) {
    return reparentNodePreservingMotion(
      document,
      node,
      candidate,
      newParentGroupId,
      true,
    )
  }
  // Unkeyed root: the legacy rest reparent is exact, and descendant keys
  // stay valid in their unchanged local frames, so judge representability
  // on the rest document and restore the authored clips afterwards.
  const rest = reparentNode({ ...document, clips: [] }, nodeId, newParentGroupId)
  return rest === document ? document : { ...rest, clips: document.clips }
}

/** Session-compatible edit for {@link reparentNodeToFollow}. */
export function reparentNodeToFollowEdit(
  nodeId: string,
  newParentGroupId: string,
): DocumentEdit {
  return (document) => reparentNodeToFollow(document, nodeId, newParentGroupId)
}

/** Attach a node to an existing group while preserving its world pose. */
export function attachNode(
  document: ProjectDocument,
  nodeId: string,
  parentGroupId: string,
  options?: ReparentNodeOptions,
): ProjectDocument {
  return reparentNode(document, nodeId, parentGroupId, options)
}

/** Detach a node to the scene root while preserving its world pose. */
export function detachNode(
  document: ProjectDocument,
  nodeId: string,
  options?: ReparentNodeOptions,
): ProjectDocument {
  return reparentNode(document, nodeId, null, options)
}

/** Session-compatible edit for {@link setNodePivot}. */
export function setNodePivotEdit(nodeId: string, pivot: Vec3): DocumentEdit {
  return (document) => setNodePivot(document, nodeId, pivot)
}

/** Session-compatible edit for {@link reparentNode}. */
export function reparentNodeEdit(
  nodeId: string,
  newParentGroupId: string | null,
  options?: ReparentNodeOptions,
): DocumentEdit {
  return (document) =>
    reparentNode(document, nodeId, newParentGroupId, options)
}

/** Session-compatible edit for {@link attachNode}. */
export function attachNodeEdit(
  nodeId: string,
  parentGroupId: string,
  options?: ReparentNodeOptions,
): DocumentEdit {
  return (document) => attachNode(document, nodeId, parentGroupId, options)
}

/** Session-compatible edit for {@link detachNode}. */
export function detachNodeEdit(
  nodeId: string,
  options?: ReparentNodeOptions,
): DocumentEdit {
  return (document) => detachNode(document, nodeId, options)
}
