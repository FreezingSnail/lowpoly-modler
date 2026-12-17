/**
 * Geometry-to-normal bake action (8ya.1): bounded preview candidate +
 * guarded commit on isolated mapped receivers.
 *
 * Mirrors the Weld Parts pattern (`weldPartsAction.ts`): preparation runs
 * against an immutable committed snapshot, the raster/projection work runs
 * in the local worker (`normalBakeKernel.ts` via `runNormalBake`), and
 * nothing is committed until the captured revision/generation/document
 * identity (and the caller's currency check) re-verify synchronously
 * before the single `EditorSession.apply`. A stale, cancelled or failed
 * bake therefore leaves the document, history and paint exactly as they
 * are.
 *
 * Receivers must be lit and UV-mapped. A page referenced only by the
 * selected receivers is reused in place. A page shared with other faces
 * is copied (colour bytes cloned verbatim) and only the selected
 * bindings are remapped onto the copy, preserving the sharers' paint,
 * material and any existing relief exactly. Receivers whose UVs overlap
 * incompatibly (disagreeing surface samples or resulting tangent
 * normals at shared texels; equivalent overlap is allowed) are isolated
 * onto padded UV islands on a fresh sheet with 1:1 colour reprojection
 * and texel-density checks. An existing normal layer on an affected
 * page rejects unless `replaceExistingNormalLayer` is set. Source
 * coverage is measured per connected component (8ya.3): only explicitly
 * named, eligible parts may be removed, in the same single undoable
 * commit as the maps; ineligible, detached, silhouette-forming or
 * substantial-height detail is reported and retained.
 */

import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  cloneTextureNormalMap,
  resolveUnlit,
  type Face,
  type GroupRecord,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import type { AnimationClip, AnimationTrack } from './animationTypes'
import { deleteNode } from './partEdits'
import { planShelfPackLayout } from '../paint/packTextureSheet'
import { editableBlockReason, type PartViewState } from './editability'
import { directlyKeyedPartIds } from './joinParts'
import type { EditorSession } from './session'
import { assignNormalMap } from '../paint/normalMap'
import { restTransformNormalMatrix } from '../viewport/ditheredLighting'
import { derivePartGeometry } from '../viewport/meshGeometry'
import { createPartWorldMatrix } from '../scene/sceneMath'
import {
  estimateNormalBakeWork,
  resolveNormalBakeLimits,
  runNormalBake,
  type NormalBakeErrorCode,
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeLimits,
  type RunNormalBakeOptions,
} from '../paint/normalBakeKernel'

export type { NormalBakeErrorCode, NormalBakeLimits }

export const NORMAL_BAKE_MAX_SOURCE_PARTS = 1024
export const NORMAL_BAKE_MAX_RECEIVER_PARTS = 1024
export const NORMAL_BAKE_MAX_RECEIVER_FACES = 16_384
/** Bounded list length for typed pose-policy blockers. */
export const NORMAL_BAKE_POSE_BLOCKER_LIMIT = 8

export type NormalBakePosePolicy = 'strict' | 'rigid-rest'

export type NormalBakeRejectCode =
  | NormalBakeErrorCode
  | 'stale'
  | 'hidden'
  | 'locked'
  | 'keyed'
  | 'linked'
  | 'unmapped'
  | 'unlit'
  | 'unsupported'
  | 'existing-normal-layer'
  | 'relative-motion'
  | 'scale-animation'
  | 'ambiguous-ancestry'
  | 'rig-dependency'

export type NormalBakePageStrategy = 'reuse' | 'copy-page' | 'isolated-islands'

export interface NormalBakePageSummary {
  /** Page carrying the baked layer in the candidate document. */
  textureId: string
  /** Original receiver page this target was reused/copied/isolated from. */
  sourceTextureId: string
  strategy: NormalBakePageStrategy
  /** Parts (other than receivers) sharing the source page, preserved untouched. */
  sharedWithPartIds: string[]
  width: number
  height: number
  receiverTriangles: number
  mappedTexels: number
  hitTexels: number
  missTexels: number
  gutterTexels: number
  conflictTexels: number
  equivalentOverlapTexels: number
  ambiguousSamples: number
  /** Encoded PNG bytes stored for this page's new normal layer. */
  textureBytes: number
  /** Runtime RGBA field size (width × height × 4). */
  gpuBytes: number
  /** True when this bake replaces an existing normal layer on the page. */
  replacesExistingNormalLayer: boolean
  /** Isolated-island texel density ratio (baked/source); 1 = preserved. */
  texelDensityRatio: number | null
}

export type NormalBakeRemovalReason =
  | 'locked'
  | 'hidden'
  | 'keyed'
  | 'linked'
  | 'missing-projection'
  | 'ambiguous-projection'
  | 'sub-texel-projection'
  | 'out-of-range'
  | 'silhouette-forming'
  | 'substantial-height'
  | 'pose-policy'

export interface NormalBakeComponentEligibility {
  componentIndex: number
  /** Meaningful (non-degenerate) source triangles in the component. */
  triangles: number
  /** Visible outward-facing triangles (8ya.4): same-hemisphere facing
   * against the nearest receiver normal; hidden back-facing/contact
   * underside and edge-on triangles are excluded from coverage. */
  visibleTriangles: number
  /** Meaningful triangles excluded as hidden/back-facing/edge-on. */
  hiddenTriangles: number
  /** Visible triangles hit by receiver ray-cast samples. */
  coveredTriangles: number
  /**
   * Projected-area-weighted visible coverage (8ya.4): covered visible
   * projected area / visible projected area, where projected area is
   * triangle area foreshortened by facing against the receiver normal.
   * Area weighting (not triangle counting) because a texel sample
   * represents receiver area: sub-texel triangles cannot each be
   * sampled, and counting them equally would fail every micro-detail
   * component regardless of baked relief. Components whose whole
   * visible area is sub-texel still report 0 coverage when missed.
   */
  coverageRatio: number
  ambiguousTriangles: number
  subTexelTriangles: number
  eligible: boolean
  reasons: NormalBakeRemovalReason[]
}

export interface NormalBakePartEligibility {
  partId: string
  eligible: boolean
  reasons: NormalBakeRemovalReason[]
  triangles: number
  /** Visible outward-facing triangles (8ya.4 coverage denominator). */
  visibleTriangles: number
  /** Meaningful triangles excluded as hidden/back-facing/edge-on. */
  hiddenTriangles: number
  /** Visible triangles hit by receiver ray-cast samples. */
  coveredTriangles: number
  /** Area-weighted visible coverage (see component coverageRatio). */
  coverageRatio: number
  /** Visible projected area (area × facing), 8ya.4. */
  visibleProjectedArea: number
  /** Covered visible projected area, 8ya.4. */
  coveredProjectedArea: number
  /** Meaningful (non-degenerate) connected components in this part. */
  componentCount: number
  ineligibleComponentCount: number
  /** Exact ineligible-component counts by reason (8ya.4 reporting). */
  ineligibleReasonCounts: Partial<Record<NormalBakeRemovalReason, number>>
  /** First components (bounded); counts above are exact over all. */
  components: NormalBakeComponentEligibility[]
  componentsTruncated: boolean
}

export interface NormalBakeEligibilityReport {
  parts: NormalBakePartEligibility[]
  eligibleRemovalPartIds: string[]
  retainedPartIds: string[]
}

export interface NormalBakeRigidRestSummary {
  /** Common rigid animated ancestor chain, lowest common ancestor first. */
  commonAncestorIds: string[]
  /** Nodes directly keyed inside the selected ancestry (all on that chain). */
  animatedNodeIds: string[]
}

export interface NormalBakeSummary {
  pages: NormalBakePageSummary[]
  posePolicy: NormalBakePosePolicy
  /** Present for rigid-rest: structural proof of shared rigid motion. */
  rigidRest?: NormalBakeRigidRestSummary
  sourcePartIds: string[]
  receiverFaceIds: string[]
  sourceTriangles: number
  sourceTrianglesUsed: number
  degenerateSourceTriangles: number
  receiverTriangles: number
  projectionDistance: number
  strength: number
  totalTextureBytes: number
  totalGpuBytes: number
  /** Receiver coverage totals (mapped/hit/miss/conflict/gutter texels). */
  receiverCoverage: {
    mappedTexels: number
    hitTexels: number
    missTexels: number
    conflictTexels: number
    equivalentOverlapTexels: number
    gutterTexels: number
    ambiguousSamples: number
  }
  /** Source coverage measured from kernel hits/ambiguity per triangle. */
  sourceCoverage: {
    triangles: number
    usedTriangles: number
    degenerateTriangles: number
    ambiguousTriangles: number
    /** Meaningful visible outward-facing triangles (8ya.4 denominator). */
    visibleTriangles: number
    /** Meaningful triangles excluded as hidden/back-facing/edge-on. */
    hiddenTriangles: number
    /** Visible triangles hit by receiver ray-cast samples. */
    coveredVisibleTriangles: number
    /** Area-weighted visible coverage: covered/visible projected area. */
    visibleCoverageRatio: number
  }
  /** Per-part removal eligibility (8ya.3): only eligible parts may be named in a removal commit. */
  eligibility: NormalBakeEligibilityReport
}

export interface NormalBakeCandidateInput {
  /** Immutable committed snapshot; never mutated by preparation. */
  document: ProjectDocument
  sourcePartIds: readonly string[]
  /** Receiver parts (all their faces) and/or explicit receiver faces. */
  receiverPartIds?: readonly string[]
  receiverFaceIds?: readonly string[]
  /** World-space projection search radius; finite and > 0. */
  projectionDistance: number
  /** Normal layer strength in [0, 4]; stored on the layer, applied once by renderers. */
  strength?: number
  supersample?: number
  gutter?: number
  /** Explicitly replace an existing normal layer on affected pages. */
  replaceExistingNormalLayer?: boolean
  /**
   * Pose validation policy for animation. Omitted or `strict` keeps the
   * original behavior (any keyed source/receiver lineage rejects).
   * `rigid-rest` explicitly opts into baking the committed rest pose when
   * sources and receivers share one rigid animated ancestor chain whose
   * relative transforms are static; all removals are disabled and clips are
   * preserved byte-for-byte.
   */
  posePolicy?: NormalBakePosePolicy
  /**
   * Explicit source parts to remove in the commit of this candidate
   * (8ya.3; prepare itself never removes). Validated against the
   * eligibility report at commit: any ineligible id rejects the whole
   * transaction with the part retained.
   */
  removePartIds?: readonly string[]
  viewState?: PartViewState
  limits?: Partial<NormalBakeLimits>
  signal?: AbortSignal
  timeoutMs?: number
  /** Bake runner override, injectable for tests. Defaults to the worker. */
  runBake?: (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ) => NormalBakeHandle
  workerFactory?: RunNormalBakeOptions['workerFactory']
  /** Pins recorded on the candidate for the guarded commit. */
  revision?: number
  generation?: number
}

export type NormalBakeCandidateResult =
  | {
      ok: true
      candidate: NormalBakeCandidate
    }
  | {
      ok: false
      code: NormalBakeRejectCode
      message: string
      /** First bounded blocking nodes/reasons for unsupported pose motion. */
      blockers?: string[]
    }

/** Opaque preview candidate: raster stays in the editor, never serialized. */
export interface NormalBakeCandidate {
  /** Monotonic opaque id; committing twice is a typed no-op failure. */
  id: number
  /** Snapshot the bake was prepared against (identity-checked at commit). */
  baseDocument: ProjectDocument
  revision: number | null
  generation: number | null
  /** Candidate document: snapshot + baked normal layers only. */
  document: ProjectDocument
  posePolicy: NormalBakePosePolicy
  /** Rigid-rest proof + hierarchy/clip byte snapshot rechecked at commit. */
  rigidRest?: NormalBakeRigidRestSummary & { hierarchyAndClips: string }
  summary: NormalBakeSummary
}

let nextCandidateId = 1
const committedCandidateIds = new Set<number>()

interface PreparedSelection {
  sourceParts: PartRecord[]
  receiverFaces: Array<{ part: PartRecord; face: Face }>
  pages: Map<string, TextureRecord>
  keyed: Set<string>
  /** Non-receiver part ids sharing each affected page (8ya.3 copy-page). */
  sharersByPage: Map<string, string[]>
  posePolicy: NormalBakePosePolicy
  rigidRest?: NormalBakeRigidRestSummary
}

interface SourceTriangleMeta {
  partId: string
  faceId: string
  componentIndex: number
  degenerate: boolean
  area: number
}

interface ReceiverSurfaceStats {
  min: { x: number; y: number; z: number }
  max: { x: number; y: number; z: number }
  centroid: { x: number; y: number; z: number }
  normal: { x: number; y: number; z: number }
  worldArea: number
}

function reject(
  code: NormalBakeRejectCode,
  message: string,
  blockers?: string[],
): NormalBakeCandidateResult {
  return {
    ok: false,
    code,
    message,
    ...(blockers !== undefined && blockers.length > 0 ? { blockers } : {}),
  }
}

function boundedList(values: readonly string[], limit = NORMAL_BAKE_POSE_BLOCKER_LIMIT): string[] {
  if (values.length <= limit) return [...values]
  return [...values.slice(0, limit), `+${values.length - limit} more`]
}

/** Exact hierarchy + clip data serialization for rigid-rest proof/commit checks. */
function hierarchyAndClipsSnapshot(document: ProjectDocument): string {
  return JSON.stringify({
    groups: document.groups.map((group) => ({
      id: group.id,
      parentGroupId: group.parentGroupId,
      position: group.position,
      rotation: group.rotation,
      scale: group.scale,
      pivot: group.pivot,
    })),
    parts: document.parts.map((part) => ({
      id: part.id,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      pivot: part.pivot,
    })),
    sharedRig: document.sharedRig ?? null,
    clips: document.clips,
  })
}

interface RigidRestValidationOk {
  ok: true
  summary: NormalBakeRigidRestSummary
}

interface RigidRestValidationFail {
  ok: false
  code: NormalBakeRejectCode
  message: string
  blockers: string[]
}

const RIGID_REST_KEYED_HINT =
  'Bake before keying in a new workflow, or move all keys onto one shared rigid ancestor chain.'

function isFiniteVec3(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.x === 'number' && Number.isFinite(record.x) &&
    typeof record.y === 'number' && Number.isFinite(record.y) &&
    typeof record.z === 'number' && Number.isFinite(record.z)
  )
}

