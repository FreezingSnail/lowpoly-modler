/**
 * Derive renderer geometry from the editable document.
 *
 * The document stores ordered face loops. This module triangulates each face,
 * produces one flat normal per face, and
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
  Quaternion,
  Rgba,
  Uv,
  Vec3,
} from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'

/** Local position, rotation and optional scale staged or sampled for one node. */
export interface NodePoseOverride {
  readonly position: Vec3
  readonly rotation: Quaternion
  /**
   * Absolute local scale. When omitted, the node keeps its authored rest
   * scale, so clips authored before scale was animatable are unchanged.
   */
  readonly scale?: Vec3
}

/** Sampled local pose overrides keyed by part or group id. */
export type PoseOverrideMap = ReadonlyMap<string, NodePoseOverride>

/** Geometry-space triangle identity retained for picking. */
export interface DerivedTriangle {
  partId: string
  faceId: string
  /** Triangle index across the whole part geometry. */
  triangleIndex: number
  /** Triangle index inside this face, zero-based. */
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
  /** Number of emitted triangles. */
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
  /** Triangle index inside the face. */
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
export function createNodeLocalMatrix(
  node: NodeRecord,
  pose?: NodePoseOverride | null,
): THREE.Matrix4 {
  const position = toVector3(pose?.position ?? node.position)
  const rotation = pose?.rotation ?? node.rotation
  const quaternion = new THREE.Quaternion(
    rotation.x,
    rotation.y,
    rotation.z,
    rotation.w,
  )
  const scale =
    pose?.scale === undefined
      ? new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z)
      : toVector3(pose.scale)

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

/**
 * World matrix of the node's parent group chain, excluding the node itself.
 * The nearest group is applied first and ancestors premultiply it, so a
 * world-space delta can be pulled back into the node's parent space.
 */
export function createParentWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  const matrix = new THREE.Matrix4()
  const visited = new Set<string>([node.id])

  let parentId = node.parentGroupId
  while (parentId !== null) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)

    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }

    // Parent-space transform applied to the child's local matrix. The same
    // sampled override map drives rendering and pointer-drag conversion.
    matrix.premultiply(
      createNodeLocalMatrix(group, poseOverrides?.get(group.id)),
    )
    parentId = group.parentGroupId
  }

  return matrix
}

/** World matrix for any part or group, composing its parent group chain. */
export function createNodeWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  return createParentWorldMatrix(node, document, poseOverrides).multiply(
    createNodeLocalMatrix(node, poseOverrides?.get(node.id)),
  )
}

/** World matrix for a part, kept as the renderer-facing helper name. */
export function createPartWorldMatrix(
  part: PartRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  return createNodeWorldMatrix(part, document, poseOverrides)
}

function materialKeyForFace(face: Face): string {
  if (face.textureId === null) {
    return `solid:${face.baseColor.join(',')}`
  }
  return `texture:${face.textureId}`
}

/**
 * Each triangle emits three non-indexed vertices so flat normals and
 * per-corner UVs stay explicit.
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

    const normal = faceNormal(corners, 1e-12)
    if (normal === null) {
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

    for (const cornerIndices of triangulateFace(corners, normal)) {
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
        faceTriangleIndex: triangleIndex - start,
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

/**
 * Single-face cards (planes, flame quads) render two-sided so they stay
 * visible when viewed from behind. Renderer and GLB exporter both derive this
 * from the face count, so the rule cannot drift between them.
 */
export function isSingleFacePart(part: Pick<PartRecord, 'mesh'>): boolean {
  return part.mesh.faces.length === 1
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
