/**
 * Asset-only glTF binary export.
 *
 * Builds a fresh Three.js scene from the project document, then hands it to
 * `GLTFExporter` with `binary: true`. The scene contains only authored groups
 * and parts: no viewport camera, grid, selection helpers, or transform
 * controls. Group and part nodes keep their document-local matrices, including
 * the saved pivot, so the exported hierarchy matches the rendered arrangement.
 *
 * Geometry comes from the viewport triangle derivation so positions, winding
 * and per-corner (smooth or flat) normals stay identical; the viewport-only
 * geometric-normal attribute is not serialized. UVs are rewritten to glTF image-space
 * coordinates (upper-left origin) instead of the viewport's lower-left Three.js
 * coordinates. Texture pixels stay in document row order and the DataTexture's
 * `flipY` is off, which makes the embedded PNG top-row-first with matching
 * `v` values.
 *
 * Optional per-page relief (7t3.6) exports as a linear `normalTexture`
 * (strength once, as `normalTextureInfo.scale`) on lit material only, with
 * an explicit UV-gradient `TANGENT` attribute on normal-bearing meshes;
 * height sources carry their resolved directions, never the height bytes.
 *
 * One document unit is one metre, matching the glTF unit convention. No root
 * scale is applied.
 */

import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import {
  cloneJsonRecord,
  type GroupRecord,
  type JsonRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import {
  createNodeLocalMatrix,
  derivePartGeometry,
  resolveBoundMaterialId,
  type DerivedMaterialInfo,
  type DerivedPartGeometry,
} from '../viewport/meshGeometry'
import {
  computeExportTangents,
  createExportNormalResolver,
  exportNormalBindingKey,
  type ExportNormalDescriptor,
  type ExportNormalResolver,
} from './exportNormals'
import { createAnimatedClips } from './projectAnimationExport'
import { glbAssetExtrasForDocument } from './lightingLimitations'
import {
  compareDecodedGlbGeometry,
  consolidateRigidGeometry,
  type ConsolidateRigidGeometryOptions,
  type DecodedGlbComparison,
  type RigidConsolidationResult,
} from './rigidConsolidation'
import {
  createRuntimeNameAllocator,
  sanitizeRuntimeName,
} from './runtimeNames'
import { nativeSkinRecords, skinnedExportBlockReason } from '../editor/partSkin'
import { isSkeletalSharedRig } from '../editor/sharedRig'
import {
  assertSharedRigCompatible,
  SharedRigExportError,
  sharedRigContainerName,
  sharedRigContentsName,
  sharedRigPivotName,
  validateAnimationLibraryClipSelection,
  type ExportProjectGlbOptions,
  type GlbExportMode,
  type GlbExportProfile,
} from './sharedRigExport'
import {
  buildSkeletalSkinAttributes,
  familyInverseBindMatrices,
  planSkeletalExport,
  skeletalLibraryExpectation,
  skeletalLibrarySkinName,
  summarizeSkeletalExport,
  validateSkeletalLibraryBytes,
  type SkeletalExportCounts,
  type SkeletalExportPlan,
} from './skeletalExport'

export {
  SharedRigExportError,
  allocateDocumentClipRuntimeNames,
  assertSharedRigCompatible,
  evaluateSharedRigClipEligibilities,
  evaluateSharedRigClipEligibility,
  requireSharedRig,
  sharedRigContainerName,
  sharedRigContentsName,
  sharedRigControlPath,
  sharedRigControlPaths,
  sharedRigPivotName,
  validateAnimationLibraryClipSelection,
} from './sharedRigExport'
export type {
  ConsolidateRigidGeometryExportOptions,
  ExportProjectGlbOptions,
  GlbExportMode,
  GlbExportProfile,
  SharedRigClipEligibility,
  SharedRigClipIneligibilityReason,
  SharedRigControlExportPath,
  SharedRigExportErrorCode,
} from './sharedRigExport'
export {
  compareDecodedGlbGeometry,
  consolidateRigidGeometry,
  summarizeDecodedGlb,
} from './rigidConsolidation'
export type {
  ConsolidateRigidGeometryOptions,
  DecodedGlbComparison,
  DecodedGlbSummary,
  RigidConsolidationExclusion,
  RigidConsolidationExclusionReason,
  RigidConsolidationMerge,
  RigidConsolidationResult,
} from './rigidConsolidation'

const GLB_EXPORT_MODES: ReadonlySet<string> = new Set<GlbExportMode>([
  'model-with-animations',
  'model-only',
  'animation-library',
])

const GLB_EXPORT_PROFILES: ReadonlySet<string> = new Set<GlbExportProfile>([
  'rigid',
  'skeletal',
])

export {
  assertSkeletalPairCompatible,
  buildSkeletalSkinAttributes,
  canonicalSkeletalJointOrder,
  compareSkeletalModelAndLibrary,
  describeGlbProfile,
  evaluateSkeletalImporterEvidence,
  familyInverseBindMatrices,
  familyJointRestMatrices,
  parseGlbBytes,
  planSkeletalExport,
  skeletalLibraryExpectation,
  skeletalLibrarySkinName,
  skeletalLibraryTracks,
  summarizeSkeletalExport,
  validateSkeletalLibraryBytes,
} from './skeletalExport'
export type {
  GlbArtifactDescription,
  GlbArtifactProfile,
  SkeletalExportCounts,
  SkeletalExportPlan,
  SkeletalImporterEvidence,
  SkeletalJointPlan,
  SkeletalLibraryExpectation,
  SkeletalLibraryValidation,
  SkeletalPartPlan,
  SkeletalSkinAttributes,
} from './skeletalExport'

/** A scene built for export plus the resources that must be released. */
export interface ExportScene {
  scene: THREE.Scene
  dispose(): void
}

/**
 * One resolved pose sample for an animated node, in clip-local seconds.
 *
 * The contract stores absolute local position and normalized XYZW rotation.
 * Callers resolve keyframes, boundary samples, quaternion signs and seconds
 * before handing the track to the exporter.
 */
export interface AnimatedPoseKey {
  /** Seconds from the clip start. Strictly increasing within a track. */
  time: number
  position: Vec3
  rotation: Quaternion
  /**
   * Absolute local scale. Omitted keys keep the carrier's authored rest scale;
   * a track only emits a scale channel when at least one key supplies it.
   */
  scale?: Vec3
}

/** A resolved track addressed by stable editable-project node id. */
export interface AnimatedNodeTrack {
  nodeId: string
  keys: readonly AnimatedPoseKey[]
}

/** A resolved clip; the editable project keeps loop preference separately. */
export interface AnimatedClip {
  name: string
  tracks: readonly AnimatedNodeTrack[]
}

/** Animated scene plus its Three.js clips and carrier lookup. */
export interface AnimatedExportScene extends ExportScene {
  /** Pivot carriers keyed by document node id; animation binds to these. */
  carriers: ReadonlyMap<string, THREE.Object3D>
  animations: THREE.AnimationClip[]
}

function createExportTexture(record: TextureRecord): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    record.pixels,
    record.width,
    record.height,
    THREE.RGBAFormat,
  )
  // Imported images (including scripted paint sheets) export under their
  // authored source name; slot pages keep the record id.
  texture.name =
    record.kind === 'imported' && record.source?.name ? record.source.name : record.id
  texture.colorSpace = THREE.SRGBColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  // Pixels are stored top-row-first. glTF UVs also start at the image top, so
  // neither the image nor the UVs need a Y flip.
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

/** One resolved normal binding: linear texture + strength applied once. */
export interface ExportNormalBinding {
  texture: THREE.Texture
  strength: number
}

function createExportMaterial(
  info: DerivedMaterialInfo,
  textureFor: (textureId: string) => THREE.Texture | null,
  normal: ExportNormalBinding | null = null,
): THREE.MeshBasicMaterial | THREE.MeshStandardMaterial {
  const texture = info.textureId === null ? null : textureFor(info.textureId)
  const alpha = info.baseColor[3] / 255
  // Document colours are sRGB bytes; glTF baseColorFactor is linear and
  // GLTFExporter writes THREE.Color components (working/linear space)
  // verbatim. Convert sRGB -> linear exactly once, mirroring the viewport
  // convention in sceneObjects.ts createMaterial. Alpha stays linear.
  // M3: textured surfaces carry the linear mapTint as the factor RGB
  // (working-space components verbatim on both lit and unlit paths);
  // identity tint keeps the plain white factor as before.
  const color =
    texture === null
      ? new THREE.Color().setRGB(
          info.baseColor[0] / 255,
          info.baseColor[1] / 255,
          info.baseColor[2] / 255,
          THREE.SRGBColorSpace,
        )
      : info.mapTint !== null
        ? new THREE.Color(info.mapTint[0], info.mapTint[1], info.mapTint[2])
        : new THREE.Color(1, 1, 1)

  // M1: unlit surfaces export as MeshBasicMaterial — GLTFExporter emits
  // KHR_materials_unlit automatically for basic materials (verified in
  // three r181). Lit surfaces keep the standard material below: no
  // native flat shading, because the shared derivation already emits
  // per-corner normals and the exporter must light from those.
  const material = info.unlit
    ? new THREE.MeshBasicMaterial({ color, map: texture })
    : new THREE.MeshStandardMaterial({
        color,
        map: texture,
        // 7t3.6: resolved normals bind only on lit surfaces; strength
        // rides `normalScale.x`, which GLTFExporter emits as the glTF
        // normalTexture scale exactly once (pixels stay verbatim).
        ...(normal === null
          ? {}
          : {
              normalMap: normal.texture,
              normalScale: new THREE.Vector2(normal.strength, normal.strength),
            }),
        roughness: info.roughness,
        metalness: info.metallic,
        flatShading: false,
        // M2: stored triple is already linear; working-space components
        // verbatim so GLB emissiveFactor matches within 1e-6.
        // M06: the factor stays the raw (≤1) triple and the strength
        // rides `emissiveIntensity`, which GLTFExporter emits as
        // KHR_materials_emissive_strength only when ≠ 1 — unit strength
        // therefore needs no extension and exports byte-identically.
        ...(info.emissive === null
          ? {}
          : {
              emissive: new THREE.Color(
                info.emissive[0],
                info.emissive[1],
                info.emissive[2],
              ),
              emissiveIntensity: info.emissiveStrength,
            }),
      })
  material.name = info.key

  // M4: explicit modes map to exporter derivation (transparent ->
  // BLEND, alphaTest>0 -> MASK+cutoff, else opaque). Unspecified keeps
  // the exact legacy alpha<1 transparency behaviour.
  if (info.alphaMode === 'MASK') {
    material.alphaTest = info.alphaCutoff ?? 0.5
    material.transparent = false
    material.depthWrite = true
  } else if (info.alphaMode === 'BLEND') {
    material.transparent = true
    material.depthWrite = false
    material.opacity = alpha
  } else if (info.alphaMode === 'OPAQUE') {
    material.transparent = false
    material.alphaTest = 0
    material.opacity = 1
  } else if (alpha < 1) {
    material.transparent = true
    material.opacity = alpha
  }

  return material
}

