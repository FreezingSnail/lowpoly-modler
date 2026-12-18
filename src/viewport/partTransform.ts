/**
 * Convert a world-space render handle into a node's local document transform.
 *
 * The document stores transforms in parent space around a saved pivot:
 * `translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)`.
 * Three.js controls, however, move an object by its world matrix. This module
 * removes the parent group chain, keeps the pivot fixed, and decomposes the
 * remaining matrix back into the document's position, rotation and scale.
 *
 * Keeping the conversion pure and separate from the viewport makes the rule
 * testable without WebGL while the viewport stays responsible for the handle.
 */

import * as THREE from 'three'
import type {
  ProjectDocument,
  Quaternion,
  Vec3,
} from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import {
  canTransformNode,
  editableBlockReason,
  type PartViewState,
} from '../editor/editability'
import {
  createNodeLocalMatrix,
  createParentWorldMatrix,
  createPartWorldMatrix,
  type NodeLocalTransform,
  type NodePoseOverride,
  type PoseOverrideMap,
} from '../scene/sceneMath'

/**
 * World-handle decomposition is shared scene math (editor rig edits use it
 * too); re-exported so gesture callers keep importing it from here.
 */
export { worldMatrixToLocalTransform } from '../scene/sceneMath'
export type { NodeLocalTransform } from '../scene/sceneMath'

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/**
 * Replace one part or group transform in a committed snapshot. The pivot and
 * everything else on the node stay untouched. Unknown ids throw so a stale UI
 * reference cannot silently edit the wrong node.
 */
export function setNodeLocalTransform(
  document: ProjectDocument,
  nodeId: string,
  transform: NodeLocalTransform,
): ProjectDocument {
  if (document.parts.some((part) => part.id === nodeId)) {
    return {
      ...document,
      parts: document.parts.map((part) =>
        part.id === nodeId
          ? {
              ...part,
              position: { ...transform.position },
              rotation: { ...transform.rotation },
              scale: { ...transform.scale },
            }
          : part,
      ),
    }
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    return {
      ...document,
      groups: document.groups.map((group) =>
        group.id === nodeId
          ? {
              ...group,
              position: { ...transform.position },
              rotation: { ...transform.rotation },
              scale: { ...transform.scale },
            }
          : group,
      ),
    }
  }

  throw new Error(`Cannot transform unknown node "${nodeId}"`)
}

/** Session-compatible edit for {@link setNodeLocalTransform}. */
export function setNodeLocalTransformEdit(
  nodeId: string,
  transform: NodeLocalTransform,
): DocumentEdit {
  return (document) => setNodeLocalTransform(document, nodeId, transform)
}

/**
 * Apply many node transforms as one immutable change. Every id is validated
 * before any record is rebuilt, so a stale member rejects the whole map
 * instead of moving a subset of the selection.
 */
export function setNodeLocalTransforms(
  document: ProjectDocument,
  transforms: ReadonlyMap<string, NodeLocalTransform>,
): ProjectDocument {
  for (const nodeId of transforms.keys()) {
    if (
      !document.parts.some((part) => part.id === nodeId) &&
      !document.groups.some((group) => group.id === nodeId)
    ) {
      throw new Error(`Cannot transform unknown node "${nodeId}"`)
    }
  }

  return {
    ...document,
    parts: document.parts.map((part) => {
      const transform = transforms.get(part.id)
      return transform === undefined
        ? part
        : {
            ...part,
            position: { ...transform.position },
            rotation: { ...transform.rotation },
            scale: { ...transform.scale },
          }
    }),
    groups: document.groups.map((group) => {
      const transform = transforms.get(group.id)
      return transform === undefined
        ? group
        : {
            ...group,
            position: { ...transform.position },
            rotation: { ...transform.rotation },
            scale: { ...transform.scale },
          }
    }),
  }
}

/** Session-compatible edit for {@link setNodeLocalTransforms}. */
export function setNodeLocalTransformsEdit(
  transforms: ReadonlyMap<string, NodeLocalTransform>,
): DocumentEdit {
  return (document) => setNodeLocalTransforms(document, transforms)
}

/** Absolute pose override for one local document transform. */
export function poseOverrideFromLocalTransform(
  transform: NodeLocalTransform,
): NodePoseOverride {
  return {
    position: { ...transform.position },
    rotation: { ...transform.rotation },
    scale: { ...transform.scale },
  }
}

