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

import * as THREE from 'three'

import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'
import { faceNormal, triangulateFace } from './faceGeometry'
import { isPartHidden, type PartViewState } from './editability'
import { buildGroupLookup, createPartWorldMatrix, type PoseOverrideMap } from '../scene/sceneMath'
import { triangleIntersectionPoint, type WorldTriangle } from '../scripting/sceneIntersections'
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

interface Aabb {
  min: Vec3
  max: Vec3
}

interface ContactTriangle {
  a: THREE.Vector3
  b: THREE.Vector3
  c: THREE.Vector3
}

interface WorldPart {
  part: PartRecord
  scopedIndex: number
  matrix: THREE.Matrix4
  bounds: Aabb
  triangles: ContactTriangle[] | null
}

interface DistancePair {
  distanceSq: number
  first: THREE.Vector3
  second: THREE.Vector3
}

interface PairMeasurement {
  distanceSq: number
  point: THREE.Vector3 | null
  complete: boolean
}

interface TriangleBudget {
  remaining: number
}

function emptyBounds(): Aabb {
  return {
    min: { x: Infinity, y: Infinity, z: Infinity },
    max: { x: -Infinity, y: -Infinity, z: -Infinity },
  }
}

function expandBounds(bounds: Aabb, point: Vec3): void {
  bounds.min.x = Math.min(bounds.min.x, point.x)
  bounds.min.y = Math.min(bounds.min.y, point.y)
  bounds.min.z = Math.min(bounds.min.z, point.z)
  bounds.max.x = Math.max(bounds.max.x, point.x)
  bounds.max.y = Math.max(bounds.max.y, point.y)
  bounds.max.z = Math.max(bounds.max.z, point.z)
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
  const bounds = emptyBounds()
  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(matrix)
    expandBounds(bounds, { x: point.x, y: point.y, z: point.z })
  }
  return { part, scopedIndex, matrix, bounds, triangles: null }
}

function trianglesFor(node: WorldPart): ContactTriangle[] {
  if (node.triangles !== null) {
    return node.triangles
  }
  const positionsById = new Map(
    node.part.mesh.vertices.map(
      (vertex) => [vertex.id, vertex.position] as const,
    ),
  )
  const triangles: ContactTriangle[] = []
  for (const face of node.part.mesh.faces) {
    const corners: Vec3[] = []
    let complete = true
    for (const vertexId of face.vertexIds) {
      const position = positionsById.get(vertexId)
      if (position === undefined) {
        complete = false
        break
      }
      corners.push(position)
    }
    if (!complete || corners.length < 3) {
      continue
    }
    const normal = faceNormal(corners, 1e-12)
    if (normal === null) {
      continue
    }
    for (const indices of triangulateFace(corners, normal)) {
      const points = indices.map((index) => {
        const position = corners[index]
        return new THREE.Vector3(
          position.x,
          position.y,
          position.z,
        ).applyMatrix4(node.matrix)
      })
      triangles.push({ a: points[0], b: points[1], c: points[2] })
    }
  }
  node.triangles = triangles
  return triangles
}

function triangleBounds(triangle: ContactTriangle): Aabb {
  return {
    min: {
      x: Math.min(triangle.a.x, triangle.b.x, triangle.c.x),
      y: Math.min(triangle.a.y, triangle.b.y, triangle.c.y),
      z: Math.min(triangle.a.z, triangle.b.z, triangle.c.z),
    },
    max: {
      x: Math.max(triangle.a.x, triangle.b.x, triangle.c.x),
      y: Math.max(triangle.a.y, triangle.b.y, triangle.c.y),
      z: Math.max(triangle.a.z, triangle.b.z, triangle.c.z),
    },
  }
}

function aabbDistanceSq(first: Aabb, second: Aabb): number {
  const dx = Math.max(
    0,
    first.min.x - second.max.x,
    second.min.x - first.max.x,
  )
  const dy = Math.max(
    0,
    first.min.y - second.max.y,
    second.min.y - first.max.y,
  )
  const dz = Math.max(
    0,
    first.min.z - second.max.z,
    second.min.z - first.max.z,
  )
  return dx * dx + dy * dy + dz * dz
}

function aabbsOverlap(first: Aabb, second: Aabb): boolean {
  return (
    first.max.x >= second.min.x - CONTACT_EPS
    && second.max.x >= first.min.x - CONTACT_EPS
    && first.max.y >= second.min.y - CONTACT_EPS
    && second.max.y >= first.min.y - CONTACT_EPS
    && first.max.z >= second.min.z - CONTACT_EPS
    && second.max.z >= first.min.z - CONTACT_EPS
  )
}

/** Closest point on a triangle to `point` (Real-Time Collision Detection). */
function closestPointOnTriangle(
  point: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
): THREE.Vector3 {
  const ab = new THREE.Vector3().subVectors(b, a)
  const ac = new THREE.Vector3().subVectors(c, a)
  const ap = new THREE.Vector3().subVectors(point, a)
  const d1 = ab.dot(ap)
  const d2 = ac.dot(ap)
  if (d1 <= 0 && d2 <= 0) {
    return a.clone()
  }

  const bp = new THREE.Vector3().subVectors(point, b)
  const d3 = ab.dot(bp)
  const d4 = ac.dot(bp)
  if (d3 >= 0 && d4 <= d3) {
    return b.clone()
  }

  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    return a.clone().addScaledVector(ab, v)
  }

  const cp = new THREE.Vector3().subVectors(point, c)
  const d5 = ab.dot(cp)
  const d6 = ac.dot(cp)
  if (d6 >= 0 && d5 <= d6) {
    return c.clone()
  }

  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    return a.clone().addScaledVector(ac, w)
  }

  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    return b.clone().addScaledVector(new THREE.Vector3().subVectors(c, b), w)
  }

  const denominator = 1 / (va + vb + vc)
  const v = vb * denominator
  const w = vc * denominator
  return a.clone().addScaledVector(ab, v).addScaledVector(ac, w)
}

