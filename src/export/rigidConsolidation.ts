/**
 * O1 (lowpoly-modler-g833.21): opt-in consolidation of eligible rigid
 * geometry at export, as a pure projection over a cloned document.
 *
 * `consolidateRigidGeometry` never mutates its input: it deep-clones the
 * document, then merges compatible sibling parts into the first sibling
 * (the destination, whose id/name/transform/pivot survive) by baking every
 * source mesh into the destination's local frame — the same pivot-aware
 * math as `editor/joinParts`. Only parts that are provably safe to merge
 * participate; every other part is reported with an explicit exclusion
 * reason. Clips, groups, materials and textures are carried through
 * unchanged (texture ownership follows `joinParts`).
 *
 * Eligibility (all must hold):
 * - rigid sibling: same `parentGroupId`, group size >= 2;
 * - not protected by the caller, not directly keyed, no keyed ancestor;
 * - no socket or `rigSlotOccupancy` module boundary on the part or any
 *   ancestor group; no recipe ownership, no instance-link copy mapping,
 *   no node extras (externally addressed state would be lost);
 * - not skinned (`document.skins` references the part) and not externally
 *   referenced by a camera binding, an instance-link source/copy mapping,
 *   a recipe parameter/ownership slot (hull/spoke/owned nodes), or a
 *   shared-rig control group;
 * - representable transform chain: finite TRS/pivot everywhere, unit-ish
 *   quaternions, positive determinant on the part and every ancestor
 *   (mirrored and singular transforms are rejected, never "fixed");
 * - opaque, non-ordering-sensitive materials: no alpha < 255, no resolved
 *   `BLEND`/`MASK` alpha mode, no smooth shading (flat normals are
 *   preserved exactly because merged geometry is re-derived from baked
 *   positions with disconnected vertex ids);
 * - identical export-bucket signature across the merge group: the sorted
 *   set of `exportMaterialKey(materialKey, twoSided, binding)` values
 *   plus the resolved normal binding — the same key the GLB writer
 *   buckets by, so a shared material is never silently re-bound and
 *   material buckets never depend on merge order.
 *
 * Faces that are effectively two-sided only through the legacy one-face
 * rule are pinned with an explicit `twoSided: true` on the projected
 * copy before joining, so merging a one-face card into a multi-face part
 * cannot flip its sidedness.
 */

import * as THREE from 'three'
import {
  cloneJsonRecord,
  isEffectivelyTwoSided,
  socketOf,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createNodeLocalMatrix } from '../scene/sceneMath'
import { derivePartGeometry, resolveBoundMaterialId } from '../viewport/meshGeometry'
import { joinParts } from '../editor/joinParts'
import { createExportNormalResolver, exportNormalBindingKey } from './exportNormals'

export interface ConsolidateRigidGeometryOptions {
  /** Part ids the caller declares externally addressed; never merged. */
  protectedPartIds?: readonly string[]
  /** Group ids whose whole subtree is protected (e.g. a named module). */
  protectedGroupIds?: readonly string[]
  /** Minimum compatible siblings required to merge a group. Default 2. */
  minGroupSize?: number
}

export type RigidConsolidationExclusionReason =
  | 'protected'
  | 'skinned'
  | 'keyed-part'
  | 'keyed-ancestor'
  | 'socket'
  | 'module-boundary'
  | 'externally-addressed'
  | 'mirrored-transform'
  | 'nonrepresentable-transform'
  | 'semitransparent'
  | 'ordering-sensitive-material'
  | 'smooth-shading'
  | 'empty-geometry'
  | 'incompatible-material-signature'
  | 'no-compatible-sibling'

export interface RigidConsolidationExclusion {
  partId: string
  reason: RigidConsolidationExclusionReason
  detail: string
}