/**
 * The one compatibility key shared by xrj.2 bucketing and xrj.3 reuse:
 * derived materialKey (resolved colour or texture identity, sidedness
 * already encoded) + span sidedness + authored-material binding.
 */
export function exportMaterialKey(
  materialKey: string,
  twoSided: boolean,
  binding: string,
): string {
  return `${materialKey}|${twoSided ? 'two-sided' : 'front'}|${binding}`
}

/** Per-build export material cache; never shared across builds. */
export interface ExportMaterialCache {
  getOrCreate(
    key: string,
    info: DerivedMaterialInfo,
    binding: string,
    textureFor: (textureId: string) => THREE.Texture | null,
    normal?: ExportNormalBinding | null,
  ): THREE.MeshBasicMaterial | THREE.MeshStandardMaterial
  /** Cache-created materials, in creation order (disposed once by `dispose`). */
  readonly materials: readonly (THREE.MeshBasicMaterial | THREE.MeshStandardMaterial)[]
  dispose(): void
}

/**
 * Create a fresh material cache for one export build. Equal keys return
 * the same THREE.Material instance across parts/meshes of that build;
 * `dispose` releases every cache-created material exactly once.
 *
 * Naming (B1): a bound surface (bucket binding, else the info's
 * recorded `materialId` — textured faces included) takes its authored
 * MaterialRecord name; anonymous surfaces keep the derived-key fallback
 * (`info.key`). Names are allocated build-wide in first-use order:
 * the first distinct cache key wanting a base name takes it plain,
 * later distinct keys colliding on the same base get `#2`, `#3`, …
 */
export function createExportMaterialCache(
  materials: readonly import('../editor/document').MaterialRecord[] = [],
): ExportMaterialCache {
  const byKey = new Map<string, THREE.MeshBasicMaterial | THREE.MeshStandardMaterial>()
  const owned: (THREE.MeshBasicMaterial | THREE.MeshStandardMaterial)[] = []
  const recordsById = new Map(materials.map((material) => [material.id, material]))
  const allocatedCounts = new Map<string, number>()
  const allocateName = (baseName: string): string => {
    const count = (allocatedCounts.get(baseName) ?? 0) + 1
    allocatedCounts.set(baseName, count)
    return count === 1 ? baseName : `${baseName}#${count}`
  }
  let disposed = false
  return {
    get materials(): readonly (THREE.MeshBasicMaterial | THREE.MeshStandardMaterial)[] {
      return owned
    },
    getOrCreate(key, info, binding, textureFor, normal?) {
      const existing = byKey.get(key)
      if (existing !== undefined) {
        return existing
      }
      const material = createExportMaterial(info, textureFor, normal ?? null)
      // Match the viewport per material: effective two-sided faces (explicit
      // flag or the legacy one-face card rule) stay visible from either side.
      if (info.twoSided) {
        material.side = THREE.DoubleSide
      }
      const boundId = binding.startsWith('material:')
        ? binding.slice('material:'.length)
        : info.materialId
      const authoredName =
        boundId !== null ? recordsById.get(boundId)?.name : undefined
      material.name = allocateName(authoredName ?? info.key)
      byKey.set(key, material)
      owned.push(material)
      return material
    },
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      for (const material of owned) {
        material.dispose()
      }
    },
  }
}

/**
 * Replace viewport lower-left UVs with the document's exact upper-left image
 * UVs. The triangle order and per-corner pairing are unchanged.
 */
function writeDocumentUvs(
  part: PartRecord,
  derived: DerivedPartGeometry,
): void {
  const facesById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const uv = derived.geometry.getAttribute('uv') as THREE.BufferAttribute

  derived.triangles.forEach((triangle, triangleIndex) => {
    if (triangle.imageUvs === null) {
      return
    }

    const face = facesById.get(triangle.faceId)
    if (face === undefined || face.textureId === null) {
      return
    }

    triangle.cornerIndices.forEach((corner, cornerIndex) => {
      const imageUv = face.uvs[corner]
      uv.setXY(triangleIndex * 3 + cornerIndex, imageUv.u, imageUv.v)
    })
  })

  uv.needsUpdate = true
}

interface CreatePartMeshOptions {
  /** Output node name; defaults to the editable part name. */
  name?: string
  /**
   * Use explicit TRS instead of the composed local matrix. The animated path
   * writes the document TRS on a carrier and the fixed pivot offset on the
   * mesh body.
   */
  pivotOffset?: Vec3
  /** Named materials for shared appearance resolution; omit for baseColor only. */
  materials?: readonly import('../editor/document').MaterialRecord[]
  /**
   * Per-build material cache (xrj.3). Builders pass one shared instance;
   * omitted means a throwaway per-mesh cache whose materials are tracked
   * in `resources` for disposal instead.
   */
  materialCache?: ExportMaterialCache
  /**
   * Per-build normal resolver (7t3.6). Builders pass one shared instance
   * so each page resolves once; omitted leaves every bucket flat.
   */
  normalResolver?: ExportNormalResolver
  /**
   * S5: when present the mesh is a `THREE.SkinnedMesh` bound to this
   * skeleton (per-mesh inverse binds live on the skeleton), the geometry
   * gains JOINTS_0/WEIGHTS_0 attributes in derived corner order, and the
   * mesh node matrix is identity — the bind transform rides the inverse
   * binds, never a second node transform.
   */
  skin?: {
    skeleton: THREE.Skeleton
    skinIndex: Uint16Array
    skinWeight: Float32Array
  }
}

interface ExportBucket {
  key: string
  info: DerivedMaterialInfo
  binding: string
  triangleIndices: number[]
  /** Resolved normal descriptor for this bucket, or null (flat/unlit). */
  normal: ExportNormalDescriptor | null
}

/**
 * Batch one part's spans into compatible buckets (E2/E4 single source):
 * bucket key = derived materialKey (resolved colour/texture, with
 * sidedness already encoded) + span sidedness + resolved named-material
 * binding. The derived key alone does not encode materialId, so distinct
 * bindings with equal colours stay separate surfaces; the viewport
 * derivation is untouched. Buckets keep first-use (span) order and each
 * bucket keeps its triangles in derivation order.
 */
function deriveExportBuckets(
  part: PartRecord,
  derived: DerivedPartGeometry,
  materials?: readonly import('../editor/document').MaterialRecord[],
  normals?: ExportNormalResolver,
): ExportBucket[] {
  const infoByKey = new Map(derived.materials.map((info) => [info.key, info]))
  const facesById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const bindingForSpan = (span: (typeof derived.faceSpans)[number]): string => {
    const face = facesById.get(span.faceId)
    if (face === undefined || face.textureId !== null) {
      return ''
    }
    const materialId = resolveBoundMaterialId(face, materials)
    return materialId !== null ? `material:${materialId}` : ''
  }

  const buckets: ExportBucket[] = []
  const bucketByKey = new Map<string, ExportBucket>()
  for (const span of derived.faceSpans) {
    const info = infoByKey.get(span.materialKey)
    if (info === undefined) {
      continue
    }
    const binding = bindingForSpan(span)
    // 7t3.6: the normal binding joins the bucket key so shared colour with
    // divergent relief (or divergent strength) stays a distinct material,
    // while the same resolved page + strength reuses one material.
    const normal = normals?.descriptorForInfo(info) ?? null
    const bucketKey = `${exportMaterialKey(span.materialKey, span.twoSided, binding)}|${exportNormalBindingKey(normal)}`
    let bucket = bucketByKey.get(bucketKey)
    if (bucket === undefined) {
      bucket = { key: bucketKey, info, binding, triangleIndices: [], normal }
      bucketByKey.set(bucketKey, bucket)
      buckets.push(bucket)
    }
    for (let triangle = span.start; triangle < span.start + span.count; triangle += 1) {
      bucket.triangleIndices.push(triangle)
    }
  }
  return buckets
}

/** Counts of the committed model-only GLB output (receipt-v1 fields). */
export interface ModelExportCounts {
  meshes: number
  primitives: number
  triangles: number
  materials: number
  /** Distinct glTF textures: colour pages + resolved normal pages. */
  textures: number
  /** Decoded bytes (w*h*4) over every distinct texture above. */
  textureBytes: number
  /** Distinct glTF images (one per texture in this exporter). */
  images: number
  /** Distinct resolved normal textures (lit, enabled, strength > 0). */
  normalTextures: number
  /** Distinct images backing the normal textures. */
  normalImages: number
  /** Decoded bytes (w*h*4) over the distinct normal textures. */
  normalTextureBytes: number
  /** Meshes emitting an explicit TANGENT accessor (any normal bucket). */
  tangentAccessors: number
  /** BufferViews backing the tangent accessors (one per accessor). */
  tangentBufferViews: number
  /**
   * Total model-only accessors: per mesh POSITION/NORMAL/TEXCOORD_0
   * (+ TANGENT when present), shared across its primitives, plus one
   * index accessor per primitive.
   */
  accessors: number
  /** Total bufferViews: one per accessor plus one per image. */
  bufferViews: number
  /**
   * Accessor bufferView bytes (as emitted, 4-byte padded) plus decoded
   * texture bytes (`textureBytes` convention). Encoded PNG lengths depend
   * on the canvas encoder and are deliberately not predicted.
   */
  bufferBytes: number
}

