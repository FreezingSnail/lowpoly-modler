/**
 * Derive renderer geometry from the editable document.
 *
 * The document stores ordered face loops. This module triangulates each
 * face, derives per-corner lighting normals (a flat face repeats its
 * geometric normal; smooth-tagged fans blend across qualifying edges),
 * keeps a separate per-face geometric normal for dither-plane and Shape
 * plane work, and keeps a per-triangle record that maps a raycast hit back
 * to the exact part and editable face. Rendering, picking, and GLB export
 * all share this derivation, so positions, triangle order, UVs, and hit
 * records are identical whether shading is flat or smooth. GLB serializes
 * only the lighting `normal` attribute; the extra `geometricNormal`
 * attribute is viewport-only.
 *
 * Texture coordinates in the document are upper-left image coordinates. The
 * Three.js boundary flips `v` once, here, so every consumer sees Three.js
 * lower-left UVs while hits report image-space UVs for painting.
 */

import * as THREE from 'three'
import type {
  Face,
  MaterialRecord,
  Mesh,
  PartRecord,
  Rgba,
  Uv,
  Vec3,
} from '../editor/document'
import {
  isEffectivelyTwoSided,
  resolveAlphaCutoff,
  resolveAlphaMode,
  resolveEmissive,
  resolveEmissiveStrength,
  resolveMaterialDoubleSided,
  resolveFaceAppearanceColor,
  resolveMapTint,
  resolveMetallic,
  resolveRoughness,
  resolveUnlit,
  type AlphaMode,
} from '../editor/document'
import { triangulateFace } from '../editor/faceGeometry'
import { computeFaceNormals } from '../editor/faceShading'

/**
 * Shared transform composition lives in scene math (used by editor and
 * viewport alike); re-exported here so existing geometry/render callers keep
 * one import surface for derived-geometry helpers.
 */
export {
  createNodeLocalMatrix,
  createNodeWorldMatrix,
  createParentWorldMatrix,
  createPartWorldMatrix,
} from '../scene/sceneMath'
export type {
  NodePoseOverride,
  PoseOverrideMap,
} from '../scene/sceneMath'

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
  /** The parent face's geometric (Newell) normal, for plane/dither work. */
  geometricNormal: Vec3
  /** Lighting normals at the emitted corners, parallel to `cornerIndices`. */
  cornerNormals: readonly [Vec3, Vec3, Vec3]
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
  /** Effective sidedness (explicit flag or the legacy one-face rule). */
  twoSided: boolean
  /** Whether the face opted into smooth shading. */
  smoothShading: boolean
}