export interface RigidConsolidationMerge {
  /** Stable id of the merged (destination) part in the projected document. */
  destinationPartId: string
  /** Every original part id now owned by the destination, in document order. */
  sourcePartIds: readonly string[]
  parentGroupId: string | null
  /** Sorted export-bucket keys shared by every source part. */
  materialKeys: readonly string[]
  trianglesBefore: number
  trianglesAfter: number
}

export interface RigidConsolidationResult {
  /** Projected document (deep clone; the input is never modified). */
  document: ProjectDocument
  merges: readonly RigidConsolidationMerge[]
  exclusions: readonly RigidConsolidationExclusion[]
  /** merged part id -> original part ids (destination first). */
  sourceMap: Readonly<Record<string, readonly string[]>>
  /** Parts merged away (source count minus one destination per merge). */
  partsRemoved: number
  trianglesBefore: number
  trianglesAfter: number
}

const SINGULAR_EPSILON = 1e-9

function finiteVec(v: { x: number; y: number; z: number }): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)
}

function nodeRepresentable(node: {
  position: { x: number; y: number; z: number }
  rotation: { x: number; y: number; z: number; w: number }
  scale: { x: number; y: number; z: number }
  pivot: { x: number; y: number; z: number }
}): 'ok' | 'mirrored' | 'nonrepresentable' {
  const { position, rotation, scale, pivot } = node
  if (!finiteVec(position) || !finiteVec(scale) || !finiteVec(pivot)) {
    return 'nonrepresentable'
  }
  if (![rotation.x, rotation.y, rotation.z, rotation.w].every(Number.isFinite)) {
    return 'nonrepresentable'
  }
  const lenSq = rotation.x ** 2 + rotation.y ** 2 + rotation.z ** 2 + rotation.w ** 2
  if (lenSq === 0 || Math.abs(Math.sqrt(lenSq) - 1) > 1e-3) {
    return 'nonrepresentable'
  }
  if (scale.x === 0 || scale.y === 0 || scale.z === 0) {
    return 'nonrepresentable'
  }
  const det = createNodeLocalMatrix(node as never).determinant()
  if (!Number.isFinite(det) || Math.abs(det) <= SINGULAR_EPSILON) {
    return 'nonrepresentable'
  }
  return det < 0 ? 'mirrored' : 'ok'
}

function ancestorChain(
  document: ProjectDocument,
  part: PartRecord,
): GroupRecord[] {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const chain: GroupRecord[] = []
  const seen = new Set<string>()
  let parentId = part.parentGroupId
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    const group = groupsById.get(parentId)
    if (group === undefined) break
    chain.push(group)
    parentId = group.parentGroupId
  }
  return chain
}

function occupancyMarker(extras: PartRecord['extras']): string | null {
  const raw = (extras as Record<string, unknown> | undefined)?.rigSlotOccupancy
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const slotId = (raw as Record<string, unknown>).slotId
  return typeof slotId === 'string' && slotId !== '' ? slotId : 'rigSlotOccupancy'
}

/** Mirror of the bucket key in exportGlb.ts `deriveExportBuckets`. */
function bucketKeyForSpan(
  part: PartRecord,
  span: ReturnType<typeof derivePartGeometry>['faceSpans'][number],
  info: ReturnType<typeof derivePartGeometry>['materials'][number],
  materials: ProjectDocument['materials'],
  normals: ReturnType<typeof createExportNormalResolver>,
): string {
  const face = part.mesh.faces.find((candidate) => candidate.id === span.faceId)
  const binding =
    face === undefined || face.textureId !== null
      ? ''
      : (() => {
          const materialId = resolveBoundMaterialId(face, materials)
          return materialId !== null ? `material:${materialId}` : ''
        })()
  const normal = normals.descriptorForInfo(info)
  return `${span.materialKey}|${span.twoSided ? 'two-sided' : 'front'}|${binding}|${exportNormalBindingKey(normal)}`
}

interface PartAssessment {
  partId: string
  reason: RigidConsolidationExclusionReason
  detail: string
  signature: string | null
  materialKeys: readonly string[]
  triangles: number
}

