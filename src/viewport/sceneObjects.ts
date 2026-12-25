/**
 * Three.js scene objects for the plain project document.
 *
 * Each part becomes one non-indexed mesh with per-face material groups, so a
 * raycast triangle index still resolves to the document face through
 * `DerivedPartGeometry.triangles`. Textures are cached and replaced as a
 * whole; geometry and materials are disposed when a part is rebuilt or
 * removed.
 */

import * as THREE from 'three'
import { decode as decodePngBytes } from 'fast-png'
import { effectiveTextureNormalMap } from '../editor/document'
import type {
  GroupRecord,
  MaterialRecord,
  Mesh,
  PartRecord,
  ProjectDocument,
  Quaternion,
  TextureRecord,
  Vec3,
} from '../editor/document'
import {
  resolveAlphaCutoff,
  resolveAlphaMode,
  resolveEmissive,
  resolveEmissiveStrength,
  resolveFaceAppearanceColor,
  resolveMapTint,
  resolveMaterialDoubleSided,
  resolveMetallic,
  resolveRoughness,
  resolveUnlit,
} from '../editor/document'
import {
  createDitheredLightingMaterial,
  createDitheredLightingState,
  createOrderedFogBackgroundPass,
  createRestTransformUniforms,
  resolveGrainFrame,
  resolveLightingRig,
  resolveViewLightDirection,
  setRestTransformUniforms,
  type DitheredLightingState,
  type GrainFrame,
  type OrderedFogBackgroundPass,
  type ResolvedLightingRig,
  type RestTransformUniforms,
} from './ditheredLighting'
import type { CinematicMaterialOverride } from './cinematicTone'
import {
  CONTACT_AO_CONTACT_READBACK_UNAVAILABLE,
  CONTACT_AO_EMPTY_DEPTH,
  CONTACT_AO_MATERIAL_LANE_PROPERTIES,
  CONTACT_AO_PROJECT_LANE_PROPERTIES,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  computeContactAOField,
  computeContactShadowField,
  contactAOHalfResolution,
  contactAOGridFromGpuBuffers,
  contactAOViewPosition,
  contactAOMaterialOverridesFromOverlay,
  linearizeDepthMeters,
  mergeContactAOOverlay,
  resolveContactAO,
  type ContactAOCameraParams,
  type ContactAOMaterialOverride,
  type ContactAODepthGrid,
  type ContactAORecord as ViewportContactAORecord,
  type ResolvedContactAOPlan,
} from './contactAO'
import {
  createVertexSnapState,
  type VertexSnapState,
} from './vertexSnap'
import {
  applyRenderIndexToGeometry,
  boundMaterialRecord,
  derivePartGeometry,
  materialDocumentForRecord,
  materialIndexFor,
  readPartHit,
  releaseRenderIndex,
  renderIndexEligibilityForMaterialInfo,
  type DerivedFaceSpan,
  type DerivedMaterialInfo,
  type DerivedPartGeometry,
  type PartHit,
  type RenderIndexFallbackReason,
} from './meshGeometry'
import {
  buildGroupLookup,
  createNodeLocalMatrix,
  createNodeWorldMatrix,
  createNodeWorldMatrixCached,
  createParentWorldMatrixCache,
  createPartWorldMatrix,
  createPartWorldMatrixCached,
  polygonNormal,
  type NodePoseOverride,
  type ParentWorldMatrixCache,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import { socketOf, type AssetSocket } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createPropertyRegistry,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import {
  clipPoseOverrides,
  clipPropertyOverlay,
} from '../editor/animationPose'
import { documentTypedLights } from '../editor/typedLights'
import {
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
  evaluateClipLightRig,
  evaluateLightRig,
  type EvaluatedLightRig,
} from '../editor/lightEvaluation'
import {
  LOCAL_FOG_PROJECT_LANE_PROPERTIES,
  LOCAL_FOG_VOLUME_LANE_PROPERTIES,
  mergeLocalFogOverlay,
} from './localFogVolumes'
import {
  MAX_LIVE_SEEDED_PARTICLES,
  SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE,
  SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES,
  SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES,
  evaluateSeededParticlePool,
  mergeSeededParticleOverlay,
  resolveSeededParticlePlan,
  seededParticleHalfResolution,
  seededParticleMinFootprintDepth,
  SEEDED_PARTICLE_DEPTH_GLSL,
  SEEDED_PARTICLE_GLSL,
  type ResolvedSeededParticleEmitter,
  type ResolvedSeededParticlePlan,
  type SeededEmitterPose,
  type SeededParticleBaseInfo,
  type SeededParticlePoolResult,
  type SeededParticlesConfig as ViewportSeededParticlesConfig,
} from './seededParticles'
import {
  evaluateOrderedFogRay,
  orderedFogBayerThreshold,
  orderedFogScreenCell,
  orderedFogWorldCell,
  resolveOrderedFog,
} from './orderedFog'
import { frameToSeconds, tryResolveClipFps } from '../editor/clipClock'
import { skinRecordFor } from '../editor/partSkin'
import {
  SkinEvaluationCache,
  SkinEvaluationProvider,
  applyEvaluatedSkinFrame,
  createSkinnedPartRuntime,
  evaluateSkinnedPartFrame,
  evaluatedSkinSourcePositions,
  resolvePersistedSkinBind,
  restoreRestSkinGeometry,
  skinBindFingerprint,
  skinDocumentKey,
  skinEvaluationCacheKey,
  skinMatricesForBind,
  skinPartBindStateKey,
  skinRigRestFingerprint,
  type EvaluatedSkinFrame,
  type SkinEvaluationStats,
  type SkinnedPartRuntime,
} from './skinnedEvaluation'

export type { EvaluatedSkinFrame, SkinEvaluationStats, SkinnedPartRuntime } from './skinnedEvaluation'
export { SkinEvaluationCache } from './skinnedEvaluation'
import {
  buildTextureIslandIds,
  decodeHeightMapPixels,
  deriveHeightNormals,
  deriveHeightNormalsRegion,
  dirtyHeightNormalRect,
  heightChangeRect,
  islandIdsDigest,
} from '../paint/heightMap'

/** One rendered part plus the resources that must be released together. */
export interface PartObject {
  partId: string
  part: PartRecord
  object: THREE.Mesh
  derived: DerivedPartGeometry
  materials: readonly THREE.Material[]
  /**
   * l5j.2 live instance-batch link, or undefined for an ordinary mesh. The
   * canonical `object` stays the per-part picking/bounds/overlay authority;
   * a batched part's mesh leaves the render root and this link writes its
   * posed/rest matrices into the shared InstancedMesh slot instead.
   */
  instance?: InstanceSlot
  /** Cheap key for deciding whether the transform changed. */
  transformKey: string
  /**
   * Fingerprint of the mesh/material inputs the geometry and materials were
   * built from, independent of the part-record identity. A transform,
   * rename, pivot or reparent keeps this key; a vertex, face, colour, UV or
   * texture-binding change replaces it and forces a rebuild + disposal.
   */
  renderKey: string
  /**
   * R09 material-lane contact-AO override signature used to build the
   * materials; a changed lane overlay forces a material rebuild.
   */
  contactAOOverrideKey?: string
  /**
   * Effective texture snapshot captured at build time (F03): each distinct
   * derived texture id mapped to the texture instance its materials bound
   * (`null` when no document/preview texture resolved). `DocumentScene`
   * reuses the object only while the current effective binding for every
   * entry is still that instance, so a preview start/replacement/clear,
   * resize, removal or late addition rebuilds consumers of the changed
   * page only.
   */
  textureBindings?: ReadonlyMap<string, THREE.Texture | null>
  /**
   * Normal-binding snapshot captured at build time (7t3.1): each derived
   * texture id mapped to the effective normal texture+strength its lit
   * materials bound. `DocumentScene` rebuilds a consumer when the current
   * binding differs (texture identity or strength).
   */
  normalBindings?: ReadonlyMap<string, TextureNormalBinding | null>
  /**
   * Committed rest world matrix (D02): the part's world matrix composed
   * from the document WITHOUT pose overrides (shared group lookup), so
   * sampled poses, turntable pivots and other outer capture transforms
   * never enter it. Refreshed in place on committed syncs only.
   */
  restMatrix: THREE.Matrix4
  /**
   * Per-part rest uniforms shared by this part's lit materials (isolated
   * per part): their `uRestMatrix`/`uRestNormalMatrix` values track
   * `restMatrix` and are updated in place when a committed change
   * re-anchors the part.
   */
  restTransform: RestTransformUniforms
  /**
   * S4 evaluated-skin runtime, present only while this part carries a
   * persisted skin record. When `bind` is valid the part's derived
   * geometry/triangles hold the evaluated (part-local deformed) surface
   * for the current sample; rigid parts never gain this field.
   */
  skin?: SkinnedPartRuntime
  dispose(): void
}

/**
 * Fingerprints cached by mesh-object identity. Documents are immutable
 * snapshots (see `EditorSession`): a geometry/material edit presents a new
 * mesh object, so a cache hit means the exact mesh that was fingerprinted,
 * while any presented new mesh is fingerprinted by value and can still
 * compare equal to the built render objects. The weak cache keeps a drag
 * over many previews from re-stringifying every vertex/face per frame.
 */
const renderKeyByMesh = new WeakMap<Mesh, string>()

/**
 * Diagnostic counters for render-key computation (test/diagnostic only,
 * mirroring `outlineStats` below): `fullFingerprints` increments once
 * per `computePartRenderKey` run; `boundCacheHits` increments when a
 * material-bound key is served from the identity cache below without a
 * fingerprint.
 */
export const partRenderKeyStats = { fullFingerprints: 0, boundCacheHits: 0 }

/**
 * Diagnostic counters for render-only triangle grouping (A3; tests/probes
 * only). `groupedParts` counts eligible multi-material meshes that received
 * a render-only index; `identityParts` counts single-material/single-group
 * meshes kept canonical; `fallbackParts` counts multi-material meshes kept
 * in canonical order for ordering-sensitive reasons.
 */
export const renderBatchingStats = {
  partsBuilt: 0,
  groupedParts: 0,
  identityParts: 0,
  fallbackParts: 0,
  uint16IndexBuffers: 0,
  uint32IndexBuffers: 0,
  canonicalTriangles: 0,
  groupedTriangles: 0,
  fallbackReasons: {
    transparent: 0,
    cutout: 0,
    'unsupported-material': 0,
    'coplanar-tie': 0,
    'incomplete-spans': 0,
  } as Record<RenderIndexFallbackReason, number>,
}

/**
 * Material-bound keys cached by immutable mesh identity plus the
 * identities of the records that mesh actually binds (F02) — never by
 * mesh alone (F01), so a bound edit, deletion or rebind presenting a
 * different record object cannot serve a stale key, and returning to
 * [] / omitted still restores the mesh-only key above. The per-mesh
 * map is bounded (oldest entry evicted past the limit, so undo/redo
 * oscillation between a few snapshots stays cached), and ownership is
 * weak throughout: entries die with their mesh, record objects
 * themselves are never retained (only a numeric identity in the
 * signature string), and material lists are held by the index cache in
 * `meshGeometry` only while the list itself is alive.
 */
const boundRenderKeyByMesh = new WeakMap<Mesh, Map<string, string>>()
const BOUND_RENDER_KEY_LIMIT = 4

/** Distinct non-null face materialIds of one immutable mesh, first-appearance order. */
const distinctMaterialIdsByMesh = new WeakMap<Mesh, readonly string[]>()

/**
 * Distinct non-null face textureIds of one immutable mesh, cached by mesh
 * identity with weak ownership (F03, mirroring the material set above).
 * `DocumentScene` uses this cached set as a cheap gate: a part can only be
 * a consumer of a page whose id appears here, so unrelated changed ids
 * skip the per-part binding comparison entirely. The authoritative test
 * remains the built object's `textureBindings` snapshot (derived
 * materials only), which also covers faces that never produced a span.
 */
const textureIdsByMesh = new WeakMap<Mesh, ReadonlySet<string>>()

function textureIdsForMesh(mesh: Mesh): ReadonlySet<string> {
  let ids = textureIdsByMesh.get(mesh)
  if (ids === undefined) {
    const distinct = new Set<string>()
    for (const face of mesh.faces) {
      if (face.textureId !== null) {
        distinct.add(face.textureId)
      }
    }
    ids = distinct
    textureIdsByMesh.set(mesh, ids)
  }
  return ids
}

/** Stable numeric identity per record object (0 = unresolved); weak, never reused. */
const materialRecordIdentity = new WeakMap<MaterialRecord, number>()
let nextMaterialRecordIdentity = 1

function distinctMaterialIdsForMesh(mesh: Mesh): readonly string[] {
  let ids = distinctMaterialIdsByMesh.get(mesh)
  if (ids === undefined) {
    const seen = new Set<string>()
    const distinct: string[] = []
    for (const face of mesh.faces) {
      const materialId = face.materialId ?? null
      if (materialId !== null && !seen.has(materialId)) {
        seen.add(materialId)
        distinct.push(materialId)
      }
    }
    ids = distinct
    distinctMaterialIdsByMesh.set(mesh, ids)
  }
  return ids
}

/**
 * Signature of everything a nonempty materials list can change for this
 * mesh: the identity of the record each distinct bound materialId
 * resolves to, in face-appearance order (0 when unresolved). Editing
 * an unrelated record, reordering the list, or replacing the list with
 * one holding the same record objects leaves the signature unchanged;
 * a bound record replaced by a new object (any appearance edit,
 * deletion, rebind) changes it.
 */
function boundRenderKeySignature(
  mesh: Mesh,
  materialIndex: ReadonlyMap<string, MaterialRecord>,
): string {
  const ids = distinctMaterialIdsForMesh(mesh)
  if (ids.length === 0) {
    return ''
  }
  const parts: string[] = []
  for (const materialId of ids) {
    const record = materialIndex.get(materialId)
    if (record === undefined) {
      parts.push('0')
      continue
    }
    let identity = materialRecordIdentity.get(record)
    if (identity === undefined) {
      identity = nextMaterialRecordIdentity
      nextMaterialRecordIdentity += 1
      materialRecordIdentity.set(record, identity)
    }
    parts.push(String(identity))
  }
  return parts.join(',')
}

/**
 * Structural fingerprint of everything `derivePartGeometry` and material
 * creation read from a part's mesh: vertex ids/positions, face loops,
 * base colours, texture bindings/slots, UVs, authored face flags
 * (smooth shading and explicit two-sidedness; face count included, so the
 * single-face double-sided rule is covered), and every resolved
 * material appearance input the derivation consumes — appearance
 * colour, unlit, emissive, emissive strength, map tint, alpha
 * mode/cutoff, metallic, roughness and record sidedness (F02).
 * Part-record transforms, names and parents are deliberately excluded
 * — those are matrix/metadata-only; a record's display name likewise.
 */
export function partRenderKey(
  part: Pick<PartRecord, 'mesh'>,
  materials?: readonly MaterialRecord[],
): string {
  // The mesh-identity cache is only sound when no material record can
  // resolve: omitted and empty lists are identical (both resolve every
  // materialId as dangling to the face fallback values baked into the
  // mesh fingerprint), so both take the mesh-only path. A nonempty
  // list takes the material-bound identity cache below — keyed by mesh
  // AND the identities of its bound records, never by mesh alone — so
  // an unchanged bound sync (same mesh, same record objects, even in a
  // replaced list array) performs no full fingerprint, while any bound
  // record edit, deletion or rebind recomputes. Returning to [] /
  // omitted restores the mesh-only key untouched.
  if (materials === undefined || materials.length === 0) {
    const cached = renderKeyByMesh.get(part.mesh)
    if (cached !== undefined) {
      return cached
    }
    const key = computePartRenderKey(part, materialIndexFor(materials))
    renderKeyByMesh.set(part.mesh, key)
    return key
  }
  const materialIndex = materialIndexFor(materials)
  const signature = boundRenderKeySignature(part.mesh, materialIndex)
  let perMesh = boundRenderKeyByMesh.get(part.mesh)
  const cached = perMesh?.get(signature)
  if (cached !== undefined && perMesh !== undefined) {
    partRenderKeyStats.boundCacheHits += 1
    // Refresh recency so the bounded map keeps the working set.
    perMesh.delete(signature)
    perMesh.set(signature, cached)
    return cached
  }
  const key = computePartRenderKey(part, materialIndex)
  if (perMesh === undefined) {
    perMesh = new Map()
    boundRenderKeyByMesh.set(part.mesh, perMesh)
  }
  perMesh.set(signature, key)
  while (perMesh.size > BOUND_RENDER_KEY_LIMIT) {
    const oldest = perMesh.keys().next().value
    if (oldest === undefined) {
      break
    }
    perMesh.delete(oldest)
  }
  return key
}

/** Canonical render-key component of one material's cinematic overrides. */
function cinematicKeyPart(
  cinematic: CinematicMaterialOverride | undefined,
): string {
  if (cinematic === undefined) return '-'
  return [
    cinematic.emissiveBypass === undefined ? '-' : cinematic.emissiveBypass ? 1 : 0,
    cinematic.localLightIsolation === undefined
      ? '-'
      : cinematic.localLightIsolation
        ? 1
        : 0,
    cinematic.bands ?? '-',
    cinematic.strength ?? '-',
  ].join(':')
}

/** Resolve one derived material's persisted per-material cinematic override. */
function materialCinematicOverride(
  info: DerivedMaterialInfo,
  materials: readonly MaterialRecord[] | undefined,
): CinematicMaterialOverride | undefined {
  if (materials === undefined || materials.length === 0 || info.materialId === null) {
    return undefined
  }
  return materialIndexFor(materials).get(info.materialId)?.cinematic
}

function computePartRenderKey(
  part: Pick<PartRecord, 'mesh'>,
  materialIndex: ReadonlyMap<string, MaterialRecord>,
): string {
  partRenderKeyStats.fullFingerprints += 1
  const { vertices, faces } = part.mesh
  const chunks: string[] = []
  for (const vertex of vertices) {
    chunks.push(
      `v:${vertex.id}@${vertex.position.x},${vertex.position.y},${vertex.position.z}`,
    )
  }
  for (const face of faces) {
    const uvs =
      face.uvs === null
        ? '-'
        : face.uvs.map((uv) => `${uv.u},${uv.v}`).join('|')
    // One indexed lookup per face (F02); resolvers run against the
    // bound record's singleton document, resolving identically to the
    // full list (record wins, dangling falls through to face flags).
    const boundRecord = boundMaterialRecord(materialIndex, face)
    const materialDocument = materialDocumentForRecord(boundRecord)
    chunks.push(
      `f:${face.id}[${face.vertexIds.join('|')}]c:${face.baseColor.join(',')}` +
        `t:${face.textureId}s:${face.slot}uv:${uvs}` +
        `sm:${face.smoothShading === true ? 1 : 0}ts:${face.twoSided === true ? 1 : 0}` +
        `ds:${
          (resolveMaterialDoubleSided(boundRecord) ??
          (face.twoSided === true || faces.length === 1))
            ? 1
            : 0
        }` +
        `ul:${resolveUnlit(materialDocument, face) ? 1 : 0}` +
        `em:${resolveEmissive(materialDocument, face)?.join(',') ?? '-'}` +
        `ph:${resolveMetallic(boundRecord)},${resolveRoughness(boundRecord)},${resolveEmissiveStrength(boundRecord)}` +
        `mt:${face.textureId === null ? '-' : resolveMapTint(materialDocument, face)?.join(',') ?? '-'}` +
        `am:${resolveAlphaMode(materialDocument, face) ?? ''}:${resolveAlphaCutoff(materialDocument, face) ?? ''}` +
        `m:${face.materialId ?? ''}:${resolveFaceAppearanceColor(materialDocument, face).join(',')}` +
        `cn:${cinematicKeyPart(boundRecord?.cinematic)}`,
    )
  }
  return chunks.join(';')
}

/** Exact numeric equality of two matrix element arrays (F09). */
function matrixElementsEqual(
  left: readonly number[],
  right: readonly number[],
): boolean {
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

/** Retarget picking/name metadata at the current part record. */
function refreshPartMetadata(partObject: PartObject, part: PartRecord): void {
  partObject.part = part
  partObject.object.name = part.name
}

/**
 * Matrix-only refresh shared by ordinary sync and pose playback: retarget
 * the existing render object at the current part record (name/picking
 * metadata stays current) and copy the world matrix, without touching
 * geometry, materials or textures. Returns whether the matrix changed.
 *
 * Change detection compares the 16 matrix elements numerically against
 * the object's current matrix (F09): an unchanged pose builds no
 * `elements.join(',')` string. The public `transformKey` string is
 * rebuilt only when the matrix actually changed, so consumers reading
 * it still observe exactly `elements.join(',')`.
 */
function refreshPartObject(
  partObject: PartObject,
  part: PartRecord,
  worldMatrix: THREE.Matrix4,
): boolean {
  refreshPartMetadata(partObject, part)
  if (matrixElementsEqual(partObject.object.matrix.elements, worldMatrix.elements)) {
    return false
  }
  partObject.object.matrix.copy(worldMatrix)
  partObject.object.matrixWorldNeedsUpdate = true
  partObject.instance?.writePosedMatrix(worldMatrix)
  partObject.transformKey = worldMatrix.elements.join(',')
  return true
}

/**
 * Refresh one part's D02 rest transform from a matrix composed WITHOUT
 * pose overrides (committed document state). Called only on real syncs:
 * pose-only updates (`applyPose`, pose-carrying syncs), turntable pivots
 * and lighting previews never reach here with a posed matrix, and an
 * identical rest matrix leaves the shared per-part uniforms untouched.
 * Returns whether the rest matrix changed.
 */
function refreshRestTransform(
  partObject: PartObject,
  restMatrix: THREE.Matrix4,
): boolean {
  if (matrixElementsEqual(partObject.restMatrix.elements, restMatrix.elements)) {
    return false
  }
  partObject.restMatrix.copy(restMatrix)
  setRestTransformUniforms(partObject.restTransform, restMatrix)
  partObject.instance?.writeRestMatrix(restMatrix)
  return true
}

/**
 * Numeric copy of one sampled pose override (F09 snapshot): value
 * comparison keeps the skip-compose check sound even when a caller
 * reuses or mutates override objects between frames.
 */
interface PoseOverrideSnapshot {
  readonly position: Vec3
  readonly rotation: Quaternion
  readonly scale: Vec3 | null
}

function snapshotPoseOverrides(
  poseOverrides: PoseOverrideMap | undefined,
): ReadonlyMap<string, PoseOverrideSnapshot> {
  const snapshot = new Map<string, PoseOverrideSnapshot>()
  if (poseOverrides !== undefined) {
    for (const [nodeId, override] of poseOverrides) {
      snapshot.set(nodeId, {
        position: { ...override.position },
        rotation: { ...override.rotation },
        scale: override.scale === undefined ? null : { ...override.scale },
      })
    }
  }
  return snapshot
}

function poseOverrideMatches(
  current: NodePoseOverride | undefined,
  snapshot: PoseOverrideSnapshot | undefined,
): boolean {
  if (current === undefined || snapshot === undefined) {
    return current === snapshot
  }
  const { position, rotation, scale } = current
  const expected = snapshot.position
  if (
    position.x !== expected.x ||
    position.y !== expected.y ||
    position.z !== expected.z
  ) {
    return false
  }
  const expectedRotation = snapshot.rotation
  if (
    rotation.x !== expectedRotation.x ||
    rotation.y !== expectedRotation.y ||
    rotation.z !== expectedRotation.z ||
    rotation.w !== expectedRotation.w
  ) {
    return false
  }
  if (scale === undefined || snapshot.scale === null) {
    return scale === undefined && snapshot.scale === null
  }
  return (
    scale.x === snapshot.scale.x &&
    scale.y === snapshot.scale.y &&
    scale.z === snapshot.scale.z
  )
}

export interface CreatePartObjectOptions {
  /** Document used to compose group transforms. */
  document?: ProjectDocument
  /** Override the world matrix, normally from `createPartWorldMatrix`. */
  worldMatrix?: THREE.Matrix4
  /** Sampled animation poses composed into this part's world matrix. */
  poseOverrides?: PoseOverrideMap
  /**
   * Committed rest world matrix (D02), normally precomputed by
   * `DocumentScene.sync` with the shared group lookup and NO pose
   * overrides. Omitted: derived from `document` without poses when a
   * document is given, else the part's authored node-local matrix.
   * `poseOverrides` never contribute to the rest matrix.
   */
  restMatrix?: THREE.Matrix4
  /** Look up a texture by document id. Missing textures fall back to colour. */
  textureFor?: (textureId: string) => THREE.Texture | null
  /** Effective normal binding lookup (7t3.1); omitted = flat path. */
  normalFor?: (textureId: string) => TextureNormalBinding | null
  /** Shared viewport lighting toggle. */
  lighting?: DitheredLightingState
  /** Shared vertex-snap uniforms; all model materials may point at one state. */
  vertexSnap?: VertexSnapState
  /** R09 sampled contact-AO material-lane overrides keyed by material id. */
  contactAOOverrides?: Record<string, ContactAOMaterialOverride>
  /** Signature of the sampled overrides, cached on the built PartObject. */
  contactAOOverrideKey?: string
}

/**
 * Diagnostic counters for `TextureCache` (test/diagnostic only, mirroring
 * `outlineStats` / `partRenderKeyStats`): `created` counts new GPU texture
 * objects (one per distinct compatible payload), `deduplicated` counts ids
 * that bound an existing compatible allocation instead of creating one,
 * `inPlaceUpdates` counts same-size pixel rewrites uploaded into a unique
 * (single-reference) texture, and `disposed` counts GPU textures released —
 * exactly once — by replacement, removal or cache disposal.
 */
export const textureCacheStats = {
  created: 0,
  deduplicated: 0,
  inPlaceUpdates: 0,
  disposed: 0,
}

/**
 * Sampling and format identity of document textures. Sharing is keyed on
 * dimensions, this sampler state and the pixel fingerprint, so a texture
 * requested with a different sampling state can never reuse the document
 * storage entry.
 */
export const DOCUMENT_TEXTURE_SAMPLER_KEY =
  'rgba8:nearest:nearest:no-mipmap:srgb:flipY=false'

/**
 * Content fingerprint of one texture record: width/height plus two 32-bit
 * lanes over the RGBA bytes. A fingerprint match is only a bucket hint —
 * callers must still compare bytes before sharing (`TextureCache.sync`).
 * Computed for changed records only; same-dimension rewrites at Meridian's
 * 10.9 MB total cost one pass per edit, not per sync.
 */
export function textureContentFingerprint(record: TextureRecord): string {
  const { pixels } = record
  const view = new DataView(
    pixels.buffer,
    pixels.byteOffset,
    pixels.byteLength,
  )
  const words = Math.floor(pixels.byteLength / 4)
  let laneA = 0x811c9dc5
  let laneB = 0x9e3779b9
  for (let word = 0; word < words; word += 1) {
    const value = view.getUint32(word * 4, true)
    laneA = Math.imul(laneA ^ value, 0x01000193)
    laneB = (laneB + value) | 0
    laneB = Math.imul(laneB ^ (laneB >>> 15), 0x85ebca6b)
  }
  for (let index = words * 4; index < pixels.byteLength; index += 1) {
    const value = pixels[index]!
    laneA = Math.imul(laneA ^ value, 0x01000193)
    laneB = Math.imul(laneB ^ value, 0xc2b2ae35)
  }
  return `${record.width}x${record.height}:${(laneA >>> 0).toString(36)}:${(laneB >>> 0).toString(36)}`
}

/** Sharing key: dimensions + sampling/format state + content fingerprint. */
export function textureStorageKey(
  record: TextureRecord,
  fingerprint: string = textureContentFingerprint(record),
  sampler: string = DOCUMENT_TEXTURE_SAMPLER_KEY,
): string {
  return `${record.width}x${record.height}:${sampler}:${fingerprint}`
}

/**
 * Allocation accounting for one cache state. `logicalBytes` is the
 * estimated total if every id uploaded its own copy; `allocatedBytes` is
 * what the shared allocations actually hold. `sharedIds` counts ids bound
 * to an allocation with more than one reference.
 */
export interface TextureCacheAllocations {
  logicalIds: number
  distinctTextures: number
  sharedIds: number
  logicalBytes: number
  allocatedBytes: number
}

export interface TextureCacheOptions {
  /**
   * Content fingerprint override (test/diagnostic seam). Injecting a
   * constant forces every changed record into one bucket; byte equality
   * still decides whether storage is actually shared.
   */
  fingerprint?: (record: TextureRecord) => string
}

/** One reference-counted GPU allocation shared by compatible texture ids. */
interface TextureStorage {
  texture: THREE.DataTexture
  width: number
  height: number
  /** Document-order pixels last uploaded to `texture`. */
  pixels: Uint8Array
  /** Bucket key: `textureStorageKey` for the current pixels. */
  key: string
  references: number
  disposed: boolean
}

interface TextureBinding {
  record: TextureRecord
  storage: TextureStorage
}

function pixelsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false
    }
  }
  return true
}

/**
 * GPU textures keyed by document texture id, backed by reference-counted
 * storage shared between ids whose dimensions, sampling state and pixels are
 * equal. Authored records stay independent: binding one id never changes
 * another's pixels or owner, and an edit detaches a shared binding before
 * touching a texture, while unique same-size edits rewrite in place so the
 * binding object (and every dependent material) stays stable.
 */
export class TextureCache {
  private readonly bindings = new Map<string, TextureBinding>()
  /** Fingerprint buckets holding every live allocation with that key. */
  private readonly storages = new Map<string, Set<TextureStorage>>()
  /** Live allocations, so disposal can release each exactly once. */
  private readonly owned = new Set<TextureStorage>()
  private readonly fingerprintOf: (record: TextureRecord) => string
  /**
   * Ids whose effective texture object was added, re-bound or removed since
   * the last `clearChangedTextureIds()`. Same-size in-place updates on a
   * unique allocation keep the same texture object and are deliberately
   * excluded: dependent materials keep their binding and need no rebuild.
   */
  private changedIds = new Set<string>()
  /** Per-id normal-layer bindings (7t3.1); keyed by id, never shared. */
  private readonly normals = new Map<string, NormalBindingState>()

  constructor(options: TextureCacheOptions = {}) {
    this.fingerprintOf = options.fingerprint ?? textureContentFingerprint
  }

  /**
   * Refresh the cache. Unchanged records are skipped by identity; changed
   * records are hashed once and bound to byte-equal storage when one
   * exists. Same-size pixel edits on a unique allocation update the
   * existing DataTexture in place, so a live brush stroke does not rebuild
   * every part and material on each sample. Returns true only when an
   * effective texture object changed (added, re-bound, resized or removed),
   * which is when dependent materials must be rebuilt. The boolean contract
   * is preserved for existing callers; use `changedTextureIds()` for the
   * per-page detail (F03).
   */
  sync(
    records: readonly TextureRecord[],
    document?: ProjectDocument,
  ): boolean {
    let replaced = false
    const seen = new Set<string>()

    for (const record of records) {
      seen.add(record.id)
      const binding = this.bindings.get(record.id)
      if (binding !== undefined && binding.record === record) {
        continue
      }

      const fingerprint = this.fingerprintOf(record)
      const key = textureStorageKey(record, fingerprint)
      const match = this.findStorage(record, fingerprint, binding)
      if (match !== null) {
        if (binding !== undefined && binding.storage === match) {
          // Same pixels, possibly a rebuilt record object: keep the
          // binding and the allocation, re-upload nothing.
          binding.record = record
          continue
        }
        this.bind(record, match)
        if (binding !== undefined) {
          this.release(binding.storage)
        }
        textureCacheStats.deduplicated += 1
        this.changedIds.add(record.id)
        replaced = true
        continue
      }

      if (
        binding !== undefined &&
        binding.storage.references === 1 &&
        binding.storage.width === record.width &&
        binding.storage.height === record.height
      ) {
        // Unique same-size allocation: copy-on-write is unnecessary, so
        // rewrite in place and keep the binding object stable.
        const storage = binding.storage
        this.unindex(storage)
        writeDocumentTexture(storage.texture, record)
        storage.pixels = record.pixels
        storage.key = key
        this.index(storage)
        binding.record = record
        textureCacheStats.inPlaceUpdates += 1
        continue
      }

      const storage = this.createStorage(record, key)
      if (binding !== undefined) {
        this.release(binding.storage)
      }
      this.bind(record, storage)
      textureCacheStats.created += 1
      this.changedIds.add(record.id)
      replaced = true
    }

    for (const [id, binding] of [...this.bindings]) {
      if (!seen.has(id)) {
        this.bindings.delete(id)
        this.release(binding.storage)
        this.changedIds.add(id)
        replaced = true
      }
    }

    if (this.syncNormals(records, seen, document)) {
      replaced = true
    }

    return replaced
  }

