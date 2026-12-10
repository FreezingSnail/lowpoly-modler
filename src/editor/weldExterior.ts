/**
 * Reconstruct editable exterior polygons from a solid-union triangle output.
 *
 * Consumes the committed kernel output (`WeldUnionSuccess` from
 * `weldKernel.ts`: compacted double-precision positions, indexed triangles,
 * and one global source-triangle index per output triangle) together with the
 * operand provenance table (`WeldSourceTriangle[]` from `weldOperands.ts`).
 * Adjacent same-facing coplanar triangles are grouped into planar regions;
 * each region becomes one ordered simple polygon loop, or - when the region
 * has holes or a pinched boundary that no single simple loop can represent -
 * a partition of simple polygons covering exactly the same area. Triangles
 * are never merged across a hard (non-coplanar) edge.
 *
 * Boundary splits are preserved where a neighbouring polygon needs them: a
 * collinear boundary vertex is dropped only when it is straight in every
 * polygon that uses it, so dropping it from all of them at once keeps every
 * shared outline edge paired. The result is verified independently before it
 * is returned: the editor triangulation (`triangulateFace`) of the output
 * polygons must reproduce the input exterior area and signed volume, the
 * output loops must form one closed oriented shell with every edge paired,
 * and every input triangle must be attributed to exactly one output face.
 *
 * Each output face carries its constituent kernel fragments with full source
 * provenance (source part/face/triangle, colours, texture and slot) for the
 * paint-transfer stage. When the caller supplies destination-frame source
 * triangle positions (see `collectWeldSourceTrianglePositions`), each
 * fragment also carries source UVs interpolated at its own corners. No
 * texture mapping or document edit is performed here: the candidate mesh is
 * solid-coloured with a placeholder base colour taken from the face's first
 * fragment (destination part first when `destinationPartId` is given).
 */

import type { Mesh, MeshVertex, Rgba, SolidFace, Uv, Vec3 } from './document'
import { faceNormal, triangulateFace } from './faceGeometry'
import type { WeldUnionSuccess } from './weldKernel'
import type { WeldOperand, WeldSourceTriangle } from './weldOperands'

export type WeldExteriorFailureKind =
  | 'invalid-input'
  | 'open-shell'
  | 'non-manifold'
  | 'disconnected'
  | 'invalid-result'

export interface WeldExteriorFailure {
  ok: false
  kind: WeldExteriorFailureKind
  message: string
}

/** One surviving kernel triangle, attributed to its source triangle. */
export interface WeldExteriorFragment {
  /** Index of this triangle in the input `triangleIndices` array (per 3). */
  triangleIndex: number
  /** Global index into the input provenance table. */
  sourceTriangleIndex: number
  /** Provenance of the source triangle this fragment came from. */
  source: WeldSourceTriangle
  /** Input (kernel) vertex indices, in winding order. */
  inputVertexIndices: readonly [number, number, number]
  /** Destination-frame corner positions, in winding order. */
  positions: readonly [Vec3, Vec3, Vec3]
  /**
   * Destination-frame positions of the source triangle's corners, or null
   * when the caller did not supply source geometry.
   */
  sourcePositions: readonly [Vec3, Vec3, Vec3] | null
  /**
   * Source UVs interpolated at this fragment's corners, or null when the
   * source triangle is untextured or its geometry was not supplied.
   */
  uvs: readonly [Uv, Uv, Uv] | null
}

export interface WeldExteriorFace {
  id: string
  /** Ordered corner vertex ids of the candidate mesh (no repeated vertex). */
  vertexIds: string[]
  /** Indices into `mesh.vertices`, parallel to `vertexIds`. */
  vertexIndices: number[]
  /** Unit outward normal of the polygon plane. */
  normal: Vec3
  /** Constituent kernel fragments, ordered by `triangleIndex`. */
  fragments: readonly WeldExteriorFragment[]
  /** Distinct global source-triangle indices, in first-appearance order. */
  sourceTriangleIndices: readonly number[]
}

export interface WeldExteriorSuccess {
  ok: true
  /** Candidate editable mesh (solid faces; paint is resolved downstream). */
  mesh: Mesh
  /** Per-face reconstruction detail, parallel to `mesh.faces`. */
  faces: readonly WeldExteriorFace[]
  /** Number of editable polygon faces in `mesh`. */
  faceCount: number
  /** Number of vertices in `mesh`. */
  vertexCount: number
  /** Number of input kernel triangles attributed across all faces. */
  triangleCount: number
  /** Signed volume recomputed from the editor triangulation of `mesh`. */
  signedVolume: number
  bounds: { min: Vec3; max: Vec3 }
  tolerance: number
}

export type WeldExteriorResult = WeldExteriorSuccess | WeldExteriorFailure

/** Structural slice of `WeldUnionSuccess` plus the provenance table. */
export interface WeldExteriorInput {
  positions: ArrayLike<number>
  triangleIndices: ArrayLike<number>
  sourceTriangleIndices: ArrayLike<number>
  sourceTriangles: readonly WeldSourceTriangle[]
  /** Geometric tolerance; `options.tolerance` takes precedence. */
  tolerance?: number
}

