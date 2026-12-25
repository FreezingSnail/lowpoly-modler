/**
 * Rest-pose surface evidence for focused geometry review:
 * - explicit detail/support pairs compared as projected spans in the support
 *   face plane (overhang is a measurement, never a defect proof);
 * - possible near-coplanar face pairs requiring overlapping projected faces,
 *   nearly parallel normals and a small plane distance (candidate warning,
 *   never defect proof).
 *
 * All work is read-only over the committed document. Unknown or group ids
 * reject with `unknown-part`; search budgets and truncation are explicit.
 *
 * Geometry is sourced from the shared posed-frame snapshot at the rest sample
 * (`resolvePosedFrameSnapshot`). Caller scope order and `unknown-part` rejections
 * are locked here; the posed evidence API sorts scope ids and reports unknown
 * ids as unsupported rows instead (documented divergence in evidence 5.9.md).
 */
import type {
  GeometryCoplanarCandidate,
  GeometryDetailPairMeasurement,
  GeometryDetailPairQuery,
  GeometrySurfaceEvidence,
} from './editDsl'
import {
  DEFAULT_SURFACE_ANGLE_TOLERANCE_DEGREES,
  DEFAULT_SURFACE_TOLERANCE,
  InspectionError,
  MAX_SURFACE_COPLANAR_CANDIDATES,
  MAX_SURFACE_FACES_PER_PART,
  MAX_SURFACE_FACE_PAIR_CHECKS,
} from './editDsl'
import type { PartRecord, ProjectDocument, Vec3 } from '../editor/document'
import {
  resolvePosedFrameSnapshot,
  type PosedFace,
  type PosedFrameSnapshot,
  type PosedSurfaceEvidenceCache,
} from './posedSurfaceEvidence'

interface PartFaces {
  part: PartRecord
  faces: PosedFace[]
  truncated: boolean
}

interface Span {
  minU: number
  maxU: number
  minV: number
  maxV: number
}

const NORMAL_EPSILON = 1e-12
const OVERLAP_EPSILON = 1e-9

function normalized(value: number): number {
  const rounded = Math.round(value * 1e9) / 1e9
  return Object.is(rounded, -0) ? 0 : rounded
}

