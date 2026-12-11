/**
 * Mesh adjacency derived from the ordered face loops of one part.
 *
 * A canonical edge is the unordered pair of its endpoint vertex ids; every
 * face loop that walks between the pair contributes one oriented occurrence
 * (face id plus the corner indices it connects). The index is rebuilt from
 * the loops on every snapshot — meshes are immutable records, so
 * {@link getMeshAdjacency} caches by mesh reference while pure edits that
 * need a current-snapshot guarantee call {@link buildMeshAdjacency}.
 *
 * This is the shared topology probe for the modeling-fidelity increments:
 * edge-length validation here, smooth-normal fans in `.4`, and the cut and
 * bevel preflights in `.5`/`.6` all read the same occurrence lists instead
 * of re-walking loops differently.
 */

import type { Mesh } from './document'

/** One directed walk of a canonical edge inside a face loop. */
export interface MeshEdgeOccurrence {
  readonly faceId: string
  /** Index of `fromVertexId` within the face loop. */
  readonly cornerIndex: number
  /** Index of `toVertexId` within the face loop (wraps to 0 at the end). */
  readonly nextCornerIndex: number
  readonly fromVertexId: string
  readonly toVertexId: string
}

/** An unordered vertex pair plus every oriented loop occurrence of it. */
export interface MeshEdge {
  /** Canonical endpoint ids, sorted lexicographically. */
  readonly vertexIds: readonly [string, string]
  readonly occurrences: readonly MeshEdgeOccurrence[]
  /** Incident face ids, deduplicated in occurrence order. */
  readonly faceIds: readonly string[]
}

/** Loop-derived topology index for one mesh snapshot. */
export interface MeshAdjacency {
  readonly mesh: Mesh
  readonly edges: readonly MeshEdge[]
  readonly edgeByKey: ReadonlyMap<string, MeshEdge>
  /** Canonical edges touching each vertex, in discovery order. */
  readonly incidentEdgesByVertexId: ReadonlyMap<
    string,
    readonly MeshEdge[]
  >
  /** Faces touching each vertex, in face order, deduplicated. */
  readonly incidentFaceIdsByVertexId: ReadonlyMap<
    string,
    readonly string[]
  >
}

/** Canonical endpoint order for an edge: lexicographically smaller id first. */
export function canonicalEdgeVertexIds(
  first: string,
  second: string,
): readonly [string, string] {
  return first <= second ? [first, second] : [second, first]
}

/**
 * Stable key for a canonical edge. JSON keeps separator-like ids unambiguous,
 * so ("a-b", "c") never collides with ("a", "b-c").
 */
export function meshEdgeKey(first: string, second: string): string {
  return JSON.stringify(canonicalEdgeVertexIds(first, second))
}

/** Build the adjacency index for `mesh` from its face loops. */
export function buildMeshAdjacency(mesh: Mesh): MeshAdjacency {
  const edgeByKey = new Map<string, MeshEdge>()
  const mutableEdges = new Map<string, MeshEdge & { occurrences: MeshEdgeOccurrence[]; faceIds: string[] }>()

  for (const face of mesh.faces) {
    const loop = face.vertexIds
    for (let cornerIndex = 0; cornerIndex < loop.length; cornerIndex += 1) {
      const fromVertexId = loop[cornerIndex]
      const toVertexId = loop[(cornerIndex + 1) % loop.length]
      const key = meshEdgeKey(fromVertexId, toVertexId)
      let edge = mutableEdges.get(key)
      if (edge === undefined) {
        edge = {
          vertexIds: canonicalEdgeVertexIds(fromVertexId, toVertexId),
          occurrences: [],
          faceIds: [],
        }
        mutableEdges.set(key, edge)
        edgeByKey.set(key, edge)
      }
      edge.occurrences.push({
        faceId: face.id,
        cornerIndex,
        nextCornerIndex: (cornerIndex + 1) % loop.length,
        fromVertexId,
        toVertexId,
      })
      if (!edge.faceIds.includes(face.id)) {
        edge.faceIds.push(face.id)
      }
    }
  }

  const incidentEdges = new Map<string, MeshEdge[]>()
  for (const edge of mutableEdges.values()) {
    for (const vertexId of edge.vertexIds) {
      const list = incidentEdges.get(vertexId) ?? []
      list.push(edge)
      incidentEdges.set(vertexId, list)
    }
  }

  const incidentFaceIds = new Map<string, string[]>()
  for (const face of mesh.faces) {
    for (const vertexId of new Set(face.vertexIds)) {
      const list = incidentFaceIds.get(vertexId) ?? []
      if (!list.includes(face.id)) {
        list.push(face.id)
      }
      incidentFaceIds.set(vertexId, list)
    }
  }

  return {
    mesh,
    edges: [...mutableEdges.values()],
    edgeByKey,
    incidentEdgesByVertexId: incidentEdges,
    incidentFaceIdsByVertexId: incidentFaceIds,
  }
}

const adjacencyCache = new WeakMap<Mesh, MeshAdjacency>()

/**
 * Cached adjacency for an immutable mesh snapshot. Repeated probes of the
 * same committed mesh (selection rendering, preflight checks) reuse one
 * index; a new snapshot is a new mesh object and rebuilds.
 */
export function getMeshAdjacency(mesh: Mesh): MeshAdjacency {
  const cached = adjacencyCache.get(mesh)
  if (cached !== undefined) {
    return cached
  }
  const built = buildMeshAdjacency(mesh)
  adjacencyCache.set(mesh, built)
  return built
}

/** The canonical edge between two vertices, or undefined when they are not loop-adjacent. */
export function findMeshEdge(
  adjacency: MeshAdjacency,
  first: string,
  second: string,
): MeshEdge | undefined {
  if (first === second) {
    return undefined
  }
  return adjacency.edgeByKey.get(meshEdgeKey(first, second))
}

export type SelectedEdgeProbe =
  | {
      readonly ok: true
      readonly edge: MeshEdge
      readonly vertexIds: readonly [string, string]
    }
  | { readonly ok: false; readonly reason: string }

/**
 * Resolve a point selection to the single edge it forms, when it forms one.
 * Exactly two distinct vertices that share a face-loop walk are an edge;
 * anything else (wrong count, duplicates, unknowns, diagonals) reports the
 * one user-facing reason the Shape dock shows.
 */
export function probeSelectedEdge(
  mesh: Mesh,
  vertexIds: readonly string[],
): SelectedEdgeProbe {
  const reason = 'Select two points on one edge'
  if (vertexIds.length !== 2 || vertexIds[0] === vertexIds[1]) {
    return { ok: false, reason }
  }
  const edge = findMeshEdge(getMeshAdjacency(mesh), vertexIds[0], vertexIds[1])
  if (edge === undefined) {
    return { ok: false, reason }
  }
  return { ok: true, edge, vertexIds: edge.vertexIds }
}