  /**
   * Refresh per-id normal bindings (7t3.1). Plain/disabled/zero-strength
   * pages allocate nothing. Byte-identical sources keep their GPU texture
   * (in-place rewrite for same-size replacements); strength-only changes
   * keep the texture object but mark the id changed so materials rebuild
   * their uniform. Returns true when any effective binding changed.
   */
  private syncNormals(
    records: readonly TextureRecord[],
    seen: ReadonlySet<string>,
    document?: ProjectDocument,
  ): boolean {
    let changed = false
    for (const record of records) {
      const effective = effectiveTextureNormalMap(record)
      const existing = this.normals.get(record.id)
      if (effective === null) {
        if (existing !== undefined) {
          this.disposeNormal(existing)
          this.normals.delete(record.id)
          this.changedIds.add(record.id)
          changed = true
        }
        continue
      }
      // Height layers derive from the page's mapped-island field, so the
      // digest joins the identity check: a UV edit with identical height
      // bytes still re-derives. Without a document the whole page is one
      // island (direct cache callers / unit fixtures).
      let heightPixels: Uint8Array | null = null
      let islandIds: Int32Array | null = null
      let islandDigest: string | null = null
      let islandKey: string | null = null
      if (effective.kind === 'height') {
        if (document !== undefined) {
          // Reuse the island field when the UV inputs are unchanged
          // (7t3.10): rebuilding rasterizes every face on every height
          // sample sync, which dominates gesture latency at 1024x1024.
          islandKey = textureIslandKey(document, record)
          if (
            islandKey !== null &&
            existing !== undefined &&
            existing.kind === 'height' &&
            existing.islandKey === islandKey &&
            existing.islandIds !== null &&
            existing.islandIds !== undefined &&
            existing.islandDigest !== null &&
            existing.islandDigest !== undefined
          ) {
            islandIds = existing.islandIds
            islandDigest = existing.islandDigest
          } else {
            islandIds =
              buildTextureIslandIds(document, record.id) ??
              new Int32Array(record.width * record.height).fill(-1)
            islandDigest = islandIdsDigest(
              islandIds,
              record.width,
              record.height,
            )
          }
        } else {
          islandIds = new Int32Array(record.width * record.height)
          islandDigest = islandIdsDigest(
            islandIds,
            record.width,
            record.height,
          )
        }
      }
      if (
        existing !== undefined &&
        existing.sourceBytes === effective.sourceBytes &&
        existing.strength === effective.strength &&
        (effective.kind !== 'height' ||
          (existing.kind === 'height' &&
            existing.islandDigest === islandDigest))
      ) {
        continue
      }
      let decoded: Uint8Array | null
      if (effective.kind === 'height') {
        heightPixels = decodeHeightMapPixels(
          effective.sourceBytes,
          record.width,
          record.height,
        )
        if (heightPixels !== null) {
          const prevPixels = existing?.pixels ?? null
          const prevHeight = existing?.heightPixels ?? null
          const canIncrement =
            existing !== undefined &&
            existing.kind === 'height' &&
            prevPixels !== null &&
            prevHeight !== null &&
            prevHeight.length === heightPixels.length &&
            existing.islandDigest === islandDigest
          if (canIncrement && islandIds !== null) {
            // Incremental: recompute only changed texels + halo.
            const copy = prevPixels!.slice()
            const rect = heightChangeRect(
              prevHeight!,
              heightPixels,
              record.width,
              record.height,
            )
            if (rect !== null) {
              const dirty = dirtyHeightNormalRect(
                rect,
                record.width,
                record.height,
              )
              if (dirty !== null) {
                deriveHeightNormalsRegion(
                  heightPixels,
                  record.width,
                  record.height,
                  islandIds,
                  copy,
                  dirty,
                )
              }
            }
            decoded = copy
          } else {
            decoded = deriveHeightNormals(
              heightPixels,
              record.width,
              record.height,
              islandIds!,
            )
          }
        } else {
          decoded = null
        }
      } else {
        decoded = decodeNormalMapPixels(
          effective.sourceBytes,
          record.width,
          record.height,
        )
      }
      const strengthChanged =
        existing !== undefined && existing.strength !== effective.strength
      if (decoded === null) {
        // Corrupt declared bytes never fail a sync: render flat, remember
        // the exact bytes so the failure is not re-decoded every sync.
        if (
          existing === undefined ||
          existing.sourceBytes !== effective.sourceBytes ||
          existing.texture !== null
        ) {
          if (existing !== undefined) {
            this.disposeNormal(existing)
          }
          this.normals.set(record.id, {
            sourceBytes: effective.sourceBytes,
            strength: effective.strength,
            texture: null,
            pixels: null,
            kind: effective.kind,
            heightPixels,
            islandIds,
            islandDigest,
            islandKey,
          })
          this.changedIds.add(record.id)
          changed = true
        }
        continue
      }
      if (
        existing !== undefined &&
        existing.texture !== null &&
        existing.pixels !== null &&
        pixelsEqual(existing.pixels, decoded)
      ) {
        // Same direction field under a fresh record/bytes object.
        existing.sourceBytes = effective.sourceBytes
        existing.kind = effective.kind
        existing.heightPixels = heightPixels
        existing.islandIds = islandIds
        existing.islandDigest = islandDigest
        existing.islandKey = islandKey
        if (strengthChanged) {
          existing.strength = effective.strength
          this.changedIds.add(record.id)
          changed = true
        }
        continue
      }
      if (
        existing !== undefined &&
        existing.texture !== null &&
        existing.texture.image.width === record.width &&
        (existing.texture.image as { height?: number }).height === record.height
      ) {
        const image = existing.texture.image as { data: Uint8Array }
        // Bounded upload (7t3.10): once the GPU copy exists, a localized
        // edit rewrites only the changed texels plus a one-pixel halo
        // (document rows flipped into GPU rows) and uploads those rows
        // via `addUpdateRange`; anything large or pre-first-render takes
        // the full-page path. Strength-only changes never reach here.
        const rect =
          existing.pixels !== null
            ? normalChangeRect(
                existing.pixels,
                decoded,
                record.width,
                record.height,
              )
            : null
        const totalBytes = record.width * record.height * 4
        const rectBytes =
          rect === null ? totalBytes : rect.width * rect.height * 4
        if (
          rect !== null &&
          existing.uploaded === true &&
          image.data.length === decoded.length &&
          rectBytes <= (totalBytes * 3) / 4
        ) {
          for (let row = rect.y; row < rect.y + rect.height; row += 1) {
            const gpuRow = record.height - 1 - row
            const sourceStart = (row * record.width + rect.x) * 4
            const targetStart = (gpuRow * record.width + rect.x) * 4
            image.data.set(
              decoded.subarray(sourceStart, sourceStart + rect.width * 4),
              targetStart,
            )
            existing.texture.addUpdateRange(targetStart, rect.width * 4)
          }
          existing.texture.needsUpdate = true
          normalTextureCacheStats.partialUpdates += 1
          normalTextureCacheStats.partialUploadBytes += rectBytes
        } else {
          image.data = flipRgbaRows(decoded, record.width, record.height)
          existing.texture.needsUpdate = true
          normalTextureCacheStats.fullUploadBytes += decoded.length
        }
        existing.sourceBytes = effective.sourceBytes
        existing.pixels = decoded
        existing.kind = effective.kind
        existing.heightPixels = heightPixels
        existing.islandIds = islandIds
        existing.islandDigest = islandDigest
        existing.islandKey = islandKey
        normalTextureCacheStats.inPlaceUpdates += 1
        if (strengthChanged) {
          existing.strength = effective.strength
          this.changedIds.add(record.id)
          changed = true
        }
        continue
      }
      if (existing !== undefined) {
        this.disposeNormal(existing)
      }
      const texture = createNormalMapTexture(
        decoded,
        record.width,
        record.height,
        `${record.id}-normal`,
      )
      const state: NormalBindingState = {
        sourceBytes: effective.sourceBytes,
        strength: effective.strength,
        texture,
        pixels: decoded,
        kind: effective.kind,
        heightPixels,
        islandIds,
        islandDigest,
        islandKey,
        uploaded: false,
      }
      // Marks the first real GPU upload complete; partial row uploads
      // are only safe afterwards (a first upload allocates storage
      // that range-only sub-uploads would leave zeroed elsewhere).
      texture.onUpdate = () => {
        state.uploaded = true
      }
      this.normals.set(record.id, state)
      normalTextureCacheStats.created += 1
      this.changedIds.add(record.id)
      changed = true
    }
    for (const [id, state] of [...this.normals]) {
      if (!seen.has(id)) {
        this.disposeNormal(state)
        this.normals.delete(id)
        this.changedIds.add(id)
        changed = true
      }
    }
    return changed
  }

  private disposeNormal(state: NormalBindingState): void {
    if (state.texture !== null) {
      state.texture.dispose()
      state.texture = null
      normalTextureCacheStats.disposed += 1
    }
  }

  /** Effective normal binding for one page, or null for the flat path. */
  getNormal(textureId: string): TextureNormalBinding | null {
    const state = this.normals.get(textureId)
    if (state === undefined || state.texture === null || state.strength <= 0) {
      return null
    }
    return { texture: state.texture, strength: state.strength }
  }

  /** Normal-layer allocation accounting (plain pages report zero). */
  normalAllocations(): TextureCacheAllocations {
    let logicalBytes = 0
    let allocatedBytes = 0
    let distinctTextures = 0
    for (const state of this.normals.values()) {
      if (state.texture === null || state.pixels === null) continue
      logicalBytes += state.pixels.length
      allocatedBytes += state.pixels.length
      distinctTextures += 1
    }
    return {
      logicalIds: distinctTextures,
      distinctTextures,
      sharedIds: 0,
      logicalBytes,
      allocatedBytes,
    }
  }

  /**
   * Copy of the ids added, re-bound, resized or removed since the last
   * `clearChangedTextureIds()` (F03). `DocumentScene.sync` peeks at the
   * start of a sync and clears only after every part has settled, so a
   * throw mid-sync leaves the pending ids intact for the retry.
   */
  changedTextureIds(): ReadonlySet<string> {
    return new Set(this.changedIds)
  }

  /** Acknowledge pending changed ids; see `changedTextureIds()`. */
  clearChangedTextureIds(): void {
    this.changedIds.clear()
  }

  get(textureId: string): THREE.DataTexture | null {
    return this.bindings.get(textureId)?.storage.texture ?? null
  }

  /** Actual allocations versus the estimated per-id upload total. */
  allocations(): TextureCacheAllocations {
    let logicalBytes = 0
    let sharedIds = 0
    for (const binding of this.bindings.values()) {
      logicalBytes += binding.storage.width * binding.storage.height * 4
      if (binding.storage.references > 1) {
        sharedIds += 1
      }
    }
    let allocatedBytes = 0
    for (const storage of this.owned) {
      allocatedBytes += storage.width * storage.height * 4
    }
    return {
      logicalIds: this.bindings.size,
      distinctTextures: this.owned.size,
      sharedIds,
      logicalBytes,
      allocatedBytes,
    }
  }

  dispose(): void {
    for (const storage of [...this.owned]) {
      this.disposeStorage(storage)
    }
    for (const state of this.normals.values()) {
      this.disposeNormal(state)
    }
    this.normals.clear()
    this.bindings.clear()
    this.storages.clear()
    this.changedIds.clear()
  }

  /**
   * Prefer the id's own allocation when it already holds these pixels, then
   * scan the fingerprint bucket. Bucket hits are verified byte-for-byte, so
   * forced or accidental fingerprint collisions never merge unequal
   * payloads.
   */
  private findStorage(
    record: TextureRecord,
    fingerprint: string,
    binding: TextureBinding | undefined,
  ): TextureStorage | null {
    if (
      binding !== undefined &&
      binding.storage.width === record.width &&
      binding.storage.height === record.height &&
      pixelsEqual(binding.storage.pixels, record.pixels)
    ) {
      return binding.storage
    }
    const bucket = this.storages.get(textureStorageKey(record, fingerprint))
    if (bucket === undefined) {
      return null
    }
    for (const storage of bucket) {
      if (storage.width !== record.width || storage.height !== record.height) {
        continue
      }
      if (pixelsEqual(storage.pixels, record.pixels)) {
        return storage
      }
    }
    return null
  }

  private createStorage(record: TextureRecord, key: string): TextureStorage {
    const storage: TextureStorage = {
      texture: createDocumentTexture(record),
      width: record.width,
      height: record.height,
      pixels: record.pixels,
      key,
      references: 0,
      disposed: false,
    }
    this.owned.add(storage)
    this.index(storage)
    return storage
  }

  private bind(record: TextureRecord, storage: TextureStorage): void {
    storage.references += 1
    this.bindings.set(record.id, { record, storage })
  }

  private release(storage: TextureStorage): void {
    storage.references -= 1
    if (storage.references <= 0) {
      this.disposeStorage(storage)
    }
  }

  private disposeStorage(storage: TextureStorage): void {
    if (storage.disposed) {
      return
    }
    storage.disposed = true
    this.unindex(storage)
    this.owned.delete(storage)
    storage.texture.dispose()
    textureCacheStats.disposed += 1
  }

  private index(storage: TextureStorage): void {
    let bucket = this.storages.get(storage.key)
    if (bucket === undefined) {
      bucket = new Set<TextureStorage>()
      this.storages.set(storage.key, bucket)
    }
    bucket.add(storage)
  }

  private unindex(storage: TextureStorage): void {
    const bucket = this.storages.get(storage.key)
    if (bucket === undefined) {
      return
    }
    bucket.delete(storage)
    if (bucket.size === 0) {
      this.storages.delete(storage.key)
    }
  }
}

/**
 * Document pixels are top-row-first. Flip rows when uploading so Three.js
 * lower-left UVs (`v = 1 - documentV`) sample the matching image row.
 */
function flipDocumentRows(record: TextureRecord): Uint8Array {
  const rowBytes = record.width * 4
  const flipped = new Uint8Array(record.pixels.length)

  for (let row = 0; row < record.height; row += 1) {
    const source = row * rowBytes
    const target = (record.height - 1 - row) * rowBytes
    flipped.set(record.pixels.subarray(source, source + rowBytes), target)
  }

  return flipped
}

/**
 * Decode immutable normal-map PNG source bytes to top-row-first RGBA
 * (alpha ignored/forced opaque, RGB verbatim). Returns null for corrupt
 * bytes, non-8-bit/non-RGB(A) sources or dimension mismatches — callers
 * fall back to the flat geometric path rather than failing the sync.
 */
export function decodeNormalMapPixels(
  sourceBytes: Uint8Array,
  width: number,
  height: number,
): Uint8Array | null {
  let decoded: ReturnType<typeof decodePngBytes>
  try {
    decoded = decodePngBytes(sourceBytes)
  } catch {
    return null
  }
  if (
    decoded.depth !== 8 ||
    (decoded.channels !== 3 && decoded.channels !== 4) ||
    decoded.width !== width ||
    decoded.height !== height
  ) {
    return null
  }
  if (decoded.data.length !== width * height * decoded.channels) {
    return null
  }
  const pixels = new Uint8Array(width * height * 4)
  if (decoded.channels === 4) {
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = decoded.data[index]!
      pixels[index + 1] = decoded.data[index + 1]!
      pixels[index + 2] = decoded.data[index + 2]!
      pixels[index + 3] = 255
    }
  } else {
    for (let source = 0, target = 0; target < pixels.length; ) {
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = 255
    }
  }
  return pixels
}

/** Flip RGBA rows once (top-first source -> lower-left UV sampling). */
export function flipRgbaRows(
  pixels: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rowBytes = width * 4
  const flipped = new Uint8Array(pixels.length)
  for (let row = 0; row < height; row += 1) {
    const source = row * rowBytes
    flipped.set(
      pixels.subarray(source, source + rowBytes),
      (height - 1 - row) * rowBytes,
    )
  }
  return flipped
}

/**
 * Create the linear-data GPU texture for one normal layer: row-flipped
 * exactly once, `NoColorSpace` (sRGB decoding would corrupt the vector
 * data), nearest sampling, no mipmaps. Independent per texture id —
 * equal paint never implies equal normals.
 */
export function createNormalMapTexture(
  pixels: Uint8Array,
  width: number,
  height: number,
  name: string,
): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    flipRgbaRows(pixels, width, height),
    width,
    height,
    THREE.RGBAFormat,
  )
  texture.name = name
  texture.colorSpace = THREE.NoColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

/**
 * Diagnostic counters for normal-layer GPU allocations (7t3.1) and
 * upload volume (7t3.10): `partialUploadBytes` sums the row ranges
 * queued via `addUpdateRange` for localized edits; `fullUploadBytes`
 * sums whole-page re-uploads on the in-place path (first creations are
 * counted by `created`, not here).
 */
export const normalTextureCacheStats = {
  created: 0,
  inPlaceUpdates: 0,
  disposed: 0,
  partialUpdates: 0,
  partialUploadBytes: 0,
  fullUploadBytes: 0,
}

/**
 * Bounding rect (document coordinates, top row first) of texels that
 * differ between two decoded RGBA fields, expanded by a one-pixel halo
 * and clamped to the page. Null when the fields are equal or their
 * lengths do not match the page. The halo matches the neighbor
 * footprint of height-derived normals.
 */
export function normalChangeRect(
  before: Uint8Array,
  after: Uint8Array,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } | null {
  if (
    before.length !== width * height * 4 ||
    after.length !== width * height * 4
  ) {
    return null
  }
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4
    for (let x = 0; x < width; x += 1) {
      const o = row + x * 4
      if (
        before[o] !== after[o] ||
        before[o + 1] !== after[o + 1] ||
        before[o + 2] !== after[o + 2] ||
        before[o + 3] !== after[o + 3]
      ) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX === -1) {
    return null
  }
  const x0 = Math.max(0, minX - 1)
  const y0 = Math.max(0, minY - 1)
  const x1 = Math.min(width - 1, maxX + 1)
  const y1 = Math.min(height - 1, maxY + 1)
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }
}

/** Effective normal binding resolved for one texture id at material build. */
export interface TextureNormalBinding {
  texture: THREE.DataTexture
  strength: number
}

interface NormalBindingState {
  sourceBytes: Uint8Array
  strength: number
  texture: THREE.DataTexture | null
  /** Decoded top-row-first RGBA last uploaded, or null when undecodable. */
  pixels: Uint8Array | null
  /** Source kind last resolved; height states carry derivation inputs. */
  kind?: 'png' | 'height'
  heightPixels?: Uint8Array | null
  islandIds?: Int32Array | null
  islandDigest?: string | null
  /** True after the first real GPU upload (via `texture.onUpdate`). */
  uploaded?: boolean
  /** UV-input fingerprint justifying reuse of `islandIds` (7t3.10). */
  islandKey?: string | null
}

/**
 * Fingerprint of everything `buildTextureIslandIds` reads for one page:
 * page dimensions/kind plus, in document order, each referencing face's
 * slot and exact UV float bits. Null when a referencing face carries no
 * UV loop (caller falls back to a full rebuild, preserving behavior).
 */
function textureIslandKey(
  document: ProjectDocument,
  record: TextureRecord,
): string | null {
  let hash = 0x811c9dc5
  const mix = (value: number): void => {
    hash ^= value & 0xff
    hash = Math.imul(hash, 0x01000193)
    hash ^= (value >> 8) & 0xff
    hash = Math.imul(hash, 0x01000193)
    hash ^= (value >> 16) & 0xff
    hash = Math.imul(hash, 0x01000193)
    hash ^= (value >> 24) & 0xff
    hash = Math.imul(hash, 0x01000193)
  }
  const floatBuffer = new ArrayBuffer(8)
  const floatView = new DataView(floatBuffer)
  const mixFloat = (value: number): void => {
    floatView.setFloat64(0, value, true)
    mix(floatView.getUint32(0, true))
    mix(floatView.getUint32(4, true))
  }
  mix(record.width)
  mix(record.height)
  for (const byte of (record.kind ?? '').split('')) {
    mix(byte.charCodeAt(0))
  }
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== record.id) continue
      const uvs = (face as { uvs?: ReadonlyArray<{ u: number; v: number }> }).uvs
      if (uvs === undefined || uvs === null) return null
      mix(face.slot ?? 0)
      mix(uvs.length)
      for (const uv of uvs) {
        mixFloat(uv.u)
        mixFloat(uv.v)
      }
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function createDocumentTexture(record: TextureRecord): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    flipDocumentRows(record),
    record.width,
    record.height,
    THREE.RGBAFormat,
  )
  texture.name = record.id
  texture.colorSpace = THREE.SRGBColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

/**
 * Create a transient preview texture from decoded PNG pixels
 * (top-row-first RGBA), following the document texture convention:
 * rows flipped for Three.js lower-left UVs, SRGB, nearest sampling.
 * Used only for viewport preview overrides; never persisted.
 */
export function createSheetPreviewTexture(
  pixels: Uint8Array,
  width: number,
  height: number,
): THREE.DataTexture {
  return createDocumentTexture({
    id: 'sheet-preview',
    ownerPartId: '',
    width,
    height,
    pixels,
  } as TextureRecord)
}

/** Refresh an existing same-size DataTexture after a pixel edit. */
function writeDocumentTexture(
  texture: THREE.DataTexture,
  record: TextureRecord,
): void {
  const image = texture.image as { data: Uint8Array }
  image.data = flipDocumentRows(record)
  texture.needsUpdate = true
}

function createMaterial(
  info: DerivedMaterialInfo,
  textureFor: (textureId: string) => THREE.Texture | null,
  lighting: DitheredLightingState,
  vertexSnap: VertexSnapState,
  restTransform: RestTransformUniforms,
  normalFor?: (textureId: string) => TextureNormalBinding | null,
  cinematic?: CinematicMaterialOverride,
  contactAO?: ContactAOMaterialOverride,
): THREE.Material {
  const texture = info.textureId === null ? null : textureFor(info.textureId)
  const alpha = info.baseColor[3] / 255
  const color =
    texture === null
      ? new THREE.Color().setRGB(
          info.baseColor[0] / 255,
          info.baseColor[1] / 255,
          info.baseColor[2] / 255,
          THREE.SRGBColorSpace,
        )
      : new THREE.Color(1, 1, 1)

  // M1: unlit surfaces render flat (no dither bands/light direction).
  // M3: textured unlit surfaces tint via basic material colour (three
  // multiplies map × colour); components are linear verbatim.
  // M4: explicit modes map to native basic flags; unspecified = legacy.
  if (info.unlit) {
    const basic = new THREE.MeshBasicMaterial({
      name: info.key,
      color:
        texture !== null && info.mapTint !== null
          ? new THREE.Color(info.mapTint[0], info.mapTint[1], info.mapTint[2])
          : color,
      map: texture,
      transparent: alpha < 1,
      opacity: alpha,
    })
    if (info.alphaMode === 'MASK') {
      basic.alphaTest = info.alphaCutoff ?? 0.5
      basic.transparent = false
      basic.depthWrite = true
    } else if (info.alphaMode === 'BLEND') {
      basic.transparent = true
      basic.depthWrite = false
    } else if (info.alphaMode === 'OPAQUE') {
      basic.transparent = false
      basic.alphaTest = 0
      basic.opacity = 1
    }
    return basic
  }

  const litAlpha =
    info.alphaMode === 'MASK'
      ? { alphaMode: 2 as const, alphaCutoff: info.alphaCutoff ?? 0.5, transparent: false, depthWrite: true }
      : info.alphaMode === 'BLEND'
        ? { alphaMode: 3 as const, alphaCutoff: undefined, transparent: true, depthWrite: false }
        : info.alphaMode === 'OPAQUE'
          ? { alphaMode: 1 as const, alphaCutoff: undefined, transparent: false, depthWrite: undefined }
          : { alphaMode: 0 as const, alphaCutoff: undefined, transparent: alpha < 1, depthWrite: undefined }

  const normalBinding =
    info.textureId === null || normalFor === undefined
      ? null
      : normalFor(info.textureId)

  return createDitheredLightingMaterial({
    name: info.key,
    color,
    // M2: stored triple is already linear — working-space components verbatim.
    // M05: strength multiplies the triple exactly once here (preview);
    // GLB export keeps the raw triple until M06 maps strength separately.
    emissive:
      info.emissive === null
        ? undefined
        : new THREE.Color(
            info.emissive[0] * info.emissiveStrength,
            info.emissive[1] * info.emissiveStrength,
            info.emissive[2] * info.emissiveStrength,
          ),
    mapTint:
      info.mapTint === null
        ? undefined
        : new THREE.Color(info.mapTint[0], info.mapTint[1], info.mapTint[2]),
    alphaMode: litAlpha.alphaMode,
    alphaCutoff: litAlpha.alphaCutoff,
    metallic: info.metallic,
    roughness: info.roughness,
    opacity: alpha,
    transparent: litAlpha.transparent,
    depthWrite: litAlpha.depthWrite,
    texture,
    // 7t3.1: lit path only — unlit materials returned above stay flat.
    normalTexture: normalBinding?.texture ?? null,
    normalStrength: normalBinding?.strength ?? 0,
    lighting,
    vertexSnap,
    restTransform,
    // 3.15: persisted per-material cinematic overrides; absent keeps the
    // documented shader defaults (emissive bypass on, isolation off,
    // bands/strength inherited from the scene record).
    cinematic,
    contactAO,
  })
}

/** One contiguous draw range over non-indexed vertices (l5j.1). */
export interface GeometryDrawRun {
  /** First vertex of the run in the non-indexed position buffer. */
  startVertex: number
  /** Vertex count; always a multiple of three (whole triangles). */
  vertexCount: number
  /** Index into the derived materials list. */
  materialIndex: number
}

/**
 * Coalesce adjacent face spans into draw runs (l5j.1): a run extends
 * while the next span shares the resolved material index and starts
 * exactly where the previous span ended. Gaps, unresolved material keys
 * and material changes flush the current run. Span order and triangle
 * order are untouched, so `derived.faceSpans` / `derived.triangles`
 * remain the picking authority (see meshGeometry `readPartHit`).
 */
export function coalesceFaceSpans(
  faceSpans: readonly Pick<
    DerivedFaceSpan,
    'start' | 'count' | 'materialKey'
  >[],
  materialIndexByKey: ReadonlyMap<string, number>,
): GeometryDrawRun[] {
  const runs: GeometryDrawRun[] = []
  let runStart = 0
  let runCount = 0
  let runMaterial = -1
  const flush = (): void => {
    if (runCount > 0) {
      runs.push({
        startVertex: runStart,
        vertexCount: runCount,
        materialIndex: runMaterial,
      })
    }
    runCount = 0
  }
  for (const span of faceSpans) {
    const materialIndex = materialIndexByKey.get(span.materialKey)
    // Non-indexed group units are vertices, three per triangle.
    const startVertex = span.start * 3
    const vertexCount = span.count * 3
    if (materialIndex === undefined || vertexCount <= 0) {
      flush()
      continue
    }
    if (
      runCount > 0 &&
      materialIndex === runMaterial &&
      startVertex === runStart + runCount
    ) {
      runCount += vertexCount
      continue
    }
    flush()
    runStart = startVertex
    runCount = vertexCount
    runMaterial = materialIndex
  }
  flush()
  return runs
}

/**
 * l5j.2 instance batching. Repeated single-material opaque solid parts are
 * verified byte-identical (geometry layout + attribute bytes + effective
 * material state) and drawn through one shared InstancedMesh. Every part
 * keeps its canonical mesh (picking, bounds, outlines, handles); only the
 * render submission is shared.
 */

/** Live per-slot handle stored on a batched `PartObject`. */
export interface InstanceSlot {
  readonly slot: number
  writePosedMatrix(matrix: THREE.Matrix4): void
  writeRestMatrix(matrix: THREE.Matrix4): void
}

/** Diagnostic snapshot of one live batch (tests/probes). */
export interface InstanceBatchView {
  key: string
  /** Slot index to part id, in slot order. */
  partIds: readonly string[]
  partIdToSlot: ReadonlyMap<string, number>
  object: THREE.InstancedMesh
  geometry: THREE.BufferGeometry
  /** Triangles per instance (base geometry). */
  triangleCount: number
  instanceCount: number
}

/** Float32 bit pattern of one number, exact for hashing attribute bytes. */
const floatBitsScratch = new Float32Array(1)
const floatBitsView = new Int32Array(floatBitsScratch.buffer)

function floatBits(value: number): number {
  floatBitsScratch[0] = value
  return floatBitsView[0]!
}

const instanceGeometrySignatureCache = new WeakMap<
  THREE.BufferGeometry,
  string
>()

/**
 * Hash shortlist key for one derived geometry: attribute layout (name,
 * itemSize, normalized flag, count) plus a 64-bit content hash and the
 * draw-group layout. Matches are always confirmed by
 * `instanceGeometryBytesEqual`; this only buckets candidates.
 */
export function instanceGeometrySignature(
  derived: DerivedPartGeometry,
): string {
  const geometry = derived.geometry
  const cached = instanceGeometrySignatureCache.get(geometry)
  if (cached !== undefined) {
    return cached
  }
  const names = Object.keys(geometry.attributes).sort()
  const chunks: string[] = []
  for (const name of names) {
    const attribute = geometry.attributes[name] as THREE.BufferAttribute
    const array = attribute.array as ArrayLike<number>
    let laneA = 0x811c9dc5
    let laneB = 0x9e3779b9
    for (let index = 0; index < array.length; index += 1) {
      const bits = floatBits(array[index]!)
      laneA = Math.imul(laneA ^ bits, 0x01000193)
      laneB = (laneB + bits) | 0
      laneB = Math.imul(laneB ^ (laneB >>> 15), 0x85ebca6b)
    }
    chunks.push(
      `${name}:${attribute.itemSize}:${attribute.normalized ? 1 : 0}:` +
        `${attribute.count}:${array.length}:` +
        `${(laneA >>> 0).toString(36)}:${(laneB >>> 0).toString(36)}`,
    )
  }
  chunks.push(
    `groups:${geometry.groups
      .map((group) => `${group.start}/${group.count}/${group.materialIndex ?? -1}`)
      .join(',')}`,
  )
  const signature = chunks.join('|')
  instanceGeometrySignatureCache.set(geometry, signature)
  return signature
}