function isFiniteQuaternion(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (
    typeof record.x !== 'number' || !Number.isFinite(record.x) ||
    typeof record.y !== 'number' || !Number.isFinite(record.y) ||
    typeof record.z !== 'number' || !Number.isFinite(record.z) ||
    typeof record.w !== 'number' || !Number.isFinite(record.w)
  ) {
    return false
  }
  return Math.hypot(record.x, record.y, record.z, record.w) > 1e-12
}

/** Malformed/unknown clip targets make the motion proof uncertain. */
function rigidRestClipDependencyIssues(
  document: ProjectDocument,
  nodeIds: ReadonlySet<string>,
): string[] {
  const issues: string[] = []
  const clips: readonly AnimationClip[] = Array.isArray(document.clips) ? document.clips : []
  const clipIds = new Set<string>()
  clips.forEach((clip, clipIndex) => {
    const raw = clip as unknown as Record<string, unknown> | null
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      issues.push(`clips[${clipIndex}] is malformed`)
      return
    }
    const clipId = raw.id
    const label = typeof clipId === 'string' && clipId.trim().length > 0
      ? `clip "${clipId}"`
      : `clips[${clipIndex}]`
    if (typeof clipId !== 'string' || clipId.trim().length === 0) {
      issues.push(`${label} has no id`)
    } else if (clipIds.has(clipId)) {
      issues.push(`duplicate clip id "${clipId}"`)
    } else {
      clipIds.add(clipId)
    }
    if (!Number.isSafeInteger(raw.endFrame) || (raw.endFrame as number) < 1) {
      issues.push(`${label} has an invalid endFrame`)
    }
    if (!Array.isArray(raw.tracks)) {
      issues.push(`${label} has malformed tracks`)
      return
    }
    const trackNodes = new Set<string>()
    ;(raw.tracks as unknown[]).forEach((trackValue, trackIndex) => {
      if (typeof trackValue !== 'object' || trackValue === null || Array.isArray(trackValue)) {
        issues.push(`${label} track[${trackIndex}] is malformed`)
        return
      }
      const track = trackValue as Record<string, unknown>
      const nodeId = track.nodeId
      const trackLabel = typeof nodeId === 'string' && nodeId.trim().length > 0
        ? `${label} track "${nodeId}"`
        : `${label} track[${trackIndex}]`
      if (typeof nodeId !== 'string' || nodeId.trim().length === 0) {
        issues.push(`${trackLabel} has no nodeId`)
      } else {
        if (!nodeIds.has(nodeId)) {
          issues.push(`${label} targets unknown node "${nodeId}"`)
        }
        if (trackNodes.has(nodeId)) {
          issues.push(`${label} repeats a track for node "${nodeId}"`)
        }
        trackNodes.add(nodeId)
      }
      if (!Array.isArray(track.keys) || track.keys.length === 0) {
        issues.push(`${trackLabel} has no keys`)
        return
      }
      let previousFrame: number | null = null
      ;(track.keys as unknown[]).forEach((keyValue, keyIndex) => {
        if (typeof keyValue !== 'object' || keyValue === null || Array.isArray(keyValue)) {
          issues.push(`${trackLabel} key[${keyIndex}] is malformed`)
          return
        }
        const key = keyValue as Record<string, unknown>
        const frame = key.frame
        if (!Number.isSafeInteger(frame) || (frame as number) < 0) {
          issues.push(`${trackLabel} key[${keyIndex}] has an invalid frame`)
        } else if (previousFrame !== null && (frame as number) <= previousFrame) {
          issues.push(`${trackLabel} keys are not ordered distinct frames`)
        }
        if (typeof frame === 'number' && Number.isSafeInteger(frame)) previousFrame = frame
        if (!isFiniteVec3(key.position)) {
          issues.push(`${trackLabel} key[${keyIndex}] has an invalid position`)
        }
        if (!isFiniteQuaternion(key.rotation)) {
          issues.push(`${trackLabel} key[${keyIndex}] has an invalid rotation`)
        }
        if (key.scale !== undefined && !isFiniteVec3(key.scale)) {
          issues.push(`${trackLabel} key[${keyIndex}] has an invalid scale`)
        }
      })
    })
  })
  return issues
}

function scaleKeysAnimate(node: NodeRecord, track: AnimationTrack): boolean {
  const rest = { x: node.scale.x, y: node.scale.y, z: node.scale.z }
  for (const key of track.keys) {
    const effective = key.scale ?? rest
    if (
      Math.abs(effective.x - rest.x) > 1e-9 ||
      Math.abs(effective.y - rest.y) > 1e-9 ||
      Math.abs(effective.z - rest.z) > 1e-9
    ) {
      return true
    }
  }
  return false
}

/**
 * Prove the rigid-rest pose policy for one selection:
 * - hierarchy resolves unambiguously (no duplicate ids, missing parents, cycles);
 * - clips target existing nodes with well-formed keys (no uncertain dependencies);
 * - no animated scale exists on the selected ancestry;
 * - every keyed node in the selected ancestry lies on the single common
 *   ancestor chain shared by all sources and receivers, so relative
 *   source-to-receiver transforms are invariant by construction.
 */
function validateRigidRestPose(
  document: ProjectDocument,
  sourceParts: readonly PartRecord[],
  receiverParts: readonly PartRecord[],
): RigidRestValidationOk | RigidRestValidationFail {
  const nodeIdCounts = new Map<string, number>()
  const countNode = (id: string): void => {
    nodeIdCounts.set(id, (nodeIdCounts.get(id) ?? 0) + 1)
  }
  const groupsById = new Map<string, GroupRecord>()
  const nodesById = new Map<string, NodeRecord>()
  for (const group of document.groups) {
    countNode(group.id)
    groupsById.set(group.id, group)
    nodesById.set(group.id, group)
  }
  for (const part of document.parts) {
    countNode(part.id)
    nodesById.set(part.id, part)
  }
  const duplicateIds = boundedList(
    [...nodeIdCounts.entries()].filter(([, count]) => count > 1).map(([id]) => `duplicate node id "${id}"`),
  )
  if (duplicateIds.length > 0) {
    return {
      ok: false,
      code: 'ambiguous-ancestry',
      blockers: duplicateIds,
      message: `Normal bake rejected (ambiguous-ancestry): duplicate node ids make ancestry unclear (${duplicateIds.join('; ')}). Resolve duplicate ids before baking.`,
    }
  }

  const ancestryChains = new Map<string, string[]>()
  const resolveChain = (part: PartRecord): string[] | string => {
    const cached = ancestryChains.get(part.id)
    if (cached !== undefined) return cached
    const chain: string[] = [part.id]
    const seen = new Set<string>([part.id])
    let parentId: string | null = part.parentGroupId
    while (parentId !== null) {
      if (seen.has(parentId)) {
        return `part "${part.id}" has a cyclic ancestry through group "${parentId}"`
      }
      const group = groupsById.get(parentId)
      if (group === undefined) {
        return `part "${part.id}" has missing parent group "${String(parentId)}"`
      }
      seen.add(parentId)
      chain.push(group.id)
      if (group.parentGroupId === null) break
      if (seen.has(group.parentGroupId)) {
        return `group "${group.id}" has a cyclic ancestry through group "${group.parentGroupId}"`
      }
      parentId = group.parentGroupId
    }
    ancestryChains.set(part.id, chain)
    return chain
  }

  const participantParts = new Map<string, PartRecord>()
  for (const part of [...sourceParts, ...receiverParts]) participantParts.set(part.id, part)
  const chainsByPart = new Map<string, string[]>()
  const ancestryIssues: string[] = []
  for (const part of participantParts.values()) {
    const resolved = resolveChain(part)
    if (typeof resolved === 'string') {
      ancestryIssues.push(resolved)
    } else {
      chainsByPart.set(part.id, resolved)
    }
  }
  if (ancestryIssues.length > 0) {
    const blockers = boundedList(ancestryIssues)
    return {
      ok: false,
      code: 'ambiguous-ancestry',
      blockers,
      message: `Normal bake rejected (ambiguous-ancestry): ${blockers.join('; ')}. Repair the hierarchy before baking.`,
    }
  }

  const dependencyIssues = rigidRestClipDependencyIssues(document, new Set(nodesById.keys()))
  if (dependencyIssues.length > 0) {
    const blockers = boundedList(dependencyIssues)
    return {
      ok: false,
      code: 'rig-dependency',
      blockers,
      message: `Normal bake rejected (rig-dependency): animation dependencies could not be verified (${blockers.join('; ')}). ${RIGID_REST_KEYED_HINT}`,
    }
  }

  const participantAncestry = new Set<string>()
  for (const chain of chainsByPart.values()) {
    for (const id of chain) participantAncestry.add(id)
  }
  const clips: readonly AnimationClip[] = Array.isArray(document.clips) ? document.clips : []
  const animatedNodeIds = new Set<string>()
  const scaleAnimatedNodeIds = new Set<string>()
  for (const clip of clips) {
    for (const track of clip.tracks) {
      if (!participantAncestry.has(track.nodeId)) continue
      if (track.keys.length === 0) continue
      animatedNodeIds.add(track.nodeId)
      const node = nodesById.get(track.nodeId)
      if (node !== undefined && scaleKeysAnimate(node, track)) {
        scaleAnimatedNodeIds.add(track.nodeId)
      }
    }
  }

  if (scaleAnimatedNodeIds.size > 0) {
    const blockers = boundedList([...scaleAnimatedNodeIds].map((id) => {
      const node = nodesById.get(id)
      return `${node?.name ?? id} (${id})`
    }))
    return {
      ok: false,
      code: 'scale-animation',
      blockers,
      message: `Normal bake rejected (scale-animation): animated scale is not rigid rest-pose motion on ${blockers.join(', ')}. Remove animated scale or bake before keying in a new workflow.`,
    }
  }

  const chains = [...chainsByPart.values()]
  let commonIds = new Set(chains[0] ?? [])
  for (const chain of chains.slice(1)) {
    const set = new Set(chain)
    commonIds = new Set([...commonIds].filter((id) => set.has(id)))
  }
  const orderedCommon = (chains[0] ?? []).filter((id) => commonIds.has(id))
  const commonSet = new Set(orderedCommon)

  const independent = [...animatedNodeIds].filter((id) => !commonSet.has(id))
  if (independent.length > 0) {
    const blockers = boundedList(independent.map((id) => {
      const node = nodesById.get(id)
      return `${node?.name ?? id} (${id})`
    }))
    return {
      ok: false,
      code: 'relative-motion',
      blockers,
      message: `Normal bake rejected (relative-motion): keyed nodes move independently of the shared rigid ancestor chain: ${blockers.join(', ')}. ${RIGID_REST_KEYED_HINT}`,
    }
  }

  return {
    ok: true,
    summary: {
      commonAncestorIds: orderedCommon,
      animatedNodeIds: [...animatedNodeIds],
    },
  }
}

function ancestorGroupIds(document: ProjectDocument, part: PartRecord): string[] {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const chain: string[] = []
  let parentId = part.parentGroupId
  const seen = new Set<string>([part.id])
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    chain.push(parentId)
    parentId = groupsById.get(parentId)?.parentGroupId ?? null
  }
  return chain
}

function linkedNodeIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const link of document.instanceLinks ?? []) {
    for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
      ids.add(sourceId)
      ids.add(copyId)
    }
    ids.add(link.sourceGroupId)
    ids.add(link.copyRootId)
  }
  return ids
}

/**
 * Validate a bake selection against the snapshot. Returns a typed
 * rejection or the resolved parts/faces/pages. Runs entirely before any
 * geometry packing or worker dispatch.
 */