/**
 * Count the model-only export of `document` without building THREE
 * meshes/materials or encoding images/GLB: the same derivation and
 * bucketing `createPartMesh` uses, with xrj.3 cache-key material
 * identity plus the 7t3.6 normal binding. Mirrors decoded model-only GLB
 * exactly: a part emits a mesh only when it has at least one bucket (the
 * exporter skips group-less multi-material meshes), textures count only
 * referenced texture ids with a document record (colour and resolved
 * normal pages alike), and `textureBytes` sums unencoded
 * width*height*4 per used texture. Accessor/bufferView counts follow the
 * exporter's sharing (vertex attributes shared across a mesh's
 * primitives, one index accessor per primitive, one bufferView per
 * accessor and per image); `bufferBytes` sums the emitted accessor
 * bufferView lengths plus decoded texture bytes. Animation clips are
 * ignored, as in model-only mode. Read-only over the document.
 */
export function countModelExport(document: ProjectDocument): ModelExportCounts {
  const texturesById = new Map(document.textures.map((texture) => [texture.id, texture]))
  const normals = createExportNormalResolver(document)
  const materialKeys = new Set<string>()
  const usedTextureIds = new Set<string>()
  const usedNormalTextureIds = new Set<string>()
  let meshes = 0
  let primitives = 0
  let triangles = 0
  let tangentAccessors = 0
  let accessors = 0
  let geometryBufferBytes = 0
  const padded4 = (bytes: number): number => Math.ceil(bytes / 4) * 4

  for (const part of document.parts) {
    const derived = derivePartGeometry(part, document.materials)
    const buckets = deriveExportBuckets(part, derived, document.materials, normals)
    const vertexCount = derived.triangles.length * 3
    derived.geometry.dispose()
    if (buckets.length === 0) {
      continue
    }
    meshes += 1
    primitives += buckets.length
    const hasTangent = buckets.some((bucket) => bucket.normal !== null)
    if (hasTangent) {
      tangentAccessors += 1
    }
    // POSITION/NORMAL/TEXCOORD_0 float accessors shared by the mesh's
    // primitives, plus TANGENT (float VEC4) for normal-bearing meshes.
    accessors += 3 + (hasTangent ? 1 : 0) + buckets.length
    geometryBufferBytes += vertexCount * (12 + 12 + 8 + (hasTangent ? 16 : 0))
    // Index component width follows the non-indexed vertex count.
    const indexBytes = vertexCount - 1 >= 65535 ? 4 : 2
    for (const bucket of buckets) {
      triangles += bucket.triangleIndices.length
      materialKeys.add(bucket.key)
      geometryBufferBytes += padded4(bucket.triangleIndices.length * 3 * indexBytes)
      if (
        bucket.info.textureId !== null &&
        texturesById.has(bucket.info.textureId)
      ) {
        usedTextureIds.add(bucket.info.textureId)
      }
      if (bucket.normal !== null) {
        usedNormalTextureIds.add(bucket.normal.textureId)
      }
    }
  }

  let textureBytes = 0
  for (const textureId of usedTextureIds) {
    const record = texturesById.get(textureId)!
    textureBytes += record.width * record.height * 4
  }
  let normalTextureBytes = 0
  for (const textureId of usedNormalTextureIds) {
    const record = texturesById.get(textureId)!
    normalTextureBytes += record.width * record.height * 4
  }
  // Colour and normal pages are distinct exporter textures even when they
  // share one paint-page record, so both sets count toward images.
  const images = usedTextureIds.size + usedNormalTextureIds.size

  return {
    meshes,
    primitives,
    triangles,
    materials: materialKeys.size,
    textures: images,
    textureBytes: textureBytes + normalTextureBytes,
    images,
    normalTextures: usedNormalTextureIds.size,
    normalImages: usedNormalTextureIds.size,
    normalTextureBytes,
    tangentAccessors,
    tangentBufferViews: tangentAccessors,
    accessors,
    bufferViews: accessors + images,
    bufferBytes: geometryBufferBytes + textureBytes + normalTextureBytes,
  }
}

function createPartMesh(
  part: PartRecord,
  textureFor: (textureId: string) => THREE.Texture | null,
  resources: {
    geometries: THREE.BufferGeometry[]
    materials: THREE.Material[]
  },
  options: CreatePartMeshOptions = {},
): THREE.Mesh {
  const derived = derivePartGeometry(part, options.materials)
  // The geometric-normal attribute is a viewport-only dither/plane input;
  // GLB carries just the lighting corner normals in `normal`.
  derived.geometry.deleteAttribute('geometricNormal')
  writeDocumentUvs(part, derived)

  // One index buffer holds bucket-contiguous ranges; GLTFExporter emits
  // one primitive per group.
  const buckets = deriveExportBuckets(
    part,
    derived,
    options.materials,
    options.normalResolver,
  )

  // 7t3.6: meshes with any normal-bearing bucket carry an explicit
  // TANGENT attribute — the UV-gradient basis over the exported document
  // UVs (shared with the viewport derivative basis), handedness in `w`.
  if (buckets.some((bucket) => bucket.normal !== null)) {
    const position = derived.geometry.getAttribute('position')
    const normal = derived.geometry.getAttribute('normal')
    const uv = derived.geometry.getAttribute('uv')
    derived.geometry.setAttribute(
      'tangent',
      new THREE.Float32BufferAttribute(
        computeExportTangents(
          position.array as ArrayLike<number>,
          normal.array as ArrayLike<number>,
          uv.array as ArrayLike<number>,
          position.count,
        ),
        4,
      ),
    )
  }

  // xrj.3: resolve bucket materials through the per-build cache so equal
  // keys share one THREE.Material (→ one GLTF material) across parts.
  const cacheOwned = options.materialCache !== undefined
  const materialCache =
    options.materialCache ?? createExportMaterialCache(options.materials ?? [])
  const materials: THREE.Material[] = []
  if (buckets.length === 0) {
    materials.push(new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 }))
  } else {
    const indices: number[] = []
    buckets.forEach((bucket, bucketIndex) => {
      const normalTexture =
        bucket.normal === null
          ? null
          : options.normalResolver?.textureFor(bucket.normal.textureId)
      materials.push(
        materialCache.getOrCreate(
          bucket.key,
          bucket.info,
          bucket.binding,
          textureFor,
          normalTexture == null || bucket.normal === null
            ? null
            : { texture: normalTexture, strength: bucket.normal.strength },
        ),
      )

      const start = indices.length
      for (const triangle of bucket.triangleIndices) {
        indices.push(triangle * 3, triangle * 3 + 1, triangle * 3 + 2)
      }
      derived.geometry.addGroup(start, indices.length - start, bucketIndex)
    })
    derived.geometry.setIndex(indices)
  }

  if (options.skin !== undefined) {
    const positionCount = (derived.geometry.getAttribute('position') as THREE.BufferAttribute).count
    if (
      options.skin.skinIndex.length !== positionCount * 4 ||
      options.skin.skinWeight.length !== positionCount * 4
    ) {
      throw new SharedRigExportError(
        'skinned-export-unsupported',
        `Part "${part.id}" skin attribute length does not match its derived corner count (${positionCount})`,
      )
    }
    derived.geometry.setAttribute(
      'skinIndex',
      new THREE.BufferAttribute(options.skin.skinIndex, 4),
    )
    derived.geometry.setAttribute(
      'skinWeight',
      new THREE.BufferAttribute(options.skin.skinWeight, 4),
    )
  }

  const mesh =
    options.skin === undefined
      ? new THREE.Mesh(derived.geometry, materials)
      : new THREE.SkinnedMesh(derived.geometry, materials)
  if (options.skin !== undefined && mesh instanceof THREE.SkinnedMesh) {
    // Identity bind matrix: exported inverse binds are
    // skeleton.boneInverses · bindMatrix = boneInverses verbatim.
    mesh.bind(options.skin.skeleton, new THREE.Matrix4())
  }
  mesh.name = options.name ?? part.name
  // B3: GLTFExporter serializes object.userData verbatim as node extras.
  if (part.extras !== undefined) {
    mesh.userData = cloneJsonRecord(part.extras)
  }

  if (options.skin !== undefined) {
    // S5: part-local geometry + inverse binds carry the rest placement;
    // an identity mesh node avoids a double transform in engines.
    mesh.matrixAutoUpdate = false
    mesh.matrix.identity()
  } else if (options.pivotOffset === undefined) {
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(createNodeLocalMatrix(part))
  } else {
    mesh.position.set(
      -options.pivotOffset.x,
      -options.pivotOffset.y,
      -options.pivotOffset.z,
    )
    mesh.updateMatrix()
  }

  resources.geometries.push(derived.geometry)
  // Cache-owned materials are disposed once via the cache; only the empty-
  // bucket fallback (and throwaway-cache materials) ride `resources`.
  if (buckets.length === 0 || !cacheOwned) {
    resources.materials.push(...materials)
  }
  return mesh
}

function createGroupObject(group: GroupRecord): THREE.Group {
  const object = new THREE.Group()
  object.name = group.name
  object.matrixAutoUpdate = false
  object.matrix.copy(createNodeLocalMatrix(group))
  if (group.extras !== undefined) {
    object.userData = cloneJsonRecord(group.extras)
  }
  return object
}

/**
 * Build the asset-only scene. Call `dispose` once the export has completed.
 */
export interface CreateExportSceneOptions {
  /** O1 opt-in rigid consolidation projection (default off, byte-identical). */
  consolidateRigidGeometry?: boolean | ConsolidateRigidGeometryOptions
}

function maybeConsolidateRigid(
  document: ProjectDocument,
  option: CreateExportSceneOptions['consolidateRigidGeometry'],
): ProjectDocument {
  if (option === undefined || option === false) return document
  const options = option === true ? {} : option
  return consolidateRigidGeometry(document, options).document
}