function numberArraysEqual(
  left: ArrayLike<number>,
  right: ArrayLike<number>,
): boolean {
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

/**
 * Full byte comparison of two derived geometries (attribute layout, every
 * attribute value and the group ranges). Used after the hash shortlist so a
 * collision can never merge unequal payloads.
 */
export function instanceGeometryBytesEqual(
  left: DerivedPartGeometry,
  right: DerivedPartGeometry,
): boolean {
  const leftGeometry = left.geometry
  const rightGeometry = right.geometry
  const leftNames = Object.keys(leftGeometry.attributes).sort()
  const rightNames = Object.keys(rightGeometry.attributes).sort()
  if (leftNames.length !== rightNames.length) {
    return false
  }
  for (let index = 0; index < leftNames.length; index += 1) {
    if (leftNames[index] !== rightNames[index]) {
      return false
    }
  }
  for (const name of leftNames) {
    const a = leftGeometry.attributes[name] as THREE.BufferAttribute
    const b = rightGeometry.attributes[name] as THREE.BufferAttribute
    if (
      a.itemSize !== b.itemSize ||
      a.normalized !== b.normalized ||
      a.count !== b.count ||
      a.array.constructor !== b.array.constructor
    ) {
      return false
    }
    if (!numberArraysEqual(a.array as ArrayLike<number>, b.array as ArrayLike<number>)) {
      return false
    }
  }
  if (leftGeometry.groups.length !== rightGeometry.groups.length) {
    return false
  }
  for (let index = 0; index < leftGeometry.groups.length; index += 1) {
    const a = leftGeometry.groups[index]!
    const b = rightGeometry.groups[index]!
    if (
      a.start !== b.start ||
      a.count !== b.count ||
      a.materialIndex !== b.materialIndex
    ) {
      return false
    }
  }
  return true
}

/** Whether a built part's materials still satisfy grouped opaque rendering. */
function renderIndexMaterialFallback(
  info: DerivedMaterialInfo,
  material: THREE.Material,
): RenderIndexFallbackReason | null {
  const infoReason = renderIndexEligibilityForMaterialInfo(info)
  if (infoReason !== null) {
    return infoReason
  }
  if (
    !(material instanceof THREE.ShaderMaterial) ||
    material.uniforms.uRestMatrix === undefined
  ) {
    return 'unsupported-material'
  }
  if (material.transparent) {
    return 'transparent'
  }
  if (material.alphaTest > 0) {
    return 'cutout'
  }
  if (material.depthWrite !== true) {
    return 'transparent'
  }
  if (
    material.depthTest === false ||
    material.blending !== THREE.NormalBlending ||
    material.opacity !== 1 ||
    material.visible === false ||
    material.stencilWrite === true
  ) {
    return 'unsupported-material'
  }
  return null
}

/**
 * Effective render state that must match before parts may share one
 * instance material: the derived material key (colour, sidedness, unlit,
 * emissive, tint, alpha mode/cutoff, metallic/roughness) plus the native
 * Three.js flags the material factory sets from it.
 */
function instanceMaterialStateKey(
  info: DerivedMaterialInfo,
  material: THREE.Material,
): string {
  return [
    info.key,
    material.side,
    material.transparent ? 1 : 0,
    material.depthWrite ? 1 : 0,
    material.alphaTest,
  ].join('|')
}

/**
 * Only opaque single-material solid parts participate: no texture, no
 * legacy unlit basic material, no blend/mask alpha, fully opaque base
 * colour and the dithered-lighting shader (which carries the instanced
 * rest path).
 */
function isEligibleInstanceMaterial(
  info: DerivedMaterialInfo,
  material: THREE.Material,
): boolean {
  if (info.textureId !== null || info.unlit) {
    return false
  }
  if (info.alphaMode !== null && info.alphaMode !== 'OPAQUE') {
    return false
  }
  if (info.baseColor[3] !== 255) {
    return false
  }
  if (!(material instanceof THREE.ShaderMaterial)) {
    return false
  }
  if (material.uniforms.uRestMatrix === undefined) {
    return false
  }
  // 3.15: one instance batch shares a single shader material, so parts
  // carrying non-default per-material cinematic overrides stay ordinary
  // meshes instead of silently inheriting the first member's overrides.
  const u = material.uniforms
  return !(
    u.uCinematicEmissiveBypass?.value !== 1 ||
    u.uCinematicLocalIsolation?.value !== 0 ||
    u.uCinematicMatBands?.value !== 0 ||
    u.uCinematicMatStrength?.value !== -1
  )
}

const INSTANCE_TRANSFORM_TOLERANCE = 1e-4

/**
 * Whether a matrix is a supported instance transform: finite, orthogonal
 * columns (no shear) with a positive determinant. Scale may be nonuniform —
 * the instanced vertex shader divides normals by the squared column lengths,
 * which is exactly the inverse-transpose for any R * S with per-axis scale.
 * Mirrored (negative determinant) and sheared parts stay ordinary meshes.
 */
export function isSupportedInstanceTransform(matrix: THREE.Matrix4): boolean {
  const e = matrix.elements
  for (let index = 0; index < 16; index += 1) {
    if (!Number.isFinite(e[index]!)) {
      return false
    }
  }
  const x0 = Math.hypot(e[0]!, e[1]!, e[2]!)
  const x1 = Math.hypot(e[4]!, e[5]!, e[6]!)
  const x2 = Math.hypot(e[8]!, e[9]!, e[10]!)
  const principal = Math.max(x0, x1, x2)
  if (!(principal > 1e-9) || !Number.isFinite(principal)) {
    return false
  }
  const tolerance = principal * principal * INSTANCE_TRANSFORM_TOLERANCE
  const dot01 = e[0]! * e[4]! + e[1]! * e[5]! + e[2]! * e[6]!
  const dot02 = e[0]! * e[8]! + e[1]! * e[9]! + e[2]! * e[10]!
  const dot12 = e[4]! * e[8]! + e[5]! * e[9]! + e[6]! * e[10]!
  if (
    Math.abs(dot01) > tolerance ||
    Math.abs(dot02) > tolerance ||
    Math.abs(dot12) > tolerance
  ) {
    return false
  }
  return matrix.determinant() > 0
}

function copyInstanceGeometry(
  source: THREE.BufferGeometry,
): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  for (const [name, attribute] of Object.entries(source.attributes)) {
    const typed = attribute as THREE.BufferAttribute
    const array = (typed.array as Float32Array).slice()
    geometry.setAttribute(
      name,
      new THREE.BufferAttribute(array, typed.itemSize, typed.normalized),
    )
  }
  for (const group of source.groups) {
    geometry.addGroup(group.start, group.count, group.materialIndex)
  }
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

class LiveInstanceSlot implements InstanceSlot {
  constructor(
    private readonly batch: LiveInstanceBatch,
    readonly slot: number,
  ) {}

  writePosedMatrix(matrix: THREE.Matrix4): void {
    this.batch.writePosedMatrix(this.slot, matrix)
  }

  writeRestMatrix(matrix: THREE.Matrix4): void {
    this.batch.writeRestMatrix(this.slot, matrix)
  }
}

/**
 * One shared InstancedMesh. Owns independent copies of the base geometry
 * and material so disposal never touches a part's canonical resources.
 */
class LiveInstanceBatch {
  readonly key: string
  readonly object: THREE.InstancedMesh
  readonly geometry: THREE.BufferGeometry
  readonly material: THREE.Material
  readonly slotToPartId: string[] = []
  readonly partIdToSlot = new Map<string, number>()
  readonly slots: LiveInstanceSlot[] = []
  private readonly restAttribute: THREE.InstancedBufferAttribute
  dirtyBounds = true

  constructor(
    key: string,
    members: readonly PartObject[],
    lighting: DitheredLightingState,
    vertexSnap: VertexSnapState,
  ) {
    this.key = key
    const reference = members[0]!
    const referenceGeometry = reference.derived.geometry
    const info = reference.derived.materials[0]!
    this.geometry = copyInstanceGeometry(referenceGeometry)
    this.restAttribute = new THREE.InstancedBufferAttribute(
      new Float32Array(members.length * 16),
      16,
    )
    this.geometry.setAttribute('instanceRestMatrix', this.restAttribute)
    this.material = createMaterial(
      info,
      () => null,
      lighting,
      vertexSnap,
      createRestTransformUniforms(),
    )
    if (info.twoSided) {
      this.material.side = THREE.DoubleSide
    }
    this.object = new THREE.InstancedMesh(
      this.geometry,
      this.material,
      members.length,
    )
    this.object.name = `InstanceBatch:${key}`
    this.object.userData = { ...this.object.userData, instanceBatch: true }
    this.object.matrixAutoUpdate = false
    this.object.matrix.identity()
    this.object.matrixWorldNeedsUpdate = true

    members.forEach((member, slot) => {
      const instanceSlot = new LiveInstanceSlot(this, slot)
      this.slots.push(instanceSlot)
      this.slotToPartId.push(member.partId)
      this.partIdToSlot.set(member.partId, slot)
      member.instance = instanceSlot
      this.writePosedMatrix(slot, member.object.matrix)
      this.writeRestMatrix(slot, member.restMatrix)
    })
    this.object.computeBoundingSphere()
    this.dirtyBounds = false
  }

  get triangleCount(): number {
    const position = this.geometry.getAttribute('position')
    return position === undefined ? 0 : position.count / 3
  }

  matches(members: readonly PartObject[]): boolean {
    if (members.length !== this.slotToPartId.length) {
      return false
    }
    for (let slot = 0; slot < members.length; slot += 1) {
      if (members[slot]!.partId !== this.slotToPartId[slot]) {
        return false
      }
    }
    return true
  }

  writePosedMatrix(slot: number, matrix: THREE.Matrix4): void {
    this.object.setMatrixAt(slot, matrix)
    this.object.instanceMatrix.needsUpdate = true
    this.dirtyBounds = true
  }

  writeRestMatrix(slot: number, matrix: THREE.Matrix4): void {
    matrix.toArray(this.restAttribute.array as Float32Array, slot * 16)
    this.restAttribute.needsUpdate = true
  }

  refreshBounds(): void {
    if (!this.dirtyBounds) {
      return
    }
    this.object.computeBoundingSphere()
    this.dirtyBounds = false
  }

  dispose(): void {
    this.object.removeFromParent()
    this.object.dispose()
    this.geometry.dispose()
    this.material.dispose()
  }
}

/** Build a renderable, raycastable mesh from one document part. */
export function createPartObject(
  part: PartRecord,
  options: CreatePartObjectOptions = {},
): PartObject {
  const derived = derivePartGeometry(part, options.document?.materials)
  const textureFor = options.textureFor ?? (() => null)
  // Record the effective binding each derived texture id actually
  // resolved to at build time (F03). `DocumentScene`'s lookup is a pure
  // preview-then-cache read, so every material sharing an id captures
  // the same instance; the first capture wins for stateful factories.
  const textureBindings = new Map<string, THREE.Texture | null>()
  const recordingTextureFor = (textureId: string): THREE.Texture | null => {
    const texture = textureFor(textureId)
    if (!textureBindings.has(textureId)) {
      textureBindings.set(textureId, texture)
    }
    return texture
  }
  const normalBindings = new Map<string, TextureNormalBinding | null>()
  const recordingNormalFor =
    options.normalFor === undefined
      ? undefined
      : (textureId: string): TextureNormalBinding | null => {
          const binding = options.normalFor!(textureId)
          if (!normalBindings.has(textureId)) {
            normalBindings.set(textureId, binding)
          }
          return binding
        }
  const lighting = options.lighting ?? createDitheredLightingState()
  const vertexSnap = options.vertexSnap ?? createVertexSnapState(false)
  // D02 rest matrix: committed world placement with pose overrides
  // excluded (outer pivot/capture transforms never enter). DocumentScene
  // passes a matrix composed with its shared group lookup; standalone
  // builds derive it without a lookup here.
  const restMatrix =
    options.restMatrix ??
    (options.document !== undefined
      ? createPartWorldMatrix(part, options.document)
      : createNodeLocalMatrix(part))
  const restTransform = createRestTransformUniforms(restMatrix)
  const materials: THREE.Material[] = []
  const materialIndexByKey = new Map<string, number>()

  for (const info of derived.materials) {
    materialIndexByKey.set(info.key, materials.length)
    const material = createMaterial(
      info,
      recordingTextureFor,
      lighting,
      vertexSnap,
      restTransform,
      recordingNormalFor,
      materialCinematicOverride(info, options.document?.materials),
      info.materialId === null
        ? undefined
        : options.contactAOOverrides?.[info.materialId],
    )
    if (info.twoSided) {
      material.side = THREE.DoubleSide
    }
    materials.push(material)
  }

  if (materials.length === 0) {
    materials.push(new THREE.MeshLambertMaterial({ flatShading: true }))
  }

  if (derived.renderIndex !== null) {
    for (let index = 0; index < derived.materials.length; index += 1) {
      const reason = renderIndexMaterialFallback(
        derived.materials[index]!,
        materials[index]!,
      )
      if (reason !== null) {
        derived.renderIndex = null
        derived.renderFallback = reason
        break
      }
    }
  }
  if (derived.renderIndex !== null) {
    // Render-only grouped index: whole triangles grouped stably by resolved
    // material index; canonical attributes/spans/triangles stay untouched.
    applyRenderIndexToGeometry(derived)
  } else {
    for (const run of coalesceFaceSpans(
      derived.faceSpans,
      materialIndexByKey,
    )) {
      // Adjacent same-material spans share one GPU group (l5j.1); span and
      // triangle order stay per face for picking.
      derived.geometry.addGroup(
        run.startVertex,
        run.vertexCount,
        run.materialIndex,
      )
    }
  }

  renderBatchingStats.partsBuilt += 1
  renderBatchingStats.canonicalTriangles += derived.triangles.length
  if (derived.renderIndex !== null) {
    renderBatchingStats.groupedParts += 1
    renderBatchingStats.groupedTriangles += derived.triangles.length
    if (derived.renderIndex.usesUint32) {
      renderBatchingStats.uint32IndexBuffers += 1
    } else {
      renderBatchingStats.uint16IndexBuffers += 1
    }
  } else if (derived.renderFallback !== null) {
    renderBatchingStats.fallbackParts += 1
    renderBatchingStats.fallbackReasons[derived.renderFallback] += 1
  } else {
    renderBatchingStats.identityParts += 1
  }

  const worldMatrix =
    options.worldMatrix ??
    (options.document !== undefined
      ? createPartWorldMatrix(part, options.document, options.poseOverrides)
      : createNodeLocalMatrix(part, options.poseOverrides?.get(part.id)))

  const object = new THREE.Mesh(derived.geometry, materials)
  object.name = part.name
  object.userData = { ...object.userData, partId: part.id }
  object.matrixAutoUpdate = false
  object.matrix.copy(worldMatrix)
  object.matrixWorldNeedsUpdate = true

  let disposed = false

  return {
    partId: part.id,
    part,
    object,
    derived,
    materials,
    transformKey: worldMatrix.elements.join(','),
    renderKey: partRenderKey(part, options.document?.materials),
    ...(options.contactAOOverrideKey === undefined
      ? {}
      : { contactAOOverrideKey: options.contactAOOverrideKey }),
    textureBindings,
    normalBindings,
    restMatrix: restMatrix.clone(),
    restTransform,
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      derived.geometry.dispose()
      releaseRenderIndex(derived)
      for (const material of materials) {
        material.dispose()
      }
    },
  }
}

/** Default socket guide axis length (meters) when no spanM is authored. */
export const SOCKET_GUIDE_DEFAULT_AXIS_LENGTH = 0.5

export function socketGuideAxisLength(socket: AssetSocket): number {
  return socket.spanM ?? SOCKET_GUIDE_DEFAULT_AXIS_LENGTH
}

function socketLabelSprite(text: string, axisLength: number): THREE.Sprite {
  const canvas = document.createElement('canvas') as unknown as HTMLCanvasElement
  canvas.width = 256
  canvas.height = 64
  const context = canvas.getContext('2d') as unknown as CanvasRenderingContext2D
  context.fillStyle = 'rgba(12, 16, 24, 0.72)'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.font = 'bold 30px sans-serif'
  context.fillStyle = '#ffd75e'
  context.fillText(text, 10, 42)
  const texture = new THREE.CanvasTexture(canvas)
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  })
  const sprite = new THREE.Sprite(material)
  sprite.scale.set(axisLength * 1.8, axisLength * 0.45, 1)
  sprite.position.y = axisLength * 0.85
  sprite.renderOrder = 999
  return sprite
}

/**
 * Editor-only socket guides (A2): per socket group, an axes helper sized
 * by spanM, a name label sprite, and an invisible pick proxy carrying
 * `userData.socketGroupId`. Guides live in their own overlay root —
 * never in the part-mesh graph the exporter/renderer builds from the
 * document — so GLB and render_scene can never contain guide geometry.
 */
export function createSocketGuides(
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  groupsById?: ReadonlyMap<string, GroupRecord>,
): THREE.Group {
  const root = new THREE.Group()
  root.name = 'SocketGuides'
  root.userData.editorOnly = true
  const groupIndex = groupsById ?? new Map(document.groups.map((group) => [group.id, group]))
  const insideMarkedProp = (group: GroupRecord): boolean => {
    let current: GroupRecord | undefined = group
    while (current !== undefined) {
      if (current.extras?.modlerProp === 1) return true
      current = current.parentGroupId === null ? undefined : groupIndex.get(current.parentGroupId)
    }
    return false
  }
  for (const group of document.groups) {
    const socket = socketOf(group)
    if (socket === null) {
      continue
    }
    const axisLength = socketGuideAxisLength(socket)
    const holder = new THREE.Group()
    holder.name = group.name
    holder.userData.socketGroupId = group.id
    const world = createNodeWorldMatrix(group, document, poseOverrides, groupsById)
    const position = new THREE.Vector3()
    const quaternion = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    world.decompose(position, quaternion, scale)
    holder.position.copy(position)
    holder.quaternion.copy(quaternion)
    holder.scale.set(1, 1, 1)

    const axes = new THREE.AxesHelper(axisLength)
    axes.userData.socketGroupId = group.id
    holder.add(axes)

    if (!insideMarkedProp(group)) {
      const label = socketLabelSprite(socket.name, axisLength)
      label.userData.socketGroupId = group.id
      holder.add(label)
    }

    const hit = new THREE.Mesh(
      new THREE.SphereGeometry(Math.max(axisLength / 2, 0.05), 8, 6),
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0,
        depthWrite: false,
        colorWrite: false,
      }),
    )
    hit.name = `${group.name}-hit`
    hit.userData.socketGroupId = group.id
    holder.add(hit)

    root.add(holder)
  }
  return root
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.geometry !== undefined) {
      mesh.geometry.dispose()
    }
    const material = (mesh as THREE.Mesh).material as
      | THREE.Material
      | THREE.Material[]
      | undefined
    if (Array.isArray(material)) {
      for (const entry of material) entry.dispose()
    } else if (material !== undefined) {
      material.dispose()
    }
    const sprite = object as THREE.Sprite
    if (sprite.material !== undefined && 'map' in sprite.material) {
      sprite.material.map?.dispose()
    }
  })
}

/**
 * Keeps one Three.js mesh per document part in sync. Parts whose mesh and
 * bound texture data are unchanged are reused in place — a part or ancestor
 * transform, rename, pivot or reparent only refreshes metadata and the
 * world matrix via the same path as pose playback. Only an actual mesh,
 * face-material or texture-binding change rebuilds the mesh and releases
 * its previous GPU objects; a texture-object replacement or preview
 * override change rebuilds only the parts that effectively consume the
 * changed page (F03), and a same-size stroke rebuilds none.
 */
/** Hard bound on outline line segments per capture (R11). */
export const MAX_OUTLINE_SEGMENTS = 100_000

/** Fold angle above which a shared edge is a crease (degrees). */
const OUTLINE_CREASE_DEGREES = 30

/**
 * Diagnostic counter for outline topology extraction (test/diagnostic
 * only, mirroring `sceneMathStats`): incremented once per cache miss.
 * A pose-only refresh reuses cached local segments and never increments
 * this; a new mesh object (even under the same part id) increments it
 * exactly once for that mesh.
 */
export const outlineStats = { topologyBuilds: 0 }

/**
 * Diagnostic counter for world-bounds recomputation (test/diagnostic
 * only, mirroring `outlineStats` above): incremented once per part box
 * actually transformed (`clone().applyMatrix4(...)`) while refreshing
 * the bounds cache. Pose playback touches only parts whose matrix or
 * geometry changed (F09), so an unchanged pose leaves this at zero.
 */
export const boundsStats = { boxTransforms: 0 }

/**
 * Minimum triangle workload before `DocumentScene.intersectObjects` enables
 * the conservative world-bounds filter in `auto` mode. Tiny projects keep the
 * direct raycaster path so the pointer/hover boundary never pays bounds
 * filtering overhead for a handful of triangles.
 */
export const RAYCAST_BOUNDS_MIN_TRIANGLES = 256

/** Per-query exact-work counters (tests and diagnostics). */
export interface RaycastQueryCounters {
  queries: number
  rootObjects: number
  boundsChecks: number
  rootObjectTests: number
  skippedRootObjects: number
  instanceTests: number
  skippedInstances: number
  triangleTests: number
  skippedTriangleTests: number
  accelerated: boolean
}

/** Snapshot of the scene's bounds-query construction, refit and query work. */
export interface RaycastBoundsReport {
  rootEntries: number
  instanceEntries: number
  rootTriangles: number
  constructions: number
  refits: number
  aggregateRefits: number
  queries: number
  acceleratedQueries: number
  fallbackQueries: number
  rootObjectTests: number
  skippedRootObjects: number
  instanceTests: number
  skippedInstances: number
  triangleTests: number
  skippedTriangleTests: number
  boundsChecks: number
  lastConstructionMs: number
  lastRefitMs: number
  lastAggregateRefitMs: number
  lastQueryAccelerated: boolean
}

export interface RaycastQueryOptions {
  /**
   * `auto` (default) uses the conservative world-bounds filter for scenes
   * above the tiny-input threshold, `off` forces the exhaustive raycaster
   * reference path and `on` forces bounds filtering even on tiny scenes.
   */
  acceleration?: 'auto' | 'off' | 'on'
  /** Optional cumulative counters incremented for this query. */
  counters?: RaycastQueryCounters
}

interface RaycastBoundsRootEntry {
  object: THREE.Object3D
  box: THREE.Box3
  bounded: boolean
  batch: LiveInstanceBatch | null
  instanceBoxes: THREE.Box3[]
  instanceBounded: boolean[]
  perInstanceTriangles: number
  triangleCount: number
  aggregateDirty: boolean
}

interface RaycastPartBinding {
  entry: RaycastBoundsRootEntry
  /** Instance slot for a batched part, or -1 for an ordinary root mesh. */
  slot: number
}

const raycastNow = (): number =>
  typeof performance === 'undefined' ? 0 : performance.now()

/** Reusable scratch mesh for exact per-instance Three.js intersections. */
const raycastScratchMesh = new THREE.Mesh()
raycastScratchMesh.matrixAutoUpdate = false
const raycastScratchDefaultGeometry = raycastScratchMesh.geometry
const raycastScratchDefaultMaterial = raycastScratchMesh.material
const raycastScratchMatrix = new THREE.Matrix4()
const raycastScratchHits: THREE.Intersection[] = []
const raycastSlabScratch = {
  ox: 0,
  oy: 0,
  oz: 0,
  invX: 0,
  invY: 0,
  invZ: 0,
}

/**
 * Allocation-free conservative ray/AABB slab test using the query's
 * precomputed origin/inverse direction. NaN comparisons leave the bound
 * unbounded, so degenerate parallel rays can only over-include a box, never
 * reject a true hit.
 */
function rayIntersectsRaycastBox(box: THREE.Box3): boolean {
  const { ox, oy, oz, invX, invY, invZ } = raycastSlabScratch
  let tmin = Number.NEGATIVE_INFINITY
  let tmax = Number.POSITIVE_INFINITY
  const minX = box.min.x
  const maxX = box.max.x
  let t1 = invX >= 0 ? (minX - ox) * invX : (maxX - ox) * invX
  let t2 = invX >= 0 ? (maxX - ox) * invX : (minX - ox) * invX
  if (t1 > tmin) tmin = t1
  if (t2 < tmax) tmax = t2
  if (tmin > tmax) return false
  const minY = box.min.y
  const maxY = box.max.y
  t1 = invY >= 0 ? (minY - oy) * invY : (maxY - oy) * invY
  t2 = invY >= 0 ? (maxY - oy) * invY : (minY - oy) * invY
  if (t1 > tmin) tmin = t1
  if (t2 < tmax) tmax = t2
  if (tmin > tmax) return false
  const minZ = box.min.z
  const maxZ = box.max.z
  t1 = invZ >= 0 ? (minZ - oz) * invZ : (maxZ - oz) * invZ
  t2 = invZ >= 0 ? (maxZ - oz) * invZ : (minZ - oz) * invZ
  if (t1 > tmin) tmin = t1
  if (t2 < tmax) tmax = t2
  return tmin <= tmax && tmax >= 0
}

const geometryTriangleCountCache = new WeakMap<THREE.BufferGeometry, number>()

function geometryTriangleCount(geometry: THREE.BufferGeometry): number {
  const cached = geometryTriangleCountCache.get(geometry)
  if (cached !== undefined) {
    return cached
  }
  let count = 0
  if (geometry.index !== null) {
    count = Math.floor(geometry.index.count / 3)
  } else {
    const position = geometry.getAttribute('position')
    if (position !== undefined) {
      count = Math.floor(position.count / 3)
    }
  }
  geometryTriangleCountCache.set(geometry, count)
  return count
}

function objectTriangleCount(object: THREE.Object3D): number {
  if ((object as THREE.Mesh).isMesh === true) {
    return geometryTriangleCount((object as THREE.Mesh).geometry)
  }
  return 0
}

/**
 * Copy a world-space box into raycast storage, padded by a tiny relative and
 * absolute slack so conservative ray-AABB pruning can never reject a grazing
 * triangle hit due to transform/double rounding.
 */
function copyExpandedRaycastBox(
  target: THREE.Box3,
  source: THREE.Box3,
): boolean {
  const { min, max } = source
  if (
    !Number.isFinite(min.x) ||
    !Number.isFinite(min.y) ||
    !Number.isFinite(min.z) ||
    !Number.isFinite(max.x) ||
    !Number.isFinite(max.y) ||
    !Number.isFinite(max.z) ||
    source.isEmpty()
  ) {
    return false
  }
  target.min.copy(min)
  target.max.copy(max)
  const extent = Math.max(
    max.x - min.x,
    max.y - min.y,
    max.z - min.z,
  )
  const pad = Math.max(1e-6, extent * 1e-6)
  target.min.x -= pad
  target.min.y -= pad
  target.min.z -= pad
  target.max.x += pad
  target.max.y += pad
  target.max.z += pad
  return true
}

function resetRaycastQueryCounters(counters: RaycastQueryCounters): void {
  counters.queries = 0
  counters.rootObjects = 0
  counters.boundsChecks = 0
  counters.rootObjectTests = 0
  counters.skippedRootObjects = 0
  counters.instanceTests = 0
  counters.skippedInstances = 0
  counters.triangleTests = 0
  counters.skippedTriangleTests = 0
  counters.accelerated = false
}

function createRaycastQueryCounters(): RaycastQueryCounters {
  return {
    queries: 0,
    rootObjects: 0,
    boundsChecks: 0,
    rootObjectTests: 0,
    skippedRootObjects: 0,
    instanceTests: 0,
    skippedInstances: 0,
    triangleTests: 0,
    skippedTriangleTests: 0,
    accelerated: false,
  }
}

/**
 * Diagnostic counter for uniform-only lighting previews (P03,
 * test/diagnostic only, mirroring `boundsStats`): incremented once per
 * `DocumentScene.previewLightingRig` call. A preview application never
 * rebuilds geometry, materials or textures and never re-enters `sync`.
 */
export const lightingPreviewStats = { uniformApplications: 0 }

/** One boundary/crease edge in mesh-local positions. */
interface LocalOutlineSegment {
  readonly a: Vec3
  readonly b: Vec3
  /** Source vertex ids (S4: evaluated-position lookup for skinned parts). */
  readonly aId: string
  readonly bId: string
}

/**
 * Local outline segments cached by immutable mesh identity with weak
 * ownership. Documents are immutable snapshots (see `EditorSession`):
 * a geometry edit presents a new mesh object, so a cache hit means the
 * exact mesh the segments were built from, while any presented new
 * mesh — including a same-part-id replacement — rebuilds once. Local
 * segments are pose-independent; pose changes only re-transform them.
 * Endpoint positions reference the source mesh's vertex positions, so
 * in-place mutation of a mesh would not be observed (same immutability
 * assumption as the `partRenderKey` weak cache above).
 */
const localOutlineSegmentsByMesh = new WeakMap<Mesh, readonly LocalOutlineSegment[]>()

/**
 * Build (or reuse) the local boundary/crease endpoint pairs of one
 * mesh: boundary edges (one adjacent face) plus crease edges whose
 * adjacent face normals fold by more than 30°, in first-encounter edge
 * order. Each mesh is resolved through a single vertex-id map (first
 * record wins for duplicate ids, matching `Array.find` semantics) —
 * no vertex-array scans inside corner or endpoint loops. Edges with a
 * missing endpoint vertex are dropped, a null face normal beside any
 * other normal counts as a crease, and nonmanifold edges keep every
 * adjacent normal, exactly as the uncached extractor behaved.
 */
function localOutlineSegmentsForMesh(mesh: Mesh): readonly LocalOutlineSegment[] {
  const cached = localOutlineSegmentsByMesh.get(mesh)
  if (cached !== undefined) {
    return cached
  }
  outlineStats.topologyBuilds += 1
  const positionById = new Map<string, Vec3>()
  for (const vertex of mesh.vertices) {
    if (!positionById.has(vertex.id)) {
      positionById.set(vertex.id, vertex.position)
    }
  }
  const creaseCosine = Math.cos((OUTLINE_CREASE_DEGREES * Math.PI) / 180)
  interface EdgeAccum {
    readonly a: string
    readonly b: string
    readonly normals: Array<Vec3 | null>
  }
  const edges = new Map<string, EdgeAccum>()
  for (const face of mesh.faces) {
    const localPositions = face.vertexIds.map((vertexId) => positionById.get(vertexId))
    const normal = localPositions.every((position) => position !== undefined)
      ? polygonNormal(localPositions as Vec3[])
      : null
    for (let index = 0; index < face.vertexIds.length; index += 1) {
      const first = face.vertexIds[index]
      const second = face.vertexIds[(index + 1) % face.vertexIds.length]
      if (first === second) {
        continue
      }
      const key = first < second ? `${first}\u0000${second}` : `${second}\u0000${first}`
      const existing = edges.get(key)
      if (existing === undefined) {
        edges.set(key, {
          a: first < second ? first : second,
          b: first < second ? second : first,
          normals: [normal],
        })
      } else {
        existing.normals.push(normal)
      }
    }
  }
  const segments: LocalOutlineSegment[] = []
  for (const edge of edges.values()) {
    const isCrease = edge.normals.length >= 2 && edge.normals.some((left, leftIndex) =>
      edge.normals.slice(leftIndex + 1).some((right) =>
        left === null || right === null
          ? true
          : left.x * right.x + left.y * right.y + left.z * right.z < creaseCosine))
    if (edge.normals.length === 1 || isCrease) {
      const a = positionById.get(edge.a)
      const b = positionById.get(edge.b)
      if (a !== undefined && b !== undefined) {
        segments.push({ a, b, aId: edge.a, bId: edge.b })
      }
    }
  }
  localOutlineSegmentsByMesh.set(mesh, segments)
  return segments
}

/**
 * Collect outline segments (R11) over mesh face-loop edges only —
 * never triangulation diagonals, which live inside stored face records:
 * boundary edges (one adjacent face) plus crease edges whose adjacent
 * face normals fold by more than 30°. Local endpoint pairs come from
 * the shared per-mesh extractor above (also used by the viewport
 * overlay via `refreshOutlines`, so capture and overlay agree);
 * vertices are transformed by each part's posed world matrix, hidden
 * parts are skipped, and collection stops deterministically at
 * [`MAX_OUTLINE_SEGMENTS`].
 */
export function collectOutlineSegments(
  document: ProjectDocument,
  hiddenPartIds: ReadonlySet<string>,
  poseOverrides?: PoseOverrideMap,
  groupsById: ReadonlyMap<string, GroupRecord> = buildGroupLookup(document),
  /**
   * Optional frame-local ancestor memo (l5j.4): pose updates pass the
   * cache that already composed this frame's part matrices so outline
   * refresh never recomposes a shared ancestor.
   */
  parentCache?: ParentWorldMatrixCache,
  /**
   * S4 evaluated part-local source positions for skinned parts. When
   * omitted, evaluated positions are resolved internally per skinned
   * part (rigid parts keep the rest path); when supplied, parts absent
   * from the map use rest positions. Endpoints are then transformed by
   * the posed part world matrix as before.
   */
  evaluatedLocalPositionsByPart?: ReadonlyMap<string, ReadonlyMap<string, Vec3>>,
): Array<{ x: number; y: number; z: number }> {
  const points: Array<{ x: number; y: number; z: number }> = []
  const point = new THREE.Vector3()
  for (const part of document.parts) {
    if (hiddenPartIds.has(part.id)) {
      continue
    }
    const world =
      parentCache === undefined
        ? createPartWorldMatrix(part, document, poseOverrides, groupsById)
        : createPartWorldMatrixCached(
            part,
            document,
            poseOverrides,
            groupsById,
            parentCache,
          )
    const evaluatedLocal =
      evaluatedLocalPositionsByPart?.get(part.id) ??
      (evaluatedLocalPositionsByPart === undefined
        ? evaluatedSkinSourcePositions(document, part.id, poseOverrides)?.local
        : undefined)
    for (const segment of localOutlineSegmentsForMesh(part.mesh)) {
      const aLocal = evaluatedLocal?.get(segment.aId) ?? segment.a
      const bLocal = evaluatedLocal?.get(segment.bId) ?? segment.b
      point.set(aLocal.x, aLocal.y, aLocal.z).applyMatrix4(world)
      points.push({ x: point.x, y: point.y, z: point.z })
      point.set(bLocal.x, bLocal.y, bLocal.z).applyMatrix4(world)
      points.push({ x: point.x, y: point.y, z: point.z })
      if (points.length / 2 >= MAX_OUTLINE_SEGMENTS) {
        return points
      }
    }
  }
  return points
}

/**
 * Optional typed-light sample for `sync`/`applyPose` (R04): a clip +
 * frame evaluates through `evaluateClipLightRig` (pose → property
 * lanes → lights); a bare property overlay evaluates over the given
 * pose overrides. Omitting it evaluates typed lamps over the pose
 * overrides alone (authored values), which is what ordinary viewport
 * playback and capture callers get with no signature change.
 */
export interface DocumentSceneLightSample {
  readonly clip?: AnimationClip
  readonly frame?: number
  readonly propertyOverlay?: SampledPropertyOverlay
}

/**
 * Live-viewport lane registry (R07 wiring, lowpoly-modler-5pss.3.20):
 * R02 light-evaluation descriptors composed on top of the merged
 * local-fog registry (built-ins + ordered fog + cinematic + local
 * fog), so a clip carrying `vfx` local-fog volume lanes and project
 * local-fog tier lanes samples through the same merged threading as
 * the capture path (`sceneRender`) instead of throwing in the
 * light-only evaluator and degrading the whole frame to rest.
 */
const SCENE_LIGHTING_PROPERTY_REGISTRY: PropertyRegistry =
  createPropertyRegistry(
    LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
    // R10 wiring: seeded-particle descriptors compose too (the merged
    // seeded registry already carries local fog + fog + cinematic).
    // R09 wiring (3.25): contact/AO descriptors compose on top (the
    // merged contact-AO registry carries seeded + local fog + fog +
    // cinematic), so contact lanes sample through the same branch.
    MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  )

function overlayHasSeededParticleLanes(
  overlay: SampledPropertyOverlay | undefined,
): boolean {
  return (
    overlay?.values.some(
      (entry) =>
        (entry.targetKind === 'project' &&
          (SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )) ||
        (entry.targetKind === 'vfx' &&
          (SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )),
    ) ?? false
  )
}

/**
 * Uniform-scalar pose at birth from a parent world matrix (R10 wiring,
 * B2-fixed contract): position/quaternion decompose verbatim; a
 * non-uniform parent scale is **baked** to its geometric-mean uniform
 * scalar (cbrt of the component product) for origin offset, spawn
 * offset and velocity inside the library evaluator. Sprite size is
 * never scaled by pose scale (authored world meters, library-pinned).
 */
export function seededParticlePoseFromWorldMatrix(
  matrix: THREE.Matrix4,
): SeededEmitterPose {
  const position = new THREE.Vector3()
  const quaternion = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  matrix.decompose(position, quaternion, scale)
  const sx = Math.abs(scale.x)
  const sy = Math.abs(scale.y)
  const sz = Math.abs(scale.z)
  const uniform =
    sx > 0 && sy > 0 && sz > 0 ? Math.cbrt(sx * sy * sz) : 1
  return {
    position: { x: position.x, y: position.y, z: position.z },
    quaternion: {
      x: quaternion.x,
      y: quaternion.y,
      z: quaternion.z,
      w: quaternion.w,
    },
    scale: Number.isFinite(uniform) && uniform > 0 ? uniform : 1,
  }
}

/** 1×1 empty-depth (raw 1.0) fallback texture so the depth sampler is always complete. */
const SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE = new THREE.DataTexture(
  new Uint8Array([255, 255, 255, 255]),
  1,
  1,
  THREE.RGBAFormat,
  THREE.UnsignedByteType,
)
SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE.magFilter = THREE.NearestFilter
SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE.minFilter = THREE.NearestFilter
SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE.generateMipmaps = false
SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE.needsUpdate = true

/**
 * Separate seeded-particle instanced material (R10 wiring + 3.23 depth
 * target seam): billboard quads expanded from per-instance evaluated
 * attributes, rendered in the transparent pass after opaque surfaces
 * and before glow/display conversion (three.js orders transparent after
 * opaque; `renderOrder` on the mesh pins it ahead of any transparent
 * post consumers).
 * CPU `alphaOrdered` is consumed verbatim — single ownership, no
 * fragment ordered re-quantization. Premultiplied-over blending pairs
 * with the pre-attenuated instance colours the refresh writes.
 * Half-res opaque depth target uniforms default to disabled (empty
 * texture, `uSeededDepthParams.w = 0`) so the legacy output is
 * byte-identical until a host binds {@link SeededParticleDepthTarget}.
 */