function assessPart(
  document: ProjectDocument,
  part: PartRecord,
  ctx: {
    protectedPartIds: ReadonlySet<string>
    protectedGroupIds: ReadonlySet<string>
    keyedNodeIds: ReadonlySet<string>
    skinnedPartIds: ReadonlySet<string>
    /** Externally referenced part id -> human-readable reference detail. */
    externalPartDetails: ReadonlyMap<string, string>
    /** Externally referenced group id -> human-readable reference detail. */
    externalGroupDetails: ReadonlyMap<string, string>
    normals: ReturnType<typeof createExportNormalResolver>
  },
): PartAssessment {
  const base = { partId: part.id, materialKeys: [] as readonly string[], triangles: 0 }
  const reject = (
    reason: RigidConsolidationExclusionReason,
    detail: string,
  ): PartAssessment => ({ ...base, reason, detail, signature: null })

  if (ctx.protectedPartIds.has(part.id)) {
    return reject('protected', `part "${part.id}" is caller-protected`)
  }
  const ancestors = ancestorChain(document, part)
  const protectedAncestor = ancestors.find((g) => ctx.protectedGroupIds.has(g.id))
  if (protectedAncestor !== undefined) {
    return reject(
      'protected',
      `part "${part.id}" sits under protected group "${protectedAncestor.id}"`,
    )
  }
  if (ctx.skinnedPartIds.has(part.id)) {
    return reject(
      'skinned',
      `part "${part.id}" is referenced by a skin record (document.skins)`,
    )
  }
  const externalDetail = ctx.externalPartDetails.get(part.id)
  if (externalDetail !== undefined) {
    return reject('externally-addressed', externalDetail)
  }
  const externalAncestor = ancestors.find((g) => ctx.externalGroupDetails.has(g.id))
  if (externalAncestor !== undefined) {
    return reject(
      'externally-addressed',
      ctx.externalGroupDetails.get(externalAncestor.id) ??
        `part "${part.id}" sits under externally referenced group "${externalAncestor.id}"`,
    )
  }
  if (ctx.keyedNodeIds.has(part.id)) {
    return reject('keyed-part', `part "${part.id}" has animation keys`)
  }
  const keyedAncestor = ancestors.find((g) => ctx.keyedNodeIds.has(g.id))
  if (keyedAncestor !== undefined) {
    return reject(
      'keyed-ancestor',
      `part "${part.id}" sits under keyed group "${keyedAncestor.id}"`,
    )
  }
  const socketAncestor = ancestors.find((g) => socketOf(g) !== null)
  if (socketAncestor !== undefined) {
    return reject(
      'socket',
      `part "${part.id}" sits under socket group "${socketAncestor.id}"`,
    )
  }
  const selfOccupancy = occupancyMarker(part.extras)
  if (selfOccupancy !== null) {
    return reject(
      'module-boundary',
      `part "${part.id}" carries rigSlotOccupancy "${selfOccupancy}"`,
    )
  }
  const boundaryAncestor = ancestors.find((g) => occupancyMarker(g.extras) !== null)
  if (boundaryAncestor !== undefined) {
    return reject(
      'module-boundary',
      `part "${part.id}" sits under rig slot boundary group "${boundaryAncestor.id}"`,
    )
  }
  if (part.extras !== undefined) {
    return reject(
      'externally-addressed',
      `part "${part.id}" carries node extras that merging would drop`,
    )
  }
  const selfState = nodeRepresentable(part)
  if (selfState === 'mirrored') {
    return reject('mirrored-transform', `part "${part.id}" has a mirrored transform`)
  }
  if (selfState === 'nonrepresentable') {
    return reject(
      'nonrepresentable-transform',
      `part "${part.id}" has a non-finite, singular or non-unit transform`,
    )
  }
  for (const ancestor of ancestors) {
    const state = nodeRepresentable(ancestor)
    if (state === 'mirrored') {
      return reject(
        'mirrored-transform',
        `part "${part.id}" sits under mirrored group "${ancestor.id}"`,
      )
    }
    if (state === 'nonrepresentable') {
      return reject(
        'nonrepresentable-transform',
        `part "${part.id}" sits under nonrepresentable group "${ancestor.id}"`,
      )
    }
  }

  if (part.mesh.faces.some((face) => face.smoothShading === true)) {
    return reject('smooth-shading', `part "${part.id}" has smooth-shaded faces`)
  }

  const derived = derivePartGeometry(part, document.materials)
  try {
    if (derived.faceSpans.length === 0 || derived.triangles.length === 0) {
      return reject('empty-geometry', `part "${part.id}" derives no triangles`)
    }
    const infoByKey = new Map(derived.materials.map((info) => [info.key, info] as const))
    for (const info of derived.materials) {
      if (info.alphaMode === 'BLEND' || info.baseColor[3] < 255) {
        return {
          ...base,
          reason: 'semitransparent',
          detail: `part "${part.id}" has semitransparent material "${info.key}"`,
          signature: null,
          triangles: derived.triangles.length,
        }
      }
      if (info.alphaMode === 'MASK') {
        return {
          ...base,
          reason: 'ordering-sensitive-material',
          detail: `part "${part.id}" has cutout material "${info.key}"`,
          signature: null,
          triangles: derived.triangles.length,
        }
      }
    }
    const keys = new Set<string>()
    for (const span of derived.faceSpans) {
      const info = infoByKey.get(span.materialKey)
      if (info === undefined) continue
      keys.add(bucketKeyForSpan(part, span, info, document.materials, ctx.normals))
    }
    const materialKeys = [...keys].sort()
    return {
      ...base,
      // reason filled by caller when no group forms; signature is the gate.
      reason: 'no-compatible-sibling',
      detail: `part "${part.id}" has no compatible sibling group`,
      signature: `${part.parentGroupId ?? '<root>'}|${materialKeys.join('\n')}`,
      materialKeys,
      triangles: derived.triangles.length,
    }
  } finally {
    derived.geometry.dispose()
  }
}

