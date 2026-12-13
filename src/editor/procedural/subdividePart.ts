/**
 * M02: subdivide a straight extrusion at shared axial planes for
 * `subdivide-part`.
 *
 * Pure geometry beside `profileTaper.ts` (whose issue/axis types this
 * module reuses): a supported part is a straight prism along one axis —
 * planar convex quad walls each carrying two vertices on the minimum
 * end plane and two on the maximum end plane, with the axial edges
 * parallel to the axis (transverse coordinates match across the wall),
 * plus optional planar end caps lying entirely on one end plane. No
 * vertex may sit strictly between the end planes (no existing
 * intermediate rings), every vertex must be referenced, and no
 * undirected edge may carry more than two faces (or be walked twice in
 * the same direction). Anything else is rejected as unsupported before
 * anything is built.
 *
 * Subdivision slices every wall into `segments` ordered strips at
 * uniform axial planes (`segments` in 2..64). The cut on each distinct
 * axial edge is created once and reused globally by every neighbouring
 * strip, so adjacent walls share inserted vertices and never crack.
 * The first strip of a wall retains the source face id; later strips
 * get deterministic collision-safe `${faceId}-sub-${n}` ids. Inserted
 * vertices are claimed as `${loVertexId}-sub-${k}` against the occupied
 * set. UVs interpolate per face edge: a mapped wall's inserted corners
 * lerp between the UVs of the two axial partners *in that face*, so a
 * vertex shared across a painted seam keeps distinct UVs per face.
 * End-cap faces and original vertex objects are retained by reference;
 * inputs are never mutated. Full replacement counts (vertices, faces,
 * corners) are preflighted against the generated-mesh caps before any
 * allocation, and every strip's winding is checked against its source
 * wall before the plan is returned.
 */

import type { ProfileIssue, TaperAxis } from './profileTaper'

export type { ProfileIssue }

/** Part-local axis names (`x`, `y` or `z`) the extrusion runs along. */
export type SubdivideAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export interface SubdivideVec3 {
  x: number
  y: number
  z: number
}

/** One upper-left UV pair (satisfied by the stored Uv shape). */
export interface SubdivideUv {
  u: number
  v: number
}

/** Minimal structural vertex (satisfied by MeshVertex). */
export interface SubdivideVertexLike {
  id: string
  position: SubdivideVec3
}

/**
 * Minimal structural face (satisfied by the stored Face shapes). Extra
 * fields (baseColor, materialId, shading flags, ...) pass through on
 * every rebuilt strip untouched.
 */
export interface SubdivideFaceLike {
  id: string
  vertexIds: readonly string[]
  textureId: string | null
  slot: number | null
  uvs: readonly SubdivideUv[] | null
}

/** Fewest axial intervals `subdivide-part` accepts (design M02). */
export const MIN_SUBDIVIDE_SEGMENTS = 2
/** Most axial intervals `subdivide-part` accepts (design M02). */
export const MAX_SUBDIVIDE_SEGMENTS = 64

/**
 * Replacement-mesh caps mirroring the generated-mesh budgets
 * (`MAX_GENERATED_MESH_*` in `src/editor/generatedMesh.ts`); the
 * scripting tests pin the two sets equal. The full replacement mesh
 * (not just the delta) must fit inside them.
 */
export const MAX_SUBDIVIDED_VERTICES = 8192
export const MAX_SUBDIVIDED_FACES = 4096
export const MAX_SUBDIVIDED_CORNERS = 16384

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class SubdividePartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'SubdividePartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new SubdividePartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function unsupported(path: string, message: string): never {
  return fail(issue('unsupported-subdivision', path, message))
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

const AXES: readonly SubdivideAxis[] = ['x', 'y', 'z']

/**
 * Validate the interval count without throwing; null means usable.
 * Requires a safe integer in 2..64.
 */
export function validateSubdivideSegments(segments: number): ProfileIssue | null {
  if (
    !Number.isSafeInteger(segments) ||
    segments < MIN_SUBDIVIDE_SEGMENTS ||
    segments > MAX_SUBDIVIDE_SEGMENTS
  ) {
    return issue(
      'invalid-subdivide-segments',
      'segments',
      `expected segments to be a safe integer in ${MIN_SUBDIVIDE_SEGMENTS}..${MAX_SUBDIVIDE_SEGMENTS}`,
    )
  }
  return null
}