export function createSeededParticleMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendEquation: THREE.AddEquation,
    uniforms: {
      uCameraRight: { value: new THREE.Vector3(1, 0, 0) },
      uCameraUp: { value: new THREE.Vector3(0, 1, 0) },
      uSeededDepthTexture: { value: SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE },
      // (near, far, orthographic, shader-side-depth-enabled)
      uSeededDepthParams: { value: new THREE.Vector4(0.1, 100, 0, 0) },
      // (1/projection[0][0], 1/projection[1][1]) for perspective ray cosine
      uSeededDepthRayScale: { value: new THREE.Vector2(1, 1) },
      uSeededDepthResolution: { value: new THREE.Vector2(1, 1) },
    },
    vertexShader: /* glsl */ `
      attribute vec3 instancePosition;
      attribute vec3 instanceColor;
      attribute vec2 instanceSizeAlpha;
      attribute vec2 instanceDepthParams;
      uniform vec3 uCameraRight;
      uniform vec3 uCameraUp;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vAlpha;
      varying vec2 vDepthParams;
      varying float vViewDistance;
      varying vec2 vDepthUv;
      varying vec2 vFootprintRightUv;
      varying vec2 vFootprintUpUv;
      void main() {
        vUv = uv;
        vColor = instanceColor;
        vAlpha = instanceSizeAlpha.y;
        vDepthParams = instanceDepthParams;
        vec3 viewCenter = (modelViewMatrix * vec4(instancePosition, 1.0)).xyz;
        vViewDistance = length(viewCenter);
        vec3 world = instancePosition
          + (uCameraRight * position.x + uCameraUp * position.y) * instanceSizeAlpha.x;
        vec4 clipCenter = projectionMatrix * modelViewMatrix * vec4(instancePosition, 1.0);
        vec2 uvCenter = (clipCenter.xy / clipCenter.w) * 0.5 + 0.5;
        vDepthUv = uvCenter;
        float footprint = instanceSizeAlpha.x * 0.35;
        vec3 offsetRight = instancePosition + uCameraRight * footprint;
        vec3 offsetUp = instancePosition + uCameraUp * footprint;
        vec4 clipRight = projectionMatrix * modelViewMatrix * vec4(offsetRight, 1.0);
        vec4 clipUp = projectionMatrix * modelViewMatrix * vec4(offsetUp, 1.0);
        vFootprintRightUv = (clipRight.xy / clipRight.w) * 0.5 + 0.5 - uvCenter;
        vFootprintUpUv = (clipUp.xy / clipUp.w) * 0.5 + 0.5 - uvCenter;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(world, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uSeededDepthTexture;
      uniform vec4 uSeededDepthParams;
      uniform vec2 uSeededDepthRayScale;
      uniform vec2 uSeededDepthResolution;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vAlpha;
      varying vec2 vDepthParams;
      varying float vViewDistance;
      varying vec2 vDepthUv;
      varying vec2 vFootprintRightUv;
      varying vec2 vFootprintUpUv;
      ${SEEDED_PARTICLE_GLSL}
      ${SEEDED_PARTICLE_DEPTH_GLSL}
      float seededParticleTapDistance(vec2 uv, float cosTheta) {
        vec2 texel = (floor(uv * uSeededDepthResolution) + 0.5) / uSeededDepthResolution;
        float raw = texture2D(uSeededDepthTexture, clamp(texel, 0.0, 1.0)).r;
        float viewMeters = seededParticleLinearizeViewDepth(
          raw, uSeededDepthParams.x, uSeededDepthParams.y, uSeededDepthParams.z
        );
        return viewMeters < 0.0 ? -1.0 : viewMeters / cosTheta;
      }
      float seededParticleTargetDistance(vec2 uv, float cosTheta) {
        // Centre + 4 footprint tiles at ±35% sprite size; minimum positive
        // depth (-all empty -> sentinel -1), matching the CPU provider.
        float best = -1.0;
        for (int i = 0; i < 5; i++) {
          vec2 tap = uv;
          if (i == 1) tap += vFootprintRightUv;
          else if (i == 2) tap -= vFootprintRightUv;
          else if (i == 3) tap += vFootprintUpUv;
          else if (i == 4) tap -= vFootprintUpUv;
          float d = seededParticleTapDistance(tap, cosTheta);
          if (d > 0.0 && (best < 0.0 || d < best)) best = d;
        }
        return best;
      }
      void main() {
        float d = length((vUv - 0.5) * 2.0);
        float falloff = smoothstep(1.0, 0.25, d);
        float a = clamp(vAlpha, 0.0, 1.0) * falloff;
        if (uSeededDepthParams.w > 0.5) {
          vec2 ndc = vDepthUv * 2.0 - 1.0;
          vec2 slope = ndc * uSeededDepthRayScale;
          float cosTheta = uSeededDepthParams.z > 0.5
            ? 1.0
            : inversesqrt(1.0 + dot(slope, slope));
          float sceneDepth = seededParticleTargetDistance(vDepthUv, cosTheta);
          float gpuFade = seededParticleSoftFade(sceneDepth, vViewDistance, vDepthParams.y);
          // Conservative fold-in: never brightens past the CPU evaluator's
          // depthFade and never double-fades when both paths agree.
          float factor = min(1.0, gpuFade / max(vDepthParams.x, 1e-6));
          a *= factor;
        }
        gl_FragColor = vec4(vColor * a, a);
      }
    `,
  })
}

// ---------------------------------------------------------------------------
// R10 GPU depth target (3.23): host-owned half-resolution opaque depth
// ---------------------------------------------------------------------------

export interface SeededParticleDepthTargetOptions {
  /** Fraction of the render size; default {@link SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE} (0.5). */
  readonly resolutionScale?: number
  /** Optional camera near/far override for linearization (otherwise read from the camera). */
  readonly near?: number
  readonly far?: number
}

/** Bounded diagnostics of one half-res opaque depth target (headless-inspectable). */
export interface SeededParticleDepthTargetState {
  readonly created: boolean
  readonly valid: boolean
  readonly resolutionScale: number
  readonly width: number
  readonly height: number
  readonly frameKey: string | null
  readonly renderCount: number
  readonly invalidationCount: number
  readonly minFilter: number
  readonly hasDepthTexture: boolean
  readonly depthTextureMinFilter: number | null
  readonly depthTextureMagFilter: number | null
  readonly depthTextureFormat: number | null
  readonly depthTextureType: number | null
  readonly shaderDepthEnabled: boolean
  readonly syntheticDepthLoaded: boolean
}

export interface SeededParticleOpaqueDepthRenderOptions {
  /** Explicit frame identity (capture sampled frame / seek key). */
  readonly frameKey?: string
  /** Full-resolution render size; halved for the target (omit to keep current size). */
  readonly width?: number
  readonly height?: number
  /** Sibling transparent root to exclude (DocumentScene.particleRoot). */
  readonly excludeRoot?: THREE.Object3D
  /** Attach the target's DepthTexture uniforms to this particle material. */
  readonly particleMaterial?: THREE.ShaderMaterial | null
}

/**
 * Host-owned half-resolution opaque depth render target for R10 seeded
 * particle soft intersections. The `WebGLRenderTarget` owns a
 * `DepthTexture` (`DepthFormat`, `UnsignedIntType`, `NearestFilter`);
 * `renderOpaqueDepth` renders only opaque scene geometry into it once per
 * sampled frame, and `sampleCentreMinFootprint` converts raw depth01 into
 * **Euclidean camera distance in meters** using the same centre + four
 * footprint taps (±35% sprite size along camera right/up) and
 * `seededParticleMinFootprintDepth` reduction as the CPU raycast fallback.
 *
 * Invalidation is explicit and per sampled frame (`captureFrame`,
 * `invalidate`, resize, context loss): a stale target is never sampled.
 * Headless verification uses `setSyntheticDepth` (raw depth01, GL
 * bottom-up row-major) to exercise the same linearization/reduction path
 * without a WebGL context; no GPU pixel parity is claimed here. See
 * evidence 3.23 for the exact host parity requirements.
 */
export class SeededParticleDepthTarget {
  readonly resolutionScale: number
  private readonly nearOverride: number | null
  private readonly farOverride: number | null
  private target: THREE.WebGLRenderTarget | null = null
  private valid = false
  private frameKey: string | null = null
  private renderCount = 0
  private invalidationCount = 0
  private shaderDepthEnabled = false
  private syntheticDepth: Float64Array | null = null
  private syntheticWidth = 0
  private syntheticHeight = 0
  private syntheticNear = 0.1
  private syntheticFar = 100
  private syntheticProjection: 'perspective' | 'orthographic' = 'perspective'

  constructor(options: SeededParticleDepthTargetOptions = {}) {
    this.resolutionScale =
      options.resolutionScale !== undefined &&
      Number.isFinite(options.resolutionScale) &&
      options.resolutionScale > 0
        ? Math.min(1, options.resolutionScale)
        : SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE
    this.nearOverride =
      options.near !== undefined && Number.isFinite(options.near) && options.near > 0
        ? options.near
        : null
    this.farOverride =
      options.far !== undefined && Number.isFinite(options.far) && options.far > 0
        ? options.far
        : null
  }

  get renderTarget(): THREE.WebGLRenderTarget | null {
    return this.target
  }

  get depthTexture(): THREE.DepthTexture | null {
    return this.target?.depthTexture ?? null
  }

  /** Create or resize the half-res target; resizing disposes the old one and invalidates. */
  resize(width: number, height: number): boolean {
    const size = seededParticleHalfResolution(width, height, this.resolutionScale)
    if (
      this.target !== null &&
      this.target.width === size.width &&
      this.target.height === size.height
    ) {
      return false
    }
    this.target?.dispose()
    const depthTexture = new THREE.DepthTexture(
      size.width,
      size.height,
      THREE.UnsignedIntType,
    )
    depthTexture.format = THREE.DepthFormat
    depthTexture.minFilter = THREE.NearestFilter
    depthTexture.magFilter = THREE.NearestFilter
    depthTexture.generateMipmaps = false
    depthTexture.name = 'SeededParticleOpaqueDepth'
    const target = new THREE.WebGLRenderTarget(size.width, size.height, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture,
      samples: 0,
    })
    target.texture.name = 'SeededParticleOpaqueDepthColor'
    this.target = target
    this.invalidate()
    return true
  }

  /** Invalidate the current frame's depth (seek, pose change, resize, context loss). */
  invalidate(): void {
    this.valid = false
    this.frameKey = null
    this.invalidationCount++
  }

  /** Invalidate and pin the frame identity for the upcoming opaque depth pass. */
  captureFrame(frameKey: string): void {
    this.invalidate()
    this.frameKey = frameKey
  }

  /** Enable/disable the conservative shader-side depth-texture path. */
  setShaderDepthEnabled(enabled: boolean): void {
    this.shaderDepthEnabled = enabled
  }

  /**
   * Load a synthetic raw depth01 grid (GL bottom-up row-major, 1 = empty)
   * for headless parity tests. Validates the same linearization and
   * centre/min-footprint sampling path as a rendered DepthTexture.
   */
  setSyntheticDepth(
    raw01: ArrayLike<number>,
    width: number,
    height: number,
    camera: { readonly near: number; readonly far: number; readonly projection: 'perspective' | 'orthographic' },
  ): void {
    const w = Math.floor(width)
    const h = Math.floor(height)
    if (!(w > 0) || !(h > 0) || raw01.length < w * h) {
      throw new Error('Synthetic depth buffer must cover width × height texels.')
    }
    this.resize(w, h)
    this.syntheticDepth = Float64Array.from({ length: w * h }, (_, i) => raw01[i] ?? 1)
    this.syntheticWidth = w
    this.syntheticHeight = h
    this.syntheticNear = camera.near
    this.syntheticFar = camera.far
    this.syntheticProjection = camera.projection
    this.valid = true
  }

  /**
   * Render the opaque scene once into the half-res target, excluding the
   * particle root and any transparent/non-depth-writing material or object
   * flagged `userData.seededParticleDepthExclude`. Restores visibility and
   * the previous render target even on throw.
   */
  renderOpaqueDepth(
    renderer: {
      getRenderTarget?: () => THREE.WebGLRenderTarget | null
      setRenderTarget: (target: THREE.WebGLRenderTarget | null) => void
      clear?: (color?: boolean, depth?: boolean, stencil?: boolean) => void
      render: (scene: THREE.Scene, camera: THREE.Camera) => void
      getContext?: () => unknown
    },
    scene: THREE.Scene,
    camera: THREE.Camera,
    options: SeededParticleOpaqueDepthRenderOptions = {},
  ): boolean {
    if (
      options.width !== undefined &&
      options.height !== undefined &&
      Number.isFinite(options.width) &&
      Number.isFinite(options.height) &&
      options.width > 0 &&
      options.height > 0
    ) {
      this.resize(options.width, options.height)
    }
    if (this.target === null) {
      this.resize(1, 1)
    }
    if (options.frameKey !== undefined) this.captureFrame(options.frameKey)
    else this.invalidate()
    const target = this.target!
    const hidden: Array<{ object: THREE.Object3D; visible: boolean }> = []
    const isExcluded = (object: THREE.Object3D): boolean => {
      if (options.excludeRoot !== undefined) {
        let node: THREE.Object3D | null = object
        while (node !== null) {
          if (node === options.excludeRoot) return true
          node = node.parent
        }
      }
      if (object.userData?.seededParticleDepthExclude === true) return true
      const material = (object as THREE.Mesh).material
      if (material !== undefined && material !== null) {
        const materials = Array.isArray(material) ? material : [material]
        if (
          materials.some(
            (m) =>
              m.transparent === true ||
              m.depthWrite === false ||
              m.visible === false,
          )
        ) {
          return true
        }
      }
      return false
    }
    const previousTarget = renderer.getRenderTarget?.() ?? null
    try {
      scene.traverse((object) => {
        if (!object.visible) return
        if (isExcluded(object)) {
          hidden.push({ object, visible: object.visible })
          object.visible = false
        }
      })
      renderer.setRenderTarget(target)
      renderer.clear?.(true, true, false)
      renderer.render(scene, camera)
      this.syntheticDepth = null
      this.valid = true
      this.renderCount++
      this.bindUniforms(options.particleMaterial ?? null, camera)
      return true
    } finally {
      for (const entry of hidden) entry.object.visible = entry.visible
      renderer.setRenderTarget(previousTarget)
    }
  }

  /** Bind depth texture + linearization uniforms to the particle material. */
  bindUniforms(material: THREE.ShaderMaterial | null, camera: THREE.Camera | null): void {
    if (material === null || material.uniforms.uSeededDepthTexture === undefined) return
    material.uniforms.uSeededDepthTexture!.value = this.depthTexture ?? SEEDED_PARTICLE_EMPTY_DEPTH_TEXTURE
    const near = this.nearOverride ?? (camera as THREE.PerspectiveCamera | null)?.near ?? 0.1
    const far = this.farOverride ?? (camera as THREE.PerspectiveCamera | null)?.far ?? 100
    const ortho = (camera as THREE.OrthographicCamera | null)?.isOrthographicCamera === true ? 1 : 0
    const params = material.uniforms.uSeededDepthParams!.value as THREE.Vector4
    const valid = this.valid && this.target !== null
    params.set(
      near,
      far,
      ortho,
      valid && this.shaderDepthEnabled ? 1 : 0,
    )
    const projection = (camera as THREE.PerspectiveCamera | null)?.projectionMatrix?.elements
    const rayScale = material.uniforms.uSeededDepthRayScale!.value as THREE.Vector2
    const p00 = projection?.[0] ?? 1
    const p11 = projection?.[5] ?? 1
    rayScale.set(p00 > 0 ? 1 / p00 : 1, p11 > 0 ? 1 / p11 : 1)
    const resolution = material.uniforms.uSeededDepthResolution!.value as THREE.Vector2
    resolution.set(this.target?.width ?? 1, this.target?.height ?? 1)
  }

  /**
   * Sample raw depth01 at one world point → Euclidean camera distance in
   * meters (null when empty, offscreen, or invalid target). Forward view
   * depth uses the same linearization as R09 (`linearizeDepthMeters`);
   * dividing by `dot(normalize(point − camera), cameraForward)` converts
   * view-Z to the Euclidean metric required by `seededParticleSoftFade`.
   */
  sampleWorldPointDepth(
    worldPosition: readonly [number, number, number],
    camera: THREE.Camera | null,
    cameraPosition: { readonly x: number; readonly y: number; readonly z: number },
  ): number | null {
    if (!this.valid || camera === null) return null
    let width: number
    let height: number
    let rawAt: (x: number, y: number) => number
    let near: number
    let far: number
    let projection: 'perspective' | 'orthographic'
    if (this.syntheticDepth !== null) {
      width = this.syntheticWidth
      height = this.syntheticHeight
      const buffer = this.syntheticDepth
      rawAt = (x, y) => buffer[y * width + x] ?? 1
      near = this.syntheticNear
      far = this.syntheticFar
      projection = this.syntheticProjection
    } else if (this.target !== null) {
      width = this.target.width
      height = this.target.height
      const buffer = this.lastGpuDepthReadback
      if (buffer === null || buffer.length < width * height) return null
      rawAt = (x, y) => buffer[y * width + x] ?? 1
      const c = camera as THREE.PerspectiveCamera
      near = this.nearOverride ?? c.near ?? 0.1
      far = this.farOverride ?? c.far ?? 100
      projection = (camera as THREE.OrthographicCamera).isOrthographicCamera === true
        ? 'orthographic'
        : 'perspective'
    } else {
      return null
    }
    camera.updateMatrixWorld(true)
    const ndc = new THREE.Vector3(
      worldPosition[0],
      worldPosition[1],
      worldPosition[2],
    ).project(camera)
    if (!Number.isFinite(ndc.x) || !Number.isFinite(ndc.y) || !Number.isFinite(ndc.z)) return null
    if (ndc.z < -1 || ndc.z > 1) return null
    const tx = Math.floor((ndc.x * 0.5 + 0.5) * width)
    const ty = Math.floor((ndc.y * 0.5 + 0.5) * height)
    if (tx < 0 || tx >= width || ty < 0 || ty >= height) return null
    const raw = rawAt(tx, ty)
    if (!Number.isFinite(raw) || raw >= 1) return null
    const forwardDepth = linearizeDepthMeters(raw, near, far, projection)
    if (!Number.isFinite(forwardDepth) || forwardDepth < 0) return null
    const elements = camera.matrixWorld.elements
    const forward = new THREE.Vector3(-elements[8]!, -elements[9]!, -elements[10]!).normalize()
    const ray = new THREE.Vector3(
      worldPosition[0] - cameraPosition.x,
      worldPosition[1] - cameraPosition.y,
      worldPosition[2] - cameraPosition.z,
    )
    const rayLength = ray.length()
    if (!(rayLength > 1e-9)) return null
    const cosTheta = ray.dot(forward) / rayLength
    if (!(cosTheta > 1e-4)) return null
    return forwardDepth / cosTheta
  }

  /** Raw depth01 GPU readback cache (bottom-up row-major; null until read back). */
  private lastGpuDepthReadback: Float64Array | null = null

  /** Load a raw depth01 GPU readback into the target (host readback hook). */
  setGpuDepthReadback(
    raw01: ArrayLike<number>,
    width: number,
    height: number,
  ): void {
    const w = Math.floor(width)
    const h = Math.floor(height)
    if (!(w > 0) || !(h > 0) || raw01.length < w * h) {
      throw new Error('Depth readback must cover width × height texels.')
    }
    this.resize(w, h)
    this.lastGpuDepthReadback = Float64Array.from({ length: w * h }, (_, i) => raw01[i] ?? 1)
    this.syntheticDepth = null
    this.valid = true
  }

  /**
   * Centre + four footprint taps (±35% sprite size along camera right/up),
   * reduced by the library's `seededParticleMinFootprintDepth`. Returns
   * Euclidean camera distance (meters) or null for empty depth.
   */
  sampleCentreMinFootprint(
    particle: SeededParticleBaseInfo,
    camera: THREE.Camera | null,
    cameraPosition: { readonly x: number; readonly y: number; readonly z: number },
  ): number | null {
    if (!this.valid || camera === null) return null
    const centre: readonly [number, number, number] = particle.worldPosition
    const depths: Array<number | null> = [
      this.sampleWorldPointDepth(centre, camera, cameraPosition),
    ]
    if (particle.sizeMeters > 0) {
      const elements = camera.matrixWorld.elements
      const right: readonly [number, number, number] = [
        elements[0]!,
        elements[1]!,
        elements[2]!,
      ]
      const up: readonly [number, number, number] = [
        elements[4]!,
        elements[5]!,
        elements[6]!,
      ]
      const offset = particle.sizeMeters * 0.35
      for (const axis of [right, up]) {
        for (const sign of [1, -1] as const) {
          const point: readonly [number, number, number] = [
            centre[0] + axis[0] * sign * offset,
            centre[1] + axis[1] * sign * offset,
            centre[2] + axis[2] * sign * offset,
          ]
          depths.push(this.sampleWorldPointDepth(point, camera, cameraPosition))
        }
      }
    }
    return seededParticleMinFootprintDepth(depths)
  }

  /** Bounded state snapshot for headless tests / diagnostics. */
  state(): SeededParticleDepthTargetState {
    const dt = this.depthTexture
    return {
      created: this.target !== null,
      valid: this.valid,
      resolutionScale: this.resolutionScale,
      width: this.target?.width ?? 0,
      height: this.target?.height ?? 0,
      frameKey: this.frameKey,
      renderCount: this.renderCount,
      invalidationCount: this.invalidationCount,
      minFilter: this.target?.texture.minFilter ?? 0,
      hasDepthTexture: dt !== null,
      depthTextureMinFilter: dt?.minFilter ?? null,
      depthTextureMagFilter: dt?.magFilter ?? null,
      depthTextureFormat: dt?.format ?? null,
      depthTextureType: dt?.type ?? null,
      shaderDepthEnabled: this.shaderDepthEnabled,
      syntheticDepthLoaded: this.syntheticDepth !== null,
    }
  }

  dispose(): void {
    this.target?.dispose()
    this.target = null
    this.invalidate()
    this.syntheticDepth = null
    this.lastGpuDepthReadback = null
    this.syntheticWidth = 0
    this.syntheticHeight = 0
  }
}

// ---------------------------------------------------------------------------
// R09 GPU target (3.26): host-owned half-res depth + normal render targets
// ---------------------------------------------------------------------------

/** Camera unprojection numbers matching the library's view-forward grid. */
export function contactAOCameraParamsFromThree(
  camera: THREE.Camera,
  width: number,
  height: number,
): ContactAOCameraParams & { readonly orthographic: boolean } {
  const kind = camera as THREE.PerspectiveCamera & THREE.OrthographicCamera
  const orthographic = kind.isOrthographicCamera === true
  const p = camera.projectionMatrix.elements
  const p11 = Number.isFinite(p[5]) && p[5] > 0 ? p[5] : 1
  return {
    nearMeters: Number.isFinite(kind.near) ? kind.near : 0.1,
    farMeters: Number.isFinite(kind.far) && kind.far > 0 ? kind.far : 100,
    projection: orthographic ? 'orthographic' : 'perspective',
    // Full-resolution focal / ppm; the CPU grid and GPU shader both work in
    // target texel coordinates, so convert against the target resolution.
    focalPixelsY: orthographic ? undefined : 0.5 * height * p11,
    orthoPixelsPerMeter: orthographic ? 0.5 * height * p11 : undefined,
    principalPointX: (0.5 + 0.5 * (p[8] ?? 0)) * width - 0.5,
    principalPointY: (0.5 - 0.5 * (p[9] ?? 0)) * height - 0.5,
    orthographic,
  }
}

export interface ContactAODepthNormalTargetOptions {
  /** Fraction of the render size; default 0.5 (half-res). */
  readonly resolutionScale?: number
  readonly near?: number
  readonly far?: number
}

/** Bounded diagnostics of the half-res depth/normal target pair (headless-inspectable). */
export interface ContactAODepthNormalTargetState {
  readonly created: boolean
  readonly valid: boolean
  readonly resolutionScale: number
  readonly width: number
  readonly height: number
  readonly frameKey: string | null
  readonly renderCount: number
  readonly invalidationCount: number
  readonly depthMinFilter: number
  readonly depthMagFilter: number
  readonly depthColorType: number | null
  readonly hasDepthTexture: boolean
  readonly depthTextureMinFilter: number | null
  readonly depthTextureMagFilter: number | null
  readonly depthTextureFormat: number | null
  readonly depthTextureType: number | null
  readonly normalMinFilter: number
  readonly normalMagFilter: number
  readonly gpuWalkEnabled: boolean
  readonly syntheticLoaded: boolean
  readonly cameraParams: ContactAOCameraParams | null
}

export interface ContactAODepthNormalRenderOptions {
  readonly frameKey?: string
  /** Full-resolution render size; scaled for both targets. */
  readonly width?: number
  readonly height?: number
  /** Sibling editor roots to exclude (guides, outline, particles). */
  readonly excludeRoots?: readonly THREE.Object3D[]
  /** Bind the compile-able GPU screen walk on completion (default true). */
  readonly gpuWalk?: boolean
}

const CONTACT_AO_DEPTH_MATERIAL_GLSL = /* glsl */ `
uniform float uNear;
uniform float uFar;
uniform float uOrthographic;
void main() {
  float d = clamp(gl_FragCoord.z, 0.0, 1.0);
  // Mirrors contactAOLinearDepth in CONTACT_AO_GLSL.
  float meters = uOrthographic > 0.5
    ? mix(uNear, uFar, d)
    : 1.0 / mix(1.0 / uNear, 1.0 / uFar, d);
  gl_FragColor = vec4(meters, 0.0, 0.0, 1.0);
}
`

const CONTACT_AO_NORMAL_MATERIAL_GLSL = /* glsl */ `
varying vec3 vViewNormal;
void main() {
  // three.js view space (+Z toward viewer) -> library view-forward
  // (+Z away, facing normal z < 0): negate Z, encode n*0.5+0.5.
  vec3 n = normalize(vViewNormal);
  vec3 viewForward = vec3(n.x, n.y, -n.z);
  gl_FragColor = vec4(viewForward * 0.5 + 0.5, 1.0);
}
`

/**
 * Host-owned half-res depth+normal render targets for the compile-able
 * `CONTACT_AO_GLSL` `contactAOScreenAO` walk (evidence 3.26). Two
 * `WebGLRenderTarget`s at `ceil(w·scale) × ceil(h·scale)`:
 * - a `HalfFloatType` linear-depth color target (`.r` = linear forward
 *   meters, cleared to `CONTACT_AO_EMPTY_DEPTH = -1`) with an attached
 *   `DepthTexture` (`DepthFormat`, `UnsignedIntType`, `NearestFilter`);
 * - an `UnsignedByteType` view-forward normal target (encoded
 *   `n*0.5+0.5`, cleared to the facing normal `(0, 0, -1)`).
 *
 * Both use `NearestFilter` min/mag with no mipmaps; upsampling to full
 * resolution is nearest-texel (cliff-rejecting by construction — never
 * bilinear across a depth cliff). Explicit per-sampled-frame invalidation
 * (`captureFrame` / `invalidate`, sync/applyPose, resize, context loss,
 * dispose) prevents stale visibility after reverse seeks. Headless tests
 * inject synthetic GPU buffers (`setSyntheticDepthNormal`) to exercise the
 * identical decode + linearization + GLSL-mirror walk without a WebGL
 * context; **no GPU pixel parity is claimed** without a host.
 */
export class ContactAODepthNormalTarget {
  readonly resolutionScale: number
  private readonly nearOverride: number | null
  private readonly farOverride: number | null
  private depthTarget: THREE.WebGLRenderTarget | null = null
  private normalTarget: THREE.WebGLRenderTarget | null = null
  private readonly depthMaterial: THREE.ShaderMaterial
  private readonly normalMaterial: THREE.ShaderMaterial
  private valid = false
  private frameKey: string | null = null
  private renderCount = 0
  private invalidationCount = 0
  private gpuWalkEnabled = false
  private syntheticLoaded = false
  private syntheticRawDepth: Float64Array | null = null
  private syntheticEncodedNormals: Float32Array | null = null
  private syntheticCamera: ContactAOCameraParams | null = null
  private cameraParams: ContactAOCameraParams | null = null

  constructor(options: ContactAODepthNormalTargetOptions = {}) {
    this.resolutionScale =
      options.resolutionScale !== undefined &&
      Number.isFinite(options.resolutionScale) &&
      options.resolutionScale >= 0.1
        ? Math.min(1, options.resolutionScale)
        : 0.5
    this.nearOverride =
      options.near !== undefined && Number.isFinite(options.near) && options.near > 0
        ? options.near
        : null
    this.farOverride =
      options.far !== undefined && Number.isFinite(options.far) && options.far > 0
        ? options.far
        : null
    this.depthMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uNear: { value: 0.1 },
        uFar: { value: 100 },
        uOrthographic: { value: 0 },
      },
      vertexShader: /* glsl */ `
        void main() {
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: CONTACT_AO_DEPTH_MATERIAL_GLSL,
      depthTest: true,
      depthWrite: true,
    })
    this.normalMaterial = new THREE.ShaderMaterial({
      vertexShader: /* glsl */ `
        varying vec3 vViewNormal;
        void main() {
          vViewNormal = normalMatrix * normal;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: CONTACT_AO_NORMAL_MATERIAL_GLSL,
      depthTest: true,
      depthWrite: true,
    })
  }

  get depthRenderTarget(): THREE.WebGLRenderTarget | null {
    return this.depthTarget
  }

  get normalRenderTarget(): THREE.WebGLRenderTarget | null {
    return this.normalTarget
  }

  get depthTexture(): THREE.DepthTexture | null {
    return this.depthTarget?.depthTexture ?? null
  }

  /** Linear-depth color texture (`.r` in meters, `-1` = empty). */
  get linearDepthTexture(): THREE.Texture | null {
    return this.depthTarget?.texture ?? null
  }

  get normalTexture(): THREE.Texture | null {
    return this.normalTarget?.texture ?? null
  }

  /** Create or resize both targets; resizing disposes the old pair and invalidates. */
  resize(width: number, height: number, scale = this.resolutionScale): boolean {
    const size = contactAOHalfResolution(width, height, scale)
    if (
      this.depthTarget !== null &&
      this.normalTarget !== null &&
      this.depthTarget.width === size.width &&
      this.depthTarget.height === size.height
    ) {
      return false
    }
    this.depthTarget?.dispose()
    this.normalTarget?.dispose()
    const depthTexture = new THREE.DepthTexture(size.width, size.height, THREE.UnsignedIntType)
    depthTexture.format = THREE.DepthFormat
    depthTexture.minFilter = THREE.NearestFilter
    depthTexture.magFilter = THREE.NearestFilter
    depthTexture.generateMipmaps = false
    depthTexture.flipY = false
    depthTexture.name = 'ContactAOHardwareDepth'
    const depthTarget = new THREE.WebGLRenderTarget(size.width, size.height, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture,
      samples: 0,
    })
    depthTarget.texture.name = 'ContactAOLinearDepth'
    depthTarget.texture.generateMipmaps = false
    const normalTarget = new THREE.WebGLRenderTarget(size.width, size.height, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    })
    normalTarget.texture.name = 'ContactAOViewForwardNormal'
    normalTarget.texture.generateMipmaps = false
    this.depthTarget = depthTarget
    this.normalTarget = normalTarget
    this.invalidate()
    return true
  }

  /** Invalidate this frame's targets (seek, pose change, resize, context loss). */
  invalidate(): void {
    this.valid = false
    this.frameKey = null
    this.gpuWalkEnabled = false
    this.cameraParams = null
    this.invalidationCount++
  }

  /** Invalidate and pin the sampled-frame identity for the upcoming pass. */
  captureFrame(frameKey: string): void {
    this.invalidate()
    this.frameKey = frameKey
  }

  /**
   * Render scene linear depth and view-forward normals into the half-res
   * target pair, excluding editor helpers, transparent / non-depth-writing
   * materials and objects flagged `userData.contactAODepthExclude`. Restores
   * visibility, override material, clear colour and previous render target
   * in `finally`, including on throw.
   */
  render(
    renderer: {
      getRenderTarget?: () => THREE.WebGLRenderTarget | null
      setRenderTarget: (target: THREE.WebGLRenderTarget | null) => void
      getClearColor?: (target: THREE.Color) => THREE.Color
      getClearAlpha?: () => number
      setClearColor?: (color: THREE.ColorRepresentation, alpha?: number) => void
      clear?: (color?: boolean, depth?: boolean, stencil?: boolean) => void
      render: (scene: THREE.Scene, camera: THREE.Camera) => void
      autoClear?: boolean
    },
    scene: THREE.Scene,
    camera: THREE.Camera,
    options: ContactAODepthNormalRenderOptions = {},
  ): boolean {
    if (
      options.width !== undefined &&
      options.height !== undefined &&
      Number.isFinite(options.width) &&
      Number.isFinite(options.height) &&
      options.width > 0 &&
      options.height > 0
    ) {
      this.resize(options.width, options.height)
    }
    if (this.depthTarget === null || this.normalTarget === null) {
      this.resize(1, 1)
    }
    if (options.frameKey !== undefined) this.captureFrame(options.frameKey)
    else this.invalidate()
    const depthTarget = this.depthTarget!
    const normalTarget = this.normalTarget!
    const params = contactAOCameraParamsFromThree(
      camera,
      depthTarget.width,
      depthTarget.height,
    )
    const near = this.nearOverride ?? params.nearMeters
    const far = this.farOverride ?? params.farMeters
    this.depthMaterial.uniforms.uNear!.value = near
    this.depthMaterial.uniforms.uFar!.value = far
    this.depthMaterial.uniforms.uOrthographic!.value = params.orthographic ? 1 : 0

    const hidden: Array<{ object: THREE.Object3D; visible: boolean }> = []
    const isExcluded = (object: THREE.Object3D): boolean => {
      for (const root of options.excludeRoots ?? []) {
        let node: THREE.Object3D | null = object
        while (node !== null) {
          if (node === root) return true
          node = node.parent
        }
      }
      if (object.userData?.contactAODepthExclude === true) return true
      const material = (object as THREE.Mesh).material
      if (material !== undefined && material !== null) {
        const materials = Array.isArray(material) ? material : [material]
        if (
          materials.some(
            (m) =>
              m.transparent === true ||
              m.depthWrite === false ||
              m.visible === false,
          )
        ) {
          return true
        }
      }
      return false
    }
    const previousTarget = renderer.getRenderTarget?.() ?? null
    const previousOverride = scene.overrideMaterial
    const previousAutoClear = renderer.autoClear
    const previousClear = new THREE.Color(0, 0, 0)
    renderer.getClearColor?.(previousClear)
    const previousAlpha = renderer.getClearAlpha?.() ?? 1
    try {
      scene.traverse((object) => {
        if (!object.visible) return
        if (isExcluded(object)) {
          hidden.push({ object, visible: object.visible })
          object.visible = false
        }
      })
      renderer.autoClear = false
      // Default clear: linear depth -1 (empty), normal (0,0,-1) encoded.
      renderer.setRenderTarget(depthTarget)
      renderer.setClearColor?.(new THREE.Color(CONTACT_AO_EMPTY_DEPTH, 0, 0), 1)
      renderer.clear?.(true, true, false)
      scene.overrideMaterial = this.depthMaterial
      renderer.render(scene, camera)

      renderer.setRenderTarget(normalTarget)
      renderer.setClearColor?.(new THREE.Color(0.5, 0.5, 0), 1)
      renderer.clear?.(true, true, false)
      scene.overrideMaterial = this.normalMaterial
      renderer.render(scene, camera)

      this.syntheticLoaded = false
      this.syntheticRawDepth = null
      this.syntheticEncodedNormals = null
      this.syntheticCamera = null
      this.cameraParams = { ...params, nearMeters: near, farMeters: far }
      this.valid = true
      this.gpuWalkEnabled = options.gpuWalk !== false
      this.renderCount++
      return true
    } finally {
      scene.overrideMaterial = previousOverride
      for (const entry of hidden) entry.object.visible = entry.visible
      renderer.setClearColor?.(previousClear, previousAlpha)
      renderer.autoClear = previousAutoClear
      renderer.setRenderTarget(previousTarget)
    }
  }

  /**
   * Load a synthetic GPU depth/normal buffer pair (GL bottom-up row-major)
   * for headless parity tests. `rawDepth01`: `1` = empty; `encodedNormals`:
   * `n*0.5+0.5` view-forward normals (omitted = facing-normal fallback).
   * Sets `gpuWalkEnabled` as requested (default false: CPU grid field).
   */
  setSyntheticDepthNormal(
    rawDepth01: ArrayLike<number>,
    encodedNormals: ArrayLike<number> | undefined,
    width: number,
    height: number,
    camera: ContactAOCameraParams & { readonly orthographic?: boolean },
    gpuWalk = false,
  ): void {
    const w = Math.floor(width)
    const h = Math.floor(height)
    if (!(w > 0) || !(h > 0) || rawDepth01.length < w * h) {
      throw new Error('Synthetic contact-AO depth buffer must cover width × height texels.')
    }
    // Synthetic buffers are already at target resolution (scale 1).
    this.resize(w, h, 1)
    this.syntheticRawDepth = Float64Array.from({ length: w * h }, (_, i) => rawDepth01[i] ?? 1)
    this.syntheticEncodedNormals =
      encodedNormals !== undefined && encodedNormals.length >= w * h * 3
        ? Float32Array.from({ length: w * h * 3 }, (_, i) => encodedNormals[i] ?? 0)
        : null
    this.syntheticCamera = {
      ...camera,
      projection: camera.orthographic === true ? 'orthographic' : camera.projection,
    }
    this.cameraParams = this.syntheticCamera
    this.valid = true
    this.syntheticLoaded = true
    this.gpuWalkEnabled = gpuWalk
  }

  /** Top-left row-major CPU grid decoded from a synthetic/readback buffer pair. */
  gridSample(): ContactAOGridSample | null {
    if (
      !this.valid ||
      this.syntheticRawDepth === null ||
      this.syntheticCamera === null
    ) {
      return null
    }
    const width = this.depthTarget?.width ?? 0
    const height = this.depthTarget?.height ?? 0
    if (this.syntheticRawDepth.length !== width * height) return null
    return {
      grid: contactAOGridFromGpuBuffers(
        this.syntheticRawDepth,
        this.syntheticEncodedNormals ?? undefined,
        width,
        height,
        this.syntheticCamera,
      ),
      camera: this.syntheticCamera,
    }
  }

  /** Bind (or clear) the GPU-walk uniforms on a host lighting state. */
  bindUniforms(state: DitheredLightingState | null): void {
    if (state === null) return
    const active = this.valid && this.gpuWalkEnabled
    if (!active || this.depthTarget === null || this.normalTarget === null || this.cameraParams === null) {
      state.setContactAOGpuTextures(null)
      return
    }
    const p = this.cameraParams
    state.setContactAOGpuTextures({
      depthTexture: this.linearDepthTexture,
      normalTexture: this.normalTexture,
      width: this.depthTarget.width,
      height: this.depthTarget.height,
      principalPointX: p.principalPointX,
      principalPointY: p.principalPointY,
      focalPixelsY: p.focalPixelsY,
      orthoPixelsPerMeter: p.orthoPixelsPerMeter,
      orthographic: p.projection === 'orthographic',
      nearMeters: p.nearMeters,
      farMeters: p.farMeters,
    })
  }

  state(): ContactAODepthNormalTargetState {
    const dt = this.depthTexture
    return {
      created: this.depthTarget !== null && this.normalTarget !== null,
      valid: this.valid,
      resolutionScale: this.resolutionScale,
      width: this.depthTarget?.width ?? 0,
      height: this.depthTarget?.height ?? 0,
      frameKey: this.frameKey,
      renderCount: this.renderCount,
      invalidationCount: this.invalidationCount,
      depthMinFilter: this.depthTarget?.texture.minFilter ?? 0,
      depthMagFilter: this.depthTarget?.texture.magFilter ?? 0,
      depthColorType: this.depthTarget?.texture.type ?? null,
      hasDepthTexture: dt !== null,
      depthTextureMinFilter: dt?.minFilter ?? null,
      depthTextureMagFilter: dt?.magFilter ?? null,
      depthTextureFormat: dt?.format ?? null,
      depthTextureType: dt?.type ?? null,
      normalMinFilter: this.normalTarget?.texture.minFilter ?? 0,
      normalMagFilter: this.normalTarget?.texture.magFilter ?? 0,
      gpuWalkEnabled: this.gpuWalkEnabled,
      syntheticLoaded: this.syntheticLoaded,
      cameraParams: this.cameraParams,
    }
  }

  dispose(): void {
    this.depthTarget?.dispose()
    this.normalTarget?.dispose()
    this.depthTarget = null
    this.normalTarget = null
    this.depthMaterial.dispose()
    this.normalMaterial.dispose()
    this.invalidate()
    this.syntheticRawDepth = null
    this.syntheticEncodedNormals = null
    this.syntheticCamera = null
  }
}