/**
 * Project `document` with eligible rigid siblings merged. The input is
 * untouched (deep-cloned first); with no eligible group the projected
 * document is a clone equal to the input.
 */
export function consolidateRigidGeometry(
  document: ProjectDocument,
  options: ConsolidateRigidGeometryOptions = {},
): RigidConsolidationResult {
  const minGroupSize = Math.max(2, options.minGroupSize ?? 2)
  const projected = structuredCloneDocument(document)
  const normals = createExportNormalResolver(document)
  const keyedNodeIds = new Set<string>()
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0) keyedNodeIds.add(track.nodeId)
    }
  }
  const skinnedPartIds = new Set<string>()
  for (const skin of document.skins ?? []) skinnedPartIds.add(skin.partId)

  // Externally referenced nodes: merging a part away would leave the
  // referencing record dangling (or silently rebind it to the destination).
  const partIds = new Set(document.parts.map((part) => part.id))
  const groupIds = new Set(document.groups.map((group) => group.id))
  const externalPartDetails = new Map<string, string>()
  const externalGroupDetails = new Map<string, string>()
  const protectRef = (nodeId: string, detail: string): void => {
    if (partIds.has(nodeId)) {
      if (!externalPartDetails.has(nodeId)) externalPartDetails.set(nodeId, detail)
    } else if (groupIds.has(nodeId)) {
      if (!externalGroupDetails.has(nodeId)) externalGroupDetails.set(nodeId, detail)
    }
  }
  for (const camera of document.cameras ?? []) {
    const binding = camera.binding
    if (binding === undefined) continue
    for (const ref of [binding.attachment, binding.aim]) {
      if (ref !== undefined) {
        protectRef(
          ref.nodeId,
          `node "${ref.nodeId}" is referenced by camera "${camera.id}" binding`,
        )
      }
    }
  }
  for (const link of document.instanceLinks ?? []) {
    protectRef(link.sourceGroupId, `group "${link.sourceGroupId}" is an instance-link source root`)
    protectRef(link.copyRootId, `group "${link.copyRootId}" is an instance-link copy root`)
    for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
      protectRef(sourceId, `node "${sourceId}" is an instance-link source id`)
      protectRef(copyId, `node "${copyId}" is an instance-link copy target`)
    }
    for (const sourcePartId of Object.keys(link.paintOverrides ?? {})) {
      protectRef(sourcePartId, `part "${sourcePartId}" carries instance-link paint overrides`)
    }
  }
  const RECIPE_REF_KEYS = new Set([
    'partId',
    'hullPartId',
    'sourceGroupId',
    'mountGroupId',
    'surfacePartId',
    'copyRootId',
    'nodeId',
    'sourceId',
  ])
  const collectRecipeRefs = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collectRecipeRefs(entry)
      return
    }
    if (typeof value !== 'object' || value === null) return
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (RECIPE_REF_KEYS.has(key) && typeof entry === 'string' && entry !== '') {
        protectRef(entry, `node "${entry}" is referenced by a recipe (${key})`)
      } else {
        collectRecipeRefs(entry)
      }
    }
  }
  for (const recipe of document.recipes ?? []) collectRecipeRefs(recipe)
  for (const control of document.sharedRig?.controls ?? []) {
    protectRef(control.groupId, `group "${control.groupId}" is a registered shared-rig control`)
  }

  const ctx = {
    protectedPartIds: new Set(options.protectedPartIds ?? []),
    protectedGroupIds: new Set(options.protectedGroupIds ?? []),
    keyedNodeIds,
    skinnedPartIds,
    externalPartDetails,
    externalGroupDetails,
    normals,
  }

  const assessments = new Map<string, PartAssessment>()
  const groups = new Map<string, PartRecord[]>()
  for (const part of document.parts) {
    const assessment = assessPart(document, part, ctx)
    assessments.set(part.id, assessment)
    if (assessment.signature !== null) {
      const group = groups.get(assessment.signature) ?? []
      group.push(part)
      groups.set(assessment.signature, group)
    }
  }
  normals.dispose()

  const exclusions: RigidConsolidationExclusion[] = []
  for (const assessment of assessments.values()) {
    if (assessment.signature === null) {
      exclusions.push({
        partId: assessment.partId,
        reason: assessment.reason,
        detail: assessment.detail,
      })
    }
  }

  // Pin legacy one-face two-sidedness on the clone before joining so the
  // merged multi-face mesh keeps each source face's effective sidedness.
  for (const part of projected.parts) {
    for (const face of part.mesh.faces) {
      if (face.twoSided !== true && isEffectivelyTwoSided(face, part.mesh)) {
        ;(face as Face).twoSided = true
      }
    }
  }

  const merges: RigidConsolidationMerge[] = []
  const sourceMap: Record<string, readonly string[]> = {}
  let working = projected
  let trianglesBefore = 0
  for (const assessment of assessments.values()) trianglesBefore += assessment.triangles

  for (const [signature, group] of groups) {
    if (group.length < minGroupSize) {
      for (const part of group) {
        exclusions.push({
          partId: part.id,
          reason: 'no-compatible-sibling',
          detail: `part "${part.id}" has no compatible sibling group (signature ${JSON.stringify(signature)})`,
        })
      }
      continue
    }
    const destination = group[0]
    const joined = joinParts(
      working,
      group.map((part) => part.id),
      destination.id,
    )
    working = joined
    const sourcePartIds = group.map((part) => part.id)
    sourceMap[destination.id] = sourcePartIds
    const triangles = group.reduce(
      (sum, part) => sum + (assessments.get(part.id)?.triangles ?? 0),
      0,
    )
    merges.push({
      destinationPartId: destination.id,
      sourcePartIds,
      parentGroupId: destination.parentGroupId,
      materialKeys: assessments.get(destination.id)?.materialKeys ?? [],
      trianglesBefore: triangles,
      trianglesAfter: triangles,
    })
  }

  // Assessments for eligible parts that merged need no exclusion entry;
  // eligible parts below minGroupSize already got one above.
  const mergedAway = new Set(
    merges.flatMap((merge) => merge.sourcePartIds.slice(1)),
  )
  void mergedAway

  return {
    document: working,
    merges,
    exclusions,
    sourceMap,
    partsRemoved: merges.reduce((sum, merge) => sum + merge.sourcePartIds.length - 1, 0),
    trianglesBefore,
    trianglesAfter: trianglesBefore,
  }
}

