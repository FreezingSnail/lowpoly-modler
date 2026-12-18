/**
 * Read-only contact-graph diagnostic for scoped assemblies (2qk.3).
 *
 * The broad phase uses exact transformed world AABBs expanded by the
 * caller's `nearGap`, so an AABB overlap alone is never reported as
 * contact. Each surviving candidate pair runs a triangle-level narrow
 * phase: an exact intersection returns gap 0, otherwise the minimum
 * surface distance between the two meshes is measured. Pairs classify as
 * `contact` (gap within `tolerance`), `near-gap` (gap within `nearGap`)
 * or `clearance` (AABBs overlap but the meshes deliberately clear each
 * other). Only `contact` rows contribute graph edges.
 *
 * Paging and search are bounded. At most
 * {@link MAX_CONTACT_GRAPH_PAIR_CHECKS} scoped pairs and
 * {@link MAX_CONTACT_GRAPH_TRIANGLE_CHECKS} triangle pairs are examined;
 * exhausting either budget stops the search and sets `search.truncated`
 * with an actionable `incompleteReason`. The returned pair page and the
 * ranked assembly page advance together under one revision-pinned
 * cursor. Component, isolated and hidden id lists are individually
 * capped with exact totals beside them.
 *
 * Nothing here mutates the committed document, revision, selection or
 * undo history. Visibility is host session state (`PartViewState`) read
 * only for hidden flags; hidden parts still participate in geometry.
 */

import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
} from './document'
import { isPartHidden, type PartViewState } from './editability'
import { buildGroupLookup, createPartWorldMatrix, type PoseOverrideMap } from '../scene/sceneMath'
import {
  createSurfaceGeometryNode,
  measureSurfacePair,
  surfaceAabbDistanceSq,
  surfaceAabbsOverlap,
  type SurfaceCheckBudget,
  type SurfaceGeometryNode,
} from './surfaceDistance'
import type {
  ContactAssemblyRow,
  ContactGraphComponentRow,
  ContactGraphInspectionQuery,
  ContactGraphInspectionResult,
  ContactGraphMeasurements,
  ContactGraphPairRow,
  ContactGraphSearch,
  ContactRelation,
  ContactSubmissionEstimate,
  ScopedInspectionScope,
} from '../scripting/editDsl'

/** Shared inspection page row cap (mirrors MAX_INSPECTION_PAGE_ROWS). */
const MAX_CONTACT_GRAPH_PAGE_ROWS = 64

/** Absolute geometric epsilon for the narrow phase, in world units. */
const CONTACT_EPS = 1e-7

/** Pair comparisons examined before the search stops as incomplete. */
export const MAX_CONTACT_GRAPH_PAIR_CHECKS = 512

/** Triangle-pair comparisons examined before the search stops as incomplete. */
export const MAX_CONTACT_GRAPH_TRIANGLE_CHECKS = 250_000

/** Bounded component rows returned on every page. */
export const MAX_CONTACT_GRAPH_COMPONENTS = 64

/** Bounded actionable id lists (isolated, unanchored, hidden). */
export const MAX_CONTACT_GRAPH_PART_IDS = 64

/** Anchors accepted by one query. */
export const MAX_CONTACT_GRAPH_ANCHORS = 64

/** Typed diagnostic failure translated to an inspection error by the API. */
export class ContactGraphError extends Error {
  readonly code:
    | 'unknown-part'
    | 'unknown-group'
    | 'invalid-arguments'
    | 'stale-revision'

  constructor(
    code: ContactGraphError['code'],
    message: string,
  ) {
    super(message)
    this.name = 'ContactGraphError'
    this.code = code
  }
}

interface WorldPart extends SurfaceGeometryNode {
  part: PartRecord
  scopedIndex: number
}

function worldPart(
  part: PartRecord,
  scopedIndex: number,
  document: ProjectDocument,
  groupsById: ReadonlyMap<string, GroupRecord>,
  poseOverrides: PoseOverrideMap | undefined,
): WorldPart {
  const matrix = createPartWorldMatrix(
    part,
    document,
    poseOverrides,
    groupsById,
  )
  return {
    ...createSurfaceGeometryNode(part.mesh, matrix),
    part,
    scopedIndex,
  }
}

