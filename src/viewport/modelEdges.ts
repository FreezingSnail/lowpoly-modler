/**
 * Derive unique local-space model edge segments from native face loops.
 *
 * Connectivity is built once as unordered vertex-id pairs per part, then
 * resolved against current vertex positions. Distinct vertices are never
 * welded by coordinate: only identical vertex ids collapse to one edge, so
 * mapped seams and disconnected coincident vertices keep their own lines.
 *
 * Two modes:
 *  - `boundary`: face-loop edges from `Face.vertexIds` including the closing
 *    pair, deduplicated per part. A quad yields 4 edges (no triangulation
 *    diagonal); two adjoining quads share one deduplicated edge (7 total).
 *  - `triangles`: edges of the canonical rendered triangle fan/earcut
 *    (`computeFaceNormals` + `triangulateFace`, the same calls used by
 *    `meshGeometry`), deduplicated per part. A convex quad yields 5 edges
 *    including its fan diagonal; concave polygons match rendered picking
 *    triangle identities.
 */

import type {
  Mesh,
  MeshVertex,
  PartRecord,
  Vec3,
} from '../editor/document'
import { computeFaceNormals } from '../editor/faceShading'
import { triangulateFace } from '../editor/faceGeometry'

export type ModelEdgeMode = 'boundary' | 'triangles'

/** One unique undirected edge between two distinct vertex ids. */
export interface ModelEdgePair {
  /** First-seen endpoint vertex id (loop/triangle order). */
  readonly a: string
  /** Second endpoint vertex id. */
  readonly b: string
}

/**
 * Topology-only edge identity for one part. Positions are intentionally not
 * stored here so moved corners update coordinates without touching
 * connectivity (or, for `triangles`, without re-triangulating unless the
 * face's own triangulation changed).
 */
export interface ModelEdgeConnectivity {
  readonly partId: string
  readonly mode: ModelEdgeMode
  /** Unique unordered vertex-id pairs in deterministic first-seen order. */
  readonly edges: readonly ModelEdgePair[]
}

/** One resolved segment in the part's local geometry space. */
export interface ModelEdgeSegment {
  readonly partId: string
  readonly a: string
  readonly b: string
  readonly start: Vec3
  readonly end: Vec3
}

/** Resolved local-space edge data ready for a Three.js line buffer. */
export interface ModelEdgePositions {
  readonly partId: string
  readonly mode: ModelEdgeMode
  /** Retained (non-degenerate, resolvable) segments in connectivity order. */
  readonly segments: readonly ModelEdgeSegment[]
  /**
   * Flat local-space endpoint triples, two vertices (six floats) per
   * retained segment, for `BufferGeometry` position attributes.
   */
  readonly positions: Float32Array
}

/** Segments at or below this length are treated as degenerate and skipped. */
export const MODEL_EDGE_DEGENERATE_EPSILON = 1e-12

/** Minimal native part shape required for edge derivation. */
export type ModelEdgePart = Pick<PartRecord, 'id' | 'mesh'>

/** Current coordinates as either a vertex list or an id-indexed map. */
export type ModelEdgeCoordinateSource =
  | ReadonlyMap<string, Vec3>
  | readonly Pick<MeshVertex, 'id' | 'position'>[]

function edgeKey(a: string, b: string): string {
  // Length-prefixed ids keep the key unambiguous for arbitrary id strings.
  return a < b ? `${a.length}:${a}\u0000${b}` : `${b.length}:${b}\u0000${a}`
}

function addEdge(
  edges: ModelEdgePair[],
  seen: Set<string>,
  a: string,
  b: string,
): void {
  if (a === b) {
    return
  }
  const key = edgeKey(a, b)
  if (seen.has(key)) {
    return
  }
  seen.add(key)
  edges.push({ a, b })
}

function boundaryEdges(mesh: Mesh): ModelEdgePair[] {
  const knownVertexIds = new Set(mesh.vertices.map((vertex) => vertex.id))
  const edges: ModelEdgePair[] = []
  const seen = new Set<string>()
  for (const face of mesh.faces) {
    const ids = face.vertexIds
    if (ids.length < 3 || !ids.every((id) => knownVertexIds.has(id))) {
      continue
    }
    for (let index = 0; index < ids.length; index += 1) {
      const a = ids[index]!
      const b = ids[(index + 1) % ids.length]!
      addEdge(edges, seen, a, b)
    }
  }
  return edges
}