function structuredCloneDocument(document: ProjectDocument): ProjectDocument {
  const clone = structuredClone(document) as ProjectDocument
  // structuredClone drops nothing we need, but keep extras records cloned
  // (not shared) for the parts/groups that carry them.
  for (const node of [...clone.groups, ...clone.parts]) {
    if (node.extras !== undefined) {
      node.extras = cloneJsonRecord(node.extras)
    }
  }
  return clone
}

// ---------------------------------------------------------------------------
// Decoded GLB measurement (counts + world-space geometry comparison)
// ---------------------------------------------------------------------------

export interface DecodedGlbSummary {
  meshes: number
  primitives: number
  triangles: number
  materials: number
  nodes: number
  accessors: number
  bufferViews: number
  bytes: number
  bounds: { min: [number, number, number]; max: [number, number, number] } | null
}

interface DecodedTriangle {
  key: string
  material: string
  positions: [number, number, number][]
}

const COMPONENT_TYPE_SIZE: Record<number, number> = {
  5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4,
}
const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16,
}

function parseGlb(buffer: ArrayBuffer): {
  json: Record<string, unknown>
  bin: Uint8Array
} {
  const view = new DataView(buffer)
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
    throw new Error('expected a binary glTF 2.0 buffer')
  }
  let json: Record<string, unknown> | null = null
  let bin = new Uint8Array(0)
  let offset = 12
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(new Uint8Array(buffer, start, length)).replace(/\0+$/u, ''),
      ) as Record<string, unknown>
    } else if (type === 0x004e4942) {
      bin = new Uint8Array(buffer, start, length)
    }
    offset = start + length
  }
  if (json === null) throw new Error('GLB is missing its JSON chunk')
  return { json, bin }
}

