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
  GroupRecord,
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
/**
 * Shared parent-lookup build counter (4yi.4 profiling): incremented by
 * {@link buildGroupLookup} so dense-scene tests can assert one build
 * per scene update instead of one per part.
 *
 * `groupWorldCompositions` (l5j.4 profiling) counts ancestor group world
 * matrices actually composed by one {@link createParentWorldMatrixCache}
 * instance: a frame that reuses shared ancestors stays at or below the
 * number of distinct groups on the moved chains, and an unchanged pose
 * composes none.
 */
export const sceneMathStats = { parentLookupBuilds: 0, groupWorldCompositions: 0 }

/** Build the group-id lookup once for reuse across a scene update. */
export function buildGroupLookup(
  document: ProjectDocument,
): Map<string, GroupRecord> {
  sceneMathStats.parentLookupBuilds += 1
  return new Map(document.groups.map((group) => [group.id, group]))
}

export function createParentWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  groupsById: ReadonlyMap<string, GroupRecord> = buildGroupLookup(document),
): THREE.Matrix4 {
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
  groupsById?: ReadonlyMap<string, GroupRecord>,
): THREE.Matrix4 {
  return createParentWorldMatrix(node, document, poseOverrides, groupsById).multiply(
    createNodeLocalMatrix(node, poseOverrides?.get(node.id)),
  )
}

/**
 * Frame-local memo over ancestor group world matrices (l5j.4).
 *
 * One instance serves exactly one scene update: create it next to the
 * shared group lookup, compose every part/group of the update through
 * {@link createParentWorldMatrixCached} / {@link createNodeWorldMatrixCached},
 * then drop it. Nothing is retained across updates, so structural edits
 * (re-parenting, renames, deleted groups) can never observe a stale
 * matrix.
 *
 * `groupWorldMatrix(id)` returns the group's full world matrix
 * (`parentWorld * local`), composing each ancestor at most once. A
 * group's parent chain is acyclic in a valid document; when the chain
 * revisits a group the method returns null and callers must fall back
 * to {@link createParentWorldMatrix}, whose exact walk terminates at
 * the revisit (malformed documents keep their existing finite result
 * and exact matrix value).
 */
export interface ParentWorldMatrixCache {
  /**
   * World matrix of `group id`, or null when its ancestor chain repeats
   * a group id (caller falls back to the non-memoized walk). Missing
   * parent records end the chain like `createParentWorldMatrix`.
   */
  readonly groupWorldMatrix: (groupId: string) => THREE.Matrix4 | null
}

/**
 * Build a frame-local ancestor memo over `groupsById` + sampled pose
 * overrides (l5j.4). Pivot order is unchanged: every ancestor composes
 * through {@link createNodeLocalMatrix} around its own saved pivot, and
 * world matrices nest as `parentWorld * local`, exactly the premultiply
 * order of {@link createParentWorldMatrix}. Nested non-uniform scales
 * therefore compose identically.
 */
export function createParentWorldMatrixCache(
  groupsById: ReadonlyMap<string, GroupRecord>,
  poseOverrides?: PoseOverrideMap,
): ParentWorldMatrixCache {
  const memo = new Map<string, THREE.Matrix4>()
  const cyclic = new Set<string>()

  const groupWorldMatrix = (groupId: string): THREE.Matrix4 | null => {
    const cached = memo.get(groupId)
    if (cached !== undefined) {
      return cached
    }
    if (cyclic.has(groupId)) {
      return null
    }
    // Walk to the first memoized/root/missing ancestor, then compose
    // back down so every group on the chain is stored exactly once.
    const chain: GroupRecord[] = []
    const visited = new Set<string>()
    let current = groupsById.get(groupId)
    const world = new THREE.Matrix4()
    while (current !== undefined) {
      const hit = memo.get(current.id)
      if (hit !== undefined) {
        world.copy(hit)
        break
      }
      if (cyclic.has(current.id)) {
        for (const group of chain) {
          cyclic.add(group.id)
        }
        return null
      }
      if (visited.has(current.id)) {
        // Revisit: every group on this chain has an undefined world
        // matrix under the historical walk-from-node semantics.
        for (const group of chain) {
          cyclic.add(group.id)
        }
        cyclic.add(current.id)
        return null
      }
      visited.add(current.id)
      chain.push(current)
      current =
        current.parentGroupId === null
          ? undefined
          : groupsById.get(current.parentGroupId)
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const group = chain[index]
      world.multiply(createNodeLocalMatrix(group, poseOverrides?.get(group.id)))
      sceneMathStats.groupWorldCompositions += 1
      memo.set(group.id, world.clone())
    }
    return memo.get(groupId) ?? null
  }

  return { groupWorldMatrix }
}