export interface SubdivideSpec {
  /** Axial direction of the extrusion (part-local). */
  axis: SubdivideAxis
  /** Number of axial intervals each wall is sliced into (2..64). */
  segments: number
}

/** Full replacement counts, computed before anything is allocated. */
export interface SubdivisionCounts {
  /** Replacement vertex count (originals + inserted). */
  vertices: number
  /** Replacement face count (originals + extra strips). */
  faces: number
  /** Replacement corner count. */
  corners: number
  /** Inserted axial-edge cut vertices: axialEdges * (segments - 1). */
  insertedVertices: number
  /** New strip faces beyond the retained first strip: walls * (segments - 1). */
  newFaces: number
  /** Planar convex quad wall faces sliced into strips. */
  walls: number
  /** End-cap faces retained verbatim. */
  caps: number
  /** Distinct axial (end-to-end) edges cut by the subdivision. */
  axialEdges: number
}

export interface SubdivisionPlan<
  V extends SubdivideVertexLike = SubdivideVertexLike,
  F extends SubdivideFaceLike = SubdivideFaceLike,
> {
  /** Originals (exact objects) followed by inserted cut vertices. */
  vertices: V[]
  /** Source face order; each wall expands to its strips in place. */
  faces: F[]
  /** Inserted vertex ids in creation order. */
  insertedVertexIds: string[]
  /** Rebuilt strip face ids in output order (first strip keeps source id). */
  changedFaceIds: string[]
  /** Preflighted full replacement counts. */
  counts: SubdivisionCounts
}

type Plane = 0 | 1 // 0 = minimum end plane, 1 = maximum end plane

interface AxialEdge {
  /** Vertex id on the minimum end plane. */
  loId: string
  /** Vertex id on the maximum end plane. */
  hiId: string
  /** Inserted ids by cut index k = 1..segments-1 (filled while planning). */
  inserted: Map<number, string>
}

interface WallInfo<F extends SubdivideFaceLike> {
  face: F
  faceIndex: number
  /** Plane of each corner, parallel to face.vertexIds. */
  planes: Plane[]
  /** Axial partner corner index for each corner. */
  partner: number[]
  /** The two axial edges in loop-encounter order. */
  edges: AxialEdge[]
  /** Source Newell normal (strip winding is checked against it). */
  normal: SubdivideVec3
}

interface Classification<V extends SubdivideVertexLike, F extends SubdivideFaceLike> {
  vertices: readonly V[]
  faces: readonly F[]
  byId: Map<string, V>
  planeOf: Map<string, Plane>
  walls: WallInfo<F>[]
  wallFaceIndexes: Set<number>
  axialEdges: Map<string, AxialEdge>
  segments: number
}

