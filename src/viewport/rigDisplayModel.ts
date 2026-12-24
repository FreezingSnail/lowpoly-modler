/**
 * Pure rig display data derived from the live document (lowpoly-modler-vxdf.6).
 *
 * The model is a projection of existing project records, never a new rig
 * schema: joints are identified by live node ids, links are owned by their
 * child joint, and no document or session state is mutated. Sources are:
 *
 * - every live non-socket pivot group (`group-pivot`),
 * - live Shared Rig controls (`shared-rig`, with their binding names),
 * - every node named by an animation track in any clip
 *   (`animation-target`), including directly animated parts,
 * - group ancestors required to connect a source into a valid chain
 *   (`ancestor`).
 *
 * Decorative mesh children are never promoted to joints unless they are an
 * explicit animation target. An unrigged document (no groups, clips or
 * Shared Rig) therefore produces no joints, segments or fabricated skeleton;
 * its parts remain listed in `unassociatedGeometryIds` so callers can keep
 * them selectable.
 *
 * Positions come from the evaluated world transform of each joint's saved
 * pivot: `parentWorld * translate(position) * rotate(rotation) * scale(scale)`
 * with optional sampled pose overrides applied. A parent-child pair whose
 * world pivots coincide within {@link RIG_COINCIDENT_EPSILON} retains both
 * joint ids but omits the zero-length segment and records a diagnostic.
 */

