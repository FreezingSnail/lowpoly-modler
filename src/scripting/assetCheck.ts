/**
 * Read-only asset handoff checks (A3, lowpoly-modler-3vw.3): placement,
 * fit and export limits for one declared asset root, shared by the
 * `asset-check` inspection query and the GLB export dialog report.
 * Never mutates the document and never auto-repairs anything.
 *
 * Checks needing the asset profile (declared ground plane) report
 * `skipped` with an `absent-metadata` diagnostic when the root has no
 * valid profile — absent metadata is distinguished from failure.
 * Caller-supplied limits keep family-specific thresholds out of the
 * checker: span/mesh/surface limits only bite when provided.
 */

import * as THREE from 'three'
import {
  socketOf,
  validateAssetProfile,
  type AssetProfile,
  type GroupRecord,
  type ProjectDocument,
} from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import { countModelExport } from '../export/exportGlb'
import { measurementDocumentToGroup } from './sceneExport'

export interface AssetCheckLimits {
  maxSpanM?: number
  maxMeshes?: number
  maxSurfaces?: number
}

export type AssetCheckStatus =
  | 'pass'
  | 'fail'
  | 'skipped'
  | 'incomplete'
  | 'unavailable'

/** Whether the measured subtree is the whole delivered document. */
export type AssetCheckCoverage = 'full' | 'partial'

/** Explicit state of the export-limits measurement. */
export type AssetCheckMeasurementState =
  | 'measured'
  | 'skipped'
  | 'unavailable'

export interface AssetCheckMeasurement {
  state: AssetCheckMeasurementState
  /**
   * `delivered-document` when the selected root's subtree contains every
   * part in the document (measured counts are the model-only delivery
   * counts); otherwise `selected-root` (counts cover only the subtree).
   */
  scope: 'selected-root' | 'delivered-document'
  coverage: AssetCheckCoverage
  /** Measured meshes under the selected root; null unless measured. */
  meshes: number | null
  /** Measured surfaces (primitives) under the selected root. */
  surfaces: number | null
  /** Model-only counts for the full document; set when partial+measured. */
  deliveredMeshes: number | null
  deliveredSurfaces: number | null
  limits: { maxMeshes?: number; maxSurfaces?: number }
  /** Limit fields actually exceeded by the measured counts. */
  exceededFields: Array<'maxMeshes' | 'maxSurfaces'>
  /** Why the measurement is skipped/unavailable, when applicable. */
  reason?: string
}

export interface AssetCheckItem {
  id: string
  status: AssetCheckStatus
  message: string
  /** Offending node ids (capped at 64 entries). */
  nodeIds: string[]
  /** Total offending nodes before the cap. */
  totalCount: number
}

export interface AssetCheckDiagnostic {
  code: string
  message: string
  nodeIds?: string[]
}

export interface AssetCheckResult {
  rootGroupId: string
  assetId: string | null
  /**
   * Legacy verdict: true unless any check has status `fail`. Skipped,
   * incomplete and unavailable checks do not fail it — read `coverage`
   * and `measurement` (and their diagnostics) for what was actually
   * verified.
   */
  pass: boolean
  /** `full` when the selected subtree contains every document part. */
  coverage: AssetCheckCoverage
  /** Export-limits measurement state, scope and counts. */
  measurement: AssetCheckMeasurement
  checks: AssetCheckItem[]
  diagnostics: AssetCheckDiagnostic[]
}

export class AssetCheckError extends Error {
  readonly code: 'unknown-group' | 'unknown-part'

  constructor(code: AssetCheckError['code'], message: string) {
    super(message)
    this.name = 'AssetCheckError'
    this.code = code
  }
}

/** Ground-contact tolerance: 1 mm in world units. */
export const ASSET_GROUND_TOLERANCE = 0.001

const MAX_LISTED_NODE_IDS = 64
const MAX_DIAGNOSTICS = 64

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validated profile of a group, or null when absent/invalid. */
export function assetProfileOf(group: GroupRecord): AssetProfile | null {
  if (!isRecord(group.extras)) {
    return null
  }
  const raw = (group.extras as Record<string, unknown>).assetProfile
  if (raw === undefined) {
    return null
  }
  if (validateAssetProfile(raw, 'assetProfile').length > 0) {
    return null
  }
  return raw as unknown as AssetProfile
}