/** Absolute baseline-relative pose overrides keyed by part or group id. */
export function poseOverridesFromTransforms(
  transforms: ReadonlyMap<string, NodeLocalTransform>,
): PoseOverrideMap {
  const overrides = new Map<string, NodePoseOverride>()
  for (const [nodeId, transform] of transforms) {
    overrides.set(nodeId, poseOverrideFromLocalTransform(transform))
  }
  return overrides
}

/**
 * Overlay absolute pose overrides on a sampled pose map without mutating
 * either input. An empty overlay reuses the base map so callers keep stable
 * identities when no transform preview is active.
 */
export function mergePoseOverrides(
  base: PoseOverrideMap | undefined,
  overlay: PoseOverrideMap | undefined,
): PoseOverrideMap {
  const hasBase = base !== undefined && base.size > 0
  const hasOverlay = overlay !== undefined && overlay.size > 0
  if (!hasOverlay) {
    return base ?? new Map<string, NodePoseOverride>()
  }
  if (!hasBase) {
    return overlay!
  }
  const merged = new Map<string, NodePoseOverride>(base)
  for (const [nodeId, override] of overlay!) {
    merged.set(nodeId, override)
  }
  return merged
}

/**
 * Explicit modeling-drag preview: absolute local transforms relative to a
 * frozen session baseline, named by node id, precomputed as DocumentScene
 * pose overrides. The viewport renders `baseline` plus these overrides via
 * `DocumentScene.applyPose` with no structural scene sync while dragging.
 */
export interface TransformPosePreview {
  readonly baseline: ProjectDocument
  readonly nodeIds: readonly string[]
  readonly poseOverrides: PoseOverrideMap
}

/** Freeze one baseline-relative transform sample for the pose preview path. */
export function createTransformPosePreview(
  baseline: ProjectDocument,
  transforms: ReadonlyMap<string, NodeLocalTransform>,
): TransformPosePreview {
  return {
    baseline,
    nodeIds: [...transforms.keys()],
    poseOverrides: poseOverridesFromTransforms(transforms),
  }
}

/**
 * Whether a transform gesture may use the baseline-relative pose-preview fast
 * path. Only modeling (object) transforms of existing editable parts or
 * groups qualify. Pivot edits, paint/shape modes, timeline/Auto Key and any
 * active animation sampling stay on the structural document-preview path.
 */
export function canUseTransformPosePreview(options: {
  readonly baseline: ProjectDocument
  readonly nodeIds: readonly string[]
  readonly viewState: PartViewState
  readonly editorMode: string
  readonly timelinePoseMode: boolean
  readonly pivotMode: boolean
  readonly animationActive: boolean
  readonly animationPlaying: boolean
  readonly animationPoseCount: number
}): boolean {
  if (options.editorMode !== 'object') {
    return false
  }
  if (
    options.timelinePoseMode ||
    options.pivotMode ||
    options.animationActive ||
    options.animationPlaying ||
    options.animationPoseCount > 0
  ) {
    return false
  }
  const uniqueNodeIds = [...new Set(options.nodeIds)]
  if (uniqueNodeIds.length === 0) {
    return false
  }
  return uniqueNodeIds.every((nodeId) =>
    canTransformNode(options.baseline, nodeId, options.viewState),
  )
}

/** One selected part frozen at the start of a shared move gesture. */
export interface MultiPartMoveMember {
  partId: string
  /** Baseline parent-space transform, retained verbatim apart from position. */
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
  parentWorld: THREE.Matrix4
  inverseParentWorld: THREE.Matrix4
  worldMatrix: THREE.Matrix4
}

/**
 * Gesture-start snapshot for a temporary multi-selection move: the ordered
 * member ids, the combined-bounds centre the shared gizmo sits on, and each
 * member's baseline local transform plus parent/world matrices. Selection
 * membership itself stays in the caller; this is synthetic gizmo state only.
 */
export interface MultiPartMoveBaseline {
  readonly partIds: readonly string[]
  readonly center: Vec3
  readonly members: readonly MultiPartMoveMember[]
}

export type MultiPartMoveCaptureResult =
  | { ok: true; baseline: MultiPartMoveBaseline }
  | { ok: false; reason: string }

export type MultiPartMovePlanResult =
  | { ok: true; transforms: Map<string, NodeLocalTransform> }
  | { ok: false; reason: string }

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

function isFiniteQuaternion(value: Quaternion): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z) &&
    Number.isFinite(value.w)
  )
}