function readAccessor(
  json: Record<string, unknown>,
  bin: Uint8Array,
  index: number,
): number[] {
  const accessors = json.accessors as Array<Record<string, unknown>>
  const accessor = accessors[index]
  const bufferViews = json.bufferViews as Array<Record<string, unknown>>
  const bufferView = bufferViews[accessor.bufferView as number]
  const bytesPerComponent = COMPONENT_TYPE_SIZE[accessor.componentType as number]
  const components = TYPE_COMPONENTS[accessor.type as string]
  const stride = (bufferView.byteStride as number | undefined) ?? bytesPerComponent * components
  const base = (bufferView.byteOffset as number | undefined ?? 0) + (accessor.byteOffset as number | undefined ?? 0)
  const count = accessor.count as number
  const out: number[] = []
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  for (let i = 0; i < count; i += 1) {
    for (let c = 0; c < components; c += 1) {
      const at = base + i * stride + c * bytesPerComponent
      switch (accessor.componentType) {
        case 5126: out.push(dv.getFloat32(at, true)); break
        case 5125: out.push(dv.getUint32(at, true)); break
        case 5123: out.push(dv.getUint16(at, true)); break
        case 5121: out.push(dv.getUint8(at)); break
        case 5122: out.push(dv.getInt16(at, true)); break
        case 5120: out.push(dv.getInt8(at)); break
        default: throw new Error(`unsupported accessor componentType ${accessor.componentType}`)
      }
    }
  }
  return out
}