export function createExportScene(
  document: ProjectDocument,
  options: CreateExportSceneOptions = {},
): ExportScene {
  document = maybeConsolidateRigid(document, options.consolidateRigidGeometry)
  if (document.sharedRig !== undefined) {
    // A declared rig always builds through the shared carrier subtree so
    // model-only exports expose the same stable control paths as the
    // bundled and library exports. Incompatible rigs throw here.
    return createSharedRigExportScene(document, [], { includeMeshes: true })
  }

  const scene = new THREE.Scene()
  scene.name = document.name

  const resources = {
    geometries: [] as THREE.BufferGeometry[],
    materials: [] as THREE.Material[],
    textures: [] as THREE.DataTexture[],
  }
  const materialCache = createExportMaterialCache(document.materials ?? [])
  const normalResolver = createExportNormalResolver(document)
  const texturesById = new Map<string, THREE.DataTexture>()

  const textureFor = (textureId: string): THREE.Texture | null => {
    const existing = texturesById.get(textureId)
    if (existing !== undefined) {
      return existing
    }

    const record = document.textures.find(
      (texture) => texture.id === textureId,
    )
    if (record === undefined) {
      return null
    }

    const texture = createExportTexture(record)
    texturesById.set(textureId, texture)
    resources.textures.push(texture)
    return texture
  }

  const groupObjects = new Map<string, THREE.Group>()
  for (const group of document.groups) {
    groupObjects.set(group.id, createGroupObject(group))
  }

  const partObjects = new Map<string, THREE.Mesh>()
  for (const part of document.parts) {
    partObjects.set(
      part.id,
      createPartMesh(part, textureFor, resources, {
        materials: document.materials,
        materialCache,
        normalResolver,
      }),
    )
  }

  for (const group of document.groups) {
    const object = groupObjects.get(group.id)!
    const parent =
      group.parentGroupId === null
        ? null
        : groupObjects.get(group.parentGroupId) ?? null
    if (parent === null) {
      scene.add(object)
    } else {
      parent.add(object)
    }
  }

  for (const part of document.parts) {
    const object = partObjects.get(part.id)!
    const parent =
      part.parentGroupId === null
        ? null
        : groupObjects.get(part.parentGroupId) ?? null
    if (parent === null) {
      scene.add(object)
    } else {
      parent.add(object)
    }
  }

  scene.updateMatrixWorld(true)

  let disposed = false
  return {
    scene,
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      for (const geometry of resources.geometries) {
        geometry.dispose()
      }
      for (const material of resources.materials) {
        material.dispose()
      }
      materialCache.dispose()
      normalResolver.dispose()
      for (const texture of resources.textures) {
        texture.dispose()
      }
    },
  }
}

/**
 * Inject `asset.extras` into a serialized GLB (B3 seam): GLTFExporter has
 * no asset-extras option (scene userData lands on `scenes[0].extras`), so
 * the JSON chunk is rewritten with the cloned contract record merged
 * under `asset.extras`. BIN chunk bytes are preserved verbatim.
 */
/** Rewrite a GLB JSON chunk in place semantically, preserving BIN bytes verbatim. */
function rewriteGlbJsonChunk(
  buffer: ArrayBuffer,
  context: string,
  mutate: (json: Record<string, unknown>) => void,
): ArrayBuffer {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  if (
    bytes.byteLength < 20 ||
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2
  ) {
    throw new Error(`${context} expects a binary glTF 2.0 buffer`)
  }
  const jsonLength = view.getUint32(12, true)
  if (view.getUint32(16, true) !== 0x4e4f534a) {
    throw new Error(`${context} expects a JSON first chunk`)
  }
  const json = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).replace(/\0+$/u, ''),
  ) as Record<string, unknown>
  mutate(json)

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const paddedLength = Math.ceil(jsonBytes.byteLength / 4) * 4
  const binOffset = 20 + jsonLength
  const binBytes =
    bytes.byteLength > binOffset + 8
      ? bytes.subarray(binOffset + 8, binOffset + 8 + view.getUint32(binOffset, true))
      : new Uint8Array(0)
  const binPaddedLength = binBytes.byteLength > 0 ? Math.ceil(binBytes.byteLength / 4) * 4 : 0
  const hadBinChunk = bytes.byteLength >= binOffset + 8

  const out = new Uint8Array(12 + 8 + paddedLength + (hadBinChunk ? 8 + binPaddedLength : 0))
  const outView = new DataView(out.buffer)
  outView.setUint32(0, 0x46546c67, true)
  outView.setUint32(4, 2, true)
  outView.setUint32(8, out.byteLength, true)
  outView.setUint32(12, paddedLength, true)
  outView.setUint32(16, 0x4e4f534a, true)
  out.set(jsonBytes, 20)
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + paddedLength)
  if (hadBinChunk) {
    const binHeader = 20 + paddedLength
    outView.setUint32(binHeader, binPaddedLength, true)
    outView.setUint32(binHeader + 4, 0x004e4942, true)
    out.set(binBytes, binHeader + 8)
  }
  return out.buffer as ArrayBuffer
}

export function injectGlbAssetExtras(
  buffer: ArrayBuffer,
  extras: JsonRecord,
): ArrayBuffer {
  return rewriteGlbJsonChunk(buffer, 'GLB asset extras injection', (json) => {
    const asset = (json.asset ?? {}) as Record<string, unknown>
    json.asset = { ...asset, extras: cloneJsonRecord(extras) }
  })
}

/**
 * Name exported images after their textures: GLTFExporter copies the
 * THREE texture `name` onto the glTF texture definition but never onto
 * the image, so imported sheets (whose source name is the authored
 * sheet name) would export unnamed images. Propagates each named
 * texture's name to its source image; slot pages keep record-id texture
 * names and gain the same image name, matching their texture name.
 */
export function applyGlbImageNames(buffer: ArrayBuffer): ArrayBuffer {
  return rewriteGlbJsonChunk(buffer, 'GLB texture image naming', (json) => {
    const images = json.images as Array<Record<string, unknown>> | undefined
    const textures = json.textures as Array<Record<string, unknown>> | undefined
    if (!Array.isArray(images) || !Array.isArray(textures)) {
      return
    }
    for (const texture of textures) {
      const source = texture.source
      const name = texture.name
      if (
        typeof name === 'string' &&
        name !== '' &&
        Number.isSafeInteger(source) &&
        images[source as number] !== undefined
      ) {
        images[source as number].name = name
      }
    }
  })
}

export interface SkeletalLibrarySkinDeclaration {
  joints: readonly THREE.Object3D[]
  inverseBindMatrices: readonly THREE.Matrix4[]
  name: string
}

async function serializeBuiltScene(
  built: ExportScene,
  animations: readonly THREE.AnimationClip[] = [],
  sceneOptions: {
    trs?: boolean
    assetExtras?: JsonRecord
    /** S6: append a mesh-free skin declaration after normal write (S0). */
    skeletalLibrarySkin?: SkeletalLibrarySkinDeclaration
  } = {},
): Promise<ArrayBuffer> {
  try {
    const options: Record<string, unknown> = { binary: true }
    if (sceneOptions.trs === true) {
      // Shared rig scenes always write carrier TRS (never composed
      // matrices) so control rest transforms look identical in the
      // model-only export, where the exporter would otherwise fall back
      // to matrix nodes because no animations are attached.
      options.trs = true
    }
    if (animations.length > 0) {
      options.animations = animations
    }
    const exporter = new GLTFExporter()
    if (sceneOptions.skeletalLibrarySkin !== undefined) {
      const declaration = sceneOptions.skeletalLibrarySkin
      exporter.register((writer) => ({
        afterParse() {
          const w = writer as unknown as {
            json: Record<string, any>
            nodeMap: Map<unknown, number>
            processAccessor: (attribute: THREE.BufferAttribute) => number
          }
          const jointIndices = declaration.joints.map((joint) => {
            const index = w.nodeMap.get(joint)
            if (index === undefined) {
              throw new SharedRigExportError(
                'skinned-export-unsupported',
                `Skeletal library skin declaration: joint "${joint.name}" was not written as a glTF node`,
              )
            }
            return index
          })
          const flat = new Float32Array(
            declaration.inverseBindMatrices.flatMap((m) => Array.from(m.elements)),
          )
          w.json.skins = [
            ...(w.json.skins ?? []),
            {
              inverseBindMatrices: w.processAccessor(new THREE.BufferAttribute(flat, 16)),
              joints: jointIndices,
              skeleton: jointIndices[0],
              name: declaration.name,
            },
          ]
        },
      }))
    }
    const result: unknown = await exporter.parseAsync(built.scene, options)
    if (!(result instanceof ArrayBuffer)) {
      throw new Error('GLB export did not produce a binary ArrayBuffer')
    }
    const named = applyGlbImageNames(result)
    return sceneOptions.assetExtras === undefined
      ? named
      : injectGlbAssetExtras(named, sceneOptions.assetExtras)
  } finally {
    built.dispose()
  }
}

/**
 * Rigid consolidation projects geometry and cannot combine with the
 * skeletal export (which carries per-vertex skin attributes). Every
 * export wrapper must enforce this before projecting — clearing the
 * option for an inner call would otherwise silently bypass the gate.
 */
function assertSkeletalConsolidationAllowed(
  profile: string | undefined,
  consolidateRigidGeometry: ExportProjectGlbOptions['consolidateRigidGeometry'],
): void {
  if (
    profile === 'skeletal' &&
    consolidateRigidGeometry !== undefined &&
    consolidateRigidGeometry !== false
  ) {
    throw new SharedRigExportError(
      'skinned-export-unsupported',
      'Rigid geometry consolidation cannot be combined with the skeletal export; export without consolidation or use the rigid profile',
    )
  }
}

/**
 * Export the project as one self-contained binary glTF asset in one of three
 * modes (see {@link ExportProjectGlbOptions}):
 *
 * - `model-with-animations` (default): rest model plus every nonempty
 *   committed clip. This is the pre-rig behavior, unchanged for projects
 *   without a Shared Rig declaration.
 * - `model-only`: rest model and no clips. With a Shared Rig the control
 *   hierarchy is built exactly as in the bundled export.
 * - `animation-library`: declared pivot hierarchy plus the selected
 *   eligible clips, with no meshes, materials or textures.
 *
 * A project with a Shared Rig builds its registered controls through one
 * shared subtree builder in every mode (and blocks all three while the
 * declaration is incompatible with the live hierarchy). The returned buffer
 * is a complete `.glb` and contains no editor-only scene objects or
 * timeline preview state.
 */