function sub(a: SubdivideVec3, b: SubdivideVec3): SubdivideVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function cross(a: SubdivideVec3, b: SubdivideVec3): SubdivideVec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function dot(a: SubdivideVec3, b: SubdivideVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function length(a: SubdivideVec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

/** Newell normal of a corner loop given its positions in order. */
function newell(loop: readonly SubdivideVec3[]): SubdivideVec3 {
  const normal: SubdivideVec3 = { x: 0, y: 0, z: 0 }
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

/**
 * Classify a mesh as a straight extrusion along `spec.axis` or reject
 * it as unsupported. Shared by the count preflight and the planner so
 * both agree exactly on eligibility.
 */
function classify<V extends SubdivideVertexLike, F extends SubdivideFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: SubdivideSpec,
): Classification<V, F> {
  const foundSegments = validateSubdivideSegments(spec.segments)
  if (foundSegments) fail(foundSegments)
  if (!AXES.includes(spec.axis)) {
    unsupported('axis', 'subdivision axis must be "x", "y" or "z"')
  }
  const axis = spec.axis
  const { vertices, faces } = mesh
  if (vertices.length === 0 || faces.length === 0) {
    unsupported('faces', 'part has no mesh to subdivide')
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
  const faceIds = new Set<string>()
  for (const face of faces) {
    if (typeof face.id !== 'string' || face.id === '') {
      unsupported('faces', 'every face needs a nonblank id')
    }
    if (faceIds.has(face.id)) {
      unsupported('faces', `duplicate face id "${face.id}"`)
    }
    faceIds.add(face.id)
  }

  // End planes from the axial bounds extremes.
  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  for (const vertex of vertices) {
    lo = Math.min(lo, vertex.position[axis])
    hi = Math.max(hi, vertex.position[axis])
  }
  const extent = hi - lo
  const planeTol = 1e-7 * Math.max(1, extent)
  if (!(extent > 2 * planeTol)) {
    unsupported('vertices', 'part has no axial extent along the subdivision axis')
  }
  const planeOf = new Map<string, Plane>()
  for (const vertex of vertices) {
    const value = vertex.position[axis]
    if (Math.abs(value - lo) <= planeTol) planeOf.set(vertex.id, 0)
    else if (Math.abs(value - hi) <= planeTol) planeOf.set(vertex.id, 1)
    else {
      unsupported(
        'vertices',
        `vertex "${vertex.id}" lies between the end planes (existing intermediate rings are unsupported)`,
      )
    }
  }

  const referenced = new Set<string>()
  for (const face of faces) {
    for (const id of face.vertexIds) referenced.add(id)
  }
  for (const vertex of vertices) {
    if (!referenced.has(vertex.id)) {
      unsupported('vertices', `vertex "${vertex.id}" is not referenced by any face`)
    }
  }

  // Global edge incidence: at most two faces per undirected edge, never
  // walked twice in the same direction.
  const directed = new Map<string, number>()
  const undirected = new Map<string, number>()
  const checkEdges = (face: F, facePath: string): void => {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const dKey = `${a}->${b}`
      if ((directed.get(dKey) ?? 0) > 0) {
        unsupported(facePath, `edge "${a}"-"${b}" is walked twice in the same direction`)
      }
      directed.set(dKey, (directed.get(dKey) ?? 0) + 1)
      const uKey = a < b ? `${a}|${b}` : `${b}|${a}`
      const seen = (undirected.get(uKey) ?? 0) + 1
      if (seen > 2) {
        unsupported(facePath, `edge "${a}"-"${b}" has more than two incident faces`)
      }
      undirected.set(uKey, seen)
    }
  }

  const walls: WallInfo<F>[] = []
  const wallFaceIndexes = new Set<number>()
  const axialEdges = new Map<string, AxialEdge>()
  const axialEdgeFor = (loId: string, hiId: string): AxialEdge => {
    const key = `${loId}${hiId}`
    let edge = axialEdges.get(key)
    if (edge === undefined) {
      edge = { loId, hiId, inserted: new Map() }
      axialEdges.set(key, edge)
    }
    return edge
  }

  faces.forEach((face, faceIndex) => {
    const facePath = `faces[${faceIndex}]`
    const ids = face.vertexIds
    if (!Array.isArray(ids) || ids.length < 3) {
      unsupported(facePath, `face "${face.id}" needs at least three corners`)
    }
    if (new Set(ids).size !== ids.length) {
      unsupported(facePath, `face "${face.id}" repeats a corner vertex`)
    }
    const loop: SubdivideVec3[] = []
    for (const id of ids) {
      const vertex = byId.get(id)
      if (vertex === undefined) {
        unsupported(facePath, `face "${face.id}" references unknown vertex "${id}"`)
      }
      loop.push(vertex.position)
    }
    // Appearance consistency (mapped faces carry one UV per corner).
    if (face.textureId === null) {
      if (face.uvs !== null || face.slot !== null) {
        unsupported(facePath, `face "${face.id}" is solid but carries mapping data`)
      }
    } else {
      if (face.uvs === null || face.uvs.length !== ids.length) {
        unsupported(facePath, `mapped face "${face.id}" needs one UV per corner`)
      }
      if (!Number.isSafeInteger(face.slot) || (face.slot as number) < 0) {
        unsupported(facePath, `mapped face "${face.id}" needs a nonnegative integer slot`)
      }
      for (const uv of face.uvs) {
        if (!uv || !isFiniteNumber(uv.u) || !isFiniteNumber(uv.v)) {
          unsupported(facePath, `mapped face "${face.id}" has a non-finite UV`)
        }
      }
    }

    checkEdges(face, facePath)

    const planes = ids.map((id) => planeOf.get(id)!) as Plane[]
    const minCount = planes.filter((p) => p === 0).length
    const maxCount = planes.length - minCount

    // Bounding-box diagonal drives the design tolerances.
    let diagonal = 0
    for (let i = 0; i < loop.length; i += 1) {
      for (let j = i + 1; j < loop.length; j += 1) {
        diagonal = Math.max(diagonal, length(sub(loop[i], loop[j])))
      }
    }
    const d = Math.max(1, diagonal)
    const lengthTol = 1e-7 * d
    const areaTol = 1e-10 * d * d

    const normal = newell(loop)
    const normalLength = length(normal)
    if (!Number.isFinite(normalLength) || normalLength <= areaTol) {
      unsupported(facePath, `face "${face.id}" is degenerate (collapsed loop)`)
    }

    const isWallShape = ids.length === 4 && minCount === 2 && maxCount === 2
    const isCapShape = minCount === 0 || maxCount === 0
    if (!isWallShape && !isCapShape) {
      unsupported(
        facePath,
        `face "${face.id}" is neither a two-and-two wall quad nor an end-plane cap`,
      )
    }

    if (isCapShape) {
      // Caps lie in one end plane (already classified) with nonzero
      // area; they are retained verbatim, so no convexity demand.
      return
    }

    // Wall: exactly two axial edges, opposite each other in the loop.
    const axialLoopEdges: number[] = []
    for (let i = 0; i < 4; i += 1) {
      if (planes[i] !== planes[(i + 1) % 4]) axialLoopEdges.push(i)
    }
    if (
      axialLoopEdges.length !== 2 ||
      (axialLoopEdges[1] - axialLoopEdges[0] + 4) % 4 !== 2
    ) {
      unsupported(
        facePath,
        `wall "${face.id}" must walk min,min,max,max around its loop (axial edges opposite)`,
      )
    }
    const partner = [-1, -1, -1, -1]
    const edges: AxialEdge[] = []
    for (const edgeIndex of axialLoopEdges) {
      const a = edgeIndex
      const b = (edgeIndex + 1) % 4
      partner[a] = b
      partner[b] = a
      const loCorner = planes[a] === 0 ? a : b
      const hiCorner = planes[a] === 0 ? b : a
      const loPos = loop[loCorner]
      const hiPos = loop[hiCorner]
      // Straightness: the axial edge runs parallel to the axis, i.e.
      // the transverse coordinates of its ends agree within tolerance.
      for (const transverse of AXES) {
        if (transverse === axis) continue
        if (Math.abs(hiPos[transverse] - loPos[transverse]) > lengthTol) {
          unsupported(
            facePath,
            `wall "${face.id}" is not a straight extrusion (axial edge drifts transversely)`,
          )
        }
      }
      edges.push(axialEdgeFor(ids[loCorner], ids[hiCorner]))
    }
    // Edge lengths and planarity.
    for (let i = 0; i < 4; i += 1) {
      if (length(sub(loop[(i + 1) % 4], loop[i])) <= lengthTol) {
        unsupported(facePath, `wall "${face.id}" has a zero-length edge`)
      }
    }
    const unit = { x: normal.x / normalLength, y: normal.y / normalLength, z: normal.z / normalLength }
    for (const point of loop) {
      if (Math.abs(dot(sub(point, loop[0]), unit)) > lengthTol) {
        unsupported(facePath, `wall "${face.id}" is not planar`)
      }
    }
    // Convexity in the dominant-axis projection: successive edge
    // crosses must share one sign (collinear corners tolerated).
    const dominant =
      Math.abs(normal.x) >= Math.abs(normal.y) && Math.abs(normal.x) >= Math.abs(normal.z)
        ? 'x'
        : Math.abs(normal.y) >= Math.abs(normal.z)
          ? 'y'
          : 'z'
    const drop: SubdivideAxis[] = AXES.filter((a) => a !== dominant) as SubdivideAxis[]
    const projected = loop.map((p) => ({ u: p[drop[0]], v: p[drop[1]] }))
    let sign = 0
    for (let i = 0; i < 4; i += 1) {
      const p0 = projected[i]
      const p1 = projected[(i + 1) % 4]
      const p2 = projected[(i + 2) % 4]
      const crossZ =
        (p1.u - p0.u) * (p2.v - p1.v) - (p1.v - p0.v) * (p2.u - p1.u)
      if (Math.abs(crossZ) <= areaTol) continue
      const nextSign = Math.sign(crossZ)
      if (sign === 0) sign = nextSign
      else if (nextSign !== sign) {
        unsupported(facePath, `wall "${face.id}" is not convex`)
      }
    }
    if (sign === 0) {
      unsupported(facePath, `wall "${face.id}" is degenerate in projection`)
    }

    walls.push({ face, faceIndex, planes, partner, edges, normal })
    wallFaceIndexes.add(faceIndex)
  })

  if (walls.length === 0) {
    unsupported('faces', 'part has no straight-extrusion wall faces to subdivide')
  }

  return { vertices, faces, byId, planeOf, walls, wallFaceIndexes, axialEdges, segments: spec.segments }
}

function countsOf<V extends SubdivideVertexLike, F extends SubdivideFaceLike>(
  classified: Classification<V, F>,
): SubdivisionCounts {
  const segments = classified.segments
  const walls = classified.walls.length
  const caps = classified.faces.length - walls
  const axialEdges = classified.axialEdges.size
  const insertedVertices = axialEdges * (segments - 1)
  const newFaces = walls * (segments - 1)
  const corners =
    classified.faces.reduce((sum, face) => sum + face.vertexIds.length, 0) +
    walls * (segments - 1) * 4
  const counts: SubdivisionCounts = {
    vertices: classified.vertices.length + insertedVertices,
    faces: classified.faces.length + newFaces,
    corners,
    insertedVertices,
    newFaces,
    walls,
    caps,
    axialEdges,
  }
  if (
    !Number.isSafeInteger(counts.vertices) ||
    !Number.isSafeInteger(counts.faces) ||
    !Number.isSafeInteger(counts.corners)
  ) {
    fail(issue('expansion-budget-exceeded', 'segments', 'subdivision counts overflow safe integers'))
  }
  if (counts.vertices > MAX_SUBDIVIDED_VERTICES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'segments',
        `subdivision would create ${counts.vertices} vertices, exceeding the cap of ${MAX_SUBDIVIDED_VERTICES}`,
      ),
    )
  }
  if (counts.faces > MAX_SUBDIVIDED_FACES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'segments',
        `subdivision would create ${counts.faces} faces, exceeding the cap of ${MAX_SUBDIVIDED_FACES}`,
      ),
    )
  }
  if (counts.corners > MAX_SUBDIVIDED_CORNERS) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'segments',
        `subdivision would create ${counts.corners} corners, exceeding the cap of ${MAX_SUBDIVIDED_CORNERS}`,
      ),
    )
  }
  return counts
}