/** Closest points between two segments (degenerate segments included). */
function closestPointsBetweenSegments(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): DistancePair {
  const d1 = new THREE.Vector3().subVectors(q1, p1)
  const d2 = new THREE.Vector3().subVectors(q2, p2)
  const r = new THREE.Vector3().subVectors(p1, p2)
  const a = d1.dot(d1)
  const e = d2.dot(d2)
  const f = d2.dot(r)

  let s: number
  let t: number
  if (a <= CONTACT_EPS && e <= CONTACT_EPS) {
    s = 0
    t = 0
  } else if (a <= CONTACT_EPS) {
    s = 0
    t = THREE.MathUtils.clamp(f / e, 0, 1)
  } else {
    const c = d1.dot(r)
    if (e <= CONTACT_EPS) {
      t = 0
      s = THREE.MathUtils.clamp(-c / a, 0, 1)
    } else {
      const b = d1.dot(d2)
      const denominator = a * e - b * b
      s = denominator !== 0
        ? THREE.MathUtils.clamp((b * f - c * e) / denominator, 0, 1)
        : 0
      t = (b * s + f) / e
      if (t < 0) {
        t = 0
        s = THREE.MathUtils.clamp(-c / a, 0, 1)
      } else if (t > 1) {
        t = 1
        s = THREE.MathUtils.clamp((b - c) / a, 0, 1)
      }
    }
  }

  const first = p1.clone().addScaledVector(d1, s)
  const second = p2.clone().addScaledVector(d2, t)
  return {
    distanceSq: first.distanceToSquared(second),
    first,
    second,
  }
}

function pointTrianglePair(
  point: THREE.Vector3,
  triangle: ContactTriangle,
): DistancePair {
  const closest = closestPointOnTriangle(
    point,
    triangle.a,
    triangle.b,
    triangle.c,
  )
  return {
    distanceSq: point.distanceToSquared(closest),
    first: point,
    second: closest,
  }
}

function triangleEdges(
  triangle: ContactTriangle,
): Array<[THREE.Vector3, THREE.Vector3]> {
  return [
    [triangle.a, triangle.b],
    [triangle.b, triangle.c],
    [triangle.c, triangle.a],
  ]
}

/** Minimum distance between two disjoint triangles and its closest points. */
function closestTrianglePair(
  first: ContactTriangle,
  second: ContactTriangle,
): DistancePair {
  let best: DistancePair = {
    distanceSq: Infinity,
    first: first.a.clone(),
    second: second.a.clone(),
  }
  const consider = (candidate: DistancePair): void => {
    if (candidate.distanceSq < best.distanceSq) {
      best = candidate
    }
  }

  consider(pointTrianglePair(first.a, second))
  consider(pointTrianglePair(first.b, second))
  consider(pointTrianglePair(first.c, second))
  consider(pointTrianglePair(second.a, first))
  consider(pointTrianglePair(second.b, first))
  consider(pointTrianglePair(second.c, first))

  for (const [firstStart, firstEnd] of triangleEdges(first)) {
    for (const [secondStart, secondEnd] of triangleEdges(second)) {
      consider(
        closestPointsBetweenSegments(
          firstStart,
          firstEnd,
          secondStart,
          secondEnd,
        ),
      )
      if (best.distanceSq <= CONTACT_EPS * CONTACT_EPS) {
        return best
      }
    }
  }
  return best
}

function measurePair(
  first: WorldPart,
  second: WorldPart,
  budget: TriangleBudget,
): PairMeasurement {
  let bestDistanceSq = Infinity
  let bestPoint: THREE.Vector3 | null = null
  let complete = true

  const firstTriangles = trianglesFor(first)
  const secondTriangles = trianglesFor(second)
  const secondBounds = secondTriangles.map(triangleBounds)

  outer: for (const firstTriangle of firstTriangles) {
    const firstTriangleBounds = triangleBounds(firstTriangle)
    for (let index = 0; index < secondTriangles.length; index += 1) {
      if (budget.remaining <= 0) {
        complete = false
        break outer
      }
      budget.remaining -= 1
      const secondTriangle = secondTriangles[index]
      if (
        aabbDistanceSq(firstTriangleBounds, secondBounds[index]) >= bestDistanceSq
      ) {
        continue
      }
      const hit = triangleIntersectionPoint(
        firstTriangle as WorldTriangle,
        secondTriangle as WorldTriangle,
      )
      if (hit !== null) {
        return { distanceSq: 0, point: hit, complete: true }
      }
      const closest = closestTrianglePair(firstTriangle, secondTriangle)
      if (closest.distanceSq < bestDistanceSq) {
        bestDistanceSq = closest.distanceSq
        bestPoint = new THREE.Vector3()
          .addVectors(closest.first, closest.second)
          .multiplyScalar(0.5)
        if (bestDistanceSq <= CONTACT_EPS * CONTACT_EPS) {
          break outer
        }
      }
    }
  }

  return {
    distanceSq: bestDistanceSq,
    point: bestPoint,
    complete,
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
  const budget: TriangleBudget = {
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
        aabbDistanceSq(first.bounds, second.bounds)
        > (nearGap + CONTACT_EPS) * (nearGap + CONTACT_EPS)
      ) {
        continue
      }

      triangleChecksPerformed += 0
      const before = budget.remaining
      const measured = measurePair(first, second, budget)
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
        boundsOverlap: aabbsOverlap(first.bounds, second.bounds),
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
