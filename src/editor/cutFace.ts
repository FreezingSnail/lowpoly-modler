/**
 * Guided single-face cut with conforming neighbouring loops.
 *
 * A planar convex quad is split by a segment joining points at the same
 * fraction on two opposite edges. Each new vertex is shared by every loop
 * that walked the cut edge, and every affected mapped loop keeps its own
 * affine UV map: the source fit is checked on all four corners, inserted
 * corners are evaluated through the incident face's map, and both children
 * stay on the source texture binding with cropped UV polygons. Cutting an
 * implicitly two-sided panel (a one-face part, or faces carrying the
 * explicit `twoSided` flag from `faceShading`/document authored flags)
 * stamps explicit two-sided intent onto both children so the panel stays
 * paintable from either side once it is no longer a single face.
 *
 * All validation (topology, planarity, convexity, affine UVs in texel
 * units, and emitted triangulation boundary spans) runs before the
 * replacement document is built, so a rejected cut never mutates the
 * input snapshot.
 */

import {
  isEffectivelyTwoSided,
  type Face,
  type MeshVertex,
  type PartRecord,
  type ProjectDocument,
  type Uv,
  type Vec3,
} from './document'
import { faceNormal, faceProjection, triangulateFace, turn } from './faceGeometry'
import {
  buildMeshAdjacency,
  meshEdgeKey,
  type MeshAdjacency,
} from './meshAdjacency'
import type { DocumentEdit } from './session'

/** Which pair of opposite edges the cut joins: 0 uses edges 0 and 2, 1 uses 1 and 3. */
export type CutFaceDirection = 0 | 1

/** Component class that makes the target face eligible for a cut. */
export type CutFaceComponentKind = 'closed' | 'panel'

/** Supported control range, mirrored by the Shape dock field. */
export const CUT_FACE_MIN_FRACTION = 0.05
export const CUT_FACE_MAX_FRACTION = 0.95
/** Widest affine UV deviation (in texels) a mapped loop may carry into a cut. */
export const CUT_FACE_AFFINE_TOLERANCE_TEXELS = 1e-4

/** Non-throwing preview of a cut: the segment endpoints and affected ids. */
export interface CutFacePreview {
  readonly partId: string
  readonly faceId: string
  readonly direction: CutFaceDirection
  readonly fraction: number
  readonly kind: CutFaceComponentKind
  /** The two cut edges in source loop traversal order. */
  readonly edgeVertexIds: readonly [readonly [string, string], readonly [string, string]]
  /** New vertex ids parallel to `edgeVertexIds`, in claim order. */
  readonly newVertexIds: readonly [string, string]
  /** Interpolated positions of the new vertices, part-local. */
  readonly newVertexPositions: readonly [Vec3, Vec3]
  /** Face keeping the source id (the child containing the original first corner). */
  readonly retainedFaceId: string
  readonly newFaceId: string
  /** Neighbouring faces that gain one inserted corner per cut edge they walk. */
  readonly affectedFaceIds: readonly string[]
}

export type CutFaceProbe =
  | { readonly ok: true; readonly preview: CutFacePreview }
  | { readonly ok: false; readonly reason: string }

/** Result of a successful face cut. */
export interface CutFaceResult {
  document: ProjectDocument
  kind: CutFaceComponentKind
  /** Source face id, retained by the child containing the original first corner. */
  retainedFaceId: string
  /** Allocated id of the other child. */
  newFaceId: string
  /** New vertex ids on the first, then second, cut edge (source traversal). */
  newVertexIds: readonly [string, string]
  /** Neighbour face ids whose loops gained an inserted corner. */
  affectedFaceIds: string[]
}

const vecSub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const vecDot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z
const vecCross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const vecLength = (a: Vec3): number => Math.hypot(a.x, a.y, a.z)
const lerpVec = (a: Vec3, b: Vec3, t: number): Vec3 => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  z: a.z + (b.z - a.z) * t,
})
const lerpUv = (a: Uv, b: Uv, t: number): Uv => ({
  u: a.u + (b.u - a.u) * t,
  v: a.v + (b.v - a.v) * t,
})

function requirePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot cut a face on unknown part "${partId}"`)
  }
  return part
}

function requireFace(part: PartRecord, faceId: string): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`Cannot cut unknown face "${faceId}" on part "${part.id}"`)
  }
  return face
}

function vertexPositions(part: PartRecord): Map<string, Vec3> {
  return new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
}

function cornersOf(
  face: Face,
  positions: ReadonlyMap<string, Vec3>,
): Vec3[] {
  return face.vertexIds.map((vertexId) => {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new Error(
        `Cannot cut face "${face.id}": unknown corner vertex "${vertexId}"`,
      )
    }
    return position
  })
}

/** Return `base` or the first numbered variant not already taken. */
function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

function collectIds(
  document: ProjectDocument,
  kind: 'vertex' | 'face',
): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    if (kind === 'vertex') {
      for (const vertex of part.mesh.vertices) ids.add(vertex.id)
    } else {
      for (const face of part.mesh.faces) ids.add(face.id)
    }
  }
  return ids
}

/** Largest pairwise distance among points (0 for fewer than two points). */
function patchExtent(points: readonly Vec3[]): number {
  let extent = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      extent = Math.max(extent, vecLength(vecSub(points[i], points[j])))
    }
  }
  return extent
}

type UvEvaluator = (position: Vec3) => Uv

/**
 * Fit the two-dimensional affine map position -> UV for one mapped loop on
 * its three best-conditioned corners, then verify every corner against the
 * map in texels. Solid faces return null. Singular triples and deviations
 * above {@link CUT_FACE_AFFINE_TOLERANCE_TEXELS} reject the cut.
 */
function fitAffineUvMap(
  document: ProjectDocument,
  face: Face,
  corners: readonly Vec3[],
  normal: Vec3,
): UvEvaluator | null {
  if (face.textureId === null) {
    return null
  }
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (texture === undefined) {
    throw new Error(
      `Cannot cut face "${face.id}": its UV mapping references unknown texture "${face.textureId}"`,
    )
  }
  if (face.uvs === null || face.uvs.length !== corners.length) {
    throw new Error(
      `Cannot cut face "${face.id}": its UV mapping does not match its corners`,
    )
  }
  const uvs = face.uvs
  const project = faceProjection(normal)
  const points = corners.map(project)

  let extentSquared = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const dx = points[i].x - points[j].x
      const dy = points[i].y - points[j].y
      extentSquared = Math.max(extentSquared, dx * dx + dy * dy)
    }
  }

  let best: readonly [number, number, number] | null = null
  let bestCross = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      for (let k = j + 1; k < points.length; k += 1) {
        const cross = Math.abs(turn(points[i], points[j], points[k]))
        if (cross > bestCross) {
          bestCross = cross
          best = [i, j, k]
        }
      }
    }
  }
  if (best === null || bestCross <= extentSquared * 1e-12) {
    throw new Error(
      `Cannot cut face "${face.id}": its UV mapping is singular and cannot be preserved`,
    )
  }
  const [i0, i1, i2] = best
  const origin = points[i0]
  const e1 = { x: points[i1].x - origin.x, y: points[i1].y - origin.y }
  const e2 = { x: points[i2].x - origin.x, y: points[i2].y - origin.y }
  const determinant = e1.x * e2.y - e1.y * e2.x
  const o0 = uvs[i0]
  const du1 = { u: uvs[i1].u - o0.u, v: uvs[i1].v - o0.v }
  const du2 = { u: uvs[i2].u - o0.u, v: uvs[i2].v - o0.v }

  const evaluate = (position: Vec3): Uv => {
    const projected = project(position)
    const dx = projected.x - origin.x
    const dy = projected.y - origin.y
    const alpha = (dx * e2.y - dy * e2.x) / determinant
    const beta = (-dx * e1.y + dy * e1.x) / determinant
    return {
      u: o0.u + alpha * du1.u + beta * du2.u,
      v: o0.v + alpha * du1.v + beta * du2.v,
    }
  }

  for (let corner = 0; corner < corners.length; corner += 1) {
    const predicted = evaluate(corners[corner])
    const actual = uvs[corner]
    const deviationTexels = Math.hypot(
      (predicted.u - actual.u) * texture.width,
      (predicted.v - actual.v) * texture.height,
    )
    if (!(deviationTexels <= CUT_FACE_AFFINE_TOLERANCE_TEXELS)) {
      throw new Error(
        `Cannot cut face "${face.id}": its UV mapping is not affine, so its paint cannot be preserved`,
      )
    }
  }
  return evaluate
}

/**
 * Validate the source quad: four distinct corners, positive area, coplanar,
 * and strictly convex in its own plane (collinear corners do not qualify).
 */
function validateSourceQuad(
  face: Face,
  corners: readonly Vec3[],
): { normal: Vec3; extent: number } {
  if (face.vertexIds.length !== 4) {
    throw new Error(
      `Cannot cut face "${face.id}": Cut Face needs a four-corner face`,
    )
  }
  if (new Set(face.vertexIds).size !== face.vertexIds.length) {
    throw new Error(
      `Cannot cut degenerate face "${face.id}": repeated corner vertex`,
    )
  }
  const extent = patchExtent(corners)
  const areaTolerance = extent * extent * 1e-12
  const normal = faceNormal(corners, areaTolerance)
  if (normal === null) {
    throw new Error(`Cannot cut degenerate face "${face.id}": no usable normal`)
  }
  const lengthTolerance = extent * 1e-9
  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    if (vecLength(vecSub(next, current)) <= lengthTolerance) {
      throw new Error(
        `Cannot cut degenerate face "${face.id}": zero-length edge`,
      )
    }
  }
  const planeTolerance = extent * 1e-6
  for (const corner of corners) {
    const distance = Math.abs(vecDot(vecSub(corner, corners[0]), normal))
    if (!(distance <= planeTolerance)) {
      throw new Error(
        `Cannot cut nonplanar face "${face.id}": corners are not coplanar`,
      )
    }
  }
  const project = faceProjection(normal)
  const points = corners.map(project)
  let areaTwice = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    areaTwice += current.x * next.y - next.x * current.y
  }
  if (Math.abs(areaTwice) <= areaTolerance) {
    throw new Error(`Cannot cut degenerate face "${face.id}": zero area`)
  }
  const winding = Math.sign(areaTwice)
  const turnTolerance = areaTolerance
  for (let index = 0; index < points.length; index += 1) {
    const cornerTurn = turn(
      points[index],
      points[(index + 1) % points.length],
      points[(index + 2) % points.length],
    )
    if (!(winding * cornerTurn > turnTolerance)) {
      throw new Error(
        `Cannot cut concave face "${face.id}": Cut Face needs a strictly convex quad`,
      )
    }
  }
  return { normal, extent }
}

/** Faces connected to `sourceFaceId` through shared canonical edges. */
function componentFaceIds(
  part: PartRecord,
  sourceFaceId: string,
  adjacency: MeshAdjacency,
): Set<string> {
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const component = new Set<string>([sourceFaceId])
  const queue = [sourceFaceId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const edge of adjacency.edges) {
      if (!edge.faceIds.includes(current)) {
        continue
      }
      for (const faceId of edge.faceIds) {
        if (!component.has(faceId) && faceById.has(faceId)) {
          component.add(faceId)
          queue.push(faceId)
        }
      }
    }
  }
  return component
}

/**
 * Classify the component holding the source face. Closed means every edge
 * is walked exactly twice in opposite directions by distinct faces. Panel
 * means a coplanar, consistently wound patch with manifold boundaries
 * (edges walked once or twice oppositely) whose faces carry two-sided
 * intent: explicit flags, or the legacy one-face rule for a lone face.
 */
function classifyComponent(
  part: PartRecord,
  component: ReadonlySet<string>,
  sourceFace: Face,
  sourceNormal: Vec3,
  positions: ReadonlyMap<string, Vec3>,
  adjacency: MeshAdjacency,
): CutFaceComponentKind {
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const incidentEdges = adjacency.edges.filter((edge) =>
    edge.faceIds.some((faceId) => component.has(faceId)),
  )

  const occurrencesAreManifoldPair = (occurrences: (typeof incidentEdges)[number]['occurrences']): boolean =>
    occurrences.length === 2 &&
    occurrences[0].faceId !== occurrences[1].faceId &&
    occurrences[0].fromVertexId === occurrences[1].toVertexId &&
    occurrences[0].toVertexId === occurrences[1].fromVertexId

  const closed = incidentEdges.length > 0 && incidentEdges.every((edge) =>
    occurrencesAreManifoldPair(edge.occurrences),
  )
  if (closed) {
    return 'closed'
  }

  const manifoldBoundaries = incidentEdges.every((edge) =>
    edge.occurrences.length === 1 ||
    (edge.occurrences.length === 2 && occurrencesAreManifoldPair(edge.occurrences)),
  )
  const componentFaces = [...component]
    .map((faceId) => faceById.get(faceId))
    .filter((face): face is Face => face !== undefined)
  const componentPoints: Vec3[] = []
  let coplanar = componentFaces.length === component.size
  for (const face of componentFaces) {
    if (face.vertexIds.some((vertexId) => !positions.has(vertexId))) {
      coplanar = false
      break
    }
    const corners = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
    componentPoints.push(...corners)
    const normal = faceNormal(corners)
    if (normal === null || vecDot(normal, sourceNormal) < 1 - 1e-6) {
      coplanar = false
      break
    }
  }
  if (coplanar) {
    const extent = patchExtent(componentPoints)
    const planeTolerance = Math.max(extent, 1e-12) * 1e-6
    for (const point of componentPoints) {
      const first = componentFaces[0]
      const origin = positions.get(first.vertexIds[0])!
      if (Math.abs(vecDot(vecSub(point, origin), sourceNormal)) > planeTolerance) {
        coplanar = false
        break
      }
    }
  }

  const twoSidedIntent =
    component.size === 1
      ? isEffectivelyTwoSided(sourceFace, part.mesh)
      : componentFaces.length === component.size &&
        componentFaces.every((face) => face.twoSided === true)

  if (manifoldBoundaries && coplanar && twoSidedIntent) {
    return 'panel'
  }
  throw new Error(
    `Cannot cut face "${sourceFace.id}": Cut Face needs a closed mesh or a two-sided planar panel`,
  )
}

interface CutEdgePlan {
  /** Source-traversal endpoint ids `[from, to]`. */
  edgeVertexIds: readonly [string, string]
  newVertexId: string
  position: Vec3
  /** Fraction along this edge in its own face's traversal (source direction). */
  fraction: number
}

interface CutPlan {
  preview: CutFacePreview
  part: PartRecord
  sourceFace: Face
  sourceCorners: Vec3[]
  sourceNormal: Vec3
  edges: readonly [CutEdgePlan, CutEdgePlan]
  neighborFaces: readonly Face[]
  kind: CutFaceComponentKind
}

function planCutFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  direction: CutFaceDirection,
  fraction: number,
): CutPlan {
  const part = requirePart(document, partId)
  const sourceFace = requireFace(part, faceId)
  const positions = vertexPositions(part)

  if (direction !== 0 && direction !== 1) {
    throw new Error('Cut Face direction must be 0 or 1')
  }
  if (
    typeof fraction !== 'number' ||
    !Number.isFinite(fraction) ||
    fraction < CUT_FACE_MIN_FRACTION - 1e-12 ||
    fraction > CUT_FACE_MAX_FRACTION + 1e-12
  ) {
    throw new Error(
      `Cannot cut face "${faceId}": position must be between 5% and 95%`,
    )
  }

  const sourceCorners = cornersOf(sourceFace, positions)
  const { normal: sourceNormal, extent } = validateSourceQuad(sourceFace, sourceCorners)
  const lengthTolerance = extent * 1e-9

  const adjacency = buildMeshAdjacency(part.mesh)
  const component = componentFaceIds(part, faceId, adjacency)
  const kind = classifyComponent(
    part,
    component,
    sourceFace,
    sourceNormal,
    positions,
    adjacency,
  )

  const startEdgeIndex = direction
  const edgePairs: readonly [readonly [string, string], readonly [string, string]] = [
    [
      sourceFace.vertexIds[startEdgeIndex],
      sourceFace.vertexIds[(startEdgeIndex + 1) % 4],
    ],
    [
      sourceFace.vertexIds[(startEdgeIndex + 2) % 4],
      sourceFace.vertexIds[(startEdgeIndex + 3) % 4],
    ],
  ]

  const takenVertexIds = collectIds(document, 'vertex')
  const takenFaceIds = collectIds(document, 'face')
  const newFaceId = claimId(`${faceId}-cut-face`, takenFaceIds)

  // Source affine map first: a non-affine source rejects before any ids matter.
  fitAffineUvMap(document, sourceFace, sourceCorners, sourceNormal)

  const edges: CutEdgePlan[] = []
  for (let edgeIndex = 0; edgeIndex < 2; edgeIndex += 1) {
    const [fromId, toId] = edgePairs[edgeIndex]
    const from = positions.get(fromId)!
    const to = positions.get(toId)!
    const edgeLength = vecLength(vecSub(to, from))
    const minSegment = Math.min(fraction, 1 - fraction) * edgeLength
    if (!(minSegment > lengthTolerance)) {
      throw new Error(
        `Cannot cut face "${faceId}": the cut would collapse an edge of face "${faceId}"`,
      )
    }
    const position = lerpVec(from, to, fraction)
    const newVertexId = claimId(
      `${faceId}-cut-vertex-${startEdgeIndex + edgeIndex * 2}`,
      takenVertexIds,
    )
    edges.push({
      edgeVertexIds: [fromId, toId],
      newVertexId,
      position,
      fraction,
    })
  }

  // The inserted points must not land on any other source corner either.
  for (const edge of edges) {
    for (const cornerId of sourceFace.vertexIds) {
      if (edge.edgeVertexIds.includes(cornerId)) {
        continue
      }
      if (vecLength(vecSub(edge.position, positions.get(cornerId)!)) <= lengthTolerance) {
        throw new Error(
          `Cannot cut face "${faceId}": the cut would collapse face "${faceId}"`,
        )
      }
    }
  }

  // Neighbouring loops sharing a cut edge gain the same new vertex id.
  const neighborById = new Map<string, Face>()
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))

  for (const edge of edges) {
    const [fromId, toId] = edge.edgeVertexIds
    const meshEdge = adjacency.edgeByKey.get(meshEdgeKey(fromId, toId))
    if (meshEdge === undefined) {
      throw new Error(
        `Cannot cut face "${faceId}": cut edge "${fromId}"-"${toId}" is missing`,
      )
    }
    const sourceOccurrences = meshEdge.occurrences.filter((o) => o.faceId === faceId)
    if (sourceOccurrences.length !== 1) {
      throw new Error(
        `Cannot cut face "${faceId}": its edge is walked more than once`,
      )
    }
    for (const occurrence of meshEdge.occurrences) {
      if (occurrence.faceId === faceId) {
        continue
      }
      const neighbor = faceById.get(occurrence.faceId)
      if (neighbor === undefined) {
        continue
      }
      const sameFaceOccurrences = meshEdge.occurrences.filter(
        (o) => o.faceId === neighbor.id,
      )
      if (sameFaceOccurrences.length !== 1) {
        throw new Error(
          `Cannot cut face "${faceId}": neighbouring face "${neighbor.id}" walks the cut edge more than once`,
        )
      }
      if (!neighborById.has(neighbor.id)) {
        if (neighbor.vertexIds.length < 3) {
          throw new Error(
            `Cannot cut face "${faceId}": neighbouring face "${neighbor.id}" cannot be split cleanly`,
          )
        }
        if (new Set(neighbor.vertexIds).size !== neighbor.vertexIds.length) {
          throw new Error(
            `Cannot cut face "${faceId}": neighbouring face "${neighbor.id}" has a repeated corner and cannot be split cleanly`,
          )
        }
        // The new point must stay clear of every other corner of the loop.
        for (const otherId of neighbor.vertexIds) {
          if (edge.edgeVertexIds.includes(otherId)) {
            continue
          }
          const other = positions.get(otherId)
          if (other === undefined || vecLength(vecSub(edge.position, other)) <= lengthTolerance) {
            throw new Error(
              `Cannot cut face "${faceId}": the cut would collapse neighbouring face "${neighbor.id}"`,
            )
          }
        }
        neighborById.set(neighbor.id, neighbor)
      }
    }
  }

  // Affine check every mapped neighbour before building anything.
  for (const neighbor of neighborById.values()) {
    const corners = cornersOf(neighbor, positions)
    const neighborExtent = patchExtent(corners)
    const normal = faceNormal(corners, neighborExtent * neighborExtent * 1e-12)
    if (normal === null) {
      throw new Error(
        `Cannot cut face "${faceId}": neighbouring face "${neighbor.id}" cannot be split cleanly`,
      )
    }
    // Validation only: inserted UVs are the exact segment lerp of each
    // neighbour's own corner UVs under this validated affine map.
    fitAffineUvMap(document, neighbor, corners, normal)
  }

  const preview: CutFacePreview = {
    partId,
    faceId,
    direction,
    fraction,
    kind,
    edgeVertexIds: edgePairs,
    newVertexIds: [edges[0].newVertexId, edges[1].newVertexId],
    newVertexPositions: [edges[0].position, edges[1].position],
    retainedFaceId: faceId,
    newFaceId,
    affectedFaceIds: [...neighborById.keys()],
  }

  return {
    preview,
    part,
    sourceFace,
    sourceCorners,
    sourceNormal,
    edges: [edges[0], edges[1]],
    neighborFaces: [...neighborById.values()],
    kind,
  }
}

/**
 * Non-throwing preflight for the Shape dock preview. The preview reports the
 * cut segment endpoints and whether the geometry and affine maps qualify;
 * committing re-runs the same checks against the then-current snapshot.
 */
export function probeCutFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  direction: CutFaceDirection,
  fraction: number,
): CutFaceProbe {
  try {
    const plan = planCutFace(document, partId, faceId, direction, fraction)
    return { ok: true, preview: plan.preview }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Cut Face is not available for this face',
    }
  }
}

function rotateToFront<T>(items: readonly T[], frontIndex: number): T[] {
  if (frontIndex <= 0) {
    return [...items]
  }
  return [...items.slice(frontIndex), ...items.slice(0, frontIndex)]
}

function buildChildFace(
  source: Face,
  id: string,
  vertexIds: string[],
  uvs: Uv[] | null,
  panel: boolean,
): Face {
  const base: Face =
    source.textureId === null
      ? { ...source, id, vertexIds, textureId: null, slot: null, uvs: null }
      : { ...source, id, vertexIds, uvs: uvs ?? source.uvs }
  return panel ? { ...base, twoSided: true as const } : base
}

/**
 * Verify one affected candidate loop emits every boundary span, with no
 * degenerate or flipped triangle, through the shared triangulation.
 */
function validateCandidateFace(
  face: Face,
  positions: ReadonlyMap<string, Vec3>,
  sourceFaceId: string,
  extent: number,
): void {
  const corners = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
  const faceExtent = patchExtent(corners)
  const scale = faceExtent > 0 ? faceExtent : extent
  const normal = faceNormal(corners, scale * scale * 1e-12)
  if (normal === null) {
    throw new Error(
      `Cannot cut face "${sourceFaceId}": the cut would collapse face "${face.id}"`,
    )
  }
  const triangles = triangulateFace(corners, normal)
  if (triangles.length === 0) {
    throw new Error(
      `Cannot cut face "${sourceFaceId}": the cut would collapse face "${face.id}"`,
    )
  }
  const areaTolerance = scale * scale * 1e-12
  const directedSpans = new Set<string>()
  for (const [a, b, c] of triangles) {
    const cross = vecCross(vecSub(corners[b], corners[a]), vecSub(corners[c], corners[a]))
    if (vecLength(cross) <= areaTolerance) {
      throw new Error(
        `Cannot cut face "${sourceFaceId}": the cut would collapse face "${face.id}"`,
      )
    }
    if (vecDot(cross, normal) <= 0) {
      throw new Error(
        `Cannot cut face "${sourceFaceId}": the cut would flip face "${face.id}"`,
      )
    }
    directedSpans.add(`${a}->${b}`)
    directedSpans.add(`${b}->${c}`)
    directedSpans.add(`${c}->${a}`)
  }
  for (let index = 0; index < face.vertexIds.length; index += 1) {
    const next = (index + 1) % face.vertexIds.length
    if (!directedSpans.has(`${index}->${next}`)) {
      throw new Error(
        `Cannot cut face "${sourceFaceId}": triangulation does not cover the boundary of face "${face.id}"`,
      )
    }
  }
}

/**
 * Split one planar convex quad of a closed mesh or a two-sided panel along
 * opposite edges, keeping the source face id on the child that contains the
 * original first corner. Neighbouring loops that walk a cut edge gain the
 * same new vertex (with their own affine UV), and both children keep the
 * source texture binding. Throws before returning anything on invalid
 * topology, geometry, or non-affine UV maps.
 */
export function cutFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  direction: CutFaceDirection,
  fraction: number,
): CutFaceResult {
  const plan = planCutFace(document, partId, faceId, direction, fraction)
  const { part, sourceFace, edges, kind } = plan
  const panel = kind === 'panel'
  const [firstEdge, secondEdge] = edges

  const extent = patchExtent(plan.sourceCorners)

  // Source inserted UVs: the affine map (validated during planning) agrees
  // with a straight lerp along each cut edge in traversal order, and the
  // lerp is the exact evaluation of that map on the segment.
  const insertedUv = (edge: CutEdgePlan): Uv | null => {
    if (sourceFace.textureId === null || sourceFace.uvs === null) {
      return null
    }
    const fromIndex = sourceFace.vertexIds.indexOf(edge.edgeVertexIds[0])
    const toIndex = sourceFace.vertexIds.indexOf(edge.edgeVertexIds[1])
    return lerpUv(sourceFace.uvs[fromIndex], sourceFace.uvs[toIndex], edge.fraction)
  }
  const firstUv = insertedUv(firstEdge)
  const secondUv = insertedUv(secondEdge)

  const [a, b] = firstEdge.edgeVertexIds
  const [c, d] = secondEdge.edgeVertexIds
  const uvOf = (vertexId: string): Uv | null => {
    if (sourceFace.textureId === null || sourceFace.uvs === null) {
      return null
    }
    return sourceFace.uvs[sourceFace.vertexIds.indexOf(vertexId)]
  }

  // Child X contains the original first corner once rotated to the front;
  // child Y is the other half starting at the first inserted vertex.
  const xVertexIds = [a, firstEdge.newVertexId, secondEdge.newVertexId, d]
  const xUvs: (Uv | null)[] = [uvOf(a), firstUv, secondUv, uvOf(d)]
  const yVertexIds = [firstEdge.newVertexId, b, c, secondEdge.newVertexId]
  const yUvs: (Uv | null)[] = [firstUv, uvOf(b), uvOf(c), secondUv]

  const frontIndex = xVertexIds.indexOf(sourceFace.vertexIds[0])
  const retainedVertexIds = rotateToFront(xVertexIds, frontIndex)
  const retainedUvs = rotateToFront(xUvs, frontIndex)

  const retainedFace = buildChildFace(
    sourceFace,
    faceId,
    retainedVertexIds,
    sourceFace.textureId === null ? null : (retainedUvs as Uv[]),
    panel,
  )
  const newFace = buildChildFace(
    sourceFace,
    plan.preview.newFaceId,
    yVertexIds,
    sourceFace.textureId === null ? null : (yUvs as Uv[]),
    panel,
  )

  const edgeByKey = new Map<string, CutEdgePlan>()
  for (const edge of edges) {
    edgeByKey.set(meshEdgeKey(edge.edgeVertexIds[0], edge.edgeVertexIds[1]), edge)
  }

  const rebuildNeighbor = (neighbor: Face): Face => {
    const vertexIds: string[] = []
    const uvs: Uv[] = []
    const mapped = neighbor.textureId !== null && neighbor.uvs !== null
    for (let index = 0; index < neighbor.vertexIds.length; index += 1) {
      const vertexId = neighbor.vertexIds[index]
      vertexIds.push(vertexId)
      if (mapped) {
        uvs.push(neighbor.uvs![index])
      }
      const nextId = neighbor.vertexIds[(index + 1) % neighbor.vertexIds.length]
      const edge = edgeByKey.get(meshEdgeKey(vertexId, nextId))
      if (edge !== undefined) {
        vertexIds.push(edge.newVertexId)
        if (mapped) {
          // Exact evaluation of this neighbour's validated affine map on
          // the segment, in its own traversal direction.
          const fromIndex = neighbor.vertexIds.indexOf(vertexId)
          const toIndex = neighbor.vertexIds.indexOf(nextId)
          const directedFraction =
            vertexId === edge.edgeVertexIds[0] ? edge.fraction : 1 - edge.fraction
          uvs.push(
            lerpUv(neighbor.uvs![fromIndex], neighbor.uvs![toIndex], directedFraction),
          )
        }
      }
    }
    return mapped
      ? { ...neighbor, vertexIds, uvs }
      : { ...neighbor, vertexIds, uvs: null }
  }

  const neighborById = new Map(plan.neighborFaces.map((face) => [face.id, face]))

  const faces: Face[] = []
  for (const face of part.mesh.faces) {
    if (face.id === faceId) {
      faces.push(retainedFace, newFace)
    } else if (neighborById.has(face.id)) {
      faces.push(rebuildNeighbor(face))
    } else {
      faces.push(face)
    }
  }

  const newVertices: MeshVertex[] = edges.map((edge) => ({
    id: edge.newVertexId,
    position: edge.position,
  }))
  const candidateMesh = {
    vertices: [...part.mesh.vertices, ...newVertices],
    faces,
  }
  const candidatePart: PartRecord = { ...part, mesh: candidateMesh }

  // Validate boundary spans through the shared triangulation, then confirm
  // the component still classifies as the same kind of surface.
  const candidatePositions = vertexPositions(candidatePart)
  const affectedFaces = faces.filter(
    (face) =>
      face.id === faceId ||
      face.id === plan.preview.newFaceId ||
      neighborById.has(face.id),
  )
  for (const face of affectedFaces) {
    validateCandidateFace(face, candidatePositions, faceId, extent)
  }
  const candidateAdjacency = buildMeshAdjacency(candidatePart.mesh)
  const candidateComponent = componentFaceIds(
    candidatePart,
    faceId,
    candidateAdjacency,
  )
  const candidateKind = classifyComponent(
    candidatePart,
    candidateComponent,
    retainedFace,
    plan.sourceNormal,
    candidatePositions,
    candidateAdjacency,
  )
  if (candidateKind !== kind) {
    throw new Error(
      `Cannot cut face "${faceId}": the cut would break its ${kind} surface`,
    )
  }

  return {
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? candidatePart : candidate,
      ),
    },
    kind,
    retainedFaceId: faceId,
    newFaceId: plan.preview.newFaceId,
    newVertexIds: [firstEdge.newVertexId, secondEdge.newVertexId],
    affectedFaceIds: [...plan.preview.affectedFaceIds],
  }
}

/** Session-compatible edit for {@link cutFace}. */
export function cutFaceEdit(
  partId: string,
  faceId: string,
  direction: CutFaceDirection,
  fraction: number,
): DocumentEdit {
  return (document) => cutFace(document, partId, faceId, direction, fraction).document
}