/**
 * Cached parent-world variant of {@link createParentWorldMatrix}.
 * Falls back to the exact non-memoized walk only for cyclic chains, so
 * valid hierarchies compose each ancestor once per update while
 * malformed ones keep their previous matrix value.
 */
export function createParentWorldMatrixCached(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  groupsById: ReadonlyMap<string, GroupRecord>,
  cache: ParentWorldMatrixCache,
): THREE.Matrix4 {
  if (node.parentGroupId === null) {
    return new THREE.Matrix4()
  }
  const parent = cache.groupWorldMatrix(node.parentGroupId)
  if (parent === null) {
    return createParentWorldMatrix(node, document, poseOverrides, groupsById)
  }
  return parent.clone()
}

/** Cached world matrix for any part or group (l5j.4). */
export function createNodeWorldMatrixCached(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  groupsById: ReadonlyMap<string, GroupRecord>,
  cache: ParentWorldMatrixCache,
): THREE.Matrix4 {
  return createParentWorldMatrixCached(
    node,
    document,
    poseOverrides,
    groupsById,
    cache,
  ).multiply(createNodeLocalMatrix(node, poseOverrides?.get(node.id)))
}

/**
 * Matrix of `node` relative to an ancestor group: the node's own local
 * matrix composed with every ancestor below (and excluding) the named
 * ancestor, nearest first. This is the transform that maps the node's
 * mesh vertices into the ancestor's local frame. A missing ancestor ends
 * the walk like `createParentWorldMatrix` (corrupt chains stay finite).
 */
export function createNodeMatrixRelativeToAncestor(
  node: NodeRecord,
  ancestorId: string,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  groupsById: ReadonlyMap<string, GroupRecord> = buildGroupLookup(document),
): THREE.Matrix4 {
  const matrix = createNodeLocalMatrix(node, poseOverrides?.get(node.id))
  const visited = new Set<string>([node.id])
  let parentId = node.parentGroupId
  while (parentId !== null && parentId !== ancestorId) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)
    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }
    matrix.premultiply(createNodeLocalMatrix(group, poseOverrides?.get(group.id)))
    parentId = group.parentGroupId
  }
  return matrix
}

/** Axis-aligned bounds over a point set (null when empty). */
export interface AxisAlignedBounds {
  readonly min: Vec3
  readonly max: Vec3
  readonly size: Vec3
}

/** Bounds box of `points` in their current frame; null for no points. */
export function axisAlignedBounds(
  points: readonly Vec3[],
): AxisAlignedBounds | null {
  if (points.length === 0) {
    return null
  }
  const min = { ...points[0] }
  const max = { ...points[0] }
  for (const point of points) {
    min.x = Math.min(min.x, point.x)
    min.y = Math.min(min.y, point.y)
    min.z = Math.min(min.z, point.z)
    max.x = Math.max(max.x, point.x)
    max.y = Math.max(max.y, point.y)
    max.z = Math.max(max.z, point.z)
  }
  return {
    min,
    max,
    size: { x: max.x - min.x, y: max.y - min.y, z: max.z - min.z },
  }
}

/** Oriented (object-frame) bounds: centre, orthonormal axes, half-extents. */
export interface OrientedBounds {
  readonly center: Vec3
  readonly axes: WorldMatrixBasis & { x: Vec3; y: Vec3; z: Vec3 }
  readonly halfExtents: Vec3
}

/**
 * Oriented bounds of world points in the frame of `basis` (normalized
 * world-matrix columns). Returns null when any axis is degenerate or the
 * axes are not orthogonal (shear) — callers report the axis-aligned
 * bounds plus a diagnostic instead of inventing an orientation.
 */