function nodeLocalMatrix(node: Record<string, unknown>): THREE.Matrix4 {
  const matrix = new THREE.Matrix4()
  if (Array.isArray(node.matrix)) {
    matrix.fromArray(node.matrix as number[])
    return matrix
  }
  const position = (node.translation as number[] | undefined) ?? [0, 0, 0]
  const rotation = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1]
  const scale = (node.scale as number[] | undefined) ?? [1, 1, 1]
  return matrix.compose(
    new THREE.Vector3(position[0], position[1], position[2]),
    new THREE.Quaternion(rotation[0], rotation[1], rotation[2], rotation[3]),
    new THREE.Vector3(scale[0], scale[1], scale[2]),
  )
}

function decodeTriangles(buffer: ArrayBuffer): DecodedTriangle[] {
  const { json, bin } = parseGlb(buffer)
  const nodes = (json.nodes as Array<Record<string, unknown>> | undefined) ?? []
  const meshes = (json.meshes as Array<Record<string, unknown>> | undefined) ?? []
  const materials = (json.materials as Array<Record<string, unknown>> | undefined) ?? []
  const scenes = (json.scenes as Array<Record<string, unknown>> | undefined) ?? []
  const triangles: DecodedTriangle[] = []
  const visit = (nodeIndex: number, parent: THREE.Matrix4): void => {
    const node = nodes[nodeIndex]
    if (node === undefined) return
    const world = parent.clone().multiply(nodeLocalMatrix(node))
    const meshIndex = node.mesh as number | undefined
    if (meshIndex !== undefined && meshes[meshIndex] !== undefined) {
      for (const primitive of (meshes[meshIndex].primitives as Array<Record<string, unknown>>)) {
        const attributes = primitive.attributes as Record<string, number>
        if (attributes.POSITION === undefined) continue
        const positions = readAccessor(json, bin, attributes.POSITION)
        const uvs = attributes.TEXCOORD_0 !== undefined
          ? readAccessor(json, bin, attributes.TEXCOORD_0)
          : null
        const materialIndex = primitive.material as number | undefined
        const materialName = materialIndex !== undefined
          ? String(materials[materialIndex]?.name ?? `material:${materialIndex}`)
          : 'none'
        const vertexAt = (i: number): [number, number, number] => {
          const v = new THREE.Vector3(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]).applyMatrix4(world)
          return [v.x, v.y, v.z]
        }
        const cornerKey = (i: number): string => {
          const [x, y, z] = vertexAt(i)
          const uv = uvs === null ? 'null' : `${uvs[i * 2].toFixed(5)},${uvs[i * 2 + 1].toFixed(5)}`
          return `${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)}|${uv}|${materialName}`
        }
        const indices = primitive.indices !== undefined
          ? readAccessor(json, bin, primitive.indices as number)
          : null
        const vertexCount = positions.length / 3
        const emit = (a: number, b: number, c: number): void => {
          triangles.push({
            key: [cornerKey(a), cornerKey(b), cornerKey(c)].join(';;'),
            material: materialName,
            positions: [vertexAt(a), vertexAt(b), vertexAt(c)],
          })
        }
        if (indices !== null) {
          for (let i = 0; i + 2 < indices.length; i += 3) emit(indices[i], indices[i + 1], indices[i + 2])
        } else {
          for (let i = 0; i + 2 < vertexCount; i += 3) emit(i, i + 1, i + 2)
        }
      }
    }
    for (const child of (node.children as number[] | undefined) ?? []) {
      visit(child, world)
    }
  }
  const roots = ((scenes[0]?.nodes as number[] | undefined) ?? nodes.map((_, i) => i))
  for (const root of roots) visit(root, new THREE.Matrix4())
  return triangles
}