export async function exportProjectGlb(
  document: ProjectDocument,
  options: ExportProjectGlbOptions = {},
): Promise<ArrayBuffer> {
  const mode = options.mode ?? 'model-with-animations'
  if (!GLB_EXPORT_MODES.has(mode)) {
    throw new SharedRigExportError(
      'invalid-export-mode',
      `Unknown GLB export mode "${String(mode)}" · expected "model-with-animations", "model-only" or "animation-library"`,
    )
  }
  if (mode !== 'animation-library' && options.clipIds !== undefined) {
    throw new SharedRigExportError(
      'invalid-clip-selection',
      'clipIds may only be supplied for animation-library exports',
    )
  }

  const profile = options.profile ?? 'rigid'
  if (!GLB_EXPORT_PROFILES.has(profile)) {
    throw new SharedRigExportError(
      'invalid-export-mode',
      `Unknown GLB export profile "${String(profile)}" · expected "rigid" or "skeletal"`,
    )
  }
  if (profile === 'skeletal') {
    // S5 bundled/model-only + S6 mesh-free skin-declared animation
    // library (Godot 4.7.2 animation_library profile). Rigid
    // consolidation (which projects geometry) cannot combine with skins.
    assertSkeletalConsolidationAllowed(profile, options.consolidateRigidGeometry)
    if (mode === 'animation-library') {
      if (!isSkeletalSharedRig(document.sharedRig)) {
        throw new SharedRigExportError(
          'skinned-export-unsupported',
          document.sharedRig !== undefined
            ? `Mixed export profiles refused: this document declares a rigid (rigid-v1) Shared Rig "${document.sharedRig.exportNamespace}"; a skeletal animation library requires a skin-v1 rig — export the legacy rigid library with profile "rigid" or convert the rig to skin-v1`
            : 'Mixed export profiles refused: a skeletal animation library requires a skin-v1 Shared Rig; this document declares none — export the legacy rigid library with profile "rigid" or capture a skin-v1 rig',
        )
      }
      const selected = validateAnimationLibraryClipSelection(document, options.clipIds)
      const selectedIds = new Set(selected.map((clip) => clip.id))
      // Direct part keys and other non-joint targets are already refused
      // by library eligibility (targets must be registered controls);
      // planSkeletalExport additionally refuses skinned-part tracks.
      const clips = createAnimatedClips(document, { clipIds: selectedIds })
      const plan = planSkeletalExport(document)
      const built = createSkeletalLibraryScene(document, clips, plan)
      const buffer = await serializeBuiltScene(built, built.animations, {
        trs: true,
        assetExtras: propertyLaneLibraryExtras(document),
        skeletalLibrarySkin: {
          joints: plan.joints.map((j) => built.bonesByBinding.get(j.bindingName)!),
          inverseBindMatrices: familyInverseBindMatrices(plan.joints),
          name: skeletalLibrarySkinName(plan.definition.exportNamespace),
        },
      })
      // Final-byte gate: the exact bytes must keep the skin declaration,
      // canonical rests/binds, joint channels and zero geometry.
      const validation = validateSkeletalLibraryBytes(
        buffer,
        skeletalLibraryExpectation(plan, built.animations.map((clip) => clip.name), clips),
      )
      if (!validation.ok) {
        throw new SharedRigExportError(
          'skinned-export-unsupported',
          `Skeletal animation-library export failed final-byte validation: ${validation.issues.join('; ')}`,
        )
      }
      return buffer
    }
    const clips = mode === 'model-only' ? [] : createAnimatedClips(document)
    const built = createSkeletalExportScene(document, clips)
    return serializeBuiltScene(built, built.animations, {
      trs: true,
      assetExtras: glbAssetExtrasForDocument(document),
    })
  }

  // S6 mixed-profile refusal: a legacy rigid library cannot drive a
  // skeletal (skin-v1) model and vice versa. Rigid libraries stay
  // available for rigid-v1 documents (unchanged bytes).
  if (
    mode === 'animation-library' &&
    (isSkeletalSharedRig(document.sharedRig) || nativeSkinRecords(document).length > 0)
  ) {
    throw new SharedRigExportError(
      'skinned-export-unsupported',
      'Mixed export profiles refused: this document is skeletal (skin-v1); the rigid animation-library profile would drop the skin declaration and Godot could not resolve its tracks — export the skeletal library with profile "skeletal" (mesh-free skin-declared, Godot 4.7.2 animation_library) or export the bundled skeletal model',
    )
  }

  // S3: the static/rigid serializer has no skin attributes, so exporting a
  // skinned document here would silently serialize weighted geometry as
  // static. Refuse explicitly until the skin-aware (skeletal) exporter lands.
  // The animation-library mode carries no meshes, so skins are not dropped.
  if (mode !== 'animation-library') {
    assertNoSkinnedStaticExport(document)
  }

  if (mode === 'animation-library') {
    return exportProjectGlbAnimationLibrary(document, options.clipIds)
  }

  // O1: opt-in projection on a clone; the caller's document (and therefore
  // the default-off bytes) is untouched. Keyed/protected parts are never
  // merged away, so clip resolution below sees the same carriers.
  document = maybeConsolidateRigid(document, options.consolidateRigidGeometry)

  if (mode === 'model-only') {
    if (document.sharedRig !== undefined) {
      const built = createSharedRigExportScene(document, [], {
        includeMeshes: true,
      })
      return serializeBuiltScene(built, [], {
        trs: true,
        assetExtras: glbAssetExtrasForDocument(document),
      })
    }
    return serializeBuiltScene(createExportScene(document), [], {
      assetExtras: glbAssetExtrasForDocument(document),
    })
  }

  // model-with-animations
  if (document.sharedRig !== undefined) {
    // Rig compatibility is checked before resolving clips so a stale rig
    // reports its affected control instead of a downstream resolution
    // failure against a node the layout no longer contains.
    assertSharedRigCompatible(document)
  }
  const clips = createAnimatedClips(document)
  if (document.sharedRig !== undefined) {
    // Even with no local clips the rig subtree must use the stable carrier
    // paths so a variant can play library clips against it.
    const built = createSharedRigExportScene(document, clips, {
      includeMeshes: true,
    })
    return serializeBuiltScene(built, built.animations, {
      trs: true,
      assetExtras: glbAssetExtrasForDocument(document),
    })
  }
  if (clips.length > 0) {
    return exportProjectGlbAnimated(document, clips)
  }

  return serializeBuiltScene(createExportScene(document), [], {
    assetExtras: glbAssetExtrasForDocument(document),
  })
}

/** Model-only wrapper: rest model, no clips, stable shared paths if declared. */
export async function exportProjectGlbModelOnly(
  document: ProjectDocument,
  options: Omit<ExportProjectGlbOptions, 'mode'> = {},
): Promise<ArrayBuffer> {
  return exportProjectGlb(document, { ...options, mode: 'model-only' })
}

export interface ConsolidationExportReport {
  /** Consolidated GLB bytes (empty array when consolidation was off). */
  buffer: ArrayBuffer
  /** Pure projection report; null when consolidation was not requested. */
  consolidation: RigidConsolidationResult | null
  /** Decoded before/after comparison; null when consolidation was off. */
  comparison: DecodedGlbComparison | null
}

/**
 * Export with the O1 opt-in consolidation and a decoded measurement
 * report: the projection (`consolidateRigidGeometry`) plus a world-space
 * comparison of the decoded consolidated GLB against the decoded legacy
 * GLB (triangles, winding, UVs, material bindings, bounds, counts).
 * With `consolidateRigidGeometry` unset/false this is exactly
 * {@link exportProjectGlb} with null report fields.
 */
export async function exportProjectGlbWithConsolidationReport(
  document: ProjectDocument,
  options: ExportProjectGlbOptions = {},
): Promise<ConsolidationExportReport> {
  assertSkeletalConsolidationAllowed(options.profile, options.consolidateRigidGeometry)
  const mode = options.mode ?? 'model-with-animations'
  const requested = options.consolidateRigidGeometry
  if (
    requested === undefined ||
    requested === false ||
    mode === 'animation-library'
  ) {
    const buffer = await exportProjectGlb(document, options)
    return { buffer, consolidation: null, comparison: null }
  }
  // Thread the caller's structured protection options through the planner
  // and export the projected document it returns, so the report can never
  // diverge from the bytes that were actually written.
  const consolidationOptions: ConsolidateRigidGeometryOptions =
    requested === true ? {} : requested
  const consolidation = consolidateRigidGeometry(document, consolidationOptions)
  const buffer = await exportProjectGlb(consolidation.document, {
    ...options,
    consolidateRigidGeometry: false,
  })
  const before = await exportProjectGlb(document, { ...options, consolidateRigidGeometry: false })
  return {
    buffer,
    consolidation,
    comparison: compareDecodedGlbGeometry(before, buffer),
  }
}

/**
 * Animation-library wrapper: the declared pivot hierarchy and the selected
 * clips only. `clipIds` are stored clip ids; selection is validated
 * strictly (see `validateAnimationLibraryClipSelection`).
 */
export async function exportProjectGlbAnimationLibrary(
  document: ProjectDocument,
  clipIds: readonly string[] | undefined,
): Promise<ArrayBuffer> {
  // Profile-correct delegation: this legacy wrapper must never emit a
  // rigid library for a skeletal (skin-v1/skinned) document — that
  // would drop the skin declaration (mixed-profile drift). Skeletal
  // documents go through the gated skeletal library path.
  if (isSkeletalSharedRig(document.sharedRig) || nativeSkinRecords(document).length > 0) {
    return exportProjectGlb(document, {
      profile: 'skeletal',
      mode: 'animation-library',
      ...(clipIds !== undefined ? { clipIds } : {}),
    })
  }
  const selected = validateAnimationLibraryClipSelection(document, clipIds)
  const clips = createAnimatedClips(document, {
    clipIds: new Set(selected.map((clip) => clip.id)),
  })
  const built = createSharedRigExportScene(document, clips, {
    includeMeshes: false,
  })
  return serializeBuiltScene(built, built.animations, {
    trs: true,
    assetExtras: propertyLaneLibraryExtras(document),
  })
}

/**
 * Animation-library extras (M03 repair): libraries serialize pose tracks
 * only, so authored property lanes would drop silently. Inject only the
 * computed `animationPropertyLimitations` lines (never authored/lighting
 * extras, preserving lane-less library bytes exactly) so exported library
 * bytes state the loss like the primary paths do.
 */
function propertyLaneLibraryExtras(
  document: ProjectDocument,
): { animationPropertyLimitations: JsonRecord['animationPropertyLimitations'] } | undefined {
  const extras = glbAssetExtrasForDocument(document)
  if (extras === undefined || !('animationPropertyLimitations' in extras)) {
    return undefined
  }
  return { animationPropertyLimitations: extras.animationPropertyLimitations }
}