function resolveSelection(
  input: NormalBakeCandidateInput,
  limits: NormalBakeLimits,
): PreparedSelection | NormalBakeCandidateResult {
  const { document } = input
  const partsById = new Map(document.parts.map((p) => [p.id, p] as const))
  const texturesById = new Map(document.textures.map((t) => [t.id, t] as const))

  if (input.sourcePartIds.length === 0) {
    return reject('invalid-input', 'Normal bake needs at least one source part')
  }
  if (input.sourcePartIds.length > NORMAL_BAKE_MAX_SOURCE_PARTS) {
    return reject(
      'invalid-input',
      `Normal bake source selection has ${input.sourcePartIds.length} parts; the limit is ${NORMAL_BAKE_MAX_SOURCE_PARTS}`,
    )
  }
  if (new Set(input.sourcePartIds).size !== input.sourcePartIds.length) {
    return reject('invalid-input', 'Normal bake source selection contains duplicate parts')
  }
  const receiverPartIds = input.receiverPartIds ?? []
  const receiverFaceIds = input.receiverFaceIds ?? []
  if (receiverPartIds.length > NORMAL_BAKE_MAX_RECEIVER_PARTS) {
    return reject(
      'invalid-input',
      `Normal bake receiver selection has ${receiverPartIds.length} parts; the limit is ${NORMAL_BAKE_MAX_RECEIVER_PARTS}`,
    )
  }
  if (receiverPartIds.length === 0 && receiverFaceIds.length === 0) {
    return reject('invalid-input', 'Normal bake needs at least one receiver part or face')
  }
  if (new Set(receiverPartIds).size !== receiverPartIds.length) {
    return reject('invalid-input', 'Normal bake receiver selection contains duplicate parts')
  }
  if (new Set(receiverFaceIds).size !== receiverFaceIds.length) {
    return reject('invalid-input', 'Normal bake receiver selection contains duplicate faces')
  }
  if (!Number.isFinite(input.projectionDistance) || input.projectionDistance <= 0) {
    return reject(
      'invalid-input',
      `Normal bake projection distance must be finite and positive, received ${input.projectionDistance}`,
    )
  }
  const strength = input.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH
  if (
    !Number.isFinite(strength) ||
    strength < TEXTURE_NORMAL_MAP_MIN_STRENGTH ||
    strength > TEXTURE_NORMAL_MAP_MAX_STRENGTH
  ) {
    return reject(
      'invalid-input',
      `Normal bake strength must be finite in [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}], received ${strength}`,
    )
  }

  if (
    input.posePolicy !== undefined &&
    input.posePolicy !== 'strict' &&
    input.posePolicy !== 'rigid-rest'
  ) {
    return reject(
      'invalid-input',
      `Normal bake posePolicy must be "strict" (default) or "rigid-rest", received ${String(input.posePolicy)}`,
    )
  }
  const posePolicy: NormalBakePosePolicy = input.posePolicy ?? 'strict'

  const sourceParts: PartRecord[] = []
  for (const partId of input.sourcePartIds) {
    const part = partsById.get(partId)
    if (part === undefined) {
      return reject('invalid-input', `Normal bake source part "${partId}" does not exist`)
    }
    sourceParts.push(part)
  }

  const receiverFaces: Array<{ part: PartRecord; face: Face }> = []
  const receiverFaceIdSet = new Set<string>()
  for (const partId of receiverPartIds) {
    const part = partsById.get(partId)
    if (part === undefined) {
      return reject('invalid-input', `Normal bake receiver part "${partId}" does not exist`)
    }
    for (const face of part.mesh.faces) {
      if (receiverFaceIdSet.has(face.id)) continue
      receiverFaceIdSet.add(face.id)
      receiverFaces.push({ part, face })
    }
  }
  for (const faceId of receiverFaceIds) {
    if (receiverFaceIdSet.has(faceId)) continue
    let found: { part: PartRecord; face: Face } | null = null
    for (const part of document.parts) {
      const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
      if (face !== undefined) {
        found = { part, face }
        break
      }
    }
    if (found === null) {
      return reject('invalid-input', `Normal bake receiver face "${faceId}" does not exist`)
    }
    receiverFaceIdSet.add(faceId)
    receiverFaces.push(found)
  }
  if (receiverFaces.length === 0) {
    return reject('invalid-input', 'Normal bake receiver selection contains no faces')
  }
  if (receiverFaces.length > NORMAL_BAKE_MAX_RECEIVER_FACES) {
    return reject(
      'invalid-input',
      `Normal bake receiver selection has ${receiverFaces.length} faces; the limit is ${NORMAL_BAKE_MAX_RECEIVER_FACES}`,
    )
  }

  const viewState = input.viewState
  if (viewState !== undefined) {
    for (const part of [...sourceParts, ...new Map(receiverFaces.map((r) => [r.part.id, r.part])).values()]) {
      const reason = editableBlockReason(part.id, viewState)
      if (reason !== null) {
        return reject(
          viewState.hiddenPartIds.has(part.id) ? 'hidden' : 'locked',
          `Normal bake rejected: "${part.name}" cannot be used (${reason.toLowerCase()})`,
        )
      }
    }
  }

  const keyed = directlyKeyedPartIds(document)
  const isKeyedLineage = (part: PartRecord): boolean =>
    keyed.has(part.id) || ancestorGroupIds(document, part).some((id) => keyed.has(id))

  const linked = linkedNodeIds(document)
  const isLinkedLineage = (part: PartRecord): boolean =>
    linked.has(part.id) || ancestorGroupIds(document, part).some((id) => linked.has(id))
  const rejectLinkedSelection = (): NormalBakeCandidateResult | null => {
    for (const part of sourceParts) {
      if (isLinkedLineage(part)) {
        return reject('linked', `Normal bake source part "${part.name}" is a linked instance; bake from materialized geometry instead`)
      }
    }
    for (const { part } of receiverFaces) {
      if (isLinkedLineage(part)) {
        return reject('linked', `Normal bake receiver part "${part.name}" is a linked instance; bake onto a materialized receiver instead`)
      }
    }
    return null
  }

  let rigidRest: NormalBakeRigidRestSummary | undefined
  if (posePolicy === 'rigid-rest') {
    const linkedRejection = rejectLinkedSelection()
    if (linkedRejection !== null) return linkedRejection
    const receiverParts = [...new Map(receiverFaces.map((r) => [r.part.id, r.part])).values()]
    const proof = validateRigidRestPose(document, sourceParts, receiverParts)
    if (!proof.ok) return reject(proof.code, proof.message, proof.blockers)
    rigidRest = proof.summary
  } else {
    for (const part of sourceParts) {
      if (isKeyedLineage(part)) {
        return reject('keyed', `Normal bake source part "${part.name}" is animated (keyed); bake from the committed rest pose with the animation removed first`)
      }
    }
    for (const { part } of receiverFaces) {
      if (isKeyedLineage(part)) {
        return reject('keyed', `Normal bake receiver part "${part.name}" is animated (keyed); bake onto a static receiver first`)
      }
    }
    const linkedRejection = rejectLinkedSelection()
    if (linkedRejection !== null) return linkedRejection
  }

  const pages = new Map<string, TextureRecord>()
  for (const { part, face } of receiverFaces) {
    if (face.textureId === null || face.uvs === null) {
      return reject(
        'unmapped',
        `Normal bake receiver face on "${part.name}" is not UV-mapped; mapped receivers only in this slice`,
      )
    }
    const texture = texturesById.get(face.textureId)
    if (texture === undefined) {
      return reject('invalid-input', `Normal bake receiver page "${face.textureId}" does not exist`)
    }
    if (resolveUnlit(document, face)) {
      return reject(
        'unlit',
        `Normal bake receiver face on "${part.name}" is unlit; unlit pages never bind a normal layer`,
      )
    }
    pages.set(texture.id, texture)
  }

  // Shared pages (8ya.3): record the non-receiver sharers per page. The
  // bake copies the page and remaps only the selected bindings, so the
  // sharers keep their exact paint/material/relief on the original page.
  const sharersByPage = new Map<string, string[]>()
  for (const pageId of pages.keys()) {
    const sharers: string[] = []
    for (const part of document.parts) {
      if (part.mesh.faces.some(
        (face) => face.textureId === pageId && !receiverFaceIdSet.has(face.id),
      )) {
        sharers.push(part.id)
      }
    }
    sharersByPage.set(pageId, sharers)
  }

  let outputTexels = 0
  for (const texture of pages.values()) {
    outputTexels += texture.width * texture.height
  }
  if (outputTexels > limits.maxOutputTexels) {
    return reject(
      'budget-exceeded',
      `Normal bake output is ${outputTexels} texels; the limit is ${limits.maxOutputTexels}. Split the bake into smaller runs`,
    )
  }

  if (input.replaceExistingNormalLayer !== true) {
    for (const texture of pages.values()) {
      if (texture.normalMap !== undefined) {
        return reject(
          'existing-normal-layer',
          `Normal bake page "${texture.id}" already has a ${texture.normalMap.kind} normal layer. Pass replaceExistingNormalLayer to replace it explicitly`,
        )
      }
    }
  }

  return { sourceParts, receiverFaces, pages, keyed, sharersByPage, posePolicy, ...(rigidRest === undefined ? {} : { rigidRest }) }
}

/** Deterministic fresh texture id (`base`, then `base-2`, …) unused in doc. */
function claimTextureId(document: ProjectDocument, base: string): string {
  const taken = new Set(document.textures.map((t) => t.id))
  if (!taken.has(base)) return base
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) suffix += 1
  return `${base}-${suffix}`
}

/** Connected-component index per face of one part (faces sharing a vertex). */
function faceComponentIndexes(part: PartRecord): Map<string, number> {
  const parent = part.mesh.faces.map((_, index) => index)
  const find = (index: number): number => {
    let current = index
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]!]
      current = parent[current]!
    }
    return current
  }
  const firstFaceByVertex = new Map<string, number>()
  part.mesh.faces.forEach((face, faceIndex) => {
    for (const vertexId of face.vertexIds) {
      const first = firstFaceByVertex.get(vertexId)
      if (first === undefined) {
        firstFaceByVertex.set(vertexId, faceIndex)
      } else {
        const a = find(first)
        const b = find(faceIndex)
        if (a !== b) parent[b] = a
      }
    }
  })
  const indexes = new Map<string, number>()
  const rootIndex = new Map<number, number>()
  part.mesh.faces.forEach((face, faceIndex) => {
    const root = find(faceIndex)
    let component = rootIndex.get(root)
    if (component === undefined) {
      component = rootIndex.size
      rootIndex.set(root, component)
    }
    indexes.set(face.id, component)
  })
  return indexes
}

function triangleAreaXZ(
  positions: Float32Array,
  base: number,
): number {
  const ax = positions[base]!, ay = positions[base + 1]!, az = positions[base + 2]!
  const bx = positions[base + 3]!, by = positions[base + 4]!, bz = positions[base + 5]!
  const cx = positions[base + 6]!, cy = positions[base + 7]!, cz = positions[base + 8]!
  const ux = bx - ax, uy = by - ay, uz = bz - az
  const vx = cx - ax, vy = cy - ay, vz = cz - az
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
}

/** Receiver surface summary from packed kernel triangles (stride 25). */
function receiverSurfaceStats(pages: NormalBakeKernelRequest['pages']): ReceiverSurfaceStats {
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  let sumX = 0, sumY = 0, sumZ = 0, corners = 0
  let sumNx = 0, sumNy = 0, sumNz = 0
  let worldArea = 0
  for (const page of pages) {
    const tr = page.triangles
    for (let b = 0; b < tr.length; b += 25) {
      worldArea += triangleAreaXZ(tr, b)
      for (let corner = 0; corner < 3; corner += 1) {
        const o = b + corner * 3
        const x = tr[o]!, y = tr[o + 1]!, z = tr[o + 2]!
        sumX += x; sumY += y; sumZ += z; corners += 1
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (z < minZ) minZ = z
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
        if (z > maxZ) maxZ = z
        sumNx += tr[b + 9 + corner * 3]!
        sumNy += tr[b + 10 + corner * 3]!
        sumNz += tr[b + 11 + corner * 3]!
      }
    }
  }
  if (corners === 0) {
    return {
      min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 },
      centroid: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 1 }, worldArea,
    }
  }
  const nl = Math.hypot(sumNx, sumNy, sumNz)
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    centroid: { x: sumX / corners, y: sumY / corners, z: sumZ / corners },
    normal: nl > 1e-12
      ? { x: sumNx / nl, y: sumNy / nl, z: sumNz / nl }
      : { x: 0, y: 0, z: 1 },
    worldArea,
  }
}

const MAX_ELIGIBILITY_COMPONENTS_LISTED = 16
const ELIGIBILITY_MIN_COVERAGE = 0.95
const ELIGIBILITY_MAX_AMBIGUOUS_RATIO = 0.05
/**
 * Visible-surface facing threshold (8ya.4): a source triangle is part
 * of the meaningful visible footprint only when its (corner-averaged)
 * normal faces the nearest receiver normal by more than this cosine.
 * Back-facing underside/contact triangles (negative) and near-edge-on
 * walls (~0, whose projection along the receiver normal is a sliver
 * no receiver ray can meaningfully sample) are hidden and excluded
 * from the coverage denominator; height/silhouette/bounds checks
 * still examine every meaningful triangle, so exclusion never
 * loosens tall or silhouette-forming retention.
 */
const ELIGIBILITY_VISIBLE_DOT_MIN = 0.05

/**
 * Substantial-height limit factors (user-approved product decision,
 * 2026-12-15): a component retains its part when its farthest corner
 * sits above the nearest receiver surface by more than
 * `max(ELIGIBILITY_HEIGHT_PROJECTION_FACTOR * projectionDistance,
 * ELIGIBILITY_HEIGHT_TEXEL_FACTOR * localTexelSize)`.
 *
 * Raised from the original 0.5 / 4 after frigate measurement: the
 * 27 optimized scatter parts each embed repeated template components
 * measuring 0.98-1.07 world units above the nearest painted support
 * of any kind, against a hull-page limit of 0.88 — blocking every
 * part at 100% visible coverage. The new factors give 1.32 on the
 * hull page (texelSize 0.220) and a 1.20 floor at
 * projectionDistance 1.5, clearing the measured template components
 * with modest margin while genuinely tall features still retain
 * (synthetic 1.2-unit fin and 1.5-unit ridge tests). No other
 * eligibility rule changes.
 */
const ELIGIBILITY_HEIGHT_PROJECTION_FACTOR = 0.8
const ELIGIBILITY_HEIGHT_TEXEL_FACTOR = 6

/** Squared distance from a point to a triangle (Ericson closest point). */
function distanceSqToTriangle(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az
  const acx = cx - ax, acy = cy - ay, acz = cz - az
  const apx = px - ax, apy = py - ay, apz = pz - az
  const d1 = abx * apx + aby * apy + abz * apz
  const d2 = acx * apx + acy * apy + acz * apz
  let qx: number, qy: number, qz: number
  if (d1 <= 0 && d2 <= 0) {
    qx = ax; qy = ay; qz = az
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz
    const d3 = abx * bpx + aby * bpy + abz * bpz
    const d4 = acx * bpx + acy * bpy + acz * bpz
    if (d3 >= 0 && d4 <= d3) {
      qx = bx; qy = by; qz = bz
    } else {
      const vc = d1 * d4 - d3 * d2
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3)
        qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz
        const d5 = abx * cpx + aby * cpy + abz * cpz
        const d6 = acx * cpx + acy * cpy + acz * cpz
        if (d6 >= 0 && d5 <= d6) {
          qx = cx; qy = cy; qz = cz
        } else {
          const vb = d5 * d2 - d1 * d6
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6)
            qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz
          } else {
            const va = d3 * d6 - d5 * d4
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz)
            } else {
              const denom = 1 / (va + vb + vc)
              const v = vb * denom
              const w = vc * denom
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w
            }
          }
        }
      }
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz
  return dx * dx + dy * dy + dz * dz
}

/**
 * Minimum distance from a world point to any receiver triangle in the
 * packed kernel pages (stride 25: positions, normals, UVs, ordinal).
 * Triangle AABBs short-circuit far pairs; results are memoised by the
 * caller for repeated source corners.
 */
function receiverSurfaceDistanceSq(
  receiverTriangles: readonly number[],
  triBounds: readonly number[],
  px: number, py: number, pz: number,
): number {
  let best = Number.POSITIVE_INFINITY
  const triCount = Math.floor(receiverTriangles.length / 25)
  for (let t = 0; t < triCount; t += 1) {
    const bb = t * 6
    const ddx = Math.max(triBounds[bb]! - px, 0, px - triBounds[bb + 3]!)
    if (ddx * ddx >= best) continue
    const ddy = Math.max(triBounds[bb + 1]! - py, 0, py - triBounds[bb + 4]!)
    if (ddx * ddx + ddy * ddy >= best) continue
    const ddz = Math.max(triBounds[bb + 2]! - pz, 0, pz - triBounds[bb + 5]!)
    if (ddx * ddx + ddy * ddy + ddz * ddz >= best) continue
    const b = t * 25
    const d = distanceSqToTriangle(
      px, py, pz,
      receiverTriangles[b]!, receiverTriangles[b + 1]!, receiverTriangles[b + 2]!,
      receiverTriangles[b + 3]!, receiverTriangles[b + 4]!, receiverTriangles[b + 5]!,
      receiverTriangles[b + 6]!, receiverTriangles[b + 7]!, receiverTriangles[b + 8]!,
    )
    if (d < best) best = d
  }
  return best
}