function capIds(ids: string[]): { nodeIds: string[]; totalCount: number } {
  return { nodeIds: ids.slice(0, MAX_LISTED_NODE_IDS), totalCount: ids.length }
}

function subtreeGroupIds(document: ProjectDocument, rootGroupId: string): string[] {
  const childrenByParent = new Map<string, string[]>()
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const siblings = childrenByParent.get(group.parentGroupId) ?? []
      siblings.push(group.id)
      childrenByParent.set(group.parentGroupId, siblings)
    }
  }
  const order: string[] = []
  const queue = [rootGroupId]
  const seen = new Set(queue)
  while (queue.length > 0) {
    const current = queue.shift()!
    order.push(current)
    for (const child of childrenByParent.get(current) ?? []) {
      if (!seen.has(child)) {
        seen.add(child)
        queue.push(child)
      }
    }
  }
  return order
}

export function analyzeAsset(
  document: ProjectDocument,
  rootGroupId: string,
  limits: AssetCheckLimits = {},
): AssetCheckResult {
  const root = document.groups.find((group) => group.id === rootGroupId)
  if (root === undefined) {
    if (document.parts.some((part) => part.id === rootGroupId)) {
      throw new AssetCheckError(
        'unknown-part',
        `"${rootGroupId}" is a part, not a group`,
      )
    }
    throw new AssetCheckError(
      'unknown-group',
      `unknown group "${rootGroupId}"`,
    )
  }

  const profile = assetProfileOf(root)
  const diagnostics: AssetCheckDiagnostic[] = []
  const checks: AssetCheckItem[] = []

  const descendantGroupIds = subtreeGroupIds(document, rootGroupId).filter(
    (id) => id !== rootGroupId,
  )
  const descendantGroups = descendantGroupIds
    .map((id) => document.groups.find((group) => group.id === id)!)
    .filter((group) => group !== undefined)
  const descendantPartIds = collectGroupPartIds(document, rootGroupId)
  const descendantParts = descendantPartIds
    .map((id) => document.parts.find((part) => part.id === id)!)
    .filter((part) => part !== undefined)

  const sockets = descendantGroups
    .map((group) => ({ group, socket: socketOf(group) }))
    .filter(
      (entry): entry is { group: GroupRecord; socket: NonNullable<ReturnType<typeof socketOf>> } =>
        entry.socket !== null,
    )

  // 0. Native skins (S3): the delivered static/rigid export cannot
  // represent weights, so a skinned document is reported unavailable for
  // static delivery instead of silently passing as plain geometry. The
  // delivered model is the full document, so every skin counts.
  const skinnedDescendants = [...(document.skins ?? [])]
  if (skinnedDescendants.length > 0) {
    checks.push({
      id: 'static-export',
      status: 'unavailable',
      message: `static export refused: part(s) ${skinnedDescendants.map((s) => `"${s.partId}"`).join(', ')} carry native skin data the static/rigid exporter cannot represent (weights would be silently dropped)`,
      nodeIds: skinnedDescendants.map((s) => s.partId),
      totalCount: skinnedDescendants.length,
    })
    diagnostics.push({
      code: 'skinned-export-unsupported',
      message: `skinned part(s) ${skinnedDescendants.map((s) => `"${s.partId}" (${s.rows.length} weight rows)`).join(', ')}; static export is refused until the skin-aware exporter is used — unbind explicitly or export unskinned geometry`,
      nodeIds: skinnedDescendants.map((s) => s.partId),
    })
  }

  // 1. Ground contacts against the declared plane (horizontal world
  // plane through the profile origin's world position).
  if (profile === null) {
    checks.push({
      id: 'ground-contacts',
      status: 'skipped',
      message: 'no asset profile on the root group; ground plane unknown',
      nodeIds: [],
      totalCount: 0,
    })
    diagnostics.push({
      code: 'absent-metadata',
      message: 'root group has no valid assetProfile; ground-contact check skipped',
      nodeIds: [rootGroupId],
    })
  } else {
    const contacts = sockets.filter(
      (entry) => entry.socket.role === 'ground-contact',
    )
    if (contacts.length === 0) {
      checks.push({
        id: 'ground-contacts',
        status: 'skipped',
        message: 'no ground-contact sockets in the subtree',
        nodeIds: [],
        totalCount: 0,
      })
      diagnostics.push({
        code: 'no-ground-contacts',
        message: 'no ground-contact sockets in the subtree; placement not verified',
      })
    } else {
      const rootWorld = createNodeWorldMatrix(root, document)
      const originWorld = new THREE.Vector3(
        profile.origin.position[0],
        profile.origin.position[1],
        profile.origin.position[2],
      ).applyMatrix4(rootWorld)
      const planeY = originWorld.y
      const offenders: string[] = []
      const offenderDetails: string[] = []
      for (const { group } of contacts) {
        const world = createNodeWorldMatrix(group, document)
        const socketY = world.elements[13]
        const drift = Math.abs(socketY - planeY)
        if (!(drift <= ASSET_GROUND_TOLERANCE)) {
          offenders.push(group.id)
          offenderDetails.push(
            `socket "${group.id}" is ${drift.toFixed(4)}m from the declared ground plane (Y=${planeY.toFixed(4)})`,
          )
        }
      }
      checks.push({
        id: 'ground-contacts',
        status: offenders.length === 0 ? 'pass' : 'fail',
        message:
          offenders.length === 0
            ? `${contacts.length} ground contact(s) within 1mm of plane Y=${planeY.toFixed(4)}`
            : offenderDetails.slice(0, 4).join('; '),
        ...capIds(offenders),
      })
    }
  }

  // 2. Named descendants.
  const unnamed: string[] = []
  for (const group of descendantGroups) {
    if (group.name.trim() === '') unnamed.push(group.id)
  }
  for (const part of descendantParts) {
    if (part.name.trim() === '') unnamed.push(part.id)
  }
  checks.push({
    id: 'named-descendants',
    status: unnamed.length === 0 ? 'pass' : 'fail',
    message:
      unnamed.length === 0
        ? 'every descendant group and part is named'
        : `${unnamed.length} descendant(s) have blank names`,
    ...capIds(unnamed),
  })

  // 3. Unique socket names within the subtree.
  const byName = new Map<string, string[]>()
  for (const { group, socket } of sockets) {
    const ids = byName.get(socket.name) ?? []
    ids.push(group.id)
    byName.set(socket.name, ids)
  }
  const duplicateIds: string[] = []
  const duplicateNames: string[] = []
  for (const [name, ids] of byName) {
    if (ids.length > 1) {
      duplicateNames.push(name)
      duplicateIds.push(...ids)
    }
  }
  checks.push({
    id: 'unique-sockets',
    status: duplicateIds.length === 0 ? 'pass' : 'fail',
    message:
      duplicateIds.length === 0
        ? 'socket names are unique in the subtree'
        : `duplicate socket name(s): ${duplicateNames.join(', ')}`,
    ...capIds(duplicateIds),
  })

  // 4. Span range against the caller-supplied limit.
  if (limits.maxSpanM === undefined) {
    checks.push({
      id: 'span-range',
      status: 'skipped',
      message: 'no maxSpanM limit supplied',
      nodeIds: [],
      totalCount: 0,
    })
  } else {
    const offenders = sockets.filter(
      (entry) =>
        entry.socket.spanM !== undefined && entry.socket.spanM > limits.maxSpanM!,
    )
    checks.push({
      id: 'span-range',
      status: offenders.length === 0 ? 'pass' : 'fail',
      message:
        offenders.length === 0
          ? `all socket spans within ${limits.maxSpanM}m`
          : offenders
              .slice(0, 4)
              .map(
                (entry) =>
                  `socket "${entry.group.id}" span ${entry.socket.spanM}m exceeds limit ${limits.maxSpanM}m`,
              )
              .join('; '),
      ...capIds(offenders.map((entry) => entry.group.id)),
    })
  }

  // 5. Footprint: finite positive XZ extents of the subtree world AABB.
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  let foundVertex = false
  const point = new THREE.Vector3()
  for (const part of descendantParts) {
    if (part.mesh.vertices.length === 0) continue
    const world = createNodeWorldMatrix(part, document)
    for (const vertex of part.mesh.vertices) {
      point
        .set(vertex.position.x, vertex.position.y, vertex.position.z)
        .applyMatrix4(world)
      if (point.x < minX) minX = point.x
      if (point.y < minY) minY = point.y
      if (point.z < minZ) minZ = point.z
      if (point.x > maxX) maxX = point.x
      if (point.y > maxY) maxY = point.y
      if (point.z > maxZ) maxZ = point.z
      foundVertex = true
    }
  }
  if (!foundVertex) {
    checks.push({
      id: 'footprint',
      status: 'fail',
      message: 'empty subtree: no geometry to bound',
      nodeIds: [rootGroupId],
      totalCount: 1,
    })
  } else if (
    !Number.isFinite(minX) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxZ)
  ) {
    checks.push({
      id: 'footprint',
      status: 'fail',
      message: 'subtree world bounds are non-finite',
      nodeIds: [rootGroupId],
      totalCount: 1,
    })
  } else if (!(maxX - minX > 0) || !(maxZ - minZ > 0)) {
    checks.push({
      id: 'footprint',
      status: 'fail',
      message: `footprint has zero XZ extent (${(maxX - minX).toFixed(4)} x ${(maxZ - minZ).toFixed(4)})`,
      nodeIds: [rootGroupId],
      totalCount: 1,
    })
  } else {
    checks.push({
      id: 'footprint',
      status: 'pass',
      message: `footprint ${(maxX - minX).toFixed(4)} x ${(maxZ - minZ).toFixed(4)}`,
      nodeIds: [],
      totalCount: 0,
    })
  }

  // 6. Export limits, measured on a read-only measurement view of the
  // selected subtree — never on the file-producing static scope
  // (`scopeDocumentToGroup`), which rejects Shared Rig intersections.
  // Measuring a rigged asset therefore counts the geometry a model-only
  // delivery of that scope contains, without slicing the rig.
  const selectedPartIdSet = new Set(descendantPartIds)
  const excludedPartIds = document.parts
    .map((part) => part.id)
    .filter((id) => !selectedPartIdSet.has(id))
  const coverage: AssetCheckCoverage =
    excludedPartIds.length === 0 ? 'full' : 'partial'
  const measurementScope =
    coverage === 'full' ? 'delivered-document' : 'selected-root'

  // A selected root that intersects the Shared Rig without being its
  // root is a partial rig cut: its geometry can be measured read-only,
  // but no static subgroup export of it exists.
  const rig = document.sharedRig
  const subtreeGroupIdSet = new Set(subtreeGroupIds(document, rootGroupId))
  const ancestorGroupIdSet = new Set<string>()
  {
    let cursor = root.parentGroupId
    const groupsById = new Map(document.groups.map((g) => [g.id, g]))
    while (cursor !== null && groupsById.has(cursor) && !ancestorGroupIdSet.has(cursor)) {
      ancestorGroupIdSet.add(cursor)
      cursor = groupsById.get(cursor)?.parentGroupId ?? null
    }
  }
  const rigGroupIds =
    rig === undefined
      ? []
      : [rig.rootGroupId, ...rig.controls.map((control) => control.groupId)]
  const intersectsRig = rigGroupIds.some(
    (id) => subtreeGroupIdSet.has(id) || ancestorGroupIdSet.has(id),
  )
  const partialRigCut =
    rig !== undefined && intersectsRig && rootGroupId !== rig.rootGroupId

  const measurement: AssetCheckMeasurement = {
    state: 'skipped',
    scope: measurementScope,
    coverage,
    meshes: null,
    surfaces: null,
    deliveredMeshes: null,
    deliveredSurfaces: null,
    limits: {
      ...(limits.maxMeshes !== undefined ? { maxMeshes: limits.maxMeshes } : {}),
      ...(limits.maxSurfaces !== undefined
        ? { maxSurfaces: limits.maxSurfaces }
        : {}),
    },
    exceededFields: [],
  }

  if (limits.maxMeshes === undefined && limits.maxSurfaces === undefined) {
    measurement.reason = 'no mesh/surface limits supplied'
    checks.push({
      id: 'export-limits',
      status: 'skipped',
      message: 'no mesh/surface limits supplied; export geometry not measured',
      nodeIds: [],
      totalCount: 0,
    })
  } else if (descendantParts.length === 0) {
    measurement.state = 'unavailable'
    measurement.reason =
      'selected subtree contains no parts to measure'
    checks.push({
      id: 'export-limits',
      status: 'unavailable',
      message: `export measurement unavailable: ${measurement.reason}`,
      nodeIds: [rootGroupId],
      totalCount: 1,
    })
  } else {
    let counts: ReturnType<typeof countModelExport> | null = null
    let countError: string | null = null
    try {
      counts = countModelExport(
        measurementDocumentToGroup(document, rootGroupId),
      )
    } catch (error) {
      countError =
        error instanceof Error ? error.message : 'export measurement failed'
    }
    if (counts === null) {
      measurement.state = 'unavailable'
      measurement.reason = countError ?? 'export measurement failed'
      checks.push({
        id: 'export-limits',
        status: 'unavailable',
        message: `export measurement unavailable: ${measurement.reason}`,
        nodeIds: [rootGroupId],
        totalCount: 1,
      })
    } else {
      measurement.state = 'measured'
      measurement.meshes = counts.meshes
      measurement.surfaces = counts.primitives
      if (coverage === 'partial') {
        try {
          const delivered = countModelExport(document)
          measurement.deliveredMeshes = delivered.meshes
          measurement.deliveredSurfaces = delivered.primitives
        } catch {
          // Delivered counts stay null; the partial-coverage diagnostic
          // below still reports the part-level shortfall.
        }
      } else {
        measurement.deliveredMeshes = counts.meshes
        measurement.deliveredSurfaces = counts.primitives
      }

      const problems: string[] = []
      if (limits.maxMeshes !== undefined && counts.meshes > limits.maxMeshes) {
        measurement.exceededFields.push('maxMeshes')
        problems.push(
          `maxMeshes exceeded: meshes ${counts.meshes} exceeds limit ${limits.maxMeshes}`,
        )
      }
      if (limits.maxSurfaces !== undefined && counts.primitives > limits.maxSurfaces) {
        measurement.exceededFields.push('maxSurfaces')
        problems.push(
          `maxSurfaces exceeded: surfaces ${counts.primitives} exceeds limit ${limits.maxSurfaces}`,
        )
      }
      const deliveredNote =
        coverage === 'partial' && measurement.deliveredMeshes !== null
          ? `; partial coverage: delivered document has ${measurement.deliveredMeshes} meshes, ${measurement.deliveredSurfaces} surfaces`
          : ''
      checks.push({
        id: 'export-limits',
        // A measured overage always fails. A partial rig cut can never
        // pass as a deliverable scope: within limits it is only
        // incomplete (measured read-only, not statically exportable).
        status:
          problems.length > 0 ? 'fail' : partialRigCut ? 'incomplete' : 'pass',
        message:
          (problems.length === 0
            ? `meshes ${counts.meshes}, surfaces ${counts.primitives} within limits`
            : problems.join('; ')) + deliveredNote,
        nodeIds: problems.length === 0 ? [] : [rootGroupId],
        totalCount: problems.length === 0 ? 0 : 1,
      })
    }
  }

  if (coverage === 'partial') {
    diagnostics.push({
      code: 'partial-coverage',
      message:
        `measured scope covers ${descendantPartIds.length} of ${document.parts.length} document part(s) under root "${rootGroupId}"; ` +
        `the delivered model-only document includes ${excludedPartIds.length} part(s) outside the selected root` +
        (measurement.deliveredMeshes !== null
          ? ` (delivered: ${measurement.deliveredMeshes} meshes, ${measurement.deliveredSurfaces} surfaces)`
          : ''),
      nodeIds: excludedPartIds.slice(0, MAX_LISTED_NODE_IDS),
    })
  }
  if (partialRigCut) {
    diagnostics.push({
      code: 'partial-shared-rig',
      message:
        `selected root "${rootGroupId}" intersects the Shared Rig but is not its root ("${rig!.rootGroupId}"); ` +
        'static subgroup export of this scope is rejected — counts are a read-only measurement of the selected subtree, not a sliced rig export',
      nodeIds: [rootGroupId],
    })
  }

  return {
    rootGroupId,
    assetId: profile?.assetId ?? null,
    // Legacy verdict: only a hard `fail` check fails it. `incomplete`,
    // `unavailable` and `skipped` are reported explicitly via
    // coverage/measurement instead of being folded into `pass`.
    pass: checks.every((check) => check.status !== 'fail'),
    coverage,
    measurement,
    checks,
    diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS),
  }
}