function normalizeQuaternion(value: Quaternion): THREE.Quaternion {
  const quaternion = new THREE.Quaternion(
    value.x,
    value.y,
    value.z,
    value.w,
  )
  if (!Number.isFinite(quaternion.lengthSq()) || quaternion.lengthSq() === 0) {
    throw new Error('Animated key has an invalid quaternion')
  }
  return quaternion.normalize()
}

function createAnimationClip(
  clip: AnimatedClip,
  carriers: ReadonlyMap<string, THREE.Object3D>,
): THREE.AnimationClip {
  if (clip.name.trim().length === 0) {
    throw new Error('Animated clips must have non-empty names')
  }
  if (clip.tracks.length === 0) {
    throw new Error(`Animation clip "${clip.name}" has no tracks`)
  }

  const seenNodeIds = new Set<string>()
  const tracks: THREE.KeyframeTrack[] = []
  let duration = 0

  for (const nodeTrack of clip.tracks) {
    if (seenNodeIds.has(nodeTrack.nodeId)) {
      throw new Error(
        `Animation clip "${clip.name}" repeats node "${nodeTrack.nodeId}"`,
      )
    }
    seenNodeIds.add(nodeTrack.nodeId)

    const carrier = carriers.get(nodeTrack.nodeId)
    if (carrier === undefined) {
      throw new Error(
        `Animation clip "${clip.name}" targets unknown node "${nodeTrack.nodeId}"`,
      )
    }
    if (nodeTrack.keys.length === 0) {
      throw new Error(
        `Animation clip "${clip.name}" has an empty track for "${nodeTrack.nodeId}"`,
      )
    }

    const times = new Float32Array(nodeTrack.keys.length)
    const positions = new Float32Array(nodeTrack.keys.length * 3)
    const rotations = new Float32Array(nodeTrack.keys.length * 4)
    // Emit a scale channel only when an authored key supplies scale. Legacy
    // clips keep their position/rotation track set and rest carrier scale.
    const usesScale = nodeTrack.keys.some((key) => key.scale !== undefined)
    const scales = usesScale
      ? new Float32Array(nodeTrack.keys.length * 3)
      : null
    let previousQuaternion: THREE.Quaternion | null = null

    nodeTrack.keys.forEach((key, index) => {
      if (!Number.isFinite(key.time)) {
        throw new Error(
          `Animation clip "${clip.name}" has a non-finite key time`,
        )
      }

      const time = Math.fround(key.time)
      if (index > 0 && !(time > times[index - 1])) {
        throw new Error(
          `Animation clip "${clip.name}" key times must strictly increase after Float32 conversion`,
        )
      }
      times[index] = time

      const position = [key.position.x, key.position.y, key.position.z]
      if (!position.every(Number.isFinite)) {
        throw new Error(
          `Animation clip "${clip.name}" has a non-finite position`,
        )
      }
      positions.set(position, index * 3)

      const quaternion = normalizeQuaternion(key.rotation)
      if (previousQuaternion !== null && previousQuaternion.dot(quaternion) < 0) {
        quaternion.set(-quaternion.x, -quaternion.y, -quaternion.z, -quaternion.w)
      }
      previousQuaternion = quaternion
      rotations.set(
        [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
        index * 4,
      )

      if (scales !== null) {
        // A key inside a scale track must still define scale, either authored
        // or filled from the resolved rest scale by the document bridge.
        const scale = key.scale ?? {
          x: carrier.scale.x,
          y: carrier.scale.y,
          z: carrier.scale.z,
        }
        const values = [scale.x, scale.y, scale.z]
        if (!values.every(Number.isFinite)) {
          throw new Error(
            `Animation clip "${clip.name}" has a non-finite scale`,
          )
        }
        scales.set(values, index * 3)
      }
    })

    duration = Math.max(duration, times[times.length - 1])
    tracks.push(
      new THREE.VectorKeyframeTrack(
        `${carrier.uuid}.position`,
        times,
        positions,
      ),
      new THREE.QuaternionKeyframeTrack(
        `${carrier.uuid}.quaternion`,
        times,
        rotations,
      ),
    )
    if (scales !== null) {
      tracks.push(
        new THREE.VectorKeyframeTrack(
          `${carrier.uuid}.scale`,
          times,
          scales,
        ),
      )
    }
  }

  return new THREE.AnimationClip(clip.name, duration, tracks)
}

function configureCarrier(
  carrier: THREE.Object3D,
  node: Pick<GroupRecord | PartRecord, 'position' | 'rotation' | 'scale'>,
  name: string,
): void {
  carrier.name = name
  carrier.position.set(node.position.x, node.position.y, node.position.z)
  carrier.quaternion.copy(normalizeQuaternion(node.rotation))
  carrier.scale.set(node.scale.x, node.scale.y, node.scale.z)
  carrier.updateMatrix()
}

function buildAnimationClips(
  clips: readonly AnimatedClip[],
  carriers: ReadonlyMap<string, THREE.Object3D>,
): THREE.AnimationClip[] {
  const clipNames = new Set<string>()
  return clips.map((clip) => {
    if (clipNames.has(clip.name)) {
      throw new Error(`Animation clip name "${clip.name}" is not unique`)
    }
    clipNames.add(clip.name)
    return createAnimationClip(clip, carriers)
  })
}

function makeDispose(
  resources: {
    geometries: THREE.BufferGeometry[]
    materials: THREE.Material[]
    textures: THREE.DataTexture[]
  },
  materialCache?: ExportMaterialCache,
  normalResolver?: ExportNormalResolver,
): () => void {
  let disposed = false
  return (): void => {
    if (disposed) {
      return
    }
    disposed = true
    for (const geometry of resources.geometries) {
      geometry.dispose()
    }
    for (const material of resources.materials) {
      material.dispose()
    }
    materialCache?.dispose()
    normalResolver?.dispose()
    for (const texture of resources.textures) {
      texture.dispose()
    }
  }
}

/**
 * Build an animated asset scene with one pivot carrier and one fixed-offset
 * contents node per document node. Every node carries TRS so `GLTFExporter`
 * can target carriers with resolved seconds-based tracks while unkeyed nodes
 * keep their rest transforms.
 *
 * Projects declaring a Shared Rig delegate to the shared rig subtree
 * builder, so registered controls keep their stable pivot/contents names
 * and recorded rest transforms in this low-level path too.
 */
export function createAnimatedExportScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[],
  options: CreateExportSceneOptions = {},
): AnimatedExportScene {
  document = maybeConsolidateRigid(document, options.consolidateRigidGeometry)
  if (document.sharedRig !== undefined) {
    return createSharedRigExportScene(document, clips, { includeMeshes: true })
  }
  const scene = new THREE.Scene()
  scene.name = document.name

  const resources = {
    geometries: [] as THREE.BufferGeometry[],
    materials: [] as THREE.Material[],
    textures: [] as THREE.DataTexture[],
  }
  const materialCache = createExportMaterialCache(document.materials ?? [])
  const normalResolver = createExportNormalResolver(document)
  const texturesById = new Map<string, THREE.DataTexture>()

  const textureFor = (textureId: string): THREE.Texture | null => {
    const existing = texturesById.get(textureId)
    if (existing !== undefined) {
      return existing
    }

    const record = document.textures.find(
      (texture) => texture.id === textureId,
    )
    if (record === undefined) {
      return null
    }

    const texture = createExportTexture(record)
    texturesById.set(textureId, texture)
    resources.textures.push(texture)
    return texture
  }

  const allocateName = createRuntimeNameAllocator('Node')
  const outputNames = new Map<string, { carrier: string; body: string }>()
  for (const node of [...document.groups, ...document.parts]) {
    const base = sanitizeRuntimeName(node.name, 'Node')
    outputNames.set(node.id, {
      carrier: allocateName(base),
      body: allocateName(`${base} body`),
    })
  }

  const carriers = new Map<string, THREE.Object3D>()
  const bodies = new Map<string, THREE.Object3D>()

  for (const group of document.groups) {
    const names = outputNames.get(group.id)!
    const carrier = new THREE.Group()
    configureCarrier(carrier, group, names.carrier)
    if (group.extras !== undefined) {
      carrier.userData = cloneJsonRecord(group.extras)
    }

    const body = new THREE.Group()
    body.name = names.body
    body.position.set(-group.pivot.x, -group.pivot.y, -group.pivot.z)
    body.updateMatrix()
    carrier.add(body)

    carriers.set(group.id, carrier)
    bodies.set(group.id, body)
  }

  for (const part of document.parts) {
    const names = outputNames.get(part.id)!
    const carrier = new THREE.Group()
    configureCarrier(carrier, part, names.carrier)

    const body = createPartMesh(part, textureFor, resources, {
      name: names.body,
      pivotOffset: part.pivot,
      materials: document.materials,
      materialCache,
      normalResolver,
    })
    carrier.add(body)

    carriers.set(part.id, carrier)
    bodies.set(part.id, body)
  }

  for (const group of document.groups) {
    const carrier = carriers.get(group.id)!
    const parentBody =
      group.parentGroupId === null
        ? null
        : bodies.get(group.parentGroupId) ?? null
    if (parentBody === null) {
      scene.add(carrier)
    } else {
      parentBody.add(carrier)
    }
  }

  for (const part of document.parts) {
    const carrier = carriers.get(part.id)!
    const parentBody =
      part.parentGroupId === null
        ? null
        : bodies.get(part.parentGroupId) ?? null
    if (parentBody === null) {
      scene.add(carrier)
    } else {
      parentBody.add(carrier)
    }
  }

  scene.updateMatrixWorld(true)

  const animations = buildAnimationClips(clips, carriers)

  return {
    scene,
    carriers,
    animations,
    dispose: makeDispose(resources, materialCache, normalResolver),
  }
}

export interface SharedRigExportSceneOptions {
  /**
   * `true` for model exports (mesh attachments under the control contents
   * nodes); `false` for animation libraries, which omit every mesh,
   * material and texture and keep only the rig container and controls.
   */
  includeMeshes: boolean
}