/** Closest-point barycentric weights on a triangle (Ericson). */
function closestPointWeights(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): { w0: number; w1: number; w2: number; distSq: number } {
  const abx = bx - ax, aby = by - ay, abz = bz - az
  const acx = cx - ax, acy = cy - ay, acz = cz - az
  const apx = px - ax, apy = py - ay, apz = pz - az
  const d1 = abx * apx + aby * apy + abz * apz
  const d2 = acx * apx + acy * apy + acz * apz
  let w0: number, w1: number, w2: number
  if (d1 <= 0 && d2 <= 0) {
    w0 = 1; w1 = 0; w2 = 0
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz
    const d3 = abx * bpx + aby * bpy + abz * bpz
    const d4 = acx * bpx + acy * bpy + acz * bpz
    if (d3 >= 0 && d4 <= d3) {
      w0 = 0; w1 = 1; w2 = 0
    } else {
      const vc = d1 * d4 - d3 * d2
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3)
        w0 = 1 - v; w1 = v; w2 = 0
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz
        const d5 = abx * cpx + aby * cpy + abz * cpz
        const d6 = acx * cpx + acy * cpy + acz * cpz
        if (d6 >= 0 && d5 <= d6) {
          w0 = 0; w1 = 0; w2 = 1
        } else {
          const vb = d5 * d2 - d1 * d6
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6)
            w0 = 1 - w; w1 = 0; w2 = w
          } else {
            const va = d3 * d6 - d5 * d4
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
              w0 = 0; w1 = 1 - w; w2 = w
            } else {
              const denom = 1 / (va + vb + vc)
              const v = vb * denom
              const w = vc * denom
              w0 = 1 - v - w; w1 = v; w2 = w
            }
          }
        }
      }
    }
  }
  const qx = w0 * ax + w1 * bx + w2 * cx
  const qy = w0 * ay + w1 * by + w2 * cy
  const qz = w0 * az + w1 * bz + w2 * cz
  const dx = px - qx, dy = py - qy, dz = pz - qz
  return { w0, w1, w2, distSq: dx * dx + dy * dy + dz * dz }
}

/**
 * Closest receiver-surface point and interpolated receiver corner
 * normal there, or null when there are no receiver triangles or the
 * interpolated normal degenerates (8ya.4 visible-surface test).
 */
function closestReceiverSurface(
  receiverTriangles: readonly number[],
  triBounds: readonly number[],
  px: number, py: number, pz: number,
): { qx: number; qy: number; qz: number; nx: number; ny: number; nz: number; triIndex: number } | null {
  let best = Number.POSITIVE_INFINITY
  let bestW0 = 0, bestW1 = 0, bestW2 = 0
  let bestTri = -1
  const triCount = Math.floor(receiverTriangles.length / 25)
  for (let t = 0; t < triCount; t += 1) {
    const bb = t * 6
    const ddx = Math.max(triBounds[bb]! - px, 0, px - triBounds[bb + 3]!)
    if (ddx * ddx >= best) continue
    const ddy = Math.max(triBounds[bb + 1]! - py, 0, py - triBounds[bb + 4]!)
    if (ddx * ddx + ddy * ddy >= best) continue
    const ddz = Math.max(triBounds[bb + 2]! - pz, 0, pz - triBounds[bb + 5]!)
    if (ddx * ddx + ddy * ddy + ddz * ddz >= best) continue
    const b = t * 25
    const hit = closestPointWeights(
      px, py, pz,
      receiverTriangles[b]!, receiverTriangles[b + 1]!, receiverTriangles[b + 2]!,
      receiverTriangles[b + 3]!, receiverTriangles[b + 4]!, receiverTriangles[b + 5]!,
      receiverTriangles[b + 6]!, receiverTriangles[b + 7]!, receiverTriangles[b + 8]!,
    )
    if (hit.distSq < best) {
      best = hit.distSq
      bestW0 = hit.w0; bestW1 = hit.w1; bestW2 = hit.w2
      bestTri = t
    }
  }
  if (bestTri < 0) return null
  const b = bestTri * 25
  const nx = bestW0 * receiverTriangles[b + 9]! + bestW1 * receiverTriangles[b + 12]! + bestW2 * receiverTriangles[b + 15]!
  const ny = bestW0 * receiverTriangles[b + 10]! + bestW1 * receiverTriangles[b + 13]! + bestW2 * receiverTriangles[b + 16]!
  const nz = bestW0 * receiverTriangles[b + 11]! + bestW1 * receiverTriangles[b + 14]! + bestW2 * receiverTriangles[b + 17]!
  const len = Math.hypot(nx, ny, nz)
  if (!(len > 1e-12)) return null
  return {
    qx: bestW0 * receiverTriangles[b]! + bestW1 * receiverTriangles[b + 3]! + bestW2 * receiverTriangles[b + 6]!,
    qy: bestW0 * receiverTriangles[b + 1]! + bestW1 * receiverTriangles[b + 4]! + bestW2 * receiverTriangles[b + 7]!,
    qz: bestW0 * receiverTriangles[b + 2]! + bestW1 * receiverTriangles[b + 5]! + bestW2 * receiverTriangles[b + 8]!,
    nx: nx / len, ny: ny / len, nz: nz / len,
    triIndex: bestTri,
  }
}