export function orientedBoundsFromPoints(
  points: readonly Vec3[],
  basis: WorldMatrixBasis,
): OrientedBounds | null {
  if (points.length === 0 || basis.x === null || basis.y === null || basis.z === null) {
    return null
  }
  const axes = { x: basis.x, y: basis.y, z: basis.z }
  const axisList = [axes.x, axes.y, axes.z]
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      const a = axisList[i]
      const b = axisList[j]
      const dot = a.x * b.x + a.y * b.y + a.z * b.z
      if (Math.abs(dot) > SHEAR_DOT_TOLERANCE) {
        return null
      }
    }
  }
  const mins = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const maxs = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  for (const point of points) {
    for (let i = 0; i < 3; i += 1) {
      const axis = axisList[i]
      const projected = point.x * axis.x + point.y * axis.y + point.z * axis.z
      mins[i] = Math.min(mins[i], projected)
      maxs[i] = Math.max(maxs[i], projected)
    }
  }
  const mids = mins.map((min, index) => (min + maxs[index]) / 2)
  const center = {
    x: axes.x.x * mids[0] + axes.y.x * mids[1] + axes.z.x * mids[2],
    y: axes.x.y * mids[0] + axes.y.y * mids[1] + axes.z.y * mids[2],
    z: axes.x.z * mids[0] + axes.y.z * mids[1] + axes.z.z * mids[2],
  }
  return {
    center,
    axes,
    halfExtents: {
      x: (maxs[0] - mins[0]) / 2,
      y: (maxs[1] - mins[1]) / 2,
      z: (maxs[2] - mins[2]) / 2,
    },
  }
}

/** World matrix for a part, kept as the renderer-facing helper name. */
export function createPartWorldMatrix(
  part: PartRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  groupsById?: ReadonlyMap<string, GroupRecord>,
): THREE.Matrix4 {
  return createNodeWorldMatrix(part, document, poseOverrides, groupsById)
}