export interface WeldExteriorOptions {
  tolerance?: number
  /**
   * Prefix for generated vertex/face ids (`<prefix>-vertex-<n>` /
   * `<prefix>-face-<n>`), following the primitive convention. Defaults to
   * `weld-exterior`; pass the destination part id in production so ids stay
   * unique across the document.
   */
  idPrefix?: string
  /** Ids that generated ids must avoid; collisions get a `-weld-<n>` suffix. */
  reservedIds?: Iterable<string>
  /** Part whose colour wins the placeholder base colour on mixed faces. */
  destinationPartId?: string
  /**
   * Destination-frame source triangle geometry: one flat XYZ triple of
   * corners (9 numbers) per entry of `sourceTriangles`, or null per triangle
   * when unavailable. Enables per-fragment UV interpolation.
   */
  sourceTrianglePositions?: readonly (ArrayLike<number> | null)[]
}

/**
 * Flatten each operand's triangles into destination-frame corner positions,
 * in the concatenated provenance order of `sourceTriangles`.
 */
export function collectWeldSourceTrianglePositions(
  operands: readonly Pick<WeldOperand, 'positions' | 'triangleIndices'>[],
): Float64Array[] {
  const collected: Float64Array[] = []
  for (const operand of operands) {
    const triCount = Math.floor(operand.triangleIndices.length / 3)
    for (let t = 0; t < triCount; t += 1) {
      const flat = new Float64Array(9)
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = operand.triangleIndices[t * 3 + corner]
        flat[corner * 3] = operand.positions[vertex * 3]
        flat[corner * 3 + 1] = operand.positions[vertex * 3 + 1]
        flat[corner * 3 + 2] = operand.positions[vertex * 3 + 2]
      }
      collected.push(flat)
    }
  }
  return collected
}

const TOLERANCE_SCALE = 1e-6
/** Dot-product slack for treating two unit normals as the same facing. */
const COPLANAR_DOT_SLACK = 1e-6
/** Sine slack for treating a boundary vertex as straight (collinear). */
const COLLINEAR_SIN_SLACK = 1e-6

function failure(
  kind: WeldExteriorFailureKind,
  message: string,
): WeldExteriorFailure {
  return { ok: false, kind, message }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

interface Point2 {
  x: number
  y: number
}

function signedArea2D(points: readonly Point2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    area += a.x * b.y - b.x * a.y
  }
  return area / 2
}

/** Orthonormal basis (u, v) with u x v = normal, for planar projection. */
function basisForNormal(normal: Vec3): { u: Vec3; v: Vec3 } {
  const components = [Math.abs(normal.x), Math.abs(normal.y), Math.abs(normal.z)]
  const axisIndex = components.indexOf(Math.min(...components))
  const helper: Vec3 =
    axisIndex === 0
      ? { x: 1, y: 0, z: 0 }
      : axisIndex === 1
        ? { x: 0, y: 1, z: 0 }
        : { x: 0, y: 0, z: 1 }
  const rawU = cross(helper, normal)
  const rawULength = Math.hypot(rawU.x, rawU.y, rawU.z)
  const u: Vec3 = {
    x: rawU.x / rawULength,
    y: rawU.y / rawULength,
    z: rawU.z / rawULength,
  }
  return { u, v: cross(normal, u) }
}

function projectToPlane(
  point: Vec3,
  origin: Vec3,
  basis: { u: Vec3; v: Vec3 },
): Point2 {
  const relative = sub(point, origin)
  return { x: dot(relative, basis.u), y: dot(relative, basis.v) }
}

/** Signed distance of `point` from the line through `a`-`b`, with length. */
function segmentDistance(
  a: Point2,
  b: Point2,
  point: Point2,
): { distance: number; length: number } {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length = Math.hypot(dx, dy)
  if (length <= 0) return { distance: Math.hypot(point.x - a.x, point.y - a.y), length }
  const distance = Math.abs((point.x - a.x) * dy - (point.y - a.y) * dx) / length
  return { distance, length }
}

function pointOnSegment(
  a: Point2,
  b: Point2,
  point: Point2,
  tolerance: number,
): boolean {
  const { distance, length } = segmentDistance(a, b, point)
  if (distance > tolerance) return false
  const projection =
    length <= 0
      ? 0
      : ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / length
  return projection >= -tolerance && projection <= length + tolerance
}

function cross2(a: Point2, b: Point2, point: Point2): number {
  return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)
}

/** True when segments a-b and c-d cross or touch (within tolerance). */
function segmentsTouch(
  a: Point2,
  b: Point2,
  c: Point2,
  d: Point2,
  tolerance: number,
): boolean {
  const abLength = Math.hypot(b.x - a.x, b.y - a.y)
  const cdLength = Math.hypot(d.x - c.x, d.y - c.y)
  if (abLength <= 0 || cdLength <= 0) return false
  const o1 = cross2(a, b, c) / abLength
  const o2 = cross2(a, b, d) / abLength
  const o3 = cross2(c, d, a) / cdLength
  const o4 = cross2(c, d, b) / cdLength
  const strict =
    ((o1 > tolerance && o2 < -tolerance) || (o1 < -tolerance && o2 > tolerance)) &&
    ((o3 > tolerance && o4 < -tolerance) || (o3 < -tolerance && o4 > tolerance))
  if (strict) return true
  return (
    pointOnSegment(a, b, c, tolerance) ||
    pointOnSegment(a, b, d, tolerance) ||
    pointOnSegment(c, d, a, tolerance) ||
    pointOnSegment(c, d, b, tolerance)
  )
}

/**
 * Validate a projected loop: at least three points, no zero-length or
 * backtracking (spike) edges, and no crossings or touches between
 * non-adjacent edges. Collinear consecutive points are allowed.
 */