/**
 * The one shared rig subtree builder behind all three GLB modes.
 *
 * The declared controls become an identity `<namespace>_Rig` container
 * holding `<binding>_Pivot` carriers (written from the recorded rest
 * TRS, so every copy of the declaration exports the same layout) with
 * `<binding>_Contents` fixed-offset (`T(-pivot)`) children. Child
 * controls and, in model modes, mesh attachments hang from the parent
 * control's contents node. All shared names are reserved before any
 * attachment name is allocated, so renaming or reordering meshes cannot
 * claim a control path. Non-control nodes keep the animated exporter's
 * carrier/body convention and transform math.
 *
 * Throws a `SharedRigExportError` naming the affected control when the
 * declaration is missing, structurally invalid, or incompatible with the
 * live hierarchy.
 */
export function createSharedRigExportScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[],
  options: SharedRigExportSceneOptions,
): AnimatedExportScene {
  const definition = assertSharedRigCompatible(document)
  const controlGroupIds = new Set(
    definition.controls.map((control) => control.groupId),
  )

  const scene = new THREE.Scene()
  scene.name = document.name

  const resources = {
    geometries: [] as THREE.BufferGeometry[],
    materials: [] as THREE.Material[],
    textures: [] as THREE.DataTexture[],
  }
  const materialCache = createExportMaterialCache(document.materials ?? [])
  const normalResolver = createExportNormalResolver(document)
  const texturesById = new Map<string, THREE.DataTexture>()
  const textureFor = (textureId: string): THREE.Texture | null => {
    const existing = texturesById.get(textureId)
    if (existing !== undefined) {
      return existing
    }
    const record = document.textures.find(
      (texture) => texture.id === textureId,
    )
    if (record === undefined) {
      return null
    }
    const texture = createExportTexture(record)
    texturesById.set(textureId, texture)
    resources.textures.push(texture)
    return texture
  }

  // Reserve every shared path component before naming any attachment.
  const containerName = sharedRigContainerName(definition)
  const reservedNames = [containerName]
  for (const control of definition.controls) {
    reservedNames.push(
      sharedRigPivotName(control),
      sharedRigContentsName(control),
    )
  }
  const allocateName = createRuntimeNameAllocator('Node', reservedNames)

  const carriers = new Map<string, THREE.Object3D>()
  const bodies = new Map<string, THREE.Object3D>()

  const container = new THREE.Group()
  container.name = containerName
  container.updateMatrix()
  scene.add(container)

  for (const control of definition.controls) {
    const carrier = new THREE.Group()
    configureCarrier(carrier, control.rest, sharedRigPivotName(control))
    const controlGroup = document.groups.find((g) => g.id === control.groupId)
    if (controlGroup?.extras !== undefined) {
      carrier.userData = cloneJsonRecord(controlGroup.extras)
    }

    const body = new THREE.Group()
    body.name = sharedRigContentsName(control)
    body.position.set(
      -control.rest.pivot.x,
      -control.rest.pivot.y,
      -control.rest.pivot.z,
    )
    body.updateMatrix()
    carrier.add(body)

    carriers.set(control.groupId, carrier)
    bodies.set(control.groupId, body)
  }

  for (const control of definition.controls) {
    const carrier = carriers.get(control.groupId)!
    if (control.parentGroupId === null) {
      container.add(carrier)
    } else {
      bodies.get(control.parentGroupId)!.add(carrier)
    }
  }

  if (options.includeMeshes) {
    const outputNames = new Map<string, { carrier: string; body: string }>()
    for (const group of document.groups) {
      if (controlGroupIds.has(group.id)) {
        continue
      }
      const base = sanitizeRuntimeName(group.name, 'Node')
      outputNames.set(group.id, {
        carrier: allocateName(base),
        body: allocateName(`${base} body`),
      })
    }
    for (const part of document.parts) {
      const base = sanitizeRuntimeName(part.name, 'Node')
      outputNames.set(part.id, {
        carrier: allocateName(base),
        body: allocateName(`${base} body`),
      })
    }

    for (const group of document.groups) {
      if (controlGroupIds.has(group.id)) {
        continue
      }
      const names = outputNames.get(group.id)!
      const carrier = new THREE.Group()
      configureCarrier(carrier, group, names.carrier)
    if (group.extras !== undefined) {
      carrier.userData = cloneJsonRecord(group.extras)
    }

      const body = new THREE.Group()
      body.name = names.body
      body.position.set(-group.pivot.x, -group.pivot.y, -group.pivot.z)
      body.updateMatrix()
      carrier.add(body)

      carriers.set(group.id, carrier)
      bodies.set(group.id, body)
    }

    for (const part of document.parts) {
      const names = outputNames.get(part.id)!
      const carrier = new THREE.Group()
      configureCarrier(carrier, part, names.carrier)

      const body = createPartMesh(part, textureFor, resources, {
        name: names.body,
        pivotOffset: part.pivot,
        materials: document.materials,
        materialCache,
        normalResolver,
      })
      carrier.add(body)

      carriers.set(part.id, carrier)
      bodies.set(part.id, body)
    }

    const attach = (nodeId: string, parentGroupId: string | null): void => {
      const carrier = carriers.get(nodeId)!
      const parentBody =
        parentGroupId === null ? null : (bodies.get(parentGroupId) ?? null)
      if (parentBody === null) {
        scene.add(carrier)
      } else {
        parentBody.add(carrier)
      }
    }
    for (const group of document.groups) {
      if (!controlGroupIds.has(group.id)) {
        attach(group.id, group.parentGroupId)
      }
    }
    for (const part of document.parts) {
      attach(part.id, part.parentGroupId)
    }
  }

  scene.updateMatrixWorld(true)

  const animations = buildAnimationClips(clips, carriers)

  return {
    scene,
    carriers,
    animations,
    dispose: makeDispose(resources, materialCache, normalResolver),
  }
}

export interface SkeletalExportScene extends AnimatedExportScene {
  plan: SkeletalExportPlan
  counts: SkeletalExportCounts
}

/**
 * S5 bundled skeletal scene: canonical joint `THREE.Bone` hierarchy under
 * the identity `<namespace>_Rig` container, one joint-local contents node
 * per joint (`T(-pivot)`) for rigid attachments, skinned meshes bound at
 * the scene root with identity node transforms, and clips retargeted from
 * control carriers to joint-local TRS (position minus parent pivot).
 * Throws `skinned-export-unsupported` naming the offending
 * part/vertex/joint/clip for anything unrepresentable.
 */