/**
 * Full-count preflight for `subdivide-part`: classify the mesh and
 * return the replacement counts without building anything. Throws
 * {@link SubdividePartError} (`invalid-subdivide-segments`,
 * `unsupported-subdivision`, or `expansion-budget-exceeded`) before
 * any allocation when the request cannot be honoured.
 */
export function countSubdivision<V extends SubdivideVertexLike, F extends SubdivideFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: SubdivideSpec,
): SubdivisionCounts {
  return countsOf(classify(mesh, spec))
}

/**
 * Plan the subdivision of a straight extrusion without mutating the
 * input. Walls expand into ordered strips sharing inserted axial-edge
 * vertices globally; the first strip keeps the source face id and
 * mapped UVs interpolate per face edge. End caps and original vertex
 * objects are retained by reference. Throws
 * {@link SubdividePartError} on ineligible geometry, over-budget
 * counts, or non-finite/collapsed output, before anything is
 * published. `occupied` seeds the collision-safe id claims (the
 * planner passes document-wide id sets).
 */
export function planSubdivision<
  V extends SubdivideVertexLike,
  F extends SubdivideFaceLike,
>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: SubdivideSpec,
  occupied?: { vertexIds?: Iterable<string>; faceIds?: Iterable<string> },
): SubdivisionPlan<V, F> {
  const classified = classify(mesh, spec)
  const counts = countsOf(classified)
  const segments = spec.segments

  const takenVertexIds = new Set<string>(occupied?.vertexIds ?? [])
  for (const vertex of classified.vertices) takenVertexIds.add(vertex.id)
  const takenFaceIds = new Set<string>(occupied?.faceIds ?? [])
  for (const face of classified.faces) takenFaceIds.add(face.id)

  // Create each axial edge cut once, in first-encounter order (walls in
  // face order, axial edges in loop order), cuts ascending k.
  const insertedVertices: V[] = []
  const insertedVertexIds: string[] = []
  for (const wall of classified.walls) {
    for (const edge of wall.edges) {
      if (edge.inserted.size > 0) continue
      const loPos = classified.byId.get(edge.loId)!.position
      const hiPos = classified.byId.get(edge.hiId)!.position
      for (let k = 1; k < segments; k += 1) {
        const t = k / segments
        const position: SubdivideVec3 = {
          x: loPos.x + (hiPos.x - loPos.x) * t,
          y: loPos.y + (hiPos.y - loPos.y) * t,
          z: loPos.z + (hiPos.z - loPos.z) * t,
        }
        if (!isFiniteNumber(position.x) || !isFiniteNumber(position.y) || !isFiniteNumber(position.z)) {
          fail(
            issue(
              'collapsed-subdivision',
              'segments',
              `subdivision cut on edge "${edge.loId}"-"${edge.hiId}" would be non-finite`,
            ),
          )
        }
        const id = claimId(`${edge.loId}-sub-${k}`, takenVertexIds)
        edge.inserted.set(k, id)
        insertedVertexIds.push(id)
        insertedVertices.push({ id, position } as V)
      }
    }
  }

  const insertedPositionById = new Map(insertedVertices.map((v) => [v.id, v.position] as const))
  const resolve = (id: string): SubdivideVec3 =>
    classified.byId.get(id)?.position ?? insertedPositionById.get(id)!

  const faces: F[] = []
  const changedFaceIds: string[] = []
  classified.faces.forEach((face, faceIndex) => {
    if (!classified.wallFaceIndexes.has(faceIndex)) {
      faces.push(face)
      return
    }
    const wall = classified.walls.find((w) => w.faceIndex === faceIndex)!
    const mapped = face.textureId !== null
    // Axial edge per corner: corner j pairs with partner[j] across one
    // of the two wall edges; find it by endpoints.
    const edgeForCorner = (corner: number): AxialEdge => {
      const a = face.vertexIds[corner]
      const b = face.vertexIds[wall.partner[corner]]
      const loId = wall.planes[corner] === 0 ? a : b
      const hiId = wall.planes[corner] === 0 ? b : a
      return wall.edges.find((e) => e.loId === loId && e.hiId === hiId)!
    }
    const cornerEdges = [0, 1, 2, 3].map(edgeForCorner)

    const vertexAtBoundary = (corner: number, boundary: number): string => {
      if (boundary === 0 && wall.planes[corner] === 0) return face.vertexIds[corner]
      if (boundary === segments && wall.planes[corner] === 1) return face.vertexIds[corner]
      return cornerEdges[corner].inserted.get(boundary)!
    }
    const uvAtBoundary = (corner: number, boundary: number): SubdivideUv => {
      const loCorner = wall.planes[corner] === 0 ? corner : wall.partner[corner]
      const hiCorner = wall.planes[corner] === 0 ? wall.partner[corner] : corner
      const loUv = face.uvs![loCorner]
      const hiUv = face.uvs![hiCorner]
      if (boundary === 0) return loUv
      if (boundary === segments) return hiUv
      const t = boundary / segments
      const uv = { u: loUv.u + (hiUv.u - loUv.u) * t, v: loUv.v + (hiUv.v - loUv.v) * t }
      if (!isFiniteNumber(uv.u) || !isFiniteNumber(uv.v)) {
        fail(
          issue(
            'collapsed-subdivision',
            'segments',
            `subdivision UV on face "${face.id}" would be non-finite`,
          ),
        )
      }
      return uv
    }

    for (let strip = 0; strip < segments; strip += 1) {
      const vertexIds = [0, 1, 2, 3].map((corner) =>
        vertexAtBoundary(corner, wall.planes[corner] === 0 ? strip : strip + 1),
      )
      const stripNormal = newell(vertexIds.map(resolve))
      const alignment = dot(stripNormal, wall.normal)
      if (!Number.isFinite(alignment) || alignment <= 0) {
        fail(
          issue(
            'collapsed-subdivision',
            'segments',
            `subdivision strip ${strip + 1} of face "${face.id}" would collapse or invert`,
          ),
        )
      }
      const id =
        strip === 0 ? face.id : claimId(`${face.id}-sub-${strip + 1}`, takenFaceIds)
      const built: F = mapped
        ? {
            ...face,
            id,
            vertexIds,
            uvs: [0, 1, 2, 3].map((corner) =>
              uvAtBoundary(corner, wall.planes[corner] === 0 ? strip : strip + 1),
            ),
          }
        : { ...face, id, vertexIds }
      faces.push(built)
      changedFaceIds.push(id)
    }
  })

  const vertices = [...classified.vertices, ...insertedVertices] as V[]
  if (
    vertices.length !== counts.vertices ||
    faces.length !== counts.faces
  ) {
    fail(issue('collapsed-subdivision', 'segments', 'subdivision recount mismatch'))
  }
  return { vertices, faces, insertedVertexIds, changedFaceIds, counts }
}