function isSimpleLoop2D(points: readonly Point2[], tolerance: number): boolean {
  const count = points.length
  if (count < 3) return false
  for (let index = 0; index < count; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % count]
    const lengthSq = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y)
    if (!(lengthSq > tolerance * tolerance)) return false
  }
  // Adjacent edges may only meet at their shared endpoint (no spike).
  for (let index = 0; index < count; index += 1) {
    const previous = points[(index + count - 1) % count]
    const vertex = points[index]
    const next = points[(index + 1) % count]
    const toPrevious = { x: previous.x - vertex.x, y: previous.y - vertex.y }
    const toNext = { x: next.x - vertex.x, y: next.y - vertex.y }
    const crossValue = toPrevious.x * toNext.y - toPrevious.y * toNext.x
    const lengths =
      Math.hypot(toPrevious.x, toPrevious.y) * Math.hypot(toNext.x, toNext.y)
    const dotValue = toPrevious.x * toNext.x + toPrevious.y * toNext.y
    if (
      lengths > 0 &&
      Math.abs(crossValue) / lengths <= COLLINEAR_SIN_SLACK &&
      dotValue > 0
    ) {
      return false
    }
  }
  for (let i = 0; i < count; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % count]
    for (let j = i + 2; j < count; j += 1) {
      if (i === 0 && j === count - 1) continue
      const c = points[j]
      const d = points[(j + 1) % count]
      if (segmentsTouch(a, b, c, d, tolerance)) return false
    }
  }
  return true
}

/** Rotate a loop so its smallest vertex index comes first (deterministic). */
function rotateLoop(loop: readonly number[]): number[] {
  let start = 0
  for (let index = 1; index < loop.length; index += 1) {
    if (loop[index] < loop[start]) start = index
  }
  return [...loop.slice(start), ...loop.slice(0, start)]
}

interface RegionPolygon {
  loop: number[]
  fragments: number[]
  normal: Vec3
}

interface EdgeUse {
  from: number
  to: number
  triangle: number
}

/**
 * Reconstruct editable exterior polygons from attributable union triangles.
 * Returns a typed failure (and no partial mesh) for malformed, open,
 * non-manifold, disconnected, or inward inputs, and when the reconstructed
 * polygons do not verify against the input exterior.
 */