/** Material key shared by every face with the same appearance. */
export interface DerivedMaterialInfo {
  key: string
  baseColor: Rgba
  textureId: string | null
  slot: number | null
  /**
   * Effective sidedness. Faces sharing a texture or colour still split
   * into separate materials when their sidedness differs.
   */
  twoSided: boolean
  /** Resolved unlit flag (M1): record wins over the face flag. */
  unlit: boolean
  /** Resolved linear emissive triple (M2), or null when absent/black. */
  emissive: [number, number, number] | null
  /**
   * Resolved emission strength (M05): the bound record's stored value,
   * else implicit 1. Preview multiplies the triple by this once;
   * GLB export keeps the raw triple (M06 maps strength separately).
   */
  emissiveStrength: number
  /** Resolved linear map tint (M3, textured faces only), or null at identity. */
  mapTint: [number, number, number] | null
  /** Resolved explicit alpha mode (M4), or null when unspecified/legacy. */
  alphaMode: AlphaMode | null
  /** Resolved MASK cutoff (M4); undefined unless mode is MASK. */
  alphaCutoff: number | undefined
  /**
   * Resolved authored-material binding of the face that first defined
   * this info (B1): the face's `materialId` when it resolves against
   * the materials list, for solid and textured faces alike; otherwise
   * null (unassigned/dangling). Additive only — grouping and picking
   * stay keyed by `key` above.
   */
  materialId: string | null
  /**
   * Resolved physical metallic factor in [0,1] (M03): the bound record's
   * stored value, else the matte default 0. Unlit surfaces keep the value
   * for grouping/export symmetry but ignore it when shading.
   */
  metallic: number
  /** Resolved physical roughness factor in [0,1] (M03); absent = matte 1. */
  roughness: number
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
 * Diagnostic counter for material-index construction (test/diagnostic
 * only, mirroring `outlineStats` in sceneObjects): incremented once per
 * immutable materials list actually indexed. Repeated lookups against
 * the same list identity reuse the index and never increment this.
 */
export const materialIndexStats = { builds: 0 }

const EMPTY_MATERIAL_INDEX: ReadonlyMap<string, MaterialRecord> = new Map()
const materialIndexByList = new WeakMap<
  readonly MaterialRecord[],
  { index: ReadonlyMap<string, MaterialRecord>; length: number }
>()

/**
 * Index material records by id once per immutable list (F02): the first
 * record for an id wins, matching `Array.find` precedence exactly, so
 * duplicate-id lists resolve identically to the previous linear scans.
 * Lists are immutable document snapshots; a length change on a reused
 * list identity rebuilds so push/pop edits are still observed. Weak
 * ownership: the index is released with its list.
 */
export function materialIndexFor(
  materials: readonly MaterialRecord[] | undefined,
): ReadonlyMap<string, MaterialRecord> {
  if (materials === undefined || materials.length === 0) {
    return EMPTY_MATERIAL_INDEX
  }
  const cached = materialIndexByList.get(materials)
  if (cached !== undefined && cached.length === materials.length) {
    return cached.index
  }
  materialIndexStats.builds += 1
  const index = new Map<string, MaterialRecord>()
  for (const record of materials) {
    if (!index.has(record.id)) {
      index.set(record.id, record)
    }
  }
  materialIndexByList.set(materials, { index, length: materials.length })
  return index
}

/** The record a face binds to under an index, or undefined (unassigned/dangling). */
export function boundMaterialRecord(
  index: ReadonlyMap<string, MaterialRecord>,
  face: Pick<Face, 'materialId'>,
): MaterialRecord | undefined {
  const materialId = face.materialId ?? null
  return materialId === null ? undefined : index.get(materialId)
}

const EMPTY_MATERIAL_DOCUMENT = { materials: [] as MaterialRecord[] }
const materialDocumentByRecord = new WeakMap<
  MaterialRecord,
  { materials: MaterialRecord[] }
>()

/**
 * Singleton resolver document holding only `record` (or the shared
 * empty document when undefined). Every dual-carrier resolver reduces
 * to a lookup in this one-element list — its first (only) match is the
 * indexed bound record — so resolved appearance is identical to
 * resolving against the full list, without a scan per resolver per
 * face. Resolvers never mutate the document, so sharing is sound;
 * weak ownership releases the wrapper with the record.
 */
export function materialDocumentForRecord(
  record: MaterialRecord | undefined,
): { materials: MaterialRecord[] } {
  if (record === undefined) {
    return EMPTY_MATERIAL_DOCUMENT
  }
  let document = materialDocumentByRecord.get(record)
  if (document === undefined) {
    document = { materials: [record] }
    materialDocumentByRecord.set(record, document)
  }
  return document
}

/**
 * The resolvable authored-material binding of a face: its `materialId`
 * when present in `materials`, else null. Recorded for solid and
 * textured faces alike (name emission only; appearance precedence in
 * `resolveFaceAppearanceColor` is unchanged). Single source shared by
 * derivation info and export bucketing.
 */
export function resolveBoundMaterialId(
  face: Pick<Face, 'materialId'>,
  materials: readonly MaterialRecord[] | undefined,
): string | null {
  const materialId = face.materialId ?? null
  if (materialId === null) {
    return null
  }
  return materialIndexFor(materials).has(materialId) ? materialId : null
}

function materialKeyForFace(
  face: Face,
  appearanceColor: Rgba,
  unlit: boolean,
  emissive: [number, number, number] | null,
  mapTint: [number, number, number] | null,
  alphaMode: AlphaMode | null,
  alphaCutoff: number | undefined,
  metallic: number,
  roughness: number,
  emissiveStrength: number,
  twoSided: boolean,
): string {
  const base =
    face.textureId === null
      ? `solid:${appearanceColor.join(',')}`
      : `texture:${face.textureId}`
  const sided = twoSided ? `${base}:two-sided` : base
  // M1/M2/M3: only flagged infos gain discriminators — plain keys unchanged.
  let key = unlit ? `${sided}:unlit` : sided
  if (emissive !== null) {
    key = `${key}:emissive`
  }
  if (mapTint !== null) {
    // Values in the key: distinct tints on one image stay distinct
    // surfaces even when anonymous (binding does not split textured).
    key = `${key}:tint${mapTint.join(',')}`
  }
  if (alphaMode !== null) {
    key =
      alphaMode === 'MASK'
        ? `${key}:alphaMASK${alphaCutoff ?? 0.5}`
        : `${key}:alpha${alphaMode}`
  }
  // M03: only non-default physical factors gain a discriminator — plain
  // (matte) keys stay byte-identical to the legacy derivation.
  if (metallic !== 0 || roughness !== 1) {
    key = `${key}:metal${metallic}:rough${roughness}`
  }
  // M05: strength splits bindings only when it changes visible emission
  // (non-implicit strength on a non-black triple).
  if (emissive !== null && emissiveStrength !== 1) {
    key = `${key}:estr${emissiveStrength}`
  }
  return key
}

/** Effective two-sidedness of one face (explicit flag or one-face rule). */
export function isTwoSidedFace(mesh: Mesh, face: Face): boolean {
  return isEffectivelyTwoSided(face, mesh)
}

/**
 * Each triangle emits three non-indexed vertices so per-corner normals and
 * UVs stay explicit. The `normal` attribute carries lighting (corner)
 * normals for the viewport and GLB; `geometricNormal` repeats the parent
 * face's geometric normal per corner for the solid-dither plane.
 */
export function derivePartGeometry(
  part: PartRecord,
  materials?: readonly MaterialRecord[],
): DerivedPartGeometry {
  // Shared appearance precedence (mapped texture > assigned material >
  // baseColor) via resolveFaceAppearanceColor; omitting materials resolves
  // every assignment as dangling, i.e. plain baseColor.
  // One indexed lookup per face (F02) instead of a linear scan per
  // resolver: resolvers run against the bound record's singleton
  // document, which resolves identically to the full list.
  const materialIndex = materialIndexFor(materials)
  const positionsById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const faceNormals = computeFaceNormals(part.mesh)

  const positions: number[] = []
  const normals: number[] = []
  const geometricNormals: number[] = []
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

    const normal = faceNormals.geometricByFaceId.get(face.id)
    const cornerNormals = faceNormals.cornerByFaceId.get(face.id)
    if (normal === undefined || cornerNormals === undefined) {
      continue
    }

    const boundRecord = boundMaterialRecord(materialIndex, face)
    const materialDocument = materialDocumentForRecord(boundRecord)
    const appearanceColor = resolveFaceAppearanceColor(materialDocument, face)
    const unlit = resolveUnlit(materialDocument, face)
    const emissive = resolveEmissive(materialDocument, face)
    // M3: tint applies on the textured path only (solid precedence unchanged).
    const mapTint =
      face.textureId === null ? null : resolveMapTint(materialDocument, face)
    const alphaMode = resolveAlphaMode(materialDocument, face)
    const alphaCutoff = resolveAlphaCutoff(materialDocument, face)
    const metallic = resolveMetallic(boundRecord)
    const roughness = resolveRoughness(boundRecord)
    const emissiveStrength = resolveEmissiveStrength(boundRecord)
    // M04: an explicit record sidedness (true OR false) is authoritative
    // over the face flag / legacy single-face rule; absent preserves legacy.
    const twoSided =
      resolveMaterialDoubleSided(boundRecord) ??
      isEffectivelyTwoSided(face, part.mesh)
    const materialKey = materialKeyForFace(
      face,
      appearanceColor,
      unlit,
      emissive,
      mapTint,
      alphaMode,
      alphaCutoff,
      metallic,
      roughness,
      emissiveStrength,
      twoSided,
    )
    if (!materialByKey.has(materialKey)) {
      materialByKey.set(materialKey, {
        key: materialKey,
        baseColor: appearanceColor,
        textureId: face.textureId,
        slot: face.slot,
        twoSided,
        unlit,
        emissive,
        mapTint,
        alphaMode,
        alphaCutoff,
        materialId: boundRecord?.id ?? null,
        metallic,
        roughness,
        emissiveStrength,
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

      const triangleCornerNormals = cornerIndices.map(
        (corner) => cornerNormals[corner],
      ) as [Vec3, Vec3, Vec3]

      for (const corner of cornerIndices) {
        const position = corners[corner]
        positions.push(position.x, position.y, position.z)
        const cornerNormal = cornerNormals[corner]
        normals.push(cornerNormal.x, cornerNormal.y, cornerNormal.z)
        geometricNormals.push(normal.x, normal.y, normal.z)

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
        geometricNormal: normal,
        cornerNormals: triangleCornerNormals,
      })
    }

    if (triangles.length > start) {
      faceSpans.push({
        faceId: face.id,
        start,
        count: triangles.length - start,
        materialKey,
        baseColor: appearanceColor,
        textureId: face.textureId,
        slot: face.slot,
        twoSided,
        smoothShading: face.smoothShading === true,
      })
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  )
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute(
    'geometricNormal',
    new THREE.Float32BufferAttribute(geometricNormals, 3),
  )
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

/**
 * Resolve one Three.js intersection into document data.
 *
 * `localPointOverride` supplies the hit point in geometry-local space for
 * render objects whose `worldToLocal` cannot recover it (an InstancedMesh
 * hit carries the batch object, not the instance transform). Ordinary
 * callers omit it and use the object's own inverse world matrix.
 */
export function readPartHit(
  intersection: THREE.Intersection,
  derived: DerivedPartGeometry,
  localPointOverride?: THREE.Vector3,
): PartHit | null {
  const faceIndex = intersection.faceIndex
  if (faceIndex === undefined || faceIndex === null) {
    return null
  }

  const triangle = derived.triangles[faceIndex]
  if (triangle === undefined) {
    return null
  }

  const localPoint =
    localPointOverride === undefined
      ? intersection.object.worldToLocal(intersection.point.clone())
      : localPointOverride.clone()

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
 * visible when viewed from behind. Renderer and GLB exporter both derive
 * effective sidedness from {@link isTwoSidedFace} (this legacy rule plus
 * the explicit per-face flag), so the rule cannot drift between them.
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