function overlayHasContactAOLanes(
  overlay: SampledPropertyOverlay | undefined,
): boolean {
  return (
    overlay?.values.some(
      (entry) =>
        (entry.targetKind === 'project' &&
          (CONTACT_AO_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )) ||
        (entry.targetKind === 'material' &&
          (CONTACT_AO_MATERIAL_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )),
    ) ?? false
  )
}

/**
 * R09 material-lane overrides and stable per-material signatures sampled
 * from one overlay. Shared by `sync` and `applyPose` so a pose-only frame
 * reaches the exact same material-rebuild decision as a structural sync.
 */
function contactAOOverrideInputsFromOverlay(overlay: SampledPropertyOverlay): {
  readonly overrides: Record<string, ContactAOMaterialOverride>
  readonly signatures: ReadonlyMap<string, string>
} {
  const overrides = contactAOMaterialOverridesFromOverlay(overlay)
  const signatures = new Map<string, string>()
  for (const [materialId, override] of Object.entries(overrides)) {
    signatures.set(
      materialId,
      `${override.enabled === undefined ? '-' : override.enabled ? 1 : 0}:${override.ambientWeight ?? '-'}:${override.contactWeight ?? '-'}:${override.bakeWeight ?? '-'}`,
    )
  }
  return { overrides, signatures }
}

/**
 * Per-part contact-AO override signature over the material ids its faces
 * consume, or undefined when the part has no material ids. Absent lanes
 * resolve to `-`, so an unchanged/no-overlay frame keeps the key built at
 * the last sync and rebuilds nothing.
 */
function partContactAOOverrideKey(
  part: Pick<PartRecord, 'mesh'>,
  signatures: ReadonlyMap<string, string>,
): string | undefined {
  const partMaterialIds = new Set<string>()
  for (const face of part.mesh.faces) {
    if (face.materialId !== undefined && face.materialId !== null) {
      partMaterialIds.add(face.materialId)
    }
  }
  return partMaterialIds.size === 0
    ? undefined
    : [...partMaterialIds]
        .sort()
        .map((id) => `${id}=${signatures.get(id) ?? '-'}`)
        .join('|')
}

/**
 * One sampled frame's depth/normal grid for the contact-AO CPU field
 * (R09 wiring pin, 3.25): `grid` holds linear forward depth in meters
 * (+ optional view-forward normals) at the host's chosen resolution
 * (half-res by the record's `resolutionScale`), `camera` the matching
 * unprojection parameters. Supplied per sampled frame by the host
 * provider below — never cached across frames, so reverse seeks
 * recompute from that frame's grid (A/B/A identical by purity).
 */
export interface ContactAOGridSample {
  readonly grid: ContactAODepthGrid
  readonly camera: ContactAOCameraParams
}

function overlayHasLocalFogLanes(
  overlay: SampledPropertyOverlay | undefined,
): boolean {
  return (
    overlay?.values.some(
      (entry) =>
        (entry.targetKind === 'project' &&
          (LOCAL_FOG_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )) ||
        (entry.targetKind === 'vfx' &&
          (LOCAL_FOG_VOLUME_LANE_PROPERTIES as readonly string[]).includes(
            entry.property,
          )),
    ) ?? false
  )
}

export class DocumentScene {
  readonly root = new THREE.Group()
  /**
   * Editor-only socket guides (A2). Sibling of `root`, never a child:
   * part picking and document bounds only ever traverse `root`, and the
   * exporter/renderer build their own scenes from the document.
   */
  readonly guidesRoot = new THREE.Group()
  /**
   * Editor-only R11 edge-outline overlay (R13). Sibling of `root` like
   * `guidesRoot`: world-space segments rebuilt when poses change, so
   * picking and document bounds (which traverse `root`) never see them.
   */
  readonly outlineRoot = new THREE.Group()
  /**
   * Inputs the current overlay was built from: enabled flag plus, per
   * visible part in document order, its mesh identity and posed world
   * matrix elements. Comparing by mesh identity (not just part id +
   * transform) makes a same-transform mesh edit — and same-id mesh
   * replacements — refresh the overlay, while an unchanged sync is a
   * no-op and a pose-only change reuses cached local topology.
   */
  private outlineInputs: {
    readonly enabled: boolean
    readonly entries: ReadonlyArray<{
      readonly partId: string
      readonly mesh: Mesh
      /** S4 evaluated-sample key for skinned parts ('' for rigid). */
      readonly skinKey: string
      /**
       * World-matrix elements the overlay was built from (F09): retained
       * from the fresh matrix composed for this sync/pose, compared
       * numerically — no per-frame `elements.join(',')` strings.
       */
      readonly elements: readonly number[]
    }>
  } = { enabled: false, entries: [] }
  /**
   * Inputs the stored part matrices were last composed from (F09):
   * the group records (by identity, per the file-wide immutable-snapshot
   * assumption) and a numeric copy of the sampled pose overrides. A
   * pose frame whose part record and whole ancestor chain match this
   * snapshot recomposes to the identical matrix, so `applyPose` skips
   * the compose entirely and only refreshes metadata. Any mismatch —
   * new record, edited group, added/removed/changed override on the
   * chain — falls back to the full compose + numeric comparison.
   */
  private poseSnapshot: {
    readonly groupsById: ReadonlyMap<string, GroupRecord>
    readonly overrides: ReadonlyMap<string, PoseOverrideSnapshot>
  } | null = null
  private outlinesEnabled: boolean
  private readonly instanceBatching: boolean
  private guideSignature = ''
  private readonly parts = new Map<string, PartObject>()
  /**
   * l5j.2 instance batches by stable key. Batched parts keep their canonical
   * mesh in `detachedRoot` (never rendered or raycast) so the single
   * InstancedMesh is the only draw for that geometry set.
   */
  private readonly batches = new Map<string, LiveInstanceBatch>()
  private readonly batchByObject = new WeakMap<THREE.Object3D, LiveInstanceBatch>()
  private readonly detachedRoot = new THREE.Group()
  private readonly textures = new TextureCache()
  private readonly lighting: DitheredLightingState
  /**
   * 3.29 sky background pass (sibling of `root` in the host scene, never
   * document geometry). Created lazily by `setOrderedFogBackgroundScene`
   * and hidden unless the live ordered-fog record opts into `'sky'`.
   */
  private orderedFogBackgroundPass: OrderedFogBackgroundPass | null = null
  private readonly vertexSnap: VertexSnapState
  /**
   * Last frame pushed by `setLightingFrame` (D03), compared numerically so
   * unchanged camera/height calls touch no uniforms at all. Null until the
   * first call — the shared uniforms start at the invalid legacy fallback.
   */
  private lightingFrameCache: GrainFrame | null = null
  /**
   * R04 (lowpoly-modler-5pss.3.4): last typed-light rig evaluation
   * pushed by `sync`/`applyPose` (clip-sampled when a light sample was
   * supplied, pose-sampled otherwise), or null on the legacy-only
   * path. Exposed via {@link DocumentScene.evaluatedLightRig} so
   * inspection/headless comparisons can verify the viewport consumed
   * the same world records the evaluator produced.
   */
  private lastEvaluatedLightRig: EvaluatedLightRig | null = null
  /** Sampled property overlay from the last rig resolution (R09 material lanes). */
  private lastSampledOverlay: SampledPropertyOverlay | undefined
  /**
   * R07 wiring: live R08 spot-shadow plan key last pushed (lamp
   * id/slot/pose/cone/range/near/atlas size). A bound depth texture
   * is only valid under the key it was rendered for; see
   * {@link DocumentScene.syncSpotShadowBinding}.
   */
  private lastSpotShadowPlanKey: string | null = null
  /**
   * R10 wiring: seeded-particle pass lives in its own sibling root
   * (never `root`): picking, document bounds and export traverse only
   * `root`, so evaluated particles can never leak into any of them.
   * The Viewport host adds this root to its scene beside `root`.
   */
  readonly particleRoot = new THREE.Group()
  private seededParticleMesh: THREE.Mesh | null = null
  private seededParticleGeometry: THREE.InstancedBufferGeometry | null = null
  private seededParticleMaterial: THREE.ShaderMaterial | null = null
  private seededAttributes: {
    readonly positions: THREE.InstancedBufferAttribute
    readonly colors: THREE.InstancedBufferAttribute
    readonly sizeAlpha: THREE.InstancedBufferAttribute
    readonly depthParams: THREE.InstancedBufferAttribute
  } | null = null
  /**
   * Last frame context particles were resolved against (document +
   * pose overrides + light sample). Setters (time/camera/depth)
   * re-evaluate the pool from this context on every call — there is
   * no cross-frame pool cache, so reverse seeks never observe stale
   * particles (per-frame invalidation, R10 wiring).
   */
  private seededParticleContext: {
    readonly document: ProjectDocument
    readonly poseOverrides?: PoseOverrideMap
    readonly sample?: DocumentSceneLightSample
  } | null = null
  private lastSeededParticlesConfig: ViewportSeededParticlesConfig | null = null
  private lastSeededParticlePlan: ResolvedSeededParticlePlan | null = null
  private lastSeededParticlePool: SeededParticlePoolResult | null = null
  private seededParticleTimeSeconds = 0
  private seededParticleCamera: THREE.Camera | null = null
  private seededScreenHeight = 0
  private seededPixelRatio = 1
  /**
   * Host-supplied centre-depth provider (e.g. a GPU half-resolution
   * opaque depth target sampled at the particle centre / min over
   * footprint tiles). Null = the CPU reference raycast provider below.
   */
  private seededDepthProvider:
    | ((particle: SeededParticleBaseInfo, cameraPosition: { x: number; y: number; z: number }) => number | null)
    | null = null
  /**
   * R10 GPU depth target (3.23): host-owned half-res opaque depth target
   * bound here when the host renders one. Null = CPU centre/min-footprint
   * raycast provider is the explicit fallback.
   */
  private seededDepthTarget: SeededParticleDepthTarget | null = null
  private seededPreviewActive = false
  private seededPreviewConfig: ViewportSeededParticlesConfig | null = null
  /**
   * R09 wiring (3.25): contact/AO CPU-field state. The ambient factor
   * field is recomputed from the current frame's depth/normal grid
   * on every sync/applyPose and setter — no cross-frame cache — and
   * uploaded as a half-res `NearestFilter` DataTexture (bilinear
   * upsampling across depth cliffs is forbidden; nearest texel reads
   * preserve the library's cliff-break rule). GPU depth/normal
   * targets (3.23 pattern) are unavailable today, so the grid comes
   * from the host provider seam below; with no provider the plan
   * degrades to the named baked-only/unavailable tiers (factor 1).
   */
  private contactAOContext: {
    readonly document: ProjectDocument
    readonly poseOverrides?: PoseOverrideMap
    readonly sample?: DocumentSceneLightSample
  } | null = null
  private lastContactAOConfig: ViewportContactAORecord | null = null
  private lastContactAOPlan: ResolvedContactAOPlan | null = null
  private lastContactAODiagnostics: readonly string[] = []
  private lastContactAOField: Float32Array | null = null
  private contactAOFieldTexture: THREE.DataTexture | null = null
  private contactAOCamera: THREE.Camera | null = null
  private contactAODepthGridProvider:
    | ((frame: {
        readonly document: ProjectDocument
        readonly camera: THREE.Camera | null
      }) => ContactAOGridSample | null)
    | null = null
  /** 3.26: host-owned half-res GPU depth/normal target pair (opt-in GPU walk). */
  private contactAODepthTargets: ContactAODepthNormalTarget | null = null
  private contactAOPreviewActive = false
  private contactAOPreviewConfig: ViewportContactAORecord | null = null
  /** Last rig pushed via {@link pushLightingRig} (contact aggregates read its slots). */
  private lastPushedRig: ResolvedLightingRig | null = null
  private hiddenPartIds: ReadonlySet<string> = new Set<string>()
  private previewOverrides: ReadonlyMap<string, THREE.Texture> = new Map()
  /**
   * Preview overrides as of the last completed sync (F03). Diffing the
   * current overrides against this snapshot at sync time collapses any
   * number of `setPreviewOverrides` calls made since then to their net
   * effect — start-then-cancel before a sync rebuilds nothing.
   */
  private syncedPreviewOverrides: ReadonlyMap<string, THREE.Texture> = new Map()
  /**
   * Visible world bounds cache (4yi.1): per-part world boxes plus the
   * published union. Camera gestures consume the cached union with
   * zero per-part scans. Entries are refreshed only for tracked changed
   * part ids (F09) — rebuilt geometry or a changed world matrix — and
   * deleted separately at removal sites, so no render-key/transform
   * fingerprint string is ever composed for bounds. The retained
   * geometry identity records which derived geometry the box came from.
   */
  private readonly partWorldBounds = new Map<
    string,
    { geometry: THREE.BufferGeometry; box: THREE.Box3 }
  >()
  private visibleBoundsCache: THREE.Box3 | null = null
  private visibleBoundsDirty = true
  private _boundsVersion = 0
  /**
   * A8 conservative raycast bounds state: one entry per render-root child
   * (ordinary part mesh or InstancedMesh batch) plus per-slot instance boxes
   * for batches. Entries follow `root.children` order; part world boxes come
   * from `partWorldBounds` and are refit incrementally on pose/transform
   * changes, while membership/hidden/instance-slot changes rebuild entries.
   * Queries never mutate the shared raycaster: no near/far or state changes.
   */
  private raycastRootEntries: RaycastBoundsRootEntry[] = []
  private readonly raycastEntryByObject = new Map<
    THREE.Object3D,
    RaycastBoundsRootEntry
  >()
  private readonly raycastPartBindings = new Map<
    string,
    RaycastPartBinding
  >()
  private raycastRootTriangleWorkload = 0
  private raycastAggregatesDirty = false
  private readonly raycastBoundsCounters = {
    constructions: 0,
    refits: 0,
    aggregateRefits: 0,
    queries: 0,
    acceleratedQueries: 0,
    fallbackQueries: 0,
    rootObjectTests: 0,
    skippedRootObjects: 0,
    instanceTests: 0,
    skippedInstances: 0,
    triangleTests: 0,
    skippedTriangleTests: 0,
    boundsChecks: 0,
    lastConstructionMs: 0,
    lastRefitMs: 0,
    lastAggregateRefitMs: 0,
    lastQueryAccelerated: false,
  }
  private readonly raycastQueryScratch: RaycastQueryCounters =
    createRaycastQueryCounters()
  /** S4 bounded evaluated-skin frame cache (see skinnedEvaluation). */
  private readonly skinCache = new SkinEvaluationCache()
  /**
   * Shared frame/palette provider over this scene's cache: overlays and
   * helpers handed this provider hit the scene's evaluated frames (and
   * palette counts) instead of re-evaluating per consumer.
   */
  readonly skinEvaluationProvider = new SkinEvaluationProvider(this.skinCache)
  private skinInvalidPartIds: string[] = []

  /** Incremented whenever the published visible union actually changes. */
  get boundsVersion(): number {
    return this._boundsVersion
  }

  /** Union of visible part world bounds, or null when nothing is visible. */
  visibleBounds(): THREE.Box3 | null {
    if (this.visibleBoundsDirty) {
      const union = new THREE.Box3()
      let found = false
      for (const entry of this.partWorldBounds.values()) {
        if (entry.box.isEmpty()) continue
        union.union(entry.box)
        found = true
      }
      const next = found ? union : null
      const changed =
        (next === null) !== (this.visibleBoundsCache === null) ||
        (next !== null &&
          this.visibleBoundsCache !== null &&
          !next.equals(this.visibleBoundsCache))
      if (changed) {
        this.visibleBoundsCache = next
        this._boundsVersion += 1
      }
      this.visibleBoundsDirty = false
    }
    return this.visibleBoundsCache === null
      ? null
      : this.visibleBoundsCache.clone()
  }

  /** Cached world bounds of one synced part, or null when absent/hidden. */
  getPartWorldBounds(partId: string): THREE.Box3 | null {
    const entry = this.partWorldBounds.get(partId)
    return entry === undefined ? null : entry.box.clone()
  }

  /**
   * S4 cache/palette instrumentation: palette computations (once per rig
   * per sampled frame with skinned parts), cache hits/misses/evictions.
   * GPU evaluation is deliberately not enabled: CPU evaluation is the
   * measured path (see skinnedEvaluation.test.ts perf comparison).
   */
  skinEvaluationReport(): SkinEvaluationStats & {
    readonly skinnedPartIds: string[]
    readonly invalidSkinnedPartIds: string[]
    readonly gpuEvaluationEnabled: false
  } {
    const skinnedPartIds: string[] = []
    for (const [partId, partObject] of this.parts) {
      if (partObject.skin?.bind) skinnedPartIds.push(partId)
    }
    return {
      ...this.skinCache.stats,
      skinnedPartIds,
      invalidSkinnedPartIds: [...this.skinInvalidPartIds],
      gpuEvaluationEnabled: false,
    }
  }

  /** Drop cached evaluated skin frames (all, or one part's) and force re-apply. */
  invalidateSkinEvaluation(partId?: string): void {
    if (partId === undefined) {
      this.skinCache.invalidate()
      for (const partObject of this.parts.values()) {
        if (partObject.skin !== undefined) {
          partObject.skin.frame = null
          partObject.skin.applied = false
        }
      }
    } else {
      this.skinCache.invalidatePart(partId)
      const partObject = this.parts.get(partId)
      if (partObject?.skin !== undefined) {
        partObject.skin.frame = null
        partObject.skin.applied = false
      }
    }
  }

  /** Currently applied evaluated frame for a skinned part, or null. */
  getEvaluatedSkinFrame(partId: string): EvaluatedSkinFrame | null {
    return this.parts.get(partId)?.skin?.frame ?? null
  }

  /**
   * S4: evaluate persisted skins for the current sample and write the
   * deformed surface into each skinned part's existing derived geometry
   * (in place — no per-frame geometry/material rebuild). One palette is
   * resolved for the rig; frames come from the bounded typed cache.
   * Parts whose record vanished or whose bind turned invalid restore
   * their captured rest surface and follow the rigid path. Must run
   * AFTER part world matrices for this sample are stored on the objects
   * (evaluated local space is defined against the posed matrix), and
   * before bounds/outlines/instance reconciliation consume geometry.
   */
  private updateSkinnedParts(
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
  ): { boundsChangedPartIds: Set<string>; changed: boolean } {
    const boundsChangedPartIds = new Set<string>()
    let changed = false
    const invalid: string[] = []
    interface Candidate {
      part: PartRecord
      partObject: PartObject
      runtime: SkinnedPartRuntime
      bind: NonNullable<SkinnedPartRuntime['bind']>
      record: NonNullable<ReturnType<typeof skinRecordFor>>
    }
    const valid: Candidate[] = []

    for (const part of document.parts) {
      const partObject = this.parts.get(part.id)
      if (partObject === undefined) continue
      const record = skinRecordFor(document, part.id)
      if (record === undefined) {
        if (partObject.skin !== undefined) {
          if (partObject.skin.applied) {
            restoreRestSkinGeometry(partObject.derived, partObject.skin.snapshot)
            partObject.skin.applied = false
            boundsChangedPartIds.add(part.id)
            changed = true
          }
          partObject.skin = undefined
          this.skinCache.invalidatePart(part.id)
        }
        continue
      }
      let runtime = partObject.skin
      if (runtime === undefined) {
        runtime = createSkinnedPartRuntime(partObject.derived)
        partObject.skin = runtime
      }
      runtime.record = record
      // Value-based bind-state key (record/mesh identity + rig-rest +
      // record/topology fingerprints): a rig REST move presented on the
      // same objects re-resolves the bind instead of serving stale frames.
      const bindKey = skinPartBindStateKey(document, part.id, part.mesh, record)
      if (runtime.bindKey !== bindKey) {
        const resolved = resolvePersistedSkinBind(document, part.id)
        const wasApplied = runtime.applied
        runtime.bind = resolved.bind
        runtime.invalidReason = resolved.invalidReason
        runtime.bindKey = bindKey
        runtime.frame = null
        runtime.applied = false
        this.skinCache.invalidatePart(part.id)
        if (wasApplied && resolved.bind === null) {
          restoreRestSkinGeometry(partObject.derived, runtime.snapshot)
          boundsChangedPartIds.add(part.id)
          changed = true
        }
      }
      if (runtime.bind !== null) {
        valid.push({ part, partObject, runtime, bind: runtime.bind, record })
      } else if (runtime.invalidReason !== null) {
        invalid.push(part.id)
      }
    }
    this.skinInvalidPartIds = invalid
    if (valid.length === 0) return { boundsChangedPartIds, changed }

    // Via the shared provider memo: scene + overlay sample of the same
    // rig/pose compute the palette once total, not once per consumer.
    const palette = this.skinEvaluationProvider.getSharedPalette(
      valid.map((c) => c.bind),
      document,
      poseOverrides,
    )
    if (palette === null) return { boundsChangedPartIds, changed }

    for (const { part, partObject, runtime, bind, record } of valid) {
      const { skinMatrices, jointWorldPositions } = skinMatricesForBind(
        bind, palette, document, poseOverrides,
        () => this.skinCache.recordPaletteComputed(),
      )
      const posed = partObject.object.matrix
      const key = skinEvaluationCacheKey(
        part.id, part.mesh, record, palette, posed,
        skinBindFingerprint(bind),
        skinRigRestFingerprint(document, part.id),
        skinDocumentKey(document),
        skinMatrices,
      )
      const restDerived: DerivedPartGeometry = {
        ...partObject.derived,
        triangles: runtime.snapshot.triangles,
      }
      const frame = this.skinCache.getOrCompute(key, () =>
        evaluateSkinnedPartFrame(
          document, part, restDerived, bind, skinMatrices, posed, jointWorldPositions,
        ))
      if (frame.cacheKey === undefined) {
        ;(frame as { cacheKey?: string }).cacheKey = key
      }
      runtime.lastKey = key
      if (runtime.frame !== frame || !runtime.applied) {
        if (applyEvaluatedSkinFrame(partObject.derived, frame)) {
          runtime.frame = frame
          runtime.applied = true
          boundsChangedPartIds.add(part.id)
          changed = true
        }
      } else {
        runtime.frame = frame
      }
    }
    return { boundsChangedPartIds, changed }
  }

  /** Diagnostic snapshot of convex raycast bounds state and query counters. */
  raycastBoundsReport(): RaycastBoundsReport {
    let instanceEntries = 0
    for (const entry of this.raycastRootEntries) {
      instanceEntries += entry.batch?.slotToPartId.length ?? 0
    }
    return {
      rootEntries: this.raycastRootEntries.length,
      instanceEntries,
      rootTriangles: this.raycastRootTriangleWorkload,
      ...this.raycastBoundsCounters,
    }
  }

  private copyPartRaycastBounds(
    partId: string,
    target: THREE.Box3,
  ): boolean {
    const source = this.partWorldBounds.get(partId)
    if (source === undefined) {
      return false
    }
    return copyExpandedRaycastBox(target, source.box)
  }

  /** Union the padded instance boxes of one batch into its root box. */
  private computeBatchUnionBox(entry: RaycastBoundsRootEntry): boolean {
    const count = entry.instanceBoxes.length
    if (count === 0) {
      return false
    }
    for (let slot = 0; slot < count; slot += 1) {
      if (entry.instanceBounded[slot] !== true) {
        return false
      }
    }
    entry.box.copy(entry.instanceBoxes[0]!)
    for (let slot = 1; slot < count; slot += 1) {
      entry.box.union(entry.instanceBoxes[slot]!)
    }
    return true
  }

  private rebuildRaycastBounds(): void {
    const started = raycastNow()
    this.raycastRootEntries = []
    this.raycastEntryByObject.clear()
    this.raycastPartBindings.clear()
    this.raycastRootTriangleWorkload = 0
    this.raycastAggregatesDirty = false

    for (const child of this.root.children) {
      const batch = this.batchByObject.get(child) ?? null
      const entry: RaycastBoundsRootEntry = {
        object: child,
        box: new THREE.Box3(),
        bounded: false,
        batch,
        instanceBoxes: [],
        instanceBounded: [],
        perInstanceTriangles: 0,
        triangleCount: 0,
        aggregateDirty: false,
      }
      if (batch !== null) {
        const count = batch.slotToPartId.length
        entry.perInstanceTriangles = batch.triangleCount
        entry.triangleCount = batch.triangleCount * count
        for (let slot = 0; slot < count; slot += 1) {
          const partId = batch.slotToPartId[slot]!
          const box = new THREE.Box3()
          entry.instanceBoxes.push(box)
          entry.instanceBounded.push(false)
          this.raycastPartBindings.set(partId, { entry, slot })
          const bounded = this.copyPartRaycastBounds(partId, box)
          entry.instanceBounded[slot] = bounded
        }
        entry.bounded = this.computeBatchUnionBox(entry)
      } else {
        const partId =
          typeof child.userData.partId === 'string'
            ? child.userData.partId
            : null
        if (partId !== null) {
          this.raycastPartBindings.set(partId, { entry, slot: -1 })
        }
        entry.triangleCount = objectTriangleCount(child)
        entry.bounded =
          partId !== null && this.copyPartRaycastBounds(partId, entry.box)
      }
      this.raycastRootEntries.push(entry)
      this.raycastEntryByObject.set(child, entry)
      this.raycastRootTriangleWorkload += entry.triangleCount
    }

    this.raycastBoundsCounters.constructions += 1
    this.raycastBoundsCounters.lastConstructionMs = raycastNow() - started
  }

  /** Incrementally refit boxes for tracked changed part ids only. */
  private refitRaycastBounds(
    changedPartIds: ReadonlySet<string>,
  ): void {
    if (changedPartIds.size === 0) {
      return
    }
    const started = raycastNow()
    let touched = false
    for (const partId of changedPartIds) {
      const binding = this.raycastPartBindings.get(partId)
      if (binding === undefined) {
        continue
      }
      touched = true
      const entry = binding.entry
      if (binding.slot < 0) {
        entry.bounded = this.copyPartRaycastBounds(partId, entry.box)
      } else {
        const target = entry.instanceBoxes[binding.slot]
        if (target === undefined) {
          continue
        }
        const bounded = this.copyPartRaycastBounds(partId, target)
        entry.instanceBounded[binding.slot] = bounded
        entry.aggregateDirty = true
        this.raycastAggregatesDirty = true
      }
    }
    if (touched) {
      this.raycastBoundsCounters.refits += 1
      this.raycastBoundsCounters.lastRefitMs = raycastNow() - started
    }
  }

  private refreshRaycastBounds(
    rootsChanged: boolean,
    changedPartIds?: ReadonlySet<string>,
  ): void {
    if (rootsChanged) {
      this.rebuildRaycastBounds()
    } else if (changedPartIds !== undefined) {
      this.refitRaycastBounds(changedPartIds)
    }
  }

  private refreshDirtyRaycastAggregates(): void {
    if (!this.raycastAggregatesDirty) {
      return
    }
    let any = false
    let started = 0
    for (const entry of this.raycastRootEntries) {
      if (entry.batch === null || !entry.aggregateDirty) {
        continue
      }
      if (!any) {
        started = raycastNow()
        any = true
      }
      entry.bounded = this.computeBatchUnionBox(entry)
      entry.aggregateDirty = false
    }
    this.raycastAggregatesDirty = false
    if (any) {
      this.raycastBoundsCounters.aggregateRefits += 1
      this.raycastBoundsCounters.lastAggregateRefitMs = raycastNow() - started
    }
  }

  private triangleWorkloadForObjects(
    objects: readonly THREE.Object3D[],
  ): number {
    if (objects === this.root.children) {
      return this.raycastRootTriangleWorkload
    }
    let total = 0
    for (let index = 0; index < objects.length; index += 1) {
      const object = objects[index]!
      const entry = this.raycastEntryByObject.get(object)
      total +=
        entry === undefined ? objectTriangleCount(object) : entry.triangleCount
    }
    return total
  }