/** Two-sided Möller–Trumbore ray parameter, or null on miss (8ya.4). */
function rayTriangleT(
  px: number, py: number, pz: number,
  dx: number, dy: number, dz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number | null {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
  const pvx = dy * e2z - dz * e2y
  const pvy = dz * e2x - dx * e2z
  const pvz = dx * e2y - dy * e2x
  const det = e1x * pvx + e1y * pvy + e1z * pvz
  if (Math.abs(det) <= 1e-12) return null
  const invDet = 1 / det
  const tvx = px - ax, tvy = py - ay, tvz = pz - az
  const u = (tvx * pvx + tvy * pvy + tvz * pvz) * invDet
  if (u < -1e-9 || u > 1 + 1e-9) return null
  const qvx = tvy * e1z - tvz * e1y
  const qvy = tvz * e1x - tvx * e1z
  const qvz = tvx * e1y - tvy * e1x
  const v = (dx * qvx + dy * qvy + dz * qvz) * invDet
  if (v < -1e-9 || u + v > 1 + 1e-9) return null
  const t = (e2x * qvx + e2y * qvy + e2z * qvz) * invDet
  return Number.isFinite(t) ? t : null
}

/**
 * Per-source-part removal eligibility from kernel coverage (8ya.3).
 * Coverage is measured over the meaningful *visible* surface (8ya.4):
 * triangles whose normals face the nearest receiver normal; hidden
 * back-facing/contact underside and edge-on triangles are excluded
 * from the denominator but still count for height/silhouette/bounds.
 * A component is eligible only when (almost) every visible triangle
 * was hit by receiver samples, ambiguity is rare, the component lies
 * within the receiver bounds expanded by the projection distance, it
 * does not form silhouette beyond the receiver, and its height above
 * the receiver surface stays under the calibrated substantial-height
 * limit (see ELIGIBILITY_HEIGHT_* factors; user-approved product
 * decision measured on the frigate template scatter).
 * Anything unestablished retains the part. Locked/hidden/keyed/linked
 * lineage always retains.
 */
function evaluateEligibility(args: {
  document: ProjectDocument
  keyed: ReadonlySet<string>
  sourcePartIds: readonly string[]
  sourceMeta: readonly SourceTriangleMeta[]
  sourcePositions: Float32Array
  /** World corner normals (stride 9 per source triangle), 8ya.4 facing. */
  sourceNormals: Float32Array
  used: ReadonlySet<number> | null
  ambiguous: ReadonlySet<number> | null
  /**
   * Kernel first-hit / ray-through sample counts per source triangle
   * (8ya.4 follow-up). When present, a sampled triangle's visible
   * fraction is first/through — visibility measured in the same
   * texel-sample space as the bake; never-rayed triangles fall back
   * to the geometric occlusion fraction.
   */
  firstHitCounts?: readonly number[] | null
  throughCounts?: readonly number[] | null
  receiver: ReceiverSurfaceStats
  /** Packed kernel receiver triangles (stride 25) for surface-distance height. */
  receiverTriangles: readonly number[]
  /**
   * Per-receiver-triangle page texel area (page world area / mapped
   * texels), parallel to receiverTriangles (8ya.4 expanded receivers):
   * height/sub-texel thresholds use the density of the page actually
   * under each component, not a pool over mixed-density pages.
   */
  receiverTriTexelAreas?: readonly number[]
  mappedTexels: number
  projectionDistance: number
  viewState?: PartViewState
  /** Rigid-rest forbids every source removal regardless of coverage. */
  removalsDisabled?: boolean
}): NormalBakeEligibilityReport {
  const { receiver } = args
  const avgTexelArea = args.mappedTexels > 0 && receiver.worldArea > 0
    ? receiver.worldArea / args.mappedTexels
    : Number.POSITIVE_INFINITY
  const normal = receiver.normal
  const dominantAxis = Math.abs(normal.x) >= Math.abs(normal.y) && Math.abs(normal.x) >= Math.abs(normal.z)
    ? 'x'
    : Math.abs(normal.y) >= Math.abs(normal.z) ? 'y' : 'z'
  // Height above the receiver *surface* (hdf): the signed distance to
  // the centroid plane mis-flags shallow detail on curved receivers
  // (a flush ridge on the crown of an arched hull reads as tall). Use
  // the minimum distance to any receiver triangle instead; the plane
  // value remains only as a no-triangle fallback.
  const receiverTriBounds: number[] = []
  {
    const triCount = Math.floor(args.receiverTriangles.length / 25)
    for (let t = 0; t < triCount; t += 1) {
      const b = t * 25
      receiverTriBounds.push(
        Math.min(args.receiverTriangles[b]!, args.receiverTriangles[b + 3]!, args.receiverTriangles[b + 6]!),
        Math.min(args.receiverTriangles[b + 1]!, args.receiverTriangles[b + 4]!, args.receiverTriangles[b + 7]!),
        Math.min(args.receiverTriangles[b + 2]!, args.receiverTriangles[b + 5]!, args.receiverTriangles[b + 8]!),
        Math.max(args.receiverTriangles[b]!, args.receiverTriangles[b + 3]!, args.receiverTriangles[b + 6]!),
        Math.max(args.receiverTriangles[b + 1]!, args.receiverTriangles[b + 4]!, args.receiverTriangles[b + 7]!),
        Math.max(args.receiverTriangles[b + 2]!, args.receiverTriangles[b + 5]!, args.receiverTriangles[b + 8]!),
      )
    }
  }
  const surfaceDistSqCache = new Map<string, number>()
  const surfaceHeight = (x: number, y: number, z: number): number => {
    if (receiverTriBounds.length === 0) {
      return Math.abs(
        (x - receiver.centroid.x) * normal.x
        + (y - receiver.centroid.y) * normal.y
        + (z - receiver.centroid.z) * normal.z,
      )
    }
    const key = `${x}|${y}|${z}`
    let cached = surfaceDistSqCache.get(key)
    if (cached === undefined) {
      cached = receiverSurfaceDistanceSq(args.receiverTriangles, receiverTriBounds, x, y, z)
      surfaceDistSqCache.set(key, cached)
    }
    return Math.sqrt(cached)
  }
  // Visible-surface classification (8ya.4): a meaningful triangle is
  // visible when its corner-averaged normal faces the receiver normal
  // at the closest receiver-surface point beyond the facing threshold
  // AND at least part of it is not occluded by another outward-facing
  // source triangle along the receiver normal (stacked scatter layers:
  // the kernel's first-hit semantics make only the top layer part of
  // the visible footprint). Hidden back-facing/contact underside,
  // edge-on, and fully occluded triangles are excluded from coverage
  // denominators (height/silhouette/bounds checks below still use
  // every meaningful triangle).
  const normalOfCache = new Map<number, { x: number; y: number; z: number } | null>()
  const normalOf = (index: number): { x: number; y: number; z: number } | null => {
    const cached = normalOfCache.get(index)
    if (cached !== undefined) return cached
    const base = index * 9
    let snx = args.sourceNormals[base]! + args.sourceNormals[base + 3]! + args.sourceNormals[base + 6]!
    let sny = args.sourceNormals[base + 1]! + args.sourceNormals[base + 4]! + args.sourceNormals[base + 7]!
    let snz = args.sourceNormals[base + 2]! + args.sourceNormals[base + 5]! + args.sourceNormals[base + 8]!
    let sl = Math.hypot(snx, sny, snz)
    if (!(sl > 1e-12)) {
      const ax = args.sourcePositions[base]!, ay = args.sourcePositions[base + 1]!, az = args.sourcePositions[base + 2]!
      const bx = args.sourcePositions[base + 3]!, by = args.sourcePositions[base + 4]!, bz = args.sourcePositions[base + 5]!
      const cx = args.sourcePositions[base + 6]!, cy = args.sourcePositions[base + 7]!, cz = args.sourcePositions[base + 8]!
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
      snx = e1y * e2z - e1z * e2y; sny = e1z * e2x - e1x * e2z; snz = e1x * e2y - e1y * e2x
      sl = Math.hypot(snx, sny, snz)
    }
    const value = sl > 1e-12 ? { x: snx / sl, y: sny / sl, z: snz / sl } : null
    normalOfCache.set(index, value)
    return value
  }
  interface TriFacing {
    dot: number
    /** Receiver normal at the closest receiver point to the centroid. */
    rx: number; ry: number; rz: number
    /** That closest receiver-surface point. */
    qx: number; qy: number; qz: number
    /** Index of the closest receiver triangle (-1 when none). */
    triIndex: number
  }
  const facingCache = new Map<number, TriFacing>()
  const triFacing = (index: number): TriFacing => {
    const cached = facingCache.get(index)
    if (cached !== undefined) return cached
    const base = index * 9
    const ax = args.sourcePositions[base]!, ay = args.sourcePositions[base + 1]!, az = args.sourcePositions[base + 2]!
    const bx = args.sourcePositions[base + 3]!, by = args.sourcePositions[base + 4]!, bz = args.sourcePositions[base + 5]!
    const cx = args.sourcePositions[base + 6]!, cy = args.sourcePositions[base + 7]!, cz = args.sourcePositions[base + 8]!
    const ccx = (ax + bx + cx) / 3, ccy = (ay + by + cy) / 3, ccz = (az + bz + cz) / 3
    const surf = receiverTriBounds.length > 0
      ? closestReceiverSurface(args.receiverTriangles, receiverTriBounds, ccx, ccy, ccz)
      : null
    const rx = surf?.nx ?? normal.x, ry = surf?.ny ?? normal.y, rz = surf?.nz ?? normal.z
    // Fallback closest point: centroid projected on the average plane.
    const qx = surf?.qx ?? ccx, qy = surf?.qy ?? ccy, qz = surf?.qz ?? ccz
    const sn = normalOf(index)
    const value: TriFacing = {
      dot: sn === null ? 0 : sn.x * rx + sn.y * ry + sn.z * rz,
      rx, ry, rz, qx, qy, qz,
      triIndex: surf?.triIndex ?? -1,
    }
    facingCache.set(index, value)
    return value
  }
  const facingCos = (index: number): number => triFacing(index).dot

  // Source-triangle grid for occlusion queries (cell = projection
  // distance; triangles inserted over their AABB expanded by it,
  // mirroring the kernel index). Oversized triangles stay "large".
  const occCell = Math.max(args.projectionDistance, 1e-9)
  const occGrid = new Map<string, number[]>()
  const occLarge: number[] = []
  {
    const count = Math.floor(args.sourcePositions.length / 9)
    for (let i = 0; i < count; i += 1) {
      if (args.sourceMeta[i]?.degenerate) continue
      const b = i * 9
      const minCx = Math.floor((Math.min(args.sourcePositions[b]!, args.sourcePositions[b + 3]!, args.sourcePositions[b + 6]!) - occCell) / occCell)
      const maxCx = Math.floor((Math.max(args.sourcePositions[b]!, args.sourcePositions[b + 3]!, args.sourcePositions[b + 6]!) + occCell) / occCell)
      const minCy = Math.floor((Math.min(args.sourcePositions[b + 1]!, args.sourcePositions[b + 4]!, args.sourcePositions[b + 7]!) - occCell) / occCell)
      const maxCy = Math.floor((Math.max(args.sourcePositions[b + 1]!, args.sourcePositions[b + 4]!, args.sourcePositions[b + 7]!) + occCell) / occCell)
      const minCz = Math.floor((Math.min(args.sourcePositions[b + 2]!, args.sourcePositions[b + 5]!, args.sourcePositions[b + 8]!) - occCell) / occCell)
      const maxCz = Math.floor((Math.max(args.sourcePositions[b + 2]!, args.sourcePositions[b + 5]!, args.sourcePositions[b + 8]!) + occCell) / occCell)
      const cells = (maxCx - minCx + 1) * (maxCy - minCy + 1) * (maxCz - minCz + 1)
      if (!Number.isFinite(cells) || cells > 512) {
        occLarge.push(i)
        continue
      }
      for (let gx = minCx; gx <= maxCx; gx += 1) {
        for (let gy = minCy; gy <= maxCy; gy += 1) {
          for (let gz = minCz; gz <= maxCz; gz += 1) {
            const key = `${gx},${gy},${gz}`
            let bucket = occGrid.get(key)
            if (bucket === undefined) {
              bucket = []
              occGrid.set(key, bucket)
            }
            bucket.push(i)
          }
        }
      }
    }
  }
  /**
   * Unoccluded fraction of a facing source triangle (8ya.4): sampled
   * at the centroid and three near-corner points; a sample is occluded
   * when another outward-facing source triangle intersects the segment
   * from the sample toward the receiver surface along the receiver
   * normal (the kernel's first-hit order). 0 = fully hidden.
   */
  const OCC_SAMPLES: ReadonlyArray<readonly [number, number, number]> = [
    [1 / 3, 1 / 3, 1 / 3],
    [0.6, 0.2, 0.2],
    [0.2, 0.6, 0.2],
    [0.2, 0.2, 0.6],
  ]
  /**
   * Sub-texel projected-sliver test (8ya.4 follow-up): a facing
   * triangle whose projected area (area x facing) is below a quarter
   * of the local page texel cannot be represented by texel samples
   * at this page density (near-vertical stud walls seen edge-on
   * along the receiver normal); it is hidden, not missing. Height/
   * silhouette/bounds still examine it.
   */
  const isSubTexelSliver = (index: number): boolean => {
    const areas = args.receiverTriTexelAreas
    if (areas === undefined || areas.length === 0) return false
    const f = triFacing(index)
    if (f.dot <= ELIGIBILITY_VISIBLE_DOT_MIN) return false
    const surfPageArea = areas[f.triIndex]
    if (surfPageArea === undefined || !Number.isFinite(surfPageArea) || surfPageArea <= 0) return false
    const area = args.sourceMeta[index]?.area ?? 0
    return area * f.dot < 0.25 * surfPageArea
  }
  const geometricVisibleFractionOf = (index: number): number => {
    const f = triFacing(index)
    if (f.dot <= ELIGIBILITY_VISIBLE_DOT_MIN) return 0
    if (isSubTexelSliver(index)) return 0
    const base = index * 9
    const ax = args.sourcePositions[base]!, ay = args.sourcePositions[base + 1]!, az = args.sourcePositions[base + 2]!
    const bx = args.sourcePositions[base + 3]!, by = args.sourcePositions[base + 4]!, bz = args.sourcePositions[base + 5]!
    const cx = args.sourcePositions[base + 6]!, cy = args.sourcePositions[base + 7]!, cz = args.sourcePositions[base + 8]!
    let clear = 0
    for (const [w0, w1, w2] of OCC_SAMPLES) {
      const sx = w0 * ax + w1 * bx + w2 * cx
      const sy = w0 * ay + w1 * by + w2 * cy
      const sz = w0 * az + w1 * bz + w2 * cz
      const t0 = (sx - f.qx) * f.rx + (sy - f.qy) * f.ry + (sz - f.qz) * f.rz
      if (!(t0 > 1e-4)) {
        clear += 1
        continue
      }
      const ex = sx - f.rx * t0, ey = sy - f.ry * t0, ez = sz - f.rz * t0
      const minGx = Math.floor(Math.min(sx, ex) / occCell)
      const maxGx = Math.floor(Math.max(sx, ex) / occCell)
      const minGy = Math.floor(Math.min(sy, ey) / occCell)
      const maxGy = Math.floor(Math.max(sy, ey) / occCell)
      const minGz = Math.floor(Math.min(sz, ez) / occCell)
      const maxGz = Math.floor(Math.max(sz, ez) / occCell)
      const eps = Math.min(1e-4, t0 * 0.01)
      let occluded = false
      const consider = (j: number): void => {
        if (occluded || j === index) return
        const on = normalOf(j)
        if (on === null || on.x * f.rx + on.y * f.ry + on.z * f.rz <= ELIGIBILITY_VISIBLE_DOT_MIN) return
        const jb = j * 9
        const t = rayTriangleT(
          sx, sy, sz, -f.rx, -f.ry, -f.rz,
          args.sourcePositions[jb]!, args.sourcePositions[jb + 1]!, args.sourcePositions[jb + 2]!,
          args.sourcePositions[jb + 3]!, args.sourcePositions[jb + 4]!, args.sourcePositions[jb + 5]!,
          args.sourcePositions[jb + 6]!, args.sourcePositions[jb + 7]!, args.sourcePositions[jb + 8]!,
        )
        if (t !== null && t > eps && t < t0 - eps) occluded = true
      }
      for (let gx = minGx; gx <= maxGx && !occluded; gx += 1) {
        for (let gy = minGy; gy <= maxGy && !occluded; gy += 1) {
          for (let gz = minGz; gz <= maxGz && !occluded; gz += 1) {
            const bucket = occGrid.get(`${gx},${gy},${gz}`)
            if (bucket !== undefined) {
              for (const j of bucket) consider(j)
            }
          }
        }
      }
      for (const j of occLarge) consider(j)
      if (!occluded) clear += 1
    }
    return clear / OCC_SAMPLES.length
  }
  /**
   * Visible fraction (8ya.4 follow-up): when the kernel sampled this
   * triangle (through > 0), visibility is measured in texel-sample
   * space (first/through); a triangle visible only in a sub-texel
   * sliver between samples therefore does not inflate the
   * denominator with relief the bake cannot represent. Triangles no
   * receiver ray ever reached (outside mapped coverage) keep the
   * geometric fraction and count as uncovered.
   */
  const visibleFractionOf = (index: number): number => {
    if (isSubTexelSliver(index)) return 0
    if (args.throughCounts != null && args.firstHitCounts != null) {
      const through = args.throughCounts[index] ?? 0
      if (through > 0) {
        if (triFacing(index).dot <= ELIGIBILITY_VISIBLE_DOT_MIN) return 0
        return (args.firstHitCounts[index] ?? 0) / through
      }
    }
    return geometricVisibleFractionOf(index)
  }
  const linked = linkedNodeIds(args.document)
  const isBlockedLineage = (partId: string, set: ReadonlySet<string>): boolean => {
    if (set.has(partId)) return true
    const part = args.document.parts.find((p) => p.id === partId)
    return part !== undefined && ancestorGroupIds(args.document, part).some((id) => set.has(id))
  }

  const parts: NormalBakePartEligibility[] = []
  for (const partId of args.sourcePartIds) {
    const partReasons: NormalBakeRemovalReason[] = []
    if (args.viewState !== undefined) {
      if (args.viewState.lockedPartIds.has(partId)) partReasons.push('locked')
      if (args.viewState.hiddenPartIds.has(partId)) partReasons.push('hidden')
    }
    if (isBlockedLineage(partId, args.keyed)) partReasons.push('keyed')
    if (isBlockedLineage(partId, linked)) partReasons.push('linked')
    if (args.removalsDisabled === true) partReasons.push('pose-policy')

    const byComponent = new Map<number, Array<{ index: number; meta: SourceTriangleMeta }>>()
    args.sourceMeta.forEach((meta, index) => {
      if (meta.partId !== partId) return
      const list = byComponent.get(meta.componentIndex) ?? []
      list.push({ index, meta })
      byComponent.set(meta.componentIndex, list)
    })

    let triangles = 0
    let visibleTriangles = 0
    let hiddenTriangles = 0
    let coveredTriangles = 0
    let visibleProjectedArea = 0
    let coveredProjectedArea = 0
    let ineligibleComponentCount = 0
    const ineligibleReasonCounts: Partial<Record<NormalBakeRemovalReason, number>> = {}
    const allComponentReasons = new Set<NormalBakeRemovalReason>()
    const components: NormalBakeComponentEligibility[] = []
    let meaningfulComponents = 0

    for (const [componentIndex, entries] of [...byComponent.entries()].sort((a, b) => a[0] - b[0])) {
      const usable = entries.filter((entry) => !entry.meta.degenerate)
      if (usable.length === 0) continue
      meaningfulComponents += 1
      // Visible-surface split (8ya.4): coverage is measured over the
      // visible outward-facing, unoccluded triangles only; hidden
      // (back-facing/edge-on/fully occluded) triangles are reported
      // but never penalize coverage.
      const facingEntries = usable.filter(
        (entry) => facingCos(entry.index) > ELIGIBILITY_VISIBLE_DOT_MIN,
      )
      const visibleWithFraction = facingEntries
        .map((entry) => ({ entry, fraction: visibleFractionOf(entry.index) }))
        .filter((item) => item.fraction > 0)
      const visible = visibleWithFraction.map((item) => item.entry)
      // A component whose triangles all face the receiver but are
      // fully occluded by other source surface has no visible
      // footprint: it does not block on missing-projection (height /
      // silhouette / bounds below still apply). A component with no
      // receiver-facing triangles at all (backface-only) retains.
      const fullyOccluded = facingEntries.length > 0 && visible.length === 0
      const covered = args.used === null
        ? 0
        : visible.filter((entry) => args.used!.has(entry.index)).length
      const ambiguous = args.ambiguous === null
        ? 0
        : visible.filter((entry) => args.ambiguous!.has(entry.index)).length
      // Projected-area-weighted coverage (8ya.4): weight each visible
      // triangle by area foreshortened along the receiver normal and
      // by its unoccluded fraction.
      const weightOf = (entry: { index: number; meta: SourceTriangleMeta }, fraction: number): number =>
        entry.meta.area * Math.max(0, facingCos(entry.index)) * fraction
      const visibleProjArea = visibleWithFraction.reduce(
        (sum, item) => sum + weightOf(item.entry, item.fraction),
        0,
      )
      const coveredProjArea = args.used === null
        ? 0
        : visibleWithFraction.reduce(
            (sum, item) => sum + (args.used!.has(item.entry.index) ? weightOf(item.entry, item.fraction) : 0),
            0,
          )
      const ambiguousProjArea = args.ambiguous === null
        ? 0
        : visibleWithFraction.reduce(
            (sum, item) => sum + (args.ambiguous!.has(item.entry.index) ? weightOf(item.entry, item.fraction) : 0),
            0,
          )
      const coverageRatio = visibleProjArea > 0 ? coveredProjArea / visibleProjArea : 0
      triangles += usable.length
      visibleTriangles += visible.length
      hiddenTriangles += usable.length - visible.length
      coveredTriangles += covered
      visibleProjectedArea += visibleProjArea
      coveredProjectedArea += coveredProjArea

      // Component world bounds, area and height above the receiver plane.
      // Bounds/height use every meaningful triangle; area/sub-texel
      // accounting uses the visible surface only.
      let minX = Infinity, minY = Infinity, minZ = Infinity
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
      let area = 0
      const visibleAreas: number[] = []
      let maxHeight = -Infinity
      const fractionByIndex = new Map(visibleWithFraction.map((item) => [item.entry.index, item.fraction] as const))
      for (const entry of usable) {
        const fraction = fractionByIndex.get(entry.index)
        if (fraction !== undefined) {
          area += entry.meta.area * fraction
          visibleAreas.push(entry.meta.area)
        }
        const base = entry.index * 9
        for (let corner = 0; corner < 3; corner += 1) {
          const o = base + corner * 3
          const x = args.sourcePositions[o]!, y = args.sourcePositions[o + 1]!, z = args.sourcePositions[o + 2]!
          if (x < minX) minX = x
          if (y < minY) minY = y
          if (z < minZ) minZ = z
          if (x > maxX) maxX = x
          if (y > maxY) maxY = y
          if (z > maxZ) maxZ = z
          const h = surfaceHeight(x, y, z)
          if (h > maxHeight) maxHeight = h
        }
      }

      // Local texel density (8ya.4 follow-up): thresholds use the
      // page actually under this component (nearest receiver tri to
      // the component bounds centre), falling back to the pooled
      // average when no per-page data exists. Pooling over
      // mixed-density pages would let dense zero-hit pages shrink
      // the height limit for hull-supported detail.
      let localTexelArea = avgTexelArea
      if (args.receiverTriTexelAreas !== undefined && receiverTriBounds.length > 0) {
        const surf = closestReceiverSurface(
          args.receiverTriangles,
          receiverTriBounds,
          (minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2,
        )
        const pageArea = surf !== null ? args.receiverTriTexelAreas[surf.triIndex] : undefined
        if (pageArea !== undefined && Number.isFinite(pageArea) && pageArea > 0) {
          localTexelArea = pageArea
        }
      }
      const localTexelSize = Number.isFinite(localTexelArea) ? Math.sqrt(localTexelArea) : 0
      const localHeightLimit = Math.max(
        ELIGIBILITY_HEIGHT_PROJECTION_FACTOR * args.projectionDistance,
        ELIGIBILITY_HEIGHT_TEXEL_FACTOR * localTexelSize,
      )
      const subTexelTriangles = visibleAreas.filter(
        (triArea) => triArea < 0.25 * localTexelArea,
      ).length

      const reasons: NormalBakeRemovalReason[] = []
      if (
        !fullyOccluded &&
        (args.used === null ||
          visibleProjArea === 0 ||
          coverageRatio < ELIGIBILITY_MIN_COVERAGE)
      ) {
        reasons.push('missing-projection')
      }
      if (visibleProjArea > 0 && ambiguousProjArea / visibleProjArea > ELIGIBILITY_MAX_AMBIGUOUS_RATIO) {
        reasons.push('ambiguous-projection')
      }
      if (!fullyOccluded && area < 0.5 * localTexelArea && coverageRatio < ELIGIBILITY_MIN_COVERAGE) {
        reasons.push('sub-texel-projection')
      }
      const d = args.projectionDistance
      const disjoint =
        maxX < receiver.min.x - d || minX > receiver.max.x + d ||
        maxY < receiver.min.y - d || minY > receiver.max.y + d ||
        maxZ < receiver.min.z - d || minZ > receiver.max.z + d
      if (disjoint) {
        reasons.push('out-of-range')
      } else {
        const lo = { x: minX, y: minY, z: minZ }
        const hi = { x: maxX, y: maxY, z: maxZ }
        let silhouette = false
        for (const axis of ['x', 'y', 'z'] as const) {
          if (axis === dominantAxis) continue
          if (lo[axis] < receiver.min[axis] - 0.25 * d || hi[axis] > receiver.max[axis] + 0.25 * d) {
            silhouette = true
          }
        }
        if (silhouette && maxHeight > 2 * localTexelSize) {
          reasons.push('silhouette-forming')
        }
      }
      if (maxHeight > localHeightLimit) {
        reasons.push('substantial-height')
      }

      if (reasons.length > 0) {
        ineligibleComponentCount += 1
        for (const reason of reasons) {
          ineligibleReasonCounts[reason] = (ineligibleReasonCounts[reason] ?? 0) + 1
        }
      }
      for (const reason of reasons) allComponentReasons.add(reason)
      if (components.length < MAX_ELIGIBILITY_COMPONENTS_LISTED) {
        components.push({
          componentIndex,
          triangles: usable.length,
          visibleTriangles: visible.length,
          hiddenTriangles: usable.length - visible.length,
          coveredTriangles: covered,
          coverageRatio,
          ambiguousTriangles: ambiguous,
          subTexelTriangles,
          eligible: reasons.length === 0,
          reasons,
        })
      }
    }

    if (meaningfulComponents === 0) partReasons.push('missing-projection')
    const allReasons = [...new Set([...partReasons, ...allComponentReasons])]
    const eligible = partReasons.length === 0 && ineligibleComponentCount === 0
    parts.push({
      partId,
      eligible,
      reasons: eligible ? [] : allReasons.length > 0 ? allReasons : ['missing-projection'],
      triangles,
      visibleTriangles,
      hiddenTriangles,
      coveredTriangles,
      coverageRatio: visibleProjectedArea > 0 ? coveredProjectedArea / visibleProjectedArea : 0,
      visibleProjectedArea,
      coveredProjectedArea,
      componentCount: meaningfulComponents,
      ineligibleComponentCount,
      ineligibleReasonCounts,
      components,
      componentsTruncated: meaningfulComponents > components.length,
    })
  }

  return {
    parts,
    eligibleRemovalPartIds: parts.filter((p) => p.eligible).map((p) => p.partId),
    retainedPartIds: parts.filter((p) => !p.eligible).map((p) => p.partId),
  }
}

function worldTrianglesForPart(
  document: ProjectDocument,
  part: PartRecord,
): { positions: Float32Array; normals: Float32Array } | null {
  const derived = derivePartGeometry(part, document.materials)
  if (derived.triangles.length === 0) return null
  const world = createPartWorldMatrix(part, document)
  const normalMatrix = restTransformNormalMatrix(world)
  const positions = new Float32Array(derived.triangles.length * 9)
  const normals = new Float32Array(derived.triangles.length * 9)
  const v = new THREE.Vector3()
  derived.triangles.forEach((triangle, index) => {
    triangle.positions.forEach((position, corner) => {
      v.set(position.x, position.y, position.z).applyMatrix4(world)
      positions.set([v.x, v.y, v.z], index * 9 + corner * 3)
      const n = triangle.cornerNormals[corner]
      v.set(n.x, n.y, n.z).applyMatrix3(normalMatrix)
      const len = v.length()
      if (len > 1e-12) v.divideScalar(len)
      normals.set([v.x, v.y, v.z], index * 9 + corner * 3)
    })
  })
  return { positions, normals }
}

function receiverTrianglesForPage(
  document: ProjectDocument,
  page: TextureRecord,
  faces: Array<{ part: PartRecord; face: Face }>,
  worldByPart: Map<string, THREE.Matrix4>,
  normalByPart: Map<string, THREE.Matrix3>,
): Float32Array {
  const packed: number[] = []
  const v = new THREE.Vector3()
  for (const { part, face } of faces) {
    const derived = derivePartGeometry(part, document.materials)
    const world = worldByPart.get(part.id)!
    const normalMatrix = normalByPart.get(part.id)!
    const faceOrdinal = faces.findIndex((entry) => entry.face.id === face.id)
    for (const triangle of derived.triangles) {
      if (triangle.faceId !== face.id) continue
      for (const position of triangle.positions) {
        v.set(position.x, position.y, position.z).applyMatrix4(world)
        packed.push(v.x, v.y, v.z)
      }
      for (const normal of triangle.cornerNormals) {
        v.set(normal.x, normal.y, normal.z).applyMatrix3(normalMatrix)
        const len = v.length()
        if (len > 1e-12) v.divideScalar(len)
        packed.push(v.x, v.y, v.z)
      }
      for (const uv of triangle.imageUvs ?? []) {
        packed.push(uv.u, uv.v)
      }
      packed.push(faceOrdinal)
    }
  }
  void page
  return new Float32Array(packed)
}

interface FaceRemap {
  textureId: string
  uvs?: Array<{ u: number; v: number }>
  slot?: number
}

/** Remap receiver face bindings/UVs only; geometry and all other fields stay. */
function remapReceiverFaces(
  document: ProjectDocument,
  remaps: ReadonlyMap<string, FaceRemap>,
): ProjectDocument {
  let changed = false
  const parts = document.parts.map((part) => {
    let partChanged = false
    const faces = part.mesh.faces.map((face) => {
      const remap = remaps.get(face.id)
      if (remap === undefined) return face
      partChanged = true
      return {
        ...face,
        textureId: remap.textureId,
        ...(remap.uvs === undefined ? {} : { uvs: remap.uvs }),
        ...(remap.slot === undefined ? {} : { slot: remap.slot }),
      } as Face
    })
    if (!partChanged) return part
    changed = true
    return { ...part, mesh: { ...part.mesh, faces } }
  })
  return changed ? { ...document, parts } : document
}

function uvPolygonAreaPx(
  uvs: ReadonlyArray<{ u: number; v: number }>,
  width: number,
  height: number,
): number {
  let sum = 0
  for (let i = 0; i < uvs.length; i += 1) {
    const a = uvs[i]!
    const b = uvs[(i + 1) % uvs.length]!
    sum += a.u * width * (b.v * height) - b.u * width * (a.v * height)
  }
  return Math.abs(sum) / 2
}

interface IsolatedSheetResult {
  texture: TextureRecord
  remaps: Map<string, FaceRemap>
  texelDensityRatio: number
}

/**
 * Isolated padded islands (8ya.3) for incompatible receivers: every face
 * gets its own shelf-packed island on one fresh sheet. Colour is
 * reprojected 1:1 from the source page (edge replication into the
 * gutter), so each face keeps its exact sampled pixels and texel
 * density; the caller rejects density ratios outside [0.5, 2].
 */
function buildIsolatedSheet(args: {
  document: ProjectDocument
  sourceTexture: TextureRecord
  faces: Array<{ part: PartRecord; face: Face }>
  gutter: number
  maxPixels: number
}): IsolatedSheetResult | { error: string } {
  const { sourceTexture } = args
  const sheetGutter = Math.max(2, args.gutter)
  interface Island {
    faceId: string
    partId: string
    rect: { x: number; y: number; width: number; height: number }
    paddedWidth: number
    paddedHeight: number
    stableIndex: number
  }
  const islands: Island[] = []
  for (const { part, face } of args.faces) {
    if (face.textureId === null || face.uvs === null) {
      return { error: `Normal bake isolated island face "${face.id}" on "${part.name}" is not UV-mapped` }
    }
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity
    for (const uv of face.uvs) {
      minU = Math.min(minU, uv.u); maxU = Math.max(maxU, uv.u)
      minV = Math.min(minV, uv.v); maxV = Math.max(maxV, uv.v)
    }
    const x0 = Math.max(0, Math.floor(minU * sourceTexture.width))
    const y0 = Math.max(0, Math.floor(minV * sourceTexture.height))
    const x1 = Math.min(sourceTexture.width, Math.ceil(maxU * sourceTexture.width))
    const y1 = Math.min(sourceTexture.height, Math.ceil(maxV * sourceTexture.height))
    if (!(x1 > x0) || !(y1 > y0)) {
      return { error: `Normal bake isolated island for face "${face.id}" on "${part.name}" has an empty UV footprint on page "${sourceTexture.id}"` }
    }
    islands.push({
      faceId: face.id,
      partId: part.id,
      rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
      paddedWidth: (x1 - x0) + sheetGutter * 2,
      paddedHeight: (y1 - y0) + sheetGutter * 2,
      stableIndex: islands.length,
    })
  }
  const layout = planShelfPackLayout(islands, {
    maxAxis: 4096,
    maxPixels: args.maxPixels,
  })
  if (layout === null) {
    return { error: `Normal bake isolated islands for page "${sourceTexture.id}" exceed the sheet budget (${args.maxPixels} texels). Split the bake into smaller runs` }
  }
  const pixels = new Uint8Array(layout.width * layout.height * 4)
  const remaps = new Map<string, FaceRemap>()
  let areaBefore = 0
  let areaAfter = 0
  const placementByFace = new Map(layout.placements.map((p) => [p.region.faceId, p] as const))
  islands.forEach((island, islandIndex) => {
    const placed = placementByFace.get(island.faceId)!
    const { rect } = island
    for (let ly = -sheetGutter; ly < rect.height + sheetGutter; ly += 1) {
      const relY = Math.max(0, Math.min(rect.height - 1, ly))
      const srcY = Math.max(0, Math.min(sourceTexture.height - 1, rect.y + relY))
      const dstY = placed.y + sheetGutter + ly
      for (let lx = -sheetGutter; lx < rect.width + sheetGutter; lx += 1) {
        const relX = Math.max(0, Math.min(rect.width - 1, lx))
        const srcX = Math.max(0, Math.min(sourceTexture.width - 1, rect.x + relX))
        const so = (srcY * sourceTexture.width + srcX) * 4
        const doff = (dstY * layout.width + placed.x + sheetGutter + lx) * 4
        pixels[doff] = sourceTexture.pixels[so]!
        pixels[doff + 1] = sourceTexture.pixels[so + 1]!
        pixels[doff + 2] = sourceTexture.pixels[so + 2]!
        pixels[doff + 3] = sourceTexture.pixels[so + 3]!
      }
    }
    const entry = args.faces.find((f) => f.face.id === island.faceId)!
    const uvs = (entry.face as { uvs: Array<{ u: number; v: number }> }).uvs.map((uv) => ({
      u: (placed.x + sheetGutter + (uv.u * sourceTexture.width - rect.x)) / layout.width,
      v: (placed.y + sheetGutter + (uv.v * sourceTexture.height - rect.y)) / layout.height,
    }))
    remaps.set(island.faceId, { textureId: '', uvs, slot: islandIndex })
    areaBefore += uvPolygonAreaPx((entry.face as { uvs: Array<{ u: number; v: number }> }).uvs, sourceTexture.width, sourceTexture.height)
    areaAfter += uvPolygonAreaPx(uvs, layout.width, layout.height)
  })
  const sheetId = claimTextureId(args.document, `${sourceTexture.id}-bake-islands`)
  for (const remap of remaps.values()) remap.textureId = sheetId
  return {
    texture: {
      id: sheetId,
      ownerPartId: islands[0]!.partId,
      width: layout.width,
      height: layout.height,
      pixels,
      kind: 'imported',
      source: {
        name: 'Normal bake isolated islands',
        uri: null,
        mimeType: 'image/png',
        width: layout.width,
        height: layout.height,
        wrap: 'clamp',
      },
    },
    remaps,
    texelDensityRatio: areaBefore > 0 ? Math.sqrt(areaAfter / areaBefore) : 1,
  }
}

function encodeNormalPng(pixels: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 3)
  for (let s = 0, t = 0; t < data.length; ) {
    data[t++] = pixels[s++]!
    data[t++] = pixels[s++]!
    data[t++] = pixels[s++]!
    s += 1
  }
  return encodePng({ width, height, data, channels: 3, depth: 8 })
}

/**
 * Prepare a normal-bake candidate against the immutable snapshot:
 * validate selection atomically, pack world geometry, run the bounded
 * worker, and fold the result into a candidate document with only the
 * affected pages' normal layers changed. The input document is never
 * mutated; nothing is committed here.
 */
export async function prepareNormalBakeCandidate(
  input: NormalBakeCandidateInput,
): Promise<NormalBakeCandidateResult> {
  let limits: NormalBakeLimits
  try {
    limits = resolveNormalBakeLimits(input.limits)
  } catch (error) {
    return reject('invalid-input', error instanceof Error ? error.message : String(error))
  }
  if (input.signal?.aborted) {
    return reject('cancelled', 'Normal bake was cancelled')
  }

  const selection = resolveSelection(input, limits)
  if (!('sourceParts' in selection)) return selection
  const { document } = input

  const supersample = input.supersample ?? 2
  const gutter = input.gutter ?? 2
  if (!Number.isSafeInteger(supersample) || supersample < 1 || supersample > 4) {
    return reject('invalid-input', `Normal bake supersample must be an integer in [1, 4], received ${supersample}`)
  }
  if (!Number.isSafeInteger(gutter) || gutter < 0 || gutter > 16) {
    return reject('invalid-input', `Normal bake gutter must be an integer in [0, 16], received ${gutter}`)
  }

  // Source world triangles (bounded by face counts before packing).
  const sourceChunks: Array<{ positions: Float32Array; normals: Float32Array }> = []
  let sourceTriangleUpper = 0
  for (const part of selection.sourceParts) {
    for (const face of part.mesh.faces) {
      sourceTriangleUpper += Math.max(0, face.vertexIds.length - 2)
    }
  }
  if (sourceTriangleUpper > limits.maxSourceTriangles) {
    return reject(
      'budget-exceeded',
      `Normal bake source upper bound is ${sourceTriangleUpper} triangles; the limit is ${limits.maxSourceTriangles}. Split the bake into smaller runs`,
    )
  }
  const sourceMetaDraft: Array<{ partId: string; faceId: string; componentIndex: number }> = []
  for (const part of selection.sourceParts) {
    const world = worldTrianglesForPart(document, part)
    if (world !== null) {
      sourceChunks.push(world)
      const components = faceComponentIndexes(part)
      for (const triangle of derivePartGeometry(part, document.materials).triangles) {
        sourceMetaDraft.push({
          partId: part.id,
          faceId: triangle.faceId,
          componentIndex: components.get(triangle.faceId) ?? 0,
        })
      }
    }
  }
  const sourceTriangles = sourceChunks.reduce((sum, chunk) => sum + chunk.positions.length / 9, 0)
  if (sourceTriangles === 0) {
    return reject('invalid-input', 'Normal bake source parts contain no triangles')
  }
  const sourcePositions = new Float32Array(sourceTriangles * 9)
  const sourceNormals = new Float32Array(sourceTriangles * 9)
  let offset = 0
  for (const chunk of sourceChunks) {
    sourcePositions.set(chunk.positions, offset)
    sourceNormals.set(chunk.normals, offset)
    offset += chunk.positions.length
  }

  // ---- Page plans (8ya.3): reuse isolated pages, copy shared pages. ----
  interface PagePlan {
    sourceTextureId: string
    targetTextureId: string
    strategy: NormalBakePageStrategy
    width: number
    height: number
    texelDensityRatio: number | null
  }
  const receiverFaceIdSet = new Set(selection.receiverFaces.map((e) => e.face.id))
  let workingDocument = document
  const plans: PagePlan[] = []
  const copyRemaps = new Map<string, FaceRemap>()
  const copiedTextures: TextureRecord[] = []
  for (const texture of selection.pages.values()) {
    const sharers = selection.sharersByPage.get(texture.id) ?? []
    if (sharers.length === 0) {
      plans.push({
        sourceTextureId: texture.id, targetTextureId: texture.id,
        strategy: 'reuse', width: texture.width, height: texture.height,
        texelDensityRatio: null,
      })
      continue
    }
    const firstReceiver = selection.receiverFaces.find((e) => e.face.textureId === texture.id)
    const cloneId = claimTextureId(document, `${texture.id}-bake-copy`)
    copiedTextures.push({
      ...texture,
      id: cloneId,
      ownerPartId: firstReceiver?.part.id ?? texture.ownerPartId,
      pixels: texture.pixels.slice(),
      ...(texture.normalMap === undefined
        ? {}
        : { normalMap: cloneTextureNormalMap(texture.normalMap) }),
      ...(texture.source === undefined ? {} : { source: { ...texture.source } }),
      layout: undefined,
    })
    for (const entry of selection.receiverFaces) {
      if (entry.face.textureId === texture.id) {
        copyRemaps.set(entry.face.id, { textureId: cloneId })
      }
    }
    plans.push({
      sourceTextureId: texture.id, targetTextureId: cloneId,
      strategy: 'copy-page', width: texture.width, height: texture.height,
      texelDensityRatio: 1,
    })
  }
  if (copiedTextures.length > 0) {
    workingDocument = remapReceiverFaces(document, copyRemaps)
    workingDocument = {
      ...workingDocument,
      textures: [...workingDocument.textures, ...copiedTextures],
    }
  }

  const buildKernelPages = (
    doc: ProjectDocument,
  ): { pages: NormalBakeKernelRequest['pages'] } | NormalBakeCandidateResult => {
    const worldByPart = new Map<string, THREE.Matrix4>()
    const normalByPart = new Map<string, THREE.Matrix3>()
    const entries: Array<{ part: PartRecord; face: Face }> = []
    for (const part of doc.parts) {
      for (const face of part.mesh.faces) {
        if (receiverFaceIdSet.has(face.id)) entries.push({ part, face })
      }
    }
    for (const { part } of entries) {
      if (!worldByPart.has(part.id)) {
        const world = createPartWorldMatrix(part, doc)
        worldByPart.set(part.id, world)
        normalByPart.set(part.id, restTransformNormalMatrix(world))
      }
    }
    const pages: NormalBakeKernelRequest['pages'] = []
    for (const plan of plans) {
      const texture = doc.textures.find((t) => t.id === plan.targetTextureId)
      if (texture === undefined) {
        return reject('invalid-input', `Normal bake target page "${plan.targetTextureId}" does not exist`)
      }
      const faces = entries.filter((entry) => entry.face.textureId === plan.targetTextureId)
      const triangles = receiverTrianglesForPage(doc, texture, faces, worldByPart, normalByPart)
      if (triangles.length === 0) {
        return reject(
          'unsupported',
          `Normal bake receiver page "${plan.targetTextureId}" produced no triangles (degenerate geometry)`,
        )
      }
      pages.push({ textureId: plan.targetTextureId, width: plan.width, height: plan.height, triangles })
    }
    return { pages }
  }

  const runBake = input.runBake ?? runNormalBake
  const runKernel = async (
    pages: NormalBakeKernelRequest['pages'],
  ): Promise<NormalBakeKernelResult> => {
    const request: NormalBakeKernelRequest = {
      type: 'geometry-normal-bake',
      requestId: nextCandidateId,
      projectionDistance: input.projectionDistance,
      supersample,
      gutter,
      // Slice per run: the worker transfer detaches transferred buffers,
      // and the caller still needs its page/source arrays afterwards
      // (receiver surface stats for eligibility, plus a possible retry).
      sourcePositions: sourcePositions.slice(),
      sourceNormals: sourceNormals.slice(),
      pages: pages.map((page) => ({ ...page, triangles: page.triangles.slice() })),
      reportSourceUsage: true,
    }
    const estimateError = estimateNormalBakeWork(request, limits)
    if (estimateError !== null) {
      const code: NormalBakeErrorCode =
        estimateError.includes('limit is') || estimateError.includes('limit')
          ? 'budget-exceeded'
          : 'invalid-input'
      return { ok: false, code, message: estimateError }
    }
    if (input.signal?.aborted) {
      return { ok: false, code: 'cancelled', message: 'Normal bake was cancelled' }
    }
    const handle = runBake(request, {
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      limits,
      workerFactory: input.workerFactory,
    })
    return handle.promise
  }

  const firstBuilt = buildKernelPages(workingDocument)
  if (!('pages' in firstBuilt)) return firstBuilt
  let finalPages = firstBuilt.pages
  let result = await runKernel(finalPages)
  if (input.signal?.aborted) {
    return reject('cancelled', 'Normal bake was cancelled')
  }

  // Incompatible overlap on a page: isolate that page's receivers onto
  // padded islands (8ya.3) and retry once. Equivalent overlap already
  // passed inside the kernel.
  if (!result.ok && result.code === 'conflict' && result.pages !== undefined) {
    const conflictedIds = new Set(
      result.pages.filter((s) => s.conflictTexels > 0).map((s) => s.textureId),
    )
    if (conflictedIds.size > 0) {
      for (const plan of plans) {
        if (!conflictedIds.has(plan.targetTextureId)) continue
        const sourceTexture = selection.pages.get(plan.sourceTextureId)!
        const faces: Array<{ part: PartRecord; face: Face }> = []
        for (const part of workingDocument.parts) {
          for (const face of part.mesh.faces) {
            if (face.textureId === plan.targetTextureId && receiverFaceIdSet.has(face.id)) {
              faces.push({ part, face })
            }
          }
        }
        const sheet = buildIsolatedSheet({
          document: workingDocument,
          sourceTexture,
          faces,
          gutter,
          maxPixels: limits.maxOutputTexels,
        })
        if ('error' in sheet) {
          return reject('budget-exceeded', sheet.error)
        }
        if (sheet.texelDensityRatio < 0.5 || sheet.texelDensityRatio > 2) {
          return reject(
            'unsupported',
            `Normal bake isolated islands for page "${plan.sourceTextureId}" would change texel density by ${sheet.texelDensityRatio.toFixed(2)}x; refusing to resample the receiver paint`,
          )
        }
        workingDocument = remapReceiverFaces(workingDocument, sheet.remaps)
        workingDocument = {
          ...workingDocument,
          textures: [...workingDocument.textures, sheet.texture],
        }
        plan.targetTextureId = sheet.texture.id
        plan.strategy = 'isolated-islands'
        plan.width = sheet.texture.width
        plan.height = sheet.texture.height
        plan.texelDensityRatio = sheet.texelDensityRatio
      }
      const rebuilt = buildKernelPages(workingDocument)
      if (!('pages' in rebuilt)) return rebuilt
      finalPages = rebuilt.pages
      result = await runKernel(finalPages)
      if (input.signal?.aborted) {
        return reject('cancelled', 'Normal bake was cancelled')
      }
    }
  }
  if (!result.ok) {
    return reject(result.code, result.message)
  }

  const strength = input.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH
  let candidateDocument = workingDocument
  const planByTarget = new Map(plans.map((p) => [p.targetTextureId, p] as const))
  const pageSummaries: NormalBakePageSummary[] = []
  for (const page of result.pages) {
    const png = encodeNormalPng(page.pixels, page.width, page.height)
    try {
      candidateDocument = assignNormalMap(candidateDocument, page.textureId, png, { strength })
    } catch (error) {
      return reject('invalid-input', error instanceof Error ? error.message : String(error))
    }
    const plan = planByTarget.get(page.textureId)!
    const texture = selection.pages.get(plan.sourceTextureId)!
    pageSummaries.push({
      textureId: page.textureId,
      sourceTextureId: plan.sourceTextureId,
      strategy: plan.strategy,
      sharedWithPartIds: [...(selection.sharersByPage.get(plan.sourceTextureId) ?? [])],
      width: page.width,
      height: page.height,
      receiverTriangles: page.stats.receiverTriangles,
      mappedTexels: page.stats.mappedTexels,
      hitTexels: page.stats.hitTexels,
      missTexels: page.stats.missTexels,
      gutterTexels: page.stats.gutterTexels,
      conflictTexels: page.stats.conflictTexels,
      equivalentOverlapTexels: page.stats.equivalentOverlapTexels,
      ambiguousSamples: page.stats.ambiguousSamples,
      textureBytes: png.length,
      gpuBytes: page.width * page.height * 4,
      replacesExistingNormalLayer: texture.normalMap !== undefined,
      texelDensityRatio: plan.texelDensityRatio,
    })
  }

  // Source coverage + removal eligibility (8ya.3).
  const sourceMeta: SourceTriangleMeta[] = sourceMetaDraft.map((draft, index) => {
    const area = index * 9 + 8 < sourcePositions.length
      ? triangleAreaXZ(sourcePositions, index * 9)
      : 0
    return { ...draft, area, degenerate: !(area > 1e-12) }
  })
  const mappedTexelsTotal = pageSummaries.reduce((s, p) => s + p.mappedTexels, 0)
  const eligibility = evaluateEligibility({
    document,
    keyed: selection.keyed,
    sourcePartIds: input.sourcePartIds,
    sourceMeta,
    sourcePositions,
    sourceNormals,
    used: result.usedSourceTriangleIndices !== undefined
      ? new Set(result.usedSourceTriangleIndices)
      : null,
    ambiguous: result.ambiguousSourceTriangleIndices !== undefined
      ? new Set(result.ambiguousSourceTriangleIndices)
      : null,
    firstHitCounts: result.sourceTriangleFirstHitCounts ?? null,
    throughCounts: result.sourceTriangleThroughCounts ?? null,
    receiver: receiverSurfaceStats(finalPages),
    receiverTriangles: finalPages.flatMap((page) => [...page.triangles]),
    // Per-page local texel areas (8ya.4 follow-up): page world area
    // over the kernel's mapped texels for that page, repeated per
    // receiver triangle.
    receiverTriTexelAreas: finalPages.flatMap((page, pageIndex) => {
      let pageWorldArea = 0
      for (let b = 0; b + 8 < page.triangles.length; b += 25) {
        pageWorldArea += triangleAreaXZ(page.triangles, b)
      }
      const mapped = result.pages[pageIndex]?.stats.mappedTexels ?? 0
      const texelArea = mapped > 0 && pageWorldArea > 0
        ? pageWorldArea / mapped
        : Number.POSITIVE_INFINITY
      return Array.from(
        { length: page.triangles.length / 25 },
        () => texelArea,
      )
    }),
    mappedTexels: mappedTexelsTotal,
    projectionDistance: input.projectionDistance,
    viewState: input.viewState,
    removalsDisabled: selection.posePolicy === 'rigid-rest',
  })

  let rigidRestSnapshot: string | undefined
  if (selection.posePolicy === 'rigid-rest') {
    const before = hierarchyAndClipsSnapshot(document)
    const after = hierarchyAndClipsSnapshot(candidateDocument)
    if (after !== before) {
      return reject(
        'rig-dependency',
        'Normal bake rejected (rig-dependency): the candidate changed hierarchy or animation data. Nothing was applied.',
        ['hierarchy or clip data changed during preparation'],
      )
    }
    rigidRestSnapshot = before
  }

  const candidate: NormalBakeCandidate = {
    id: nextCandidateId++,
    baseDocument: document,
    revision: input.revision ?? null,
    generation: input.generation ?? null,
    document: candidateDocument,
    posePolicy: selection.posePolicy,
    ...(selection.rigidRest === undefined || rigidRestSnapshot === undefined
      ? {}
      : { rigidRest: { ...selection.rigidRest, hierarchyAndClips: rigidRestSnapshot } }),
    summary: {
      pages: pageSummaries,
      posePolicy: selection.posePolicy,
      ...(selection.rigidRest === undefined ? {} : { rigidRest: selection.rigidRest }),
      sourcePartIds: [...input.sourcePartIds],
      receiverFaceIds: selection.receiverFaces.map((entry) => entry.face.id),
      sourceTriangles: result.sourceTriangles,
      sourceTrianglesUsed: result.sourceTrianglesUsed,
      degenerateSourceTriangles: result.degenerateSourceTriangles,
      receiverTriangles: pageSummaries.reduce((sum, page) => sum + page.receiverTriangles, 0),
      projectionDistance: input.projectionDistance,
      strength,
      totalTextureBytes: pageSummaries.reduce((sum, page) => sum + page.textureBytes, 0),
      totalGpuBytes: pageSummaries.reduce((sum, page) => sum + page.gpuBytes, 0),
      receiverCoverage: {
        mappedTexels: mappedTexelsTotal,
        hitTexels: pageSummaries.reduce((s, p) => s + p.hitTexels, 0),
        missTexels: pageSummaries.reduce((s, p) => s + p.missTexels, 0),
        conflictTexels: pageSummaries.reduce((s, p) => s + p.conflictTexels, 0),
        equivalentOverlapTexels: pageSummaries.reduce((s, p) => s + p.equivalentOverlapTexels, 0),
        gutterTexels: pageSummaries.reduce((s, p) => s + p.gutterTexels, 0),
        ambiguousSamples: pageSummaries.reduce((s, p) => s + p.ambiguousSamples, 0),
      },
      sourceCoverage: {
        triangles: result.sourceTriangles,
        usedTriangles: result.sourceTrianglesUsed,
        degenerateTriangles: result.degenerateSourceTriangles,
        ambiguousTriangles: result.ambiguousSourceTriangleIndices?.length ?? 0,
        visibleTriangles: eligibility.parts.reduce((s, p) => s + p.visibleTriangles, 0),
        hiddenTriangles: eligibility.parts.reduce((s, p) => s + p.hiddenTriangles, 0),
        coveredVisibleTriangles: eligibility.parts.reduce((s, p) => s + p.coveredTriangles, 0),
        visibleCoverageRatio: (() => {
          const vis = eligibility.parts.reduce((s, p) => s + p.visibleProjectedArea, 0)
          const cov = eligibility.parts.reduce((s, p) => s + p.coveredProjectedArea, 0)
          return vis > 0 ? cov / vis : 0
        })(),
      },
      eligibility,
    },
  }
  return { ok: true, candidate }
}

export type NormalBakeCommitResult =
  | { applied: true; candidateId: number; removedPartIds: string[] }
  | { applied: false; kind: 'stale' | 'already-committed' | 'blocked'; message: string }

export interface NormalBakeCommitOptions {
  getGeneration?: () => number
  isCurrent?: () => boolean
  /** Explicit eligible source parts to remove in this same commit (8ya.3). */
  removePartIds?: readonly string[]
  /** Fresh view state rechecked for locked/hidden removal targets. */
  getViewState?: () => PartViewState | undefined
}

/**
 * Commit a prepared candidate exactly once, synchronously re-verifying
 * that the session still holds the snapshot (and pins) the bake was
 * prepared against. Any drift leaves document and history untouched.
 * Explicit `removePartIds` are validated against the candidate's
 * eligibility report (and fresh lock/keyed/linked state) before
 * anything is staged: an ineligible id rejects the whole transaction
 * (maps and parts untouched, candidate retained for a maps-only retry).
 * On success the maps, any UV/texture isolation, and the removals land
 * in ONE `EditorSession.apply`, so one undo restores the pre-bake
 * document exactly.
 */
export function commitNormalBakeCandidate(
  session: EditorSession,
  candidate: NormalBakeCandidate,
  options?: NormalBakeCommitOptions,
): NormalBakeCommitResult {
  if (committedCandidateIds.has(candidate.id)) {
    return { applied: false, kind: 'already-committed', message: 'Normal bake candidate was already committed' }
  }
  if (session.isEditing) {
    return { applied: false, kind: 'blocked', message: 'Finish the current edit before baking normals' }
  }
  if (session.document !== candidate.baseDocument) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (candidate.revision !== null && session.revision !== candidate.revision) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (candidate.generation !== null && options?.getGeneration !== undefined && options.getGeneration() !== candidate.generation) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (options?.isCurrent !== undefined && !options.isCurrent()) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }

  const removePartIds = options?.removePartIds ?? []
  if (new Set(removePartIds).size !== removePartIds.length) {
    return { applied: false, kind: 'blocked', message: 'Normal bake removal list contains duplicate parts · nothing applied' }
  }
  if (candidate.posePolicy === 'rigid-rest' && removePartIds.length > 0) {
    return {
      applied: false,
      kind: 'blocked',
      message: 'Normal bake cannot remove any parts under posePolicy "rigid-rest": all removals are disabled · nothing applied',
    }
  }
  if (candidate.posePolicy === 'rigid-rest') {
    const pinnedSnapshot = candidate.rigidRest?.hierarchyAndClips
    if (
      pinnedSnapshot === undefined ||
      hierarchyAndClipsSnapshot(candidate.baseDocument) !== pinnedSnapshot ||
      hierarchyAndClipsSnapshot(candidate.document) !== pinnedSnapshot ||
      hierarchyAndClipsSnapshot(session.document) !== pinnedSnapshot
    ) {
      return {
        applied: false,
        kind: 'blocked',
        message: 'Normal bake blocked · hierarchy or animation data changed before commit · nothing applied',
      }
    }
  }
  const sourceIds = new Set(candidate.summary.sourcePartIds)
  const eligibilityByPart = new Map(
    candidate.summary.eligibility.parts.map((row) => [row.partId, row] as const),
  )
  const viewState = options?.getViewState?.()
  const keyedNow = directlyKeyedPartIds(candidate.baseDocument)
  const linkedNow = linkedNodeIds(candidate.baseDocument)
  for (const partId of removePartIds) {
    if (!sourceIds.has(partId)) {
      return { applied: false, kind: 'blocked', message: `Normal bake cannot remove "${partId}": it is not a bake source part · nothing applied` }
    }
    const part = candidate.baseDocument.parts.find((p) => p.id === partId)
    const name = part?.name ?? partId
    if (viewState !== undefined && viewState.lockedPartIds.has(partId)) {
      return { applied: false, kind: 'blocked', message: `Normal bake cannot remove "${name}": it is locked · nothing applied` }
    }
    if (viewState !== undefined && viewState.hiddenPartIds.has(partId)) {
      return { applied: false, kind: 'blocked', message: `Normal bake cannot remove "${name}": it is hidden · nothing applied` }
    }
    if (part !== undefined && (keyedNow.has(partId) || ancestorGroupIds(candidate.baseDocument, part).some((id) => keyedNow.has(id)))) {
      return { applied: false, kind: 'blocked', message: `Normal bake cannot remove "${name}": it is animated (keyed) · nothing applied` }
    }
    if (part !== undefined && (linkedNow.has(partId) || ancestorGroupIds(candidate.baseDocument, part).some((id) => linkedNow.has(id)))) {
      return { applied: false, kind: 'blocked', message: `Normal bake cannot remove "${name}": it is a linked instance · nothing applied` }
    }
    const row = eligibilityByPart.get(partId)
    if (row === undefined || !row.eligible) {
      const reasons = row !== undefined && row.reasons.length > 0
        ? row.reasons.join(', ')
        : 'missing-projection'
      return {
        applied: false,
        kind: 'blocked',
        message: `Normal bake cannot remove "${name}": not eligible for scatter replacement (${reasons}); the part is retained and nothing was applied`,
      }
    }
  }

  let finalDocument = candidate.document
  try {
    for (const partId of removePartIds) {
      finalDocument = deleteNode(finalDocument, partId)
    }
  } catch (error) {
    return {
      applied: false,
      kind: 'blocked',
      message: error instanceof Error ? error.message : 'unknown normal bake removal error',
    }
  }

  let applied = false
  try {
    applied = session.apply(() => finalDocument)
  } catch (error) {
    return {
      applied: false,
      kind: 'blocked',
      message: error instanceof Error ? error.message : 'unknown normal bake commit error',
    }
  }
  if (!applied) {
    return { applied: false, kind: 'blocked', message: 'Normal bake made no document change' }
  }
  committedCandidateIds.add(candidate.id)
  return { applied: true, candidateId: candidate.id, removedPartIds: [...removePartIds] }
}

