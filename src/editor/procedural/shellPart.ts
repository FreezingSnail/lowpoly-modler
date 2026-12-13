/**
 * M06: shell a planar sheet into a closed thin solid for `shell-part`.
 *
 * Pure geometry: the supported part is a single connected, consistently
 * wound planar sheet of solid (unmapped) faces with exactly one simple
 * convex boundary cycle — a quad plate, a triangulated panel, a grid of
 * quads. The sheet keeps its front faces and ids verbatim; one inner
 * vertex is generated per original vertex, offset inward (against the
 * sheet normal) by `thickness`; every source face gets a reversed inner
 * copy on the inner vertices; and only boundary edges are bridged with
 * rim quads `[from, from', to', to]`. Because the inner copy reuses the
 * indexed vertices (never per-polygon offsets), neighbouring faces share
 * inner vertices along shared edges and no gaps open. Inner and rim
 * faces copy the appearance of their source face (front copies for the
 * reversed surface, the boundary edge's owning face for rims), so with
 * mapped input rejected the rim is a deterministic solid.
 *
 * Eligibility is decided from the indexed boundary cycles: every
 * undirected edge carries at most two faces and is never walked twice in
 * the same direction (duplicate edges and flipped faces reject),
 * interior edges pair opposite walks, boundary edges form one cycle
 * covering every boundary vertex exactly once (holes and pinch vertices
 * reject), and the cycle's projected turns share one sign with matching
 * shoelace orientation (concave or self-crossing boundaries reject).
 * All vertices must lie in the sheet plane (nonplanar input rejects)
 * and every original vertex must be referenced. Full replacement counts
 * (duplicated surface plus perimeter bridges) are preflighted against
 * the generated-mesh caps before any allocation, and the built solid is
 * re-checked for closed directed incidence and a positive signed volume
 * before the plan is returned. Inputs are never mutated; original
 * vertex and front face objects are retained by reference.
 */

import { canonicalEdgeVertexIds, meshEdgeKey } from '../meshAdjacency'
import type { ProfileIssue } from './profileTaper'

export type { ProfileIssue }

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export interface ShellVec3 {
  x: number
  y: number
  z: number
}

/** Minimal structural vertex (satisfied by MeshVertex). */
export interface ShellVertexLike {
  id: string
  position: ShellVec3
}

/**
 * Minimal structural face (satisfied by the stored Face shapes). Extra
 * fields (baseColor, materialId, shading flags, ...) pass through on
 * every rebuilt inner/rim face untouched. Mapped faces (non-null
 * textureId, slot or uvs) are rejected by this version.
 */
export interface ShellFaceLike {
  id: string
  vertexIds: readonly string[]
  textureId: string | null
  slot: number | null
  uvs: readonly { u: number; v: number }[] | null
}

/**
 * Replacement-mesh caps mirroring the generated-mesh budgets
 * (`MAX_GENERATED_MESH_*` in `src/editor/generatedMesh.ts`); the
 * scripting tests pin the two sets equal. The full replacement mesh
 * (front + inner + rim) must fit inside them.
 */
export const MAX_SHELLED_VERTICES = 8192
export const MAX_SHELLED_FACES = 4096
export const MAX_SHELLED_CORNERS = 16384

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class ShellPartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'ShellPartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new ShellPartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function unsupported(path: string, message: string): never {
  return fail(issue('unsupported-shell', path, message))
}