/** Cached-world-matrix variant of {@link createPartWorldMatrix} (l5j.4). */
export function createPartWorldMatrixCached(
  part: PartRecord,
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  groupsById: ReadonlyMap<string, GroupRecord>,
  cache: ParentWorldMatrixCache,
): THREE.Matrix4 {
  return createNodeWorldMatrixCached(
    part,
    document,
    poseOverrides,
    groupsById,
    cache,
  )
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

/**
 * Normalize an axis-angle rotation (N08): the axis is normalized and the
 * angle folded into (−180, 180] degrees, so four 90° turns compose back
 * to the identity rotation (up to quaternion sign). Throws `RangeError`
 * for a non-finite angle or a zero/non-finite axis.
 */
export function axisAngleQuaternion(axis: Vec3, degrees: number): Quaternion {
  if (!Number.isFinite(degrees)) {
    throw new RangeError(`Rotation degrees must be finite; received ${degrees}.`)
  }
  const length = Math.hypot(axis.x, axis.y, axis.z)
  if (!(length > 0) || !Number.isFinite(length)) {
    throw new RangeError('Rotation axis must be a finite non-zero vector.')
  }
  const normalized = ((degrees % 360) + 360) % 360
  const folded = normalized > 180 ? normalized - 360 : normalized
  const quaternion = new THREE.Quaternion(
    axis.x / length,
    axis.y / length,
    axis.z / length,
    0,
  ).setFromAxisAngle(
    new THREE.Vector3(axis.x / length, axis.y / length, axis.z / length),
    THREE.MathUtils.degToRad(folded),
  )
  return toQuaternion(quaternion)
}

/**
 * Local rotation (N08 postmultiplication): `current * axisAngle`, i.e.
 * the turn is expressed in the node's own frame before its rotation.
 * Position/scale (and thus the world pivot) are untouched.
 */
export function rotateLocalRotation(
  current: Quaternion,
  axis: Vec3,
  degrees: number,
): Quaternion {
  const turn = axisAngleQuaternion(axis, degrees)
  const result = new THREE.Quaternion(current.x, current.y, current.z, current.w)
    .multiply(new THREE.Quaternion(turn.x, turn.y, turn.z, turn.w))
  return toQuaternion(result)
}

/**
 * World rotation (N08 premultiplication): `axisAngle * current`, i.e.
 * the turn is expressed in the parent/world frame. Callers keep the
 * world pivot fixed by converting the rotated world handle back to a
 * local transform (see `worldMatrixToLocalTransform`).
 */
export function rotateWorldRotation(
  current: Quaternion,
  axis: Vec3,
  degrees: number,
): Quaternion {
  const turn = axisAngleQuaternion(axis, degrees)
  const result = new THREE.Quaternion(turn.x, turn.y, turn.z, turn.w)
    .multiply(new THREE.Quaternion(current.x, current.y, current.z, current.w))
  return toQuaternion(result)
}

/**
 * World rotation aiming a node's local `forward` axis along `direction`
 * with its local `up` axis as close to `worldUp` as the aim allows
 * (N10 look-at). `forward`/`up` are node-local signed axes (normalized
 * here; they must be perpendicular). `worldUp` defaults to the node's
 * current world up direction; a hint parallel to `direction` falls back
 * to the least-aligned canonical axis (ties X,Y,Z) before
 * orthogonalization. Throws `RangeError` on zero/non-finite axes or a
 * non-perpendicular forward/up pair.
 */
/**
 * World displacement for a local axis offset (N11): the local offset
 * `axisNormalized * distance` transformed by the parent matrix's linear
 * part, so a scaled parent scales the world move exactly. Throws
 * `RangeError` on a zero/non-finite axis or non-finite distance.
 */
export function transformedAxisOffset(
  parentMatrix: THREE.Matrix4,
  axis: Vec3,
  distance: number,
): Vec3 {
  const length = Math.hypot(axis.x, axis.y, axis.z)
  if (!(length > 0) || !Number.isFinite(length) || !Number.isFinite(distance)) {
    throw new RangeError('Axis offset requires a finite non-zero axis and finite distance.')
  }
  const localX = (axis.x / length) * distance
  const localY = (axis.y / length) * distance
  const localZ = (axis.z / length) * distance
  const e = parentMatrix.elements
  return {
    x: e[0] * localX + e[4] * localY + e[8] * localZ,
    y: e[1] * localX + e[5] * localY + e[9] * localZ,
    z: e[2] * localX + e[6] * localY + e[10] * localZ,
  }
}

/**
 * Canonical axis index (0=x, 1=y, 2=z) an axis vector aligns with
 * within 1e-6 after normalization, or null when it is diagonal (N12
 * fit-between scales exactly one canonical dimension).
 */
export function canonicalAxisIndex(axis: Vec3): 0 | 1 | 2 | null {
  const length = Math.hypot(axis.x, axis.y, axis.z)
  if (!(length > 0) || !Number.isFinite(length)) {
    return null
  }
  const components = [Math.abs(axis.x / length), Math.abs(axis.y / length), Math.abs(axis.z / length)]
  let best = 0
  for (let index = 1; index < 3; index += 1) {
    if (components[index] > components[best]) {
      best = index
    }
  }
  const others = components.filter((_, index) => index !== best)
  return Math.max(...others) <= 1e-6 ? (best as 0 | 1 | 2) : null
}

/** Projected extent of points along a normalized axis (N12 fit). */
export function axisExtentOfPoints(
  points: readonly Vec3[],
  axis: Vec3,
): { min: number; max: number; length: number } | null {
  if (points.length === 0) {
    return null
  }
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const point of points) {
    const projected = point.x * axis.x + point.y * axis.y + point.z * axis.z
    min = Math.min(min, projected)
    max = Math.max(max, projected)
  }
  return { min, max, length: max - min }
}

/**
 * Polygon normal from ordered points via Newell's method (N14), or null
 * when the polygon is degenerate (zero area / collinear / fewer than
 * three points). Direction follows the winding order.
 */
export function polygonNormal(points: readonly Vec3[]): Vec3 | null {
  if (points.length < 3) {
    return null
  }
  let x = 0
  let y = 0
  let z = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    x += (current.y - next.y) * (current.z + next.z)
    y += (current.z - next.z) * (current.x + next.x)
    z += (current.x - next.x) * (current.y + next.y)
  }
  const length = Math.hypot(x, y, z)
  if (!(length > 1e-12) || !Number.isFinite(length)) {
    return null
  }
  return { x: x / length, y: y / length, z: z / length }
}

/**
 * Equally spaced points from `from` to `to` inclusive (N15
 * distribute-along-axis): the first/last entries are exact copies of
 * the endpoints, interior points lerp by index/(count-1).
 */
export function distributePoints(
  from: Vec3,
  to: Vec3,
  count: number,
): Vec3[] {
  if (!Number.isSafeInteger(count) || count < 2) {
    throw new RangeError(`Distribute count must be an integer >= 2; received ${count}.`)
  }
  const points: Vec3[] = []
  for (let index = 0; index < count; index += 1) {
    if (index === 0) {
      points.push({ ...from })
    } else if (index === count - 1) {
      points.push({ ...to })
    } else {
      const t = index / (count - 1)
      points.push({
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t,
        z: from.z + (to.z - from.z) * t,
      })
    }
  }
  return points
}

