/**
 * Paint-preserving coplanar joins for Simplify Model.
 *
 * Join Faces bakes pixels into a fresh 32 x 32 slot, which is exact only for
 * flat colour. Automatic simplification must also merge imported regions
 * without resampling. The helpers here reuse Join Faces outline validation but
 * keep the source paint:
 *
 * - all-solid faces merge only with exactly equal base colours and stay solid;
 * - mapped faces merge only when every corner agrees with one shared affine
 *   plane-to-UV map, then boundary UVs are evaluated from that map.
 */

import { Vector3 } from 'three'
import {
  authoredFaceFlags,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type Uv,
  type Vec3,
} from './document'
import { faceNormal, faceProjection } from './faceGeometry'
import { applyJoinedFace, planJoinedFace } from './joinFaces'

/** Maximum UV error allowed while checking one shared affine map. */
const UV_MATCH_TOLERANCE = 1e-6
const DETERMINANT_EPSILON = 1e-12

/** Affine plane-to-UV lookup shared by every face in one merge component. */
export interface AffineUvMap {
  /** Evaluate the shared map at a world-space point on the face plane. */
  uvAt(point: Vec3): Uv
}

interface AffineCoefficients {
  u: [number, number, number]
  v: [number, number, number]
}

function solveAffine(
  points: readonly { x: number; y: number }[],
  uvs: readonly Uv[],
): AffineCoefficients | null {
  let best: { area: number; a: number; b: number; c: number } | null = null
  for (let a = 0; a < points.length; a += 1) {
    for (let b = a + 1; b < points.length; b += 1) {
      for (let c = b + 1; c < points.length; c += 1) {
        const area = Math.abs(
          (points[b].x - points[a].x) * (points[c].y - points[a].y) -
          (points[b].y - points[a].y) * (points[c].x - points[a].x),
        )
        if (best === null || area > best.area) {
          best = { area, a, b, c }
        }
      }
    }
  }
  if (best === null || best.area <= DETERMINANT_EPSILON) {
    return null
  }

  const { a: ia, b: ib, c: ic } = best
  const p0 = points[ia]
  const p1 = points[ib]
  const p2 = points[ic]
  const determinant =
    (p1.x - p0.x) * (p2.y - p0.y) -
    (p2.x - p0.x) * (p1.y - p0.y)
  if (Math.abs(determinant) <= DETERMINANT_EPSILON) {
    return null
  }

  const solve = (
    u0: number,
    u1: number,
    u2: number,
  ): [number, number, number] => {
    const du1 = u1 - u0
    const du2 = u2 - u0
    const slopeX =
      (du1 * (p2.y - p0.y) - du2 * (p1.y - p0.y)) / determinant
    const slopeY =
      (du2 * (p1.x - p0.x) - du1 * (p2.x - p0.x)) / determinant
    return [slopeX, slopeY, u0 - slopeX * p0.x - slopeY * p0.y]
  }

  return {
    u: solve(uvs[ia].u, uvs[ib].u, uvs[ic].u),
    v: solve(uvs[ia].v, uvs[ib].v, uvs[ic].v),
  }
}

/**
 * Fit one affine plane-to-UV map shared by every mapped face.
 *
 * Returns null when a face is unmapped, the texture ids differ, or any corner
 * does not match the first face's map within the UV tolerance. A UV seam,
 * different mapping, or non-affine projection therefore stays separate.
 */
export function sharedAffineUvMap(
  part: PartRecord,
  faces: readonly MappedFace[],
): AffineUvMap | null {
  if (faces.length < 2) {
    return null
  }
  const textureId = faces[0].textureId
  if (faces.some((face) => face.textureId !== textureId)) {
    return null
  }

  const positions = new Map(
    part.mesh.vertices.map(({ id, position }) => [
      id,
      new Vector3(position.x, position.y, position.z),
    ]),
  )
  const firstCorners = faces[0].vertexIds.map((id) => positions.get(id))
  if (firstCorners.some((corner) => corner === undefined)) {
    return null
  }
  const normal = faceNormal(
    firstCorners.map((corner) => ({
      x: corner!.x,
      y: corner!.y,
      z: corner!.z,
    })),
  )
  if (normal === null) {
    return null
  }
  const project = faceProjection(normal)

  const projected = faces.map((face) => {
    const points = face.vertexIds.map((id) => positions.get(id))
    if (points.some((point) => point === undefined)) {
      return null
    }
    return points.map((point) => project(point!))
  })
  if (projected.some((points) => points === null)) {
    return null
  }

  const coefficients = solveAffine(projected[0]!, faces[0].uvs)
  if (coefficients === null) {
    return null
  }

  const evaluate = (point: { x: number; y: number }): Uv => ({
    u:
      coefficients.u[0] * point.x +
      coefficients.u[1] * point.y +
      coefficients.u[2],
    v:
      coefficients.v[0] * point.x +
      coefficients.v[1] * point.y +
      coefficients.v[2],
  })

  for (let faceIndex = 0; faceIndex < faces.length; faceIndex += 1) {
    const points = projected[faceIndex]!
    const uvs = faces[faceIndex].uvs
    for (let corner = 0; corner < points.length; corner += 1) {
      const expected = evaluate(points[corner])
      if (
        Math.abs(expected.u - uvs[corner].u) > UV_MATCH_TOLERANCE ||
        Math.abs(expected.v - uvs[corner].v) > UV_MATCH_TOLERANCE
      ) {
        return null
      }
    }
  }

  return {
    uvAt(point: Vec3): Uv {
      return evaluate(project(point))
    },
  }
}

/** Merge coplanar solid faces with one exactly-equal base colour. */
export function joinSolidFaces(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
): ProjectDocument {
  const plan = planJoinedFace(document, partId, faceIds)
  const anchor = plan.selected.find((face) => face.id === faceIds[0])
  if (anchor === undefined) {
    throw new Error('Select two or more faces on the same part')
  }
  if (plan.selected.some((face) => face.textureId !== null)) {
    throw new Error('Solid merge requires solid faces')
  }
  const color = anchor.baseColor
  if (
    plan.selected.some(
      (face) =>
        face.baseColor[0] !== color[0] ||
        face.baseColor[1] !== color[1] ||
        face.baseColor[2] !== color[2] ||
        face.baseColor[3] !== color[3],
    )
  ) {
    throw new Error('Solid merge requires equal base colours')
  }

  const joined: SolidFace = {
    id: anchor.id,
    vertexIds: plan.vertexIds,
    baseColor: color,
    ...authoredFaceFlags(anchor),
    textureId: null,
    slot: null,
    uvs: null,
  }
  return applyJoinedFace(document, plan, joined)
}

/** Merge coplanar mapped faces and evaluate boundary UVs from one affine map. */
export function joinAffineMappedFaces(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
  options: { map: AffineUvMap; textureId: string; slot: number },
): ProjectDocument {
  const plan = planJoinedFace(document, partId, faceIds)
  const anchor = plan.selected.find((face) => face.id === faceIds[0])
  if (anchor === undefined) {
    throw new Error('Select two or more faces on the same part')
  }
  if (plan.selected.some((face) => face.textureId !== options.textureId)) {
    throw new Error('Mapped merge requires one shared texture')
  }

  const joined: MappedFace = {
    id: anchor.id,
    vertexIds: plan.vertexIds,
    baseColor: anchor.baseColor,
    ...authoredFaceFlags(anchor),
    textureId: options.textureId,
    slot: options.slot,
    uvs: plan.vertexIds.map((id) =>
      options.map.uvAt(plan.positions.get(id)!),
    ),
  }
  return applyJoinedFace(document, plan, joined)
}