function collapsed(message: string): never {
  return fail(issue('collapsed-shell', 'thickness', message))
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate a shell thickness without throwing; null means usable.
 * Requires a finite number strictly greater than zero.
 */
export function validateShellThickness(thickness: number): ProfileIssue | null {
  if (!isFiniteNumber(thickness) || thickness <= 0) {
    return issue(
      'invalid-shell-thickness',
      'thickness',
      'thickness must be a finite number greater than zero',
    )
  }
  return null
}

export interface ShellSpec {
  /** Solid thickness in part-local units; the inner copy sits this far
   *  inward (against the sheet normal) from the front surface. */
  thickness: number
}

/** Full replacement counts, computed before anything is allocated. */
export interface ShellCounts {
  /** Replacement vertex count (originals + one inner per original). */
  vertices: number
  /** Replacement face count (front + inner copies + rim bridges). */
  faces: number
  /** Replacement corner count. */
  corners: number
  /** Generated inner vertices: one per original vertex. */
  insertedVertices: number
  /** Generated faces beyond the retained front: innerFaces + rimFaces. */
  newFaces: number
  /** Reversed inner copies, one per source face. */
  innerFaces: number
  /** Rim bridges, one per boundary edge. */
  rimFaces: number
  /** Edges of the single boundary cycle that gets bridged. */
  boundaryEdges: number
  /** Source vertex count. */
  sourceVertices: number
  /** Source face count. */
  sourceFaces: number
}

export interface ShellPlan<
  V extends ShellVertexLike = ShellVertexLike,
  F extends ShellFaceLike = ShellFaceLike,
> {
  /** Originals (exact objects) followed by generated inner vertices. */
  vertices: V[]
  /** Front faces (exact objects), inner copies, then rim bridges. */
  faces: F[]
  /** Inner vertex ids in stored-vertex order. */
  insertedVertexIds: string[]
  /** Generated face ids in output order (inner copies, then rims). */
  changedFaceIds: string[]
  /** Preflighted full replacement counts. */
  counts: ShellCounts
  /** Unit sheet normal (the front winding direction). */
  normal: ShellVec3
  /** Boundary cycle vertex ids in traversal order. */
  boundaryVertexIds: string[]
}

interface FaceInfo<F extends ShellFaceLike> {
  face: F
  faceIndex: number
  unitNormal: ShellVec3
  diagonal: number
}

interface BoundaryEdge {
  fromId: string
  toId: string
  faceIndex: number
}

interface Classification<V extends ShellVertexLike, F extends ShellFaceLike> {
  vertices: readonly V[]
  faces: readonly F[]
  byId: Map<string, V>
  normal: ShellVec3
  boundary: BoundaryEdge[]
  boundaryVertexIds: string[]
  sourceCorners: number
}

function sub(a: ShellVec3, b: ShellVec3): ShellVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function cross(a: ShellVec3, b: ShellVec3): ShellVec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function dot(a: ShellVec3, b: ShellVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function length(a: ShellVec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

/** Newell normal of a corner loop given its positions in order. */
function newell(loop: readonly ShellVec3[]): ShellVec3 {
  const normal: ShellVec3 = { x: 0, y: 0, z: 0 }
  for (let i = 0; i < loop.length; i += 1) {
    const c = cross(loop[i], loop[(i + 1) % loop.length])
    normal.x += c.x
    normal.y += c.y
    normal.z += c.z
  }
  return normal
}

function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) suffix += 1
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

type SparseAxis = 'x' | 'y' | 'z'

/** Dominant-axis projection (drop the axis the normal mostly points along). */
function projected(
  loop: readonly ShellVec3[],
  normal: ShellVec3,
): Array<{ u: number; v: number }> {
  const dominant: SparseAxis =
    Math.abs(normal.x) >= Math.abs(normal.y) && Math.abs(normal.x) >= Math.abs(normal.z)
      ? 'x'
      : Math.abs(normal.y) >= Math.abs(normal.z)
        ? 'y'
        : 'z'
  const drop: SparseAxis[] = (['x', 'y', 'z'] as SparseAxis[]).filter(
    (a) => a !== dominant,
  ) as SparseAxis[]
  return loop.map((p) => ({ u: p[drop[0]], v: p[drop[1]] }))
}

function orient(
  a: { u: number; v: number },
  b: { u: number; v: number },
  c: { u: number; v: number },
): number {
  return (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u)
}

function onSegment(
  a: { u: number; v: number },
  p: { u: number; v: number },
  b: { u: number; v: number },
): boolean {
  return (
    p.u >= Math.min(a.u, b.u) && p.u <= Math.max(a.u, b.u) &&
    p.v >= Math.min(a.v, b.v) && p.v <= Math.max(a.v, b.v)
  )
}

/** Inclusive segment intersection for projected face loops. */
function segmentsIntersect(
  p1: { u: number; v: number },
  p2: { u: number; v: number },
  p3: { u: number; v: number },
  p4: { u: number; v: number },
  tol: number,
): boolean {
  const sign = (v: number): number => (v > tol ? 1 : v < -tol ? -1 : 0)
  const o1 = sign(orient(p1, p2, p3))
  const o2 = sign(orient(p1, p2, p4))
  const o3 = sign(orient(p3, p4, p1))
  const o4 = sign(orient(p3, p4, p2))
  if (o1 !== o2 && o3 !== o4 && o1 !== 0 && o3 !== 0) return true
  if (o1 === 0 && onSegment(p1, p3, p2)) return true
  if (o2 === 0 && onSegment(p1, p4, p2)) return true
  if (o3 === 0 && onSegment(p3, p1, p4)) return true
  if (o4 === 0 && onSegment(p3, p2, p4)) return true
  return false
}

/**
 * Classify a mesh as one shellable planar sheet or reject it as
 * unsupported. Shared by the count preflight and the planner so both
 * agree exactly on eligibility.
 */
function classify<V extends ShellVertexLike, F extends ShellFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: ShellSpec,
): Classification<V, F> {
  const foundThickness = validateShellThickness(spec.thickness)
  if (foundThickness) fail(foundThickness)
  const { vertices, faces } = mesh
  if (vertices.length === 0 || faces.length === 0) {
    unsupported('faces', 'part has no mesh to shell')
  }

  const byId = new Map<string, V>()
  for (const vertex of vertices) {
    if (typeof vertex.id !== 'string' || vertex.id === '') {
      unsupported('vertices', 'every vertex needs a nonblank id')
    }
    if (byId.has(vertex.id)) {
      unsupported('vertices', `duplicate vertex id "${vertex.id}"`)
    }
    const p = vertex.position
    if (!p || !isFiniteNumber(p.x) || !isFiniteNumber(p.y) || !isFiniteNumber(p.z)) {
      unsupported('vertices', `vertex "${vertex.id}" has a non-finite position`)
    }
    byId.set(vertex.id, vertex)
  }

  // Sheet bounding-box diagonal drives the sheet-wide tolerances.
  const min = { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY }
  const max = { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY }
  for (const vertex of vertices) {
    const p = vertex.position
    min.x = Math.min(min.x, p.x); min.y = Math.min(min.y, p.y); min.z = Math.min(min.z, p.z)
    max.x = Math.max(max.x, p.x); max.y = Math.max(max.y, p.y); max.z = Math.max(max.z, p.z)
  }
  const sheetDiagonal = Math.max(1, length(sub(max, min)))
  const sheetLengthTol = 1e-7 * sheetDiagonal
  const sheetAreaTol = 1e-10 * sheetDiagonal * sheetDiagonal

  const referenced = new Set<string>()
  const firstFaceOfVertex = new Map<string, number>()
  const faceInfos: FaceInfo<F>[] = []
  const sumNormal: ShellVec3 = { x: 0, y: 0, z: 0 }
  // Indexed edge incidence (the shared meshAdjacency canonical keys).
  interface Occurrence { faceIndex: number; fromId: string; toId: string }
  const undirected = new Map<string, Occurrence[]>()
  const directedCounts = new Map<string, number>()

  faces.forEach((face, faceIndex) => {
    const facePath = `faces[${faceIndex}]`
    if (typeof face.id !== 'string' || face.id === '') {
      unsupported(facePath, 'every face needs a nonblank id')
    }
    const ids = face.vertexIds
    if (!Array.isArray(ids) || ids.length < 3) {
      unsupported(facePath, `face "${face.id}" needs at least three corners`)
    }
    if (new Set(ids).size !== ids.length) {
      unsupported(facePath, `face "${face.id}" repeats a corner vertex`)
    }
    const loop: ShellVec3[] = []
    for (const id of ids) {
      const vertex = byId.get(id)
      if (vertex === undefined) {
        unsupported(facePath, `face "${face.id}" references unknown vertex "${id}"`)
      }
      loop.push(vertex.position)
      referenced.add(id)
      if (!firstFaceOfVertex.has(id)) firstFaceOfVertex.set(id, faceIndex)
    }
    // Mapped input is out of scope for this version: solid faces only.
    if (face.textureId != null || face.slot != null || face.uvs != null) {
      unsupported(facePath, `face "${face.id}" is mapped; shelling supports solid faces only`)
    }

    let diagonal = 0
    for (let i = 0; i < loop.length; i += 1) {
      for (let j = i + 1; j < loop.length; j += 1) {
        diagonal = Math.max(diagonal, length(sub(loop[i], loop[j])))
      }
    }
    const d = Math.max(1, diagonal)
    const lengthTol = 1e-7 * d
    const areaTol = 1e-10 * d * d
    for (let i = 0; i < loop.length; i += 1) {
      if (length(sub(loop[(i + 1) % loop.length], loop[i])) <= lengthTol) {
        unsupported(facePath, `face "${face.id}" has a zero-length edge`)
      }
    }
    const normal = newell(loop)
    const normalLength = length(normal)
    if (!Number.isFinite(normalLength) || normalLength <= areaTol) {
      unsupported(facePath, `face "${face.id}" is degenerate (collapsed loop)`)
    }
    sumNormal.x += normal.x
    sumNormal.y += normal.y
    sumNormal.z += normal.z
    faceInfos.push({
      face,
      faceIndex,
      unitNormal: {
        x: normal.x / normalLength,
        y: normal.y / normalLength,
        z: normal.z / normalLength,
      },
      diagonal: d,
    })

    // Indexed incidence: no edge walked twice in one direction, no edge
    // on more than two faces, no edge repeated inside one face.
    const localEdges = new Set<string>()
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const directedKey = `${a}->${b}`
      if ((directedCounts.get(directedKey) ?? 0) > 0) {
        unsupported(facePath, `edge "${a}"-"${b}" is walked twice in the same direction (duplicate edge)`)
      }
      directedCounts.set(directedKey, (directedCounts.get(directedKey) ?? 0) + 1)
      const [lo, hi] = canonicalEdgeVertexIds(a, b)
      const key = meshEdgeKey(a, b)
      if (localEdges.has(key)) {
        unsupported(facePath, `face "${face.id}" walks edge "${lo}"-"${hi}" twice`)
      }
      localEdges.add(key)
      const occurrences = undirected.get(key) ?? []
      occurrences.push({ faceIndex, fromId: a, toId: b })
      if (occurrences.length > 2) {
        unsupported(facePath, `edge "${lo}"-"${hi}" has more than two incident faces`)
      }
      undirected.set(key, occurrences)
    }
  })

  // Duplicate face ids (checked after the loop so face paths stay stable).
  const seenFaceIds = new Set<string>()
  for (const face of faces) {
    if (seenFaceIds.has(face.id)) {
      unsupported('faces', `duplicate face id "${face.id}"`)
    }
    seenFaceIds.add(face.id)
  }

  for (const vertex of vertices) {
    if (!referenced.has(vertex.id)) {
      unsupported('vertices', `vertex "${vertex.id}" is not referenced by any face`)
    }
  }

  // Sheet normal: area-weighted sum. Every face must agree with it
  // (consistently wound and coplanar-facing); the plane check below
  // rejects tilts the dot check cannot see.
  const sumLength = length(sumNormal)
  if (!Number.isFinite(sumLength) || sumLength <= sheetAreaTol) {
    unsupported('faces', 'face normals cancel; the sheet is not consistently wound')
  }
  const normal: ShellVec3 = {
    x: sumNormal.x / sumLength,
    y: sumNormal.y / sumLength,
    z: sumNormal.z / sumLength,
  }
  for (const info of faceInfos) {
    if (dot(info.unitNormal, normal) <= 0) {
      unsupported(
        `faces[${info.faceIndex}]`,
        `face "${info.face.id}" winds against the rest of the sheet`,
      )
    }
  }

  // Planarity: every vertex lies in the sheet plane.
  const origin = vertices[0].position
  for (const vertex of vertices) {
    if (Math.abs(dot(sub(vertex.position, origin), normal)) > sheetLengthTol) {
      unsupported(
        `faces[${firstFaceOfVertex.get(vertex.id) ?? 0}]`,
        `vertex "${vertex.id}" lies outside the sheet plane (nonplanar sheet)`,
      )
    }
  }

  // Per-face loop simplicity in the dominant projection: no folded
  // corners and no crossing/touching nonadjacent edges (bow ties).
  for (const info of faceInfos) {
    const loop = info.face.vertexIds.map((id) => byId.get(id)!.position)
    const pts = projected(loop, normal)
    const areaTol = 1e-10 * info.diagonal * info.diagonal
    const n = pts.length
    for (let i = 0; i < n; i += 1) {
      const prev = pts[(i + n - 1) % n]
      const cur = pts[i]
      const next = pts[(i + 1) % n]
      const e1 = { u: cur.u - prev.u, v: cur.v - prev.v }
      const e2 = { u: next.u - cur.u, v: next.v - cur.v }
      if (Math.abs(e1.u * e2.v - e1.v * e2.u) <= areaTol && e1.u * e2.u + e1.v * e2.v < 0) {
        unsupported(`faces[${info.faceIndex}]`, `face "${info.face.id}" folds back on itself`)
      }
    }
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        if (j === i + 1 || (i === 0 && j === n - 1)) continue // adjacent: share a corner
        if (
          segmentsIntersect(
            pts[i],
            pts[(i + 1) % n],
            pts[j],
            pts[(j + 1) % n],
            areaTol,
          )
        ) {
          unsupported(`faces[${info.faceIndex}]`, `face "${info.face.id}" is self-intersecting`)
        }
      }
    }
  }

  // Single connected sheet: union faces across interior (two-face) edges.
  const parent = faces.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const boundary: BoundaryEdge[] = []
  for (const occurrences of undirected.values()) {
    if (occurrences.length === 2) {
      const a = find(occurrences[0].faceIndex)
      const b = find(occurrences[1].faceIndex)
      if (a !== b) parent[a] = b
      // Opposite walks are guaranteed: a repeated directed walk rejects above.
    } else {
      const occ = occurrences[0]
      boundary.push({ fromId: occ.fromId, toId: occ.toId, faceIndex: occ.faceIndex })
    }
  }
  const root = find(0)
  for (let i = 1; i < faces.length; i += 1) {
    if (find(i) !== root) {
      unsupported('faces', 'sheet is disconnected (faces meet at most at a vertex)')
    }
  }

  // One simple boundary cycle: every boundary vertex has exactly one
  // outgoing and one incoming boundary edge, and the cycle through the
  // first edge covers every boundary edge (a second cycle is a hole).
  if (boundary.length < 3) {
    unsupported('faces', 'sheet has no boundary cycle to bridge (closed or degenerate sheet)')
  }
  const nextByFrom = new Map<string, BoundaryEdge>()
  const indegree = new Map<string, number>()
  for (const edge of boundary) {
    if (nextByFrom.has(edge.fromId)) {
      unsupported('faces', `vertex "${edge.fromId}" branches the boundary (multiple boundary cycles)`)
    }
    nextByFrom.set(edge.fromId, edge)
    indegree.set(edge.toId, (indegree.get(edge.toId) ?? 0) + 1)
  }
  for (const [vertexId, count] of indegree) {
    if (count !== 1 || !nextByFrom.has(vertexId)) {
      unsupported('faces', `boundary branches at vertex "${vertexId}" (multiple boundary cycles)`)
    }
  }
  const orderedBoundary: BoundaryEdge[] = []
  const boundaryVertexIds: string[] = []
  {
    let edge = boundary[0]
    const start = edge.fromId
    for (let guard = 0; guard <= boundary.length; guard += 1) {
      orderedBoundary.push(edge)
      boundaryVertexIds.push(edge.fromId)
      edge = nextByFrom.get(edge.toId)!
      if (edge === undefined) {
        unsupported('faces', 'boundary cycle does not close')
      }
      if (edge.fromId === start) break
      if (guard === boundary.length) {
        unsupported('faces', 'boundary does not return to its start (multiple boundary cycles)')
      }
    }
    if (orderedBoundary.length !== boundary.length) {
      unsupported('faces', 'sheet has more than one boundary cycle (holes are unsupported)')
    }
  }

  // Convex boundary: projected turns share one sign (collinear corners
  // tolerated) and the shoelace orientation matches that sign.
  const cyclePoints = projected(
    boundaryVertexIds.map((id) => byId.get(id)!.position),
    normal,
  )
  let turnSign = 0
  const bn = cyclePoints.length
  for (let i = 0; i < bn; i += 1) {
    const p0 = cyclePoints[i]
    const p1 = cyclePoints[(i + 1) % bn]
    const p2 = cyclePoints[(i + 2) % bn]
    const e1u = p1.u - p0.u
    const e1v = p1.v - p0.v
    const e2u = p2.u - p1.u
    const e2v = p2.v - p1.v
    const crossZ = e1u * e2v - e1v * e2u
    if (Math.abs(crossZ) <= sheetAreaTol) {
      if (e1u * e2u + e1v * e2v < 0) {
        unsupported('faces', 'boundary folds back on itself')
      }
      continue
    }
    const sign = Math.sign(crossZ)
    if (turnSign === 0) turnSign = sign
    else if (sign !== turnSign) {
      unsupported('faces', 'boundary is concave (turns change sign)')
    }
  }
  let shoelace = 0
  for (let i = 0; i < bn; i += 1) {
    const p = cyclePoints[i]
    const q = cyclePoints[(i + 1) % bn]
    shoelace += p.u * q.v - q.u * p.v
  }
  if (Math.abs(shoelace) <= sheetAreaTol || Math.sign(shoelace) !== turnSign) {
    unsupported('faces', 'boundary is degenerate or self-intersecting (not a simple convex cycle)')
  }

  return {
    vertices,
    faces,
    byId,
    normal,
    boundary: orderedBoundary,
    boundaryVertexIds,
    sourceCorners: faces.reduce((sum, face) => sum + face.vertexIds.length, 0),
  }
}