/** Counts measured on the decoded GLB bytes (never on editor parts). */
export function summarizeDecodedGlb(buffer: ArrayBuffer): DecodedGlbSummary {
  const { json } = parseGlb(buffer)
  const triangles = decodeTriangles(buffer)
  let min: [number, number, number] | null = null
  let max: [number, number, number] | null = null
  for (const triangle of triangles) {
    for (const [x, y, z] of triangle.positions) {
      min = min === null ? [x, y, z] : [Math.min(min[0], x), Math.min(min[1], y), Math.min(min[2], z)]
      max = max === null ? [x, y, z] : [Math.max(max[0], x), Math.max(max[1], y), Math.max(max[2], z)]
    }
  }
  const meshes = (json.meshes as unknown[] | undefined) ?? []
  const primitives = meshes.reduce<number>(
    (sum, mesh) => sum + (((mesh as Record<string, unknown>).primitives as unknown[])?.length ?? 0),
    0,
  )
  return {
    meshes: meshes.length,
    primitives,
    triangles: triangles.length,
    materials: ((json.materials as unknown[] | undefined) ?? []).length,
    nodes: ((json.nodes as unknown[] | undefined) ?? []).length,
    accessors: ((json.accessors as unknown[] | undefined) ?? []).length,
    bufferViews: ((json.bufferViews as unknown[] | undefined) ?? []).length,
    bytes: buffer.byteLength,
    bounds: min !== null && max !== null ? { min, max } : null,
  }
}

export interface DecodedGlbComparison {
  /** World-space triangles (position + UV + material, winding-ordered) match as a multiset. */
  trianglesEqual: boolean
  /** Material bindings match as a multiset. */
  materialBindingsEqual: boolean
  before: DecodedGlbSummary
  after: DecodedGlbSummary
  /** Bounds delta per axis (after - before extents); null when either side is empty. */
  boundsDelta: { min: [number, number, number]; max: [number, number, number] } | null
}

/**
 * Compare two decoded GLBs in world space: triangle multisets with
 * winding order, per-corner UVs and material bindings, plus decoded
 * counts and bounds. Node ids/names and hierarchy shape are deliberately
 * not compared — consolidation legitimately removes sibling nodes.
 */
export function compareDecodedGlbGeometry(
  before: ArrayBuffer,
  after: ArrayBuffer,
): DecodedGlbComparison {
  const beforeTriangles = decodeTriangles(before)
  const afterTriangles = decodeTriangles(after)
  const multiset = (triangles: DecodedTriangle[]): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const triangle of triangles) {
      counts.set(triangle.key, (counts.get(triangle.key) ?? 0) + 1)
    }
    return counts
  }
  const equal = (a: Map<string, number>, b: Map<string, number>): boolean => {
    if (a.size !== b.size) return false
    for (const [key, count] of a) {
      if (b.get(key) !== count) return false
    }
    return true
  }
  const beforeSummary = summarizeDecodedGlb(before)
  const afterSummary = summarizeDecodedGlb(after)
  const materialCounts = (triangles: DecodedTriangle[]): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const triangle of triangles) {
      counts.set(triangle.material, (counts.get(triangle.material) ?? 0) + 1)
    }
    return counts
  }
  return {
    trianglesEqual: equal(multiset(beforeTriangles), multiset(afterTriangles)),
    materialBindingsEqual: equal(materialCounts(beforeTriangles), materialCounts(afterTriangles)),
    before: beforeSummary,
    after: afterSummary,
    boundsDelta:
      beforeSummary.bounds !== null && afterSummary.bounds !== null
        ? {
            min: [
              afterSummary.bounds.min[0] - beforeSummary.bounds.min[0],
              afterSummary.bounds.min[1] - beforeSummary.bounds.min[1],
              afterSummary.bounds.min[2] - beforeSummary.bounds.min[2],
            ],
            max: [
              afterSummary.bounds.max[0] - beforeSummary.bounds.max[0],
              afterSummary.bounds.max[1] - beforeSummary.bounds.max[1],
              afterSummary.bounds.max[2] - beforeSummary.bounds.max[2],
            ],
          }
        : null,
  }
}