function matrixIsFinite(matrix: THREE.Matrix4): boolean {
  return matrix.elements.every((value) => Number.isFinite(value))
}

function determinantIsInvertible(matrix: THREE.Matrix4): boolean {
  const determinant = matrix.determinant()
  return Number.isFinite(determinant) && determinant !== 0
}

type MultiPartGestureVerb = 'move' | 'transform'

function multiPartGestureBlockReason(
  document: ProjectDocument,
  partIds: readonly string[],
  viewState: PartViewState,
  verb: MultiPartGestureVerb,
): string | null {
  const label = verb === 'move' ? 'move' : 'transform'
  const uniquePartIds = [...new Set(partIds)]
  if (uniquePartIds.length < 2) {
    return verb === 'move'
      ? 'Select two or more parts to move them together'
      : 'Select two or more parts to transform together'
  }
  for (const partId of uniquePartIds) {
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      return `Cannot ${label} selection · part "${partId}" no longer exists`
    }
    const blockReason = editableBlockReason(partId, viewState)
    if (blockReason !== null) {
      return `Cannot ${label} selection · ${part.name} · ${blockReason}`
    }
  }
  return null
}

/**
 * Why a shared move cannot start, or null when every ordered member exists
 * and is editable. A hidden or locked member blocks the whole gesture.
 */
export function multiPartMoveBlockReason(
  document: ProjectDocument,
  partIds: readonly string[],
  viewState: PartViewState,
): string | null {
  return multiPartGestureBlockReason(document, partIds, viewState, 'move')
}

/** Why a shared rotate/resize cannot start, or null when fully eligible. */
export function multiPartTransformBlockReason(
  document: ProjectDocument,
  partIds: readonly string[],
  viewState: PartViewState,
): string | null {
  return multiPartGestureBlockReason(document, partIds, viewState, 'transform')
}

/**
 * Freeze one shared-move gesture from the committed document. `center` is
 * the combined world-bounds centre of the selection, computed by the
 * viewport from the rendered parts. Parents may differ per member; each
 * member keeps its own parent chain, pivot, rotation and scale.
 */
function captureMultiPartGesture(
  document: ProjectDocument,
  partIds: readonly string[],
  center: Vec3,
  viewState: PartViewState,
  verb: MultiPartGestureVerb,
): MultiPartMoveCaptureResult {
  const label = verb === 'move' ? 'move' : 'transform'
  const blockReason = multiPartGestureBlockReason(
    document,
    partIds,
    viewState,
    verb,
  )
  if (blockReason !== null) {
    return { ok: false, reason: blockReason }
  }
  if (!isFiniteVec3(center)) {
    return { ok: false, reason: `Cannot ${label} selection · invalid gizmo centre` }
  }

  const orderedPartIds = [...new Set(partIds)]
  const members: MultiPartMoveMember[] = []

  for (const partId of orderedPartIds) {
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      return {
        ok: false,
        reason: `Cannot ${label} selection · part "${partId}" no longer exists`,
      }
    }
    if (
      !isFiniteVec3(part.position) ||
      !isFiniteVec3(part.pivot) ||
      !isFiniteVec3(part.scale) ||
      !isFiniteQuaternion(part.rotation)
    ) {
      return {
        ok: false,
        reason: `Cannot ${label} selection · ${part.name} has an invalid transform`,
      }
    }

    const parentWorld = createParentWorldMatrix(part, document)
    const worldMatrix = createPartWorldMatrix(part, document)
    if (
      !matrixIsFinite(parentWorld) ||
      !matrixIsFinite(worldMatrix) ||
      !determinantIsInvertible(parentWorld)
    ) {
      return {
        ok: false,
        reason: `Cannot ${label} selection · ${part.name} parent transform cannot represent a shared ${label}`,
      }
    }

    members.push({
      partId: part.id,
      position: { ...part.position },
      rotation: { ...part.rotation },
      scale: { ...part.scale },
      pivot: { ...part.pivot },
      parentWorld: parentWorld.clone(),
      inverseParentWorld: parentWorld.clone().invert(),
      worldMatrix: worldMatrix.clone(),
    })
  }

  return {
    ok: true,
    baseline: {
      partIds: orderedPartIds,
      center: { ...center },
      members,
    },
  }
}