  /**
   * Conservative bounds-filtered equivalent of
   * `raycaster.intersectObjects(objects, false)`.
   *
   * Root and instance AABBs prune candidates before exact Three.js
   * intersections while preserving input/root order, stable equal-distance
   * ordering, layers, near/far and exact hit filtering. Unknown or unbounded
   * objects take the full exact raycast fallback; tiny inputs stay on the
   * direct exhaustive path. The shared raycaster is never mutated.
   */
  intersectObjects(
    raycaster: THREE.Raycaster,
    objects: readonly THREE.Object3D[],
    options: RaycastQueryOptions = {},
  ): THREE.Intersection[] {
    const q = this.raycastQueryScratch
    resetRaycastQueryCounters(q)
    q.queries = 1
    q.rootObjects = objects.length
    const intersects: THREE.Intersection[] = []
    const mode = options.acceleration ?? 'auto'
    const ray = raycaster.ray
    const rayFinite =
      Number.isFinite(ray.origin.x) &&
      Number.isFinite(ray.origin.y) &&
      Number.isFinite(ray.origin.z) &&
      Number.isFinite(ray.direction.x) &&
      Number.isFinite(ray.direction.y) &&
      Number.isFinite(ray.direction.z)
    let accelerated = false
    if (mode !== 'off' && rayFinite) {
      const workload = this.triangleWorkloadForObjects(objects)
      if (
        mode === 'on' ||
        (this.raycastRootEntries.length > 0 &&
          workload >= RAYCAST_BOUNDS_MIN_TRIANGLES)
      ) {
        accelerated = true
        this.refreshDirtyRaycastAggregates()
        raycastSlabScratch.ox = ray.origin.x
        raycastSlabScratch.oy = ray.origin.y
        raycastSlabScratch.oz = ray.origin.z
        raycastSlabScratch.invX = 1 / ray.direction.x
        raycastSlabScratch.invY = 1 / ray.direction.y
        raycastSlabScratch.invZ = 1 / ray.direction.z
        const alignedRoot =
          objects === this.root.children &&
          this.raycastRootEntries.length === objects.length
        this.intersectObjectsAccelerated(
          raycaster,
          objects,
          alignedRoot,
          q,
          intersects,
        )
      }
    }
    if (!accelerated) {
      this.intersectObjectsExhaustive(raycaster, objects, q, intersects)
    }
    q.accelerated = accelerated
    intersects.sort((a, b) => a.distance - b.distance)

    const stats = this.raycastBoundsCounters
    stats.queries += 1
    if (accelerated) {
      stats.acceleratedQueries += 1
    } else {
      stats.fallbackQueries += 1
    }
    stats.boundsChecks += q.boundsChecks
    stats.rootObjectTests += q.rootObjectTests
    stats.skippedRootObjects += q.skippedRootObjects
    stats.instanceTests += q.instanceTests
    stats.skippedInstances += q.skippedInstances
    stats.triangleTests += q.triangleTests
    stats.skippedTriangleTests += q.skippedTriangleTests
    stats.lastQueryAccelerated = accelerated
    if (options.counters !== undefined) {
      const counters = options.counters
      counters.queries += q.queries
      counters.rootObjects += q.rootObjects
      counters.boundsChecks += q.boundsChecks
      counters.rootObjectTests += q.rootObjectTests
      counters.skippedRootObjects += q.skippedRootObjects
      counters.instanceTests += q.instanceTests
      counters.skippedInstances += q.skippedInstances
      counters.triangleTests += q.triangleTests
      counters.skippedTriangleTests += q.skippedTriangleTests
      counters.accelerated = accelerated
    }
    return intersects
  }

  private intersectObjectsExhaustive(
    raycaster: THREE.Raycaster,
    objects: readonly THREE.Object3D[],
    q: RaycastQueryCounters,
    intersects: THREE.Intersection[],
  ): void {
    for (let index = 0; index < objects.length; index += 1) {
      const object = objects[index]!
      if (!object.layers.test(raycaster.layers)) {
        continue
      }
      const entry = this.raycastEntryByObject.get(object)
      q.rootObjectTests += 1
      if (entry !== undefined && entry.batch !== null) {
        q.instanceTests += entry.batch.slotToPartId.length
        q.triangleTests += entry.triangleCount
      } else {
        q.triangleTests +=
          entry === undefined ? objectTriangleCount(object) : entry.triangleCount
      }
      object.raycast(raycaster, intersects)
    }
  }

  private intersectObjectsAccelerated(
    raycaster: THREE.Raycaster,
    objects: readonly THREE.Object3D[],
    alignedRoot: boolean,
    q: RaycastQueryCounters,
    intersects: THREE.Intersection[],
  ): void {
    for (let index = 0; index < objects.length; index += 1) {
      const object = objects[index]!
      if (!object.layers.test(raycaster.layers)) {
        continue
      }
      let entry: RaycastBoundsRootEntry | undefined
      if (alignedRoot) {
        const candidate = this.raycastRootEntries[index]
        if (candidate !== undefined && candidate.object === object) {
          entry = candidate
        }
      }
      if (entry === undefined) {
        entry = this.raycastEntryByObject.get(object)
      }
      if (entry === undefined) {
        q.rootObjectTests += 1
        q.triangleTests += objectTriangleCount(object)
        object.raycast(raycaster, intersects)
        continue
      }
      if (
        entry.batch !== null &&
        entry.batch.object === object &&
        entry.instanceBoxes.length === entry.batch.slotToPartId.length &&
        (object as unknown as { isInstancedMesh?: boolean }).isInstancedMesh ===
          true
      ) {
        q.boundsChecks += 1
        if (entry.bounded && !rayIntersectsRaycastBox(entry.box)) {
          q.skippedRootObjects += 1
          q.skippedInstances += entry.batch.slotToPartId.length
          q.skippedTriangleTests += entry.triangleCount
          continue
        }
        q.rootObjectTests += 1
        this.intersectBatchInstances(raycaster, object, entry, q, intersects)
        continue
      }
      if (entry.bounded) {
        q.boundsChecks += 1
        if (!rayIntersectsRaycastBox(entry.box)) {
          q.skippedRootObjects += 1
          q.skippedTriangleTests += entry.triangleCount
          continue
        }
      }
      q.rootObjectTests += 1
      q.triangleTests += entry.triangleCount
      object.raycast(raycaster, intersects)
    }
  }

  private intersectBatchInstances(
    raycaster: THREE.Raycaster,
    object: THREE.Object3D,
    entry: RaycastBoundsRootEntry,
    q: RaycastQueryCounters,
    intersects: THREE.Intersection[],
  ): void {
    const batch = entry.batch!
    const mesh = object as THREE.InstancedMesh
    const perInstanceTriangles = entry.perInstanceTriangles
    const count = batch.slotToPartId.length
    raycastScratchMesh.geometry = mesh.geometry
    raycastScratchMesh.material = mesh.material
    for (let slot = 0; slot < count; slot += 1) {
      if (entry.instanceBounded[slot] === true) {
        q.boundsChecks += 1
        const box = entry.instanceBoxes[slot]
        if (box === undefined || !rayIntersectsRaycastBox(box)) {
          q.skippedInstances += 1
          q.skippedTriangleTests += perInstanceTriangles
          continue
        }
      }
      q.instanceTests += 1
      q.triangleTests += perInstanceTriangles
      mesh.getMatrixAt(slot, raycastScratchMatrix)
      raycastScratchMesh.matrixWorld.multiplyMatrices(
        mesh.matrixWorld,
        raycastScratchMatrix,
      )
      raycastScratchHits.length = 0
      raycastScratchMesh.raycast(raycaster, raycastScratchHits)
      for (
        let hitIndex = 0;
        hitIndex < raycastScratchHits.length;
        hitIndex += 1
      ) {
        const hit = raycastScratchHits[hitIndex]!
        hit.object = object
        hit.instanceId = slot
        intersects.push(hit)
      }
      raycastScratchHits.length = 0
    }
    // Do not retain disposed batch geometry/material between queries.
    raycastScratchMesh.geometry = raycastScratchDefaultGeometry
    raycastScratchMesh.material = raycastScratchDefaultMaterial
  }

  /**
   * Refresh per-part world bounds for the tracked changed part ids
   * only (F09): callers pass exactly the parts rebuilt in this sync or
   * whose world matrix changed in this pose. Unchanged parts keep
   * their cached box with zero transforms and zero string keys;
   * removals delete their entry at the removal site. Returns whether
   * any entry changed.
   */
  private refreshPartBoundsCache(
    changedPartIds: ReadonlySet<string>,
  ): boolean {
    let changed = false
    for (const partId of changedPartIds) {
      const partObject = this.parts.get(partId)
      if (partObject === undefined) {
        if (this.partWorldBounds.delete(partId)) {
          changed = true
        }
        continue
      }
      const geometry = partObject.derived.geometry
      const local = geometry.boundingBox
      if (local === null || local.isEmpty()) {
        if (this.partWorldBounds.delete(partId)) {
          changed = true
        }
        continue
      }
      const box = local.clone().applyMatrix4(partObject.object.matrixWorld)
      boundsStats.boxTransforms += 1
      this.partWorldBounds.set(partId, { geometry, box })
      changed = true
    }
    if (changed) {
      this.visibleBoundsDirty = true
    }
    return changed
  }

  /**
   * Whether recomposing this part's world matrix from the current
   * document + pose overrides would reproduce its stored matrix (F09
   * skip-compose, see `poseSnapshot`): the part record is the identical
   * object, every ancestor group record is the identical object, and
   * the sampled override on the part and each ancestor matches the
   * snapshot numerically. The ancestor walk mirrors
   * `createParentWorldMatrix` (missing group ends the chain, cycles
   * terminate) with no extra group-lookup build (4yi.4).
   */
  private poseChainUnchanged(
    partObject: PartObject,
    part: PartRecord,
    groupsById: ReadonlyMap<string, GroupRecord>,
    poseOverrides: PoseOverrideMap | undefined,
  ): boolean {
    const snapshot = this.poseSnapshot
    if (snapshot === null || partObject.part !== part) {
      return false
    }
    if (
      !poseOverrideMatches(
        poseOverrides?.get(part.id),
        snapshot.overrides.get(part.id),
      )
    ) {
      return false
    }
    let parentId = part.parentGroupId
    let hops = groupsById.size + 1
    while (parentId !== null && hops > 0) {
      hops -= 1
      const group = groupsById.get(parentId)
      if (snapshot.groupsById.get(parentId) !== group) {
        return false
      }
      if (group === undefined) {
        break
      }
      if (
        !poseOverrideMatches(
          poseOverrides?.get(group.id),
          snapshot.overrides.get(group.id),
        )
      ) {
        return false
      }
      parentId = group.parentGroupId
    }
    return true
  }

  /** Record the inputs the stored matrices were just composed from (F09). */
  private rememberPoseInputs(
    groupsById: ReadonlyMap<string, GroupRecord>,
    poseOverrides: PoseOverrideMap | undefined,
  ): void {
    this.poseSnapshot = {
      groupsById,
      overrides: snapshotPoseOverrides(poseOverrides),
    }
  }

  constructor(
    options: {
      ditheredLighting?: boolean
      vertexSnap?: boolean
      vertexSnapAspect?: number
      /**
       * Transient viewport-only texture overrides by document texture
       * id (alternate PNG paint-job preview). Export/render paths build
       * their own scenes without this option and never see previews.
       */
      previewOverrides?: ReadonlyMap<string, THREE.Texture>
      /** R13: show the R11 crease/boundary edge outlines in the viewport. */
      outlines?: boolean
      /**
       * l5j.2: group eligible repeated parts into InstancedMesh batches.
       * Viewport-only; physical export captures pass false so their render
       * graph keeps one canonical mesh per part.
       */
      instanceBatching?: boolean
    } = {},
  ) {
    this.outlinesEnabled = options.outlines ?? false
    this.instanceBatching = options.instanceBatching ?? true
    this.outlineRoot.name = 'DocumentOutlines'
    this.particleRoot.name = 'SeededParticles'
    if (options.previewOverrides !== undefined) {
      this.previewOverrides = options.previewOverrides
    }
    this.root.name = 'DocumentScene'
    this.detachedRoot.name = 'DocumentSceneDetached'
    this.lighting = createDitheredLightingState(
      options.ditheredLighting ?? true,
    )
    this.vertexSnap = createVertexSnapState(
      options.vertexSnap ?? false,
      options.vertexSnapAspect,
    )
  }

  getPartObject(partId: string): PartObject | undefined {
    return this.parts.get(partId)
  }

  /** Number of visible logical parts (independent of instance batching). */
  get partCount(): number {
    return this.parts.size
  }

  /** Live instance batches in reconciliation order (tests/probes). */
  instanceBatchViews(): InstanceBatchView[] {
    return [...this.batches.values()].map((batch) => ({
      key: batch.key,
      partIds: [...batch.slotToPartId],
      partIdToSlot: new Map(batch.partIdToSlot),
      object: batch.object,
      geometry: batch.geometry,
      triangleCount: batch.triangleCount,
      instanceCount: batch.slotToPartId.length,
    }))
  }

  /** Instance slot for a batched part, or null when it renders ordinarily. */
  instanceSlotForPart(partId: string): number | null {
    const partObject = this.parts.get(partId)
    return partObject?.instance?.slot ?? null
  }

  /**
   * Draw submissions implied by the render root: one per InstancedMesh
   * batch (its shared geometry groups) plus each ordinary part mesh's
   * coalesced material groups. Bounds, picking and overlays never count.
   */
  renderSubmissionCount(): number {
    let submissions = 0
    for (const child of this.root.children) {
      const mesh = child as THREE.Mesh
      const groups = mesh.geometry?.groups
      submissions += groups !== undefined && groups.length > 0 ? groups.length : 1
    }
    return submissions
  }

  /**
   * Diagnostic snapshot of render batching (A3; tests/probes): root
   * children vs material groups/submissions and eligible/identity/fallback
   * part counts with fallback reasons.
   */
  renderBatchingReport(): {
    rootChildren: number
    rootGroups: number
    submissions: number
    parts: number
    instanceBatches: number
    groupedParts: number
    identityParts: number
    fallbackParts: number
    fallbackReasons: Record<RenderIndexFallbackReason, number>
    canonicalTriangles: number
    groupedTriangles: number
    uint16IndexBuffers: number
    uint32IndexBuffers: number
  } {
    let rootChildren = 0
    let rootGroups = 0
    for (const child of this.root.children) {
      rootChildren += 1
      const mesh = child as THREE.Mesh
      const groups = mesh.geometry?.groups
      rootGroups += groups !== undefined && groups.length > 0 ? groups.length : 1
    }
    let groupedParts = 0
    let identityParts = 0
    let fallbackParts = 0
    let canonicalTriangles = 0
    let groupedTriangles = 0
    let uint16IndexBuffers = 0
    let uint32IndexBuffers = 0
    const fallbackReasons: Record<RenderIndexFallbackReason, number> = {
      transparent: 0,
      cutout: 0,
      'unsupported-material': 0,
      'coplanar-tie': 0,
      'incomplete-spans': 0,
    }
    for (const partObject of this.parts.values()) {
      const derived = partObject.derived
      canonicalTriangles += derived.triangles.length
      if (derived.renderIndex !== null) {
        groupedParts += 1
        groupedTriangles += derived.triangles.length
        if (derived.renderIndex.usesUint32) {
          uint32IndexBuffers += 1
        } else {
          uint16IndexBuffers += 1
        }
      } else if (derived.renderFallback !== null) {
        fallbackParts += 1
        fallbackReasons[derived.renderFallback] += 1
      } else {
        identityParts += 1
      }
    }
    return {
      rootChildren,
      rootGroups,
      submissions: this.renderSubmissionCount(),
      parts: this.parts.size,
      instanceBatches: this.batches.size,
      groupedParts,
      identityParts,
      fallbackParts,
      fallbackReasons,
      canonicalTriangles,
      groupedTriangles,
      uint16IndexBuffers,
      uint32IndexBuffers,
    }
  }

  /**
   * Resolve an intersection's part id through the ordinary part mesh's
   * userData or the InstancedMesh's stable slot map. Returns null for
   * editor-only objects and stale instance slots.
   */
  partIdForIntersection(intersection: THREE.Intersection): string | null {
    const direct = intersection.object.userData.partId
    if (typeof direct === 'string') {
      return direct
    }
    const batch = this.batchByObject.get(intersection.object)
    const instanceId = intersection.instanceId
    if (batch === undefined || instanceId === undefined) {
      return null
    }
    return batch.slotToPartId[instanceId] ?? null
  }

  /**
   * One hit-resolution path for selection, paint, eyedropper and Shape
   * tools. Ordinary hits use the object's inverse world matrix; instance
   * hits recover the geometry-local point from the slot's instance matrix
   * and resolve the face through that part's original triangle map.
   */
  readHit(intersection: THREE.Intersection): PartHit | null {
    const partId = this.partIdForIntersection(intersection)
    if (partId === null) {
      return null
    }
    const partObject = this.parts.get(partId)
    if (partObject === undefined) {
      return null
    }
    const batch = this.batchByObject.get(intersection.object)
    let localPoint: THREE.Vector3 | undefined
    if (batch !== undefined && intersection.instanceId !== undefined) {
      const instanceMatrix = new THREE.Matrix4()
      batch.object.getMatrixAt(intersection.instanceId, instanceMatrix)
      const batchMatrixWorld = intersection.object.matrixWorld
      const worldMatrix = new THREE.Matrix4().multiplyMatrices(
        batchMatrixWorld,
        instanceMatrix,
      )
      worldMatrix.invert()
      localPoint = intersection.point.clone().applyMatrix4(worldMatrix)
    }
    return readPartHit(intersection, partObject.derived, localPoint)
  }

  /**
   * Texture allocation accounting (l5j.3): logical ids versus the distinct
   * shared GPU textures backing them, with estimated per-id bytes reported
   * separately from resident allocation bytes. Diagnostic only.
   */
  textureAllocations(): TextureCacheAllocations {
    return this.textures.allocations()
  }

  /**
   * Replace the transient preview overrides. On the next sync, only
   * consumers of pages whose effective binding actually changed rebuild
   * (F03); several calls before one sync collapse to their net effect
   * against the last synced overrides. The caller owns disposal of the
   * textures it passes (and of the ones it replaces) — the scene never
   * disposes preview textures.
   */
  setPreviewOverrides(overrides: ReadonlyMap<string, THREE.Texture>): void {
    let changed = overrides.size !== this.previewOverrides.size
    if (!changed) {
      for (const [textureId, texture] of overrides) {
        if (this.previewOverrides.get(textureId) !== texture) {
          changed = true
          break
        }
      }
    }
    if (changed) {
      this.previewOverrides = overrides
    }
  }

  /** Toggle shading without rebuilding geometry, textures or materials. */
  setDitheredLightingEnabled(enabled: boolean): void {
    this.lighting.setEnabled(enabled)
  }

  /**
   * 7t3.2 temporary continuous-light comparison (uniform only): lit
   * materials shade with unbanded Lambert from the shared rig, so normal
   * relief is visible even when ordinary dithered lighting is off.
   * Unlit materials are unaffected (they never enter this shader), and
   * turning it off restores the ordinary appearance exactly.
   */
  setContinuousLightingEnabled(enabled: boolean): void {
    this.lighting.setContinuousEnabled(enabled)
  }

  /** Whether the continuous-light comparison override is active. */
  get continuousLightingEnabled(): boolean {
    return this.lighting.uContinuousLighting.value > 0.5
  }

  /**
   * Uniform-only lighting preview (P03): push a resolved rig into the
   * shared shader uniforms in place. No part objects, geometry, textures
   * or bounds are touched and the document is never consulted — the
   * caller owns coalescing (at most one call per frame) and commits the
   * matching patch separately, after which `sync` renders the committed
   * rig. Restoring a cancelled gesture is a call with the committed rig.
   * D02 grain profile uniforms (active/bands/strength) ride the rig, so
   * previews can toggle the profile live; per-part rest transforms are
   * never touched here.
   */
  /** Last typed-light evaluation consumed by sync/applyPose (R04). */
  evaluatedLightRig(): EvaluatedLightRig | null {
    return this.lastEvaluatedLightRig
  }

  /**
   * R04 rig resolution: typed lamps evaluate through the shared
   * evaluator (clip+frame → `evaluateClipLightRig`; otherwise the
   * posed rest evaluation over `poseOverrides`, so a parented lamp
   * travels with its parent during ordinary playback/capture with no
   * transform keys on the lamp). The evaluated `worldRecords` feed
   * the shared shader rig resolver (parent already consumed, legacy
   * slot accounting re-checked there), and evaluated global lanes
   * ride `globals.presentation`. Documents without typed lamps and
   * without a light sample keep the exact legacy rig call.
   */
  private resolveSceneLightingRig(
    document: ProjectDocument,
    poseOverrides: PoseOverrideMap | undefined,
    sample: DocumentSceneLightSample | undefined,
  ): ResolvedLightingRig | null {
    const hasTypedLights = (document.lights?.length ?? 0) > 0
    // R04 repair: a passed sample only engages evaluation when the
    // document actually has typed lamps or light/project lanes to
    // sample — lamp-less playback/captures keep the exact legacy rig
    // path (and its cost profile) untouched.
    const clipHasLightLanes =
      sample?.clip?.propertyTracks?.some(
        (lane) => lane.targetKind === 'light' || lane.targetKind === 'project',
      ) ?? false
    const overlayHasLightLanes =
      sample?.propertyOverlay?.values.some(
        (entry) =>
          entry.targetKind === 'light' || entry.targetKind === 'project',
      ) ?? false
    // R07 wiring: local-fog lanes alone (vfx per-volume lanes, or
    // project tier lanes with no typed lamps in the document) also
    // engage evaluation so animated density/range/tier reach the rig
    // instead of silently keeping the authored config.
    const clipHasLocalFogLanes =
      sample?.clip?.propertyTracks?.some(
        (lane) =>
          (lane.targetKind === 'project' &&
            (LOCAL_FOG_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )) ||
          (lane.targetKind === 'vfx' &&
            (LOCAL_FOG_VOLUME_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )),
      ) ?? false
    const hasLocalFogOverlayLanes = overlayHasLocalFogLanes(
      sample?.propertyOverlay,
    )
    // R10 wiring: seeded-particle lanes (vfx per-emitter / project)
    // engage the same merged-registry sampling branch so a clip
    // carrying only particle lanes samples instead of degrading.
    const clipHasSeededParticleLanes =
      sample?.clip?.propertyTracks?.some(
        (lane) =>
          (lane.targetKind === 'project' &&
            (SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )) ||
          (lane.targetKind === 'vfx' &&
            (SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )),
      ) ?? false
    const hasSeededParticleOverlayLanes = overlayHasSeededParticleLanes(
      sample?.propertyOverlay,
    )
    // R09 wiring: contact-AO project lanes engage the same merged
    // branch (lane-only engagement, like local fog / seeded).
    const clipHasContactAOLanes =
      sample?.clip?.propertyTracks?.some(
        (lane) =>
          (lane.targetKind === 'project' &&
            (CONTACT_AO_PROJECT_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )) ||
          (lane.targetKind === 'material' &&
            (CONTACT_AO_MATERIAL_LANE_PROPERTIES as readonly string[]).includes(
              lane.property,
            )),
      ) ?? false
    const hasContactAOOverlayLanes = overlayHasContactAOLanes(
      sample?.propertyOverlay,
    )
    // M06: layered clips engage the merged-registry sampling branch below
    // (layered poses + overlay) instead of the base-only light evaluator,
    // so lamp parenting/aim follows composed layer output.
    const clipHasAnimationLayers =
      (sample?.clip?.layers?.length ?? 0) > 0
    const hasSample =
      sample !== undefined &&
      (sample.clip !== undefined ||
        sample.frame !== undefined ||
        sample.propertyOverlay !== undefined) &&
      (hasTypedLights ||
        clipHasLightLanes ||
        overlayHasLightLanes ||
        clipHasLocalFogLanes ||
        hasLocalFogOverlayLanes ||
        clipHasSeededParticleLanes ||
        hasSeededParticleOverlayLanes ||
        clipHasContactAOLanes ||
        hasContactAOOverlayLanes ||
        clipHasAnimationLayers)
    if (!hasTypedLights && !hasSample) {
      this.lastEvaluatedLightRig = null
      // No sampled lanes this frame (e.g. a rest applyPose after an
      // overlay frame): clear the stale overlay so material overrides
      // return to their authored defaults.
      this.lastSampledOverlay = undefined
      return null
    }
    let evaluated: EvaluatedLightRig
    let localFogOverlay: SampledPropertyOverlay | undefined
    try {
      if (
        sample?.clip !== undefined &&
        sample.frame !== undefined &&
        (clipHasLocalFogLanes ||
          clipHasSeededParticleLanes ||
          clipHasContactAOLanes ||
          clipHasAnimationLayers ||
          // F-I3-1: any project-singleton lane (ordered fog, cinematic
          // tone, light globals) must take the merged composed registry
          // branch; otherwise a fog-only clip silently degrades to rest
          // lighting and loses its spot intensity/visibility lanes.
          sample.clip.propertyTracks?.some(
            (lane) =>
              lane.targetKind === 'project' || lane.targetKind === 'vfx',
          ) === true)
      ) {
        // R07 merged threading (clip branch): the light-only
        // `evaluateClipLightRig` registry cannot resolve `vfx`
        // local-fog lanes (its `targetExists` knows only lamps), so
        // sampling pose + lanes here mirrors its contract with the
        // composed scene registry, a vfx existence check (unknown
        // volume ids stay ignored-but-reportable at merge time, per
        // `mergeLocalFogOverlay`), and the same lamp-aware check as
        // `evaluateClipLightRig` (lightEvaluation.ts `targetExists`:
        // known typed-light ids from the document) — without the
        // lamp check, non-singleton `light` lanes in a mixed clip
        // would throw here and the catch below would degrade the
        // whole frame to rest, losing light AND local-fog lanes.
        // Clips without local-fog lanes keep the exact existing
        // evaluator path below; an unknown light id still throws and
        // degrades safely to the posed rest evaluation.
        const clip = sample.clip
        const frame = sample.frame
        const lightIds = new Set(
          documentTypedLights(document).map((light) => light.id),
        )
        // M06: layered pose + property sampling (animationPose paths) so
        // the rig follows composed layers, incl. layer-only nodes.
        const poses = clipPoseOverrides(document, clip, frame)
        const overlay = clipPropertyOverlay(document, clip, frame, {
          registry: SCENE_LIGHTING_PROPERTY_REGISTRY,
          targetExists: (targetKind, targetId) =>
            targetKind === 'vfx' ||
            (targetKind === 'light' && lightIds.has(targetId)),
        })
        localFogOverlay = overlay
        evaluated = evaluateLightRig(document, {
          poseOverrides: poses,
          propertyOverlay: overlay,
          frame,
        })
      } else if (sample?.clip !== undefined && sample.frame !== undefined) {
        evaluated = evaluateClipLightRig(document, sample.clip, sample.frame)
      } else {
        evaluated = evaluateLightRig(document, {
          poseOverrides,
          propertyOverlay: sample?.propertyOverlay,
          frame: sample?.frame,
        })
        if (hasLocalFogOverlayLanes || hasContactAOOverlayLanes) {
          localFogOverlay = sample?.propertyOverlay
        }
      }
    } catch {
      // A clip whose lanes no longer resolve (e.g. a deleted lamp)
      // degrades to the posed rest evaluation instead of failing the
      // whole scene sync; the evaluator's diagnostics explain lamps.
      evaluated = evaluateLightRig(document, { poseOverrides })
      localFogOverlay = undefined
    }
    this.lastEvaluatedLightRig = evaluated
    // R07 wiring: animated local-fog lanes merge onto the authored
    // config for this frame (base document never mutated). Shaft
    // geometry resolves from the evaluated typed locals inside
    // `resolveLightingRig` (R02 `worldRecords` → R03 slots), and
    // this resolver runs on every sync/applyPose frame — that
    // per-frame re-resolve is what makes animated aim/range follow
    // in the shader, where lamp aim is snapshot-packed at rig-write
    // time (see `writeLocalFogUniforms` in ditheredLighting.ts);
    // a range increase therefore re-resolves instead of staying
    // pinned to the resolve-time snapshot range.
    const localFogConfig =
      localFogOverlay !== undefined
        ? mergeLocalFogOverlay(
            document.presentation?.localFogVolumes ?? null,
            localFogOverlay,
          )
        : (document.presentation?.localFogVolumes ?? null)
    // R09 wiring: animated contact-AO lanes merge onto the authored
    // record for this frame the same way (base never mutated). The
    // capability claim mirrors the depth-grid provider seam:
    // no provider => depth unavailable (named fallback tier); the
    // per-frame field refresh below re-resolves with the actual
    // sampled grid. Bakes are not plumbed per-vertex yet, so the
    // bake source is explicitly unavailable (F3).
    const contactAOConfig =
      localFogOverlay !== undefined
        ? mergeContactAOOverlay(
            (document.presentation?.contactAO ?? null) as unknown as
              | ViewportContactAORecord
              | null,
            localFogOverlay,
          )
        : ((document.presentation?.contactAO ?? null) as unknown as
            | ViewportContactAORecord
            | null)
    this.lastSampledOverlay = localFogOverlay ?? sample?.propertyOverlay
    return resolveLightingRig(
      evaluated.globals.presentation ?? document.presentation,
      {
        cinematicTone: document.presentation?.cinematicTone ?? null,
        orderedFog: document.presentation?.orderedFog ?? null,
        typedLights: [...evaluated.worldRecords],
        localFog: localFogConfig,
        contactAO: contactAOConfig,
        contactAOCapabilities: {
          depthAvailable: this.contactAODepthGridProvider !== null,
          bakeAvailable: false,
        },
      },
    )
  }

  previewLightingRig(rig: ResolvedLightingRig): void {
    lightingPreviewStats.uniformApplications += 1
    this.pushLightingRig(rig)
  }

  /**
   * Push one resolved rig and enforce the R08 shadow-texture key
   * rule (R07 wiring): a depth texture is valid only under the live
   * plan key it was rendered for (`spotShadowCacheKey` covers lamp
   * id/pose/cone/range/near + atlas size + casters). No product
   * depth pass binds a texture in `DocumentScene` yet, so whenever
   * the live plan key changes any previously bound texture is stale
   * by definition — clear it (lit fallback) rather than sampling
   * foreign depth; the depth-pass owner must re-render under the
   * live key and rebind. Caster-only changes keep the lamp key and
   * remain that owner's invalidation duty (the CPU sampler guards
   * them via the full atlas key).
   */
  private pushLightingRig(rig: ResolvedLightingRig): void {
    this.lastPushedRig = rig
    this.lighting.setRig(rig)
    const plan = rig.spotShadow ?? null
    const key =
      plan === null
        ? null
        : JSON.stringify([
            plan.lightId,
            plan.slotIndex,
            plan.lamp.position,
            plan.lamp.direction,
            plan.lamp.outerAngleRadians,
            plan.lamp.range,
            plan.lamp.nearMeters,
            plan.atlasSize,
          ])
    if (key !== this.lastSpotShadowPlanKey) {
      this.lastSpotShadowPlanKey = key
      this.lighting.setSpotShadowTexture(null)
    }
  }

  /**
   * Push the D03 grain frame (real camera projection + LOGICAL viewport
   * height) into the shared shader uniforms. Uniform-only: no parts,
   * geometry, textures, materials or rest transforms are touched, and an
   * unchanged frame is a no-op. Callers invoke this after resize, camera
   * switch and zoom (the viewport also calls it before each render, which
   * covers every camera mutation path). Malformed cameras/heights resolve
   * to the invalid frame — the safe legacy 1/64 pitch — never a throw.
   */
  setLightingFrame(camera: THREE.Camera, logicalHeight: number): void {
    const frame = resolveGrainFrame(camera, logicalHeight)
    const cached = this.lightingFrameCache
    if (
      cached !== null &&
      cached.projectionScale === frame.projectionScale &&
      cached.logicalHeight === frame.logicalHeight &&
      cached.orthographic === frame.orthographic &&
      cached.valid === frame.valid
    ) {
      return
    }
    this.lightingFrameCache = frame
    this.lighting.setGrainFrame(frame)
    // R05 wiring: the screen-anchor cell flip uses the same LOGICAL
    // height as the grain frame (CSS/output-cell pixels, never device
    // pixels), while the shader divides device gl_FragCoord by the
    // pushed pixel ratio before flooring by logical cellPx — so cells
    // are DPR-correct and match the R06 fog screen convention. An
    // invalid frame pushes 0, which the shader reads as the unflipped
    // fallback exactly like a never-pushed height.
    this.lighting.setCinematicScreenHeight(frame.valid ? frame.logicalHeight : 0)
    // R06 wiring: fog screen cells flip by the same LOGICAL height.
    // Captures reach this through their own `setLightingFrame(camera,
    // frameHeight)` push (turntable/GIF/scene-render), so frame-height
    // anchoring holds there exactly as in the live viewport; the
    // pixel ratio is pushed separately (captures force ratio 1, the
    // lighting-state default).
    this.lighting.setOrderedFogScreenHeight(frame.valid ? frame.logicalHeight : 0)
    // R07 wiring: local-fog screen cells flip by the same LOGICAL
    // (frame-based) height — captures anchor to their output-cell
    // height exactly like R06, never host clientHeight.
    this.lighting.setLocalFogScreenHeight(frame.valid ? frame.logicalHeight : 0)
    // R10 wiring: same frame-based logical height for particle cells.
    this.seededScreenHeight = frame.valid ? frame.logicalHeight : 0
    this.lighting.setSeededParticlesScreenHeight(this.seededScreenHeight)
    // R09 wiring: device-pixel viewport size for the contact-AO field
    // sample (gl_FragCoord divisor): logical height × aspect from the
    // real projection, scaled by the pushed pixel ratio (captures
    // force ratio 1, the state default). Invalid frame => 0 (no
    // field sampling, factor exactly 1).
    if (frame.valid) {
      const elements = camera.projectionMatrix.elements
      const aspect =
        elements[0] !== 0 && Number.isFinite(elements[0]) && Number.isFinite(elements[5])
          ? Math.abs(elements[5]! / elements[0]!)
          : 1
      const width = frame.logicalHeight * aspect * this.seededPixelRatio
      const height = frame.logicalHeight * this.seededPixelRatio
      this.lighting.setContactAOViewportSize(
        Number.isFinite(width) && width > 0 ? width : 0,
        Number.isFinite(height) && height > 0 ? height : 0,
      )
    } else {
      this.lighting.setContactAOViewportSize(0, 0)
    }
  }

  /**
   * Push the logical screen height for the R05 screen anchor
   * (top-left flip) without touching the grain frame. Callers pass
   * CSS/output-cell height, never device pixels; malformed heights
   * sanitize to the 0 unflipped fallback in the lighting state.
   * Idempotent with {@link setLightingFrame}, which pushes the same
   * logical height from its resolved frame.
   */
  setCinematicScreenHeight(logicalHeight: number): void {
    this.lighting.setCinematicScreenHeight(logicalHeight)
  }

  /**
   * Push the renderer pixel ratio for R05 screen-anchor cells (device
   * pixels / ratio = logical pixels, matching the R06/R07 pushes).
   * Host-owned frame state: survives `setRig`, sanitized in the
   * lighting state. Captures that force ratio 1 need no push (the
   * state default is 1).
   */
  setCinematicPixelRatio(pixelRatio: number): void {
    this.lighting.setCinematicPixelRatio(pixelRatio)
  }

