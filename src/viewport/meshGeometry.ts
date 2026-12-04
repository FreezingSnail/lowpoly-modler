/**
 * Derive renderer geometry from the editable document.
 *
 * The document stores ordered face loops, not triangles. This module fans each
 * convex face from its first corner, produces one flat normal per face, and
 * keeps a per-triangle record that maps a raycast hit back to the exact part
 * and editable face. Rendering and picking use the same triangle buffers.
 *
 * Texture coordinates in the document are upper-left image coordinates. The
 * Three.js boundary flips `v` once, here, so every consumer sees Three.js
 * lower-left UVs while hits report image-space UVs for painting.
 */

import * as THREE from 'three'
import type {
  Face,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Rgba,
  Uv,
  Vec3,
} from '../editor/document'

/** Geometry-space triangle identity retained for picking. */
export interface DerivedTriangle {
  partId: string
  faceId: string
  /** Triangle index across the whole part geometry. */
  triangleIndex: number
  /** Fan triangle index inside this face, zero-based. */
  faceTriangleIndex: number
  /** Corner indices inside the face loop. */
  cornerIndices: readonly [number, number, number]
  /** Local-space corner positions, parallel to `cornerIndices`. */
  positions: readonly [Vec3, Vec3, Vec3]
  /** Upper-left image-space UVs, or null for an untextured face. */
  imageUvs: readonly [Uv, Uv, Uv] | null
}

/** One face's contiguous run of triangles in the derived geometry. */
export interface DerivedFaceSpan {
  faceId: string
  /** First triangle index. */
  start: number
  /** Number of triangles, `corners - 2`. */
  count: number
  materialKey: string
  baseColor: Rgba
  textureId: string | null
  slot: number | null
}

/** Material key shared by every face with the same appearance. */
export interface DerivedMaterialInfo {
  key: string
  baseColor: Rgba
  textureId: string | null
  slot: number | null
}

export interface DerivedPartGeometry {
  partId: string
  /** Non-indexed position/normal/uv buffers in triangle order. */
  geometry: THREE.BufferGeometry
  /** Parallel to the geometry's triangles, in the same order. */
  triangles: DerivedTriangle[]
  faceSpans: DerivedFaceSpan[]
  materials: DerivedMaterialInfo[]
}

/** A ray hit resolved back to editable document data. */
export interface PartHit {
  partId: string
  faceId: string
  /** Triangle index in the derived geometry. */
  triangleIndex: number
  /** Fan triangle index inside the face. */
  faceTriangleIndex: number
  /** World-space hit point. */
  point: Vec3
  /** Hit point in the part's local geometry space. */
  localPoint: Vec3
  distance: number
  /** Interpolated upper-left image UV, or null for an untextured face. */
  uv: Uv | null
}

function toVector3(value: Vec3): THREE.Vector3 {
  return new THREE.Vector3(value.x, value.y, value.z)
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

/**
 * Composed node transform around its saved pivot:
 * `translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)`.
 */
export function createNodeLocalMatrix(node: NodeRecord): THREE.Matrix4 {
  const position = toVector3(node.position)
  const quaternion = new THREE.Quaternion(
    node.rotation.x,
    node.rotation.y,
    node.rotation.z,
    node.rotation.w,
  )
  const scale = new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z)

  return new THREE.Matrix4()
    .compose(position, quaternion, scale)
    .multiply(
      new THREE.Matrix4().makeTranslation(
        -node.pivot.x,
        -node.pivot.y,
        -node.pivot.z,
      ),
    )
}

/** World matrix for a part, composing its parent group chain. */
export function createPartWorldMatrix(
  part: PartRecord,
  document: ProjectDocument,
): THREE.Matrix4 {
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  const matrix = createNodeLocalMatrix(part)
  const visited = new Set<string>([part.id])

  let parentId = part.parentGroupId
  while (parentId !== null) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)

    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }

    // Parent-space transform applied to the child's local matrix.
    matrix.premultiply(createNodeLocalMatrix(group))
    parentId = group.parentGroupId
  }

  return matrix
}

/**
 * Newell's method gives a stable normal for planar and slightly non-planar
 * loops while following the loop's winding. The fan triangles inherit the
 * same winding, so the normal points outward for the document's primitives.
 */
function faceNormal(corners: readonly Vec3[]): THREE.Vector3 {
  let x = 0
  let y = 0
  let z = 0

  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    x += (current.y - next.y) * (current.z + next.z)
    y += (current.z - next.z) * (current.x + next.x)
    z += (current.x - next.x) * (current.y + next.y)
  }

  const normal = new THREE.Vector3(x, y, z)
  const length = normal.length()
  return length > 1e-12 ? normal.divideScalar(length) : normal.set(0, 0, 0)
}

