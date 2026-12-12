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
import { scopeDocumentToGroup } from './sceneExport'

export interface AssetCheckLimits {
  maxSpanM?: number
  maxMeshes?: number
  maxSurfaces?: number
}

export type AssetCheckStatus = 'pass' | 'fail' | 'skipped'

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
  pass: boolean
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

  // 6. Export limits on the scoped root document.
  if (limits.maxMeshes === undefined && limits.maxSurfaces === undefined) {
    checks.push({
      id: 'export-limits',
      status: 'skipped',
      message: 'no mesh/surface limits supplied',
      nodeIds: [],
      totalCount: 0,
    })
  } else {
    let counts: ReturnType<typeof countModelExport> | null = null
    let scopeError: string | null = null
    try {
      counts = countModelExport(scopeDocumentToGroup(document, rootGroupId))
    } catch (error) {
      scopeError = error instanceof Error ? error.message : 'export scope unavailable'
    }
    if (counts === null) {
      checks.push({
        id: 'export-limits',
        status: 'fail',
        message: scopeError ?? 'export scope unavailable',
        nodeIds: [rootGroupId],
        totalCount: 1,
      })
    } else {
      const problems: string[] = []
      if (limits.maxMeshes !== undefined && counts.meshes > limits.maxMeshes) {
        problems.push(
          `meshes ${counts.meshes} exceeds limit ${limits.maxMeshes}`,
        )
      }
      if (limits.maxSurfaces !== undefined && counts.primitives > limits.maxSurfaces) {
        problems.push(
          `surfaces ${counts.primitives} exceeds limit ${limits.maxSurfaces}`,
        )
      }
      checks.push({
        id: 'export-limits',
        status: problems.length === 0 ? 'pass' : 'fail',
        message:
          problems.length === 0
            ? `meshes ${counts.meshes}, surfaces ${counts.primitives} within limits`
            : problems.join('; '),
        nodeIds: problems.length === 0 ? [] : [rootGroupId],
        totalCount: problems.length === 0 ? 0 : 1,
      })
    }
  }

  return {
    rootGroupId,
    assetId: profile?.assetId ?? null,
    pass: checks.every((check) => check.status !== 'fail'),
    checks,
    diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS),
  }
}