  /**
   * Push the logical screen height for the R06 screen anchor without
   * touching the grain frame (mirror of {@link setCinematicScreenHeight}).
   * Callers pass CSS/output-cell height, never device pixels; malformed
   * heights sanitize to the 0 unflipped fallback in the lighting state.
   * `setLightingFrame` pushes the same height from its resolved frame.
   */
  setOrderedFogScreenHeight(logicalHeight: number): void {
    this.lighting.setOrderedFogScreenHeight(logicalHeight)
  }

  /**
   * Push the renderer pixel ratio for R06 screen-anchor cells (device
   * pixels / ratio = logical pixels). Host-owned frame state: survives
   * `setRig`, sanitized in the lighting state. Captures that force
   * ratio 1 need no push (the state default is 1).
   */
  setOrderedFogPixelRatio(pixelRatio: number): void {
    this.lighting.setOrderedFogPixelRatio(pixelRatio)
  }

  /**
   * Push explicit timeline time (seconds, `frame / fps` at the sampled
   * clip's authored rate) for R06 cell drift. Never wall-clock time:
   * the rest/static pose pushes 0 and repeated seeks to the same sample
   * push the identical value. Sanitized in the lighting state.
   */
  setOrderedFogTime(timeSeconds: number): void {
    this.lighting.setOrderedFogTime(timeSeconds)
  }

  /**
   * 3.29 sky background-policy consumer: attach (or detach with `null`) the
   * shared-uniform fullscreen background pass to a host scene. The mesh is a
   * sibling of `root`, so document geometry, bounds, picking, depth prepass
   * and exports never see it; its visibility is false until a `'sky'` frame
   * is synced, leaving the default `'clear'` path byte-identical.
   */
  setOrderedFogBackgroundScene(scene: THREE.Scene | null): void {
    if (scene === null) {
      this.orderedFogBackgroundPass?.dispose()
      this.orderedFogBackgroundPass = null
      return
    }
    if (this.orderedFogBackgroundPass === null) {
      this.orderedFogBackgroundPass = createOrderedFogBackgroundPass(this.lighting)
    }
    if (this.orderedFogBackgroundPass.mesh.parent !== scene) {
      scene.add(this.orderedFogBackgroundPass.mesh)
    }
  }

  /**
   * Sync the background pass for one frame from the actual render camera and
   * the host's clear colour (linear working space). Returns true when the
   * sky pass is active; false leaves the flat clear path untouched.
   */
  syncOrderedFogBackground(
    camera: THREE.Camera,
    clearRgb: THREE.Color,
    clearAlpha: number,
  ): boolean {
    return this.orderedFogBackgroundPass?.sync(camera, clearRgb, clearAlpha) === true
  }

  /**
   * Push the logical screen height for the R07 screen anchor without
   * touching the grain frame (mirror of {@link setOrderedFogScreenHeight}).
   * Callers pass CSS/output-cell height, never device pixels;
   * `setLightingFrame` pushes the same frame-based height from its
   * resolved frame (the capture path).
   */
  setLocalFogScreenHeight(logicalHeight: number): void {
    this.lighting.setLocalFogScreenHeight(logicalHeight)
  }

  /**
   * Push the renderer pixel ratio for R07 screen-anchor cells
   * (device pixels / ratio = logical pixels). Host-owned frame
   * state, survives `setRig`; captures forcing ratio 1 need no push.
   */
  setLocalFogPixelRatio(pixelRatio: number): void {
    this.lighting.setLocalFogPixelRatio(pixelRatio)
  }

  /**
   * Push explicit timeline time (seconds, `frame / fps` at the
   * sampled clip's authored rate) for R07 noise drift. Absolute
   * sample time only — never wall-clock: rest/static pushes 0 and
   * repeated seeks push the identical value.
   */
  setLocalFogTime(timeSeconds: number): void {
    this.lighting.setLocalFogTime(timeSeconds)
  }

  // ---------------------------------------------------------------------
  // R09 wiring (3.25) + R09 GPU target (3.26): contact shadows /
  // ambient occlusion. Default remains the CPU field computed per
  // sampled frame from a host-supplied depth/normal grid
  // (`setContactAODepthGridProvider`) and uploaded as a NearestFilter
  // factor texture. 3.26 adds the opt-in host-owned half-res
  // depth+normal target pair (`ContactAODepthNormalTarget`) feeding
  // the compile-able CONTACT_AO_GLSL `contactAOScreenAO` walk —
  // exactly one screen factor reaches the shader (never both, no
  // double darkening). Per-light contact factors remain host-computed
  // aggregates from a CPU grid (mean of the per-pixel CPU contact
  // field over occupied texels, frame-centre surface→light directions
  // converted from three.js view space (−Z forward) into library
  // view-forward (+Z away) — R09 repair B1); without a readback grid
  // those factors stay 1 with the named
  // `contact-ao-contact-readback-unavailable` diagnostic.
  // Cost: CPU AO field O(w·h·directionCount·stepsPerDirection) plus
  // one contact field per affected light per sampled frame; GPU walk
  // is 8×4 nearest taps per full-res fragment. Explicit per-frame
  // invalidation means no stale visibility after reverse seeks
  // (A/B/A identical by purity). No GPU pixel parity claim without
  // a WebGL host (evidence 3.26).
  // ---------------------------------------------------------------------

  /** Last merged contact-AO config consumed by sync/applyPose. */
  contactAOConfig(): ViewportContactAORecord | null {
    return this.lastContactAOConfig
  }

  /** Last resolved contact-AO plan, or null when inactive/unavailable. */
  contactAOPlan(): ResolvedContactAOPlan | null {
    return this.lastContactAOPlan
  }

  /** Named fallback diagnostics of the last contact-AO resolution. */
  contactAODiagnostics(): readonly string[] {
    return this.lastContactAODiagnostics
  }

  /** Last CPU screen-AO field (top-left row-major), or null when none was computed. */
  contactAOFieldFactors(): Float32Array | null {
    return this.lastContactAOField
  }

  /**
   * Host depth/normal grid provider override (per sampled frame;
   * null restores the named capability fallback — depth unavailable
   * tier, factor exactly 1). Takes priority over a bound GPU target's
   * readback grid.
   */
  setContactAODepthGridProvider(
    provider: ((
      frame: {
        readonly document: ProjectDocument
        readonly camera: THREE.Camera | null
      },
    ) => ContactAOGridSample | null) | null,
  ): void {
    this.contactAODepthGridProvider = provider
    this.refreshContactAO()
  }

  /** Bound half-res GPU depth/normal target pair, or null when CPU field is active. */
  contactAODepthNormalTarget(): ContactAODepthNormalTarget | null {
    return this.contactAODepthTargets
  }

  /**
   * Bind (or detach with `null`) the host-owned half-res depth/normal
   * target pair. A valid target with `gpuWalkEnabled` drives the
   * compile-able `contactAOScreenAO` path; invalidation restores the
   * CPU field / named capability fallback.
   */
  attachContactAODepthNormalTarget(
    target: ContactAODepthNormalTarget | null,
  ): void {
    this.contactAODepthTargets = target
    this.refreshContactAO()
  }

  /** Explicitly invalidate the bound target (seek, resize, context loss). */
  invalidateContactAODepthNormal(): void {
    this.contactAODepthTargets?.invalidate()
  }

  /**
   * Live/capture render hook: invalidate the half-res depth/normal
   * targets for this sampled frame (including reverse seeks), render
   * linear depth and view-forward normals of document geometry, and
   * bind the GPU walk uniforms (or clear them when `gpuWalk: false`).
   * Returns false when no WebGL renderer is available (CPU field /
   * named capability fallback remains active).
   */
  renderContactAODepthNormal(
    renderer: Parameters<ContactAODepthNormalTarget['render']>[0],
    scene: THREE.Scene,
    camera: THREE.Camera,
    frameKey: string,
    width?: number,
    height?: number,
    options: { readonly gpuWalk?: boolean } = {},
  ): boolean {
    if (this.contactAODepthTargets === null) {
      this.contactAODepthTargets = new ContactAODepthNormalTarget()
    }
    const target = this.contactAODepthTargets
    const rendered = target.render(renderer, scene, camera, {
      frameKey,
      ...(width !== undefined && height !== undefined ? { width, height } : {}),
      excludeRoots: [this.guidesRoot, this.outlineRoot, this.particleRoot],
      gpuWalk: options.gpuWalk,
    })
    this.refreshContactAO()
    return rendered
  }

  /** Push the live camera for contact-factor view directions; re-evaluates the field. */
  setContactAOCamera(camera: THREE.Camera): void {
    this.contactAOCamera = camera
    this.refreshContactAO()
  }

  /** Device-pixel viewport size for field sampling (uniform only; no field recompute). */
  setContactAOViewportSize(width: number, height: number): void {
    this.lighting.setContactAOViewportSize(width, height)
  }

  /**
   * Preview path: evaluate an authored presentation's contact-AO
   * config against the current frame context without a committed
   * sync. The next sync/applyPose clears the preview.
   */
  previewContactAO(config: ViewportContactAORecord | null): void {
    this.contactAOPreviewActive = true
    this.contactAOPreviewConfig = config
    this.refreshContactAO()
  }

  private resolveContactAOConfig(
    document: ProjectDocument,
    sample: DocumentSceneLightSample | undefined,
  ): ViewportContactAORecord | null {
    const authored = (document.presentation?.contactAO ?? null) as unknown as
      | ViewportContactAORecord
      | null
    if (this.contactAOPreviewActive) return this.contactAOPreviewConfig
    if (sample?.clip !== undefined && sample.frame !== undefined) {
      const clipHasContactLanes =
        sample.clip.propertyTracks?.some(
          (lane) =>
            lane.targetKind === 'project' &&
            (CONTACT_AO_PROJECT_LANE_PROPERTIES as readonly string[]).includes(lane.property),
        ) ?? false
      if (clipHasContactLanes) {
        // B1 pattern (3.20/3.22): accept known typed-light ids too, so
        // a mixed light+contact clip cannot throw unknown-light here
        // and degrade the whole frame to rest.
        const lightIds = new Set(
          documentTypedLights(document).map((light) => light.id),
        )
        try {
          const overlay = clipPropertyOverlay(document, sample.clip, sample.frame, {
            registry: SCENE_LIGHTING_PROPERTY_REGISTRY,
            targetExists: (targetKind, targetId) =>
              targetKind === 'vfx' ||
              (targetKind === 'light' && lightIds.has(targetId)),
          })
          return mergeContactAOOverlay(authored, overlay)
        } catch {
          return authored
        }
      }
      return authored
    }
    if (overlayHasContactAOLanes(sample?.propertyOverlay)) {
      return mergeContactAOOverlay(authored, sample!.propertyOverlay!)
    }
    return authored
  }

  private refreshContactAO(): void {
    const context = this.contactAOContext
    if (context === null) return
    const { document, sample } = context
    const config = this.resolveContactAOConfig(document, sample)
    this.lastContactAOConfig = config
    const gpuTarget = this.contactAODepthTargets
    const gpuTargetState = gpuTarget?.state()
    const gpuWalkActive =
      this.contactAODepthGridProvider === null &&
      gpuTargetState !== undefined &&
      gpuTargetState.valid &&
      gpuTargetState.gpuWalkEnabled
    let gridSample: ContactAOGridSample | null = null
    if (this.contactAODepthGridProvider !== null) {
      try {
        gridSample = this.contactAODepthGridProvider({
          document,
          camera: this.contactAOCamera,
        })
      } catch {
        gridSample = null
      }
    } else if (gpuTarget !== null) {
      // Synthetic/readback GPU buffer pair for CPU contact factors and
      // parity tests; null on a real GPU render without readback.
      gridSample = gpuTarget.gridSample()
    }
    const { plan, report } = resolveContactAO(config, {
      depthAvailable: gridSample !== null || gpuWalkActive,
      normalsAvailable:
        gridSample?.grid.normalsViewForward !== undefined || gpuWalkActive,
      // No per-vertex bake source is plumbed yet (derived-not-persisted
      // at format 42; attribute plumbing deferred with the GPU target),
      // so the bake source is explicitly unavailable (F3 naming).
      bakeAvailable: false,
    })
    this.lastContactAOPlan = plan
    const diagnostics = [...report.diagnostics, ...report.warnings]
    this.lastContactAODiagnostics = diagnostics
    this.lighting.setContactAO(plan)
    // Bind or clear the GPU-walk uniforms; invalidated/absent target
    // restores `uContactAOGpuActive = 0` (CPU field / named fallback).
    gpuTarget?.bindUniforms(this.lighting)
    this.lastContactAOField = null
    if (this.contactAOFieldTexture !== null) {
      this.contactAOFieldTexture.dispose()
      this.contactAOFieldTexture = null
    }
    this.lighting.setContactAOFieldTexture(null)
    this.lighting.setContactAOContactFactors({})
    if (
      plan === null ||
      (plan.tier !== 'contact-ao-full' && plan.tier !== 'contact-ao-half-res')
    ) {
      return
    }
    const resolved = plan.resolved
    if (gridSample === null) {
      if (gpuWalkActive && resolved.contactEnabled) {
        diagnostics.push(CONTACT_AO_CONTACT_READBACK_UNAVAILABLE)
        this.lastContactAODiagnostics = diagnostics
      }
      return
    }
    const { grid, camera: cameraParams } = gridSample
    // Single-screen-factor rule: when the GPU walk owns screen AO, the
    // CPU field texture stays unbound so the two never multiply.
    if (resolved.screenEnabled && !gpuWalkActive) {
      const field = computeContactAOField(grid, resolved, cameraParams)
      this.lastContactAOField = field.factors
      if (field.width > 0 && field.height > 0) {
        // Bottom-up rows so gl_FragCoord.y (origin bottom-left) maps
        // to texture v directly; NearestFilter ONLY (cliff-rejecting
        // upsample statement: nearest texel reads can never bleed AO
        // across a depth cliff — bilinear would void the no-halo rule).
        const data = new Uint8Array(field.width * field.height * 4)
        for (let y = 0; y < field.height; y++) {
          const srcRow = field.height - 1 - y
          for (let x = 0; x < field.width; x++) {
            const factor = field.factors[srcRow * field.width + x] ?? 1
            const out = (y * field.width + x) * 4
            data[out] = Math.round(Math.min(1, Math.max(0, factor)) * 255)
            data[out + 1] = 255
            data[out + 2] = 0
            data[out + 3] = 255
          }
        }
        const texture = new THREE.DataTexture(
          data,
          field.width,
          field.height,
          THREE.RGBAFormat,
        )
        texture.minFilter = THREE.NearestFilter
        texture.magFilter = THREE.NearestFilter
        texture.needsUpdate = true
        this.contactAOFieldTexture = texture
        this.lighting.setContactAOFieldTexture(texture, field.width, field.height)
      }
    }
    if (resolved.contactEnabled && this.contactAOCamera !== null) {
      const rig = this.lastPushedRig
      const camera = this.contactAOCamera
      camera.updateMatrixWorld(true)
      // Convention bridge (R09 repair B1, 3.25): three.js view space
      // looks down −Z (a surface facing the camera has normal z > 0),
      // while the contactAO library works in view-forward space
      // (+Z away from the camera; facing normal z < 0). Every
      // three-view direction/position therefore converts by negating
      // Z — passing three-view components straight through flipped
      // the light elevation sign and fully darkened lit surfaces.
      const threeViewToLibrary = (
        view: THREE.Vector3,
      ): [number, number, number] => [view.x, view.y, -view.z]
      const worldDirectionToLibrary = (
        dirWorld: THREE.Vector3,
      ): [number, number, number] =>
        threeViewToLibrary(
          dirWorld.clone().transformDirection(camera.matrixWorldInverse),
        )
      // Frame-centre surface position in library coordinates (the
      // aggregate anchor for point-light directions): grid centre
      // texel unprojected by the library camera at its own depth.
      const centreX = Math.floor((grid.width - 1) / 2)
      const centreY = Math.floor((grid.height - 1) / 2)
      const centreDepth = grid.depthMeters[centreY * grid.width + centreX]
      const centrePos =
        centreDepth !== undefined &&
        Number.isFinite(centreDepth) &&
        centreDepth >= 0
          ? contactAOViewPosition(
              centreX,
              centreY,
              centreDepth,
              cameraParams,
              grid.width,
              grid.height,
            )
          : null
      // Surface→light direction at the frame centre for a world-space
      // light position, in library coordinates (light position via
      // the three-view transform + the same Z flip). Null when the
      // centre texel cannot be unprojected (factor then reads 1).
      const pointDirectionToLibrary = (
        worldPosition: readonly [number, number, number],
      ): [number, number, number] | null => {
        if (centrePos === null) return null
        const viewPos = new THREE.Vector3(...worldPosition).applyMatrix4(
          camera.matrixWorldInverse,
        )
        const libPos = threeViewToLibrary(viewPos)
        return [libPos[0] - centrePos[0], libPos[1] - centrePos[1], libPos[2] - centrePos[2]]
      }
      const meanContactFactor = (dirViewForward: readonly [number, number, number]): number => {
        const field = computeContactShadowField(grid, dirViewForward, resolved, cameraParams)
        let sum = 0
        let count = 0
        for (let i = 0; i < field.factors.length; i++) {
          const depth = grid.depthMeters[i]
          if (depth !== undefined && Number.isFinite(depth) && depth >= 0) {
            sum += field.factors[i] ?? 1
            count += 1
          }
        }
        return count > 0 ? sum / count : 1
      }
      const typed: number[] = []
      const points: number[] = []
      if (rig !== null) {
        for (const light of rig.typedLights ?? []) {
          // Aggregate approximation (pinned CPU scope): surface→light
          // at the frame centre — centre-relative position direction
          // for points; negated cone/emitter direction (converted
          // three-view → library) for spot/rect.
          if (light.kind === 'point') {
            const dir = pointDirectionToLibrary(light.position)
            typed.push(dir === null ? 1 : meanContactFactor(dir))
          } else {
            typed.push(
              meanContactFactor(
                worldDirectionToLibrary(
                  new THREE.Vector3(...light.direction).negate(),
                ),
              ),
            )
          }
        }
        for (const light of rig.pointLights ?? []) {
          const dir = pointDirectionToLibrary(light.position)
          points.push(dir === null ? 1 : meanContactFactor(dir))
        }
        // Legacy directional: rig direction is three-view (shader
        // convention) — negate Z into library view-forward.
        const dirThreeView = resolveViewLightDirection(rig, camera.matrixWorldInverse)
        this.lighting.setContactAOContactFactors({
          typed,
          points,
          directional: meanContactFactor([
            dirThreeView[0],
            dirThreeView[1],
            -dirThreeView[2],
          ]),
        })
        return
      }
      this.lighting.setContactAOContactFactors({ typed, points })
    }
  }

  // ---------------------------------------------------------------------
  // R10 wiring: seeded particles (resolve/merge, pose-at-birth, depth,
  // instanced pass). The pool is re-evaluated from absolute timeline
  // time on every sync/applyPose and on every setter below — no pool
  // is ever cached across frames, so reverse seeks and direct seeks
  // at the same time reproduce the identical pool (depth included).
  // ---------------------------------------------------------------------

  /** Last merged seeded-particle config consumed by sync/applyPose (tests/inspection). */
  seededParticlesConfig(): ViewportSeededParticlesConfig | null {
    return this.lastSeededParticlesConfig
  }

  /** Last resolved seeded-particle plan, or null when inactive. */
  seededParticlePlan(): ResolvedSeededParticlePlan | null {
    return this.lastSeededParticlePlan
  }

  /** Last evaluated seeded-particle pool, or null before any sync. */
  seededParticlePool(): SeededParticlePoolResult | null {
    return this.lastSeededParticlePool
  }

  /** Push explicit timeline time for the particle pool (never wall clock). */
  setSeededParticlesTime(timeSeconds: number): void {
    this.seededParticleTimeSeconds = Number.isFinite(timeSeconds)
      ? Math.min(1e6, Math.max(-1e6, timeSeconds))
      : 0
    this.lighting.setSeededParticlesTime(this.seededParticleTimeSeconds)
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
  }

  /** Push the live camera for depth/near fades and billboarding. */
  setSeededParticlesCamera(camera: THREE.Camera): void {
    this.seededParticleCamera = camera
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
  }

  /** Push logical screen height for R06 screen-anchor particle cells. */
  setSeededParticlesScreenHeight(logicalHeight: number): void {
    this.seededScreenHeight =
      Number.isFinite(logicalHeight) && logicalHeight >= 1 ? logicalHeight : 0
    this.lighting.setSeededParticlesScreenHeight(this.seededScreenHeight)
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
  }

  /** Push renderer pixel ratio for seeded-particle screen cells. */
  setSeededParticlesPixelRatio(pixelRatio: number): void {
    this.seededPixelRatio =
      Number.isFinite(pixelRatio) && pixelRatio > 0
        ? Math.min(16, Math.max(0.05, pixelRatio))
        : 1
    this.lighting.setSeededParticlesPixelRatio(this.seededPixelRatio)
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
  }

  /**
   * Host depth provider override (GPU half-resolution opaque depth
   * target sampled at the particle centre / min over footprint). Null
   * restores the bound {@link SeededParticleDepthTarget} if present and
   * valid, else the CPU reference raycast provider. Depth metric is
   * Euclidean camera distance (meters) on both paths — never view-Z.
   */
  setSeededParticleDepthProvider(
    provider: ((
      particle: SeededParticleBaseInfo,
      cameraPosition: { x: number; y: number; z: number },
    ) => number | null) | null,
  ): void {
    this.seededDepthProvider = provider
    this.refreshSeededParticles()
  }

  /** Bound half-res opaque depth target, or null when the CPU fallback is active. */
  seededParticleDepthTarget(): SeededParticleDepthTarget | null {
    return this.seededDepthTarget
  }

  /**
   * Bind (or detach with `null`) the host-owned half-res opaque depth
   * target. Binding attaches its DepthTexture uniforms to the particle
   * material; a stale/invalid target is never sampled (the CPU
   * centre/min-footprint raycast provider evaluates that frame instead).
   */
  attachSeededParticleDepthTarget(target: SeededParticleDepthTarget | null): void {
    this.seededDepthTarget = target
    if (this.seededParticleMaterial !== null) {
      target?.bindUniforms(this.seededParticleMaterial, this.seededParticleCamera)
    }
    this.refreshSeededParticles()
  }

  /** Explicitly invalidate the bound depth target (seek, resize, context loss). */
  invalidateSeededParticleDepth(): void {
    this.seededDepthTarget?.invalidate()
    if (this.seededParticleMaterial !== null) {
      this.seededDepthTarget?.bindUniforms(this.seededParticleMaterial, this.seededParticleCamera)
    }
  }

  /**
   * Capture/live render hook: invalidate the half-res opaque depth target
   * for this sampled frame (including reverse seeks), render only opaque
   * scene geometry into it, bind its DepthTexture uniforms and re-evaluate
   * the particle pool against the fresh depth. Returns false when no WebGL
   * renderer is available (CPU fallback remains active).
   */
  renderSeededParticleDepth(
    renderer: Parameters<SeededParticleDepthTarget['renderOpaqueDepth']>[0],
    scene: THREE.Scene,
    camera: THREE.Camera,
    frameKey: string,
    width?: number,
    height?: number,
  ): boolean {
    if (this.seededDepthTarget === null) {
      this.attachSeededParticleDepthTarget(new SeededParticleDepthTarget())
    }
    const target = this.seededDepthTarget!
    const rendered = target.renderOpaqueDepth(renderer, scene, camera, {
      frameKey,
      ...(width !== undefined && height !== undefined ? { width, height } : {}),
      excludeRoot: this.particleRoot,
      particleMaterial: this.seededParticleMaterial,
    })
    target.bindUniforms(this.seededParticleMaterial, camera)
    this.refreshSeededParticles()
    return rendered
  }

  /**
   * Preview path (P03-style): evaluate an authored presentation's
   * seeded-particle config against the current frame context without
   * a committed sync. The next sync/applyPose clears the preview.
   */
  previewSeededParticles(
    config: ViewportSeededParticlesConfig | null,
  ): void {
    this.seededPreviewActive = true
    this.seededPreviewConfig = config
    this.refreshSeededParticles()
  }

  private resolveSeededParticlesConfig(
    document: ProjectDocument,
    sample: DocumentSceneLightSample | undefined,
  ): { readonly config: ViewportSeededParticlesConfig | null; readonly timeSeconds: number } {
    const authored = (document.presentation?.seededParticles ?? null) as unknown as
      | ViewportSeededParticlesConfig
      | null
    if (this.seededPreviewActive) {
      return { config: this.seededPreviewConfig, timeSeconds: this.seededParticleTimeSeconds }
    }
    if (sample?.clip !== undefined && sample.frame !== undefined) {
      const fps = tryResolveClipFps(sample.clip)
      const timeSeconds = frameToSeconds(sample.frame, fps ?? 24)
      const clipHasSeededLanes =
        sample.clip.propertyTracks?.some(
          (lane) =>
            (lane.targetKind === 'project' &&
              (SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES as readonly string[]).includes(lane.property)) ||
            (lane.targetKind === 'vfx' &&
              (SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES as readonly string[]).includes(lane.property)),
        ) ?? false
      if (clipHasSeededLanes) {
        // Same merged threading as local fog: vfx emitter ids resolve
        // at the lane layer; unknown emitter ids stay
        // ignored-but-reportable at merge (`seededParticleUnknownEmitterIds`).
        // B1 fix (3.20 reviewer hazard, mirrored): also accept known
        // typed-light ids for `light` lanes exactly as
        // `evaluateClipLightRig` does — a mixed light+particle clip
        // must not throw unknown-light here and degrade the whole
        // frame to rest, losing both lane sets. Unknown light ids
        // still throw at the lane layer; the catch below degrades
        // this sampler safely to the authored config (rest), exactly
        // as the rig branch catch degrades to the posed rest rig.
        const lightIds = new Set(
          documentTypedLights(document).map((light) => light.id),
        )
        try {
          const overlay = clipPropertyOverlay(document, sample.clip, sample.frame, {
            registry: SCENE_LIGHTING_PROPERTY_REGISTRY,
            targetExists: (targetKind, targetId) =>
              targetKind === 'vfx' ||
              (targetKind === 'light' && lightIds.has(targetId)),
          })
          return { config: mergeSeededParticleOverlay(authored, overlay), timeSeconds }
        } catch {
          return { config: authored, timeSeconds }
        }
      }
      return { config: authored, timeSeconds }
    }
    if (overlayHasSeededParticleLanes(sample?.propertyOverlay)) {
      return {
        config: mergeSeededParticleOverlay(authored, sample!.propertyOverlay!),
        timeSeconds: this.seededParticleTimeSeconds,
      }
    }
    return { config: authored, timeSeconds: this.seededParticleTimeSeconds }
  }