function materialKeyForFace(face: Face): string {
  if (face.textureId === null) {
    return `solid:${face.baseColor.join(',')}`
  }
  return `texture:${face.textureId}`
}

/**
 * Fan a convex face from its first corner. Each triangle emits three
 * non-indexed vertices so flat normals and per-corner UVs stay explicit.
 */
export function derivePartGeometry(part: PartRecord): DerivedPartGeometry {
  const positionsById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )

  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  const triangles: DerivedTriangle[] = []
  const faceSpans: DerivedFaceSpan[] = []
  const materialByKey = new Map<string, DerivedMaterialInfo>()

  for (const face of part.mesh.faces) {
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

    const normal = faceNormal(corners)
    if (normal.lengthSq() === 0) {
      continue
    }

    const materialKey = materialKeyForFace(face)
    if (!materialByKey.has(materialKey)) {
      materialByKey.set(materialKey, {
        key: materialKey,
        baseColor: face.baseColor,
        textureId: face.textureId,
        slot: face.slot,
      })
    }

    const faceUvs = face.uvs
    const start = triangles.length

    for (let index = 1; index < corners.length - 1; index += 1) {
      const cornerIndices = [0, index, index + 1] as const
      const triangleIndex = triangles.length
      const trianglePositions = cornerIndices.map(
        (corner) => corners[corner],
      ) as [Vec3, Vec3, Vec3]
      const triangleUvs =
        faceUvs === null
          ? null
          : (cornerIndices.map((corner) => ({
              u: faceUvs[corner].u,
              v: faceUvs[corner].v,
            })) as [Uv, Uv, Uv])

      for (const corner of cornerIndices) {
        const position = corners[corner]
        positions.push(position.x, position.y, position.z)
        normals.push(normal.x, normal.y, normal.z)

        if (faceUvs === null) {
          uvs.push(0, 0)
        } else {
          // Three.js expects lower-left UVs; document UVs start at the top.
          uvs.push(faceUvs[corner].u, 1 - faceUvs[corner].v)
        }
      }

      triangles.push({
        partId: part.id,
        faceId: face.id,
        triangleIndex,
        faceTriangleIndex: index - 1,
        cornerIndices,
        positions: trianglePositions,
        imageUvs: triangleUvs,
      })
    }

    if (triangles.length > start) {
      faceSpans.push({
        faceId: face.id,
        start,
        count: triangles.length - start,
        materialKey,
        baseColor: face.baseColor,
        textureId: face.textureId,
        slot: face.slot,
      })
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  )
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()

  return {
    partId: part.id,
    geometry,
    triangles,
    faceSpans,
    materials: [...materialByKey.values()],
  }
}

/** Resolve one Three.js intersection into document data. */
export function readPartHit(
  intersection: THREE.Intersection,
  derived: DerivedPartGeometry,
): PartHit | null {
  const faceIndex = intersection.faceIndex
  if (faceIndex === undefined || faceIndex === null) {
    return null
  }

  const triangle = derived.triangles[faceIndex]
  if (triangle === undefined) {
    return null
  }

  const localPoint = intersection.point.clone()
  intersection.object.worldToLocal(localPoint)

  let uv: Uv | null = null
  const imageUvs = triangle.imageUvs
  if (imageUvs !== null) {
    const barycentric = THREE.Triangle.getBarycoord(
      localPoint,
      toVector3(triangle.positions[0]),
      toVector3(triangle.positions[1]),
      toVector3(triangle.positions[2]),
      new THREE.Vector3(),
    )

    if (barycentric !== null) {
      uv = {
        u:
          imageUvs[0].u * barycentric.x +
          imageUvs[1].u * barycentric.y +
          imageUvs[2].u * barycentric.z,
        v:
          imageUvs[0].v * barycentric.x +
          imageUvs[1].v * barycentric.y +
          imageUvs[2].v * barycentric.z,
      }
    }
  }

  return {
    partId: triangle.partId,
    faceId: triangle.faceId,
    triangleIndex: faceIndex,
    faceTriangleIndex: triangle.faceTriangleIndex,
    point: toVec3(intersection.point),
    localPoint: toVec3(localPoint),
    distance: intersection.distance,
    uv,
  }
}

/** Raycast one part object and resolve the closest hit. */
export function pickPart(
  raycaster: THREE.Raycaster,
  object: THREE.Object3D,
  derived: DerivedPartGeometry,
): PartHit | null {
  for (const intersection of raycaster.intersectObject(object, false)) {
    const hit = readPartHit(intersection, derived)
    if (hit !== null) {
      return hit
    }
  }

  return null
}