function countsOf<V extends ShellVertexLike, F extends ShellFaceLike>(
  classified: Classification<V, F>,
): ShellCounts {
  const sourceVertices = classified.vertices.length
  const sourceFaces = classified.faces.length
  const boundaryEdges = classified.boundary.length
  const counts: ShellCounts = {
    vertices: sourceVertices * 2,
    faces: sourceFaces * 2 + boundaryEdges,
    corners: classified.sourceCorners * 2 + boundaryEdges * 4,
    insertedVertices: sourceVertices,
    newFaces: sourceFaces + boundaryEdges,
    innerFaces: sourceFaces,
    rimFaces: boundaryEdges,
    boundaryEdges,
    sourceVertices,
    sourceFaces,
  }
  if (
    !Number.isSafeInteger(counts.vertices) ||
    !Number.isSafeInteger(counts.faces) ||
    !Number.isSafeInteger(counts.corners)
  ) {
    fail(issue('expansion-budget-exceeded', 'thickness', 'shell counts overflow safe integers'))
  }
  if (counts.vertices > MAX_SHELLED_VERTICES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'thickness',
        `shelling would create ${counts.vertices} vertices, exceeding the cap of ${MAX_SHELLED_VERTICES}`,
      ),
    )
  }
  if (counts.faces > MAX_SHELLED_FACES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'thickness',
        `shelling would create ${counts.faces} faces, exceeding the cap of ${MAX_SHELLED_FACES}`,
      ),
    )
  }
  if (counts.corners > MAX_SHELLED_CORNERS) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'thickness',
        `shelling would create ${counts.corners} corners, exceeding the cap of ${MAX_SHELLED_CORNERS}`,
      ),
    )
  }
  return counts
}

