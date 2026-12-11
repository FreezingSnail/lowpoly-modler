/**
 * Smooth-shading face intent and derived corner normals.
 *
 * Faces opt in with `smoothShading: true`; omission stays flat, so every
 * pre-existing project keeps its per-face geometric normal. Corner normals
 * are derived, never stored: two corner records at a shared vertex connect
 * only across an actual mesh edge with exactly two oppositely oriented
 * incident faces, both tagged smooth, whose geometric normals meet at an
 * angle of at most 60 degrees. Each connected fan around a vertex averages
 * its faces' geometric normals weighted by interior corner angle (a
 * collinear inserted corner weighs a straight angle), normalized once per
 * fan; a degenerate fan falls back to the geometric normals. Flat faces,
 * hard creases (angle, untagged neighbour, non-manifold edge), caps, and
 * rims therefore keep separate normals, and paint seams do not disturb
 * blending because UVs are never consulted.
 *
 * The geometric normal stays available beside the lighting (corner)
 * normal: the viewport uses it for the solid-dither plane, Shape plane
 * operations keep computing it from corners, and GLB only serializes the
 * corner normals.
 */

import type { Face, Mesh, PartRecord, ProjectDocument, Vec3 } from './document'
import { faceNormal } from './faceGeometry'
import { getMeshAdjacency } from './meshAdjacency'
import type { DocumentEdit } from './session'

/** Widest face-normal angle that still blends across a shared edge. */
export const SMOOTH_FACE_MAX_ANGLE_DEGREES = 60

const MAX_SMOOTH_COSINE = Math.cos(
  (SMOOTH_FACE_MAX_ANGLE_DEGREES * Math.PI) / 180,
)
const NORMAL_EPSILON = 1e-12

export interface FaceNormals {
  /** Per-face geometric (Newell) normal; absent for degenerate/incomplete faces. */
  geometricByFaceId: ReadonlyMap<string, Vec3>
  /**
   * Lighting normal per face corner, parallel to `face.vertexIds`. Flat
   * faces repeat their geometric normal; smooth fans share one averaged
   * normal per connected fan.
   */
  cornerByFaceId: ReadonlyMap<string, readonly Vec3[]>
}

interface CornerRecord {
  faceId: string
  cornerIndex: number
  vertexId: string
}

function cornerInteriorAngle(corners: readonly Vec3[], index: number): number {
  const count = corners.length
  const center = corners[index]
  const previous = corners[(index - 1 + count) % count]
  const next = corners[(index + 1) % count]
  const ax = previous.x - center.x
  const ay = previous.y - center.y
  const az = previous.z - center.z
  const bx = next.x - center.x
  const by = next.y - center.y
  const bz = next.z - center.z
  const lengthA = Math.hypot(ax, ay, az)
  const lengthB = Math.hypot(bx, by, bz)
  if (lengthA <= NORMAL_EPSILON || lengthB <= NORMAL_EPSILON) {
    return 0
  }
  const cosine = Math.min(
    1,
    Math.max(-1, (ax * bx + ay * by + az * bz) / (lengthA * lengthB)),
  )
  return Math.acos(cosine)
}

/** Union-find over one vertex's smooth corner records. */
function fanComponents(
  records: readonly CornerRecord[],
  links: readonly (readonly [number, number])[],
): CornerRecord[][] {
  const parent = records.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) {
      root = parent[root]
    }
    let current = index
    while (parent[current] !== root) {
      const next = parent[current]
      parent[current] = root
      current = next
    }
    return root
  }

  for (const [a, b] of links) {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) {
      parent[rootB] = rootA
    }
  }

  const byRoot = new Map<number, CornerRecord[]>()
  records.forEach((record, index) => {
    const root = find(index)
    const fan = byRoot.get(root) ?? []
    fan.push(record)
    byRoot.set(root, fan)
  })
  return [...byRoot.values()]
}

/**
 * Derive geometric and lighting corner normals for one mesh snapshot.
 * Faces with a missing corner vertex or a degenerate (zero-area) loop get
 * no entry, matching the render derivation that skips them.
 */