function vec(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function addVec(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function subVec(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function scaleVec(a: Vec3, scale: number): Vec3 {
  return { x: a.x * scale, y: a.y * scale, z: a.z * scale }
}

function dotVec(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function crossVec(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function lengthVec(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalizeVec(a: Vec3): Vec3 | null {
  const length = lengthVec(a)
  if (!Number.isFinite(length) || length <= NORMAL_EPSILON) return null
  return scaleVec(a, 1 / length)
}

function centroid(points: readonly Vec3[]): Vec3 {
  if (points.length === 0) return { x: 0, y: 0, z: 0 }
  let total = { x: 0, y: 0, z: 0 }
  for (const point of points) total = addVec(total, point)
  return scaleVec(total, 1 / points.length)
}

/**
 * Adapt one supported posed part into the legacy rest `PartFaces` shape.
 * Unsupported posed samples (singular pose, invalid skin bind, empty or
 * degenerate geometry) expose no faces; they are never degraded to rest
 * geometry by this adapter.
 */
function posedPartFaces(part: PartRecord, snapshot: PosedFrameSnapshot): PartFaces {
  const geom = snapshot.parts.get(part.id)
  return {
    part,
    faces: geom?.diagnostic.supported === true ? geom.faces : [],
    truncated: geom?.diagnostic.facesTruncated ?? false,
  }
}

function requirePart(
  document: ProjectDocument,
  id: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) {
    throw new InspectionError('unknown-part', 'unknown part')
  }
  return part
}

function fallbackTangent(normal: Vec3): Vec3 {
  const reference =
    Math.abs(normal.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }
  return normalizeVec(crossVec(normal, reference)) ?? { x: 1, y: 0, z: 0 }
}

function tangentBasis(
  normal: Vec3,
  points: readonly Vec3[],
): { u: Vec3; v: Vec3; origin: Vec3 } {
  let bestEdge: Vec3 | null = null
  let bestLength = 0
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length]
    const edge = subVec(next, points[index])
    const along = dotVec(edge, normal)
    const tangent = subVec(edge, scaleVec(normal, along))
    const length = lengthVec(tangent)
    if (length > bestLength) {
      bestLength = length
      bestEdge = tangent
    }
  }
  const u =
    (bestEdge === null ? null : normalizeVec(bestEdge)) ??
    fallbackTangent(normal)
  const v = crossVec(normal, u)
  return { u, v, origin: points[0] ?? { x: 0, y: 0, z: 0 } }
}

function projectSpan(points: readonly Vec3[], basis: { u: Vec3; v: Vec3 }): Span {
  let minU = Number.POSITIVE_INFINITY
  let maxU = Number.NEGATIVE_INFINITY
  let minV = Number.POSITIVE_INFINITY
  let maxV = Number.NEGATIVE_INFINITY
  for (const point of points) {
    const u = dotVec(point, basis.u)
    const v = dotVec(point, basis.v)
    minU = Math.min(minU, u)
    maxU = Math.max(maxU, u)
    minV = Math.min(minV, v)
    maxV = Math.max(maxV, v)
  }
  return { minU, maxU, minV, maxV }
}

function spanJson(span: Span): { u: [number, number]; v: [number, number] } {
  return {
    u: [normalized(span.minU), normalized(span.maxU)],
    v: [normalized(span.minV), normalized(span.maxV)],
  }
}

function chooseSupportFace(
  supportFaces: readonly PosedFace[],
  detailCenter: Vec3,
): PosedFace | null {
  // Prefer a face whose outward half-space contains the detail centroid; the
  // closest such plane is the supporting face. If the detail centroid is
  // inside every support face (symmetric/buried overlap), fall back to the
  // least-negative outward distance.
  let chosen: PosedFace | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let fallback: PosedFace | null = null
  let fallbackDistance = Number.NEGATIVE_INFINITY
  for (const face of supportFaces) {
    const distance = dotVec(face.normal, subVec(detailCenter, face.points[0]))
    if (distance >= -1e-6) {
      if (chosen === null || distance < bestDistance) {
        chosen = face
        bestDistance = distance
      }
    } else if (fallback === null || distance > fallbackDistance) {
      fallback = face
      fallbackDistance = distance
    }
  }
  return chosen ?? fallback
}

function measureDetailPair(
  detail: PartFaces,
  support: PartFaces,
  tolerance: number,
): GeometryDetailPairMeasurement {
  const detailPoints = detail.faces.flatMap((face) => face.points)
  const supportPoints = support.faces.flatMap((face) => face.points)
  const base = {
    detailId: detail.part.id,
    supportId: support.part.id,
    tolerance: normalized(tolerance),
    detailVertexCount: detail.part.mesh.vertices.length,
    supportVertexCount: support.part.mesh.vertices.length,
    facesTruncated: detail.truncated || support.truncated,
  }
  if (detailPoints.length === 0 || supportPoints.length === 0) {
    return {
      ...base,
      status: 'unmeasurable',
      reason: detailPoints.length === 0
        ? 'detail-no-mesh-faces'
        : 'support-no-mesh-faces',
      supportFaceId: null,
      supportNormal: null,
      supportPlaneOffset: null,
      detailSpan: null,
      supportSpan: null,
      overhang: null,
      detailPlaneDistance: null,
      withinSupport: null,
    }
  }
  const supportFace = chooseSupportFace(
    support.faces,
    centroid(detailPoints),
  )
  if (supportFace === null) {
    return {
      ...base,
      status: 'no-support-face',
      reason: 'no-support-face-facing-detail',
      supportFaceId: null,
      supportNormal: null,
      supportPlaneOffset: null,
      detailSpan: null,
      supportSpan: null,
      overhang: null,
      detailPlaneDistance: null,
      withinSupport: null,
    }
  }
  const basis = tangentBasis(supportFace.normal, supportFace.points)
  const supportSpan = projectSpan(supportFace.points, basis)
  const detailSpan = projectSpan(detailPoints, basis)
  const sides = {
    uMin: Math.max(0, supportSpan.minU - detailSpan.minU),
    uMax: Math.max(0, detailSpan.maxU - supportSpan.maxU),
    vMin: Math.max(0, supportSpan.minV - detailSpan.minV),
    vMax: Math.max(0, detailSpan.maxV - supportSpan.maxV),
  }
  const overhangU = sides.uMin + sides.uMax
  const overhangV = sides.vMin + sides.vMax
  const withinSupport =
    overhangU <= tolerance + 1e-12 && overhangV <= tolerance + 1e-12
  const planeOffset = dotVec(supportFace.normal, supportFace.points[0])
  const distances = detailPoints.map(
    (point) => dotVec(supportFace.normal, point) - planeOffset,
  )
  return {
    ...base,
    status: 'measured',
    reason: null,
    supportFaceId: supportFace.faceId,
    supportNormal: vec(supportFace.normal),
    supportPlaneOffset: normalized(planeOffset),
    detailSpan: spanJson(detailSpan),
    supportSpan: spanJson(supportSpan),
    overhang: {
      u: normalized(overhangU),
      v: normalized(overhangV),
      max: normalized(Math.max(overhangU, overhangV)),
      sides: {
        uMin: normalized(sides.uMin),
        uMax: normalized(sides.uMax),
        vMin: normalized(sides.vMin),
        vMax: normalized(sides.vMax),
      },
    },
    detailPlaneDistance: {
      min: normalized(Math.min(...distances)),
      max: normalized(Math.max(...distances)),
    },
    withinSupport,
  }
}

interface Point2 {
  x: number
  y: number
}

function signedArea(points: readonly Point2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    area += current.x * next.y - next.x * current.y
  }
  return area / 2
}

function ccw(points: readonly Point2[]): Point2[] {
  return signedArea(points) < 0 ? [...points].reverse() : [...points]
}

function clipConvex(subject: readonly Point2[], clip: readonly Point2[]): Point2[] {
  let output = [...subject]
  const clipPolygon = ccw(clip)
  for (let index = 0; index < clipPolygon.length; index += 1) {
    const a = clipPolygon[index]
    const b = clipPolygon[(index + 1) % clipPolygon.length]
    const input = output
    output = []
    if (input.length === 0) break
    const inside = (point: Point2): boolean =>
      (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x) >= -1e-12
    for (let current = 0; current < input.length; current += 1) {
      const previous = input[(current + input.length - 1) % input.length]
      const point = input[current]
      const previousInside = inside(previous)
      const pointInside = inside(point)
      if (pointInside) {
        if (!previousInside) {
          const dx = point.x - previous.x
          const dy = point.y - previous.y
          const ex = b.x - a.x
          const ey = b.y - a.y
          const denominator = dx * ey - dy * ex
          if (Math.abs(denominator) > 1e-15) {
            const t =
              ((a.x - previous.x) * ey - (a.y - previous.y) * ex) /
              denominator
            output.push({
              x: previous.x + dx * t,
              y: previous.y + dy * t,
            })
          }
        }
        output.push(point)
      } else if (previousInside) {
        const dx = point.x - previous.x
        const dy = point.y - previous.y
        const ex = b.x - a.x
        const ey = b.y - a.y
        const denominator = dx * ey - dy * ex
        if (Math.abs(denominator) > 1e-15) {
          const t =
            ((a.x - previous.x) * ey - (a.y - previous.y) * ex) /
            denominator
          output.push({
            x: previous.x + dx * t,
            y: previous.y + dy * t,
          })
        }
      }
    }
  }
  return output
}

function projectedOverlapArea(
  faceA: PosedFace,
  faceB: PosedFace,
  basis: { u: Vec3; v: Vec3 },
): number {
  const project = (point: Vec3): Point2 => ({
    x: dotVec(point, basis.u),
    y: dotVec(point, basis.v),
  })
  const pointsA = faceA.points.map(project)
  const pointsB = faceB.points.map(project)
  const boundsA = pointsA.reduce(
    (box, point) => ({
      minX: Math.min(box.minX, point.x),
      maxX: Math.max(box.maxX, point.x),
      minY: Math.min(box.minY, point.y),
      maxY: Math.max(box.maxY, point.y),
    }),
    {
      minX: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY,
    },
  )
  const boundsB = pointsB.reduce(
    (box, point) => ({
      minX: Math.min(box.minX, point.x),
      maxX: Math.max(box.maxX, point.x),
      minY: Math.min(box.minY, point.y),
      maxY: Math.max(box.maxY, point.y),
    }),
    {
      minX: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY,
    },
  )
  if (
    boundsA.maxX < boundsB.minX - 1e-12
    || boundsB.maxX < boundsA.minX - 1e-12
    || boundsA.maxY < boundsB.minY - 1e-12
    || boundsB.maxY < boundsA.minY - 1e-12
  ) {
    return 0
  }
  let total = 0
  for (const triangleA of faceA.triangles) {
    const polygonA = triangleA.map((index) => pointsA[index])
    for (const triangleB of faceB.triangles) {
      const polygonB = triangleB.map((index) => pointsB[index])
      const clipped = clipConvex(polygonA, polygonB)
      if (clipped.length >= 3) {
        total += Math.abs(signedArea(clipped))
      }
    }
  }
  return total
}

function measureCoplanarCandidates(
  nodes: readonly PartFaces[],
  tolerance: number,
  angleToleranceDegrees: number,
): {
  candidates: GeometryCoplanarCandidate[]
  totalCandidateCount: number
  truncated: boolean
  facePairsChecked: number
  incompleteReason: 'face-pair-budget' | null
} {
  const cosineTolerance = Math.cos((angleToleranceDegrees * Math.PI) / 180)
  const found: GeometryCoplanarCandidate[] = []
  let totalCandidateCount = 0
  let facePairsChecked = 0
  let budgetHit = false
  outer: for (let first = 0; first < nodes.length; first += 1) {
    for (let second = first + 1; second < nodes.length; second += 1) {
      const partA = nodes[first]
      const partB = nodes[second]
      for (const faceA of partA.faces) {
        const centerA = centroid(faceA.points)
        for (const faceB of partB.faces) {
          if (facePairsChecked >= MAX_SURFACE_FACE_PAIR_CHECKS) {
            budgetHit = true
            break outer
          }
          facePairsChecked += 1
          const dot = Math.max(-1, Math.min(1, dotVec(faceA.normal, faceB.normal)))
          const absoluteDot = Math.abs(dot)
          if (absoluteDot < cosineTolerance - 1e-12) continue
          const centerB = centroid(faceB.points)
          const planeDistance = Math.abs(
            dotVec(faceA.normal, subVec(centerB, centerA)),
          )
          if (planeDistance > tolerance + 1e-12) continue
          const basis = tangentBasis(faceA.normal, faceA.points)
          const overlapArea = projectedOverlapArea(faceA, faceB, basis)
          if (overlapArea <= OVERLAP_EPSILON) continue
          totalCandidateCount += 1
          if (found.length >= MAX_SURFACE_COPLANAR_CANDIDATES) continue
          const normalAngleDegrees =
            (Math.acos(dot) * 180) / Math.PI
          const parallelDeviationDegrees =
            (Math.acos(absoluteDot) * 180) / Math.PI
          found.push({
            partIds: [partA.part.id, partB.part.id],
            faceIds: [faceA.faceId, faceB.faceId],
            normalAngleDegrees: normalized(normalAngleDegrees),
            parallelDeviationDegrees: normalized(parallelDeviationDegrees),
            planeDistance: normalized(planeDistance),
            overlapArea: normalized(overlapArea),
            tolerance: normalized(tolerance),
            angleToleranceDegrees: normalized(angleToleranceDegrees),
            candidate: true,
            defectClaim: false,
          })
        }
      }
    }
  }
  found.sort((left, right) => {
    if (left.planeDistance !== right.planeDistance) {
      return left.planeDistance - right.planeDistance
    }
    if (left.parallelDeviationDegrees !== right.parallelDeviationDegrees) {
      return left.parallelDeviationDegrees - right.parallelDeviationDegrees
    }
    if (left.overlapArea !== right.overlapArea) {
      return right.overlapArea - left.overlapArea
    }
    const pairCompare =
      left.partIds.join('::').localeCompare(right.partIds.join('::'))
    if (pairCompare !== 0) return pairCompare
    return left.faceIds.join('::').localeCompare(right.faceIds.join('::'))
  })
  return {
    candidates: found,
    totalCandidateCount,
    truncated: budgetHit,
    facePairsChecked,
    incompleteReason: budgetHit ? 'face-pair-budget' : null,
  }
}

/**
 * Measure explicit detail/support pair spans and optional focused coplanar
 * candidates at one pinned revision. Returns undefined when neither
 * surfaceNodeIds nor detailPairs was requested.
 */
export function measureSurfaceEvidence(
  document: ProjectDocument,
  options: {
    surfaceNodeIds?: readonly string[]
    detailPairs?: readonly GeometryDetailPairQuery[]
    surfaceTolerance?: number
    surfaceAngleToleranceDegrees?: number
    /** Revision pin passed to the shared posed snapshot (default 0; content digest guards cache). */
    revision?: number
    /** Optional posed snapshot cache; omitted uses the shared default cache. */
    cache?: PosedSurfaceEvidenceCache | null
  },
): GeometrySurfaceEvidence | undefined {
  const requestedNodes = options.surfaceNodeIds
  const requestedPairs = options.detailPairs
  if (
    (requestedNodes === undefined || requestedNodes.length === 0)
    && (requestedPairs === undefined || requestedPairs.length === 0)
  ) {
    return undefined
  }
  const tolerance = options.surfaceTolerance ?? DEFAULT_SURFACE_TOLERANCE
  const angleToleranceDegrees =
    options.surfaceAngleToleranceDegrees
    ?? DEFAULT_SURFACE_ANGLE_TOLERANCE_DEGREES

  // Legacy semantics: unknown or group ids throw `unknown-part` before any
  // measurement; the posed evidence module instead reports unsupported rows.
  const scopeIds = [
    ...(requestedNodes ?? []),
    ...(requestedPairs ?? []).flatMap((pair) => [pair.detailId, pair.supportId]),
  ]
  for (const id of scopeIds) requirePart(document, id)
  const sortedIds = [...new Set(scopeIds)].sort()
  const snapshot = resolvePosedFrameSnapshot(
    document,
    { kind: 'rest', revision: options.revision ?? 0, clipId: null, frame: null },
    sortedIds,
    { maxFacesPerPart: MAX_SURFACE_FACES_PER_PART, cache: options.cache },
  )

  const faceCache = new Map<string, PartFaces>()
  const facesFor = (id: string): PartFaces => {
    const cached = faceCache.get(id)
    if (cached !== undefined) return cached
    const part = requirePart(document, id)
    const measured = posedPartFaces(part, snapshot)
    faceCache.set(id, measured)
    return measured
  }

  const detailPairs: GeometryDetailPairMeasurement[] = []
  for (const pair of requestedPairs ?? []) {
    const detail = facesFor(pair.detailId)
    const support = facesFor(pair.supportId)
    detailPairs.push(measureDetailPair(detail, support, tolerance))
  }

  const nodeFaces = (requestedNodes ?? []).map((id) => facesFor(id))
  const coplanar = measureCoplanarCandidates(
    nodeFaces,
    tolerance,
    angleToleranceDegrees,
  )
  const truncatedFacePartIds = [
    ...new Set([
      ...(requestedPairs ?? []).flatMap((pair) => [pair.detailId, pair.supportId]),
      ...(requestedNodes ?? []),
    ]),
  ].filter((id) => faceCache.get(id)?.truncated === true)
  const faceLimitHit = truncatedFacePartIds.length > 0
  const scannedIds = [
    ...new Set([
      ...(requestedPairs ?? []).flatMap((pair) => [pair.detailId, pair.supportId]),
      ...(requestedNodes ?? []),
    ]),
  ]
  const facesScanned = scannedIds.reduce(
    (count, id) => count + (faceCache.get(id)?.faces.length ?? 0),
    0,
  )
  const partsScanned = scannedIds.length
  const incompleteReason = coplanar.incompleteReason
    ?? (faceLimitHit ? 'face-limit' : null)
  return {
    pose: 'rest',
    tolerance: normalized(tolerance),
    angleToleranceDegrees: normalized(angleToleranceDegrees),
    detailPairs,
    coplanar: {
      candidates: coplanar.candidates,
      totalCandidateCount: coplanar.totalCandidateCount,
      candidatesTruncated:
        coplanar.totalCandidateCount > MAX_SURFACE_COPLANAR_CANDIDATES,
      maxCandidates: MAX_SURFACE_COPLANAR_CANDIDATES,
    },
    search: {
      partsScanned,
      facesScanned,
      maxFacesPerPart: MAX_SURFACE_FACES_PER_PART,
      facePairsChecked: coplanar.facePairsChecked,
      facePairBudget: MAX_SURFACE_FACE_PAIR_CHECKS,
      truncated: coplanar.truncated || faceLimitHit,
      incompleteReason,
      truncatedFacePartIds,
    },
  }
}