/**
 * Full-count preflight for `shell-part`: classify the mesh and return
 * the replacement counts without building anything. Throws
 * {@link ShellPartError} (`invalid-shell-thickness`,
 * `unsupported-shell`, or `expansion-budget-exceeded`) before any
 * allocation when the request cannot be honoured.
 */
export function countShell<V extends ShellVertexLike, F extends ShellFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: ShellSpec,
): ShellCounts {
  return countsOf(classify(mesh, spec))
}

/** Fan-triangulated signed volume of a loop mesh (positive when outward). */
function signedVolume(
  positionById: ReadonlyMap<string, ShellVec3>,
  faces: readonly { vertexIds: readonly string[] }[],
): number {
  let volume = 0
  for (const face of faces) {
    const loop = face.vertexIds.map((id) => positionById.get(id)!)
    for (let i = 1; i + 1 < loop.length; i += 1) {
      volume += dot(loop[0], cross(loop[i], loop[i + 1])) / 6
    }
  }
  return volume
}

/**
 * Plan the shelling of a planar sheet without mutating the input.
 * Front vertices/faces are retained by reference; one inner vertex per
 * original is offset against the sheet normal by `thickness`; inner
 * faces reverse their source loops on the inner vertices; rim quads
 * bridge only the boundary cycle. The result is verified for closed
 * directed incidence (every edge exactly two faces, each direction
 * walked once) and positive signed volume before returning. Throws
 * {@link ShellPartError} on ineligible geometry, over-budget counts or
 * collapsed output. `occupied` seeds the collision-safe id claims (the
 * planner passes document-wide id sets).
 */