export function reconstructWeldExterior(
  input: WeldExteriorInput,
  options: WeldExteriorOptions = {},
): WeldExteriorResult {
  // ---- Input shape validation -------------------------------------------
  const vertexCount = input.positions.length / 3
  if (
    !Number.isInteger(vertexCount) ||
    vertexCount <= 0 ||
    input.triangleIndices.length % 3 !== 0 ||
    input.triangleIndices.length === 0
  ) {
    return failure('invalid-input', 'Weld exterior input has malformed triangle data')
  }
  const triCount = input.triangleIndices.length / 3
  if (input.sourceTriangleIndices.length !== triCount) {
    return failure(
      'invalid-input',
      'Weld exterior input source indices do not match its triangle count',
    )
  }
  const vertices: Vec3[] = []
  const boundsMin: Vec3 = {
    x: Infinity,
    y: Infinity,
    z: Infinity,
  }
  const boundsMax: Vec3 = {
    x: -Infinity,
    y: -Infinity,
    z: -Infinity,
  }
  for (let i = 0; i < vertexCount; i += 1) {
    const point: Vec3 = {
      x: input.positions[i * 3],
      y: input.positions[i * 3 + 1],
      z: input.positions[i * 3 + 2],
    }
    if (!isFiniteVec3(point)) {
      return failure('invalid-input', `Weld exterior vertex ${i} is not finite`)
    }
    vertices.push(point)
    boundsMin.x = Math.min(boundsMin.x, point.x)
    boundsMin.y = Math.min(boundsMin.y, point.y)
    boundsMin.z = Math.min(boundsMin.z, point.z)
    boundsMax.x = Math.max(boundsMax.x, point.x)
    boundsMax.y = Math.max(boundsMax.y, point.y)
    boundsMax.z = Math.max(boundsMax.z, point.z)
  }
  const diagonal = Math.hypot(
    boundsMax.x - boundsMin.x,
    boundsMax.y - boundsMin.y,
    boundsMax.z - boundsMin.z,
  )
  if (!(diagonal > 0) || !Number.isFinite(diagonal)) {
    return failure('invalid-input', 'Weld exterior input has empty bounds')
  }
  const requestedTolerance = options.tolerance ?? input.tolerance
  if (
    requestedTolerance !== undefined &&
    (!Number.isFinite(requestedTolerance) || requestedTolerance <= 0)
  ) {
    return failure('invalid-input', 'Weld exterior tolerance must be positive and finite')
  }
  const tolerance = requestedTolerance ?? diagonal * TOLERANCE_SCALE

  const idPrefix = (options.idPrefix ?? 'weld-exterior').trim()
  if (idPrefix.length === 0) {
    return failure('invalid-input', 'Weld exterior id prefix must not be blank')
  }

  let sourcePositionsByIndex: (readonly [Vec3, Vec3, Vec3] | null)[] | null = null
  if (options.sourceTrianglePositions !== undefined) {
    if (options.sourceTrianglePositions.length !== input.sourceTriangles.length) {
      return failure(
        'invalid-input',
        'Weld exterior source triangle positions do not match the provenance table',
      )
    }
    sourcePositionsByIndex = []
    for (const entry of options.sourceTrianglePositions) {
      if (entry === null) {
        sourcePositionsByIndex.push(null)
        continue
      }
      if (entry.length !== 9) {
        return failure(
          'invalid-input',
          'Weld exterior source triangle positions must hold 9 numbers per triangle',
        )
      }
      const corners: Vec3[] = []
      let malformed = false
      for (let corner = 0; corner < 3; corner += 1) {
        const point: Vec3 = {
          x: entry[corner * 3],
          y: entry[corner * 3 + 1],
          z: entry[corner * 3 + 2],
        }
        if (!isFiniteVec3(point)) malformed = true
        corners.push(point)
      }
      if (malformed) {
        return failure(
          'invalid-input',
          'Weld exterior source triangle positions must be finite',
        )
      }
      sourcePositionsByIndex.push(corners as [Vec3, Vec3, Vec3])
    }
  }

  // ---- Triangles, normals, edge incidence --------------------------------
  interface Triangle {
    indices: [number, number, number]
    normal: Vec3
    area: number
  }
  const triangles: Triangle[] = []
  for (let t = 0; t < triCount; t += 1) {
    const sourceIndex = input.sourceTriangleIndices[t]
    if (
      !Number.isInteger(sourceIndex) ||
      sourceIndex < 0 ||
      sourceIndex >= input.sourceTriangles.length ||
      input.sourceTriangles[sourceIndex] === undefined ||
      input.sourceTriangles[sourceIndex] === null
    ) {
      return failure(
        'invalid-input',
        `Weld exterior triangle ${t} has unattributable source index ${sourceIndex}`,
      )
    }
    const indices: [number, number, number] = [
      input.triangleIndices[t * 3],
      input.triangleIndices[t * 3 + 1],
      input.triangleIndices[t * 3 + 2],
    ]
    for (const vertex of indices) {
      if (!Number.isInteger(vertex) || vertex < 0 || vertex >= vertexCount) {
        return failure(
          'invalid-input',
          `Weld exterior triangle ${t} references vertex ${vertex} out of range`,
        )
      }
    }
    if (indices[0] === indices[1] || indices[1] === indices[2] || indices[0] === indices[2]) {
      return failure('invalid-input', `Weld exterior triangle ${t} repeats a vertex`)
    }
    const [a, b, c] = indices.map((index) => vertices[index])
    const crossValue = cross(sub(b, a), sub(c, a))
    const crossLength = Math.hypot(crossValue.x, crossValue.y, crossValue.z)
    if (!(crossLength > tolerance)) {
      return failure('invalid-input', `Weld exterior triangle ${t} is degenerate`)
    }
    triangles.push({
      indices,
      normal: {
        x: crossValue.x / crossLength,
        y: crossValue.y / crossLength,
        z: crossValue.z / crossLength,
      },
      area: crossLength / 2,
    })
  }

  const edgeKey = (a: number, b: number): string =>
    a < b ? `${a}|${b}` : `${b}|${a}`
  const edgeUses = new Map<string, EdgeUse[]>()
  triangles.forEach((triangle, t) => {
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangle.indices[corner]
      const to = triangle.indices[(corner + 1) % 3]
      const key = edgeKey(from, to)
      const uses = edgeUses.get(key) ?? []
      uses.push({ from, to, triangle: t })
      edgeUses.set(key, uses)
    }
  })
  for (const uses of edgeUses.values()) {
    if (uses.length === 1) {
      return failure(
        'open-shell',
        `Weld exterior is open: edge ${uses[0].from}->${uses[0].to} has only one incident triangle`,
      )
    }
    if (uses.length > 2) {
      return failure(
        'non-manifold',
        `Weld exterior is non-manifold: an edge has ${uses.length} incident triangles`,
      )
    }
    if (uses[0].from === uses[1].from) {
      return failure(
        'non-manifold',
        'Weld exterior has inconsistently wound triangles (an edge is used twice in one direction)',
      )
    }
  }

  const neighbors: number[][] = triangles.map(() => [])
  for (const uses of edgeUses.values()) {
    neighbors[uses[0].triangle].push(uses[1].triangle)
    neighbors[uses[1].triangle].push(uses[0].triangle)
  }

  // One connected exterior through shared edges.
  const connected = new Set<number>([0])
  const queue = [0]
  while (queue.length > 0) {
    const current = queue.pop()!
    for (const neighbor of neighbors[current]) {
      if (!connected.has(neighbor)) {
        connected.add(neighbor)
        queue.push(neighbor)
      }
    }
  }
  if (connected.size !== triCount) {
    return failure(
      'disconnected',
      'Weld exterior is not one connected shell through shared edges',
    )
  }

  // Vertex link: triangles around one vertex form a single fan.
  const incidentByVertex = new Map<number, number[]>()
  triangles.forEach((triangle, t) => {
    for (const vertex of triangle.indices) {
      const incident = incidentByVertex.get(vertex) ?? []
      incident.push(t)
      incidentByVertex.set(vertex, incident)
    }
  })
  for (const [vertex, incident] of incidentByVertex) {
    if (incident.length <= 1) continue
    const incidentSet = new Set(incident)
    const fanAdjacency = new Map<number, number[]>(
      incident.map((t) => [t, [] as number[]]),
    )
    for (const t of incident) {
      const { indices } = triangles[t]
      for (let corner = 0; corner < 3; corner += 1) {
        const from = indices[corner]
        const to = indices[(corner + 1) % 3]
        if (from !== vertex && to !== vertex) continue
        for (const use of edgeUses.get(edgeKey(from, to)) ?? []) {
          if (incidentSet.has(use.triangle) && use.triangle !== t) {
            fanAdjacency.get(t)!.push(use.triangle)
          }
        }
      }
    }
    const fanVisited = new Set<number>([incident[0]])
    const fanQueue = [incident[0]]
    while (fanQueue.length > 0) {
      const current = fanQueue.pop()!
      for (const neighbor of fanAdjacency.get(current) ?? []) {
        if (!fanVisited.has(neighbor)) {
          fanVisited.add(neighbor)
          fanQueue.push(neighbor)
        }
      }
    }
    if (fanVisited.size !== incident.length) {
      return failure(
        'non-manifold',
        `Weld exterior is non-manifold at vertex ${vertex} (split fan)`,
      )
    }
  }

  let inputVolume = 0
  for (const triangle of triangles) {
    const [a, b, c] = triangle.indices.map((index) => vertices[index])
    inputVolume += dot(a, cross(b, c)) / 6
  }
  if (!(inputVolume > diagonal * diagonal * diagonal * 1e-12)) {
    return failure(
      'invalid-result',
      `Weld exterior has no positive outward volume (${inputVolume})`,
    )
  }

  // ---- Coplanar grouping (never across a hard edge) ----------------------
  const mergeable = (a: number, b: number): boolean => {
    const triA = triangles[a]
    const triB = triangles[b]
    if (dot(triA.normal, triB.normal) < 1 - COPLANAR_DOT_SLACK) return false
    const origin = vertices[triA.indices[0]]
    for (const index of triB.indices) {
      if (Math.abs(dot(sub(vertices[index], origin), triA.normal)) > tolerance) {
        return false
      }
    }
    return true
  }

  const regionOf = new Array<number>(triCount).fill(-1)
  const regions: number[][] = []
  for (let start = 0; start < triCount; start += 1) {
    if (regionOf[start] !== -1) continue
    const regionIndex = regions.length
    const region: number[] = []
    const stack = [start]
    regionOf[start] = regionIndex
    while (stack.length > 0) {
      const current = stack.pop()!
      region.push(current)
      for (const neighbor of neighbors[current]) {
        if (regionOf[neighbor] === -1 && mergeable(current, neighbor)) {
          regionOf[neighbor] = regionIndex
          stack.push(neighbor)
        }
      }
    }
    region.sort((x, y) => x - y)
    regions.push(region)
  }

  // ---- Boundary loops per region -----------------------------------------
  const projectRegion = (
    loop: readonly number[],
    normal: Vec3,
  ): Point2[] => {
    const basis = basisForNormal(normal)
    const origin = vertices[loop[0]]
    return loop.map((index) => projectToPlane(vertices[index], origin, basis))
  }

  const loopIsValid = (
    loop: readonly number[],
    normal: Vec3,
  ): boolean => {
    if (loop.length < 3) return false
    if (new Set(loop).size !== loop.length) return false
    const points = projectRegion(loop, normal)
    if (Math.abs(signedArea2D(points)) <= tolerance * tolerance) return false
    return isSimpleLoop2D(points, tolerance)
  }

  const extractLoops = (
    region: readonly number[],
    regionSet: ReadonlySet<number>,
    normal: Vec3,
  ): number[][] | null => {
    const basis = basisForNormal(normal)
    const outgoing = new Map<number, number[]>()
    const directedEdges: { from: number; to: number }[] = []
    for (const t of region) {
      const { indices } = triangles[t]
      for (let corner = 0; corner < 3; corner += 1) {
        const from = indices[corner]
        const to = indices[(corner + 1) % 3]
        const uses = edgeUses.get(edgeKey(from, to)) ?? []
        const other = uses.find((use) => use.triangle !== t)
        if (other === undefined || regionSet.has(other.triangle)) continue
        directedEdges.push({ from, to })
        const outs = outgoing.get(from) ?? []
        outs.push(to)
        outgoing.set(from, outs)
      }
    }
    if (directedEdges.length === 0) return null
    const visited = new Set<string>()
    const loops: number[][] = []
    for (const edge of directedEdges) {
      const edgeName = `${edge.from}>${edge.to}`
      if (visited.has(edgeName)) continue
      const loop: number[] = [edge.from]
      visited.add(edgeName)
      let current = edge.to
      let previous = edge.from
      let guard = 0
      while (current !== edge.from) {
        if (++guard > directedEdges.length + 1) return null
        loop.push(current)
        const candidates = outgoing.get(current) ?? []
        if (candidates.length === 0) return null
        let next: number
        if (candidates.length === 1) {
          next = candidates[0]
        } else {
          // Pinched vertex: keep the region on one side by taking the
          // outgoing edge next clockwise from the reverse direction.
          const origin = vertices[current]
          const reverseAngle = Math.atan2(
            dot(sub(vertices[previous], origin), basis.v),
            dot(sub(vertices[previous], origin), basis.u),
          )
          let bestDelta = Infinity
          next = candidates[0]
          for (const candidate of candidates) {
            const direction = sub(vertices[candidate], origin)
            const angle = Math.atan2(dot(direction, basis.v), dot(direction, basis.u))
            let delta = (reverseAngle - angle) % (2 * Math.PI)
            if (delta <= 0) delta += 2 * Math.PI
            if (delta < bestDelta) {
              bestDelta = delta
              next = candidate
            }
          }
        }
        const nextName = `${current}>${next}`
        if (visited.has(nextName)) return null
        visited.add(nextName)
        previous = current
        current = next
      }
      if (loop.length < 3) return null
      loops.push(loop)
    }
    return loops
  }

  /**
   * Partition a holed/pinched region into simple polygons by greedily
   * merging its own triangles across shared interior edges. Every grouping
   * produced here is validated simple, so the opening is never filled.
   */
  const partitionRegion = (
    region: readonly number[],
    normal: Vec3,
  ): RegionPolygon[] => {
    let subPolygons: RegionPolygon[] = region.map((t) => ({
      loop: [...triangles[t].indices],
      fragments: [t],
      normal,
    }))
    const tryMerge = (first: RegionPolygon, second: RegionPolygon): number[] | null => {
      const secondEdges = new Map<string, { from: number; to: number }>()
      for (let i = 0; i < second.loop.length; i += 1) {
        const from = second.loop[i]
        const to = second.loop[(i + 1) % second.loop.length]
        secondEdges.set(edgeKey(from, to), { from, to })
      }
      for (let i = 0; i < first.loop.length; i += 1) {
        const from = first.loop[i]
        const to = first.loop[(i + 1) % first.loop.length]
        const reverse = secondEdges.get(edgeKey(from, to))
        if (reverse === undefined || reverse.from !== to || reverse.to !== from) {
          continue
        }
        const merged: number[] = []
        // Walk first loop from `to` back to `from`, then second loop from
        // `from` (exclusive, already present) back to `to` (exclusive).
        for (let step = 0; step <= first.loop.length; step += 1) {
          const vertex = first.loop[(i + 1 + step) % first.loop.length]
          merged.push(vertex)
          if (vertex === from) break
        }
        const secondStart = second.loop.indexOf(to)
        for (let step = 1; step < second.loop.length; step += 1) {
          const vertex = second.loop[(secondStart + step) % second.loop.length]
          if (vertex === to) break
          merged.push(vertex)
        }
        if (loopIsValid(merged, normal)) return merged
      }
      return null
    }
    for (;;) {
      let mergedAny = false
      outer: for (let p = 0; p < subPolygons.length; p += 1) {
        for (let q = p + 1; q < subPolygons.length; q += 1) {
          const merged = tryMerge(subPolygons[p], subPolygons[q])
          if (merged !== null) {
            subPolygons[p] = {
              loop: merged,
              fragments: [...subPolygons[p].fragments, ...subPolygons[q].fragments],
              normal,
            }
            subPolygons.splice(q, 1)
            mergedAny = true
            break outer
          }
        }
      }
      if (!mergedAny) break
    }
    for (const subPolygon of subPolygons) {
      subPolygon.fragments.sort((a, b) => a - b)
    }
    return subPolygons
  }

  const polygons: RegionPolygon[] = []
  for (const region of regions) {
    const normal = triangles[region[0]].normal
    const regionSet = new Set(region)
    const loops = extractLoops(region, regionSet, normal)
    if (
      loops !== null &&
      loops.length === 1 &&
      loopIsValid(loops[0], normal)
    ) {
      polygons.push({
        loop: rotateLoop(loops[0]),
        fragments: [...region],
        normal,
      })
    } else {
      for (const subPolygon of partitionRegion(region, normal)) {
        polygons.push({ ...subPolygon, loop: rotateLoop(subPolygon.loop) })
      }
    }
  }

  // ---- Drop collinear boundary vertices no polygon needs ------------------
  const edgesPaired = (loops: readonly (readonly number[])[]): boolean => {
    const uses = new Map<string, { from: number }[]>()
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i += 1) {
        const from = loop[i]
        const to = loop[(i + 1) % loop.length]
        const key = edgeKey(from, to)
        const list = uses.get(key) ?? []
        list.push({ from })
        uses.set(key, list)
      }
    }
    for (const list of uses.values()) {
      if (list.length !== 2 || list[0].from === list[1].from) return false
    }
    return true
  }

  const straightEverywhere = new Map<number, boolean>()
  for (const polygon of polygons) {
    const { loop } = polygon
    for (let i = 0; i < loop.length; i += 1) {
      const vertex = loop[i]
      const previous = vertices[loop[(i + loop.length - 1) % loop.length]]
      const current = vertices[vertex]
      const next = vertices[loop[(i + 1) % loop.length]]
      const inVector = sub(current, previous)
      const outVector = sub(next, current)
      const inLength = Math.hypot(inVector.x, inVector.y, inVector.z)
      const outLength = Math.hypot(outVector.x, outVector.y, outVector.z)
      const crossVector = cross(inVector, outVector)
      const crossLength = Math.hypot(
        crossVector.x,
        crossVector.y,
        crossVector.z,
      )
      const straight =
        inLength > 0 &&
        outLength > 0 &&
        dot(inVector, outVector) > 0 &&
        crossLength / (inLength * outLength) <= COLLINEAR_SIN_SLACK
      straightEverywhere.set(
        vertex,
        (straightEverywhere.get(vertex) ?? true) && straight,
      )
    }
  }
  const removable = new Set(
    [...straightEverywhere.entries()]
      .filter(([, straight]) => straight)
      .map(([vertex]) => vertex),
  )
  if (removable.size > 0) {
    const simplified: RegionPolygon[] = []
    let simplificationOk = true
    for (const polygon of polygons) {
      const loop = polygon.loop.filter((vertex) => !removable.has(vertex))
      if (
        loop.length < 3 ||
        !loopIsValid(loop, polygon.normal) ||
        Math.abs(
          Math.abs(signedArea2D(projectRegion(loop, polygon.normal))) -
            Math.abs(signedArea2D(projectRegion(polygon.loop, polygon.normal))),
        ) > tolerance * diagonal + 1e-6 * Math.abs(
          signedArea2D(projectRegion(polygon.loop, polygon.normal)),
        )
      ) {
        simplificationOk = false
        break
      }
      simplified.push({ ...polygon, loop: rotateLoop(loop) })
    }
    if (simplificationOk && edgesPaired(simplified.map((p) => p.loop))) {
      polygons.length = 0
      polygons.push(...simplified)
    }
  }

  // ---- Independent verification -------------------------------------------
  if (!edgesPaired(polygons.map((p) => p.loop))) {
    return failure(
      'invalid-result',
      'Reconstructed exterior is not a closed shell: a polygon edge is not paired',
    )
  }
  const fragmentOwner = new Array<number>(triCount).fill(-1)
  polygons.forEach((polygon, faceIndex) => {
    for (const t of polygon.fragments) fragmentOwner[t] = faceIndex
  })
  if (fragmentOwner.some((owner) => owner === -1)) {
    return failure(
      'invalid-result',
      'Reconstructed exterior does not attribute every input triangle',
    )
  }

  let outputVolume = 0
  for (const polygon of polygons) {
    const points = polygon.loop.map((index) => vertices[index])
    const normal = faceNormal(points, 0)
    if (normal === null || dot(normal, polygon.normal) <= 0) {
      return failure(
        'invalid-result',
        'Reconstructed polygon has no outward normal matching its region',
      )
    }
    polygon.normal = normal
    const triangulated = triangulateFace(points, normal)
    if (triangulated.length === 0) {
      return failure(
        'invalid-result',
        'Editor triangulation of a reconstructed polygon produced no triangles',
      )
    }
    let triangulatedArea = 0
    for (const cornerIndices of triangulated) {
      if (new Set(cornerIndices).size !== 3) {
        return failure(
          'invalid-result',
          'Editor triangulation of a reconstructed polygon is degenerate',
        )
      }
      const [a, b, c] = cornerIndices.map((corner) => points[corner])
      const cValue = cross(sub(b, a), sub(c, a))
      triangulatedArea += Math.hypot(cValue.x, cValue.y, cValue.z) / 2
      outputVolume += dot(a, cross(b, c)) / 6
    }
    const fragmentArea = polygon.fragments.reduce(
      (sum, t) => sum + triangles[t].area,
      0,
    )
    const areaSlack = Math.abs(fragmentArea) * 1e-6 + tolerance * diagonal
    if (Math.abs(triangulatedArea - fragmentArea) > areaSlack) {
      return failure(
        'invalid-result',
        'Editor triangulation of a reconstructed polygon does not reproduce its region area',
      )
    }
  }
  const volumeSlack =
    Math.abs(inputVolume) * 1e-6 + diagonal * diagonal * diagonal * 1e-9
  if (!(outputVolume > 0) || Math.abs(outputVolume - inputVolume) > volumeSlack) {
    return failure(
      'invalid-result',
      `Reconstructed exterior volume ${outputVolume} does not match the union volume ${inputVolume}`,
    )
  }

  // ---- Build the candidate mesh and fragment attribution ------------------
  const usedIds = new Set<string>(options.reservedIds ?? [])
  const allocateId = (kind: 'vertex' | 'face', index: number): string => {
    const base = `${idPrefix}-${kind}-${index}`
    let candidate = base
    let suffix = 0
    while (usedIds.has(candidate)) {
      suffix += 1
      candidate = `${base}-weld-${suffix}`
    }
    usedIds.add(candidate)
    return candidate
  }

  const outputIndexByInput = new Map<number, number>()
  const meshVertices: MeshVertex[] = []
  for (const polygon of polygons) {
    for (const inputIndex of polygon.loop) {
      if (!outputIndexByInput.has(inputIndex)) {
        const outputIndex = meshVertices.length
        outputIndexByInput.set(inputIndex, outputIndex)
        meshVertices.push({
          id: allocateId('vertex', outputIndex),
          position: { ...vertices[inputIndex] },
        })
      }
    }
  }

  const interpolatedUvs = (
    source: WeldSourceTriangle,
    sourcePositions: readonly [Vec3, Vec3, Vec3] | null,
    fragmentPositions: readonly [Vec3, Vec3, Vec3],
  ): readonly [Uv, Uv, Uv] | null => {
    if (source.uvs === null || sourcePositions === null) return null
    const [s0, s1, s2] = sourcePositions
    const sourceNormal = cross(sub(s1, s0), sub(s2, s0))
    const components = [
      Math.abs(sourceNormal.x),
      Math.abs(sourceNormal.y),
      Math.abs(sourceNormal.z),
    ]
    const dropAxis = components.indexOf(Math.max(...components))
    const project = (point: Vec3): Point2 =>
      dropAxis === 0
        ? { x: point.y, y: point.z }
        : dropAxis === 1
          ? { x: point.z, y: point.x }
          : { x: point.x, y: point.y }
    const a = project(s0)
    const b = project(s1)
    const c = project(s2)
    const denominator =
      (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y)
    if (!(Math.abs(denominator) > 0) || !Number.isFinite(denominator)) return null
    const uvs: Uv[] = []
    for (const point of fragmentPositions) {
      const p = project(point)
      const w0 =
        ((b.y - c.y) * (p.x - c.x) + (c.x - b.x) * (p.y - c.y)) / denominator
      const w1 =
        ((c.y - a.y) * (p.x - c.x) + (a.x - c.x) * (p.y - c.y)) / denominator
      const w2 = 1 - w0 - w1
      const weights = [w0, w1, w2]
      if (weights.some((w) => w < -1e-6 || w > 1 + 1e-6)) return null
      const clamped = weights.map((w) => Math.min(1, Math.max(0, w)))
      const sum = clamped[0] + clamped[1] + clamped[2]
      if (!(sum > 0)) return null
      uvs.push({
        u:
          (clamped[0] * source.uvs[0].u +
            clamped[1] * source.uvs[1].u +
            clamped[2] * source.uvs[2].u) /
          sum,
        v:
          (clamped[0] * source.uvs[0].v +
            clamped[1] * source.uvs[1].v +
            clamped[2] * source.uvs[2].v) /
          sum,
      })
    }
    return uvs as [Uv, Uv, Uv]
  }

  const copySource = (source: WeldSourceTriangle): WeldSourceTriangle => ({
    ...source,
    cornerIndices: [...source.cornerIndices] as [number, number, number],
    sourceVertexIds: [...source.sourceVertexIds] as [string, string, string],
    baseColor: [...source.baseColor] as Rgba,
    uvs:
      source.uvs === null
        ? null
        : (source.uvs.map((uv) => ({ ...uv })) as [Uv, Uv, Uv]),
  })

  const meshFaces: SolidFace[] = []
  const faces: WeldExteriorFace[] = []
  polygons.forEach((polygon, faceIndex) => {
    const sortedFragments = [...polygon.fragments].sort((a, b) => a - b)
    const fragments: WeldExteriorFragment[] = sortedFragments.map((t) => {
      const sourceIndex = input.sourceTriangleIndices[t]
      const source = copySource(input.sourceTriangles[sourceIndex])
      const positions = triangles[t].indices.map(
        (index) => ({ ...vertices[index] }),
      ) as [Vec3, Vec3, Vec3]
      const sourcePositions =
        sourcePositionsByIndex === null
          ? null
          : sourcePositionsByIndex[sourceIndex]
      return {
        triangleIndex: t,
        sourceTriangleIndex: sourceIndex,
        source,
        inputVertexIndices: [...triangles[t].indices] as [number, number, number],
        positions,
        sourcePositions:
          sourcePositions === null
            ? null
            : sourcePositions.map((point) => ({ ...point })) as [Vec3, Vec3, Vec3],
        uvs: interpolatedUvs(source, sourcePositions, positions),
      }
    })
    const preferred =
      options.destinationPartId === undefined
        ? fragments[0]
        : (fragments.find(
            (fragment) => fragment.source.partId === options.destinationPartId,
          ) ?? fragments[0])
    const vertexIndices = polygon.loop.map(
      (inputIndex) => outputIndexByInput.get(inputIndex)!,
    )
    const vertexIds = vertexIndices.map((index) => meshVertices[index].id)
    const faceId = allocateId('face', faceIndex)
    meshFaces.push({
      id: faceId,
      vertexIds: [...vertexIds],
      baseColor: [...preferred.source.baseColor] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    })
    const seenSources = new Set<number>()
    const sourceTriangleIndices: number[] = []
    for (const fragment of fragments) {
      if (!seenSources.has(fragment.sourceTriangleIndex)) {
        seenSources.add(fragment.sourceTriangleIndex)
        sourceTriangleIndices.push(fragment.sourceTriangleIndex)
      }
    }
    faces.push({
      id: faceId,
      vertexIds,
      vertexIndices,
      normal: { ...polygon.normal },
      fragments,
      sourceTriangleIndices,
    })
  })

  const outMin: Vec3 = { x: Infinity, y: Infinity, z: Infinity }
  const outMax: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (const vertex of meshVertices) {
    outMin.x = Math.min(outMin.x, vertex.position.x)
    outMin.y = Math.min(outMin.y, vertex.position.y)
    outMin.z = Math.min(outMin.z, vertex.position.z)
    outMax.x = Math.max(outMax.x, vertex.position.x)
    outMax.y = Math.max(outMax.y, vertex.position.y)
    outMax.z = Math.max(outMax.z, vertex.position.z)
  }

  return {
    ok: true,
    mesh: { vertices: meshVertices, faces: meshFaces },
    faces,
    faceCount: meshFaces.length,
    vertexCount: meshVertices.length,
    triangleCount: triCount,
    signedVolume: outputVolume,
    bounds: { min: outMin, max: outMax },
    tolerance,
  }
}

/**
 * Convenience wrapper over the committed kernel output: reconstructs the
 * exterior polygons for a successful `WeldUnionSuccess` against the operand
 * provenance table (`WeldPreparationResult.sourceTriangles`).
 */
export function reconstructWeldExteriorFromUnion(
  union: Pick<
    WeldUnionSuccess,
    'positions' | 'triangleIndices' | 'sourceTriangleIndices' | 'tolerance'
  >,
  sourceTriangles: readonly WeldSourceTriangle[],
  options: WeldExteriorOptions = {},
): WeldExteriorResult {
  return reconstructWeldExterior(
    {
      positions: union.positions,
      triangleIndices: union.triangleIndices,
      sourceTriangleIndices: union.sourceTriangleIndices,
      sourceTriangles,
      tolerance: union.tolerance,
    },
    options,
  )
}