/**
 * World matrix rotating about the axis through `center` (N16 orbit):
 * `T(center) * R(axis, degrees) * T(-center)`. Points keep their
 * distance to `center` (the orbit radius is invariant).
 */
export function axisAngleAboutPoint(
  center: Vec3,
  axis: Vec3,
  degrees: number,
): THREE.Matrix4 {
  const turn = axisAngleQuaternion(axis, degrees)
  const rotation = new THREE.Quaternion(turn.x, turn.y, turn.z, turn.w)
  return new THREE.Matrix4()
    .makeTranslation(center.x, center.y, center.z)
    .multiply(new THREE.Matrix4().makeRotationFromQuaternion(rotation))
    .multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z))
}

/** Normalized top-left screen rectangle from projected bounds (V01). */
export interface ScreenRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** One homogeneous clip-space vertex. */
export interface ClipVertex {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly w: number
}

const FRUSTUM_PLANES: ReadonlyArray<(v: ClipVertex) => number> = [
  (v) => v.x + v.w,
  (v) => v.w - v.x,
  (v) => v.y + v.w,
  (v) => v.w - v.y,
  (v) => v.z + v.w,
  (v) => v.w - v.z,
]

function clipPolygonToFrustum(
  polygon: ClipVertex[],
): ClipVertex[] {
  let current = polygon
  for (const plane of FRUSTUM_PLANES) {
    if (current.length === 0) {
      break
    }
    const clipped: ClipVertex[] = []
    for (let index = 0; index < current.length; index += 1) {
      const point = current[index]
      const previous = current[(index + current.length - 1) % current.length]
      const pointDistance = plane(point)
      const previousDistance = plane(previous)
      const pointInside = pointDistance >= 0
      const previousInside = previousDistance >= 0
      if (pointInside !== previousInside) {
        const t = previousDistance / (previousDistance - pointDistance)
        clipped.push({
          x: previous.x + (point.x - previous.x) * t,
          y: previous.y + (point.y - previous.y) * t,
          z: previous.z + (point.z - previous.z) * t,
          w: previous.w + (point.w - previous.w) * t,
        })
      }
      if (pointInside) {
        clipped.push(point)
      }
    }
    current = clipped
  }
  return current
}

/**
 * Project world triangles to a normalized top-left screen rectangle
 * (V01 screen-layout): triangles are transformed by `viewProjection`,
 * clipped against the homogeneous frustum BEFORE dividing by w (so
 * near-plane-crossing geometry stays finite), then bounds are taken in
 * NDC and mapped to top-left origin. `clipped` is true when any input
 * vertex lay outside the frustum or geometry was clipped away entirely
 * (behind camera → `rect: null`); `rect: null` with `clipped: false`
 * means the input had no triangles.
 */
export function projectTrianglesToScreenRect(
  triangles: readonly (readonly Vec3[])[],
  viewProjection: THREE.Matrix4,
): { rect: ScreenRect | null; clipped: boolean } {
  let clipped = false
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let anySurviving = false
  for (const triangle of triangles) {
    const clipPoints: ClipVertex[] = triangle.map((point) => {
      const projected = new THREE.Vector4(point.x, point.y, point.z, 1)
        .applyMatrix4(viewProjection)
      return { x: projected.x, y: projected.y, z: projected.z, w: projected.w }
    })
    if (clipPoints.some((point) => FRUSTUM_PLANES.some((plane) => plane(point) < 0))) {
      clipped = true
    }
    const polygon = clipPolygonToFrustum(clipPoints)
    for (const point of polygon) {
      if (!(point.w > 0)) {
        continue
      }
      anySurviving = true
      const ndcX = point.x / point.w
      const ndcY = point.y / point.w
      minX = Math.min(minX, ndcX)
      maxX = Math.max(maxX, ndcX)
      minY = Math.min(minY, ndcY)
      maxY = Math.max(maxY, ndcY)
    }
  }
  if (!anySurviving) {
    return { rect: null, clipped: triangles.length > 0 ? true : clipped }
  }
  return {
    rect: {
      x: (minX + 1) / 2,
      y: (1 - maxY) / 2,
      width: (maxX - minX) / 2,
      height: (maxY - minY) / 2,
    },
    clipped,
  }
}