/** Parts named by one scoped contact-graph query, in document order. */
function resolveScopedParts(
  document: ProjectDocument,
  query: ContactGraphInspectionQuery,
): PartRecord[] {
  if (query.partId !== undefined) {
    const part = document.parts.find(
      (candidate) => candidate.id === query.partId,
    )
    if (part === undefined) {
      throw new ContactGraphError('unknown-part', 'unknown part')
    }
    return [part]
  }
  if (query.groupId !== undefined) {
    const group = document.groups.find(
      (candidate) => candidate.id === query.groupId,
    )
    if (group === undefined) {
      throw new ContactGraphError('unknown-group', 'unknown group')
    }
    if (query.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, query.groupId)
      return document.parts.filter(
        (part) =>
          part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    }
    return document.parts.filter(
      (part) => part.parentGroupId === query.groupId,
    )
  }
  return [...document.parts]
}

function descendantGroupIds(
  document: ProjectDocument,
  rootGroupId: string,
): Set<string> {
  const childrenByParentId = new Map<string, string[]>()
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const siblings = childrenByParentId.get(group.parentGroupId) ?? []
      siblings.push(group.id)
      childrenByParentId.set(group.parentGroupId, siblings)
    }
  }
  const result = new Set<string>()
  const stack = [rootGroupId]
  while (stack.length > 0) {
    const groupId = stack.pop()!
    if (result.has(groupId)) {
      continue
    }
    result.add(groupId)
    for (const childId of childrenByParentId.get(groupId) ?? []) {
      stack.push(childId)
    }
  }
  return result
}

function scopedEcho(query: ContactGraphInspectionQuery): ScopedInspectionScope {
  return {
    groupId: query.groupId ?? null,
    partId: query.partId ?? null,
    includeDescendants: query.includeDescendants ?? false,
  }
}

function ancestorGroupIds(
  part: PartRecord,
  groupsById: ReadonlyMap<string, GroupRecord>,
): Set<string> {
  const result = new Set<string>()
  let parentId = part.parentGroupId
  const visited = new Set<string>()
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId)
    const parent = groupsById.get(parentId)
    if (parent === undefined) {
      break
    }
    result.add(parent.id)
    parentId = parent.parentGroupId
  }
  return result
}

function listedGroups(
  document: ProjectDocument,
  query: ContactGraphInspectionQuery,
  scoped: readonly PartRecord[],
): GroupRecord[] {
  if (query.partId !== undefined) {
    const parentId = scoped[0]?.parentGroupId
    if (parentId === null || parentId === undefined) {
      return []
    }
    const parent = document.groups.find((group) => group.id === parentId)
    return parent === undefined ? [] : [parent]
  }
  if (query.groupId !== undefined) {
    if (query.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, query.groupId)
      return document.groups.filter((group) => groupIds.has(group.id))
    }
    const group = document.groups.find(
      (candidate) => candidate.id === query.groupId,
    )
    return group === undefined ? [] : [group]
  }
  return [...document.groups]
}

function estimateFor(
  parts: readonly PartRecord[],
): ContactSubmissionEstimate {
  let faceCount = 0
  let triangleCount = 0
  let vertexCount = 0
  for (const part of parts) {
    faceCount += part.mesh.faces.length
    vertexCount += part.mesh.vertices.length
    for (const face of part.mesh.faces) {
      triangleCount += Math.max(0, face.vertexIds.length - 2)
    }
  }
  return {
    label: 'estimated-submission',
    measured: false,
    basis: 'geometry-counts',
    partCount: parts.length,
    faceCount,
    triangleCount,
    vertexCount,
  }
}

function pageOffset(
  cursor: ContactGraphInspectionQuery['cursor'],
  total: number,
): number {
  const offset = cursor?.offset ?? 0
  if (cursor !== undefined && offset >= total) {
    throw new ContactGraphError(
      'invalid-arguments',
      'cursor offset is outside the current result set',
    )
  }
  return offset
}

function unionFind(size: number): {
  find: (value: number) => number
  union: (first: number, second: number) => void
} {
  const parent = Array.from({ length: size }, (_, index) => index)
  const find = (value: number): number => {
    let root = value
    while (parent[root] !== root) {
      root = parent[root]
    }
    let current = value
    while (parent[current] !== current) {
      const next = parent[current]
      parent[current] = root
      current = next
    }
    return root
  }
  return {
    find,
    union: (first, second) => {
      const firstRoot = find(first)
      const secondRoot = find(second)
      if (firstRoot !== secondRoot) {
        parent[secondRoot] = firstRoot
      }
    },
  }
}

function relationFor(gap: number, tolerance: number, nearGap: number): ContactRelation {
  if (gap <= tolerance + CONTACT_EPS) {
    return 'contact'
  }
  return gap <= nearGap + CONTACT_EPS ? 'near-gap' : 'clearance'
}