export function createSkeletalExportScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[] = [],
): SkeletalExportScene {
  assertSharedRigCompatible(document)
  const plan = planSkeletalExport(document)
  const counts = summarizeSkeletalExport(document)
  const jointGroupIds = new Set(plan.joints.map((j) => j.groupId))
  const skinnedByPart = new Map(plan.parts.map((p) => [p.partId, p] as const))

  const scene = new THREE.Scene()
  scene.name = document.name
  const resources = {
    geometries: [] as THREE.BufferGeometry[],
    materials: [] as THREE.Material[],
    textures: [] as THREE.DataTexture[],
  }
  const materialCache = createExportMaterialCache(document.materials ?? [])
  const normalResolver = createExportNormalResolver(document)
  const texturesById = new Map<string, THREE.DataTexture>()
  const textureFor = (textureId: string): THREE.Texture | null => {
    const existing = texturesById.get(textureId)
    if (existing !== undefined) return existing
    const record = document.textures.find((t) => t.id === textureId)
    if (record === undefined) return null
    const texture = createExportTexture(record)
    texturesById.set(textureId, texture)
    resources.textures.push(texture)
    return texture
  }

  const containerName = sharedRigContainerName(plan.definition)
  const reservedNames = [
    containerName,
    ...plan.joints.map((j) => j.bindingName),
    ...plan.joints.map((j) => sharedRigContentsName({ bindingName: j.bindingName })),
  ]
  const allocateName = createRuntimeNameAllocator('Node', reservedNames)

  const container = new THREE.Group()
  container.name = containerName
  container.updateMatrix()
  scene.add(container)

  const bones = new Map<string, THREE.Bone>()
  const contentsByGroup = new Map<string, THREE.Group>()
  for (const joint of plan.joints) {
    const bone = new THREE.Bone()
    bone.name = joint.bindingName
    bone.position.set(joint.localPosition.x, joint.localPosition.y, joint.localPosition.z)
    bone.quaternion.copy(normalizeQuaternion(joint.rest.rotation))
    bone.scale.set(joint.rest.scale.x, joint.rest.scale.y, joint.rest.scale.z)
    bone.updateMatrix()
    const contents = new THREE.Group()
    contents.name = sharedRigContentsName({ bindingName: joint.bindingName })
    contents.position.set(-joint.rest.pivot.x, -joint.rest.pivot.y, -joint.rest.pivot.z)
    contents.updateMatrix()
    bone.add(contents)
    bones.set(joint.bindingName, bone)
    contentsByGroup.set(joint.groupId, contents)
  }
  for (const joint of plan.joints) {
    const bone = bones.get(joint.bindingName)!
    if (joint.parentBinding === null) {
      container.add(bone)
    } else {
      bones.get(joint.parentBinding)!.add(bone)
    }
  }

  const carriers = new Map<string, THREE.Object3D>()
  for (const joint of plan.joints) carriers.set(joint.groupId, bones.get(joint.bindingName)!)

  const outputNames = new Map<string, { carrier: string; body: string }>()
  for (const group of document.groups) {
    if (jointGroupIds.has(group.id)) continue
    const base = sanitizeRuntimeName(group.name, 'Node')
    outputNames.set(group.id, {
      carrier: allocateName(base),
      body: allocateName(`${base} body`),
    })
  }
  const skinnedMeshNames = new Map<string, string>()
  for (const part of document.parts) {
    if (skinnedByPart.has(part.id)) {
      skinnedMeshNames.set(part.id, allocateName(sanitizeRuntimeName(part.name, 'Node')))
      continue
    }
    const base = sanitizeRuntimeName(part.name, 'Node')
    outputNames.set(part.id, {
      carrier: allocateName(base),
      body: allocateName(`${base} body`),
    })
  }

  const bodies = new Map<string, THREE.Object3D>()
  for (const group of document.groups) {
    if (jointGroupIds.has(group.id)) continue
    const names = outputNames.get(group.id)!
    const carrier = new THREE.Group()
    configureCarrier(carrier, group, names.carrier)
    if (group.extras !== undefined) carrier.userData = cloneJsonRecord(group.extras)
    const body = new THREE.Group()
    body.name = names.body
    body.position.set(-group.pivot.x, -group.pivot.y, -group.pivot.z)
    body.updateMatrix()
    carrier.add(body)
    carriers.set(group.id, carrier)
    bodies.set(group.id, body)
  }

  const orderedBones = plan.joints.map((j) => bones.get(j.bindingName)!)
  for (const part of document.parts) {
    const partPlan = skinnedByPart.get(part.id)
    if (partPlan !== undefined) {
      const derived = derivePartGeometry(part, document.materials)
      const facesById = new Map(part.mesh.faces.map((f) => [f.id, f] as const))
      const cornerVertexIds: string[] = []
      for (const triangle of derived.triangles) {
        const face = facesById.get(triangle.faceId)
        if (face === undefined) {
          derived.geometry.dispose()
          throw new SharedRigExportError(
            'skinned-export-unsupported',
            `Part "${part.id}" derived triangle references unknown face "${triangle.faceId}"`,
          )
        }
        for (const cornerIndex of triangle.cornerIndices) {
          const vertexId = face.vertexIds[cornerIndex]
          if (vertexId === undefined) {
            derived.geometry.dispose()
            throw new SharedRigExportError(
              'skinned-export-unsupported',
              `Part "${part.id}" face "${face.id}" corner ${cornerIndex} has no source vertex`,
            )
          }
          cornerVertexIds.push(vertexId)
        }
      }
      const triangleCount = derived.triangles.length
      derived.geometry.dispose()
      if (triangleCount === 0) {
        throw new SharedRigExportError(
          'skinned-export-unsupported',
          `Part "${part.id}" is skinned but derives no triangles; refusing to drop its skin silently`,
        )
      }
      const attrs = buildSkeletalSkinAttributes(partPlan, cornerVertexIds, plan.joints.length)
      const skeleton = new THREE.Skeleton(
        orderedBones,
        partPlan.inverseBindMatrices.map((m) => new THREE.Matrix4().fromArray([...m])),
      )
      const mesh = createPartMesh(part, textureFor, resources, {
        name: skinnedMeshNames.get(part.id)!,
        materials: document.materials,
        materialCache,
        normalResolver,
        skin: { skeleton, skinIndex: attrs.skinIndex, skinWeight: attrs.skinWeight },
      })
      if (part.extras !== undefined) mesh.userData = cloneJsonRecord(part.extras)
      scene.add(mesh)
      continue
    }
    const names = outputNames.get(part.id)!
    const carrier = new THREE.Group()
    configureCarrier(carrier, part, names.carrier)
    const body = createPartMesh(part, textureFor, resources, {
      name: names.body,
      pivotOffset: part.pivot,
      materials: document.materials,
      materialCache,
      normalResolver,
    })
    carrier.add(body)
    carriers.set(part.id, carrier)
    bodies.set(part.id, body)
  }

  const attach = (nodeId: string, parentGroupId: string | null): void => {
    const carrier = carriers.get(nodeId)!
    const parentBody =
      parentGroupId === null || jointGroupIds.has(parentGroupId)
        ? null
        : (bodies.get(parentGroupId) ?? null)
    if (parentGroupId !== null && jointGroupIds.has(parentGroupId)) {
      contentsByGroup.get(parentGroupId)!.add(carrier)
    } else if (parentBody === null) {
      scene.add(carrier)
    } else {
      parentBody.add(carrier)
    }
  }
  for (const group of document.groups) {
    if (!jointGroupIds.has(group.id)) attach(group.id, group.parentGroupId)
  }
  for (const part of document.parts) {
    if (!skinnedByPart.has(part.id)) attach(part.id, part.parentGroupId)
  }

  scene.updateMatrixWorld(true)

  // Joint-local animation: T(-c_parent)·T(p)·R·S — only translation shifts.
  const jointByGroup = new Map(plan.joints.map((j) => [j.groupId, j] as const))
  const jointClips: AnimatedClip[] = clips.map((clip) => ({
    name: clip.name,
    tracks: clip.tracks.map((track) => {
      const joint = jointByGroup.get(track.nodeId)
      if (joint === undefined) return track
      return {
        nodeId: track.nodeId,
        keys: track.keys.map((key) => ({
          ...key,
          position: {
            x: key.position.x - joint.parentPivot.x,
            y: key.position.y - joint.parentPivot.y,
            z: key.position.z - joint.parentPivot.z,
          },
        })),
      }
    }),
  }))
  const animations = buildAnimationClips(jointClips, carriers)

  return {
    scene,
    carriers,
    animations,
    plan,
    counts,
    dispose: makeDispose(resources, materialCache, normalResolver),
  }
}

/** Shared rig model scene: controls plus mesh attachments, with clips. */
export function createSharedRigModelScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[] = [],
): AnimatedExportScene {
  return createSharedRigExportScene(document, clips, { includeMeshes: true })
}

/** Shared rig library scene: controls only, no meshes/materials/textures. */
export function createSharedRigAnimationLibraryScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[],
): AnimatedExportScene {
  return createSharedRigExportScene(document, clips, {
    includeMeshes: false,
  })
}

/**
 * Export the project with resolved animation clips. The static path above is
 * unchanged for projects without tracks.
 */
/**
 * Refuse a static/rigid export of a document carrying well-formed native
 * skin data (see `nativeSkinRecords`). Legacy O1 protection markers in the
 * `skins` field are not native skin data and keep their existing export
 * behavior.
 */
export function assertNoSkinnedStaticExport(document: ProjectDocument): void {
  const native = nativeSkinRecords(document)
  if (native.length === 0) return
  const reason = skinnedExportBlockReason({ ...document, skins: native })
  if (reason !== null) {
    throw new SharedRigExportError('skinned-export-unsupported', reason)
  }
}

export async function exportProjectGlbAnimated(
  document: ProjectDocument,
  clips: readonly AnimatedClip[],
): Promise<ArrayBuffer> {
  assertNoSkinnedStaticExport(document)
  const built = createAnimatedExportScene(document, clips)
  return serializeBuiltScene(built, built.animations, {
    trs: document.sharedRig !== undefined,
    assetExtras: glbAssetExtrasForDocument(document),
  })
}

/**
 * S5 wrapper: bundled (or model-only) skinned GLB for a `skin-v1`
 * document with persisted skins. Equivalent to
 * `exportProjectGlb(document, { profile: 'skeletal', mode })`.
 */
export interface SkeletalLibraryScene extends AnimatedExportScene {
  plan: SkeletalExportPlan
  bonesByBinding: ReadonlyMap<string, THREE.Bone>
}

/**
 * S6 skeletal library scene: the canonical joint hierarchy only — bone
 * nodes with the same names/joint-local rests as the bundled model, no
 * meshes/materials/textures and no contents nodes. Pair with
 * {@link serializeBuiltScene}'s `skeletalLibrarySkin` declaration (the
 * S0-proven mesh-free skin) so Godot's animation_library importer
 * resolves channels to `Skeleton3D:<joint>`.
 */
export function createSkeletalLibraryScene(
  document: ProjectDocument,
  clips: readonly AnimatedClip[] = [],
  planned?: SkeletalExportPlan,
): SkeletalLibraryScene {
  assertSharedRigCompatible(document)
  const plan = planned ?? planSkeletalExport(document)
  const scene = new THREE.Scene()
  scene.name = document.name
  const container = new THREE.Group()
  container.name = sharedRigContainerName(plan.definition)
  container.updateMatrix()
  scene.add(container)
  const bonesByBinding = new Map<string, THREE.Bone>()
  for (const joint of plan.joints) {
    const bone = new THREE.Bone()
    bone.name = joint.bindingName
    bone.position.set(joint.localPosition.x, joint.localPosition.y, joint.localPosition.z)
    bone.quaternion.copy(normalizeQuaternion(joint.rest.rotation))
    bone.scale.set(joint.rest.scale.x, joint.rest.scale.y, joint.rest.scale.z)
    bone.updateMatrix()
    bonesByBinding.set(joint.bindingName, bone)
  }
  for (const joint of plan.joints) {
    const bone = bonesByBinding.get(joint.bindingName)!
    if (joint.parentBinding === null) container.add(bone)
    else bonesByBinding.get(joint.parentBinding)!.add(bone)
  }
  const carriers = new Map<string, THREE.Object3D>()
  for (const joint of plan.joints) carriers.set(joint.groupId, bonesByBinding.get(joint.bindingName)!)
  scene.updateMatrixWorld(true)
  const jointByGroup = new Map(plan.joints.map((j) => [j.groupId, j] as const))
  const jointClips: AnimatedClip[] = clips.map((clip) => ({
    name: clip.name,
    tracks: clip.tracks.map((track) => {
      const joint = jointByGroup.get(track.nodeId)
      if (joint === undefined) return track
      return {
        nodeId: track.nodeId,
        keys: track.keys.map((key) => ({
          ...key,
          position: {
            x: key.position.x - joint.parentPivot.x,
            y: key.position.y - joint.parentPivot.y,
            z: key.position.z - joint.parentPivot.z,
          },
        })),
      }
    }),
  }))
  const animations = buildAnimationClips(jointClips, carriers)
  return {
    scene,
    carriers,
    animations,
    plan,
    bonesByBinding,
    dispose: () => {},
  }
}

export async function exportProjectGlbSkeletal(
  document: ProjectDocument,
  options: Omit<ExportProjectGlbOptions, 'mode' | 'profile' | 'clipIds'> & {
    mode?: GlbExportMode
    clipIds?: readonly string[]
  } = {},
): Promise<ArrayBuffer> {
  return exportProjectGlb(document, { ...options, profile: 'skeletal', mode: options.mode ?? 'model-with-animations' })
}

/** S6 wrapper: mesh-free skin-declared skeletal animation library. */
export async function exportProjectGlbSkeletalLibrary(
  document: ProjectDocument,
  clipIds: readonly string[],
  options: Omit<ExportProjectGlbOptions, 'mode' | 'profile' | 'clipIds'> = {},
): Promise<ArrayBuffer> {
  return exportProjectGlb(document, {
    ...options,
    profile: 'skeletal',
    mode: 'animation-library',
    clipIds,
  })
}