export function lookAtWorldRotation(args: {
  readonly currentRotation: Quaternion
  readonly forward: Vec3
  readonly up: Vec3
  readonly direction: Vec3
  readonly worldUp?: Vec3
}): Quaternion {
  const finiteUnit = (value: Vec3, field: string): THREE.Vector3 => {
    const length = Math.hypot(value.x, value.y, value.z)
    if (!(length > 0) || !Number.isFinite(length)) {
      throw new RangeError(`Look-at ${field} must be a finite non-zero vector.`)
    }
    return new THREE.Vector3(value.x / length, value.y / length, value.z / length)
  }
  const forward = finiteUnit(args.forward, 'forward')
  const upLocal = finiteUnit(args.up, 'up')
  if (Math.abs(forward.dot(upLocal)) > 1e-6) {
    throw new RangeError('Look-at forward and up axes must be perpendicular.')
  }
  const direction = finiteUnit(args.direction, 'direction')
  const current = new THREE.Quaternion(
    args.currentRotation.x,
    args.currentRotation.y,
    args.currentRotation.z,
    args.currentRotation.w,
  )
  let hint = args.worldUp === undefined
    ? upLocal.clone().applyQuaternion(current)
    : finiteUnit(args.worldUp, 'worldUp')
  if (Math.abs(hint.dot(direction)) > 1 - 1e-9) {
    const canonical = leastAlignedCanonicalAxis({
      x: direction.x,
      y: direction.y,
      z: direction.z,
    })
    hint = new THREE.Vector3(canonical.x, canonical.y, canonical.z)
  }
  const upWorld = hint.clone().addScaledVector(direction, -hint.dot(direction))
  const upLength = upWorld.length()
  if (!(upLength > 1e-12)) {
    throw new RangeError('Look-at world up is parallel to the aim direction.')
  }
  upWorld.divideScalar(upLength)
  // Local orthonormal frame (forward, up, right=up×forward) and its
  // desired world image (direction, upWorld, upWorld×direction).
  const rightLocal = new THREE.Vector3().crossVectors(upLocal, forward)
  const localBasis = new THREE.Matrix4().makeBasis(forward, upLocal, rightLocal)
  const rightWorld = new THREE.Vector3().crossVectors(upWorld, direction)
  const worldBasis = new THREE.Matrix4().makeBasis(direction, upWorld, rightWorld)
  const rotation = worldBasis.multiply(localBasis.transpose())
  return toQuaternion(new THREE.Quaternion().setFromRotationMatrix(rotation))
}

/**
 * Canonical axis least aligned with `direction` (smallest absolute
 * component; ties keep X, then Y, then Z order). Deterministic fallback
 * basis for antiparallel shortest arcs (N09/design).
 */
export function leastAlignedCanonicalAxis(direction: Vec3): Vec3 {
  const components = [direction.x, direction.y, direction.z]
  let best = 0
  for (let index = 1; index < 3; index += 1) {
    if (Math.abs(components[index]) < Math.abs(components[best])) {
      best = index
    }
  }
  return best === 0
    ? { x: 1, y: 0, z: 0 }
    : best === 1
      ? { x: 0, y: 1, z: 0 }
      : { x: 0, y: 0, z: 1 }
}

/**
 * Shortest-arc quaternion rotating unit `from` onto unit `to` (N09).
 * Parallel inputs give the identity; antiparallel inputs rotate 180°
 * about `from × leastAlignedCanonicalAxis(from)` — a deterministic axis
 * perpendicular to `from` (ties in X,Y,Z order), never an arbitrary
 * pick. Throws `RangeError` on zero/non-finite inputs.
 */