export function computeFaceNormals(mesh: Mesh): FaceNormals {
  const positionsById = new Map(
    mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
  const faceById = new Map(mesh.faces.map((face) => [face.id, face]))
  const cornersByFaceId = new Map<string, Vec3[]>()

  const geometricByFaceId = new Map<string, Vec3>()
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
    const geometric = faceNormal(corners, NORMAL_EPSILON)
    if (geometric !== null) {
      geometricByFaceId.set(face.id, geometric)
      cornersByFaceId.set(face.id, corners)
    }
  }

  const cornerByFaceId = new Map<string, Vec3[]>()
  for (const [faceId, geometric] of geometricByFaceId) {
    const face = faceById.get(faceId)!
    cornerByFaceId.set(
      faceId,
      face.vertexIds.map(() => geometric),
    )
  }

  const smoothFaceIds = new Set(
    mesh.faces
      .filter((face) => face.smoothShading === true && geometricByFaceId.has(face.id))
      .map((face) => face.id),
  )
  if (smoothFaceIds.size === 0) {
    return { geometricByFaceId, cornerByFaceId }
  }

  const adjacency = getMeshAdjacency(mesh)
  const recordsByVertexId = new Map<string, CornerRecord[]>()
  for (const face of mesh.faces) {
    if (!smoothFaceIds.has(face.id)) {
      continue
    }
    face.vertexIds.forEach((vertexId, cornerIndex) => {
      const records = recordsByVertexId.get(vertexId) ?? []
      records.push({ faceId: face.id, cornerIndex, vertexId })
      recordsByVertexId.set(vertexId, records)
    })
  }

  for (const [vertexId, records] of recordsByVertexId) {
    if (records.length < 2) {
      continue
    }
    const recordIndexByKey = new Map(
      records.map((record, index) => [
        `${record.faceId}\u0000${record.cornerIndex}`,
        index,
      ]),
    )
    const links: [number, number][] = []

    for (const edge of adjacency.incidentEdgesByVertexId.get(vertexId) ?? []) {
      if (edge.occurrences.length !== 2) {
        continue
      }
      const [first, second] = edge.occurrences
      if (first.faceId === second.faceId) {
        continue
      }
      if (!smoothFaceIds.has(first.faceId) || !smoothFaceIds.has(second.faceId)) {
        continue
      }
      // Exactly two oppositely oriented walks of this edge.
      if (first.fromVertexId !== second.toVertexId || first.toVertexId !== second.fromVertexId) {
        continue
      }
      const firstNormal = geometricByFaceId.get(first.faceId)!
      const secondNormal = geometricByFaceId.get(second.faceId)!
      const dot =
        firstNormal.x * secondNormal.x +
        firstNormal.y * secondNormal.y +
        firstNormal.z * secondNormal.z
      if (dot < MAX_SMOOTH_COSINE - 1e-12) {
        continue
      }
      const firstCorner =
        first.fromVertexId === vertexId ? first.cornerIndex : first.nextCornerIndex
      const secondCorner =
        second.fromVertexId === vertexId ? second.cornerIndex : second.nextCornerIndex
      const firstIndex = recordIndexByKey.get(`${first.faceId}\u0000${firstCorner}`)
      const secondIndex = recordIndexByKey.get(`${second.faceId}\u0000${secondCorner}`)
      if (firstIndex !== undefined && secondIndex !== undefined) {
        links.push([firstIndex, secondIndex])
      }
    }

    if (links.length === 0) {
      continue
    }

    for (const fan of fanComponents(records, links)) {
      if (fan.length < 2) {
        continue
      }
      let sumX = 0
      let sumY = 0
      let sumZ = 0
      for (const record of fan) {
        const geometric = geometricByFaceId.get(record.faceId)!
        const corners = cornersByFaceId.get(record.faceId)!
        const weight = cornerInteriorAngle(corners, record.cornerIndex)
        sumX += weight * geometric.x
        sumY += weight * geometric.y
        sumZ += weight * geometric.z
      }
      const length = Math.hypot(sumX, sumY, sumZ)
      if (!(length > NORMAL_EPSILON)) {
        // Degenerate fan: keep each corner's geometric normal.
        continue
      }
      const averaged: Vec3 = {
        x: sumX / length,
        y: sumY / length,
        z: sumZ / length,
      }
      for (const record of fan) {
        cornerByFaceId.get(record.faceId)![record.cornerIndex] = averaged
      }
    }
  }

  return { geometricByFaceId, cornerByFaceId }
}

/** Shading scope resolved by the Shape dock: explicit faces, or the whole part. */
export function resolveFaceShadingScope(
  part: Pick<PartRecord, 'mesh'>,
  selectedFaceIds: readonly string[],
): string[] {
  const existing = new Set(part.mesh.faces.map((face) => face.id))
  const selected = selectedFaceIds.filter((faceId) => existing.has(faceId))
  return selected.length > 0
    ? [...new Set(selected)]
    : part.mesh.faces.map((face) => face.id)
}

function withSmoothShading(face: Face, smooth: boolean): Face {
  if (smooth === (face.smoothShading === true)) {
    return face
  }
  if (smooth) {
    return { ...face, smoothShading: true as const }
  }
  const { smoothShading: _dropped, ...rest } = face
  return rest
}

/**
 * Set or clear the smooth-shading tag on the named faces of one part,
 * preserving every other authored setting, loop, UV and colour. Clearing
 * removes the property entirely so flat faces stay byte-identical to
 * pre-feature projects. A request that changes nothing returns the input
 * document unchanged.
 */
export function setFaceSmoothShading(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
  smooth: boolean,
): ProjectDocument {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot set shading on unknown part "${partId}"`)
  }
  if (faceIds.length === 0) {
    throw new Error('Select at least one face to change shading')
  }
  const selected = new Set(faceIds)
  const known = new Set(part.mesh.faces.map((face) => face.id))
  for (const faceId of selected) {
    if (!known.has(faceId)) {
      throw new Error(
        `Cannot set shading on unknown face "${faceId}" in part "${partId}"`,
      )
    }
  }

  let changed = false
  const faces = part.mesh.faces.map((face) => {
    if (!selected.has(face.id)) {
      return face
    }
    const next = withSmoothShading(face, smooth)
    if (next !== face) {
      changed = true
    }
    return next
  })
  if (!changed) {
    return document
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: { ...part.mesh, faces },
  }
  return {
    ...document,
    parts: document.parts.map((candidate) =>
      candidate.id === part.id ? nextPart : candidate,
    ),
  }
}

/** Session-compatible edit for {@link setFaceSmoothShading}. */
export function setFaceSmoothShadingEdit(
  partId: string,
  faceIds: readonly string[],
  smooth: boolean,
): DocumentEdit {
  return (document) => setFaceSmoothShading(document, partId, faceIds, smooth)
}