export interface NormalBakeActionInput extends Omit<NormalBakeCandidateInput, 'document' | 'revision' | 'generation'> {
  session: EditorSession
  getViewState?: () => PartViewState | undefined
  getProjectGeneration?: () => number
  isCurrent?: () => boolean
}

export interface NormalBakeActionResult {
  applied: boolean
  kind: 'applied' | 'blocked' | 'cancelled' | 'stale' | 'failed'
  candidateId: number | null
  summary: NormalBakeSummary | null
  status: string
}

export interface NormalBakeActionHandle {
  promise: Promise<NormalBakeActionResult>
  cancel: () => void
}

/**
 * Start a bake against the session's committed snapshot and commit it
 * when preparation succeeds and the session is still current. The
 * promise never rejects; `cancel()` terminates the worker job and a late
 * completion is discarded.
 */
export function startNormalBakeAction(input: NormalBakeActionInput): NormalBakeActionHandle {
  const { session } = input
  const snapshot = session.document
  const capturedRevision = session.revision
  const capturedGeneration = input.getProjectGeneration?.() ?? session.generation
  const controller = new AbortController()
  let settled = false
  let cancelRequested = false

  const onExternalAbort = (): void => {
    cancelRequested = true
    controller.abort()
  }
  if (input.signal !== undefined) {
    if (input.signal.aborted) cancelRequested = true
    else input.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const promise = (async (): Promise<NormalBakeActionResult> => {
    const finish = (result: NormalBakeActionResult): NormalBakeActionResult => {
      settled = true
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onExternalAbort)
      }
      return result
    }
    try {
      if (cancelRequested) {
        return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
      }
      if (session.isEditing) {
        return finish({ applied: false, kind: 'blocked', candidateId: null, summary: null, status: 'Finish the current edit before baking normals' })
      }
      const prepared = await prepareNormalBakeCandidate({
        document: snapshot,
        sourcePartIds: input.sourcePartIds,
        receiverPartIds: input.receiverPartIds,
        receiverFaceIds: input.receiverFaceIds,
        projectionDistance: input.projectionDistance,
        strength: input.strength,
        supersample: input.supersample,
        gutter: input.gutter,
        replaceExistingNormalLayer: input.replaceExistingNormalLayer,
        posePolicy: input.posePolicy,
        viewState: input.getViewState?.() ?? input.viewState,
        limits: input.limits,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        runBake: input.runBake,
        workerFactory: input.workerFactory,
        revision: capturedRevision,
        generation: capturedGeneration,
      })
      if (cancelRequested) {
        return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
      }
      if (!prepared.ok) {
        if (prepared.code === 'cancelled') {
          return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
        }
        return finish({
          applied: false,
          kind: 'failed',
          candidateId: null,
          summary: null,
          status: `Normal bake failed · ${prepared.message} · nothing changed`,
        })
      }
      const commit = commitNormalBakeCandidate(session, prepared.candidate, {
        getGeneration: input.getProjectGeneration,
        isCurrent: input.isCurrent,
        removePartIds: input.removePartIds,
        getViewState: input.getViewState,
      })
      if (!commit.applied) {
        const kind = commit.kind === 'stale' ? 'stale' : commit.kind === 'blocked' ? 'blocked' : 'failed'
        return finish({
          applied: false,
          kind,
          candidateId: prepared.candidate.id,
          summary: prepared.candidate.summary,
          status: commit.message,
        })
      }
      const pages = prepared.candidate.summary.pages
      return finish({
        ...{
          applied: true as const,
          kind: 'applied' as const,
        },
        candidateId: prepared.candidate.id,
        summary: prepared.candidate.summary,
        status: `Baked geometry detail into ${pages.length} normal page${pages.length === 1 ? '' : 's'} · ${pages.reduce((sum, page) => sum + page.hitTexels, 0)} hit texels${commit.removedPartIds.length > 0 ? ` · removed ${commit.removedPartIds.length} source part${commit.removedPartIds.length === 1 ? '' : 's'}` : ''} · Cmd/Ctrl+Z to undo`,
      })
    } catch (error) {
      return finish({
        applied: false,
        kind: 'failed',
        candidateId: null,
        summary: null,
        status: `Normal bake failed · ${error instanceof Error ? error.message : 'unknown error'} · nothing changed`,
      })
    } finally {
      settled = true
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  })()

  return {
    promise,
    cancel: () => {
      if (settled || cancelRequested) return
      cancelRequested = true
      controller.abort()
    },
  }
}