import * as THREE from 'three'
import type { AnimationClip } from '../editor/animationTypes'
import type {
  GroupRecord,
  NodeRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from '../editor/document'
import { socketOf } from '../editor/document'
import { clipPoseOverrides } from '../editor/animationPose'
import { pathConstraintsForClip } from '../editor/pathConstraints'
import { evaluateSharedRigCompatibility } from '../editor/sharedRig'
import {
  analyzeWorldMatrix,
  createParentWorldMatrix,
  type NodePoseOverride,
  type PoseOverrideMap,
} from '../scene/sceneMath'

/** World distance at or below which a parent-child link is degenerate. */
export const RIG_COINCIDENT_EPSILON = 1e-9

/** Stable segment id prefix; the child joint id completes the id. */
export const RIG_SEGMENT_ID_PREFIX = 'segment:'

/** Stable id of the parent-child segment owned by `childJointId`. */
export function rigSegmentIdForJoint(childJointId: string): string {
  return `${RIG_SEGMENT_ID_PREFIX}${childJointId}`
}

export type RigJointKind = 'group' | 'part'

export type RigJointSource =
  | 'group-pivot'
  | 'shared-rig'
  | 'animation-target'
  | 'ancestor'

const RIG_JOINT_SOURCE_ORDER: readonly RigJointSource[] = [
  'group-pivot',
  'shared-rig',
  'animation-target',
  'ancestor',
]

export type RigDiagnosticSeverity = 'info' | 'warning' | 'error'

export type RigDisplayDiagnosticKind =
  | 'missing-shared-rig-control'
  | 'shared-rig-parent-changed'
  | 'shared-rig-rest-changed'
  | 'missing-animation-target'
  | 'missing-parent'
  | 'parent-cycle'
  | 'coincident-pivots'
  | 'ambiguous-node-id'
  | 'zero-length-end-guide'
  | 'skeletal-disconnected'

/** Stable id prefix for skeletal end-guide hit targets. */
export const RIG_END_GUIDE_ID_PREFIX = 'end:'
export function rigEndGuideIdForJoint(jointId: string): string {
  return `${RIG_END_GUIDE_ID_PREFIX}${jointId}`
}

/** Bone-tip end guide for one skeletal joint (authoring guide, not a target node). */
export interface RigEndGuide {
  readonly id: string
  readonly jointId: string
  readonly bindingName: string | null
  /** Display label (renames do not affect bindingName). */
  readonly displayName: string
  readonly from: Vec3
  readonly to: Vec3
  readonly length: number
  readonly zeroLength: boolean
}

export interface RigDisplayDiagnostic {
  readonly kind: RigDisplayDiagnosticKind
  readonly severity: RigDiagnosticSeverity
  readonly message: string
  /** Affected live node id (joint, animated target or geometry part). */
  readonly nodeId?: string
  /** Existing parent joint when the diagnostic relates a child link. */
  readonly parentJointId?: string
  /** Shared Rig binding name for binding diagnostics. */
  readonly bindingName?: string
  /** Clip id for animation-target diagnostics. */
  readonly clipId?: string
  /** Shared Rig rest field for `shared-rig-rest-changed`. */
  readonly field?: string
}

/** One stable joint in the display skeleton. `id` is the live node id. */
export interface RigJoint {
  readonly id: string
  readonly nodeId: string
  readonly kind: RigJointKind
  readonly name: string
  /** Nearest ancestor joint, or null for a root. */
  readonly parentJointId: string | null
  /** Direct child joints in document order; more than one means a branch. */
  readonly childJointIds: readonly string[]
  readonly isRoot: boolean
  readonly isTerminal: boolean
  readonly isBranch: boolean
  /** True when the parent link was omitted because the pivots coincide. */
  readonly coincidentWithParent: boolean
  /** Segment owned by this joint, or null for roots/coincident links. */
  readonly parentSegmentId: string | null
  /** Evaluated world position of the saved pivot. */
  readonly worldPosition: Vec3
  /** Evaluated pivot-handle world matrix in column-major elements. */
  readonly worldMatrix: readonly number[]
  /** World rotation/scale when the matrix is TRS-representable, else null. */
  readonly worldRotation: Quaternion | null
  readonly worldScale: Vec3 | null
  /** Mesh parts directly attached to this pivot (or the animated part). */
  readonly geometryIds: readonly string[]
  /** Stable Shared Rig binding name when the node is a recorded control. */
  readonly bindingName: string | null
  readonly sources: readonly RigJointSource[]
  /** Clips whose tracks explicitly target this node. */
  readonly clipIds: readonly string[]
  /** True when this joint is a skeletal (skin-v1) control; absent for rigid/legacy. */
  readonly isSkeletalJoint?: boolean
  /** World bone-end guide tip for skeletal joints; null/absent otherwise. */
  readonly endWorldPosition?: Vec3 | null
}

/** One parent-child display link; always owned by its child joint. */
export interface RigSegment {
  readonly id: string
  readonly ownerJointId: string
  readonly parentJointId: string
  readonly childJointId: string
  readonly from: Vec3
  readonly to: Vec3
  readonly length: number
}

export interface RigDisplayModel {
  readonly rootJointIds: readonly string[]
  readonly jointIds: readonly string[]
  readonly segmentIds: readonly string[]
  readonly terminalJointIds: readonly string[]
  readonly branchJointIds: readonly string[]
  readonly coincidentJointIds: readonly string[]
  readonly joints: readonly RigJoint[]
  readonly segments: readonly RigSegment[]
  readonly diagnostics: readonly RigDisplayDiagnostic[]
  /** Parts not attached to any joint, including unrigged models. */
  readonly unassociatedGeometryIds: readonly string[]
  /** Skeletal end guides when the declaration is skin-v1; absent otherwise. */
  readonly endGuides?: readonly RigEndGuide[]
  /** Active shared-rig profile; absent defs report 'rigid-v1'. */
  readonly profile?: 'rigid-v1' | 'skin-v1'
}

export interface RigDisplayOptions {
  /** Sampled local pose overrides keyed by live node id. */
  readonly poseOverrides?: PoseOverrideMap
}

interface SelectedNode {
  readonly node: NodeRecord
  readonly kind: RigJointKind
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneQuaternion(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function distance(left: Vec3, right: Vec3): number {
  return Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z)
}

function sortedSources(sources: ReadonlySet<RigJointSource>): RigJointSource[] {
  return RIG_JOINT_SOURCE_ORDER.filter((source) => sources.has(source))
}

/**
 * Derive the rig display model from `document` at rest or with explicit pose
 * overrides. Pure: neither the document nor the override map is mutated.
 */
export function buildRigDisplay(
  document: ProjectDocument,
  options: RigDisplayOptions = {},
): RigDisplayModel {
  const poseOverrides = options.poseOverrides
  const groupsById = new Map<string, GroupRecord>()
  const nodesById = new Map<string, SelectedNode>()
  const ambiguousIds = new Set<string>()
  const diagnostics: RigDisplayDiagnostic[] = []
  const diagnosticKeys = new Set<string>()

  const addDiagnostic = (diagnostic: RigDisplayDiagnostic): void => {
    const key = [
      diagnostic.kind,
      diagnostic.nodeId ?? '',
      diagnostic.parentJointId ?? '',
      diagnostic.bindingName ?? '',
      diagnostic.clipId ?? '',
      diagnostic.field ?? '',
    ].join('|')
    if (diagnosticKeys.has(key)) {
      return
    }
    diagnosticKeys.add(key)
    diagnostics.push(diagnostic)
  }

  for (const group of document.groups) {
    if (!groupsById.has(group.id)) {
      groupsById.set(group.id, group)
    }
    if (nodesById.has(group.id)) {
      ambiguousIds.add(group.id)
      continue
    }
    nodesById.set(group.id, { node: group, kind: 'group' })
  }
  for (const part of document.parts) {
    if (nodesById.has(part.id)) {
      ambiguousIds.add(part.id)
      continue
    }
    nodesById.set(part.id, { node: part, kind: 'part' })
  }
  for (const id of ambiguousIds) {
    addDiagnostic({
      kind: 'ambiguous-node-id',
      severity: 'error',
      message: `Node id "${id}" is used by more than one live node`,
      nodeId: id,
    })
  }

  const sourceKindsById = new Map<string, Set<RigJointSource>>()
  const bindingNameById = new Map<string, string>()
  const clipIdsById = new Map<string, Set<string>>()

  const markSource = (id: string, source: RigJointSource): void => {
    let sources = sourceKindsById.get(id)
    if (sources === undefined) {
      sources = new Set<RigJointSource>()
      sourceKindsById.set(id, sources)
    }
    sources.add(source)
  }

  // Live non-socket pivot groups.
  for (const group of document.groups) {
    if (socketOf(group) === null) {
      markSource(group.id, 'group-pivot')
    }
  }

  // Shared Rig compatibility diagnostics plus control bindings.
  const compatibility = evaluateSharedRigCompatibility(document)
  if (compatibility !== null) {
    for (const diagnostic of compatibility.diagnostics) {
      if (diagnostic.kind === 'missing-control') {
        addDiagnostic({
          kind: 'missing-shared-rig-control',
          severity: 'error',
          message: diagnostic.message,
          nodeId: diagnostic.groupId,
          bindingName: diagnostic.bindingName,
        })
      } else if (diagnostic.kind === 'changed-parent') {
        addDiagnostic({
          kind: 'shared-rig-parent-changed',
          severity: 'warning',
          message: diagnostic.message,
          nodeId: diagnostic.groupId,
          bindingName: diagnostic.bindingName,
        })
      } else {
        addDiagnostic({
          kind: 'shared-rig-rest-changed',
          severity: 'warning',
          message: diagnostic.message,
          nodeId: diagnostic.groupId,
          bindingName: diagnostic.bindingName,
          ...(diagnostic.field === undefined
            ? {}
            : { field: diagnostic.field }),
        })
      }
    }
  }
  const definition = document.sharedRig
  if (definition !== undefined) {
    for (const control of definition.controls) {
      if (!groupsById.has(control.groupId)) {
        continue
      }
      markSource(control.groupId, 'shared-rig')
      if (!bindingNameById.has(control.groupId)) {
        bindingNameById.set(control.groupId, control.bindingName)
      }
    }
  }

  // Explicit animation targets across every stored clip (so active-clip
  // switches never change the joint set).
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (!nodesById.has(track.nodeId)) {
        addDiagnostic({
          kind: 'missing-animation-target',
          severity: 'error',
          message: `Animation clip "${clip.name}" targets missing node "${track.nodeId}"`,
          nodeId: track.nodeId,
          clipId: clip.id,
        })
        continue
      }
      markSource(track.nodeId, 'animation-target')
      let clipIds = clipIdsById.get(track.nodeId)
      if (clipIds === undefined) {
        clipIds = new Set<string>()
        clipIdsById.set(track.nodeId, clipIds)
      }
      clipIds.add(clip.id)
    }
  }

  // Ancestor closure: every group ancestor needed for a valid chain joins
  // the skeleton, even when it was not itself a direct source.
  for (const sourceId of [...sourceKindsById.keys()]) {
    const selected = nodesById.get(sourceId)
    if (selected === undefined) {
      continue
    }
    const seen = new Set<string>([sourceId])
    let parentId = selected.node.parentGroupId
    while (parentId !== null) {
      if (seen.has(parentId)) {
        addDiagnostic({
          kind: 'parent-cycle',
          severity: 'error',
          message: `Node "${sourceId}" parent chain repeats "${parentId}"`,
          nodeId: sourceId,
        })
        break
      }
      seen.add(parentId)
      const parent = groupsById.get(parentId)
      if (parent === undefined) {
        addDiagnostic({
          kind: 'missing-parent',
          severity: 'error',
          message: `Node "${sourceId}" references missing parent group "${parentId}"`,
          nodeId: sourceId,
        })
        break
      }
      if (!sourceKindsById.has(parentId)) {
        markSource(parentId, 'ancestor')
      }
      parentId = parent.parentGroupId
    }
  }

  const orderedIds: string[] = []
  const seenIds = new Set<string>()
  for (const group of document.groups) {
    if (sourceKindsById.has(group.id) && !seenIds.has(group.id)) {
      seenIds.add(group.id)
      orderedIds.push(group.id)
    }
  }
  for (const part of document.parts) {
    if (sourceKindsById.has(part.id) && !seenIds.has(part.id)) {
      seenIds.add(part.id)
      orderedIds.push(part.id)
    }
  }
  const selectedIds = new Set(orderedIds)

  // Nearest selected group ancestor per joint, walking to the root so cycles
  // and missing parents are detected even after a nearest match is found.
  const parentById = new Map<string, string | null>()
  for (const id of orderedIds) {
    const selected = nodesById.get(id)
    if (selected === undefined) {
      parentById.set(id, null)
      continue
    }
    const seen = new Set<string>([id])
    let parentId = selected.node.parentGroupId
    let nearest: string | null = null
    while (parentId !== null) {
      if (seen.has(parentId)) {
        addDiagnostic({
          kind: 'parent-cycle',
          severity: 'error',
          message: `Joint "${id}" parent chain repeats "${parentId}"`,
          nodeId: id,
        })
        nearest = null
        break
      }
      seen.add(parentId)
      const parent = groupsById.get(parentId)
      if (parent === undefined) {
        addDiagnostic({
          kind: 'missing-parent',
          severity: 'error',
          message: `Joint "${id}" references missing parent group "${parentId}"`,
          nodeId: id,
        })
        break
      }
      if (nearest === null && selectedIds.has(parentId)) {
        nearest = parentId
      }
      parentId = parent.parentGroupId
    }
    parentById.set(id, nearest)
  }

  const childIdsByParent = new Map<string, string[]>()
  for (const id of orderedIds) {
    const parentId = parentById.get(id) ?? null
    if (parentId === null) {
      continue
    }
    let children = childIdsByParent.get(parentId)
    if (children === undefined) {
      children = []
      childIdsByParent.set(parentId, children)
    }
    children.push(id)
  }

  // Evaluated pivot world transforms.
  const worldPositionById = new Map<string, Vec3>()
  const worldTransformById = new Map<
    string,
    {
      readonly worldMatrix: readonly number[]
      readonly worldRotation: Quaternion | null
      readonly worldScale: Vec3 | null
    }
  >()
  for (const id of orderedIds) {
    const selected = nodesById.get(id)
    if (selected === undefined) {
      continue
    }
    const node = selected.node
    const pose = poseOverrides?.get(id)
    const position = pose?.position ?? node.position
    const rotation = pose?.rotation ?? node.rotation
    const scale = pose?.scale ?? node.scale
    const handle = createParentWorldMatrix(
      node,
      document,
      poseOverrides,
      groupsById,
    ).multiply(
      new THREE.Matrix4().compose(
        new THREE.Vector3(position.x, position.y, position.z),
        new THREE.Quaternion(
          rotation.x,
          rotation.y,
          rotation.z,
          rotation.w,
        ),
        new THREE.Vector3(scale.x, scale.y, scale.z),
      ),
    )
    const analysis = analyzeWorldMatrix(handle)
    worldPositionById.set(id, {
      x: handle.elements[12],
      y: handle.elements[13],
      z: handle.elements[14],
    })
    worldTransformById.set(id, {
      worldMatrix: Array.from(handle.elements),
      worldRotation:
        analysis.trs === null
          ? null
          : cloneQuaternion(analysis.trs.rotation),
      worldScale:
        analysis.trs === null ? null : cloneVec3(analysis.trs.scale),
    })
  }

  // Geometry ownership: explicit part joints own themselves; other parts
  // attach to their nearest selected group ancestor.
  const geometryIdsByJoint = new Map<string, string[]>()
  for (const id of orderedIds) {
    geometryIdsByJoint.set(id, [])
  }
  const unassociatedGeometryIds: string[] = []
  for (const part of document.parts) {
    const selected = nodesById.get(part.id)
    if (selected?.kind === 'part' && selectedIds.has(part.id)) {
      geometryIdsByJoint.get(part.id)?.push(part.id)
      continue
    }
    const seen = new Set<string>([part.id])
    let parentId = part.parentGroupId
    let ownerId: string | null = null
    while (parentId !== null) {
      if (seen.has(parentId)) {
        addDiagnostic({
          kind: 'parent-cycle',
          severity: 'error',
          message: `Part "${part.id}" parent chain repeats "${parentId}"`,
          nodeId: part.id,
        })
        break
      }
      seen.add(parentId)
      const parent = groupsById.get(parentId)
      if (parent === undefined) {
        addDiagnostic({
          kind: 'missing-parent',
          severity: 'error',
          message: `Part "${part.id}" references missing parent group "${parentId}"`,
          nodeId: part.id,
        })
        break
      }
      if (selectedIds.has(parentId)) {
        ownerId = parentId
        break
      }
      parentId = parent.parentGroupId
    }
    if (ownerId === null) {
      unassociatedGeometryIds.push(part.id)
    } else {
      geometryIdsByJoint.get(ownerId)?.push(part.id)
    }
  }

  // Parent-child segments, owned by the child; coincident links are omitted.
  const segments: RigSegment[] = []
  const segmentIdByChild = new Map<string, string>()
  const coincidentIds: string[] = []
  const coincidentSet = new Set<string>()
  for (const id of orderedIds) {
    const parentId = parentById.get(id) ?? null
    if (parentId === null) {
      continue
    }
    const from = worldPositionById.get(parentId)
    const to = worldPositionById.get(id)
    if (from === undefined || to === undefined) {
      continue
    }
    const length = distance(from, to)
    if (!(length > RIG_COINCIDENT_EPSILON)) {
      coincidentIds.push(id)
      coincidentSet.add(id)
      addDiagnostic({
        kind: 'coincident-pivots',
        severity: 'info',
        message: `Joint "${id}" shares its parent pivot position; segment omitted`,
        nodeId: id,
        parentJointId: parentId,
      })
      continue
    }
    const segmentId = rigSegmentIdForJoint(id)
    segmentIdByChild.set(id, segmentId)
    segments.push({
      id: segmentId,
      ownerJointId: id,
      parentJointId: parentId,
      childJointId: id,
      from: cloneVec3(from),
      to: cloneVec3(to),
      length,
    })
  }

  // Skeletal (skin-v1) end guides: end world = J * endLocal, J = joint worldMatrix.
  const skeletalDef = definition?.profile === 'skin-v1' ? definition.skeletal : undefined
  const guideByGroupId = new Map<string, { bindingName: string; endLocal: Vec3 }>()
  if (skeletalDef !== undefined && definition !== undefined) {
    const groupByBinding = new Map(definition.controls.map((c) => [c.bindingName, c.groupId]))
    for (const jointGuide of skeletalDef.joints) {
      const gid = groupByBinding.get(jointGuide.bindingName)
      if (gid !== undefined) guideByGroupId.set(gid, { bindingName: jointGuide.bindingName, endLocal: jointGuide.endLocal })
    }
  }
  const endWorldById = new Map<string, Vec3>()
  if (guideByGroupId.size > 0) {
    for (const [gid, guide] of guideByGroupId) {
      const wt = worldTransformById.get(gid)
      if (wt === undefined) {
        addDiagnostic({ kind: 'skeletal-disconnected', severity: 'error', message: `Skeletal joint "${guide.bindingName}" (${gid}) has no evaluated joint frame`, nodeId: gid, bindingName: guide.bindingName })
        continue
      }
      const e = wt.worldMatrix
      const v = guide.endLocal
      endWorldById.set(gid, {
        x: e[0]! * v.x + e[4]! * v.y + e[8]! * v.z + e[12]!,
        y: e[1]! * v.x + e[5]! * v.y + e[9]! * v.z + e[13]!,
        z: e[2]! * v.x + e[6]! * v.y + e[10]! * v.z + e[14]!,
      })
      if (Math.hypot(v.x, v.y, v.z) <= RIG_COINCIDENT_EPSILON) {
        addDiagnostic({ kind: 'zero-length-end-guide', severity: 'warning', message: `Skeletal joint "${guide.bindingName}" has a zero-length end guide`, nodeId: gid, bindingName: guide.bindingName })
      }
    }
    for (const id of coincidentIds) {
      const guide = guideByGroupId.get(id)
      if (guide !== undefined) {
        addDiagnostic({ kind: 'skeletal-disconnected', severity: 'error', message: `Skeletal joint "${guide.bindingName}" is disconnected from its parent (zero-length bone)`, nodeId: id, bindingName: guide.bindingName })
      }
    }
  }

  const joints: RigJoint[] = []
  for (const id of orderedIds) {
    const selected = nodesById.get(id)
    if (selected === undefined) {
      continue
    }
    const parentId = parentById.get(id) ?? null
    const childJointIds = [...(childIdsByParent.get(id) ?? [])]
    const worldPosition = worldPositionById.get(id)
    const worldTransform = worldTransformById.get(id)
    if (worldPosition === undefined || worldTransform === undefined) {
      continue
    }
    const sources = sourceKindsById.get(id)
    const clipIds = clipIdsById.get(id)
    joints.push({
      id,
      nodeId: id,
      kind: selected.kind,
      name: selected.node.name,
      parentJointId: parentId,
      childJointIds,
      isRoot: parentId === null,
      isTerminal: childJointIds.length === 0,
      isBranch: childJointIds.length > 1,
      coincidentWithParent: coincidentSet.has(id),
      parentSegmentId: segmentIdByChild.get(id) ?? null,
      worldPosition,
      worldMatrix: worldTransform.worldMatrix,
      worldRotation: worldTransform.worldRotation,
      worldScale: worldTransform.worldScale,
      geometryIds: [...(geometryIdsByJoint.get(id) ?? [])],
      bindingName: bindingNameById.get(id) ?? null,
      sources:
        sources === undefined ? [] : sortedSources(sources),
      clipIds: clipIds === undefined ? [] : [...clipIds],
      ...(guideByGroupId.has(id)
        ? { isSkeletalJoint: true, endWorldPosition: endWorldById.get(id) ?? null }
        : {}),
    })
  }

  const endGuides: RigEndGuide[] = []
  if (skeletalDef !== undefined) {
    for (const joint of joints) {
      if (!joint.isSkeletalJoint) continue
      const to = endWorldById.get(joint.id)
      if (to === undefined) continue
      const length = distance(joint.worldPosition, to)
      endGuides.push({
        id: rigEndGuideIdForJoint(joint.id),
        jointId: joint.id,
        bindingName: joint.bindingName,
        displayName: joint.name,
        from: cloneVec3(joint.worldPosition),
        to: cloneVec3(to),
        length,
        zeroLength: !(length > RIG_COINCIDENT_EPSILON),
      })
    }
  }

  return {
    rootJointIds: joints
      .filter((joint) => joint.isRoot)
      .map((joint) => joint.id),
    jointIds: joints.map((joint) => joint.id),
    segmentIds: segments.map((segment) => segment.id),
    terminalJointIds: joints
      .filter((joint) => joint.isTerminal)
      .map((joint) => joint.id),
    branchJointIds: joints
      .filter((joint) => joint.isBranch)
      .map((joint) => joint.id),
    coincidentJointIds: coincidentIds,
    joints,
    segments,
    diagnostics,
    unassociatedGeometryIds,
    ...(skeletalDef !== undefined ? { endGuides, profile: 'skin-v1' as const } : {}),
  }
}

