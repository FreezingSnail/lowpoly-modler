/**
 * Shared scene transform math for editor and viewport callers.
 *
 * A node's document transform is composed around its saved pivot:
 * `translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)`.
 * Editor helpers (rig edits, weld operands, joins) and viewport code
 * (rendering, pivot/multi-part gestures) must agree on that convention, on
 * parent-chain traversal, on sampled pose overrides, and on how a
 * pivot-centred world handle matrix decomposes back into a local transform.
 * This module owns those rules so neither side re-derives them. Face
 * triangulation stays in `viewport/meshGeometry` (re-exported here only for
 * the matrix helpers) and is untouched by this move.
 */

import * as THREE from 'three'
import type {
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from '../editor/document'

/** Local position, rotation and optional scale staged or sampled for one node. */
export interface NodePoseOverride {
  readonly position: Vec3
  readonly rotation: Quaternion
  /**
   * Absolute local scale. When omitted, the node keeps its authored rest
   * scale, so clips authored before scale was animatable are unchanged.
   */
  readonly scale?: Vec3
}

/** Sampled local pose overrides keyed by part or group id. */
export type PoseOverrideMap = ReadonlyMap<string, NodePoseOverride>

/** Local document transform produced from a world-space handle matrix. */
export interface NodeLocalTransform {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

/** Normalized signed basis columns of a world matrix (null per degenerate column). */
export interface WorldMatrixBasis {
  readonly x: Vec3 | null
  readonly y: Vec3 | null
  readonly z: Vec3 | null
}

/**
 * Result of analyzing one world matrix: its normalized basis columns and,
 * when the matrix is representable as `T * R * S`, that decomposition.
 */
export interface WorldMatrixAnalysis {
  /** Normalized linear columns, signed as authored; null where zero-length. */
  readonly basis: WorldMatrixBasis
  /** Determinant of the full 4x4 matrix. */
  readonly determinant: number
  /**
   * `T * R * S` decomposition of the whole matrix, verified by
   * reconstruction; null when the matrix shears, degenerates, or the
   * decomposition does not reproduce it. Never a fabricated rotation.
   */
  readonly trs: NodeLocalTransform | null
  /** Why `trs` is null (shear/degenerate/nonrepresentable), else null. */
  readonly diagnostic: string | null
}

/** Column lengths at or below this are degenerate (no representable axis). */
const DEGENERATE_COLUMN_LENGTH = 1e-12
/** Pairwise normalized-column dot above this is shear, not rotation+scale. */
const SHEAR_DOT_TOLERANCE = 1e-6
/** Relative reconstruction tolerance for accepting a TRS decomposition. */
const RECONSTRUCTION_TOLERANCE = 1e-6

/**
 * Analyze a composed world matrix for spatial inspection: normalized basis
 * columns, determinant, and a world TRS decomposition using the node's
 * convention (`T * R * S`, no pivot term). A matrix built from rotated
 * non-uniform scales shears — its columns are not orthogonal — so it (and
 * any zero-length column) returns `trs: null` with a diagnostic instead of
 * a rotation invented by an unchecked decompose.
 */
export function analyzeWorldMatrix(matrix: THREE.Matrix4): WorldMatrixAnalysis {
  const elements = matrix.elements
  const columns = [
    new THREE.Vector3(elements[0], elements[1], elements[2]),
    new THREE.Vector3(elements[4], elements[5], elements[6]),
    new THREE.Vector3(elements[8], elements[9], elements[10]),
  ]
  const normalized = columns.map((column) => {
    const length = column.length()
    return length > DEGENERATE_COLUMN_LENGTH ? column.clone().divideScalar(length) : null
  })
  const basis: WorldMatrixBasis = {
    x: normalized[0] === null ? null : toVec3(normalized[0]),
    y: normalized[1] === null ? null : toVec3(normalized[1]),
    z: normalized[2] === null ? null : toVec3(normalized[2]),
  }
  const determinant = matrix.determinant()

  if (normalized.some((column) => column === null)) {
    return {
      basis,
      determinant,
      trs: null,
      diagnostic:
        'degenerate world basis column (zero length): the matrix is not representable as TRS',
    }
  }
  const axes = normalized as THREE.Vector3[]
  const shears =
    Math.abs(axes[0].dot(axes[1])) > SHEAR_DOT_TOLERANCE
    || Math.abs(axes[0].dot(axes[2])) > SHEAR_DOT_TOLERANCE
    || Math.abs(axes[1].dot(axes[2])) > SHEAR_DOT_TOLERANCE
  if (shears) {
    return {
      basis,
      determinant,
      trs: null,
      diagnostic:
        'shear: world basis columns are not orthogonal, so no TRS rotation represents this matrix',
    }
  }

  const position = new THREE.Vector3()
  const rotation = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  matrix.decompose(position, rotation, scale)
  const rebuilt = new THREE.Matrix4().compose(position, rotation, scale)
  const magnitudes = [...elements, ...rebuilt.elements].map((value) => Math.abs(value))
  const tolerance = RECONSTRUCTION_TOLERANCE * Math.max(1, ...magnitudes)
  const maxDifference = elements.reduce(
    (worst, value, index) => Math.max(worst, Math.abs(value - rebuilt.elements[index])),
    0,
  )
  if (!(maxDifference <= tolerance)) {
    return {
      basis,
      determinant,
      trs: null,
      diagnostic:
        'nonrepresentable world matrix: the decomposed TRS does not reconstruct the matrix',
    }
  }
  return {
    basis,
    determinant,
    trs: {
      position: toVec3(position),
      rotation: toQuaternion(rotation),
      scale: toVec3(scale),
    },
    diagnostic: null,
  }
}

function toVector3(value: Vec3): THREE.Vector3 {
  return new THREE.Vector3(value.x, value.y, value.z)
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/**
 * Composed node transform around its saved pivot:
 * `translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)`.
 */
export function createNodeLocalMatrix(
  node: NodeRecord,
  pose?: NodePoseOverride | null,
): THREE.Matrix4 {
  const position = toVector3(pose?.position ?? node.position)
  const rotation = pose?.rotation ?? node.rotation
  const quaternion = new THREE.Quaternion(
    rotation.x,
    rotation.y,
    rotation.z,
    rotation.w,
  )
  const scale =
    pose?.scale === undefined
      ? new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z)
      : toVector3(pose.scale)

  return new THREE.Matrix4()
    .compose(position, quaternion, scale)
    .multiply(
      new THREE.Matrix4().makeTranslation(
        -node.pivot.x,
        -node.pivot.y,
        -node.pivot.z,
      ),
    )
}

/**
 * World matrix of the node's parent group chain, excluding the node itself.
 * The nearest group is applied first and ancestors premultiply it, so a
 * world-space delta can be pulled back into the node's parent space.
 */
export function createParentWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  const matrix = new THREE.Matrix4()
  const visited = new Set<string>([node.id])

  let parentId = node.parentGroupId
  while (parentId !== null) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)

    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }

    // Parent-space transform applied to the child's local matrix. The same
    // sampled override map drives rendering and pointer-drag conversion.
    matrix.premultiply(
      createNodeLocalMatrix(group, poseOverrides?.get(group.id)),
    )
    parentId = group.parentGroupId
  }

  return matrix
}