function triangleEdges(mesh: Mesh): ModelEdgePair[] {
  const positionsById = new Map(
    mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const faceNormals = computeFaceNormals(mesh)
  const edges: ModelEdgePair[] = []
  const seen = new Set<string>()

  for (const face of mesh.faces) {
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
    const normal = faceNormals.geometricByFaceId.get(face.id)
    if (normal === undefined) {
      continue
    }
    for (const [cornerA, cornerB, cornerC] of triangulateFace(
      corners,
      normal,
    )) {
      const a = face.vertexIds[cornerA]!
      const b = face.vertexIds[cornerB]!
      const c = face.vertexIds[cornerC]!
      addEdge(edges, seen, a, b)
      addEdge(edges, seen, b, c)
      addEdge(edges, seen, c, a)
    }
  }
  return edges
}

/**
 * Derive unique edge connectivity for one part from native faces. Never
 * mutates the input mesh. Degenerate face loops (<3 corners, missing
 * vertices, zero-area faces for `triangles`) are skipped consistently with
 * meshGeometry derivation.
 */
export function deriveModelEdgeConnectivity(
  part: ModelEdgePart,
  mode: ModelEdgeMode,
): ModelEdgeConnectivity {
  return {
    partId: part.id,
    mode,
    edges:
      mode === 'boundary' ? boundaryEdges(part.mesh) : triangleEdges(part.mesh),
  }
}

function coordinateLookup(
  source: ModelEdgeCoordinateSource,
): (vertexId: string) => Vec3 | undefined {
  if (Array.isArray(source)) {
    const positionsById = new Map<string, Vec3>()
    for (const vertex of source) {
      positionsById.set(vertex.id, vertex.position)
    }
    return (vertexId) => positionsById.get(vertexId)
  }
  const positionsById = source as ReadonlyMap<string, Vec3>
  return (vertexId) => positionsById.get(vertexId)
}

/**
 * Resolve connectivity against current local vertex coordinates. Missing
 * vertices and zero-length segments are skipped; distinct coincident vertex
 * ids keep separate segments. The input connectivity and coordinates are
 * never mutated, and returned segments carry fresh snapshot positions.
 */
export function resolveModelEdgePositions(
  connectivity: ModelEdgeConnectivity,
  source: ModelEdgeCoordinateSource,
): ModelEdgePositions {
  const lookup = coordinateLookup(source)
  const segments: ModelEdgeSegment[] = []
  const floatValues: number[] = []
  const epsilonSquared =
    MODEL_EDGE_DEGENERATE_EPSILON * MODEL_EDGE_DEGENERATE_EPSILON

  for (const edge of connectivity.edges) {
    const a = lookup(edge.a)
    const b = lookup(edge.b)
    if (a === undefined || b === undefined) {
      continue
    }
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dz = b.z - a.z
    if (dx * dx + dy * dy + dz * dz <= epsilonSquared) {
      continue
    }
    const start: Vec3 = { x: a.x, y: a.y, z: a.z }
    const end: Vec3 = { x: b.x, y: b.y, z: b.z }
    segments.push({
      partId: connectivity.partId,
      a: edge.a,
      b: edge.b,
      start,
      end,
    })
    floatValues.push(start.x, start.y, start.z, end.x, end.y, end.z)
  }

  return {
    partId: connectivity.partId,
    mode: connectivity.mode,
    segments,
    positions: new Float32Array(floatValues),
  }
}

/**
 * Convenience: derive connectivity for one part and resolve its current
 * local-space positions in one call.
 */
export function deriveModelEdgePositions(
  part: ModelEdgePart,
  mode: ModelEdgeMode,
): ModelEdgePositions {
  return resolveModelEdgePositions(
    deriveModelEdgeConnectivity(part, mode),
    part.mesh.vertices,
  )
}