export function shortestArcQuaternion(from: Vec3, to: Vec3): Quaternion {
  const fromLength = Math.hypot(from.x, from.y, from.z)
  const toLength = Math.hypot(to.x, to.y, to.z)
  if (
    !(fromLength > 0)
    || !(toLength > 0)
    || !Number.isFinite(fromLength)
    || !Number.isFinite(toLength)
  ) {
    throw new RangeError('Shortest-arc directions must be finite and non-zero.')
  }
  const fromUnit = new THREE.Vector3(from.x / fromLength, from.y / fromLength, from.z / fromLength)
  const toUnit = new THREE.Vector3(to.x / toLength, to.y / toLength, to.z / toLength)
  const dot = THREE.MathUtils.clamp(fromUnit.dot(toUnit), -1, 1)
  if (dot > 1 - 1e-12) {
    return { x: 0, y: 0, z: 0, w: 1 }
  }
  let axis: THREE.Vector3
  let angle: number
  if (dot < -1 + 1e-12) {
    const canonical = leastAlignedCanonicalAxis({
      x: fromUnit.x,
      y: fromUnit.y,
      z: fromUnit.z,
    })
    axis = new THREE.Vector3().crossVectors(
      fromUnit,
      new THREE.Vector3(canonical.x, canonical.y, canonical.z),
    )
    const axisLength = axis.length()
    if (!(axisLength > 0)) {
      throw new RangeError('Shortest-arc fallback axis is degenerate.')
    }
    axis.divideScalar(axisLength)
    angle = Math.PI
  } else {
    axis = new THREE.Vector3().crossVectors(fromUnit, toUnit).normalize()
    angle = Math.acos(dot)
  }
  const quaternion = new THREE.Quaternion().setFromAxisAngle(axis, angle)
  return toQuaternion(quaternion)
}

/** Inputs for {@link bendPointAlongArc} (G03 circular-arc bend). */
export interface BendArcSpec {
  /** Longitudinal axis bent into the arc. */
  axis: 'x' | 'y' | 'z'
  /** Transverse axis measured radially from the arc centerline. */
  transverseAxis: 'x' | 'y' | 'z'
  /** Minimum axial coordinate over the bent part bounds. */
  axialMin: number
  /** Maximum axial coordinate over the bent part bounds. */
  axialMax: number
  /** Transverse bounds centre the radial offset is measured from. */
  transverseCenter: number
  /** Arc radius to the centerline: axial extent / |angle|. */
  radius: number
  /** Signed bend angle in radians, |angle| <= π. */
  angleRadians: number
}

/**
 * Bend one point along a circular arc (G03): the longitudinal
 * coordinate becomes arc length about the bounds midpoint and the
 * transverse coordinate becomes radial offset from the centerline, so
 * arc length and the third axis are preserved. The signed angle
 * rotates the longitudinal direction by `angleRadians * s / extent`
 * about the arc centre on the transverse-negative side of the midpoint
 * (positive angles arch both ends toward −transverse). Pure math:
 * callers preflight radius/inner-radius and finiteness.
 */
export function bendPointAlongArc(position: Vec3, spec: BendArcSpec): Vec3 {
  const axialMid = (spec.axialMin + spec.axialMax) / 2
  const extent = spec.axialMax - spec.axialMin
  const s = position[spec.axis] - axialMid
  const dv = position[spec.transverseAxis] - spec.transverseCenter
  const phi = (spec.angleRadians * s) / extent
  const radial = spec.radius + dv
  const next: Vec3 = { ...position }
  next[spec.axis] = axialMid + radial * Math.sin(phi)
  next[spec.transverseAxis] =
    spec.transverseCenter - spec.radius + radial * Math.cos(phi)
  return next
}

/**
 * Shared orbit camera position (R05): one pose calculation for the
 * editor rig and offscreen physical renders. Editor yaw orbits from
 * +Z toward +X; negative tilt looks down from above. Operation order
 * matches the pre-R05 formulas in both paths exactly.
 */
export function orbitCameraPosition(spec: {
  target: Vec3
  yawRadians: number
  tiltRadians: number
  distance: number
}): Vec3 {
  const cosTilt = Math.cos(spec.tiltRadians)
  return {
    x: spec.target.x + spec.distance * cosTilt * Math.sin(spec.yawRadians),
    y: spec.target.y - spec.distance * Math.sin(spec.tiltRadians),
    z: spec.target.z + spec.distance * cosTilt * Math.cos(spec.yawRadians),
  }
}

/**
 * Shared perspective fit distance (R05): bounding-sphere radius to
 * cone fit against both frustum axes (`radius / sin(min(halfV, halfH))`).
 * Callers apply their own padding/zoom multipliers.
 */
export function fitPerspectiveDistance(
  radius: number,
  fovDegrees: number,
  aspect: number,
): number {
  const halfV = (fovDegrees * Math.PI) / 180 / 2
  const halfH = Math.atan(Math.tan(halfV) * aspect)
  return radius / Math.sin(Math.min(halfV, halfH))
}