/** World matrix for any part or group, composing its parent group chain. */
export function createNodeWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  return createParentWorldMatrix(node, document, poseOverrides).multiply(
    createNodeLocalMatrix(node, poseOverrides?.get(node.id)),
  )
}

/** World matrix for a part, kept as the renderer-facing helper name. */
export function createPartWorldMatrix(
  part: PartRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  return createNodeWorldMatrix(part, document, poseOverrides)
}

/**
 * Convert a pivot-centred world handle matrix into the local position,
 * rotation and scale of `node`, preserving the node's existing pivot.
 *
 * `handleWorld` places its origin at the pivot, so the parent-space matrix is
 * already `translate(position) * rotate(rotation) * scale(scale)` and can be
 * decomposed directly. The document's trailing `translate(-pivot)` is applied
 * by the renderer and is not part of the handle.
 */
export function worldMatrixToLocalTransform(
  node: NodeRecord,
  document: ProjectDocument,
  handleWorld: THREE.Matrix4,
  poseOverrides?: PoseOverrideMap,
): NodeLocalTransform {
  const parent = createParentWorldMatrix(
    node,
    document,
    poseOverrides,
  ).invert()
  const local = parent.multiply(handleWorld.clone())

  const position = new THREE.Vector3()
  const rotation = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  local.decompose(position, rotation, scale)

  return {
    position: toVec3(position),
    rotation: toQuaternion(rotation),
    scale: toVec3(scale),
  }
}