/**
 * Sample `clip` at `frame` and derive the display model from the evaluated
 * pose. Tracks targeting missing nodes are skipped for sampling (the model
 * still reports them as diagnostics); explicit `options.poseOverrides`
 * (staged poses) win over sampled clip poses.
 */
export function buildRigDisplayForClip(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  options: RigDisplayOptions = {},
): RigDisplayModel {
  const knownTrackIds = new Set<string>()
  for (const group of document.groups) {
    knownTrackIds.add(group.id)
  }
  for (const part of document.parts) {
    knownTrackIds.add(part.id)
  }
  const tracks = clip.tracks.filter((track) => knownTrackIds.has(track.nodeId))
  // R4 (1.17 repair): composed sampling over the filtered clip (nested
  // → filtered base → layers → constraints). The empty guard now also
  // admits clips whose motion lives only in instances/constraints.
  const hasComposedMotion = (clip.instances?.length ?? 0) > 0
    || pathConstraintsForClip(document.pathConstraints ?? [], clip.id).length > 0
  const sampled =
    tracks.length === 0 && !hasComposedMotion
      ? new Map<string, { position: Vec3; rotation: Quaternion; scale?: Vec3 }>()
      : clipPoseOverrides(document, { ...clip, tracks }, frame)
  const poseOverrides = new Map<string, NodePoseOverride>()
  for (const [nodeId, pose] of sampled) {
    poseOverrides.set(nodeId, {
      position: cloneVec3(pose.position),
      rotation: cloneQuaternion(pose.rotation),
      ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
    })
  }
  if (options.poseOverrides !== undefined) {
    for (const [nodeId, pose] of options.poseOverrides) {
      poseOverrides.set(nodeId, pose)
    }
  }
  return buildRigDisplay(document, { poseOverrides })
}

/** Look up one joint by its live node id. */
export function findRigJoint(
  model: RigDisplayModel,
  jointId: string,
): RigJoint | undefined {
  return model.joints.find((joint) => joint.id === jointId)
}

/** Look up one parent-child segment by its stable segment id. */
export function findRigSegment(
  model: RigDisplayModel,
  segmentId: string,
): RigSegment | undefined {
  return model.segments.find((segment) => segment.id === segmentId)
}