/**
 * Run one contact-graph query against a committed document. Unknown part
 * scopes and anchors fail `unknown-part`; a stale cursor fails
 * `stale-revision`; malformed tolerance/nearGap relationships fail
 * `invalid-arguments`. Read-only.
 */
export function inspectContactGraph(
  document: ProjectDocument,
  revision: number,
  query: ContactGraphInspectionQuery,
  partViewState: PartViewState,
  poseOverrides?: PoseOverrideMap,
): ContactGraphInspectionResult {
  if (query.cursor !== undefined && query.cursor.revision !== revision) {
    throw new ContactGraphError(
      'stale-revision',
      'inspection cursor belongs to another revision',
    )
  }
  const tolerance = query.tolerance ?? 0
  const nearGap = query.nearGap ?? 0.05
  if (nearGap < tolerance) {
    throw new ContactGraphError(
      'invalid-arguments',
      'nearGap must be greater than or equal to tolerance',
    )
  }

  const parts = resolveScopedParts(document, query)
  const scopedIds = new Set(parts.map((part) => part.id))
  const anchorIds = query.anchorIds ?? []
  for (const anchorId of anchorIds) {
    if (!document.parts.some((part) => part.id === anchorId)) {
      throw new ContactGraphError('unknown-part', `unknown anchor "${anchorId}"`)
    }
    if (!scopedIds.has(anchorId)) {
      throw new ContactGraphError(
        'invalid-arguments',
        `anchor "${anchorId}" is outside the query scope`,
      )
    }
  }

  const groupsById = buildGroupLookup(document)
  const worlds = parts.map((part, scopedIndex) =>
    worldPart(part, scopedIndex, document, groupsById, poseOverrides),
  )
  const hiddenFlags = worlds.map((world) =>
    isPartHidden(world.part.id, partViewState),
  )
  const ancestorSets = worlds.map((world) =>
    ancestorGroupIds(world.part, groupsById),
  )

  const pairRows: ContactGraphPairRow[] = []
  const contactEdges: Array<[number, number]> = []
  let pairChecksPerformed = 0
  let triangleChecksPerformed = 0
  let pairBudgetHit = false
  const budget: SurfaceCheckBudget = {
    remaining: MAX_CONTACT_GRAPH_TRIANGLE_CHECKS,
  }

  outer: for (let firstIndex = 0; firstIndex < worlds.length; firstIndex += 1) {
    for (
      let secondIndex = firstIndex + 1;
      secondIndex < worlds.length;
      secondIndex += 1
    ) {
      if (pairChecksPerformed >= MAX_CONTACT_GRAPH_PAIR_CHECKS) {
        pairBudgetHit = true
        break outer
      }
      pairChecksPerformed += 1
      const first = worlds[firstIndex]
      const second = worlds[secondIndex]
      if (
        surfaceAabbDistanceSq(first.bounds, second.bounds)
        > (nearGap + CONTACT_EPS) * (nearGap + CONTACT_EPS)
      ) {
        continue
      }

      triangleChecksPerformed += 0
      const before = budget.remaining
      const measured = measureSurfacePair(first, second, budget)
      triangleChecksPerformed += before - budget.remaining
      if (measured.distanceSq === Infinity) {
        continue
      }
      const gap = Math.sqrt(Math.max(0, measured.distanceSq))
      const relation = relationFor(gap, tolerance, nearGap)
      const complete = measured.complete
      const row: ContactGraphPairRow = {
        pairId: `${first.part.id}::${second.part.id}`,
        partIds: [first.part.id, second.part.id],
        relation,
        boundsOverlap: surfaceAabbsOverlap(first.bounds, second.bounds),
        gap,
        contactPoint: measured.point === null
          ? null
          : {
              x: measured.point.x,
              y: measured.point.y,
              z: measured.point.z,
            },
        hiddenPartIds: [
          ...(hiddenFlags[firstIndex] ? [first.part.id] : []),
          ...(hiddenFlags[secondIndex] ? [second.part.id] : []),
        ],
        complete,
      }
      pairRows.push(row)
      if (relation === 'contact') {
        contactEdges.push([firstIndex, secondIndex])
      }
      if (!complete) {
        break outer
      }
    }
  }

  const triangleBudgetHit =
    budget.remaining <= 0 && !pairBudgetHit
  const truncated = pairBudgetHit || triangleBudgetHit
  const incompleteReason = pairBudgetHit
    ? 'pair-budget' as const
    : triangleBudgetHit
      ? 'triangle-budget' as const
      : null

  const components = unionFind(worlds.length)
  for (const [first, second] of contactEdges) {
    components.union(first, second)
  }
  const componentIndices = new Map<number, number[]>()
  for (let index = 0; index < worlds.length; index += 1) {
    const root = components.find(index)
    const members = componentIndices.get(root) ?? []
    members.push(index)
    componentIndices.set(root, members)
  }

  const anchorIndices = anchorIds.map((anchorId) =>
    worlds.findIndex((world) => world.part.id === anchorId),
  )
  const anchoredRoots = new Set<number>()
  for (const index of anchorIndices) {
    if (index >= 0) {
      anchoredRoots.add(components.find(index))
    }
  }
  const degree = new Array<number>(worlds.length).fill(0)
  for (const [first, second] of contactEdges) {
    degree[first] += 1
    degree[second] += 1
  }
  const anchorsProvided = anchorIds.length > 0
  const unanchoredIndices = anchorsProvided
    ? worlds
        .map((_, index) => index)
        .filter(
          (index) => !anchoredRoots.has(components.find(index)),
        )
    : []
  let unanchoredComponentCount = 0
  if (anchorsProvided) {
    const roots = new Set<number>()
    for (const index of unanchoredIndices) {
      roots.add(components.find(index))
    }
    unanchoredComponentCount = roots.size
  }

  const isolatedIndices = worlds
    .map((_, index) => index)
    .filter((index) => degree[index] === 0)
  const hiddenIndices = worlds
    .map((_, index) => index)
    .filter((index) => hiddenFlags[index])

  let measurementTriangleCount = 0
  let measurementVertexCount = 0
  let measurementPolygonCount = 0
  for (const part of parts) {
    measurementPolygonCount += part.mesh.faces.length
    measurementVertexCount += part.mesh.vertices.length
    for (const face of part.mesh.faces) {
      measurementTriangleCount += Math.max(0, face.vertexIds.length - 2)
    }
  }

  const relationCount = (relation: ContactRelation): number =>
    pairRows.filter((row) => row.relation === relation).length

  const measurements: ContactGraphMeasurements = {
    measured: true,
    scopedPartCount: parts.length,
    hiddenPartCount: hiddenIndices.length,
    polygonCount: measurementPolygonCount,
    triangleCount: measurementTriangleCount,
    vertexCount: measurementVertexCount,
    candidatePairCount: pairRows.length,
    contactPairCount: relationCount('contact'),
    nearGapPairCount: relationCount('near-gap'),
    clearancePairCount: relationCount('clearance'),
    isolatedPartCount: isolatedIndices.length,
    componentCount: componentIndices.size,
    anchoredPartCount: anchorsProvided
      ? worlds.length - unanchoredIndices.length
      : 0,
    unanchoredPartCount: unanchoredIndices.length,
  }

  const search: ContactGraphSearch = {
    pairChecksPerformed,
    triangleChecksPerformed,
    pairCheckBudget: MAX_CONTACT_GRAPH_PAIR_CHECKS,
    triangleCheckBudget: MAX_CONTACT_GRAPH_TRIANGLE_CHECKS,
    truncated,
    incompleteReason,
  }

  const assemblyGroups = listedGroups(document, query, parts)
  const groupDocumentIndex = new Map(
    document.groups.map((group, index) => [group.id, index] as const),
  )
  const assemblies: ContactAssemblyRow[] = assemblyGroups
    .map((group) => {
      const memberIndices: number[] = []
      worlds.forEach((_, index) => {
        if (ancestorSets[index].has(group.id)) {
          memberIndices.push(index)
        }
      })
      const memberSet = new Set(memberIndices)
      const groupComponents = unionFind(worlds.length)
      for (const [first, second] of contactEdges) {
        if (memberSet.has(first) && memberSet.has(second)) {
          groupComponents.union(first, second)
        }
      }
      const roots = new Set<number>()
      for (const index of memberIndices) {
        roots.add(groupComponents.find(index))
      }
      let contactPairCount = 0
      for (const [first, second] of contactEdges) {
        if (memberSet.has(first) && memberSet.has(second)) {
          contactPairCount += 1
        }
      }
      const memberParts = memberIndices.map((index) => worlds[index].part)
      const estimate = estimateFor(memberParts)
      return {
        groupId: group.id,
        name: group.name,
        parentGroupId: group.parentGroupId,
        partCount: memberIndices.length,
        hiddenPartCount: memberIndices.filter((index) => hiddenFlags[index]).length,
        polygonCount: estimate.faceCount,
        triangleCount: estimate.triangleCount,
        vertexCount: estimate.vertexCount,
        contactPairCount,
        componentCount: roots.size,
        isolatedPartCount: memberIndices.filter(
          (index) => degree[index] === 0,
        ).length,
        anchored: anchorsProvided
          ? memberIndices.every((index) =>
              anchoredRoots.has(components.find(index)),
            )
          : false,
        estimate,
      }
    })
    .sort((first, second) => {
      const byTriangles = second.triangleCount - first.triangleCount
      return byTriangles !== 0
        ? byTriangles
        : groupDocumentIndex.get(first.groupId)! -
            groupDocumentIndex.get(second.groupId)!
    })

  const componentRows: ContactGraphComponentRow[] = [...componentIndices.values()]
    .map((members) => {
      const sorted = [...members].sort((first, second) => first - second)
      const partIds = sorted.map((index) => worlds[index].part.id)
      let contactPairCount = 0
      const memberSet = new Set(members)
      for (const [first, second] of contactEdges) {
        if (memberSet.has(first) && memberSet.has(second)) {
          contactPairCount += 1
        }
      }
      return {
        componentId: partIds[0],
        partIds: partIds.slice(0, MAX_CONTACT_GRAPH_PART_IDS),
        partCount: partIds.length,
        contactPairCount,
        anchored: anchoredRoots.has(components.find(sorted[0])),
        partIdsTruncated: partIds.length > MAX_CONTACT_GRAPH_PART_IDS,
      }
    })
    .sort((first, second) => first.componentId.localeCompare(second.componentId))

  const isolateIds = isolatedIndices
    .map((index) => worlds[index].part.id)
    .sort((first, second) => first.localeCompare(second))
  const unanchoredIds = unanchoredIndices
    .map((index) => worlds[index].part.id)
    .sort((first, second) => first.localeCompare(second))
  const hiddenIds = hiddenIndices
    .map((index) => worlds[index].part.id)
    .sort((first, second) => first.localeCompare(second))

  const rowCount = Math.max(pairRows.length, assemblies.length)
  const offset = pageOffset(query.cursor, rowCount)
  const pairsRemain = offset < pairRows.length
  const assembliesRemain = offset < assemblies.length
  const fittingPairs = Math.min(
    MAX_CONTACT_GRAPH_PAGE_ROWS,
    pairRows.length - offset,
  )
  const fittingAssemblies = Math.min(
    MAX_CONTACT_GRAPH_PAGE_ROWS,
    assemblies.length - offset,
  )
  const pageCount =
    pairsRemain && assembliesRemain
      ? Math.min(fittingPairs, fittingAssemblies)
      : Math.max(fittingPairs, fittingAssemblies)
  const nextOffset = offset + pageCount

  return {
    kind: 'contact-graph',
    revision,
    scope: scopedEcho(query),
    pose: {
      clipId: query.clipId ?? null,
      frame: query.frame ?? null,
    },
    tolerance,
    nearGap,
    anchors: {
      provided: anchorsProvided,
      anchorIds: [...anchorIds],
      anchoredPartCount: measurements.anchoredPartCount,
      unanchoredPartCount: measurements.unanchoredPartCount,
      unanchoredComponentCount,
      unanchoredPartIds: unanchoredIds.slice(0, MAX_CONTACT_GRAPH_PART_IDS),
      unanchoredPartIdsTruncated:
        unanchoredIds.length > MAX_CONTACT_GRAPH_PART_IDS,
    },
    measurements,
    estimate: estimateFor(parts),
    search,
    pairs: pairRows.slice(offset, nextOffset),
    assemblies: assemblies.slice(offset, nextOffset),
    components: componentRows.slice(0, MAX_CONTACT_GRAPH_COMPONENTS),
    totalComponentCount: componentRows.length,
    componentsTruncated:
      componentRows.length > MAX_CONTACT_GRAPH_COMPONENTS,
    isolatedPartIds: isolateIds.slice(0, MAX_CONTACT_GRAPH_PART_IDS),
    isolatedPartIdsTruncated:
      isolateIds.length > MAX_CONTACT_GRAPH_PART_IDS,
    hiddenPartIds: hiddenIds.slice(0, MAX_CONTACT_GRAPH_PART_IDS),
    hiddenPartIdsTruncated:
      hiddenIds.length > MAX_CONTACT_GRAPH_PART_IDS,
    nextCursor:
      nextOffset < pairRows.length || nextOffset < assemblies.length
        ? { revision, offset: nextOffset }
        : null,
  }
}