/** Freeze one shared-move gesture from the committed document. */
export function captureMultiPartMove(
  document: ProjectDocument,
  partIds: readonly string[],
  center: Vec3,
  viewState: PartViewState,
): MultiPartMoveCaptureResult {
  return captureMultiPartGesture(document, partIds, center, viewState, 'move')
}

/** Apply only the linear (rotation/scale) part of a matrix to a direction. */
function transformDirectionByMatrix(
  matrix: THREE.Matrix4,
  direction: Vec3,
): Vec3 {
  const elements = matrix.elements
  return {
    x:
      elements[0] * direction.x +
      elements[4] * direction.y +
      elements[8] * direction.z,
    y:
      elements[1] * direction.x +
      elements[5] * direction.y +
      elements[9] * direction.z,
    z:
      elements[2] * direction.x +
      elements[6] * direction.y +
      elements[10] * direction.z,
  }
}

function matricesClose(
  actual: THREE.Matrix4,
  expected: THREE.Matrix4,
): boolean {
  let magnitude = 1
  for (const value of expected.elements) {
    magnitude = Math.max(magnitude, Math.abs(value))
  }
  const tolerance = 1e-6 * magnitude
  return actual.elements.every(
    (value, index) => Math.abs(value - expected.elements[index]) <= tolerance,
  )
}

/**
 * Plan one shared world translation for every member of a captured gesture.
 *
 * The snapped delta arrives in world space (already snapped by the gizmo).
 * Each member keeps its baseline rotation, signed scale and pivot exactly:
 * only its parent-space position advances, by the delta pulled back through
 * the inverse parent matrix, so independently transformed parents still see
 * the same world displacement. The candidate world matrix is recomposed and
 * checked against `D × worldStart`; any mismatch rejects the whole plan and
 * no partial map is produced.
 */
export function planMultiPartMove(
  baseline: MultiPartMoveBaseline,
  worldDelta: Vec3,
): MultiPartMovePlanResult {
  if (!isFiniteVec3(worldDelta)) {
    return { ok: false, reason: 'Move rejected · invalid movement' }
  }

  const deltaMatrix = new THREE.Matrix4().makeTranslation(
    worldDelta.x,
    worldDelta.y,
    worldDelta.z,
  )
  const transforms = new Map<string, NodeLocalTransform>()

  for (const member of baseline.members) {
    const parentDelta = transformDirectionByMatrix(
      member.inverseParentWorld,
      worldDelta,
    )
    const position: Vec3 = {
      x: member.position.x + parentDelta.x,
      y: member.position.y + parentDelta.y,
      z: member.position.z + parentDelta.z,
    }
    if (!isFiniteVec3(position)) {
      return {
        ok: false,
        reason: `Move rejected · part "${member.partId}" cannot represent the shared movement`,
      }
    }

    const candidateWorld = member.parentWorld
      .clone()
      .multiply(
        createNodeLocalMatrix({
          id: member.partId,
          name: member.partId,
          parentGroupId: null,
          position,
          rotation: member.rotation,
          scale: member.scale,
          pivot: member.pivot,
        }),
      )
    const expectedWorld = deltaMatrix.clone().multiply(member.worldMatrix)
    if (!matricesClose(candidateWorld, expectedWorld)) {
      return {
        ok: false,
        reason: `Move rejected · part "${member.partId}" cannot represent the shared movement`,
      }
    }

    transforms.set(member.partId, {
      position,
      rotation: { ...member.rotation },
      scale: { ...member.scale },
    })
  }

  return { ok: true, transforms }
}

/** Gesture baseline for a shared rotate/resize; same frozen state as Move. */
export type MultiPartTransformBaseline = MultiPartMoveBaseline

export type MultiPartTransformCaptureResult = MultiPartMoveCaptureResult

export type MultiPartTransformPlanResult = MultiPartMovePlanResult

/** Freeze one shared rotate/resize gesture from the committed document. */
export function captureMultiPartTransform(
  document: ProjectDocument,
  partIds: readonly string[],
  center: Vec3,
  viewState: PartViewState,
): MultiPartTransformCaptureResult {
  return captureMultiPartGesture(document, partIds, center, viewState, 'transform')
}

/**
 * The single snapped world delta of a shared gizmo gesture:
 * `D = Hcurrent × inverse(Hstart)`, where both matrices are the frozen
 * gizmo handle matrices at drag start and at the current pointer sample.
 */
export function multiPartTransformDelta(
  startHandleWorld: THREE.Matrix4,
  currentHandleWorld: THREE.Matrix4,
): THREE.Matrix4 {
  return currentHandleWorld
    .clone()
    .multiply(startHandleWorld.clone().invert())
}