export function planShell<V extends ShellVertexLike, F extends ShellFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: ShellSpec,
  occupied?: { vertexIds?: Iterable<string>; faceIds?: Iterable<string> },
): ShellPlan<V, F> {
  const classified = classify(mesh, spec)
  const counts = countsOf(classified)
  const { normal } = classified
  const thickness = spec.thickness

  const takenVertexIds = new Set<string>(occupied?.vertexIds ?? [])
  for (const vertex of classified.vertices) takenVertexIds.add(vertex.id)
  const takenFaceIds = new Set<string>(occupied?.faceIds ?? [])
  for (const face of classified.faces) takenFaceIds.add(face.id)

  const insertedVertices: V[] = []
  const insertedVertexIds: string[] = []
  const innerIdByVertexId = new Map<string, string>()
  for (const vertex of classified.vertices) {
    const p = vertex.position
    const position: ShellVec3 = {
      x: p.x - normal.x * thickness,
      y: p.y - normal.y * thickness,
      z: p.z - normal.z * thickness,
    }
    if (!isFiniteNumber(position.x) || !isFiniteNumber(position.y) || !isFiniteNumber(position.z)) {
      collapsed(`inner vertex for "${vertex.id}" would be non-finite at thickness ${thickness}`)
    }
    const id = claimId(`${vertex.id}-shell`, takenVertexIds)
    innerIdByVertexId.set(vertex.id, id)
    insertedVertexIds.push(id)
    insertedVertices.push({ id, position } as V)
  }

  const changedFaceIds: string[] = []
  const innerFaces: F[] = classified.faces.map((face) => {
    const id = claimId(`${face.id}-shell`, takenFaceIds)
    changedFaceIds.push(id)
    // Reverse the loop keeping the first corner first, on inner ids.
    const reversed = [face.vertexIds[0], ...face.vertexIds.slice(1).reverse()]
    return {
      ...face,
      id,
      vertexIds: reversed.map((vertexId) => innerIdByVertexId.get(vertexId)!),
    } as F
  })

  const rimFaces: F[] = classified.boundary.map((edge) => {
    const id = claimId(`${edge.fromId}-shell-${edge.toId}`, takenFaceIds)
    changedFaceIds.push(id)
    const source = classified.faces[edge.faceIndex]
    return {
      ...source,
      id,
      vertexIds: [
        edge.fromId,
        innerIdByVertexId.get(edge.fromId)!,
        innerIdByVertexId.get(edge.toId)!,
        edge.toId,
      ],
    } as F
  })

  const vertices = [...classified.vertices, ...insertedVertices] as V[]
  const faces = [...classified.faces, ...innerFaces, ...rimFaces] as F[]
  if (vertices.length !== counts.vertices || faces.length !== counts.faces) {
    collapsed('shell recount mismatch')
  }
  const corners = faces.reduce((sum, face) => sum + face.vertexIds.length, 0)
  if (corners !== counts.corners) {
    collapsed('shell corner recount mismatch')
  }

  // Close-out verification: every generated face non-degenerate, every
  // undirected edge on exactly two faces, every directed edge walked
  // once, and the solid volume positive (outward orientation).
  const positionById = new Map<string, ShellVec3>()
  for (const vertex of vertices) positionById.set(vertex.id, vertex.position)
  const undirectedCounts = new Map<string, number>()
  const directedSeen = new Set<string>()
  for (const face of faces) {
    const loop = face.vertexIds.map((id) => positionById.get(id)!)
    const faceNormal = newell(loop)
    if (!Number.isFinite(length(faceNormal)) || length(faceNormal) === 0) {
      collapsed(`generated face "${face.id}" would be degenerate`)
    }
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const key = meshEdgeKey(a, b)
      undirectedCounts.set(key, (undirectedCounts.get(key) ?? 0) + 1)
      const directedKey = `${a}->${b}`
      if (directedSeen.has(directedKey)) {
        collapsed(`edge "${a}"-"${b}" is not consistently wound in the shelled solid`)
      }
      directedSeen.add(directedKey)
    }
  }
  for (const count of undirectedCounts.values()) {
    if (count !== 2) {
      collapsed('shelled solid is not closed (an edge is not shared by exactly two faces)')
    }
  }
  const volume = signedVolume(positionById, faces)
  if (!Number.isFinite(volume) || volume <= 0) {
    collapsed(`shelled solid volume is not positive (got ${volume})`)
  }

  return {
    vertices,
    faces,
    insertedVertexIds,
    changedFaceIds,
    counts,
    normal,
    boundaryVertexIds: classified.boundaryVertexIds,
  }
}