  private ensureSeededParticleMesh(): void {
    if (this.seededParticleMesh !== null) return
    const geometry = new THREE.InstancedBufferGeometry()
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]),
        3,
      ),
    );
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2))
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    const positions = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_LIVE_SEEDED_PARTICLES * 3),
      3,
    )
    const colors = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_LIVE_SEEDED_PARTICLES * 3),
      3,
    )
    const sizeAlpha = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_LIVE_SEEDED_PARTICLES * 2),
      2,
    )
    const depthParams = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_LIVE_SEEDED_PARTICLES * 2),
      2,
    )
    positions.setUsage(THREE.DynamicDrawUsage)
    colors.setUsage(THREE.DynamicDrawUsage)
    sizeAlpha.setUsage(THREE.DynamicDrawUsage)
    depthParams.setUsage(THREE.DynamicDrawUsage)
    geometry.setAttribute('instancePosition', positions)
    geometry.setAttribute('instanceColor', colors)
    geometry.setAttribute('instanceSizeAlpha', sizeAlpha)
    geometry.setAttribute('instanceDepthParams', depthParams)
    geometry.instanceCount = 0
    this.seededParticleGeometry = geometry
    this.seededAttributes = { positions, colors, sizeAlpha, depthParams }
    this.seededParticleMaterial = createSeededParticleMaterial()
    this.seededDepthTarget?.bindUniforms(this.seededParticleMaterial, this.seededParticleCamera)
    const mesh = new THREE.Mesh(geometry, this.seededParticleMaterial)
    mesh.name = 'SeededParticlesMesh'
    mesh.frustumCulled = false
    // Transparent pass (after opaque surfaces, before glow/display).
    mesh.renderOrder = 5
    mesh.visible = false
    this.seededParticleMesh = mesh
    this.particleRoot.add(mesh)
  }

  /** CPU reference depth: nearest opaque hit along the ray (Euclidean m). */
  private seededCpuRayDepth(
    cameraPosition: THREE.Vector3,
    target: THREE.Vector3,
  ): number | null {
    const direction = target.clone().sub(cameraPosition)
    const length = direction.length()
    if (!(length > 1e-9) || !Number.isFinite(length)) return null
    direction.normalize()
    try {
      const raycaster = new THREE.Raycaster(cameraPosition, direction)
      const hits = raycaster.intersectObjects(this.root.children, true)
      for (const hit of hits) {
        if (Number.isFinite(hit.distance) && hit.distance > 0) {
          return hit.distance
        }
      }
    } catch {
      return null
    }
    return null
  }

  private refreshSeededParticles(): void {
    const context = this.seededParticleContext
    if (context === null) return
    const { document, poseOverrides, sample } = context
    const { config, timeSeconds } = this.resolveSeededParticlesConfig(document, sample)
    this.lastSeededParticlesConfig = config
    const { plan } = resolveSeededParticlePlan(config)
    this.lastSeededParticlePlan = plan
    this.lighting.setSeededParticles(plan)
    if (plan === null) {
      this.lastSeededParticlePool = null
      if (this.seededParticleMesh !== null) {
        this.seededParticleMesh.visible = false
        this.seededParticleGeometry!.instanceCount = 0
      }
      return
    }
    const groupsById = buildGroupLookup(document)
    const nodesById = new Map<string, GroupRecord | (typeof document.parts)[number]>()
    for (const group of document.groups) nodesById.set(group.id, group)
    for (const part of document.parts) nodesById.set(part.id, part)
    const clip = sample?.clip
    const fps = clip !== undefined ? tryResolveClipFps(clip) : null
    const overridesByBirthFrame = new Map<number, PoseOverrideMap>()
    const poseMemo = new Map<string, SeededEmitterPose | null>()
    const getEmitterPoseAt = (
      emitter: ResolvedSeededParticleEmitter,
      atTimeSeconds: number,
    ): SeededEmitterPose | null => {
      if (emitter.parentId === null) return null
      const node = nodesById.get(emitter.parentId)
      if (node === undefined) return null
      // Pose-at-birth: with a clip, sample the parent chain at the
      // birth frame (`birthTime × fps`). Without a clip the current
      // pose overrides are reused for every birth — an explicit
      // documented approximation (exact for static scenes).
      let birthOverrides: PoseOverrideMap | undefined
      let memoKey = `${emitter.parentId}|rest`
      if (clip !== undefined && fps !== null) {
        const birthFrame = atTimeSeconds * fps
        memoKey = `${emitter.parentId}|${birthFrame}`
        birthOverrides = overridesByBirthFrame.get(birthFrame)
        if (birthOverrides === undefined) {
          // 1.17 (C1): birth poses sample the composed pipeline
          // (nested → base → layers → constraints) like every other
          // sampled consumer.
          birthOverrides = clipPoseOverrides(document, clip, birthFrame)
          overridesByBirthFrame.set(birthFrame, birthOverrides)
        }
      } else {
        birthOverrides = poseOverrides
      }
      const memoized = poseMemo.get(memoKey)
      if (memoized !== undefined) return memoized
      const matrix = createNodeWorldMatrix(node, document, birthOverrides, groupsById)
      const pose = seededParticlePoseFromWorldMatrix(matrix)
      poseMemo.set(memoKey, pose)
      return pose
    }

    let cameraPosition: { x: number; y: number; z: number } | undefined
    let cameraWorld: THREE.Vector3 | null = null
    let cameraRight: THREE.Vector3 | null = null
    let cameraUp: THREE.Vector3 | null = null
    if (this.seededParticleCamera !== null) {
      this.seededParticleCamera.updateMatrixWorld(true)
      cameraWorld = new THREE.Vector3()
      this.seededParticleCamera.getWorldPosition(cameraWorld)
      cameraPosition = { x: cameraWorld.x, y: cameraWorld.y, z: cameraWorld.z }
      const elements = this.seededParticleCamera.matrixWorld.elements
      cameraRight = new THREE.Vector3(elements[0]!, elements[1]!, elements[2]!).normalize()
      cameraUp = new THREE.Vector3(elements[4]!, elements[5]!, elements[6]!).normalize()
    }

    const resolvedFog = resolveOrderedFog(
      (document.presentation?.orderedFog ?? null) as never,
    )

    const sceneDepthAtCentre = (
      particle: SeededParticleBaseInfo,
    ): number | null => {
      if (cameraPosition === undefined || cameraWorld === null) return null
      if (this.seededDepthProvider !== null) {
        try {
          return this.seededDepthProvider(particle, cameraPosition)
        } catch {
          return null
        }
      }
      // R10 GPU depth target (3.23): a bound, valid half-res opaque depth
      // target is authoritative for this sampled frame; a stale target
      // was invalidated at the frame boundary and is never sampled.
      if (this.seededDepthTarget !== null && this.seededDepthTarget.state().valid) {
        return this.seededDepthTarget.sampleCentreMinFootprint(
          particle,
          this.seededParticleCamera,
          cameraPosition,
        )
      }
      // CPU reference (headless-acceptable explicit fallback when no WebGL
      // target exists): centre ray + 4 footprint tiles at ±35% of sprite
      // size along camera right/up, reduced by min-footprint. A per-corner
      // fragment sample would reintroduce halo bands.
      const centre = new THREE.Vector3(
        particle.worldPosition[0],
        particle.worldPosition[1],
        particle.worldPosition[2],
      )
      const depths: Array<number | null> = [this.seededCpuRayDepth(cameraWorld, centre)]
      if (cameraRight !== null && cameraUp !== null && particle.sizeMeters > 0) {
        const offset = particle.sizeMeters * 0.35
        for (const axis of [cameraRight, cameraUp]) {
          for (const sign of [1, -1] as const) {
            const point = centre.clone().addScaledVector(axis, sign * offset)
            depths.push(this.seededCpuRayDepth(cameraWorld, point))
          }
        }
      }
      return seededParticleMinFootprintDepth(depths)
    }

    const orderedThresholdAt = resolvedFog === null
      ? undefined
      : (particle: SeededParticleBaseInfo): number => {
          const world = {
            x: particle.worldPosition[0],
            y: particle.worldPosition[1],
            z: particle.worldPosition[2],
          }
          if (resolvedFog.anchor === 'screen') {
            if (this.seededParticleCamera !== null && this.seededScreenHeight > 0) {
              const projected = new THREE.Vector3(world.x, world.y, world.z).project(
                this.seededParticleCamera,
              )
              const aspect =
                typeof (this.seededParticleCamera as THREE.PerspectiveCamera).aspect === 'number' &&
                (this.seededParticleCamera as THREE.PerspectiveCamera).aspect > 0
                  ? (this.seededParticleCamera as THREE.PerspectiveCamera).aspect
                  : 1
              const height = this.seededScreenHeight
              const cell = orderedFogScreenCell({
                logicalPixelX: (projected.x * 0.5 + 0.5) * height * aspect,
                logicalPixelYTopLeft: (1 - (projected.y * 0.5 + 0.5)) * height,
                cellPx: resolvedFog.cellPx,
                driftX: resolvedFog.driftX,
                driftY: resolvedFog.driftY,
                timeSeconds,
              })
              return orderedFogBayerThreshold(cell)
            }
            return orderedFogBayerThreshold(
              orderedFogWorldCell({
                worldPosition: world,
                worldNormal: { x: 0, y: 1, z: 0 },
                worldCellSize: resolvedFog.worldCellSize,
                driftX: resolvedFog.driftX,
                driftY: resolvedFog.driftY,
                timeSeconds,
              }),
            )
          }
          return orderedFogBayerThreshold(
            orderedFogWorldCell({
              worldPosition: world,
              worldNormal: { x: 0, y: 1, z: 0 },
              worldCellSize: resolvedFog.worldCellSize,
              driftX: resolvedFog.driftX,
              driftY: resolvedFog.driftY,
              timeSeconds,
            }),
          )
        }

    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds,
      getEmitterPoseAt,
      cameraPosition,
      sceneDepthAtCentre: cameraPosition === undefined ? undefined : sceneDepthAtCentre,
      orderedThresholdAt,
      orderedFog: resolvedFog,
    })
    this.lastSeededParticlePool = pool

    this.ensureSeededParticleMesh()
    const attributes = this.seededAttributes!
    const positionArray = attributes.positions.array as Float32Array
    const colorArray = attributes.colors.array as Float32Array
    const sizeAlphaArray = attributes.sizeAlpha.array as Float32Array
    const depthParamsArray = attributes.depthParams.array as Float32Array
    const softDistanceByEmitter = new Map(
      plan.emitters.map((e) => [e.id, e.softDistance]),
    )
    for (let index = 0; index < pool.particles.length; index += 1) {
      const particle = pool.particles[index]!
      // Fog-alpha semantics: R06 transmittance attenuates the
      // premultiplied colour only (before glow); alphaOrdered is
      // unchanged by fog. No resolved fog / no camera = factor 1.
      let transmittance = 1
      if (resolvedFog !== null && cameraPosition !== undefined && cameraWorld !== null) {
        const direction = {
          x: particle.worldPosition[0] - cameraPosition.x,
          y: particle.worldPosition[1] - cameraPosition.y,
          z: particle.worldPosition[2] - cameraPosition.z,
        }
        const distance = Math.hypot(direction.x, direction.y, direction.z)
        if (distance > 0) {
          transmittance = evaluateOrderedFogRay({
            fog: resolvedFog,
            camera: cameraPosition,
            direction,
            depth: distance,
          }).transmittance
        }
      }
      positionArray[index * 3] = particle.worldPosition[0]
      positionArray[index * 3 + 1] = particle.worldPosition[1]
      positionArray[index * 3 + 2] = particle.worldPosition[2]
      colorArray[index * 3] = particle.colorLinear[0]! * transmittance
      colorArray[index * 3 + 1] = particle.colorLinear[1]! * transmittance
      colorArray[index * 3 + 2] = particle.colorLinear[2]! * transmittance
      sizeAlphaArray[index * 2] = particle.sizeMeters
      // Single ownership: CPU alphaOrdered consumed verbatim.
      sizeAlphaArray[index * 2 + 1] = particle.alphaOrdered
      // (CPU depthFade, emitter softDistance) for the optional shader-side
      // half-res depth-target uniform path (3.23; conservative min fold-in).
      depthParamsArray[index * 2] = particle.depthFade
      depthParamsArray[index * 2 + 1] = softDistanceByEmitter.get(particle.emitterId) ?? 0
    }
    attributes.positions.needsUpdate = true
    attributes.colors.needsUpdate = true
    attributes.sizeAlpha.needsUpdate = true
    attributes.depthParams.needsUpdate = true
    this.seededParticleGeometry!.instanceCount = pool.liveCount
    this.seededParticleMesh!.visible = pool.liveCount > 0
    if (cameraRight !== null && cameraUp !== null && this.seededParticleMaterial !== null) {
      ;(this.seededParticleMaterial.uniforms.uCameraRight!.value as THREE.Vector3).copy(cameraRight)
      ;(this.seededParticleMaterial.uniforms.uCameraUp!.value as THREE.Vector3).copy(cameraUp)
    }
  }

  /** Toggle the R11 edge-outline overlay; rebuilt on the next sync. */
  setOutlinesEnabled(enabled: boolean): void {
    this.outlinesEnabled = enabled
  }

  private refreshOutlines(
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
    groupsById?: ReadonlyMap<string, GroupRecord>,
    /**
     * World-matrix elements composed by the calling sync/pose pass,
     * keyed by part id (F09): reused so the overlay comparison never
     * recomposes a matrix the caller just built. Parts absent from the
     * map (not synced into this scene) fall back to composing here with
     * the caller's shared lookup, exactly as before.
     */
    precomputedElements?: ReadonlyMap<string, readonly number[]>,
    /**
     * Frame-local ancestor memo (l5j.4): reused for fallback matrices
     * and the overlay rebuild so no shared ancestor is composed twice
     * in one pose update.
     */
    parentCache?: ParentWorldMatrixCache,
  ): boolean {
    const entries = this.outlinesEnabled
      ? document.parts
          .filter((part) => !this.hiddenPartIds.has(part.id))
          .map((part) => ({
            partId: part.id,
            mesh: part.mesh,
            skinKey: this.parts.get(part.id)?.skin?.lastKey ?? '',
            elements:
              precomputedElements?.get(part.id) ??
              (parentCache === undefined
                ? createPartWorldMatrix(
                    part,
                    document,
                    poseOverrides,
                    groupsById,
                  ).elements
                : createPartWorldMatrixCached(
                    part,
                    document,
                    poseOverrides,
                    groupsById ?? buildGroupLookup(document),
                    parentCache,
                  ).elements),
          }))
      : []
    const previous = this.outlineInputs
    if (
      previous.enabled === this.outlinesEnabled &&
      previous.entries.length === entries.length &&
      entries.every((entry, index) => {
        const prior = previous.entries[index]
        return (
          prior.partId === entry.partId &&
          prior.mesh === entry.mesh &&
          prior.skinKey === entry.skinKey &&
          matrixElementsEqual(prior.elements, entry.elements)
        )
      })
    ) {
      return false
    }
    this.outlineInputs = { enabled: this.outlinesEnabled, entries }
    for (const child of [...this.outlineRoot.children]) {
      this.outlineRoot.remove(child)
      disposeObjectTree(child)
    }
    if (this.outlinesEnabled) {
      const evaluatedLocal = new Map<string, ReadonlyMap<string, Vec3>>()
      for (const [partId, partObject] of this.parts) {
        const frame = partObject.skin?.frame
        if (frame !== null && frame !== undefined) evaluatedLocal.set(partId, frame.sourceLocal)
      }
      const points = collectOutlineSegments(
        document,
        this.hiddenPartIds,
        poseOverrides,
        groupsById,
        parentCache,
        evaluatedLocal,
      )
      if (points.length > 0) {
        const positions = new Float32Array(points.length * 3)
        points.forEach((point, index) => {
          positions[index * 3] = point.x
          positions[index * 3 + 1] = point.y
          positions[index * 3 + 2] = point.z
        })
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        const lines = new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({ color: 0x000000 }),
        )
        lines.name = 'DocumentOutlines'
        this.outlineRoot.add(lines)
      }
    }
    return true
  }

  /** Toggle the animated-model vertex snap preview on every model material. */
  setVertexSnapEnabled(enabled: boolean): void {
    this.vertexSnap.setEnabled(enabled)
  }

  /** Keep the virtual grid width aligned with the viewport aspect ratio. */
  setVertexSnapAspect(aspect: number): void {
    this.vertexSnap.setAspect(aspect)
  }

  /** Session-only hidden parts leave the rendered scene and picking. */
  setHiddenPartIds(ids: ReadonlySet<string>): void {
    this.hiddenPartIds = ids
    this.visibleBoundsDirty = true
  }

  /** Whether a part's current render state can join an instance batch. */
  private instanceEligibilityKey(partObject: PartObject): string | null {
    // S4: evaluated skin geometry is per-sample; never instance-batch it.
    if (partObject.skin?.bind) return null
    const derived = partObject.derived
    if (derived.triangles.length === 0 || derived.materials.length !== 1) {
      return null
    }
    const info = derived.materials[0]!
    const material = partObject.materials[0]
    if (material === undefined || !isEligibleInstanceMaterial(info, material)) {
      return null
    }
    if (
      !isSupportedInstanceTransform(partObject.object.matrix) ||
      !isSupportedInstanceTransform(partObject.restMatrix)
    ) {
      return null
    }
    return `${instanceGeometrySignature(derived)}|${instanceMaterialStateKey(info, material)}`
  }

  /**
   * Reconcile instance membership with the current visible parts. Desired
   * groups are hash-shortlisted then byte-compared; only 2+ byte-identical
   * members become a batch, and an existing batch is reused in place when
   * its slot order is unchanged. Every batched part's canonical mesh moves
   * to the detached root; every ordinary part returns to the render root.
   */
  private reconcileInstances(): boolean {
    if (!this.instanceBatching) {
      if (this.batches.size === 0) {
        return false
      }
      for (const [key, batch] of [...this.batches]) {
        this.disposeBatch(key, batch)
      }
      return true
    }
    let changed = false
    const buckets = new Map<string, PartObject[]>()
    for (const partObject of this.parts.values()) {
      const key = this.instanceEligibilityKey(partObject)
      if (key === null) {
        continue
      }
      const bucket = buckets.get(key)
      if (bucket === undefined) {
        buckets.set(key, [partObject])
      } else {
        bucket.push(partObject)
      }
    }

    const desired = new Map<string, PartObject[]>()
    for (const [baseKey, members] of buckets) {
      const clusters: PartObject[][] = []
      for (const member of members) {
        let matched = false
        for (const cluster of clusters) {
          if (
            instanceGeometryBytesEqual(cluster[0]!.derived, member.derived)
          ) {
            cluster.push(member)
            matched = true
            break
          }
        }
        if (!matched) {
          clusters.push([member])
        }
      }
      for (let index = 0; index < clusters.length; index += 1) {
        const cluster = clusters[index]!
        if (cluster.length < 2) {
          continue
        }
        const key = clusters.length === 1 ? baseKey : `${baseKey}#${index}`
        desired.set(key, cluster)
      }
    }

    for (const partObject of this.parts.values()) {
      partObject.instance = undefined
    }

    const reused = new Set<string>()
    for (const [key, batch] of [...this.batches]) {
      const members = desired.get(key)
      if (members !== undefined && batch.matches(members)) {
        for (let slot = 0; slot < members.length; slot += 1) {
          const member = members[slot]!
          const instanceSlot = batch.slots[slot]!
          member.instance = instanceSlot
          batch.writePosedMatrix(slot, member.object.matrix)
          batch.writeRestMatrix(slot, member.restMatrix)
        }
        reused.add(key)
        continue
      }
      this.disposeBatch(key, batch)
      changed = true
    }

    for (const [key, members] of desired) {
      if (reused.has(key)) {
        continue
      }
      const batch = new LiveInstanceBatch(
        key,
        members,
        this.lighting,
        this.vertexSnap,
      )
      this.batches.set(key, batch)
      this.batchByObject.set(batch.object, batch)
      this.root.add(batch.object)
      changed = true
    }

    for (const partObject of this.parts.values()) {
      const target =
        partObject.instance === undefined ? this.root : this.detachedRoot
      if (partObject.object.parent !== target) {
        partObject.object.removeFromParent()
        target.add(partObject.object)
        changed = true
      }
    }
    return changed
  }

  private disposeBatch(key: string, batch: LiveInstanceBatch): void {
    this.batches.delete(key)
    this.batchByObject.delete(batch.object)
    batch.dispose()
  }

  private refreshInstanceBounds(): void {
    for (const batch of this.batches.values()) {
      batch.refreshBounds()
    }
  }

  sync(
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
    lightSample?: DocumentSceneLightSample,
  ): void {
    // Shared resolved lighting rig (M08): presentation lights re-resolve
    // on every sync into the shared shader uniforms, so viewport and
    // physical-turntable captures relight identically. R05 wiring: the
    // persisted presentation cinematic tone (absent = null = legacy
    // branch verbatim) rides the same rig option. R06 wiring
    // (lowpoly-modler-5pss.3.17): the persisted ordered-fog record rides
    // alongside it the same way. Ortho limitation: the shader fog depth
    // is the Euclidean camera-to-surface distance, exact for
    // perspective; orthographic view depth is not yet branched in the
    // shader (see evidence 3.17).
    this.pushLightingRig(
      this.resolveSceneLightingRig(document, poseOverrides, lightSample) ??
        resolveLightingRig(document.presentation, {
          cinematicTone: document.presentation?.cinematicTone ?? null,
          orderedFog: document.presentation?.orderedFog ?? null,
          // R07 wiring (fallback path: no typed lamps / no sample):
          // unlit banks resolve here; lamp-bound shafts have no slot
          // source on this path and drop at resolve, as designed.
          localFog: document.presentation?.localFogVolumes ?? null,
          // R09 wiring (fallback path): the authored contact-AO
          // record rides the same rig; the field refresh below
          // re-resolves with the sampled grid's capabilities.
          contactAO: (document.presentation?.contactAO ?? null) as unknown as
            | ViewportContactAORecord
            | null,
          contactAOCapabilities: {
            depthAvailable: this.contactAODepthGridProvider !== null,
            bakeAvailable: false,
          },
        }),
    )
    // One shared parent lookup per scene update (4yi.4): previously
    // every part rebuilt the group map inside createPartWorldMatrix.
    const groupsById = buildGroupLookup(document)
    this.textures.sync(document.textures, document)
    // F03: candidate pages whose effective binding may have changed
    // since the last completed sync — document pages added/resized/
    // removed by the cache above, plus preview ids whose instance
    // differs from the last synced overrides in either direction
    // (added, replaced, cleared). Same-size document strokes are
    // in-place cache updates and never become candidates. The set
    // only gates the authoritative per-part snapshot comparison in
    // `effectiveTextureBindingChanged`, so a shadowed change (e.g. a
    // resize under an unchanged preview) rebuilds nothing.
    const bindingChangedIds = new Set<string>(this.textures.changedTextureIds())
    for (const [textureId, texture] of this.previewOverrides) {
      if (this.syncedPreviewOverrides.get(textureId) !== texture) {
        bindingChangedIds.add(textureId)
      }
    }
    for (const textureId of this.syncedPreviewOverrides.keys()) {
      if (!this.previewOverrides.has(textureId)) {
        bindingChangedIds.add(textureId)
      }
    }
    const textureFor = (textureId: string): THREE.Texture | null =>
      this.previewOverrides.get(textureId) ?? this.textures.get(textureId)
    const normalFor = (textureId: string): TextureNormalBinding | null =>
      this.textures.getNormal(textureId)
    // R09 material-lane feeding: contact-AO material overrides sampled
    // from the same overlay as project lanes feed the per-material shader
    // uniforms (defaults 1/1/1 when absent), so animated captures honor
    // authoring without mutating the committed material records.
    const contactAOInputs = contactAOOverrideInputsFromOverlay(
      this.lastSampledOverlay ?? { frame: lightSample?.frame ?? 0, values: [] },
    )
    const nextPartIds = new Set<string>()
    // Parts whose world box must be recomputed after this sync (F09):
    // rebuilt geometry or a changed world matrix. Removals below delete
    // their bounds entry directly.
    const boundsChangedPartIds = new Set<string>()
    // Composed world matrices for the outline overlay comparison (F09);
    // allocated only when outlines are enabled.
    const outlineElements = this.outlinesEnabled
      ? new Map<string, readonly number[]>()
      : undefined
    let sceneChanged = false
    let raycastRootsChanged = false

    for (const part of document.parts) {
      if (this.hiddenPartIds.has(part.id)) {
        continue
      }

      nextPartIds.add(part.id)

      const worldMatrix = createPartWorldMatrix(
        part,
        document,
        poseOverrides,
        groupsById,
      )
      // D02 committed rest matrix: same shared lookup, pose overrides
      // deliberately excluded, so pose-only syncs recompose the identical
      // rest matrix and retain the part's lattice anchor.
      const restMatrix = createPartWorldMatrix(
        part,
        document,
        undefined,
        groupsById,
      )
      outlineElements?.set(part.id, worldMatrix.elements)
      const existing = this.parts.get(part.id)

      const partContactAOKey = partContactAOOverrideKey(
        part,
        contactAOInputs.signatures,
      )
      if (
        existing !== undefined &&
        existing.renderKey === partRenderKey(part, document.materials) &&
        existing.contactAOOverrideKey === partContactAOKey &&
        !this.effectiveTextureBindingChanged(
          existing,
          bindingChangedIds,
          textureFor,
          normalFor,
        )
      ) {
        // Transform/rename/pivot/reparent only (or a texture change
        // this part does not consume): reuse geometry, materials and
        // textures, refresh current metadata + world matrix in place.
        // A committed transform change also re-anchors the D02 rest
        // uniforms in place (pose-only syncs recompose the same rest
        // matrix, so nothing moves there).
        refreshRestTransform(existing, restMatrix)
        if (refreshPartObject(existing, part, worldMatrix)) {
          sceneChanged = true
          boundsChangedPartIds.add(part.id)
        }
        continue
      }

      const next = createPartObject(part, {
        document,
        worldMatrix,
        restMatrix,
        textureFor,
        normalFor,
        lighting: this.lighting,
        vertexSnap: this.vertexSnap,
        contactAOOverrides: contactAOInputs.overrides,
        ...(partContactAOKey === undefined
          ? {}
          : { contactAOOverrideKey: partContactAOKey }),
      })

      if (existing !== undefined) {
        existing.object.removeFromParent()
        existing.dispose()
      }

      this.parts.set(part.id, next)
      this.root.add(next.object)
      boundsChangedPartIds.add(part.id)
      sceneChanged = true
      raycastRootsChanged = true
    }

    for (const [partId, partObject] of [...this.parts]) {
      if (!nextPartIds.has(partId)) {
        partObject.object.removeFromParent()
        partObject.dispose()
        this.parts.delete(partId)
        // F09: removals (deleted or newly hidden) drop the bounds
        // entry here instead of a full-cache sweep.
        if (this.partWorldBounds.delete(partId)) {
          this.visibleBoundsDirty = true
        }
        sceneChanged = true
        raycastRootsChanged = true
      }
    }

    // S4: evaluated skins after matrices are stored, before outlines /
    // instance reconciliation / bounds consume the geometry.
    const skinSync = this.updateSkinnedParts(document, poseOverrides)
    for (const partId of skinSync.boundsChangedPartIds) boundsChangedPartIds.add(partId)
    if (skinSync.changed) sceneChanged = true

    // Rebuild socket guides only when socket set/pose signature changes.
    if (this.refreshSocketGuides(document, poseOverrides, groupsById)) {
      sceneChanged = true
    }
    if (
      this.refreshOutlines(document, poseOverrides, groupsById, outlineElements)
    ) {
      sceneChanged = true
    }
    if (this.reconcileInstances()) {
      sceneChanged = true
      raycastRootsChanged = true
    }
    this.refreshInstanceBounds()

    if (sceneChanged) {
      this.root.updateMatrixWorld(true)
      this.detachedRoot.updateMatrixWorld(true)
    }
    this.refreshPartBoundsCache(boundsChangedPartIds)
    this.refreshRaycastBounds(raycastRootsChanged, boundsChangedPartIds)
    // R10 wiring: refresh the seeded-particle pool for this frame
    // (committed config merged with clip/overlay lanes; pose-at-birth
    // sampling inside). Clears any preview override.
    this.seededPreviewActive = false
    this.seededParticleContext = { document, poseOverrides, sample: lightSample }
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
    // R09 wiring: per-frame contact-AO field refresh for this frame
    // (committed config merged with clip/overlay lanes; CPU field
    // from this frame's provider grid or GPU target — no cross-frame cache).
    this.invalidateContactAODepthNormal()
    this.contactAOPreviewActive = false
    this.contactAOContext = { document, poseOverrides, sample: lightSample }
    this.refreshContactAO()
    this.rememberPoseInputs(groupsById, poseOverrides)
    // Acknowledge binding changes only after every part has settled:
    // a throw mid-sync leaves both pending sets intact for the retry.
    this.textures.clearChangedTextureIds()
    this.syncedPreviewOverrides = new Map(this.previewOverrides)
  }

  /**
   * Whether any page this part actually consumed changed its effective
   * binding since the part was built (F03). The cached mesh texture-id
   * set gates the check; the built `textureBindings` snapshot is
   * authoritative, comparing instance identity (preview first, then
   * document cache). Unchanged candidates — a resize shadowed by an
   * unchanged preview, a same-size stroke, a preview re-set to the
   * synced instance — rebuild nothing. Parts without a snapshot
   * (foreign/mock objects) rebuild conservatively when a consumed
   * page is among the candidates.
   */
  private effectiveTextureBindingChanged(
    existing: PartObject,
    bindingChangedIds: ReadonlySet<string>,
    textureFor: (textureId: string) => THREE.Texture | null,
    normalFor?: (textureId: string) => TextureNormalBinding | null,
  ): boolean {
    if (bindingChangedIds.size === 0) {
      return false
    }
    const meshTextureIds = textureIdsForMesh(existing.part.mesh)
    let candidate = false
    for (const textureId of bindingChangedIds) {
      if (meshTextureIds.has(textureId)) {
        candidate = true
        break
      }
    }
    if (!candidate) {
      return false
    }
    const bindings = existing.textureBindings
    if (bindings === undefined) {
      return true
    }
    for (const [textureId, bound] of bindings) {
      if (
        bindingChangedIds.has(textureId) &&
        textureFor(textureId) !== bound
      ) {
        return true
      }
    }
    // 7t3.1: colour identity alone cannot see a normal-only change
    // (assign/remove/strength). Compare the recorded normal snapshot.
    if (normalFor !== undefined) {
      const normalBindings = existing.normalBindings
      if (normalBindings === undefined) {
        for (const textureId of bindingChangedIds) {
          if (meshTextureIds.has(textureId)) return true
        }
      } else {
        for (const [textureId, bound] of normalBindings) {
          if (!bindingChangedIds.has(textureId)) continue
          const current = normalFor(textureId)
          if (
            (current === null) !== (bound === null) ||
            (current !== null &&
              bound !== null &&
              (current.texture !== bound.texture ||
                current.strength !== bound.strength))
          ) {
            return true
          }
        }
      }
    }
    return false
  }

  private refreshSocketGuides(
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
    groupsById?: ReadonlyMap<string, GroupRecord>,
    /**
     * Frame-local ancestor memo (l5j.4): pose updates share this frame's
     * group world matrices so a socket group already composed for a part
     * chain is not recomposed for its guide signature.
     */
    parentCache?: ParentWorldMatrixCache,
  ): boolean {
    const socketSignature = document.groups
      .filter((group) => socketOf(group) !== null)
      .map((group) => {
        const world =
          parentCache === undefined
            ? createNodeWorldMatrix(group, document, poseOverrides, groupsById)
            : createNodeWorldMatrixCached(
                group,
                document,
                poseOverrides,
                groupsById ?? buildGroupLookup(document),
                parentCache,
              )
        return `${group.id}:${group.name}:${JSON.stringify(socketOf(group))}:${world.elements.join(',')}`
      })
      .join('|')
    if (socketSignature === this.guideSignature) {
      return false
    }
    this.guideSignature = socketSignature
    for (const child of [...this.guidesRoot.children]) {
      this.guidesRoot.remove(child)
      disposeObjectTree(child)
    }
    if (socketSignature.length > 0) {
      this.guidesRoot.add(createSocketGuides(document, poseOverrides, groupsById))
    }
    return true
  }

  /**
   * Refresh only the world matrices of existing part objects from sampled pose
   * overrides. Geometry, materials and textures keep their identity, so a
   * scrub or playback frame never rebuilds the model — except for parts
   * whose sampled `contactAOMaterial*` override signature changed (R09/3.32),
   * where only those parts' materials are rebuilt from the current overlay
   * without a full structural sync.
   *
   * Unchanged bookkeeping is skipped per part (F09): a part whose record
   * and ancestor chain match the last composed inputs keeps its stored
   * matrix with no compose at all; otherwise the composed matrix is
   * compared numerically and only a real change copies the matrix,
   * rebuilds the public transform key, and queues that part's world
   * box for recomputation. Unchanged parts perform zero box transforms
   * and compose no render-key/transform-key strings.
   *
   * D02: pose playback is rest-retaining by construction — only the
   * posed object matrices move; per-part rest matrices/uniforms are
   * never refreshed here, so the grain lattice stays anchored to the
   * committed rest frame through animation and turntable pivots.
   *
   * l5j.4: every part shares one frame-local ancestor memo, so moving
   * siblings compose each group world matrix at most once per update.
   * The memo dies with this call — structural changes can never read a
   * stale matrix — and cyclic chains fall back to the exact legacy
   * walk.
   */
  applyPose(
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
    lightSample?: DocumentSceneLightSample,
  ): void {
    // R04: pose playback re-evaluates typed lamps over the sampled
    // poses (a parented lamp follows its parent); documents without
    // typed lamps resolve null and keep the last pushed rig untouched.
    const rig = this.resolveSceneLightingRig(document, poseOverrides, lightSample)
    if (rig !== null) {
      // R07 wiring: per-frame re-resolve + re-push, so animated lamp
      // aim/range and local-fog lanes move the snapshot-packed
      // shader shaft every pose frame (see resolveSceneLightingRig).
      this.pushLightingRig(rig)
    }
    let changed = false
    let raycastRootsChanged = false
    const groupsById = buildGroupLookup(document)
    const parentCache = createParentWorldMatrixCache(groupsById, poseOverrides)
    const boundsChangedPartIds = new Set<string>()
    const outlineElements = this.outlinesEnabled
      ? new Map<string, readonly number[]>()
      : undefined
    // R09 material-lane feeding (3.32): `resolveSceneLightingRig` just
    // refreshed `lastSampledOverlay`, so this pose-only frame computes the
    // same per-material overrides + signatures as a structural `sync` and
    // rebuilds only the PartObjects whose consumed override key changed.
    // Legacy/no-overlay documents produce identical keys and rebuild nothing.
    const contactAOInputs = contactAOOverrideInputsFromOverlay(
      this.lastSampledOverlay ?? { frame: lightSample?.frame ?? 0, values: [] },
    )
    const textureFor = (textureId: string): THREE.Texture | null =>
      this.previewOverrides.get(textureId) ?? this.textures.get(textureId)
    const normalFor = (textureId: string): TextureNormalBinding | null =>
      this.textures.getNormal(textureId)
    let contactAORebuilt = false

    for (const part of document.parts) {
      const partObject = this.parts.get(part.id)
      if (partObject === undefined) {
        continue
      }

      const partContactAOKey = partContactAOOverrideKey(
        part,
        contactAOInputs.signatures,
      )
      if (partObject.contactAOOverrideKey !== partContactAOKey) {
        // Animated contactAOMaterial* lanes changed the sampled override
        // signature: rebuild just this part's materials (keeping its
        // committed rest matrix, D02) so the dithered-lighting shader
        // uniforms follow live playback / per-frame capture.
        const worldMatrix = createPartWorldMatrixCached(
          part,
          document,
          poseOverrides,
          groupsById,
          parentCache,
        )
        outlineElements?.set(part.id, worldMatrix.elements)
        const next = createPartObject(part, {
          document,
          worldMatrix,
          restMatrix: partObject.restMatrix,
          textureFor,
          normalFor,
          lighting: this.lighting,
          vertexSnap: this.vertexSnap,
          contactAOOverrides: contactAOInputs.overrides,
          ...(partContactAOKey === undefined
            ? {}
            : { contactAOOverrideKey: partContactAOKey }),
        })
        partObject.object.removeFromParent()
        partObject.dispose()
        this.parts.set(part.id, next)
        this.root.add(next.object)
        boundsChangedPartIds.add(part.id)
        changed = true
        raycastRootsChanged = true
        contactAORebuilt = true
        continue
      }

      if (
        this.poseChainUnchanged(partObject, part, groupsById, poseOverrides)
      ) {
        refreshPartMetadata(partObject, part)
        // Copy: the object's own element array mutates in place on the
        // next matrix change, so the overlay must not retain it.
        outlineElements?.set(part.id, partObject.object.matrix.elements.slice())
        continue
      }

      const worldMatrix = createPartWorldMatrixCached(
        part,
        document,
        poseOverrides,
        groupsById,
        parentCache,
      )
      outlineElements?.set(part.id, worldMatrix.elements)
      if (refreshPartObject(partObject, part, worldMatrix)) {
        changed = true
        boundsChangedPartIds.add(part.id)
      }
    }

    // Rebind instance batches only when an override rebuild replaced a
    // PartObject; unchanged frames skip this entirely.
    if (contactAORebuilt && this.reconcileInstances()) {
      changed = true
      raycastRootsChanged = true
    }

    // S4: replay the evaluated skin surface for this sample (cached).
    const skinPose = this.updateSkinnedParts(document, poseOverrides)
    for (const partId of skinPose.boundsChangedPartIds) boundsChangedPartIds.add(partId)
    if (skinPose.changed) changed = true

    if (
      this.refreshSocketGuides(
        document,
        poseOverrides,
        groupsById,
        parentCache,
      )
    ) {
      changed = true
    }
    if (
      this.refreshOutlines(
        document,
        poseOverrides,
        groupsById,
        outlineElements,
        parentCache,
      )
    ) {
      changed = true
    }
    if (changed) {
      this.root.updateMatrixWorld(true)
      this.detachedRoot.updateMatrixWorld(true)
      this.guidesRoot.updateMatrixWorld(true)
      this.outlineRoot.updateMatrixWorld(true)
    }
    this.refreshInstanceBounds()
    this.refreshPartBoundsCache(boundsChangedPartIds)
    this.refreshRaycastBounds(raycastRootsChanged, boundsChangedPartIds)
    // R10 wiring: refresh the seeded-particle pool for this frame
    // (committed config merged with clip/overlay lanes; pose-at-birth
    // sampling inside). Clears any preview override.
    this.seededPreviewActive = false
    this.seededParticleContext = { document, poseOverrides, sample: lightSample }
    this.invalidateSeededParticleDepth()
    this.refreshSeededParticles()
    // R09 wiring: per-frame contact-AO field refresh for this frame
    // (committed config merged with clip/overlay lanes; CPU field
    // from this frame's provider grid or GPU target — no cross-frame cache).
    this.invalidateContactAODepthNormal()
    this.contactAOPreviewActive = false
    this.contactAOContext = { document, poseOverrides, sample: lightSample }
    this.refreshContactAO()
    this.rememberPoseInputs(groupsById, poseOverrides)
  }

  dispose(): void {
    this.setOrderedFogBackgroundScene(null)
    for (const batch of this.batches.values()) {
      batch.dispose()
    }
    this.batches.clear()
    for (const partObject of this.parts.values()) {
      partObject.object.removeFromParent()
      partObject.dispose()
    }
    this.parts.clear()
    this.detachedRoot.clear()
    for (const child of [...this.guidesRoot.children]) {
      this.guidesRoot.remove(child)
      disposeObjectTree(child)
    }
    for (const child of [...this.outlineRoot.children]) {
      this.outlineRoot.remove(child)
      disposeObjectTree(child)
    }
    this.outlineInputs = { enabled: false, entries: [] }
    // R10 wiring: particle mesh/geometry/material owned by this scene.
    if (this.seededParticleMesh !== null) {
      this.seededParticleMesh.removeFromParent()
      this.seededParticleMesh = null
    }
    this.seededParticleGeometry?.dispose()
    this.seededParticleGeometry = null
    this.seededParticleMaterial?.dispose()
    this.seededParticleMaterial = null
    this.seededAttributes = null
    this.particleRoot.clear()
    this.seededParticleContext = null
    this.lastSeededParticlesConfig = null
    this.lastSeededParticlePlan = null
    this.lastSeededParticlePool = null
    this.seededParticleCamera = null
    this.seededDepthProvider = null
    this.seededDepthTarget?.dispose()
    this.seededDepthTarget = null
    this.contactAODepthTargets?.dispose()
    this.contactAODepthTargets = null
    this.seededPreviewActive = false
    this.seededPreviewConfig = null
    // R09 wiring: contact-AO field texture + context owned here.
    this.contactAOFieldTexture?.dispose()
    this.contactAOFieldTexture = null
    this.contactAOContext = null
    this.lastContactAOConfig = null
    this.lastContactAOPlan = null
    this.lastContactAODiagnostics = []
    this.lastContactAOField = null
    this.contactAOCamera = null
    this.contactAODepthGridProvider = null
    this.contactAOPreviewActive = false
    this.contactAOPreviewConfig = null
    this.lastPushedRig = null
    this.skinCache.dispose()
    this.skinInvalidPartIds = []
    this.lightingFrameCache = null
    this.lastEvaluatedLightRig = null
    this.lastSpotShadowPlanKey = null
    this.poseSnapshot = null
    this.partWorldBounds.clear()
    this.raycastRootEntries = []
    this.raycastEntryByObject.clear()
    this.raycastPartBindings.clear()
    this.raycastRootTriangleWorkload = 0
    this.raycastAggregatesDirty = false
    this.visibleBoundsCache = null
    this.visibleBoundsDirty = true
    this.guideSignature = ''
    this.textures.dispose()
  }
}