function memberNodeRecord(
  member: MultiPartMoveMember,
  transform: NodeLocalTransform,
) {
  return {
    id: member.partId,
    name: member.partId,
    parentGroupId: null,
    position: transform.position,
    rotation: transform.rotation,
    scale: transform.scale,
    pivot: member.pivot,
  }
}

/**
 * Plan one shared world transform (rotation and/or resize about the frozen
 * gizmo centre, optionally with translation) for every member of a captured
 * gesture.
 *
 * Each member's desired world matrix is `D × worldStart`. It is mapped into
 * parent space through the inverse parent world matrix, the saved pivot is
 * restored (`… × translate(pivot)`) so the remaining matrix is plain
 * `translate × rotate × scale`, and that matrix is decomposed back into a
 * local TRS. The candidate is then recomposed through the member's parent
 * and pivot and checked against the desired world matrix: a mismatch means
 * the delta would need shear (or another shape the document TRS cannot
 * hold) and the whole plan is rejected — no partial map is produced.
 * Singular or non-finite deltas/scales reject the same way, so a caller can
 * fall back to the baseline preview and recover on a later valid sample
 * within the same drag.
 */
export function planMultiPartTransform(
  baseline: MultiPartTransformBaseline,
  deltaWorld: THREE.Matrix4,
): MultiPartTransformPlanResult {
  if (!matrixIsFinite(deltaWorld)) {
    return { ok: false, reason: 'Transform rejected · invalid shared transform' }
  }
  if (!determinantIsInvertible(deltaWorld)) {
    return {
      ok: false,
      reason: 'Transform rejected · singular shared transform',
    }
  }

  const transforms = new Map<string, NodeLocalTransform>()

  for (const member of baseline.members) {
    const reject = (): MultiPartTransformPlanResult => ({
      ok: false,
      reason: `Transform rejected · part "${member.partId}" cannot represent the shared transform`,
    })

    const desiredWorld = deltaWorld.clone().multiply(member.worldMatrix)
    const desiredLocal = member.inverseParentWorld
      .clone()
      .multiply(desiredWorld)
      .multiply(
        new THREE.Matrix4().makeTranslation(
          member.pivot.x,
          member.pivot.y,
          member.pivot.z,
        ),
      )

    const position = new THREE.Vector3()
    const rotation = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    desiredLocal.decompose(position, rotation, scale)

    if (
      !isFiniteVec3(position) ||
      !isFiniteVec3(scale) ||
      !Number.isFinite(rotation.x) ||
      !Number.isFinite(rotation.y) ||
      !Number.isFinite(rotation.z) ||
      !Number.isFinite(rotation.w) ||
      scale.x === 0 ||
      scale.y === 0 ||
      scale.z === 0
    ) {
      return reject()
    }

    // Keep the quaternion on the same hemisphere as the baseline rotation so
    // a pure resize does not flip its sign in the stored document.
    const baselineRotation = new THREE.Quaternion(
      member.rotation.x,
      member.rotation.y,
      member.rotation.z,
      member.rotation.w,
    )
    if (rotation.dot(baselineRotation) < 0) {
      rotation.set(
        -rotation.x,
        -rotation.y,
        -rotation.z,
        -rotation.w,
      )
    }

    const candidate: NodeLocalTransform = {
      position: toVec3(position),
      rotation: toQuaternion(rotation),
      scale: toVec3(scale),
    }
    const candidateLocal = createNodeLocalMatrix(memberNodeRecord(member, candidate))
    const candidateWorld = member.parentWorld.clone().multiply(candidateLocal)
    if (!matricesClose(candidateWorld, desiredWorld)) {
      return reject()
    }

    // A delta that round-trips to the baseline local matrix (identity, or a
    // full turn back to start) reuses the baseline TRS verbatim, so the
    // stored document stays byte-identical and records no history step.
    const baselineLocal = createNodeLocalMatrix(
      memberNodeRecord(member, {
        position: member.position,
        rotation: member.rotation,
        scale: member.scale,
      }),
    )
    if (matricesClose(candidateLocal, baselineLocal)) {
      transforms.set(member.partId, {
        position: { ...member.position },
        rotation: { ...member.rotation },
        scale: { ...member.scale },
      })
    } else {
      transforms.set(member.partId, candidate)
    }
  }

  return { ok: true, transforms }
}
