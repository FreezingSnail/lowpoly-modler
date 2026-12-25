/**
 * Plain, renderer-independent description of an editable low-poly project.
 *
 * The module deliberately avoids React, the DOM, and Three.js objects. The
 * editor mutates a `ProjectDocument`; renderers and codecs derive their own
 * data from it. All entity identifiers are stable strings so they survive a
 * save/reopen round trip.
 */

import { validateAnimationClips } from './animationClipValidation'
import { LIGHT_PROPERTY_REGISTRY } from './lightEvaluation'
import { createOrderedFogPropertyRegistry } from '../viewport/orderedFog'
import { createLocalFogPropertyRegistry } from '../viewport/localFogVolumes'
import { createContactAOPropertyRegistry } from '../viewport/contactAO'

/**
 * Clip-lane registry at this validation boundary (A5 + R07 wiring,
 * lowpoly-modler-5pss.3.21; R09 wiring, 3.25): built-ins plus R02
 * light/project lanes plus the R06 ordered-fog project lanes plus
 * the R07 local-fog lanes (per-volume `vfx` + project tier) plus the
 * R09 contact-AO project/material lanes, so atmosphere cues
 * authored through the cinematic planner validate like lamp lanes
 * do and persisted local-fog/contact-AO lanes round-trip.
 * Cinematic-tone extension lanes keep their pre-existing rejection
 * here. The ordered-fog/local-fog/contact-AO modules import only
 * the property-lane contract (type-only back-references to this
 * module; their typed-light import is type-only too), so this
 * composition stays acyclic.
 */
const DOCUMENT_CLIP_PROPERTY_REGISTRY = createContactAOPropertyRegistry(
  createLocalFogPropertyRegistry(
    createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
  ),
)
import type { AnimationClip } from './animationTypes'
import {
  cloneSharedRig,
  validateSharedRigDefinition,
  type SharedRigDefinition,
} from './sharedRig'
import {
  clonePartSkins,
  validatePartSkinRecords,
  type PartSkinRecord,
} from './partSkin'
import {
  cloneTypedLights,
  validateTypedLightRecords,
  type TypedLightRecord,
} from './typedLights'
import {
  cloneBezierPathRecord,
  remapBezierRouteNodeIds,
  validateBezierPathRecord,
  type BezierPathRecord,
} from './bezierRoutes'
import {
  clonePathConstraintRecord,
  pathConstraintReferencedNodeIds,
  remapPathConstraintNodeIds,
  validatePathConstraintRecords,
  type PathConstraintRecord,
} from './pathConstraints'
import {
  MAX_CAMERA_RIGS,
  cameraRigReferencedNodeIds,
  cloneCameraRigRecord,
  diagnoseCameraRigOwnership,
  remapCameraRigIds,
  validateCameraRigRecord,
  type CameraRigRecord,
} from './cameraRigs'
// Type-only: the binding planner's record shape is the single source of
// truth for curved-armor recipe params (runtime cycle via annularRecipe
// would otherwise form; this import is erased).
import type { CurvedArmorBinding } from './procedural/curvedArmorBinding'

export type { PartSkinRecord } from './partSkin'
export type {
  DirectionalTypedLight,
  PointTypedLight,
  RectangularTypedLight,
  SpotTypedLight,
  TypedLightBase,
  TypedLightKind,
  TypedLightRecord,
} from './typedLights'
export {
  MAX_LOCAL_LIGHT_SLOTS,
  MAX_TYPED_LIGHTS,
  cloneTypedLight,
  convertLegacyPointLightToTyped,
  pruneTypedLightsForDeletedNodes,
  typedLightsEqual,
} from './typedLights'
export { cloneTypedLights, validateTypedLightRecords }
export type { BezierPathRecord, PathConstraintRecord, CameraRigRecord }

/** Deep-clone a route collection list (1.17 persistence). */
export function cloneBezierRoutes(
  routes: readonly BezierPathRecord[],
): BezierPathRecord[] {
  return routes.map((route) => cloneBezierPathRecord(route))
}

/** Deep-clone a path-constraint collection list (1.17 persistence). */
export function clonePathConstraints(
  records: readonly PathConstraintRecord[],
): PathConstraintRecord[] {
  return records.map((record) => clonePathConstraintRecord(record))
}

/** Deep-clone a camera-rig collection list (1.17 persistence). */
export function cloneCameraRigs(records: readonly CameraRigRecord[]): CameraRigRecord[] {
  return records.map((record) => cloneCameraRigRecord(record))
}

/**
 * Remap every node reference across the M08–M10 collections (route
 * parents, constraint subjects/anchors/targets, rig subjects/nodes)
 * through `remap` — the clone lifecycle for node-id remapping (1.17).
 * Absent fields stay absent; the input is never mutated.
 */
export function remapDocumentCinematicNodeIds(
  document: ProjectDocument,
  remap: ReadonlyMap<string, string>,
): ProjectDocument {
  return {
    ...document,
    ...(document.bezierRoutes === undefined
      ? {}
      : {
          bezierRoutes: document.bezierRoutes.map((route) =>
            remapBezierRouteNodeIds(route, remap),
          ),
        }),
    ...(document.pathConstraints === undefined
      ? {}
      : {
          pathConstraints: document.pathConstraints.map((record) =>
            remapPathConstraintNodeIds(record, remap),
          ),
        }),
    ...(document.cameraRigs === undefined
      ? {}
      : {
          cameraRigs: document.cameraRigs.map((record) =>
            remapCameraRigIds(record, { nodeIds: remap }),
          ),
        }),
  }
}

/**
 * Scrub M08–M10 records that reference deleted nodes (1.17): local
 * routes whose parent died drop first, cascading to constraints and
 * rigs that referenced those routes; constraints/rigs referencing a
 * deleted node drop next. Fields that become empty are omitted
 * (legacy bytes). Callers that do NOT prune get the refuse behaviour
 * instead: validation/preflight reject the dangling references coded.
 */
export function pruneDocumentCinematicRecordsForDeletedNodes(
  document: ProjectDocument,
  deletedNodeIds: ReadonlySet<string> | readonly string[],
): ProjectDocument {
  const deleted = deletedNodeIds instanceof Set
    ? deletedNodeIds
    : new Set(deletedNodeIds)
  if (deleted.size === 0) return document
  const droppedRouteIds = new Set<string>()
  const routes = (document.bezierRoutes ?? []).filter((route) => {
    if (route.parentId !== undefined && deleted.has(route.parentId)) {
      droppedRouteIds.add(route.id)
      return false
    }
    return true
  })
  const constraints = (document.pathConstraints ?? []).filter((record) => {
    if (
      record.pathRouteId !== undefined
      && droppedRouteIds.has(record.pathRouteId)
    ) {
      return false
    }
    return !pathConstraintReferencedNodeIds(record).some((id) => deleted.has(id))
  })
  const rigs = (document.cameraRigs ?? []).filter((record) => {
    if (cameraRigReferencedNodeIds(record).some((id) => deleted.has(id))) {
      return false
    }
    const routeRefs: string[] = []
    if (record.position.kind === 'path') routeRefs.push(record.position.routeId)
    if (record.aim.kind === 'path-tangent') routeRefs.push(record.aim.routeId)
    return !routeRefs.some((id) => droppedRouteIds.has(id))
  })
  const result: ProjectDocument = { ...document }
  if (document.bezierRoutes !== undefined) {
    if (routes.length === 0) delete result.bezierRoutes
    else result.bezierRoutes = cloneBezierRoutes(routes)
  }
  if (document.pathConstraints !== undefined) {
    if (constraints.length === 0) delete result.pathConstraints
    else result.pathConstraints = clonePathConstraints(constraints)
  }
  if (document.cameraRigs !== undefined) {
    if (rigs.length === 0) delete result.cameraRigs
    else result.cameraRigs = cloneCameraRigs(rigs)
  }
  return result
}

/**
 * Scrub clip-scoped M09/M10 records for a deleted clip (1.17 repair R3):
 * constraints and rigs whose `clipId` names the deleted clip drop in the
 * same edit; unscoped records stay (they resolve against any clip).
 * Emptied fields are omitted, mirroring node-delete pruning, so the
 * resulting document still validates.
 */
export function pruneDocumentCinematicRecordsForDeletedClip(
  document: ProjectDocument,
  clipId: string,
): ProjectDocument {
  const result: ProjectDocument = { ...document }
  if (document.pathConstraints !== undefined) {
    const kept = document.pathConstraints.filter((record) => record.clipId !== clipId)
    if (kept.length === 0) delete result.pathConstraints
    else if (kept.length !== document.pathConstraints.length) {
      result.pathConstraints = clonePathConstraints(kept)
    }
  }
  if (document.cameraRigs !== undefined) {
    const kept = document.cameraRigs.filter((record) => record.clipId !== clipId)
    if (kept.length === 0) delete result.cameraRigs
    else if (kept.length !== document.cameraRigs.length) {
      result.cameraRigs = cloneCameraRigs(kept)
    }
  }
  return result
}

export const DOCUMENT_VERSION = 1

/** Local-space position or scale. One unit is one metre. */
export interface Vec3 {
  x: number
  y: number
  z: number
}

/** Quaternion rotation in local space. */
export interface Quaternion {
  x: number
  y: number
  z: number
  w: number
}

/**
 * A node transform in its parent's space. `position` is the pivot location,
 * so moving the pivot changes the local position rather than the geometry.
 */
export interface Transform {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}

/** sRGB colour with alpha, each channel an integer in the 0-255 range. */
export type Rgba = readonly [red: number, green: number, blue: number, alpha: number]

/**
 * Texture coordinate in upper-left image coordinates: `u` grows right and
 * `v` grows down from the image's top edge. Values may leave the 0-1 range
 * when a face tiles a texture.
 */
export interface Uv {
  u: number
  v: number
}

export interface MeshVertex {
  id: string
  position: Vec3
}

/**
 * One named, reusable project material: a stable id plus a display name and
 * one solid RGBA colour. Faces assigned to the material resolve their solid
 * appearance from it (see {@link resolveFaceAppearanceColor}), so updating
 * the material recolours every assigned face without repainting.
 */
export interface MaterialRecord {
  id: string
  name: string
  color: Rgba
  /**
   * Unlit binding (M1): true only when stored. A resolvable record is
   * authoritative for its faces' lighting (see {@link resolveUnlit}).
   */
  unlit?: boolean
  /**
   * Linear emissive RGB triple in [0,1] (M2); absent or black means no
   * emission. Retained (but ignored) on unlit bindings — unlit wins.
   */
  emissive?: [number, number, number]
  /**
   * Emission strength multiplier (M05) in [0, 32]; absent means the
   * implicit 1. Stored verbatim when supplied (including 1 and 0).
   * Lit named emission only — unlit combinations with nonzero strength
   * reject in the material ops.
   */
  emissiveStrength?: number
  /**
   * Linear RGB map tint (M3): multiplies the sampled base-colour map
   * once in linear space. Stored only when non-identity ([1,1,1]).
   * Applies to textured faces only; solid palette precedence unchanged.
   */
  mapTint?: [number, number, number]
  /**
   * Explicit source alpha mode (M4), stored verbatim when the source
   * declared one (including 'OPAQUE'); absent means unspecified
   * (legacy alpha handling). Resolved via {@link resolveAlphaMode}.
   */
  alphaMode?: AlphaMode
  /** Explicit MASK cutoff when stored; resolution defaults MASK to 0.5. */
  alphaCutoff?: number
  /**
   * Physical metallic factor (M02) in [0,1]; absent means the matte
   * default 0. Stored verbatim when supplied (including 0).
   */
  metallic?: number
  /**
   * Physical roughness factor (M02) in [0,1]; absent means the matte
   * default 1. Stored verbatim when supplied (including 1).
   */
  roughness?: number
  /**
   * Explicit sidedness (M12): when present, faces bound to this material
   * render double-sided (true) or single-sided (false) regardless of
   * per-face handling. Absent means unspecified (legacy side handling).
   * Stored verbatim when supplied, including explicit false.
   */
  doubleSided?: boolean
  /**
   * Per-material cinematic tone overrides (R05 wiring, 3.15; library
   * semantics in `src/viewport/cinematicTone.ts`'s
   * `CinematicMaterialOverride`). Absent means inherit the scene tone
   * record's defaults (emissive bypass on, local-light isolation off,
   * bands/strength inherited); present with fields overrides those exact
   * slots. Structurally identical to the viewport override interface so
   * the persisted record passes straight into the material option.
   * Requires formatVersion 46.
   */
  cinematic?: MaterialCinematicRecord
}

/**
 * Authored per-material cinematic overrides (3.15). All fields optional;
 * absent fields inherit the scene cinematic tone record. Domains mirror
 * `CinematicMaterialOverride` / `resolveCinematicTone` and are enforced
 * strictly at document/manifest validation (the shader resolver clamps
 * defensively for sampled lane values).
 */
export interface MaterialCinematicRecord {
  /** True (default): emission bypasses the tone curve and bands. */
  emissiveBypass?: boolean
  /** True: this material receives no local light (diffuse and typed-local specular). */
  localLightIsolation?: boolean
  /** Band-count override, an integer in [2, 32]. */
  bands?: number
  /** Ordered-threshold strength override, finite in [0, 1]. */
  strength?: number
}

/** Nullable field patch for {@link MaterialCinematicRecord}. */
export interface MaterialCinematicPatch {
  emissiveBypass?: boolean | null
  localLightIsolation?: boolean | null
  bands?: number | null
  strength?: number | null
}

/** Deep-copy one per-material cinematic override record (canonical order). */
export function cloneMaterialCinematicRecord(
  record: MaterialCinematicRecord,
): MaterialCinematicRecord {
  return {
    ...(record.emissiveBypass === undefined ? {} : { emissiveBypass: record.emissiveBypass }),
    ...(record.localLightIsolation === undefined
      ? {}
      : { localLightIsolation: record.localLightIsolation }),
    ...(record.bands === undefined ? {} : { bands: record.bands }),
    ...(record.strength === undefined ? {} : { strength: record.strength }),
  }
}

/** Exact field equality of two optional per-material cinematic records. */
export function materialCinematicEqual(
  a: MaterialCinematicRecord | undefined,
  b: MaterialCinematicRecord | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.emissiveBypass === b.emissiveBypass &&
    a.localLightIsolation === b.localLightIsolation &&
    a.bands === b.bands &&
    a.strength === b.strength
  )
}

/**
 * Patch a per-material cinematic record with omitted = preserve and
 * explicit `null` = clear that field. Passing `null` as the whole patch
 * clears the record. Returns `undefined` when every field was cleared,
 * or the identical input reference when nothing changed. Pure.
 */
export function patchMaterialCinematic(
  record: MaterialCinematicRecord | undefined,
  patch: MaterialCinematicPatch | null,
): MaterialCinematicRecord | undefined {
  if (patch === null) return undefined
  const base = record === undefined ? {} : cloneMaterialCinematicRecord(record)
  const next: { -readonly [K in keyof MaterialCinematicRecord]: MaterialCinematicRecord[K] } = {
    ...base,
  }
  for (const field of ['emissiveBypass', 'localLightIsolation', 'bands', 'strength'] as const) {
    const value = patch[field]
    if (value === undefined) continue
    if (value === null) delete next[field]
    else (next as Record<string, unknown>)[field] = value
  }
  if (materialCinematicEqual(next, record)) return record
  return Object.keys(next).length === 0 ? undefined : next
}

/** Deep-copy one named material record (all fields, canonical order). */
export function cloneMaterialRecord(record: MaterialRecord): MaterialRecord {
  return {
    id: record.id,
    name: record.name,
    color: [...record.color] as Rgba,
    ...(record.unlit === true ? { unlit: true } : {}),
    ...(record.emissive === undefined
      ? {}
      : { emissive: [...record.emissive] as [number, number, number] }),
    ...(record.mapTint === undefined
      ? {}
      : { mapTint: [...record.mapTint] as [number, number, number] }),
    ...(record.alphaMode === undefined ? {} : { alphaMode: record.alphaMode }),
    ...(record.alphaCutoff === undefined ? {} : { alphaCutoff: record.alphaCutoff }),
    ...(record.emissiveStrength === undefined
      ? {}
      : { emissiveStrength: record.emissiveStrength }),
    ...(record.metallic === undefined ? {} : { metallic: record.metallic }),
    ...(record.roughness === undefined ? {} : { roughness: record.roughness }),
    ...(record.doubleSided === undefined ? {} : { doubleSided: record.doubleSided }),
    ...(record.cinematic === undefined
      ? {}
      : { cinematic: cloneMaterialCinematicRecord(record.cinematic) }),
  }
}

/**
 * Replace/clear one material's `cinematic` field (omitted = preserve,
 * `null` = clear). Returns the identical record when equal; pure.
 */
export function patchMaterialRecordCinematic(
  record: MaterialRecord,
  cinematic: MaterialCinematicRecord | null,
): MaterialRecord {
  const next = cinematic === null
    ? undefined
    : cloneMaterialCinematicRecord(cinematic)
  if (materialCinematicEqual(next, record.cinematic)) return record
  const copy = cloneMaterialRecord(record)
  if (next === undefined) delete copy.cinematic
  else copy.cinematic = next
  return copy
}

/** Effective emission strength: stored value, else implicit 1 (M05). */
export function resolveEmissiveStrength(
  record: Pick<MaterialRecord, 'emissiveStrength'> | undefined,
): number {
  return record?.emissiveStrength ?? 1
}

/** Effective metallic factor: stored value, else matte default 0 (M02). */
export function resolveMetallic(
  record: Pick<MaterialRecord, 'metallic'> | undefined,
): number {
  return record?.metallic ?? 0
}

/** Stored sidedness (M12): the record's value, else undefined (legacy handling). */
export function resolveMaterialDoubleSided(
  record: Pick<MaterialRecord, 'doubleSided'> | undefined,
): boolean | undefined {
  return record?.doubleSided
}

/** Effective roughness factor: stored value, else matte default 1 (M02). */
export function resolveRoughness(
  record: Pick<MaterialRecord, 'roughness'> | undefined,
): number {
  return record?.roughness ?? 1
}

/** Explicit glTF alpha modes preserved on records/faces (M4). */
export type AlphaMode = 'OPAQUE' | 'MASK' | 'BLEND'

interface FaceBase {
  id: string
  /** Ordered corner vertex ids. The first corner is the loop start. */
  vertexIds: string[]
  /** Solid colour shown where no texture is mapped. */
  baseColor: Rgba
  /**
   * Named material assignment by stable id, or null/absent for none. Absence
   * means null for documents written before materials existed. A dangling id
   * (no such material in the document) is defined to behave as unassigned.
   */
  materialId?: string | null
  /**
   * Authored smooth-shading opt-in. Only `true` is ever stored; omission
   * means the face lights with its single geometric normal (flat). Corner
   * normals blend across qualifying mesh edges only between faces that
   * both carry this tag (see `faceShading.ts`).
   */
  smoothShading?: true
  /**
   * Authored two-sided intent, needed by panel cuts on multi-face parts.
   * Only `true` is ever stored; omission means the face follows the
   * existing part-level rule (see {@link isEffectivelyTwoSided}).
   */
  twoSided?: true
  /**
   * Unlit flag for faces WITHOUT a resolvable named-material binding
   * (M1 dual carrier): import sets it only for anonymous unlit source
   * materials. Only `true` is stored. When the face's materialId
   * resolves to a record, the record's `unlit` applies instead
   * ({@link resolveUnlit}).
   */
  unlit?: true
  /**
   * Emissive triple for faces WITHOUT a resolvable named-material
   * binding (M2 dual carrier, mirroring `unlit`). Stored only when
   * non-black; black/absent means no emission.
   */
  emissive?: [number, number, number]
  /**
   * Map tint for faces WITHOUT a resolvable named-material binding
   * (M3 dual carrier, mirroring `emissive`). Stored only when
   * non-identity; applied only on textured faces.
   */
  mapTint?: [number, number, number]
  /**
   * Explicit alpha mode for faces WITHOUT a resolvable named-material
   * binding (M4 dual carrier); stored verbatim when the source
   * declared one. Absent means unspecified (legacy behavior).
   */
  alphaMode?: AlphaMode
  /** Explicit MASK cutoff for anonymous faces; see record field. */
  alphaCutoff?: number
}

/** Authored face settings carried on a face record, all optional. */
export interface AuthoredFaceFlags {
  smoothShading?: true
  twoSided?: true
  unlit?: true
  mapTint?: [number, number, number]
  alphaMode?: AlphaMode
  alphaCutoff?: number
}

/** Whether a face opted into smooth shading. Omission means flat. */
export function isFaceSmoothShading(face: Pick<Face, 'smoothShading'>): boolean {
  return face.smoothShading === true
}

/** Whether a face carries explicit two-sided intent. */
export function isFaceTwoSided(face: Pick<Face, 'twoSided'>): boolean {
  return face.twoSided === true
}

/**
 * Effective sidedness: explicit two-sided intent, or the legacy rule that
 * a one-face part (plane, flame card) renders from either side.
 */
export function isEffectivelyTwoSided(
  face: Face,
  mesh: Pick<Mesh, 'faces'>,
): boolean {
  return face.twoSided === true || mesh.faces.length === 1
}

/** The authored flags present on `face`, ready to spread onto a rebuilt record. */
export function authoredFaceFlags(face: Face): AuthoredFaceFlags {
  return {
    ...(face.smoothShading === true ? { smoothShading: true as const } : {}),
    ...(face.twoSided === true ? { twoSided: true as const } : {}),
    ...(face.unlit === true ? { unlit: true as const } : {}),
    ...(face.mapTint === undefined
      ? {}
      : { mapTint: [...face.mapTint] as [number, number, number] }),
    ...(face.alphaMode === undefined ? {} : { alphaMode: face.alphaMode }),
    ...(face.alphaCutoff === undefined ? {} : { alphaCutoff: face.alphaCutoff }),
  }
}

/** The named materials of a document; absence means an empty list. */
export function documentMaterials(
  document: Pick<ProjectDocument, 'materials'>,
): readonly MaterialRecord[] {
  return document.materials ?? []
}

/** The named saved cameras of a document; absence means an empty list. */
export function namedCameras(
  document: Pick<ProjectDocument, 'cameras'>,
): readonly NamedCameraRecord[] {
  return document.cameras ?? []
}

/** Deep-copy one named camera record (pose vec3s cloned, optionals kept exact). */
export function cloneNamedCameraRecord(camera: NamedCameraRecord): NamedCameraRecord {
  return {
    id: camera.id,
    name: camera.name,
    position: { ...camera.position },
    target: { ...camera.target },
    ...(camera.up === undefined ? {} : { up: { ...camera.up } }),
    ...(camera.projection === undefined ? {} : { projection: camera.projection }),
    ...(camera.fovDegrees === undefined ? {} : { fovDegrees: camera.fovDegrees }),
    ...(camera.orthoHeight === undefined ? {} : { orthoHeight: camera.orthoHeight }),
    ...(camera.locked === undefined ? {} : { locked: camera.locked }),
    ...(camera.shift === undefined
      ? {}
      : { shift: { x: camera.shift.x, y: camera.shift.y } }),
    ...(camera.near === undefined ? {} : { near: camera.near }),
    ...(camera.far === undefined ? {} : { far: camera.far }),
    ...(camera.binding === undefined
      ? {}
      : {
          binding: {
            ...(camera.binding.attachment === undefined
              ? {}
              : {
                  attachment: {
                    nodeId: camera.binding.attachment.nodeId,
                    offset: { ...camera.binding.attachment.offset },
                    space: camera.binding.attachment.space,
                  },
                }),
            ...(camera.binding.aim === undefined
              ? {}
              : {
                  aim: {
                    nodeId: camera.binding.aim.nodeId,
                    offset: { ...camera.binding.aim.offset },
                    space: camera.binding.aim.space,
                  },
                }),
            ...(camera.binding.rotationOffset === undefined
              ? {}
              : { rotationOffset: { ...camera.binding.rotationOffset } }),
            ...(camera.binding.rollDegrees === undefined
              ? {}
              : { rollDegrees: camera.binding.rollDegrees }),
          },
        }),
  }
}

/** A face's named material assignment; absence means null (unassigned). */
export function faceMaterialId(face: Pick<Face, 'materialId'>): string | null {
  return face.materialId ?? null
}

/**
 * The one shared appearance resolver for a face's solid colour.
 *
 * Precedence:
 * 1. Mapped texture (`textureId` + slot) highest — a material assignment is
 *    invisible on a mapped face; this resolver returns the face `baseColor`
 *    (which renderers/exporters only use for alpha once a texture is bound).
 * 2. An assigned, resolvable named material overrides the solid `baseColor`.
 * 3. `baseColor` fallback. A dangling `materialId` (no such material) is
 *    treated as unassigned and also falls back to `baseColor`.
 *
 * Wired into the editor viewport derivation and the GLB export derivation
 * (`meshGeometry.ts`), which both consume the resolved colour.
 */
export function resolveFaceAppearanceColor(
  document: Pick<ProjectDocument, 'materials'>,
  face: Face,
): Rgba {
  if (face.textureId === null) {
    const materialId = face.materialId ?? null
    if (materialId !== null) {
      const material = documentMaterials(document).find(
        (candidate) => candidate.id === materialId,
      )
      if (material !== undefined) {
        return [...material.color] as Rgba
      }
    }
  }
  return face.baseColor
}

/**
 * The one shared unlit resolver (M1 dual carrier):
 * `record.unlit ?? face.unlit ?? false` — a resolvable named material's
 * flag wins when specified; the face flag (anonymous imports) applies
 * otherwise; dangling assignments fall through to the face flag.
 * Applies to solid and textured faces alike (binding identity, unlike
 * appearance colour, is not shadowed by a mapped texture).
 */
export function resolveUnlit(
  document: Pick<ProjectDocument, 'materials'>,
  face: Pick<Face, 'materialId' | 'unlit'>,
): boolean {
  const materialId = face.materialId ?? null
  if (materialId !== null) {
    const material = documentMaterials(document).find(
      (candidate) => candidate.id === materialId,
    )
    if (material?.unlit !== undefined) {
      return material.unlit
    }
  }
  return face.unlit ?? false
}

/**
 * The one shared emissive resolver (M2 dual carrier, mirroring
 * {@link resolveUnlit}): `record.emissive ?? face.emissive ?? null`,
 * returned as a fresh triple. Black triples normalize to null at
 * import/archive boundaries; a stored black triple also resolves to
 * null here so stale records cannot resurrect emission.
 */
export function resolveEmissive(
  document: Pick<ProjectDocument, 'materials'>,
  face: Pick<Face, 'materialId' | 'emissive'>,
): [number, number, number] | null {
  const materialId = face.materialId ?? null
  if (materialId !== null) {
    const material = documentMaterials(document).find(
      (candidate) => candidate.id === materialId,
    )
    if (material?.emissive !== undefined) {
      return isBlackEmissive(material.emissive) ? null : [...material.emissive]
    }
  }
  return face.emissive === undefined || isBlackEmissive(face.emissive)
    ? null
    : [...face.emissive]
}

const ALPHA_MODES: ReadonlySet<string> = new Set(['OPAQUE', 'MASK', 'BLEND'])

function validateAlphaFields(
  value: { alphaMode?: unknown; alphaCutoff?: unknown },
  path: string,
  issues: ValidationIssue[],
): void {
  if (value.alphaMode !== undefined && !ALPHA_MODES.has(value.alphaMode as string)) {
    pushIssue(issues, `${path}.alphaMode`, 'expected OPAQUE, MASK or BLEND')
  }
  if (
    value.alphaCutoff !== undefined &&
    (typeof value.alphaCutoff !== 'number' ||
      !Number.isFinite(value.alphaCutoff) ||
      value.alphaCutoff < 0)
  ) {
    pushIssue(
      issues,
      `${path}.alphaCutoff`,
      'expected a finite nonnegative alpha cutoff',
    )
  }
}

function validateEmissiveTriple(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!Array.isArray(value) || value.length !== 3) {
    pushIssue(issues, path, 'expected an [r, g, b] emissive triple')
    return
  }
  value.forEach((channel, index) => {
    if (typeof channel !== 'number' || !Number.isFinite(channel) || channel < 0 || channel > 1) {
      pushIssue(
        issues,
        `${path}[${index}]`,
        'expected a finite emissive component in [0, 1]',
      )
    }
  })
}

/** Whether a tint triple is exactly identity [1,1,1] (normalized to absent). */
export function isIdentityMapTint(
  tint: readonly [number, number, number],
): boolean {
  return tint[0] === 1 && tint[1] === 1 && tint[2] === 1
}

/**
 * The one shared map-tint resolver (M3 dual carrier):
 * `record.mapTint ?? face.mapTint ?? null`, identity normalized to
 * null. Callers apply it only on textured faces (solid palette
 * precedence is unchanged).
 */
export function resolveMapTint(
  document: Pick<ProjectDocument, 'materials'>,
  face: Pick<Face, 'materialId' | 'mapTint'>,
): [number, number, number] | null {
  const materialId = face.materialId ?? null
  if (materialId !== null) {
    const material = documentMaterials(document).find(
      (candidate) => candidate.id === materialId,
    )
    if (material?.mapTint !== undefined) {
      return isIdentityMapTint(material.mapTint) ? null : [...material.mapTint]
    }
  }
  return face.mapTint === undefined || isIdentityMapTint(face.mapTint)
    ? null
    : [...face.mapTint]
}

/**
 * Resolved explicit alpha mode (M4): record wins when resolvable and
 * specified, else the face flag, else null (unspecified/legacy).
 */
export function resolveAlphaMode(
  document: Pick<ProjectDocument, 'materials'>,
  face: Pick<Face, 'materialId' | 'alphaMode'>,
): AlphaMode | null {
  const materialId = face.materialId ?? null
  if (materialId !== null) {
    const material = documentMaterials(document).find(
      (candidate) => candidate.id === materialId,
    )
    if (material?.alphaMode !== undefined) {
      return material.alphaMode
    }
  }
  return face.alphaMode ?? null
}

/**
 * Resolved MASK cutoff (M4): stored record/face cutoff (record first),
 * defaulting to 0.5 for MASK, undefined for other/unspecified modes.
 */
export function resolveAlphaCutoff(
  document: Pick<ProjectDocument, 'materials'>,
  face: Pick<Face, 'materialId' | 'alphaMode' | 'alphaCutoff'>,
): number | undefined {
  const materialId = face.materialId ?? null
  if (materialId !== null) {
    const material = documentMaterials(document).find(
      (candidate) => candidate.id === materialId,
    )
    if (material?.alphaCutoff !== undefined) {
      return material.alphaCutoff
    }
  }
  if (face.alphaCutoff !== undefined) {
    return face.alphaCutoff
  }
  return resolveAlphaMode(document, face) === 'MASK' ? 0.5 : undefined
}

/** Whether an emissive triple is exactly black (normalized to absent). */
export function isBlackEmissive(
  emissive: readonly [number, number, number],
): boolean {
  return emissive[0] === 0 && emissive[1] === 0 && emissive[2] === 0
}

/** Whether any face in the document carries an authored face setting. */
export function hasAuthoredFaceFlags(document: {
  parts: readonly Pick<PartRecord, 'mesh'>[]
}): boolean {
  return document.parts.some((part) =>
    part.mesh.faces.some(
      (face) => face.smoothShading !== undefined || face.twoSided !== undefined,
    ),
  )
}

/**
 * The authored flags shared by every face in a merge, for operations that
 * replace several faces with one (Join Faces, Simplify, Auto-Join on Pull).
 * Throws when the sources disagree, so explicit joins can surface the
 * reason and automatic paths can skip the merge instead of silently
 * dropping one side's intent.
 */
export function agreedAuthoredFaceFlags(
  faces: readonly Face[],
): AuthoredFaceFlags {
  const first = faces[0]
  if (first === undefined) {
    return {}
  }
  const expected = authoredFaceFlags(first)
  for (const face of faces.slice(1)) {
    const flags = authoredFaceFlags(face)
    if (
      flags.smoothShading !== expected.smoothShading ||
      flags.twoSided !== expected.twoSided
    ) {
      throw new Error(
        'Faces have different authored shading or sidedness · settle Smooth/Flat Shading before merging them',
      )
    }
  }
  return expected
}

/** A face drawn with its base colour only. */
export interface SolidFace extends FaceBase {
  textureId: null
  slot: null
  uvs: null
}

/** A face mapped into one texture slot, with one UV pair per corner. */
export interface MappedFace extends FaceBase {
  textureId: string
  /** Integer texture slot used by the eventual renderer/export. */
  slot: number
  /** One pair per corner, parallel to `vertexIds`. */
  uvs: Uv[]
}

export type Face = SolidFace | MappedFace

export interface Mesh {
  vertices: MeshVertex[]
  faces: Face[]
}

/** JSON values allowed inside extras records (B3). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

/** Bounded source-contract record carried on nodes / the project asset. */
export type JsonRecord = { [key: string]: JsonValue }

export interface NodeRecord {
  id: string
  name: string
  parentGroupId: string | null
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
  /** Optional validated source extras (B3); absent means none. */
  extras?: JsonRecord
}

export type GroupRecord = NodeRecord

export interface PartRecord extends NodeRecord {
  mesh: Mesh
}

/** Versioned generator families that may own editable geometry. */
export const PROCEDURAL_RECIPE_KINDS = [
  'annular-sector',
  'curved-armor',
  'longitudinal-loft',
  'paired-control-surfaces',
  'radial-assembly',
] as const
export type ProceduralRecipeKind = (typeof PROCEDURAL_RECIPE_KINDS)[number]

/** Supported recipe schema versions, per kind. */
export const ANNULAR_RECIPE_VERSION = 1
export const LONGITUDINAL_LOFT_RECIPE_VERSION = 1
export const PAIRED_CONTROL_SURFACES_RECIPE_VERSION = 1
export const RADIAL_ASSEMBLY_RECIPE_VERSION = 1
export const CURVED_ARMOR_RECIPE_VERSION = 1
export const PROCEDURAL_RECIPE_VERSIONS = {
  'annular-sector': ANNULAR_RECIPE_VERSION,
  'curved-armor': CURVED_ARMOR_RECIPE_VERSION,
  'longitudinal-loft': LONGITUDINAL_LOFT_RECIPE_VERSION,
  'paired-control-surfaces': PAIRED_CONTROL_SURFACES_RECIPE_VERSION,
  'radial-assembly': RADIAL_ASSEMBLY_RECIPE_VERSION,
} as const

/**
 * One normalized radial/axial annular cross-section point (VUB.4 recipe
 * payload). Radial 0 = innerRadius and 1 = outerRadius; axial 0 =
 * -height/2 and 1 = +height/2.
 */
export interface AnnularRecipeContourPoint {
  radial: number
  axial: number
}

/**
 * Declarative annular-sector parameters owned by one recipe. Values are
 * the normalized generator inputs, including a canonicalized contour;
 * display material and transforms stay on the ordinary part record.
 */
export interface AnnularRecipeParams {
  innerRadius: number
  outerRadius: number
  height: number
  spanDegrees: number
  segments: number
  /** Bounded simple closed contour; absent keeps the rectangular section. */
  contour?: AnnularRecipeContourPoint[]
  /** Smooth-shading opt-in used for band faces when regenerating. */
  smoothShading?: boolean
}

/**
 * IDs a recipe owns. `vertexIds`/`faceIds` describe the generated mesh in
 * document order; a change to either set is topology drift. Kept separate
 * from `partId` so later families can own multiple parts.
 */
export interface RecipeOwnership {
  partId: string
  vertexIds: string[]
  faceIds: string[]
}

/** One versioned, opt-in procedural generator record (VUB.4). */
export interface AnnularRecipeRecord {
  kind: 'annular-sector'
  version: typeof ANNULAR_RECIPE_VERSION
  /** Part whose resolved mesh this recipe regenerates. */
  partId: string
  params: AnnularRecipeParams
  ownership: RecipeOwnership
  /** FNV-1a 64-bit hexadecimal digest of the resolved geometry. */
  signature: string
}

/** Section shapes persisted by an editable longitudinal loft recipe. */
export type LongitudinalLoftSectionShape = 'ellipse' | 'superellipse'
/** Parent-local loft axes persisted by a longitudinal loft recipe. */
export type LongitudinalLoftAxis = 'x' | 'y' | 'z'
/** Interpolation modes persisted by a longitudinal loft recipe. */
export type LongitudinalLoftInterpolation =
  | 'linear'
  | 'smooth'
  | 'catmull-rom'
  | 'bezier'

/**
 * One normalized section of a longitudinal loft recipe. Every default is
 * resolved (shape, split upper/lower heights, zero offsets/rotation and
 * exponent 1) so regeneration is deterministic from the archive alone.
 */
export interface LongitudinalLoftSectionParams {
  shape: LongitudinalLoftSectionShape
  width: number
  upperHeight: number
  lowerHeight: number
  offsetX: number
  offsetY: number
  rotationDegrees: number
  exponent: number
}

/** One normalized authored station with optional Bézier control sections. */
export interface LongitudinalLoftStationParams
  extends LongitudinalLoftSectionParams {
  at: number
  out?: LongitudinalLoftSectionParams
  in?: LongitudinalLoftSectionParams
}

/**
 * Declarative longitudinal-loft parameters owned by one recipe: normalized
 * stations (strictly increasing axial positions), ring density, axis,
 * interpolation, per-gap subdivisions, cap flag and side shading opt-in.
 */
export interface LongitudinalLoftRecipeParams {
  stations: LongitudinalLoftStationParams[]
  segments: number
  axis: LongitudinalLoftAxis
  interpolation: LongitudinalLoftInterpolation
  subdivisions: number[]
  caps: boolean
  smoothShading: boolean
}

/** One persisted editable longitudinal loft record. */
export interface LongitudinalLoftRecipeRecord {
  kind: 'longitudinal-loft'
  version: typeof LONGITUDINAL_LOFT_RECIPE_VERSION
  /** Part whose resolved mesh this recipe regenerates. */
  partId: string
  params: LongitudinalLoftRecipeParams
  ownership: RecipeOwnership
  /** FNV-1a 64-bit hexadecimal digest of the resolved geometry. */
  signature: string
}

/** Part-scoped persisted recipe kinds. */
export type PartProceduralRecipeRecord =
  | AnnularRecipeRecord
  | LongitudinalLoftRecipeRecord

/** Sides of one paired control surface binding. */
export type PairedControlSurfaceSide = 'port' | 'starboard'

/** Normalized control net persisted beside a paired surface binding. */
export interface PairedControlSurfaceNetParams {
  points: [number, number, number][][]
  uSegments: number
  vSegments: number
  wrapU: boolean
  wrapV: boolean
  interpolation: 'linear' | 'catmull-rom'
  smoothShading: boolean
  scale: Vec3
  baseColor?: [number, number, number, number]
}

/**
 * Declarative paired-control-surface parameters: the editable hull part,
 * normalized station in [0, 1], hull-local mirror axis, mirrored hull-local
 * offset, hull-local mounting basis, deterministic id prefix and normalized
 * control-surface net used to build the resolved parts.
 */
export interface PairedControlSurfacesRecipeParams {
  hullPartId: string
  station: number
  mirrorAxis: 'x' | 'y' | 'z'
  offset: Vec3
  mountingBasis: Quaternion
  idPrefix: string
  surface: PairedControlSurfaceNetParams
}

/** One owned static attachment group and its resolved mount pose. */
export interface PairedControlSurfaceMountRecord {
  side: PairedControlSurfaceSide
  mountGroupId: string
  surfacePartId: string
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

/** Static root pose plus the two owned mount records. */
export interface PairedControlSurfacesOwnership {
  root: {
    position: Vec3
    rotation: Quaternion
    scale: Vec3
  }
  mounts: PairedControlSurfaceMountRecord[]
}

/** One persisted paired-control-surface assembly record. */
export interface PairedControlSurfacesRecipeRecord {
  kind: 'paired-control-surfaces'
  version: typeof PAIRED_CONTROL_SURFACES_RECIPE_VERSION
  /** Root group containing the two owned static attachment groups. */
  sourceGroupId: string
  params: PairedControlSurfacesRecipeParams
  ownership: PairedControlSurfacesOwnership
  /** FNV-1a 64-bit hexadecimal digest of params and owned poses. */
  signature: string
}

/** Parent-local rotation axes accepted by radial assemblies. */
export type RadialAssemblyAxis = 'x' | 'y' | 'z'

/**
 * One attached spoke template (VUB.5): a centered primitive part inside the
 * source group subtree that every district slot receives a fitted copy of.
 */
export interface RadialAssemblySpokeParams {
  /** Template spoke part id inside the source group subtree. */
  partId: string
  /** Canonical part-local long axis used by fit-between. */
  axis: Vec3
  /** District-local contact offset marking the ring end (default origin). */
  ringOffset: Vec3
  /** Distance pulled in from the hub end along the spoke. */
  hubInset: number
  /** Distance pulled in from the ring end along the spoke. */
  ringInset: number
}

/**
 * Declarative radial-layout parameters owned by one assembly recipe. The
 * source group subtree is repeated around `pivot`/`axis` with the exact
 * `radial-group-array` seam rules; the optional spoke template is fitted
 * between the hub and each district anchor.
 */
export interface RadialAssemblyRecipeParams {
  axis: RadialAssemblyAxis
  pivot: Vec3
  sweepDegrees: number
  count: number
  phaseDegrees: number
  alignRotation: boolean
  includeSource: boolean
  idPrefix: string
  spoke?: RadialAssemblySpokeParams
}

/**
 * One owned node inside a radial slot: source correspondence plus the
 * generated pose captured at the last regeneration. A pose mismatch is
 * authored drift; `mesh`/`appearance` digests gate protected removals.
 */
export interface RadialAssemblySlotNode {
  /** Node id in the source group subtree at generation time. */
  sourceId: string
  /** Owned node id in this slot (root included). */
  nodeId: string
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  /** FNV-1a 64-bit digest of a part's mesh geometry; absent for groups. */
  mesh?: string
  /** FNV-1a 64-bit digest of a part's resolved face appearance. */
  appearance?: string
}

/** Stable slot ownership of one radial district (VUB.5). */
export interface RadialAssemblySlotRecord {
  /** Step number inside the ring; 0 is the included source. */
  step: number
  /** Copy-root group id (the source group for step 0). */
  copyRootId: string
  /** Every owned node of the slot in document order (root included). */
  nodes: RadialAssemblySlotNode[]
}

/** Slot ownership of one persisted radial assembly (VUB.5). */
export interface RadialAssemblyOwnership {
  slots: RadialAssemblySlotRecord[]
}

/** One persisted radial-assembly layout record (VUB.5). */
export interface RadialAssemblyRecipeRecord {
  kind: 'radial-assembly'
  version: typeof RADIAL_ASSEMBLY_RECIPE_VERSION
  /** Source group repeated around the ring. */
  sourceGroupId: string
  params: RadialAssemblyRecipeParams
  ownership: RadialAssemblyOwnership
  /** FNV-1a 64-bit hexadecimal digest of the owned layout. */
  signature: string
}

/**
 * Declarative curved-armor parameters (G4): the saved bindings that
 * attach ordinary editable child parts to editable support parts.
 * The binding record shape is defined by the planner in
 * `procedural/curvedArmorBinding.ts` (imported type-only above); each
 * binding carries its saved face anchor, signed clearance, pinned
 * offset/twist and last generated placement, so a reloaded document
 * reflows identically.
 */
export interface CurvedArmorRecipeParams {
  bindings: CurvedArmorBinding[]
}

/** Support/child ownership of one persisted curved-armor recipe. */
export interface CurvedArmorOwnership {
  /** Distinct support part ids referenced by the bindings, sorted. */
  supportIds: string[]
  /** Owned child part ids, in binding order. */
  childIds: string[]
}

/** One persisted curved-armor binding set (G4). */
export interface CurvedArmorRecipeRecord {
  kind: 'curved-armor'
  version: typeof CURVED_ARMOR_RECIPE_VERSION
  params: CurvedArmorRecipeParams
  ownership: CurvedArmorOwnership
  /** FNV-1a 64-bit hexadecimal digest of the last applied reflow plan. */
  signature: string
}

/** Any persisted recipe record. */
export type ProceduralRecipeRecord =
  | AnnularRecipeRecord
  | CurvedArmorRecipeRecord
  | LongitudinalLoftRecipeRecord
  | PairedControlSurfacesRecipeRecord
  | RadialAssemblyRecipeRecord

function cloneLongitudinalLoftSection(
  section: LongitudinalLoftSectionParams,
): LongitudinalLoftSectionParams {
  return {
    shape: section.shape,
    width: section.width,
    upperHeight: section.upperHeight,
    lowerHeight: section.lowerHeight,
    offsetX: section.offsetX,
    offsetY: section.offsetY,
    rotationDegrees: section.rotationDegrees,
    exponent: section.exponent,
  }
}

/** Deep-copy one longitudinal-loft recipe record. */
function cloneLongitudinalLoftRecipe(
  recipe: LongitudinalLoftRecipeRecord,
): LongitudinalLoftRecipeRecord {
  return {
    kind: 'longitudinal-loft',
    version: recipe.version,
    partId: recipe.partId,
    params: {
      stations: recipe.params.stations.map((station) => ({
        ...cloneLongitudinalLoftSection(station),
        at: station.at,
        ...(station.out === undefined
          ? {}
          : { out: cloneLongitudinalLoftSection(station.out) }),
        ...(station.in === undefined
          ? {}
          : { in: cloneLongitudinalLoftSection(station.in) }),
      })),
      segments: recipe.params.segments,
      axis: recipe.params.axis,
      interpolation: recipe.params.interpolation,
      subdivisions: [...recipe.params.subdivisions],
      caps: recipe.params.caps,
      smoothShading: recipe.params.smoothShading,
    },
    ownership: {
      partId: recipe.ownership.partId,
      vertexIds: [...recipe.ownership.vertexIds],
      faceIds: [...recipe.ownership.faceIds],
    },
    signature: recipe.signature,
  }
}

/** Deep-copy one recipe record (contour and ownership arrays cloned). */
export function cloneProceduralRecipe(
  recipe: ProceduralRecipeRecord,
): ProceduralRecipeRecord {
  if (recipe.kind === 'curved-armor') {
    return cloneCurvedArmorRecipe(recipe)
  }
  if (recipe.kind === 'radial-assembly') {
    return cloneRadialAssemblyRecipe(recipe)
  }
  if (recipe.kind === 'longitudinal-loft') {
    return cloneLongitudinalLoftRecipe(recipe)
  }
  if (recipe.kind === 'paired-control-surfaces') {
    return clonePairedControlSurfacesRecipe(recipe)
  }
  return {
    kind: recipe.kind,
    version: recipe.version,
    partId: recipe.partId,
    params: {
      innerRadius: recipe.params.innerRadius,
      outerRadius: recipe.params.outerRadius,
      height: recipe.params.height,
      spanDegrees: recipe.params.spanDegrees,
      segments: recipe.params.segments,
      ...(recipe.params.contour === undefined
        ? {}
        : {
            contour: recipe.params.contour.map((point) => ({
              radial: point.radial,
              axial: point.axial,
            })),
          }),
      ...(recipe.params.smoothShading === undefined
        ? {}
        : { smoothShading: recipe.params.smoothShading }),
    },
    ownership: {
      partId: recipe.ownership.partId,
      vertexIds: [...recipe.ownership.vertexIds],
      faceIds: [...recipe.ownership.faceIds],
    },
    signature: recipe.signature,
  }
}

/** Deep-copy one paired-control-surface recipe record. */
function clonePairedControlSurfacesRecipe(
  recipe: PairedControlSurfacesRecipeRecord,
): PairedControlSurfacesRecipeRecord {
  const surface = recipe.params.surface
  return {
    kind: 'paired-control-surfaces',
    version: recipe.version,
    sourceGroupId: recipe.sourceGroupId,
    params: {
      hullPartId: recipe.params.hullPartId,
      station: recipe.params.station,
      mirrorAxis: recipe.params.mirrorAxis,
      offset: { ...recipe.params.offset },
      mountingBasis: { ...recipe.params.mountingBasis },
      idPrefix: recipe.params.idPrefix,
      surface: {
        points: surface.points.map((row) =>
          row.map((point) => [point[0], point[1], point[2]] as [number, number, number]),
        ),
        uSegments: surface.uSegments,
        vSegments: surface.vSegments,
        wrapU: surface.wrapU,
        wrapV: surface.wrapV,
        interpolation: surface.interpolation,
        smoothShading: surface.smoothShading,
        scale: { ...surface.scale },
        ...(surface.baseColor === undefined
          ? {}
          : {
              baseColor: [
                surface.baseColor[0],
                surface.baseColor[1],
                surface.baseColor[2],
                surface.baseColor[3],
              ] as [number, number, number, number],
            }),
      },
    },
    ownership: {
      root: {
        position: { ...recipe.ownership.root.position },
        rotation: { ...recipe.ownership.root.rotation },
        scale: { ...recipe.ownership.root.scale },
      },
      mounts: recipe.ownership.mounts.map((mount) => ({
        side: mount.side,
        mountGroupId: mount.mountGroupId,
        surfacePartId: mount.surfacePartId,
        position: { ...mount.position },
        rotation: { ...mount.rotation },
        scale: { ...mount.scale },
      })),
    },
    signature: recipe.signature,
  }
}

/** Deep-copy one radial-assembly recipe record. */
function cloneRadialAssemblyRecipe(
  recipe: RadialAssemblyRecipeRecord,
): RadialAssemblyRecipeRecord {
  const spoke = recipe.params.spoke
  return {
    kind: 'radial-assembly',
    version: recipe.version,
    sourceGroupId: recipe.sourceGroupId,
    params: {
      axis: recipe.params.axis,
      pivot: { ...recipe.params.pivot },
      sweepDegrees: recipe.params.sweepDegrees,
      count: recipe.params.count,
      phaseDegrees: recipe.params.phaseDegrees,
      alignRotation: recipe.params.alignRotation,
      includeSource: recipe.params.includeSource,
      idPrefix: recipe.params.idPrefix,
      ...(spoke === undefined
        ? {}
        : {
            spoke: {
              partId: spoke.partId,
              axis: { ...spoke.axis },
              ringOffset: { ...spoke.ringOffset },
              hubInset: spoke.hubInset,
              ringInset: spoke.ringInset,
            },
          }),
    },
    ownership: {
      slots: recipe.ownership.slots.map((slot) => ({
        step: slot.step,
        copyRootId: slot.copyRootId,
        nodes: slot.nodes.map((node) => ({
          sourceId: node.sourceId,
          nodeId: node.nodeId,
          position: { ...node.position },
          rotation: { ...node.rotation },
          scale: { ...node.scale },
          ...(node.mesh === undefined ? {} : { mesh: node.mesh }),
          ...(node.appearance === undefined ? {} : { appearance: node.appearance }),
        })),
      })),
    },
    signature: recipe.signature,
  }
}

/** Deep-copy one curved-armor binding record (anchor/cylinder/placement cloned). */
function cloneCurvedArmorBinding(binding: CurvedArmorBinding): CurvedArmorBinding {
  const placement = binding.lastGeneratedPlacement
  return {
    ...binding,
    offset: { ...binding.offset },
    childScale: { ...binding.childScale },
    initialTangent: { ...binding.initialTangent },
    anchor: {
      ...binding.anchor,
      vertexIds: [...binding.anchor.vertexIds] as [string, string, string],
      barycentric: [...binding.anchor.barycentric] as [number, number, number],
      initialNormal: { ...binding.anchor.initialNormal },
    },
    ...(binding.cylinder === undefined
      ? {}
      : { cylinder: { ...binding.cylinder, centre: { ...binding.cylinder.centre } } }),
    ...(binding.dependsOnBindingIds === undefined
      ? {}
      : { dependsOnBindingIds: [...binding.dependsOnBindingIds] }),
    ...(placement === undefined
      ? {}
      : {
          lastGeneratedPlacement: {
            ...placement,
            position: { ...placement.position },
            rotation: { ...placement.rotation },
            scale: { ...placement.scale },
            supportPoint: { ...placement.supportPoint },
            worldPoint: { ...placement.worldPoint },
            tangent: { ...placement.tangent },
            normal: { ...placement.normal },
            bitangent: { ...placement.bitangent },
          },
        }),
  }
}

/** Deep-copy one curved-armor recipe record. */
function cloneCurvedArmorRecipe(
  recipe: CurvedArmorRecipeRecord,
): CurvedArmorRecipeRecord {
  return {
    kind: 'curved-armor',
    version: recipe.version,
    params: { bindings: recipe.params.bindings.map(cloneCurvedArmorBinding) },
    ownership: {
      supportIds: [...recipe.ownership.supportIds],
      childIds: [...recipe.ownership.childIds],
    },
    signature: recipe.signature,
  }
}

/** Deep-copy every recipe record. */
export function cloneProceduralRecipes(
  recipes: readonly ProceduralRecipeRecord[],
): ProceduralRecipeRecord[] {
  return recipes.map(cloneProceduralRecipe)
}

/**
 * How a texture image participates in the document.
 *
 * `slot` is the original editor behaviour: the image is a fixed-size paint
 * page divided into face slots. `imported` marks an image that came from an
 * external model and keeps its original dimensions and upper-left UV space.
 * Older documents omit `kind`, which means `slot`.
 */
export type TextureKind = 'slot' | 'imported'

/**
 * Source metadata retained for an imported image. The bytes live in the PNG
 * payload, not in the manifest; these fields describe where the image came
 * from and how it must be sampled.
 */
export interface ImportedImageMetadata {
  /** Source image name, or a generated fallback such as `Image 0`. */
  name: string
  /** Source-relative file URI, or null for embedded data or buffer views. */
  uri: string | null
  /** Source MIME type: `image/png` or `image/jpeg`. */
  mimeType: string
  /** Original source width in pixels; must match the texture width. */
  width: number
  /** Original source height in pixels; must match the texture height. */
  height: number
  /** Imported images use clamp-to-edge sampling and retain upper-left UVs. */
  wrap: 'clamp'
}

/**
 * Optional tangent-space normal layer for one paint page (7t3.1).
 *
 * `png` stores the immutable source PNG bytes verbatim (8-bit RGB or RGBA,
 * canonical OpenGL orientation: green points along +V). Alpha in an RGBA
 * source is disregarded at decode. The decoded dimensions must match the
 * page exactly. `strength` is finite in [0, 4] (default 1) and is applied
 * once in the lighting shader; zero (or `enabled: false`) renders exactly
 * like a page with no layer while the authored bytes are retained.
 */
export interface TexturePngNormalMap {
  kind: 'png'
  enabled: boolean
  /** Finite strength in [0, 4]; omitted strength is never stored. */
  strength: number
  /** Immutable encoded PNG source bytes (8-bit RGB/RGBA). */
  readonly sourceBytes: Uint8Array
  /** Decoded source width in pixels; must match the texture width. */
  width: number
  /** Decoded source height in pixels; must match the texture height. */
  height: number
}

/**
 * Editable grayscale height source for one paint page (7t3.3): lossless
 * single-channel 8-bit PNG (neutral 128), sharing the page UVs/dimensions.
 * Tangent-space normals are derived from it at resolve time; strength is a
 * separate uniform-only multiplier and never rewrites these bytes.
 */
export interface TextureHeightMap {
  kind: 'height'
  enabled: boolean
  /** Finite strength in [0, 4]; applied once in the lighting shader. */
  strength: number
  /** Immutable encoded grayscale PNG bytes (8-bit, one channel). */
  readonly sourceBytes: Uint8Array
  /** Decoded source width in pixels; must match the texture width. */
  width: number
  /** Decoded source height in pixels; must match the texture height. */
  height: number
}

/** Discriminated optional surface layer: imported normals or editable height. */
export type TextureNormalMap = TexturePngNormalMap | TextureHeightMap

/** Minimum normal-map strength (0 renders the flat geometric path). */
export const TEXTURE_NORMAL_MAP_MIN_STRENGTH = 0
/** Maximum normal-map strength. */
export const TEXTURE_NORMAL_MAP_MAX_STRENGTH = 4
/** Default normal-map strength for a newly assigned layer. */
export const TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH = 1

/** PNG file signature every normal-map source must start with. */
export const PNG_SIGNATURE: readonly number[] = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]

/** Whether bytes start with the PNG signature. */
export function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) {
    return false
  }
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

/** Deep-copy one normal-map layer (bytes copied; metadata verbatim). */
export function cloneTextureNormalMap(
  normalMap: TextureNormalMap,
): TextureNormalMap {
  return {
    kind: normalMap.kind,
    enabled: normalMap.enabled,
    strength: normalMap.strength,
    sourceBytes: normalMap.sourceBytes.slice(),
    width: normalMap.width,
    height: normalMap.height,
  }
}

/** Effective normal layer of a texture, or null when absent/disabled/zero. */
export function effectiveTextureNormalMap(texture: {
  normalMap?: TextureNormalMap
}): TextureNormalMap | null {
  const normalMap = texture.normalMap
  if (
    normalMap === undefined ||
    normalMap.enabled !== true ||
    !(normalMap.strength > 0)
  ) {
    return null
  }
  return normalMap
}

export interface TextureRecord {
  id: string
  /** Part that owns this texture; faces on other parts may still reference it. */
  ownerPartId: string
  width: number
  height: number
  /**
   * RGBA bytes in row-major order, `width * height * 4` long. Treat the buffer
   * as immutable once committed; commit a replacement buffer for edits.
   */
  readonly pixels: Uint8Array
  /** Omitted means `slot` for documents written before imported images. */
  kind?: TextureKind
  /** Explicit source metadata required when `kind` is `imported`. */
  source?: ImportedImageMetadata
  /**
   * Named paint-layout regions + lock (lowpoly-modler-1fa.5, archive
   * format version 10). Omitted means no named layout. Regions may
   * overlap; a locked layout forbids geometry/UV/dimension changes to
   * this texture through the shared layout guard (pixel edits stay
   * allowed). See {@link sheetLayoutDigest} and
   * {@link findLayoutViolations}.
   */
  layout?: TextureLayout
  /**
   * Optional tangent-space normal layer sharing this page's UVs and
   * dimensions (7t3.1, archive format version 26). Absent means the
   * plain legacy path: no allocation, no warning, no dirty state.
   */
  normalMap?: TextureNormalMap
}

/** One named integer pixel rectangle inside a texture's paint layout. */
export interface SheetRegionRect {
  /** Unique nonblank region name within the layout (at most 120 chars). */
  name: string
  /** Left pixel column, >= 0. */
  x: number
  /** Top pixel row, >= 0. */
  y: number
  /** Width in pixels, >= 1; x + width stays inside the texture. */
  width: number
  /** Height in pixels, >= 1; y + height stays inside the texture. */
  height: number
}

/** Named regions plus lock flag protecting one texture's paint layout. */
export interface TextureLayout {
  /** At most 64 regions; names unique. Overlaps are allowed. */
  regions: SheetRegionRect[]
  /** When true, geometry/UV/dimension changes reject via the layout guard. */
  locked: boolean
}

/** Maximum regions in one texture layout. */
export const MAX_SHEET_LAYOUT_REGIONS = 64

/** Whether a texture uses imported-image semantics instead of a paint slot. */
export function isImportedTexture(texture: {
  kind?: TextureKind
}): boolean {
  return texture.kind === 'imported'
}

/**
 * Stable digest of one texture's paint-layout geometry: dimensions,
 * every referencing face in document order ({partId, faceId, uvs}),
 * and the layout regions in order. The `locked` flag and the pixel
 * bytes are deliberately excluded — repainting texels (or flipping
 * the lock alone) never drifts the digest, while adding/removing a
 * referencing face, moving any UV, resizing the texture, or editing
 * regions does. Returns null when the texture does not exist.
 * FNV-1a 64-bit over canonical JSON; an integrity/drift fingerprint,
 * not a security hash. Pixels are never read.
 */
export function sheetLayoutDigest(
  document: ProjectDocument,
  textureId: string,
): string | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    return null
  }
  const faces: Array<{
    partId: string
    faceId: string
    uvs: Array<{ u: number; v: number }>
  }> = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId) {
        continue
      }
      faces.push({
        partId: part.id,
        faceId: face.id,
        uvs: face.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
      })
    }
  }
  const canonical = JSON.stringify({
    width: texture.width,
    height: texture.height,
    faces,
    regions: texture.layout?.regions ?? [],
  })
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= BigInt(canonical.charCodeAt(index))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

/** One locked-layout violation found by {@link findLayoutViolations}. */
export interface LayoutViolation {
  textureId: string
  reason: string
}

function layoutRegionsEqual(
  left: readonly SheetRegionRect[] | undefined,
  right: readonly SheetRegionRect[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right
  }
  return (
    left.length === right.length &&
    left.every(
      (region, index) =>
        region.name === right[index].name &&
        region.x === right[index].x &&
        region.y === right[index].y &&
        region.width === right[index].width &&
        region.height === right[index].height,
    )
  )
}

/**
 * Shared before/after guard for locked paint layouts (GUI session
 * commits and the MCP planner both use it). For every texture whose
 * layout was locked in `before`, `after` must keep the texture with
 * the same dimensions, the same layout (regions + lock flag), and the
 * same {@link sheetLayoutDigest}; pixel-only changes always pass.
 * Textures in `authorizedUnlockTextureIds` (a planner-authorized pure
 * unlock: same regions, lock cleared) skip the lock equality but must
 * still keep dimensions, regions, and digest. Undo/redo are exempt by
 * design — trusted history states never pass through here.
 */
export function findLayoutViolations(
  before: ProjectDocument,
  after: ProjectDocument,
  authorizedUnlockTextureIds?: ReadonlySet<string>,
): LayoutViolation[] {
  const violations: LayoutViolation[] = []
  for (const texture of before.textures) {
    if (texture.layout?.locked !== true) {
      continue
    }
    const current = after.textures.find(
      (candidate) => candidate.id === texture.id,
    )
    if (current === undefined) {
      violations.push({
        textureId: texture.id,
        reason: `locked texture "${texture.id}" was deleted`,
      })
      continue
    }
    if (current.width !== texture.width || current.height !== texture.height) {
      violations.push({
        textureId: texture.id,
        reason: `locked texture "${texture.id}" changed dimensions`,
      })
      continue
    }
    if (!layoutRegionsEqual(texture.layout.regions, current.layout?.regions)) {
      violations.push({
        textureId: texture.id,
        reason: `locked texture "${texture.id}" changed layout regions`,
      })
      continue
    }
    if (authorizedUnlockTextureIds?.has(texture.id)) {
      // Authorized: identical re-lock (still locked, regions already
      // proven equal) or a pure unlock (lock cleared) both pass here;
      // the digest check below still applies to both.
    } else if (current.layout?.locked !== true) {
      violations.push({
        textureId: texture.id,
        reason: `locked texture "${texture.id}" was unlocked or cleared`,
      })
      continue
    }
    if (sheetLayoutDigest(before, texture.id) !== sheetLayoutDigest(after, texture.id)) {
      violations.push({
        textureId: texture.id,
        reason: `locked texture "${texture.id}" changed face or UV layout`,
      })
    }
  }
  return violations
}

/** Dimensions of one project-wide shared paint page. */
export interface TexturePageSize {
  width: number
  height: number
}

/** Default shared paint page size, matching the original design spec. */
export const DEFAULT_TEXTURE_PAGE_SIZE: TexturePageSize = {
  width: 256,
  height: 265,
}

/**
 * One named saved camera (R06): an explicit pose with optional lens,
 * validated with the same rules as the fixed-camera render request
 * (position != target, up non-parallel when present, perspective-only
 * fovDegrees, orthographic-only orthoHeight). Omitted `projection`
 * derives from the lens fields; records store supplied fields verbatim.
 */
export interface NamedCameraRecord {
  id: string
  name: string
  position: Vec3
  target: Vec3
  up?: Vec3
  projection?: 'perspective' | 'orthographic'
  /** Perspective only: vertical FOV, finite and >0 and <180. */
  fovDegrees?: number
  /** Orthographic only: frustum height in world units, finite and >0. */
  orthoHeight?: number
  /**
   * Authored lock (FL8.4): when true, replacing, removing or changing shot
   * parameters rejects until the record is explicitly unlocked. Absent means
   * unlocked; legacy records stay byte-identical.
   */
  locked?: boolean
  /**
   * Normalized framing shift in full frame widths (x) and heights (y),
   * positive moving the subject right/up. Absent or zero is unshifted.
   */
  shift?: CameraFramingShift
  /** Manual near clip plane, paired with far: finite and 0 < near < far. */
  near?: number
  /** Manual far clip plane, paired with near: finite and > near. */
  far?: number
  /**
   * Optional node binding (FL8.11): the camera may ride an existing part or
   * group and/or aim at an existing part or group without adding camera nodes
   * to the model hierarchy. Absent keeps the standalone world-space pose.
   */
  binding?: CameraBindingRecord
}

/** Space declared for a camera node binding offset. */
export type CameraBindingSpace = 'local' | 'world'

/**
 * One node reference with a separate offset in its declared space.
 * `local` transforms the offset point by the node's full world matrix
 * (including pivot, rotation and scale); `world` adds the offset in world axes
 * to the node origin. Orientation uses the node's orthonormal rotation only.
 */
export interface CameraNodeBinding {
  /** Existing part or group id in the same project document. */
  nodeId: string
  /** Finite offset vector in the declared space. */
  offset: Vec3
  /** Declared offset space; local or world. */
  space: CameraBindingSpace
}

/**
 * Camera node bindings (FL8.11). Attachment (ride) supplies the transformed
 * eye point and, without aim, orthonormal orientation (plus optional local
 * rotationOffset). Aim supplies the transformed target point; orientation aims
 * at it with an authored twist about the view direction (rollDegrees) plus
 * the pose's own authored roll. Both may be present simultaneously.
 */
export interface CameraBindingRecord {
  attachment?: CameraNodeBinding
  aim?: CameraNodeBinding
  /** Local orientation relative to the attachment's orthonormal rotation. */
  rotationOffset?: Quaternion
  /** Authored twist about the view direction in degrees; finite, default 0. */
  rollDegrees?: number
}

/** Normalized in-frame shift measured in full frame widths and heights. */
export interface CameraFramingShift {
  x: number
  y: number
}

/**
 * Project presentation defaults (R12): saved background, dither and
 * antialias preferences resolved under explicit per-render overrides
 * and above legacy defaults (transparent, dithered, antialiased).
 * Each field is independently optional; absence means legacy default.
 */
/** Ambient light record in project presentation (M08). */
export interface AmbientPresentationLight {
  /** sRGB colour [r,g,b] integers 0-255. */
  color: readonly [number, number, number]
  /** Nonnegative finite intensity multiplier. */
  intensity: number
}

/** Maximum point lights in project presentation (M09). */
export const MAX_POINT_LIGHTS = 8

/** One world-space point light record in project presentation (M09). */
export interface PointLightRecord {
  /** Stable light id, unique within the presentation list. */
  id: string
  /** sRGB colour [r,g,b] integers 0-255. */
  color: readonly [number, number, number]
  /** World-space light position. */
  position: Vec3
  /** Nonnegative finite intensity multiplier. */
  intensity: number
  /** Finite positive cutoff distance; influence falls linearly to 0 at range. */
  range: number
}

/** Directional light record in project presentation (M08). */
export interface DirectionalPresentationLight {
  /** sRGB colour [r,g,b] integers 0-255. */
  color: readonly [number, number, number]
  /** Nonnegative finite intensity multiplier. */
  intensity: number
  /** World-space direction the light travels along; finite and nonzero (normalized at resolve). */
  direction: Vec3
}

/**
 * Complete authored grain (flat-dither) profile (P02). Absent on a
 * presentation means the legacy UV-space grain path, even when
 * `ditheredLighting` is enabled. Ranges: `cellPx` finite in [1, 6],
 * `strength` finite in [0, 1], `bands` an integer in [2, 16].
 */
export interface GrainRecord {
  /** Grain cell size in logical pixels, finite and in [1, 6]. */
  cellPx: number
  /** Bayer strength in [0, 1]; 0 gives hard deterministic bands. */
  strength: number
  /** Quantized diffuse band count, an integer in [2, 16]. */
  bands: number
}

/** Short alias for {@link GrainRecord} (design P). */
export type Grain = GrainRecord

/**
 * Authored cinematic tone record (R05 wiring, lowpoly-modler-5pss.3.13;
 * library semantics in `src/viewport/cinematicTone.ts`). Absent on a
 * presentation means the legacy shading path exactly; present (and not
 * `enabled: false`) activates the opt-in tone curve + ordered band
 * quantization on the linearly accumulated irradiance. Every field is
 * optional and falls back to the library defaults at resolve time;
 * ranges here are the same domains `resolveCinematicTone` clamps to,
 * enforced strictly at document/manifest validation. The shape is
 * structurally identical to the viewport `CinematicToneRecord` so the
 * persisted record passes straight into `resolveLightingRig` — this
 * document-side copy keeps `document.ts` renderer-independent (the
 * viewport module owns the GLSL/CPU math, this module owns the
 * persisted shape). Requires formatVersion 37.
 */
export interface CinematicToneRecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  enabled?: boolean
  /** Input black point in toned units, finite in [0, 0.999]. */
  blackPoint?: number
  /** Output lifted floor for zero irradiance, finite in [0, 1]. */
  shadowFloor?: number
  /** Midtone exposure multiplier applied before the shoulder, finite in [0, 32]. */
  exposure?: number
  /** Highlight shoulder strength, finite in [0, 1]. */
  shoulder?: number
  /** Quantization band count including the top band, integer in [2, 32]. */
  bands?: number
  /** Ordered-threshold strength, finite in [0, 1]. */
  strength?: number
  /** Screen-anchor cell size in logical pixels, finite in [1, 16]. */
  cellPx?: number
  /** Rest-anchor cell size in world meters, finite in (0, 10]. */
  restCellSize?: number
  /** Cell anchoring; absent = `'rest'`. */
  anchor?: 'rest' | 'screen'
  /** Local-light coupling; absent = `'independent'`. */
  localCoupling?: 'independent' | 'legacy'
}

/** Deep-copy one cinematic tone record (present fields only, canonical order). */
export function cloneCinematicToneRecord(
  record: CinematicToneRecord,
): CinematicToneRecord {
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.blackPoint === undefined ? {} : { blackPoint: record.blackPoint }),
    ...(record.shadowFloor === undefined ? {} : { shadowFloor: record.shadowFloor }),
    ...(record.exposure === undefined ? {} : { exposure: record.exposure }),
    ...(record.shoulder === undefined ? {} : { shoulder: record.shoulder }),
    ...(record.bands === undefined ? {} : { bands: record.bands }),
    ...(record.strength === undefined ? {} : { strength: record.strength }),
    ...(record.cellPx === undefined ? {} : { cellPx: record.cellPx }),
    ...(record.restCellSize === undefined
      ? {}
      : { restCellSize: record.restCellSize }),
    ...(record.anchor === undefined ? {} : { anchor: record.anchor }),
    ...(record.localCoupling === undefined
      ? {}
      : { localCoupling: record.localCoupling }),
  }
}

function cinematicToneEqual(
  a: CinematicToneRecord | undefined,
  b: CinematicToneRecord | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.enabled === b.enabled &&
    a.blackPoint === b.blackPoint &&
    a.shadowFloor === b.shadowFloor &&
    a.exposure === b.exposure &&
    a.shoulder === b.shoulder &&
    a.bands === b.bands &&
    a.strength === b.strength &&
    a.cellPx === b.cellPx &&
    a.restCellSize === b.restCellSize &&
    a.anchor === b.anchor &&
    a.localCoupling === b.localCoupling
  )
}

/**
 * Authored ordered-fog record (R06 wiring, lowpoly-modler-5pss.3.17;
 * library semantics in `src/viewport/orderedFog.ts`). Absent on a
 * presentation means the legacy shading path exactly; present (and
 * not `enabled: false`) activates deterministic dithered distance +
 * height fog after the cinematic branch. Every field is optional and
 * falls back to the library defaults at resolve time; ranges here are
 * the same domains `resolveOrderedFog` clamps to, enforced strictly
 * at document/manifest validation. The shape is structurally
 * identical to the viewport `OrderedFogRecord` so the persisted record
 * passes straight into `resolveLightingRig` — this document-side copy
 * keeps `document.ts` renderer-independent. Requires formatVersion 39.
 * Coupled pair: authored `farDistance < clearDistance` (both present)
 * rejects strictly at `presentation.orderedFog.farDistance`; the
 * resolver clamp covers lane-sampled crossings instead.
 */
export interface OrderedFogRecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  enabled?: boolean
  /** Constant density in 1/meters, finite in [0, 4]; default 0.04. */
  density?: number
  /** Height-layer density at/below the reference height, 1/meters, finite in [0, 4]; default 0. */
  heightDensity?: number
  /** Fog starts after this ray distance in meters, finite in [0, 1e6]; default 0. */
  clearDistance?: number
  /** Saturation distance in meters, finite in [0, 1e6]; absent = unbounded. Must be >= `clearDistance` when both are present. */
  farDistance?: number
  /** Empty-depth (sky) evaluation distance in meters, finite in (0, 1e6]; default far, else 100. */
  skyDistance?: number
  /** Ordered coverage levels including 0 and 1, integer in [2, 32]; default 4. */
  levels?: number
  /** Continuous↔ordered mix, finite in [0, 1]; default 0.9. */
  orderedStrength?: number
  /** Screen-anchor cell size in logical pixels, finite in [1, 16]; default 2. */
  cellPx?: number
  /** World-anchor cell size in meters, finite in (0, 10]; default 1/64. */
  worldCellSize?: number
  /** Cell anchoring; absent = `'screen'`. */
  anchor?: 'screen' | 'world'
  /** Fog tint as sRGB bytes [r,g,b] each an integer in [0, 255]; default neutral grey 128. */
  tint?: readonly [number, number, number]
  /** Inscattering multiplier on the tint, finite in [0, 4]; default 1. */
  scattering?: number
  /** Height-layer reference height in meters, finite in [-1e6, 1e6]; default 0. */
  referenceHeight?: number
  /** Height-layer exponential scale in meters, finite in (0, 1000]; default 5. */
  heightScale?: number
  /** Cell-plane drift in plane units/second, finite in [-100, 100]; default 0. */
  driftX?: number
  /** Cell-plane drift Y in plane units/second, finite in [-100, 100]; default 0. */
  driftY?: number
  /** Surface alpha policy; absent = `'preserve'`. */
  alphaPolicy?: 'preserve' | 'coverage'
  /** Empty-depth policy; absent = `'clear'`. */
  backgroundPolicy?: 'clear' | 'sky'
}

/** Deep-copy one ordered-fog record (present fields only, canonical order). */
export function cloneOrderedFogRecord(
  record: OrderedFogRecord,
): OrderedFogRecord {
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.density === undefined ? {} : { density: record.density }),
    ...(record.heightDensity === undefined
      ? {}
      : { heightDensity: record.heightDensity }),
    ...(record.clearDistance === undefined
      ? {}
      : { clearDistance: record.clearDistance }),
    ...(record.farDistance === undefined
      ? {}
      : { farDistance: record.farDistance }),
    ...(record.skyDistance === undefined
      ? {}
      : { skyDistance: record.skyDistance }),
    ...(record.levels === undefined ? {} : { levels: record.levels }),
    ...(record.orderedStrength === undefined
      ? {}
      : { orderedStrength: record.orderedStrength }),
    ...(record.cellPx === undefined ? {} : { cellPx: record.cellPx }),
    ...(record.worldCellSize === undefined
      ? {}
      : { worldCellSize: record.worldCellSize }),
    ...(record.anchor === undefined ? {} : { anchor: record.anchor }),
    ...(record.tint === undefined
      ? {}
      : { tint: [...record.tint] as [number, number, number] }),
    ...(record.scattering === undefined
      ? {}
      : { scattering: record.scattering }),
    ...(record.referenceHeight === undefined
      ? {}
      : { referenceHeight: record.referenceHeight }),
    ...(record.heightScale === undefined
      ? {}
      : { heightScale: record.heightScale }),
    ...(record.driftX === undefined ? {} : { driftX: record.driftX }),
    ...(record.driftY === undefined ? {} : { driftY: record.driftY }),
    ...(record.alphaPolicy === undefined
      ? {}
      : { alphaPolicy: record.alphaPolicy }),
    ...(record.backgroundPolicy === undefined
      ? {}
      : { backgroundPolicy: record.backgroundPolicy }),
  }
}

function orderedFogEqual(
  a: OrderedFogRecord | undefined,
  b: OrderedFogRecord | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.enabled === b.enabled &&
    a.density === b.density &&
    a.heightDensity === b.heightDensity &&
    a.clearDistance === b.clearDistance &&
    a.farDistance === b.farDistance &&
    a.skyDistance === b.skyDistance &&
    a.levels === b.levels &&
    a.orderedStrength === b.orderedStrength &&
    a.cellPx === b.cellPx &&
    a.worldCellSize === b.worldCellSize &&
    a.anchor === b.anchor &&
    ((a.tint === undefined && b.tint === undefined) ||
      (a.tint !== undefined &&
        b.tint !== undefined &&
        a.tint[0] === b.tint[0] &&
        a.tint[1] === b.tint[1] &&
        a.tint[2] === b.tint[2])) &&
    a.scattering === b.scattering &&
    a.referenceHeight === b.referenceHeight &&
    a.heightScale === b.heightScale &&
    a.driftX === b.driftX &&
    a.driftY === b.driftY &&
    a.alphaPolicy === b.alphaPolicy &&
    a.backgroundPolicy === b.backgroundPolicy
  )
}

/**
 * Maximum accepted local fog volumes (R07 budget; mirrors the viewport
 * ceiling in `src/viewport/localFogVolumes.ts`). Authored documents are
 * bounded strictly at validation; the resolver keeps its own drop-and-
 * report guard for lane-sampled configs.
 */
export const MAX_LOCAL_FOG_VOLUMES = 4

/**
 * Authored local fog bank / spotlight shaft record (R07 wiring,
 * lowpoly-modler-5pss.3.20; library semantics in
 * `src/viewport/localFogVolumes.ts`). Absent on a presentation (or the
 * config absent/disabled, or no volume accepted) means the legacy/R06
 * shading path exactly; present volumes activate bounded (≤4) marched
 * or analytic depth-clipped banks, and a cone volume bound to an
 * evaluated spot (`lightId`) is a shaft whose apex/axis/range/angles
 * follow the shared evaluated rig. Every field except `id`/`kind` is
 * optional and falls back per-field at resolve time; ranges here are
 * the same domains `resolveLocalFogPlan` clamps to, enforced strictly
 * at document/manifest validation at
 * `presentation.localFogVolumes[.volumes[i]].<field>`. The shape is
 * structurally identical to the viewport `LocalFogVolumeRecord` so the
 * persisted record passes straight into `resolveLightingRig` — this
 * document-side copy keeps `document.ts` renderer-independent.
 * Requires formatVersion 40. Geometry coupling: a box requires
 * `center` + `halfExtents`, a sphere `center` + `radius`, and a
 * standalone cone (no `lightId`) `apex` (or `center` alias) +
 * `direction` + `range`; a shaft cone may omit apex/direction/range
 * (they inherit the bound lamp; an authored `range` truncates).
 */
export interface LocalFogVolumeRecord {
  /** Unique non-empty volume id (lane target for `vfx` local-fog lanes). */
  id: string
  /** Volume kind: oriented box, sphere, or cone (standalone or lamp shaft). */
  kind: 'box' | 'sphere' | 'cone'
  /** Absent/`true` = active when listed; `false` drops with a report entry. */
  enabled?: boolean
  /** Peak extinction density in 1/meters, finite in [0, 4]; default 0.08. */
  density?: number
  /** Boundary taper fraction, finite in [0, 1]; default 0.25. 0 = hard edge. */
  softness?: number
  /** Inscatter tint as sRGB bytes [r,g,b] each an integer in [0, 255]; default neutral grey (lamp colour for shafts). */
  tint?: readonly [number, number, number]
  /** Inscatter multiplier on the tint, finite in [0, 4]; default 1. */
  scattering?: number
  /** World noise feature size in meters, finite in (0, 100]; default 1.5. */
  noiseScale?: number
  /** Noise modulation depth, finite in [0, 1]; default 0.35. 0 = uniform density. */
  noiseAmount?: number
  /** World-anchored noise drift in meters/second, finite in [-100, 100]; default 0. */
  driftX?: number
  driftY?: number
  driftZ?: number
  /** Box/sphere centre in meters; cone apex alias. */
  center?: Vec3
  /** Box half-extents in meters, each finite and > 0. */
  halfExtents?: Vec3
  /** Box orientation quaternion XYZW (nonzero finite); absent = world axes. */
  rotation?: Quaternion
  /** Sphere radius in meters, finite in (0, 1000000]. */
  radius?: number
  /** Cone apex in meters (canonical cone origin; `center` is an alias). */
  apex?: Vec3
  /** Cone axis (finite nonzero vector; normalised at resolve). */
  direction?: Vec3
  /** Standalone cone outer half-angle in degrees, finite in [0, 90); default 25. Ignored for shafts (lamp angle). */
  outerAngleDegrees?: number
  /** Cone length in meters, finite in (0, 1000000]; for shafts, an optional truncation below the lamp range. */
  range?: number
  /** Evaluated spot id this volume binds to (shaft / lamp-lit bank); absent/null = unlit bank. When present it must name an evaluated spot at resolve time. */
  lightId?: string | null
}

/**
 * Authored local-fog config (R07 wiring): the presentation-adjacent
 * record persisted as `presentation.localFogVolumes`, following the
 * R06 `orderedFog` pattern. When the config is present, `volumes`
 * must hold 1..{@link MAX_LOCAL_FOG_VOLUMES} records with unique
 * non-empty ids (strict validation; resolve-time budget enforcement
 * stays as the lane-side guard). Absent config (or `enabled: false`,
 * or no accepted volumes) resolves to no plan — the legacy path.
 * Requires formatVersion 40.
 */
export interface LocalFogVolumesConfig {
  /** Absent/`true` = active when the config is present; `false` = off. */
  enabled?: boolean
  /** Authored banks/shafts in authored order; 1..4 when the config is present. */
  volumes?: LocalFogVolumeRecord[]
  /** Marched steps per ray, integer in [0, 8]; default 8. 0 = analytic only. */
  maxSamplesPerRay?: number
  /** Integration tier; absent = `'marched'`. */
  tier?: 'marched' | 'analytic'
  /** Ordered coverage levels (when no R06 record supplies them), integer in [2, 32]; default 4. */
  levels?: number
  /** Continuous↔ordered mix (when no R06 record supplies it), finite in [0, 1]; default 0.9. */
  orderedStrength?: number
}

/** Deep-copy one local fog volume record (present fields only, canonical order). */
export function cloneLocalFogVolumeRecord(
  record: LocalFogVolumeRecord,
): LocalFogVolumeRecord {
  return {
    id: record.id,
    kind: record.kind,
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.density === undefined ? {} : { density: record.density }),
    ...(record.softness === undefined ? {} : { softness: record.softness }),
    ...(record.tint === undefined
      ? {}
      : { tint: [...record.tint] as [number, number, number] }),
    ...(record.scattering === undefined ? {} : { scattering: record.scattering }),
    ...(record.noiseScale === undefined ? {} : { noiseScale: record.noiseScale }),
    ...(record.noiseAmount === undefined ? {} : { noiseAmount: record.noiseAmount }),
    ...(record.driftX === undefined ? {} : { driftX: record.driftX }),
    ...(record.driftY === undefined ? {} : { driftY: record.driftY }),
    ...(record.driftZ === undefined ? {} : { driftZ: record.driftZ }),
    ...(record.center === undefined ? {} : { center: { ...record.center } }),
    ...(record.halfExtents === undefined
      ? {}
      : { halfExtents: { ...record.halfExtents } }),
    ...(record.rotation === undefined ? {} : { rotation: { ...record.rotation } }),
    ...(record.radius === undefined ? {} : { radius: record.radius }),
    ...(record.apex === undefined ? {} : { apex: { ...record.apex } }),
    ...(record.direction === undefined ? {} : { direction: { ...record.direction } }),
    ...(record.outerAngleDegrees === undefined
      ? {}
      : { outerAngleDegrees: record.outerAngleDegrees }),
    ...(record.range === undefined ? {} : { range: record.range }),
    ...(record.lightId === undefined ? {} : { lightId: record.lightId }),
  }
}

/** Deep-copy a whole local-fog config (volumes cloned; caller arrays never aliased). */
export function cloneLocalFogVolumesConfig(
  config: LocalFogVolumesConfig,
): LocalFogVolumesConfig {
  return {
    ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
    ...(config.volumes === undefined
      ? {}
      : { volumes: config.volumes.map(cloneLocalFogVolumeRecord) }),
    ...(config.maxSamplesPerRay === undefined
      ? {}
      : { maxSamplesPerRay: config.maxSamplesPerRay }),
    ...(config.tier === undefined ? {} : { tier: config.tier }),
    ...(config.levels === undefined ? {} : { levels: config.levels }),
    ...(config.orderedStrength === undefined
      ? {}
      : { orderedStrength: config.orderedStrength }),
  }
}

function vec3RecordEqual(
  a: Vec3 | undefined,
  b: Vec3 | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.x === b.x && a.y === b.y && a.z === b.z
}

function localFogVolumeEqual(
  a: LocalFogVolumeRecord,
  b: LocalFogVolumeRecord,
): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.enabled === b.enabled &&
    a.density === b.density &&
    a.softness === b.softness &&
    ((a.tint === undefined && b.tint === undefined) ||
      (a.tint !== undefined &&
        b.tint !== undefined &&
        a.tint[0] === b.tint[0] &&
        a.tint[1] === b.tint[1] &&
        a.tint[2] === b.tint[2])) &&
    a.scattering === b.scattering &&
    a.noiseScale === b.noiseScale &&
    a.noiseAmount === b.noiseAmount &&
    a.driftX === b.driftX &&
    a.driftY === b.driftY &&
    a.driftZ === b.driftZ &&
    vec3RecordEqual(a.center, b.center) &&
    vec3RecordEqual(a.halfExtents, b.halfExtents) &&
    ((a.rotation === undefined && b.rotation === undefined) ||
      (a.rotation !== undefined &&
        b.rotation !== undefined &&
        a.rotation.x === b.rotation.x &&
        a.rotation.y === b.rotation.y &&
        a.rotation.z === b.rotation.z &&
        a.rotation.w === b.rotation.w)) &&
    a.radius === b.radius &&
    vec3RecordEqual(a.apex, b.apex) &&
    vec3RecordEqual(a.direction, b.direction) &&
    a.outerAngleDegrees === b.outerAngleDegrees &&
    a.range === b.range &&
    a.lightId === b.lightId
  )
}

function localFogVolumesEqual(
  a: LocalFogVolumesConfig | undefined,
  b: LocalFogVolumesConfig | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.enabled === b.enabled &&
    ((a.volumes === undefined && b.volumes === undefined) ||
      (a.volumes !== undefined &&
        b.volumes !== undefined &&
        a.volumes.length === b.volumes.length &&
        a.volumes.every((volume, index) =>
          localFogVolumeEqual(volume, b.volumes![index]!),
        ))) &&
    a.maxSamplesPerRay === b.maxSamplesPerRay &&
    a.tier === b.tier &&
    a.levels === b.levels &&
    a.orderedStrength === b.orderedStrength
  )
}

/**
 * Maximum accepted seeded-particle emitters (R10 wiring budget;
 * mirrors the bounded-population discipline of
 * `src/viewport/seededParticles.ts`, whose live-particle ceiling is
 * 1024). Authored documents are bounded strictly at validation; the
 * resolver keeps its own drop-and-report guard for lane-sampled
 * configs. Decision (3.22): 32 authored emitters — well above any
 * preset scene's needs, far below an unbounded authored list.
 */
export const MAX_SEEDED_PARTICLE_EMITTERS = 32

export type SeededParticlePresetKind = 'dust' | 'exhaust' | 'haze'
export type SeededParticleShape = 'point' | 'sphere' | 'box'

/**
 * Authored seeded-particle emitter record (R10 wiring,
 * lowpoly-modler-5pss.3.22; library semantics in
 * `src/viewport/seededParticles.ts`). Structurally identical to the
 * viewport `SeededParticleEmitterRecord` so the persisted record
 * passes straight into `resolveSeededParticlePlan` — this
 * document-side copy keeps `document.ts` renderer-independent.
 * Every field except `id` is optional and falls back per-field to the
 * named preset (or the custom defaults) at resolve time. Ranges here
 * are the same domains `resolveSeededParticlePlan` clamps to,
 * enforced strictly at document/manifest validation at
 * `presentation.seededParticles[.emitters[i]].<field>`.
 * Requires formatVersion 41.
 */
export interface SeededParticleEmitterRecord {
  /** Unique non-empty emitter id (lane target for `vfx` seeded-particle lanes). */
  id: string
  preset?: SeededParticlePresetKind
  /** Absent/`true` = active when listed; `false` drops with a report entry. */
  enabled?: boolean
  /** Parent node id for pose-at-birth evaluation; absent/null = world-fixed. */
  parentId?: string | null
  /** Emitter-local origin offset in meters; default origin. */
  position?: Vec3
  /** Emitter-local orientation quaternion XYZW; absent = identity. */
  rotation?: Quaternion
  /** Spawn volume shape; default `'point'`. */
  shape?: SeededParticleShape
  /** Sphere spawn radius in meters, finite in (0, 1000000]; default 0.5. */
  radius?: number
  /** Box spawn half-extents in meters, each finite and > 0; default 0.5³. */
  halfExtents?: Vec3
  /** Births per second, finite in [0, 256]; 0 = emitter cutoff. */
  spawnRate?: number
  /** Base particle lifetime in seconds, finite in [0, 30]; 0 = cutoff. */
  lifetimeSeconds?: number
  /** Per-particle lifetime jitter fraction, finite in [0, 0.9]; default 0.35. */
  lifetimeJitter?: number
  /** Spawn velocity in emitter-local m/s, each component finite in [-1000, 1000]. */
  velocity?: Vec3
  /** Random spawn-velocity jitter magnitude in m/s, finite in [0, 100]; default 0.1. */
  velocityJitter?: number
  /** Exponential drag coefficient in 1/s, finite in [0, 20]; default 0.5. */
  drag?: number
  /** Constant world acceleration in m/s², each component finite in [-1000, 1000]. */
  acceleration?: Vec3
  /** Birth/wobble drift amplitude in meters, finite in [0, 10]; default 0. */
  wobbleAmplitude?: number
  /** Wobble frequency in radians/second, finite in [0, 20]; default 1. */
  wobbleFrequency?: number
  /** Sprite diameter at birth in meters, finite in (0, 100]. */
  startSize?: number
  /** Sprite diameter at end of life in meters, finite in (0, 100]. */
  endSize?: number
  /** Per-particle size jitter fraction, finite in [0, 1]; default 0.4. */
  sizeJitter?: number
  /** Peak sprite alpha, finite in [0, 1]. */
  peakAlpha?: number
  /** Alpha fade-in as a fraction of lifetime, finite in [0, 0.9]; default 0.15. */
  alphaFadeIn?: number
  /** Alpha fade-out as a fraction of lifetime, finite in [0, 0.9]; default 0.25. */
  alphaFadeOut?: number
  /** Sprite tint as sRGB bytes [r,g,b] each an integer in [0, 255]; default neutral grey. */
  tint?: readonly [number, number, number]
  /** Colour multiplier (emissive haze puffs exceed 1), finite in [0, 8]; default 1. */
  emissiveIntensity?: number
  /** Soft-intersection band in meters, finite in [0, 10]; default 0.25. 0 = hard. */
  softDistance?: number
  /** Camera near-fade distance in meters, finite in [0, 100]; default 0 (off). */
  nearFadeDistance?: number
  /** Deterministic uint32 seed for every draw of this emitter; default 1. */
  seed?: number
  /** Timeline seconds of birth index 0, finite in [-1000000, 1000000]; default 0. */
  startTimeSeconds?: number
}

/**
 * Authored seeded-particle config (R10 wiring): the
 * presentation-adjacent record persisted as
 * `presentation.seededParticles`, following the R06 `orderedFog` /
 * R07 `localFogVolumes` pattern. When the config is present,
 * `emitters` must hold 1..{@link MAX_SEEDED_PARTICLE_EMITTERS} records
 * with unique non-empty ids (strict validation; resolve-time budget
 * enforcement stays as the lane-side guard). Absent config (or
 * `enabled: false`, or no accepted emitters) resolves to no plan —
 * the legacy path. Requires formatVersion 41.
 */
export interface SeededParticlesConfig {
  /** Absent/`true` = active when the config is present; `false` = off. */
  enabled?: boolean
  /** Authored emitters in authored order; budget allocated in this order. */
  emitters?: SeededParticleEmitterRecord[]
  /** Live-particle budget, integer in [0, 1024]; default 1024. */
  maxLiveParticles?: number
  /** Ordered coverage levels (when no R06 record supplies them), integer in [2, 32]; default 4. */
  levels?: number
  /** Continuous↔ordered mix (when no R06 record supplies it), finite in [0, 1]; default 0.9. */
  orderedStrength?: number
}

/** Deep-copy one seeded-particle emitter record (present fields only, canonical order). */
export function cloneSeededParticleEmitterRecord(
  record: SeededParticleEmitterRecord,
): SeededParticleEmitterRecord {
  return {
    id: record.id,
    ...(record.preset === undefined ? {} : { preset: record.preset }),
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.parentId === undefined ? {} : { parentId: record.parentId }),
    ...(record.position === undefined ? {} : { position: { ...record.position } }),
    ...(record.rotation === undefined ? {} : { rotation: { ...record.rotation } }),
    ...(record.shape === undefined ? {} : { shape: record.shape }),
    ...(record.radius === undefined ? {} : { radius: record.radius }),
    ...(record.halfExtents === undefined
      ? {}
      : { halfExtents: { ...record.halfExtents } }),
    ...(record.spawnRate === undefined ? {} : { spawnRate: record.spawnRate }),
    ...(record.lifetimeSeconds === undefined
      ? {}
      : { lifetimeSeconds: record.lifetimeSeconds }),
    ...(record.lifetimeJitter === undefined
      ? {}
      : { lifetimeJitter: record.lifetimeJitter }),
    ...(record.velocity === undefined ? {} : { velocity: { ...record.velocity } }),
    ...(record.velocityJitter === undefined
      ? {}
      : { velocityJitter: record.velocityJitter }),
    ...(record.drag === undefined ? {} : { drag: record.drag }),
    ...(record.acceleration === undefined
      ? {}
      : { acceleration: { ...record.acceleration } }),
    ...(record.wobbleAmplitude === undefined
      ? {}
      : { wobbleAmplitude: record.wobbleAmplitude }),
    ...(record.wobbleFrequency === undefined
      ? {}
      : { wobbleFrequency: record.wobbleFrequency }),
    ...(record.startSize === undefined ? {} : { startSize: record.startSize }),
    ...(record.endSize === undefined ? {} : { endSize: record.endSize }),
    ...(record.sizeJitter === undefined ? {} : { sizeJitter: record.sizeJitter }),
    ...(record.peakAlpha === undefined ? {} : { peakAlpha: record.peakAlpha }),
    ...(record.alphaFadeIn === undefined ? {} : { alphaFadeIn: record.alphaFadeIn }),
    ...(record.alphaFadeOut === undefined ? {} : { alphaFadeOut: record.alphaFadeOut }),
    ...(record.tint === undefined
      ? {}
      : { tint: [...record.tint] as [number, number, number] }),
    ...(record.emissiveIntensity === undefined
      ? {}
      : { emissiveIntensity: record.emissiveIntensity }),
    ...(record.softDistance === undefined ? {} : { softDistance: record.softDistance }),
    ...(record.nearFadeDistance === undefined
      ? {}
      : { nearFadeDistance: record.nearFadeDistance }),
    ...(record.seed === undefined ? {} : { seed: record.seed }),
    ...(record.startTimeSeconds === undefined
      ? {}
      : { startTimeSeconds: record.startTimeSeconds }),
  }
}

/** Deep-copy a whole seeded-particles config (emitters cloned; caller arrays never aliased). */
export function cloneSeededParticlesConfig(
  config: SeededParticlesConfig,
): SeededParticlesConfig {
  return {
    ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
    ...(config.emitters === undefined
      ? {}
      : { emitters: config.emitters.map(cloneSeededParticleEmitterRecord) }),
    ...(config.maxLiveParticles === undefined
      ? {}
      : { maxLiveParticles: config.maxLiveParticles }),
    ...(config.levels === undefined ? {} : { levels: config.levels }),
    ...(config.orderedStrength === undefined
      ? {}
      : { orderedStrength: config.orderedStrength }),
  }
}

function seededParticleEmitterEqual(
  a: SeededParticleEmitterRecord,
  b: SeededParticleEmitterRecord,
): boolean {
  return (
    a.id === b.id &&
    a.preset === b.preset &&
    a.enabled === b.enabled &&
    a.parentId === b.parentId &&
    vec3RecordEqual(a.position, b.position) &&
    ((a.rotation === undefined && b.rotation === undefined) ||
      (a.rotation !== undefined &&
        b.rotation !== undefined &&
        a.rotation.x === b.rotation.x &&
        a.rotation.y === b.rotation.y &&
        a.rotation.z === b.rotation.z &&
        a.rotation.w === b.rotation.w)) &&
    a.shape === b.shape &&
    a.radius === b.radius &&
    vec3RecordEqual(a.halfExtents, b.halfExtents) &&
    a.spawnRate === b.spawnRate &&
    a.lifetimeSeconds === b.lifetimeSeconds &&
    a.lifetimeJitter === b.lifetimeJitter &&
    vec3RecordEqual(a.velocity, b.velocity) &&
    a.velocityJitter === b.velocityJitter &&
    a.drag === b.drag &&
    vec3RecordEqual(a.acceleration, b.acceleration) &&
    a.wobbleAmplitude === b.wobbleAmplitude &&
    a.wobbleFrequency === b.wobbleFrequency &&
    a.startSize === b.startSize &&
    a.endSize === b.endSize &&
    a.sizeJitter === b.sizeJitter &&
    a.peakAlpha === b.peakAlpha &&
    a.alphaFadeIn === b.alphaFadeIn &&
    a.alphaFadeOut === b.alphaFadeOut &&
    ((a.tint === undefined && b.tint === undefined) ||
      (a.tint !== undefined &&
        b.tint !== undefined &&
        a.tint[0] === b.tint[0] &&
        a.tint[1] === b.tint[1] &&
        a.tint[2] === b.tint[2])) &&
    a.emissiveIntensity === b.emissiveIntensity &&
    a.softDistance === b.softDistance &&
    a.nearFadeDistance === b.nearFadeDistance &&
    a.seed === b.seed &&
    a.startTimeSeconds === b.startTimeSeconds
  )
}

function seededParticlesEqual(
  a: SeededParticlesConfig | undefined,
  b: SeededParticlesConfig | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.enabled === b.enabled &&
    ((a.emitters === undefined && b.emitters === undefined) ||
      (a.emitters !== undefined &&
        b.emitters !== undefined &&
        a.emitters.length === b.emitters.length &&
        a.emitters.every((emitter, index) =>
          seededParticleEmitterEqual(emitter, b.emitters![index]!),
        ))) &&
    a.maxLiveParticles === b.maxLiveParticles &&
    a.levels === b.levels &&
    a.orderedStrength === b.orderedStrength
  )
}

/**
 * Authored contact-shadow / ambient-occlusion record (R09 wiring,
 * lowpoly-modler-5pss.3.25; library semantics in
 * `src/viewport/contactAO.ts`). Structurally identical to the
 * viewport `ContactAORecord` so the persisted record passes straight
 * into `resolveContactAO` — this document-side copy keeps
 * `document.ts` renderer-independent. Every field is optional and
 * falls back per-field at resolve time; ranges here are the same
 * domains the resolver clamps to, enforced strictly at
 * document/manifest validation at `presentation.contactAO.<field>`
 * (unknown keys reject). Requires formatVersion 42.
 *
 * Bake persistence decision (explicit, evidence 3.25): baked vertex
 * occlusion is **derived, not persisted** at format 42 — the bake is
 * a pure function of geometry + options, and consume-time validation
 * recomputes its version key from current geometry. Persisting baked
 * factors as a payload is a format-43 decision, recorded in evidence
 * 3.9 §1 and 3.25.
 */
export interface ContactAORecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  enabled?: boolean
  /** Screen-space AO + contact horizon walks; default true. */
  screenEnabled?: boolean
  /** Directional contact factor (needs screen depth); default true. */
  contactEnabled?: boolean
  /** Consume per-vertex baked occlusion when a bake is present; default false. */
  bakeEnabled?: boolean
  /** SSAO horizon radius in meters, finite in (0, 5]; default 0.5. */
  radiusMeters?: number
  /** Contact-shadow walk radius in meters, finite in (0, 2]; default 0.2. */
  contactRadiusMeters?: number
  /** Screen-AO strength applied by the field functions, finite in [0, 1]; default 1. */
  aoStrength?: number
  /** Weight with which the composed AO factor modulates ambient, finite in [0, 1]; default 1. */
  ambientStrength?: number
  /** Crevice strength applied at bake time, finite in [0, 1]; default 1. */
  creviceStrength?: number
  /** Contact strength applied by the contact walk, finite in [0, 1]; default 1. */
  contactStrength?: number
  /** Horizon bias subtracted in sin space, finite in [0, 0.9]; default 0.05. */
  horizonBias?: number
  /** Contact visibility softness in sin units, finite in (0, 1]; default 0.35. */
  contactSoftness?: number
  /** Depth-cliff tolerance in meters, finite in [0, 2]; default 0.05. */
  edgeToleranceMeters?: number
  /** Depth-cliff slope allowance (Δdepth per lateral meter), finite in [0, 20]; default 3. */
  edgeSlopeAllowance?: number
  /** Horizon direction count, integer in [4, 16]; default 8. */
  directionCount?: number
  /** Samples per horizon direction, integer in [1, 8]; default 4. */
  stepsPerDirection?: number
  /** Host depth/normal target scale, finite in [0.1, 1]; default 0.5 (half-res). */
  resolutionScale?: number
}

/** Deep-copy one authored contact/AO record (present fields only, canonical order). */
export function cloneContactAORecord(record: ContactAORecord): ContactAORecord {
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.screenEnabled === undefined ? {} : { screenEnabled: record.screenEnabled }),
    ...(record.contactEnabled === undefined ? {} : { contactEnabled: record.contactEnabled }),
    ...(record.bakeEnabled === undefined ? {} : { bakeEnabled: record.bakeEnabled }),
    ...(record.radiusMeters === undefined ? {} : { radiusMeters: record.radiusMeters }),
    ...(record.contactRadiusMeters === undefined
      ? {}
      : { contactRadiusMeters: record.contactRadiusMeters }),
    ...(record.aoStrength === undefined ? {} : { aoStrength: record.aoStrength }),
    ...(record.ambientStrength === undefined ? {} : { ambientStrength: record.ambientStrength }),
    ...(record.creviceStrength === undefined ? {} : { creviceStrength: record.creviceStrength }),
    ...(record.contactStrength === undefined ? {} : { contactStrength: record.contactStrength }),
    ...(record.horizonBias === undefined ? {} : { horizonBias: record.horizonBias }),
    ...(record.contactSoftness === undefined ? {} : { contactSoftness: record.contactSoftness }),
    ...(record.edgeToleranceMeters === undefined
      ? {}
      : { edgeToleranceMeters: record.edgeToleranceMeters }),
    ...(record.edgeSlopeAllowance === undefined
      ? {}
      : { edgeSlopeAllowance: record.edgeSlopeAllowance }),
    ...(record.directionCount === undefined ? {} : { directionCount: record.directionCount }),
    ...(record.stepsPerDirection === undefined
      ? {}
      : { stepsPerDirection: record.stepsPerDirection }),
    ...(record.resolutionScale === undefined ? {} : { resolutionScale: record.resolutionScale }),
  }
}

function contactAOEqual(
  a: ContactAORecord | undefined,
  b: ContactAORecord | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.enabled === b.enabled &&
    a.screenEnabled === b.screenEnabled &&
    a.contactEnabled === b.contactEnabled &&
    a.bakeEnabled === b.bakeEnabled &&
    a.radiusMeters === b.radiusMeters &&
    a.contactRadiusMeters === b.contactRadiusMeters &&
    a.aoStrength === b.aoStrength &&
    a.ambientStrength === b.ambientStrength &&
    a.creviceStrength === b.creviceStrength &&
    a.contactStrength === b.contactStrength &&
    a.horizonBias === b.horizonBias &&
    a.contactSoftness === b.contactSoftness &&
    a.edgeToleranceMeters === b.edgeToleranceMeters &&
    a.edgeSlopeAllowance === b.edgeSlopeAllowance &&
    a.directionCount === b.directionCount &&
    a.stepsPerDirection === b.stepsPerDirection &&
    a.resolutionScale === b.resolutionScale
  )
}

export interface ProjectPresentation {
  /** Opaque RGB clear color [r,g,b] 0-255, or explicit transparency. */
  background?: readonly [number, number, number] | 'transparent'
  /** PS1-style ordered dither lighting; absent = true (legacy). */
  ditheredLighting?: boolean
  /**
   * Authored grain profile (P02); absent = legacy shading path even
   * when dithered lighting is enabled. Requires formatVersion 23.
   */
  grain?: GrainRecord
  /**
   * Authored cinematic tone record (R05, formatVersion 37); absent =
   * legacy shading path exactly, present-but-`enabled:false` = authored
   * but inactive. See {@link CinematicToneRecord}.
   */
  cinematicTone?: CinematicToneRecord
  /**
   * Authored ordered-fog record (R06, formatVersion 39); absent =
   * legacy shading path exactly, present-but-`enabled:false` = authored
   * but inactive. See {@link OrderedFogRecord}.
   */
  orderedFog?: OrderedFogRecord
  /**
   * Authored local-fog banks/shafts config (R07, formatVersion 40);
   * absent = legacy/R06 shading path exactly, present-but-`enabled:false`
   * = authored but inactive. See {@link LocalFogVolumesConfig}.
   */
  localFogVolumes?: LocalFogVolumesConfig
  /**
   * Authored seeded-particle emitters config (R10, formatVersion 41);
   * absent = legacy shading path exactly, present-but-`enabled:false`
   * = authored but inactive. See {@link SeededParticlesConfig}.
   */
  seededParticles?: SeededParticlesConfig
  /**
   * Authored contact-shadow / ambient-occlusion record (R09,
   * formatVersion 42); absent = legacy shading path exactly,
   * present-but-`enabled:false` = authored but inactive. See
   * {@link ContactAORecord}.
   */
  contactAO?: ContactAORecord
  /**
   * Directional light space (P02). Only `'camera'` is ever stored;
   * absence means world space and patch input `'world'` canonicalizes
   * to absent. Requires an authored `directional` record and
   * formatVersion 23.
   */
  directionSpace?: 'camera'
  /** Antialiasing at renderer construction; absent = true (legacy). */
  antialias?: boolean
  /** Low-poly edge outlines (R11/R13); absent = false (legacy). */
  outlines?: boolean
  /** Optional glow/bloom for bright surfaces in physical renders (M10); absent = false (legacy). */
  glow?: boolean
  /** Ambient light (M08); absent = legacy ambient floor only. */
  ambient?: AmbientPresentationLight
  /** Directional light (M08); absent = legacy fixed key direction/white light. */
  directional?: DirectionalPresentationLight
  /** Bounded world-space point lights (M09), at most MAX_POINT_LIGHTS; absent = none. */
  pointLights?: PointLightRecord[]
  /**
   * Startup (default) named camera id (R08), applied once on project open;
   * absent = legacy default view. A dangling id (record deleted outside the
   * save-camera remove path) resolves to legacy startup at application time.
   */
  defaultCameraId?: string
  /**
   * Explicit output camera id (FL8.4), independent from the startup camera;
   * absent = no saved output selection. A dangling id resolves to no output
   * selection at application time.
   */
  outputCameraId?: string
}

/**
 * Source link for one materialized linked copy (I03): the definition
 * (source group) it was stamped from, the stored source signature at
 * stamp time, and the stable source→copy node/face correspondence.
 * Copies remain ordinary editable nodes; the link only records
 * provenance for status inspection (current/stale/broken).
 */
export interface InstanceLinkRecord {
  /** Source definition group id at stamp time. */
  sourceGroupId: string
  /** Copied root group id. */
  copyRootId: string
  /** SHA-256 hex signature of the source subtree at stamp time. */
  signature: string
  /** Source node id → copy node id (groups and parts). */
  nodeIds: Record<string, string>
  /** Source face id → copy face id. */
  faceIds: Record<string, string>
  /**
   * Per-instance named-material overrides (I07): source material id →
   * replacement material id, resolved after copying and on refresh.
   * Omitted/empty means source bindings copy verbatim.
   */
  materialOverrides?: Record<string, string>
  /**
   * Per-instance paint overrides (I09): source part id → sorted source
   * face ids whose copy slot pixels are authored on this instance instead
   * of following the source. Refresh skips exactly these mapped faces so
   * local paint survives, while every other face keeps propagating.
   * Omitted/empty means all mapped paint follows the source.
   */
  paintOverrides?: Record<string, string[]>
}

/** Deep-copy instance link records (maps cloned). */
export function cloneInstanceLinks(
  links: readonly InstanceLinkRecord[],
): InstanceLinkRecord[] {
  return links.map((link) => ({
    sourceGroupId: link.sourceGroupId,
    copyRootId: link.copyRootId,
    signature: link.signature,
    nodeIds: { ...link.nodeIds },
    faceIds: { ...link.faceIds },
    ...(link.materialOverrides === undefined
      ? {}
      : { materialOverrides: { ...link.materialOverrides } }),
    ...(link.paintOverrides === undefined
      ? {}
      : {
          paintOverrides: Object.fromEntries(
            Object.entries(link.paintOverrides).map(([partId, faceIds]) => [
              partId,
              [...faceIds],
            ]),
          ),
        }),
  }))
}

export interface ProjectDocument {
  id: string
  name: string
  version: number
  groups: GroupRecord[]
  parts: PartRecord[]
  textures: TextureRecord[]
  /**
   * Named reusable materials. Always present (possibly empty) in documents
   * written by current save paths; omitted only in older in-memory documents,
   * where absence means an empty list. The archive loader normalizes older
   * documents to an explicit empty list.
   */
  materials?: MaterialRecord[]
  /**
   * Named saved cameras (R06). Omitted in older projects and by default;
   * absence means no saved cameras. Only version 12 manifests carry it.
   */
  cameras?: NamedCameraRecord[]
  /**
   * Project-level size for new shared atlas pages. Omitted in older projects
   * and when the default 256 x 265 size is selected.
   */
  textureSize?: TexturePageSize
  /** Committed animation clips; always present, possibly empty. */
  clips: AnimationClip[]
  /**
   * Optional Shared Rig declaration: a snapshot of one top-level pivot group
   * and its nested pivot groups. Present only when the project declares a
   * rig. The declaration is validated structurally on its own; a live edit
   * that moves, reparents or deletes a recorded control makes it stale
   * without making the document invalid.
   */
  sharedRig?: SharedRigDefinition
  /**
   * Native persistent skin records (S3, format v35): per-part weight rows
   * keyed by source vertex id, the family stamp, and the rest snapshot at
   * bind time. Omitted on legacy/unskinned documents — absence means no
   * part is bound and legacy bytes stay identical.
   */
  skins?: PartSkinRecord[]
  /**
   * Imported glTF `asset.extras` source contract (B3), published as GLB
   * root `asset.extras` on export. Absent means none.
   */
  assetExtras?: JsonRecord
  /**
   * Project presentation defaults (R12). Omitted in older projects and
   * when no field differs from legacy defaults at the field level;
   * only version 14 manifests carry it.
   */
  presentation?: ProjectPresentation
  /**
   * Source links for linked static copies (I03). Omitted in older
   * projects and for purely static copies; only version 18+ manifests
   * carry it (version 25 adds per-instance paint overrides). Dangling
   * references are loadable (broken status) and never delete the
   * materialized copy geometry.
   */
  instanceLinks?: InstanceLinkRecord[]
  /**
   * Opt-in procedural generator records (VUB.4). Omitted in older projects
   * and for ordinary geometry; absence means no recipes. Only formatVersion
   * 24 manifests carry it. A recipe's signature describes the geometry it
   * last generated, so authored mesh edits make it stale without making the
   * document invalid.
   */
  recipes?: ProceduralRecipeRecord[]
  /**
   * Opt-in typed cinematic light records (R01, format v36): stable
   * point/spot/directional/rectangular emitters with parent bindings.
   * Omitted in older projects and until a light is authored — absence
   * means no typed lights and legacy `presentation.pointLights` keep
   * their exact slots (loading never auto-migrates them). See
   * `typedLights.ts`.
   */
  lights?: TypedLightRecord[]
  /**
   * Reusable Bézier route records (M08, format v45 — the SHARED M07–M10
   * gate): geometry plus optional distance curve, referenced by path
   * constraints (`pathRouteId`) and camera rigs (path drivers). Omitted
   * in older projects and until a route is authored — absence means no
   * routes and legacy bytes stay identical. See `bezierRoutes.ts`.
   */
  bezierRoutes?: BezierPathRecord[]
  /**
   * Path / look-at / socket / surface constraint records (M09, format
   * v45): one active writer per subject, optionally scoped to one clip
   * via the record's `clipId`. Omitted in older projects and until a
   * constraint is authored. See `pathConstraints.ts`.
   */
  pathConstraints?: PathConstraintRecord[]
  /**
   * Editable cinematic camera rig sources (M10, format v45): saved
   * camera + channel drivers, optionally clip-scoped. Omitted in older
   * projects and until a rig is authored. See `cameraRigs.ts`.
   */
  cameraRigs?: CameraRigRecord[]
}

export interface CreateProjectOptions {
  id?: string
  name?: string
  version?: number
  groups?: GroupRecord[]
  parts?: PartRecord[]
  textures?: TextureRecord[]
  materials?: MaterialRecord[]
  cameras?: NamedCameraRecord[]
  textureSize?: TexturePageSize
  clips?: AnimationClip[]
  sharedRig?: SharedRigDefinition
  skins?: PartSkinRecord[]
  assetExtras?: JsonRecord
  presentation?: ProjectPresentation
  instanceLinks?: InstanceLinkRecord[]
  recipes?: ProceduralRecipeRecord[]
  /** Typed cinematic lights (R01); omitted means none (legacy rig only). */
  lights?: TypedLightRecord[]
  /** Bézier routes (M08, v45); omitted means none. */
  bezierRoutes?: BezierPathRecord[]
  /** Path constraints (M09, v45); omitted means none. */
  pathConstraints?: PathConstraintRecord[]
  /** Camera rigs (M10, v45); omitted means none. */
  cameraRigs?: CameraRigRecord[]
}

export interface CreateNodeOptions {
  id: string
  name: string
  parentGroupId?: string | null
  transform?: Transform
  /** Optional validated extras record; deep-cloned onto the node. */
  extras?: JsonRecord
}

export function createIdentityTransform(): Transform {
  return {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
  }
}

export function createProject(options: CreateProjectOptions = {}): ProjectDocument {
  return {
    id: options.id ?? 'project',
    name: options.name ?? 'Untitled project',
    version: options.version ?? DOCUMENT_VERSION,
    groups: options.groups ? [...options.groups] : [],
    parts: options.parts ? [...options.parts] : [],
    textures: options.textures ? [...options.textures] : [],
    materials: options.materials
      ? options.materials.map(cloneMaterialRecord)
      : [],
    textureSize: {
      ...(options.textureSize ?? DEFAULT_TEXTURE_PAGE_SIZE),
    },
    clips: options.clips ? [...options.clips] : [],
    ...(options.cameras === undefined
      ? {}
      : { cameras: options.cameras.map(cloneNamedCameraRecord) }),
    ...(options.sharedRig === undefined
      ? {}
      : { sharedRig: cloneSharedRig(options.sharedRig) }),
    ...(options.skins === undefined
      ? {}
      : { skins: clonePartSkins(options.skins) }),
    ...(options.assetExtras === undefined
      ? {}
      : { assetExtras: cloneJsonRecord(options.assetExtras) }),
    ...(options.presentation === undefined
      ? {}
      : { presentation: cloneProjectPresentation(options.presentation) }),
    ...(options.instanceLinks === undefined
      ? {}
      : { instanceLinks: cloneInstanceLinks(options.instanceLinks) }),
    ...(options.recipes === undefined
      ? {}
      : { recipes: cloneProceduralRecipes(options.recipes) }),
    ...(options.lights === undefined
      ? {}
      : { lights: cloneTypedLights(options.lights) }),
    ...(options.bezierRoutes === undefined
      ? {}
      : { bezierRoutes: cloneBezierRoutes(options.bezierRoutes) }),
    ...(options.pathConstraints === undefined
      ? {}
      : { pathConstraints: clonePathConstraints(options.pathConstraints) }),
    ...(options.cameraRigs === undefined
      ? {}
      : { cameraRigs: cloneCameraRigs(options.cameraRigs) }),
  }
}

/** Deep-copy one project presentation record (background tuple cloned). */
export function cloneProjectPresentation(
  presentation: ProjectPresentation,
): ProjectPresentation {
  return {
    ...(presentation.background === undefined
      ? {}
      : {
          background:
            presentation.background === 'transparent'
              ? ('transparent' as const)
              : ([...presentation.background] as [number, number, number]),
        }),
    ...(presentation.ditheredLighting === undefined
      ? {}
      : { ditheredLighting: presentation.ditheredLighting }),
    ...(presentation.grain === undefined
      ? {}
      : {
          grain: {
            cellPx: presentation.grain.cellPx,
            strength: presentation.grain.strength,
            bands: presentation.grain.bands,
          },
        }),
    ...(presentation.cinematicTone === undefined
      ? {}
      : { cinematicTone: cloneCinematicToneRecord(presentation.cinematicTone) }),
    ...(presentation.orderedFog === undefined
      ? {}
      : { orderedFog: cloneOrderedFogRecord(presentation.orderedFog) }),
    ...(presentation.localFogVolumes === undefined
      ? {}
      : {
          localFogVolumes: cloneLocalFogVolumesConfig(
            presentation.localFogVolumes,
          ),
        }),
    ...(presentation.seededParticles === undefined
      ? {}
      : {
          seededParticles: cloneSeededParticlesConfig(
            presentation.seededParticles,
          ),
        }),
    ...(presentation.contactAO === undefined
      ? {}
      : { contactAO: cloneContactAORecord(presentation.contactAO) }),
    ...(presentation.directionSpace === undefined
      ? {}
      : { directionSpace: presentation.directionSpace }),
    ...(presentation.antialias === undefined
      ? {}
      : { antialias: presentation.antialias }),
    ...(presentation.outlines === undefined
      ? {}
      : { outlines: presentation.outlines }),
    ...(presentation.glow === undefined
      ? {}
      : { glow: presentation.glow }),
    ...(presentation.ambient === undefined
      ? {}
      : {
          ambient: {
            color: [...presentation.ambient.color] as [number, number, number],
            intensity: presentation.ambient.intensity,
          },
        }),
    ...(presentation.directional === undefined
      ? {}
      : {
          directional: {
            color: [...presentation.directional.color] as [number, number, number],
            intensity: presentation.directional.intensity,
            direction: { ...presentation.directional.direction },
          },
        }),
    ...(presentation.pointLights === undefined
      ? {}
      : {
          pointLights: presentation.pointLights.map((light) => ({
            id: light.id,
            color: [...light.color] as [number, number, number],
            position: { ...light.position },
            intensity: light.intensity,
            range: light.range,
          })),
        }),
    ...(presentation.defaultCameraId === undefined
      ? {}
      : { defaultCameraId: presentation.defaultCameraId }),
    ...(presentation.outputCameraId === undefined
      ? {}
      : { outputCameraId: presentation.outputCameraId }),
  }
}

function ambientLightEqual(
  a: AmbientPresentationLight | undefined,
  b: AmbientPresentationLight | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.intensity === b.intensity &&
    a.color[0] === b.color[0] &&
    a.color[1] === b.color[1] &&
    a.color[2] === b.color[2]
  )
}

function directionalLightEqual(
  a: DirectionalPresentationLight | undefined,
  b: DirectionalPresentationLight | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.intensity === b.intensity &&
    a.color[0] === b.color[0] &&
    a.color[1] === b.color[1] &&
    a.color[2] === b.color[2] &&
    a.direction.x === b.direction.x &&
    a.direction.y === b.direction.y &&
    a.direction.z === b.direction.z
  )
}

function grainEqual(
  a: GrainRecord | undefined,
  b: GrainRecord | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.cellPx === b.cellPx && a.strength === b.strength && a.bands === b.bands
  )
}

function pointLightsEqual(
  a: PointLightRecord[] | undefined,
  b: PointLightRecord[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.length !== b.length) return false
  return a.every((light, index) => {
    const other = b[index]
    return (
      light.id === other.id &&
      light.intensity === other.intensity &&
      light.range === other.range &&
      light.color[0] === other.color[0] &&
      light.color[1] === other.color[1] &&
      light.color[2] === other.color[2] &&
      light.position.x === other.position.x &&
      light.position.y === other.position.y &&
      light.position.z === other.position.z
    )
  })
}

/** Patch fields for {@link patchProjectPresentation}; null clears a field. */
export interface ProjectPresentationPatch {
  background?: readonly [number, number, number] | 'transparent' | null
  ditheredLighting?: boolean | null
  /** Complete grain record (P02); null clears it (never forces enabled). */
  grain?: GrainRecord | null
  /**
   * Complete cinematic tone record (R05 wiring); null clears it back
   * to the legacy path (never forces `enabled`).
   */
  cinematicTone?: CinematicToneRecord | null
  /**
   * Complete ordered-fog record (R06 wiring); null clears it back
   * to the legacy path (never forces `enabled`).
   */
  orderedFog?: OrderedFogRecord | null
  /**
   * Complete local-fog config (R07 wiring); null clears it back
   * to the legacy/R06 path (never forces `enabled`).
   */
  localFogVolumes?: LocalFogVolumesConfig | null
  /**
   * Complete seeded-particles config (R10 wiring); null clears it back
   * to the legacy path (never forces `enabled`).
   */
  seededParticles?: SeededParticlesConfig | null
  /**
   * Complete contact/AO record (R09 wiring); null clears it back
   * to the legacy path (never forces `enabled`).
   */
  contactAO?: ContactAORecord | null
  /**
   * Directional space patch (P02): `'camera'` stores camera space,
   * `'world'`/`null` canonicalize to absent (world). Clearing
   * `directional` also clears the space unless this patch supplies a
   * new directional record or explicitly asks for `'camera'` (the
   * latter resolves against the candidate and rejects there when no
   * directional record remains).
   */
  directionSpace?: 'world' | 'camera' | null
  antialias?: boolean | null
  outlines?: boolean | null
  glow?: boolean | null
  ambient?: AmbientPresentationLight | null
  directional?: DirectionalPresentationLight | null
  pointLights?: PointLightRecord[] | null
  /** Startup named camera id (R08); null clears to legacy startup. */
  defaultCameraId?: string | null
  /** Explicit output named camera id (FL8.4); null clears the output choice. */
  outputCameraId?: string | null
}

/**
 * Patch project presentation defaults (R12, extended by R13): omitted
 * fields preserve, explicit null clears that field, and clearing every
 * field removes the presentation record entirely. Returns the input
 * document unchanged (same reference) when the patch changes nothing.
 * Geometry, textures and clips are never touched.
 */
export function patchProjectPresentation(
  document: ProjectDocument,
  patch: ProjectPresentationPatch,
): ProjectDocument {
  const current = document.presentation
  const next: ProjectPresentation = { ...(current ?? {}) }
  if ('background' in patch) {
    if (patch.background === null) delete next.background
    else next.background = patch.background
  }
  if ('ditheredLighting' in patch) {
    if (patch.ditheredLighting === null) delete next.ditheredLighting
    else next.ditheredLighting = patch.ditheredLighting
  }
  if ('grain' in patch) {
    const grain = patch.grain
    if (grain === null || grain === undefined) delete next.grain
    else {
      next.grain = {
        cellPx: grain.cellPx,
        strength: grain.strength,
        bands: grain.bands,
      }
    }
  }
  if ('cinematicTone' in patch) {
    const cinematicTone = patch.cinematicTone
    if (cinematicTone === null || cinematicTone === undefined) {
      delete next.cinematicTone
    } else {
      next.cinematicTone = cloneCinematicToneRecord(cinematicTone)
    }
  }
  if ('orderedFog' in patch) {
    const orderedFog = patch.orderedFog
    if (orderedFog === null || orderedFog === undefined) {
      delete next.orderedFog
    } else {
      next.orderedFog = cloneOrderedFogRecord(orderedFog)
    }
  }
  if ('localFogVolumes' in patch) {
    const localFogVolumes = patch.localFogVolumes
    if (localFogVolumes === null || localFogVolumes === undefined) {
      delete next.localFogVolumes
    } else {
      next.localFogVolumes = cloneLocalFogVolumesConfig(localFogVolumes)
    }
  }
  if ('seededParticles' in patch) {
    const seededParticles = patch.seededParticles
    if (seededParticles === null || seededParticles === undefined) {
      delete next.seededParticles
    } else {
      next.seededParticles = cloneSeededParticlesConfig(seededParticles)
    }
  }
  if ('contactAO' in patch) {
    const contactAO = patch.contactAO
    if (contactAO === null || contactAO === undefined) {
      delete next.contactAO
    } else {
      next.contactAO = cloneContactAORecord(contactAO)
    }
  }
  if ('antialias' in patch) {
    if (patch.antialias === null) delete next.antialias
    else next.antialias = patch.antialias
  }
  if ('outlines' in patch) {
    if (patch.outlines === null) delete next.outlines
    else next.outlines = patch.outlines
  }
  if ('glow' in patch) {
    if (patch.glow === null) delete next.glow
    else next.glow = patch.glow
  }
  if ('ambient' in patch) {
    const ambient = patch.ambient
    if (ambient === null || ambient === undefined) delete next.ambient
    else {
      next.ambient = {
        color: [...ambient.color] as [number, number, number],
        intensity: ambient.intensity,
      }
    }
  }
  if ('directional' in patch) {
    const directional = patch.directional
    if (directional === null || directional === undefined) delete next.directional
    else {
      next.directional = {
        color: [...directional.color] as [number, number, number],
        intensity: directional.intensity,
        direction: { ...directional.direction },
      }
    }
  }
  // Direction space (P02) resolves against the candidate directional
  // record: an explicit space wins ('world' canonicalizes to absent);
  // otherwise clearing `directional` clears its space, while supplying
  // a new directional inherits the current space. Asking for 'camera'
  // in the same patch that clears (or without) a directional leaves a
  // candidate that document validation rejects at
  // `presentation.directionSpace`.
  if ('directionSpace' in patch) {
    if (patch.directionSpace === 'camera') {
      next.directionSpace = 'camera'
    } else {
      delete next.directionSpace
    }
  } else if (
    'directional' in patch &&
    (patch.directional === null || patch.directional === undefined)
  ) {
    delete next.directionSpace
  }
  if ('pointLights' in patch) {
    const pointLights = patch.pointLights
    if (pointLights === null || pointLights === undefined) delete next.pointLights
    else {
      next.pointLights = pointLights.map((light) => ({
        id: light.id,
        color: [...light.color] as [number, number, number],
        position: { ...light.position },
        intensity: light.intensity,
        range: light.range,
      }))
    }
  }
  if ('defaultCameraId' in patch) {
    if (patch.defaultCameraId === null || patch.defaultCameraId === undefined) {
      delete next.defaultCameraId
    } else {
      next.defaultCameraId = patch.defaultCameraId
    }
  }
  if ('outputCameraId' in patch) {
    if (patch.outputCameraId === null || patch.outputCameraId === undefined) {
      delete next.outputCameraId
    } else {
      next.outputCameraId = patch.outputCameraId
    }
  }
  const unchanged =
    next.background === current?.background &&
    next.ditheredLighting === current?.ditheredLighting &&
    grainEqual(next.grain, current?.grain) &&
    cinematicToneEqual(next.cinematicTone, current?.cinematicTone) &&
    orderedFogEqual(next.orderedFog, current?.orderedFog) &&
    localFogVolumesEqual(next.localFogVolumes, current?.localFogVolumes) &&
    seededParticlesEqual(next.seededParticles, current?.seededParticles) &&
    contactAOEqual(next.contactAO, current?.contactAO) &&
    next.directionSpace === current?.directionSpace &&
    next.antialias === current?.antialias &&
    next.outlines === current?.outlines &&
    next.glow === current?.glow &&
    ambientLightEqual(next.ambient, current?.ambient) &&
    directionalLightEqual(next.directional, current?.directional) &&
    pointLightsEqual(next.pointLights, current?.pointLights) &&
    next.defaultCameraId === current?.defaultCameraId &&
    next.outputCameraId === current?.outputCameraId
  if (unchanged) return document
  const presentation =
    next.background === undefined &&
    next.ditheredLighting === undefined &&
    next.grain === undefined &&
    next.cinematicTone === undefined &&
    next.orderedFog === undefined &&
    next.localFogVolumes === undefined &&
    next.seededParticles === undefined &&
    next.contactAO === undefined &&
    next.directionSpace === undefined &&
    next.antialias === undefined &&
    next.outlines === undefined &&
    next.glow === undefined &&
    next.ambient === undefined &&
    next.directional === undefined &&
    (next.pointLights === undefined || next.pointLights.length === 0) &&
    next.defaultCameraId === undefined &&
    next.outputCameraId === undefined
      ? undefined
      : next
  const result: ProjectDocument = { ...document }
  if (presentation === undefined) delete result.presentation
  else result.presentation = presentation
  return result
}

/** Create a group with an identity transform unless one is supplied. */
export function createGroup(options: CreateNodeOptions): GroupRecord {
  const transform = options.transform ?? createIdentityTransform()

  return {
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    position: transform.position,
    rotation: transform.rotation,
    scale: transform.scale,
    pivot: transform.pivot,
    ...(options.extras === undefined
      ? {}
      : { extras: cloneJsonRecord(options.extras) }),
  }
}

/** Create a part with an identity transform and empty mesh by default. */
export function createPart(
  options: CreateNodeOptions & { mesh?: Mesh },
): PartRecord {
  return {
    ...createGroup(options),
    mesh: options.mesh ?? { vertices: [], faces: [] },
  }
}

export interface ValidationIssue {
  /** Location inside the document, for example `parts[0].mesh.faces[1].uvs`. */
  path: string
  message: string
}

export class ProjectDocumentValidationError extends Error {
  readonly issues: ValidationIssue[]

  constructor(issues: ValidationIssue[]) {
    const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
    super(`Invalid project document:\n${details.join('\n')}`)
    this.name = 'ProjectDocumentValidationError'
    this.issues = issues
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
}

/** Maximum extras nesting depth; the root record itself is depth 1. */
export const MAX_EXTRAS_DEPTH = 8
/** Maximum UTF-8 serialized size of one extras record (16 KiB). */
export const MAX_EXTRAS_RECORD_BYTES = 16 * 1024
/** Maximum UTF-8 serialized size summed over all extras records (256 KiB). */
export const MAX_EXTRAS_PROJECT_BYTES = 256 * 1024

const UNSAFE_EXTRAS_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function walkExtrasValue(
  value: unknown,
  path: string,
  depth: number,
  seen: Set<object>,
  issues: ValidationIssue[],
): void {
  // Depth counts container nesting only (root record = 1); scalars are leaves.
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      pushIssue(issues, path, 'extras number must be finite')
    }
    return
  }
  if (depth > MAX_EXTRAS_DEPTH) {
    pushIssue(issues, path, `extras depth exceeds ${MAX_EXTRAS_DEPTH}`)
    return
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      pushIssue(issues, path, 'extras must not contain circular references')
      return
    }
    seen.add(value)
    value.forEach((entry, index) => {
      walkExtrasValue(entry, `${path}[${index}]`, depth + 1, seen, issues)
    })
    seen.delete(value)
    return
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) {
      pushIssue(issues, path, 'extras must not contain circular references')
      return
    }
    seen.add(value)
    for (const key of Object.keys(value)) {
      if (UNSAFE_EXTRAS_KEYS.has(key)) {
        pushIssue(issues, `${path}.${key}`, `unsafe extras key "${key}"`)
      }
      walkExtrasValue(value[key], `${path}.${key}`, depth + 1, seen, issues)
    }
    seen.delete(value)
    return
  }
  pushIssue(issues, path, 'extras values must be JSON values')
}

/** UTF-8 byte length of a value's JSON serialization; null when unserializable. */
export function extrasByteLength(value: unknown): number | null {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) {
      return null
    }
    return new TextEncoder().encode(text).length
  } catch {
    return null
  }
}

/**
 * Validate one extras record (B3): plain-object root, bounded depth,
 * JSON values only, finite numbers, no unsafe keys, no cycles, and at
 * most {@link MAX_EXTRAS_RECORD_BYTES} serialized UTF-8 bytes.
 */
export function validateExtrasRecord(
  value: unknown,
  path: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!isPlainRecord(value)) {
    pushIssue(issues, path, 'expected an extras object record')
    return issues
  }
  walkExtrasValue(value, path, 1, new Set(), issues)
  if (issues.length === 0) {
    const bytes = extrasByteLength(value)
    if (bytes === null || bytes > MAX_EXTRAS_RECORD_BYTES) {
      pushIssue(
        issues,
        path,
        `extras record exceeds ${MAX_EXTRAS_RECORD_BYTES} serialized bytes (16 KiB)`,
      )
    }
  }
  return issues
}

/**
 * Validate every extras record of a document-shaped value (asset +
 * groups + parts) including the project-wide serialized-size budget.
 */
export function validateProjectExtras(value: {
  assetExtras?: unknown
  groups?: readonly { extras?: unknown }[]
  parts?: readonly { extras?: unknown }[]
}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  let totalBytes = 0
  const check = (record: unknown, path: string): void => {
    if (record === undefined) {
      return
    }
    issues.push(...validateExtrasRecord(record, path))
    const bytes = extrasByteLength(record)
    if (bytes !== null) {
      totalBytes += bytes
    }
  }
  check(value.assetExtras, 'assetExtras')
  const extrasOf = (node: unknown): unknown =>
    typeof node === 'object' && node !== null
      ? (node as { extras?: unknown }).extras
      : undefined
  ;(value.groups ?? []).forEach((group, index) => {
    check(extrasOf(group), `groups[${index}].extras`)
  })
  ;(value.parts ?? []).forEach((part, index) => {
    check(extrasOf(part), `parts[${index}].extras`)
  })
  if (totalBytes > MAX_EXTRAS_PROJECT_BYTES) {
    pushIssue(
      issues,
      'extras',
      `project extras exceed ${MAX_EXTRAS_PROJECT_BYTES} serialized bytes (256 KiB)`,
    )
  }
  return issues
}

/**
 * Explicit spatial contract (A1, lowpoly-modler-3vw.1) stored as
 * `extras.assetProfile` on a top-level asset root group: stable asset
 * identity, family, meters/+Y units-up, distinct orthogonal signed
 * horizontal axes, and a finite local origin point with a label. The
 * profile never moves geometry — it is descriptive metadata only.
 */
export const ASSET_PROFILE_AXES = ['+X', '-X', '+Z', '-Z'] as const
export type AssetProfileAxis = (typeof ASSET_PROFILE_AXES)[number]

export interface AssetProfile {
  version: 1
  assetId: string
  family: string
  units: 'meters'
  up: '+Y'
  forward: AssetProfileAxis
  right: AssetProfileAxis
  origin: { position: [number, number, number]; label: string }
}

/** Stable-id grammar shared with the edit DSL (`stableId` schema kind). */
const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MAX_ASSET_PROFILE_TEXT_CODEPOINTS = 120

function codePointLength(text: string): number {
  return [...text].length
}

function isProfileText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    codePointLength(value) <= MAX_ASSET_PROFILE_TEXT_CODEPOINTS
  )
}

/**
 * Validate one asset-profile record (A1): exact fields, version 1,
 * stable assetId grammar, nonblank family/origin label (≤120 code
 * points), units exactly 'meters', up exactly '+Y', forward/right
 * signed horizontal axes that are distinct and not opposite, and a
 * finite 3-vector origin position. No handedness rule is enforced
 * beyond distinctness.
 */
export function validateAssetProfile(
  value: unknown,
  path: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!isPlainRecord(value)) {
    pushIssue(issues, path, 'expected an assetProfile object record')
    return issues
  }
  const expectedKeys = [
    'version', 'assetId', 'family', 'units', 'up', 'forward', 'right', 'origin',
  ]
  for (const key of Object.keys(value)) {
    if (!expectedKeys.includes(key)) {
      pushIssue(issues, `${path}.${key}`, `unknown assetProfile field "${key}"`)
    }
  }
  for (const key of expectedKeys) {
    if (!(key in value)) {
      pushIssue(issues, `${path}.${key}`, `assetProfile.${key} is required`)
    }
  }
  if ('version' in value && value.version !== 1) {
    pushIssue(issues, `${path}.version`, 'assetProfile.version must be 1')
  }
  const assetId = value.assetId
  if (
    'assetId' in value &&
    (typeof assetId !== 'string' ||
      assetId.length === 0 ||
      assetId.length > 128 ||
      !ASSET_ID_PATTERN.test(assetId))
  ) {
    pushIssue(issues, `${path}.assetId`, 'assetProfile.assetId must be a stable id')
  }
  if ('family' in value && !isProfileText(value.family)) {
    pushIssue(
      issues,
      `${path}.family`,
      `assetProfile.family must be a nonblank string of at most ${MAX_ASSET_PROFILE_TEXT_CODEPOINTS} code points`,
    )
  }
  if ('units' in value && value.units !== 'meters') {
    pushIssue(issues, `${path}.units`, 'assetProfile.units must be "meters"')
  }
  if ('up' in value && value.up !== '+Y') {
    pushIssue(issues, `${path}.up`, 'assetProfile.up must be "+Y"')
  }
  const axisOf = (field: 'forward' | 'right'): string | undefined => {
    const axis = value[field]
    if (typeof axis !== 'string' || !(ASSET_PROFILE_AXES as readonly string[]).includes(axis)) {
      if (field in value) {
        pushIssue(
          issues,
          `${path}.${field}`,
          `assetProfile.${field} must be one of ${ASSET_PROFILE_AXES.join(', ')}`,
        )
      }
      return undefined
    }
    return axis.slice(1)
  }
  const forwardAxis = axisOf('forward')
  const rightAxis = axisOf('right')
  if (forwardAxis !== undefined && rightAxis !== undefined && forwardAxis === rightAxis) {
    pushIssue(
      issues,
      `${path}.right`,
      'assetProfile.forward and assetProfile.right must be distinct orthogonal axes (not the same or opposite)',
    )
  }
  if ('origin' in value) {
    const origin = value.origin
    if (!isPlainRecord(origin)) {
      pushIssue(issues, `${path}.origin`, 'assetProfile.origin must be an object record')
    } else {
      for (const key of Object.keys(origin)) {
        if (key !== 'position' && key !== 'label') {
          pushIssue(issues, `${path}.origin.${key}`, `unknown assetProfile.origin field "${key}"`)
        }
      }
      const position = origin.position
      if (
        !Array.isArray(position) ||
        position.length !== 3 ||
        !position.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        pushIssue(
          issues,
          `${path}.origin.position`,
          'assetProfile.origin.position must be an array of exactly 3 finite numbers',
        )
      }
      if (!isProfileText(origin.label)) {
        pushIssue(
          issues,
          `${path}.origin.label`,
          `assetProfile.origin.label must be a nonblank string of at most ${MAX_ASSET_PROFILE_TEXT_CODEPOINTS} code points`,
        )
      }
    }
  }
  return issues
}

/**
 * Attachment socket / placement marker (A2, lowpoly-modler-3vw.2):
 * an empty unit-scale group carrying `extras.socket`. The socket name
 * is the group's display name (kept identical on the group record).
 */
export const ASSET_SOCKET_ROLES = [
  'mount',
  'ground-contact',
  'hitch',
  'placement',
] as const
export type AssetSocketRole = (typeof ASSET_SOCKET_ROLES)[number]

export interface AssetSocket {
  version: 1
  name: string
  role: AssetSocketRole
  spanM?: number
}

/**
 * Validate one socket extras record (A2): exact keys
 * `{version, name, role, spanM?}`, version 1, nonblank name of at most
 * {@link MAX_ASSET_PROFILE_TEXT_CODEPOINTS} code points (optionally
 * required to equal the carrying group's name), a known role, and a
 * finite positive spanM when present.
 */
export function validateAssetSocket(
  value: unknown,
  path: string,
  expectedName?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!isPlainRecord(value)) {
    pushIssue(issues, path, 'expected a socket object record')
    return issues
  }
  const expectedKeys = ['version', 'name', 'role', 'spanM']
  for (const key of Object.keys(value)) {
    if (!expectedKeys.includes(key)) {
      pushIssue(issues, `${path}.${key}`, `unknown socket field "${key}"`)
    }
  }
  for (const key of ['version', 'name', 'role']) {
    if (!(key in value)) {
      pushIssue(issues, `${path}.${key}`, `socket.${key} is required`)
    }
  }
  if ('version' in value && value.version !== 1) {
    pushIssue(issues, `${path}.version`, 'socket.version must be 1')
  }
  if ('name' in value) {
    if (!isProfileText(value.name)) {
      pushIssue(
        issues,
        `${path}.name`,
        `socket.name must be a nonblank string of at most ${MAX_ASSET_PROFILE_TEXT_CODEPOINTS} code points`,
      )
    } else if (expectedName !== undefined && value.name !== expectedName) {
      pushIssue(
        issues,
        `${path}.name`,
        `socket.name must equal the group name "${expectedName}"`,
      )
    }
  }
  if (
    'role' in value &&
    (typeof value.role !== 'string' ||
      !(ASSET_SOCKET_ROLES as readonly string[]).includes(value.role))
  ) {
    pushIssue(
      issues,
      `${path}.role`,
      `socket.role must be one of ${ASSET_SOCKET_ROLES.join(', ')}`,
    )
  }
  if (
    'spanM' in value &&
    (typeof value.spanM !== 'number' ||
      !Number.isFinite(value.spanM) ||
      value.spanM <= 0)
  ) {
    pushIssue(issues, `${path}.spanM`, 'socket.spanM must be a finite number > 0')
  }
  return issues
}

/**
 * Read the validated socket contract from a group-like record, or null
 * when the group carries no (valid) socket. Used by editor guides and
 * Shared Rig recapture exclusion; load validation is stricter (invalid
 * socket extras reject the archive outright).
 */
export function socketOf(group: {
  name?: unknown
  extras?: unknown
}): AssetSocket | null {
  if (!isPlainRecord(group.extras)) {
    return null
  }
  const socket = (group.extras as Record<string, unknown>).socket
  if (socket === undefined) {
    return null
  }
  const expectedName = typeof group.name === 'string' ? group.name : undefined
  if (validateAssetSocket(socket, 'socket', expectedName).length > 0) {
    return null
  }
  const record = socket as unknown as AssetSocket
  return {
    version: 1,
    name: record.name,
    role: record.role,
    ...(record.spanM !== undefined ? { spanM: record.spanM } : {}),
  }
}

/** Deep-clone a validated extras record (JSON values only). */
export function cloneJsonRecord(record: JsonRecord): JsonRecord {
  const cloneValue = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) {
      return value.map(cloneValue)
    }
    if (value !== null && typeof value === 'object') {
      const out: JsonRecord = {}
      for (const key of Object.keys(value)) {
        out[key] = cloneValue((value as JsonRecord)[key] as JsonValue)
      }
      return out
    }
    return value
  }
  return cloneValue(record) as JsonRecord
}

function readArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): unknown[] {
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected an array')
    return []
  }

  return value
}

function validateId(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): value is string {
  if (!isNonEmptyString(value)) {
    pushIssue(issues, path, 'expected a non-empty string id')
    return false
  }

  return true
}

function validateVec3(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z } object')
    return
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateQuaternion(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z, w } object')
    return
  }

  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateRgba(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!Array.isArray(value) || value.length !== 4) {
    pushIssue(issues, path, 'expected an [r, g, b, a] tuple')
    return
  }

  value.forEach((channel, index) => {
    if (
      !Number.isInteger(channel) ||
      (channel as number) < 0 ||
      (channel as number) > 255
    ) {
      pushIssue(
        issues,
        `${path}[${index}]`,
        'expected an integer in the 0-255 range',
      )
    }
  })
}

function validateNode(
  value: Record<string, unknown>,
  path: string,
  issues: ValidationIssue[],
  nodeIds: Set<string>,
): void {
  if (validateId(value.id, `${path}.id`, issues)) {
    if (nodeIds.has(value.id)) {
      pushIssue(issues, `${path}.id`, `duplicate node id "${value.id}"`)
    }
    nodeIds.add(value.id)
  }

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, `${path}.name`, 'expected a non-empty name')
  }

  validateVec3(value.position, `${path}.position`, issues)
  validateQuaternion(value.rotation, `${path}.rotation`, issues)
  validateVec3(value.scale, `${path}.scale`, issues)
  validateVec3(value.pivot, `${path}.pivot`, issues)
}

function validateParentGroup(
  value: unknown,
  path: string,
  groupIds: Set<string>,
  issues: ValidationIssue[],
): string | null {
  if (value === null) {
    return null
  }

  if (!isNonEmptyString(value)) {
    pushIssue(issues, path, 'expected a group id or null')
    return null
  }

  if (!groupIds.has(value)) {
    pushIssue(issues, path, `references unknown parent group "${value}"`)
  }

  return value
}

function reportGroupCycles(
  parentById: Map<string, string>,
  parentPathById: Map<string, string>,
  issues: ValidationIssue[],
): void {
  const state = new Map<string, 'visiting' | 'done'>()
  const reported = new Set<string>()

  const visit = (id: string, trail: string[]): void => {
    const current = state.get(id)
    if (current === 'done') {
      return
    }

    if (current === 'visiting') {
      const start = trail.indexOf(id)
      const cycle = [...trail.slice(start), id]
      const key = [...cycle].sort().join('\u0000')
      if (!reported.has(key)) {
        reported.add(key)
        pushIssue(
          issues,
          parentPathById.get(id) ?? 'groups',
          `group hierarchy cycle detected: ${cycle.join(' -> ')}`,
        )
      }
      return
    }

    state.set(id, 'visiting')
    trail.push(id)
    const parentId = parentById.get(id)
    if (parentId !== undefined) {
      visit(parentId, trail)
    }
    trail.pop()
    state.set(id, 'done')
  }

  for (const id of parentById.keys()) {
    visit(id, [])
  }
}

function validateMesh(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  partVertexIds: Set<string>,
  allVertexIds: Set<string>,
  allFaceIds: Set<string>,
  textureRefs: Array<{ textureId: string; path: string }>,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a mesh object with vertices and faces')
    return
  }

  const vertices = readArray(value.vertices, `${path}.vertices`, issues)
  const faces = readArray(value.faces, `${path}.faces`, issues)

  vertices.forEach((vertex, index) => {
    const vertexPath = `${path}.vertices[${index}]`
    if (!isRecord(vertex)) {
      pushIssue(issues, vertexPath, 'expected a vertex object')
      return
    }

    if (validateId(vertex.id, `${vertexPath}.id`, issues)) {
      if (partVertexIds.has(vertex.id)) {
        pushIssue(
          issues,
          `${vertexPath}.id`,
          `duplicate vertex id "${vertex.id}" in part mesh`,
        )
      }
      if (allVertexIds.has(vertex.id)) {
        pushIssue(
          issues,
          `${vertexPath}.id`,
          `duplicate vertex id "${vertex.id}" across parts`,
        )
      }
      partVertexIds.add(vertex.id)
      allVertexIds.add(vertex.id)
    }

    validateVec3(vertex.position, `${vertexPath}.position`, issues)
  })

  faces.forEach((face, index) => {
    const facePath = `${path}.faces[${index}]`
    if (!isRecord(face)) {
      pushIssue(issues, facePath, 'expected a face object')
      return
    }

    if (validateId(face.id, `${facePath}.id`, issues)) {
      if (allFaceIds.has(face.id)) {
        pushIssue(
          issues,
          `${facePath}.id`,
          `duplicate face id "${face.id}" across parts`,
        )
      }
      allFaceIds.add(face.id)
    }

    const vertexIds = readArray(face.vertexIds, `${facePath}.vertexIds`, issues)
    if (vertexIds.length < 3) {
      pushIssue(
        issues,
        `${facePath}.vertexIds`,
        'expected at least three corner vertex ids',
      )
    }

    vertexIds.forEach((vertexId, corner) => {
      const cornerPath = `${facePath}.vertexIds[${corner}]`
      if (!validateId(vertexId, cornerPath, issues)) {
        return
      }
      if (!partVertexIds.has(vertexId)) {
        pushIssue(
          issues,
          cornerPath,
          `references unknown vertex "${vertexId}" in this part mesh`,
        )
      }
    })

    validateRgba(face.baseColor, `${facePath}.baseColor`, issues)

    if (
      face.materialId !== undefined &&
      face.materialId !== null &&
      !isNonEmptyString(face.materialId)
    ) {
      pushIssue(
        issues,
        `${facePath}.materialId`,
        'expected a material id or null',
      )
    }

    if (face.smoothShading !== undefined && face.smoothShading !== true) {
      pushIssue(
        issues,
        `${facePath}.smoothShading`,
        'expected true when present; omit the field for flat shading',
      )
    }
    if (face.twoSided !== undefined && face.twoSided !== true) {
      pushIssue(
        issues,
        `${facePath}.twoSided`,
        'expected true when present; omit the field for single-sided rendering',
      )
    }
    if (face.unlit !== undefined && face.unlit !== true) {
      pushIssue(
        issues,
        `${facePath}.unlit`,
        'expected true when present; omit the field for lit shading',
      )
    }
    if (face.emissive !== undefined) {
      validateEmissiveTriple(face.emissive, `${facePath}.emissive`, issues)
    }
    if (face.mapTint !== undefined) {
      validateEmissiveTriple(face.mapTint, `${facePath}.mapTint`, issues)
    }
    validateAlphaFields(face, facePath, issues)

    if (face.textureId === null) {
      if (face.slot !== null) {
        pushIssue(issues, `${facePath}.slot`, 'expected null for an untextured face')
      }
      if (face.uvs !== null) {
        pushIssue(issues, `${facePath}.uvs`, 'expected null for an untextured face')
      }
      return
    }

    if (!validateId(face.textureId, `${facePath}.textureId`, issues)) {
      pushIssue(
        issues,
        `${facePath}.textureId`,
        'expected a texture id or null',
      )
      return
    }

    textureRefs.push({ textureId: face.textureId, path: `${facePath}.textureId` })

    if (!Number.isSafeInteger(face.slot) || (face.slot as number) < 0) {
      pushIssue(
        issues,
        `${facePath}.slot`,
        'expected a non-negative integer texture slot',
      )
    }

    if (!Array.isArray(face.uvs)) {
      pushIssue(issues, `${facePath}.uvs`, 'expected one UV pair per corner')
      return
    }

    if (face.uvs.length !== vertexIds.length) {
      pushIssue(
        issues,
        `${facePath}.uvs`,
        `expected ${vertexIds.length} UV pairs for ${vertexIds.length} corners, received ${face.uvs.length}`,
      )
    }

    face.uvs.forEach((uv, corner) => {
      validateUv(uv, `${facePath}.uvs[${corner}]`, issues)
    })
  })
}

function validateUv(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a { u, v } UV pair')
    return
  }

  for (const axis of ['u', 'v'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateImportedImageSource(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  textureWidth: unknown,
  textureHeight: unknown,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected imported source image metadata')
    return
  }

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, `${path}.name`, 'expected a non-empty source image name')
  }

  if (value.uri !== null && !isNonEmptyString(value.uri)) {
    pushIssue(issues, `${path}.uri`, 'expected a source URI or null')
  }

  if (!isNonEmptyString(value.mimeType)) {
    pushIssue(issues, `${path}.mimeType`, 'expected a source image MIME type')
  } else if (
    value.mimeType !== 'image/png' &&
    value.mimeType !== 'image/jpeg'
  ) {
    pushIssue(
      issues,
      `${path}.mimeType`,
      'expected "image/png" or "image/jpeg"',
    )
  }

  if (!isPositiveInteger(value.width)) {
    pushIssue(issues, `${path}.width`, 'expected a positive integer width')
  } else if (isPositiveInteger(textureWidth) && value.width !== textureWidth) {
    pushIssue(
      issues,
      `${path}.width`,
      `expected source width ${textureWidth}, received ${value.width}`,
    )
  }

  if (!isPositiveInteger(value.height)) {
    pushIssue(issues, `${path}.height`, 'expected a positive integer height')
  } else if (isPositiveInteger(textureHeight) && value.height !== textureHeight) {
    pushIssue(
      issues,
      `${path}.height`,
      `expected source height ${textureHeight}, received ${value.height}`,
    )
  }

  if (value.wrap !== 'clamp') {
    pushIssue(issues, `${path}.wrap`, 'expected "clamp" sampling')
  }
}

const RECIPE_SIGNATURE_PATTERN = /^[0-9a-f]{16}$/

function validateAnnularRecipeParams(
  params: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(params)) {
    pushIssue(issues, path, 'expected an annular recipe params object')
    return
  }
  for (const key of Object.keys(params)) {
    if (
      key !== 'innerRadius' &&
      key !== 'outerRadius' &&
      key !== 'height' &&
      key !== 'spanDegrees' &&
      key !== 'segments' &&
      key !== 'contour' &&
      key !== 'smoothShading'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown annular recipe field "${key}"`)
    }
  }
  const positive = (field: 'innerRadius' | 'outerRadius' | 'height'): number | null => {
    const fieldValue = params[field]
    if (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue) || fieldValue <= 0) {
      pushIssue(issues, `${path}.${field}`, 'expected a finite number greater than 0')
      return null
    }
    return fieldValue
  }
  const innerRadius = positive('innerRadius')
  const outerRadius = positive('outerRadius')
  positive('height')
  if (innerRadius !== null && outerRadius !== null && !(outerRadius > innerRadius)) {
    pushIssue(
      issues,
      `${path}.outerRadius`,
      `expected outerRadius greater than innerRadius (${innerRadius})`,
    )
  }
  const span = params.spanDegrees
  if (
    typeof span !== 'number' ||
    !Number.isFinite(span) ||
    span <= 0 ||
    span > 360
  ) {
    pushIssue(issues, `${path}.spanDegrees`, 'expected a finite number in (0, 360]')
  }
  const segments = params.segments
  if (
    typeof segments !== 'number' ||
    !Number.isSafeInteger(segments) ||
    segments < 1 ||
    segments > 256
  ) {
    pushIssue(issues, `${path}.segments`, 'expected a safe integer in 1-256')
  } else if (
    typeof span === 'number' &&
    Number.isFinite(span) &&
    span > 0 &&
    !(span / segments < 180)
  ) {
    pushIssue(
      issues,
      `${path}.segments`,
      'expected each angular interval strictly below 180 degrees',
    )
  }
  if (params.smoothShading !== undefined && typeof params.smoothShading !== 'boolean') {
    pushIssue(issues, `${path}.smoothShading`, 'expected a boolean')
  }
  const contour = params.contour
  if (contour === undefined) {
    return
  }
  if (!Array.isArray(contour)) {
    pushIssue(issues, `${path}.contour`, 'expected an array of { radial, axial } points')
    return
  }
  if (contour.length < 3 || contour.length > 32) {
    pushIssue(issues, `${path}.contour`, 'expected 3-32 contour points')
  }
  contour.forEach((point, index) => {
    const pointPath = `${path}.contour[${index}]`
    if (!isRecord(point)) {
      pushIssue(issues, pointPath, 'expected a { radial, axial } point')
      return
    }
    for (const key of Object.keys(point)) {
      if (key !== 'radial' && key !== 'axial') {
        pushIssue(issues, `${pointPath}.${key}`, `unknown contour field "${key}"`)
      }
    }
    for (const axis of ['radial', 'axial'] as const) {
      const coordinate = point[axis]
      if (
        typeof coordinate !== 'number' ||
        !Number.isFinite(coordinate) ||
        coordinate < 0 ||
        coordinate > 1
      ) {
        pushIssue(issues, `${pointPath}.${axis}`, 'expected a finite number in 0..1')
      }
    }
  })
}

/** Validate one normalized persisted longitudinal-loft section record. */
function validateLongitudinalLoftSectionParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  extraKeys: readonly string[] = [],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a longitudinal loft section object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'shape' &&
      key !== 'width' &&
      key !== 'upperHeight' &&
      key !== 'lowerHeight' &&
      key !== 'offsetX' &&
      key !== 'offsetY' &&
      key !== 'rotationDegrees' &&
      key !== 'exponent' &&
      !extraKeys.includes(key)
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown longitudinal loft section field "${key}"`)
    }
  }
  let shape: LongitudinalLoftSectionShape = 'superellipse'
  if (value.shape !== undefined) {
    if (value.shape !== 'ellipse' && value.shape !== 'superellipse') {
      pushIssue(issues, `${path}.shape`, 'expected "ellipse" or "superellipse"')
    } else {
      shape = value.shape
    }
  }
  for (const field of ['width', 'upperHeight', 'lowerHeight'] as const) {
    const fieldValue = value[field]
    if (
      typeof fieldValue !== 'number' ||
      !Number.isFinite(fieldValue) ||
      fieldValue <= 0
    ) {
      pushIssue(issues, `${path}.${field}`, 'expected a finite number greater than 0')
    }
  }
  for (const field of ['offsetX', 'offsetY', 'rotationDegrees'] as const) {
    if (value[field] !== undefined) {
      if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) {
        pushIssue(issues, `${path}.${field}`, 'expected a finite number')
      }
    }
  }
  if (value.exponent !== undefined) {
    const exponent = value.exponent
    if (typeof exponent !== 'number' || !Number.isFinite(exponent)) {
      pushIssue(issues, `${path}.exponent`, 'expected a finite number')
    } else if (exponent < 0.25 || exponent > 4) {
      pushIssue(issues, `${path}.exponent`, 'expected a number in the 0.25-4 range')
    } else if (shape === 'ellipse' && exponent !== 1) {
      pushIssue(issues, `${path}.exponent`, 'ellipse sections have exponent 1')
    }
  } else if (shape === 'ellipse') {
    // An omitted exponent resolves to 1, so it satisfies the ellipse rule.
  }
}

/** Validate one persisted longitudinal-loft parameter record. */
function validateLongitudinalLoftRecipeParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a longitudinal loft params object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'stations' &&
      key !== 'segments' &&
      key !== 'axis' &&
      key !== 'interpolation' &&
      key !== 'subdivisions' &&
      key !== 'caps' &&
      key !== 'smoothShading'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown longitudinal loft recipe field "${key}"`)
    }
  }
  const segments = value.segments
  if (
    typeof segments !== 'number' ||
    !Number.isSafeInteger(segments) ||
    segments < 3 ||
    segments > 32
  ) {
    pushIssue(issues, `${path}.segments`, 'expected a safe integer in 3-32')
  }
  if (value.axis !== 'x' && value.axis !== 'y' && value.axis !== 'z') {
    pushIssue(issues, `${path}.axis`, 'expected "x", "y" or "z"')
  }
  const interpolation = value.interpolation
  if (
    interpolation !== 'linear' &&
    interpolation !== 'smooth' &&
    interpolation !== 'catmull-rom' &&
    interpolation !== 'bezier'
  ) {
    pushIssue(
      issues,
      `${path}.interpolation`,
      'expected "linear", "smooth", "catmull-rom" or "bezier"',
    )
  }
  if (typeof value.caps !== 'boolean') {
    pushIssue(issues, `${path}.caps`, 'expected a boolean')
  }
  if (typeof value.smoothShading !== 'boolean') {
    pushIssue(issues, `${path}.smoothShading`, 'expected a boolean')
  }
  const stations = value.stations
  let stationCount: number | null = null
  if (!Array.isArray(stations)) {
    pushIssue(issues, `${path}.stations`, 'expected an array of stations')
  } else if (stations.length < 2 || stations.length > 32) {
    pushIssue(issues, `${path}.stations`, 'expected 2-32 stations')
    stationCount = stations.length
  } else {
    stationCount = stations.length
  }
  if (Array.isArray(stations)) {
    let previousAt: number | null = null
    stations.forEach((station, index) => {
      const stationPath = `${path}.stations[${index}]`
      if (!isRecord(station)) {
        pushIssue(issues, stationPath, 'expected a station object')
        return
      }
      const at = station.at
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        pushIssue(issues, `${stationPath}.at`, 'expected a finite number')
      } else {
        if (previousAt !== null && !(at > previousAt)) {
          pushIssue(
            issues,
            `${stationPath}.at`,
            `station at values must strictly increase; got ${at} after ${previousAt}`,
          )
        }
        previousAt = at
      }
      validateLongitudinalLoftSectionParams(
        station,
        stationPath,
        issues,
        ['at', 'in', 'out'],
      )
      for (const handle of ['in', 'out'] as const) {
        if (station[handle] !== undefined) {
          validateLongitudinalLoftSectionParams(
            station[handle],
            `${stationPath}.${handle}`,
            issues,
          )
        }
      }
    })
    if (interpolation === 'bezier') {
      for (let index = 0; index < stations.length - 1; index += 1) {
        const left = stations[index]
        const right = stations[index + 1]
        if (isRecord(left) && left.out === undefined) {
          pushIssue(
            issues,
            `${path}.stations[${index}].out`,
            'bezier interpolation needs an outgoing control section',
          )
        }
        if (isRecord(right) && right.in === undefined) {
          pushIssue(
            issues,
            `${path}.stations[${index + 1}].in`,
            'bezier interpolation needs an incoming control section',
          )
        }
      }
    }
  }
  const subdivisions = value.subdivisions
  if (!Array.isArray(subdivisions)) {
    pushIssue(issues, `${path}.subdivisions`, 'expected an array of per-gap intervals')
  } else {
    if (stationCount !== null && subdivisions.length !== Math.max(stationCount - 1, 0)) {
      pushIssue(
        issues,
        `${path}.subdivisions`,
        `expected one interval count per station gap (${Math.max((stationCount ?? 1) - 1, 0)}); got ${subdivisions.length}`,
      )
    }
    let total = 0
    subdivisions.forEach((count, index) => {
      if (
        typeof count !== 'number' ||
        !Number.isSafeInteger(count) ||
        count < 1
      ) {
        pushIssue(
          issues,
          `${path}.subdivisions[${index}]`,
          'expected a positive integer interval count',
        )
      } else {
        total += count
      }
    })
    if (total < 1 || total > 256) {
      pushIssue(issues, `${path}.subdivisions`, 'expected total intervals in 1-256')
    }
  }
}

/** Validate one persisted paired control-surface net record. */
function validatePairedControlSurfaceNetParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a paired control surface net object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'points' &&
      key !== 'uSegments' &&
      key !== 'vSegments' &&
      key !== 'wrapU' &&
      key !== 'wrapV' &&
      key !== 'interpolation' &&
      key !== 'smoothShading' &&
      key !== 'scale' &&
      key !== 'baseColor'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown paired surface field "${key}"`)
    }
  }
  const points = value.points
  let rows = 0
  let cols = 0
  if (!Array.isArray(points) || points.length < 2 || points.length > 32) {
    pushIssue(issues, `${path}.points`, 'expected 2-32 control rows')
  } else {
    rows = points.length
    points.forEach((row, u) => {
      const rowPath = `${path}.points[${u}]`
      if (!Array.isArray(row) || row.length < 2 || row.length > 32) {
        pushIssue(issues, rowPath, 'expected 2-32 control columns')
        return
      }
      if (cols === 0) cols = row.length
      else if (row.length !== cols) {
        pushIssue(issues, rowPath, 'ragged control net: expected equal column counts')
      }
      row.forEach((point, v) => {
        const pointPath = `${rowPath}[${v}]`
        if (
          !Array.isArray(point) ||
          point.length !== 3 ||
          point.some((component) => !isFiniteNumber(component))
        ) {
          pushIssue(issues, pointPath, 'expected a finite [x, y, z] triple')
        }
      })
    })
  }
  for (const field of ['uSegments', 'vSegments'] as const) {
    const segments = value[field]
    if (
      typeof segments !== 'number' ||
      !Number.isSafeInteger(segments) ||
      segments < 1 ||
      segments > 256
    ) {
      pushIssue(issues, `${path}.${field}`, 'expected a safe integer in 1-256')
    }
  }
  for (const field of ['wrapU', 'wrapV'] as const) {
    if (typeof value[field] !== 'boolean') {
      pushIssue(issues, `${path}.${field}`, 'expected a boolean')
    }
  }
  if (value.wrapU === true) {
    if (rows !== 0 && rows < 3) {
      pushIssue(issues, `${path}.wrapU`, 'a wrapped U axis needs at least 3 controls')
    }
    if (typeof value.uSegments === 'number' && value.uSegments < 3) {
      pushIssue(issues, `${path}.wrapU`, 'a wrapped U axis needs at least 3 samples')
    }
  }
  if (value.wrapV === true) {
    if (cols !== 0 && cols < 3) {
      pushIssue(issues, `${path}.wrapV`, 'a wrapped V axis needs at least 3 controls')
    }
    if (typeof value.vSegments === 'number' && value.vSegments < 3) {
      pushIssue(issues, `${path}.wrapV`, 'a wrapped V axis needs at least 3 samples')
    }
  }
  if (value.interpolation !== 'linear' && value.interpolation !== 'catmull-rom') {
    pushIssue(issues, `${path}.interpolation`, 'expected "linear" or "catmull-rom"')
  }
  if (typeof value.smoothShading !== 'boolean') {
    pushIssue(issues, `${path}.smoothShading`, 'expected a boolean')
  }
  if (isRecord(value.scale)) {
    for (const axis of ['x', 'y', 'z'] as const) {
      const component = value.scale[axis]
      if (!isFiniteNumber(component) || component <= 0) {
        pushIssue(
          issues,
          `${path}.scale.${axis}`,
          'expected a finite positive scale component',
        )
      }
    }
  } else {
    pushIssue(issues, `${path}.scale`, 'expected an { x, y, z } scale object')
  }
  if (value.baseColor !== undefined) {
    validateRgba(value.baseColor, `${path}.baseColor`, issues)
  }
}

/** Validate one persisted paired-control-surface parameter record. */
function validatePairedControlSurfacesRecipeParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected paired control surface params object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'hullPartId' &&
      key !== 'station' &&
      key !== 'mirrorAxis' &&
      key !== 'offset' &&
      key !== 'mountingBasis' &&
      key !== 'idPrefix' &&
      key !== 'surface'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown paired control surface field "${key}"`)
    }
  }
  validateId(value.hullPartId, `${path}.hullPartId`, issues)
  if (
    typeof value.station !== 'number' ||
    !Number.isFinite(value.station) ||
    value.station < 0 ||
    value.station > 1
  ) {
    pushIssue(issues, `${path}.station`, 'expected a finite number in 0..1')
  }
  if (value.mirrorAxis !== 'x' && value.mirrorAxis !== 'y' && value.mirrorAxis !== 'z') {
    pushIssue(issues, `${path}.mirrorAxis`, 'expected "x", "y" or "z"')
  }
  validateVec3(value.offset, `${path}.offset`, issues)
  validateQuaternion(value.mountingBasis, `${path}.mountingBasis`, issues)
  const mountingBasis = value.mountingBasis
  if (
    isRecord(mountingBasis) &&
    ['x', 'y', 'z', 'w'].every((axis) => isFiniteNumber(mountingBasis[axis]))
  ) {
    const basis = mountingBasis as Record<string, number>
    const length = Math.hypot(basis.x, basis.y, basis.z, basis.w)
    if (!(length > 1e-8)) {
      pushIssue(issues, `${path}.mountingBasis`, 'expected a non-zero quaternion')
    }
  }
  validateId(value.idPrefix, `${path}.idPrefix`, issues)
  validatePairedControlSurfaceNetParams(value.surface, `${path}.surface`, issues)
}

/** Validate the static ownership records of one paired assembly recipe. */
function validatePairedControlSurfacesOwnership(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  sourceGroupId: unknown,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an ownership object')
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'root' && key !== 'mounts') {
      pushIssue(issues, `${path}.${key}`, `unknown ownership field "${key}"`)
    }
  }
  if (!isRecord(value.root)) {
    pushIssue(issues, `${path}.root`, 'expected a root pose object')
  } else {
    for (const key of Object.keys(value.root)) {
      if (key !== 'position' && key !== 'rotation' && key !== 'scale') {
        pushIssue(issues, `${path}.root.${key}`, `unknown root pose field "${key}"`)
      }
    }
    validateVec3(value.root.position, `${path}.root.position`, issues)
    validateQuaternion(value.root.rotation, `${path}.root.rotation`, issues)
    validateVec3(value.root.scale, `${path}.root.scale`, issues)
  }
  if (!Array.isArray(value.mounts) || value.mounts.length !== 2) {
    pushIssue(issues, `${path}.mounts`, 'expected exactly two mount records (port and starboard)')
    return
  }
  const seenSides = new Set<string>()
  const seenGroupIds = new Set<string>()
  const seenPartIds = new Set<string>()
  value.mounts.forEach((mount, mountIndex) => {
    const mountPath = `${path}.mounts[${mountIndex}]`
    if (!isRecord(mount)) {
      pushIssue(issues, mountPath, 'expected a mount record object')
      return
    }
    for (const key of Object.keys(mount)) {
      if (
        key !== 'side' &&
        key !== 'mountGroupId' &&
        key !== 'surfacePartId' &&
        key !== 'position' &&
        key !== 'rotation' &&
        key !== 'scale'
      ) {
        pushIssue(issues, `${mountPath}.${key}`, `unknown mount field "${key}"`)
      }
    }
    if (mount.side !== 'port' && mount.side !== 'starboard') {
      pushIssue(issues, `${mountPath}.side`, 'expected "port" or "starboard"')
    } else if (seenSides.has(mount.side)) {
      pushIssue(issues, `${mountPath}.side`, `duplicate side "${mount.side}"`)
    } else {
      seenSides.add(mount.side)
    }
    if (validateId(mount.mountGroupId, `${mountPath}.mountGroupId`, issues)) {
      if (seenGroupIds.has(mount.mountGroupId)) {
        pushIssue(issues, `${mountPath}.mountGroupId`, `duplicate mount group "${mount.mountGroupId}"`)
      }
      seenGroupIds.add(mount.mountGroupId)
      if (mount.mountGroupId === sourceGroupId) {
        pushIssue(issues, `${mountPath}.mountGroupId`, 'mount group must not equal the recipe root group')
      }
    }
    if (validateId(mount.surfacePartId, `${mountPath}.surfacePartId`, issues)) {
      if (seenPartIds.has(mount.surfacePartId)) {
        pushIssue(issues, `${mountPath}.surfacePartId`, `duplicate surface part "${mount.surfacePartId}"`)
      }
      seenPartIds.add(mount.surfacePartId)
    }
    validateVec3(mount.position, `${mountPath}.position`, issues)
    validateQuaternion(mount.rotation, `${mountPath}.rotation`, issues)
    validateVec3(mount.scale, `${mountPath}.scale`, issues)
  })
}

/**
 * Validate one radial spoke template: a centered primitive part inside the
 * source subtree plus the fit endpoints/insets.
 */
function validateRadialAssemblySpokeParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a radial spoke params object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'partId' &&
      key !== 'axis' &&
      key !== 'ringOffset' &&
      key !== 'hubInset' &&
      key !== 'ringInset'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown radial spoke field "${key}"`)
    }
  }
  validateId(value.partId, `${path}.partId`, issues)
  validateVec3(value.axis, `${path}.axis`, issues)
  validateVec3(value.ringOffset, `${path}.ringOffset`, issues)
  for (const field of ['hubInset', 'ringInset'] as const) {
    const inset = value[field]
    if (
      typeof inset !== 'number' ||
      !Number.isFinite(inset) ||
      inset < 0
    ) {
      pushIssue(issues, `${path}.${field}`, 'expected a finite number >= 0')
    }
  }
}

/** Validate one persisted radial-assembly parameter record. */
function validateRadialAssemblyRecipeParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a radial assembly params object')
    return
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'axis' &&
      key !== 'pivot' &&
      key !== 'sweepDegrees' &&
      key !== 'count' &&
      key !== 'phaseDegrees' &&
      key !== 'alignRotation' &&
      key !== 'includeSource' &&
      key !== 'idPrefix' &&
      key !== 'spoke'
    ) {
      pushIssue(issues, `${path}.${key}`, `unknown radial assembly field "${key}"`)
    }
  }
  if (value.axis !== 'x' && value.axis !== 'y' && value.axis !== 'z') {
    pushIssue(issues, `${path}.axis`, 'expected one of "x", "y", "z"')
  }
  validateVec3(value.pivot, `${path}.pivot`, issues)
  const sweep = value.sweepDegrees
  if (
    typeof sweep !== 'number' ||
    !Number.isFinite(sweep) ||
    Math.abs(sweep) > 360
  ) {
    pushIssue(issues, `${path}.sweepDegrees`, 'expected a finite sweep in -360..360')
  }
  const count = value.count
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 256
  ) {
    pushIssue(issues, `${path}.count`, 'expected a safe integer in 1-256')
  }
  if (typeof value.phaseDegrees !== 'number' || !Number.isFinite(value.phaseDegrees)) {
    pushIssue(issues, `${path}.phaseDegrees`, 'expected a finite number')
  }
  for (const field of ['alignRotation', 'includeSource'] as const) {
    if (typeof value[field] !== 'boolean') {
      pushIssue(issues, `${path}.${field}`, 'expected a boolean')
    }
  }
  validateId(value.idPrefix, `${path}.idPrefix`, issues)
  if (value.spoke !== undefined) {
    validateRadialAssemblySpokeParams(value.spoke, `${path}.spoke`, issues)
  }
}

/** Validate the stable slot ownership of one radial assembly. */
function validateRadialAssemblyOwnership(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  sourceGroupId: unknown,
  includeSource: unknown,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an ownership object')
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'slots') {
      pushIssue(issues, `${path}.${key}`, `unknown ownership field "${key}"`)
    }
  }
  if (!Array.isArray(value.slots)) {
    pushIssue(issues, `${path}.slots`, 'expected an array of radial slots')
    return
  }
  if (value.slots.length === 0) {
    pushIssue(issues, `${path}.slots`, 'expected at least one radial slot')
  }
  const seenSteps = new Set<number>()
  const seenRootIds = new Set<string>()
  const seenNodeIds = new Set<string>()
  let sawSourceSlot = false
  value.slots.forEach((slot, slotIndex) => {
    const slotPath = `${path}.slots[${slotIndex}]`
    if (!isRecord(slot)) {
      pushIssue(issues, slotPath, 'expected a radial slot object')
      return
    }
    for (const key of Object.keys(slot)) {
      if (key !== 'step' && key !== 'copyRootId' && key !== 'nodes') {
        pushIssue(issues, `${slotPath}.${key}`, `unknown radial slot field "${key}"`)
      }
    }
    const step = slot.step
    if (
      typeof step !== 'number' ||
      !Number.isSafeInteger(step) ||
      step < 0 ||
      step > 255
    ) {
      pushIssue(issues, `${slotPath}.step`, 'expected a safe integer step in 0-255')
    } else if (seenSteps.has(step)) {
      pushIssue(issues, `${slotPath}.step`, `duplicate radial slot step ${step}`)
    } else {
      seenSteps.add(step)
      if (step === 0) {
        sawSourceSlot = true
        if (includeSource === true && slot.copyRootId !== sourceGroupId) {
          pushIssue(
            issues,
            `${slotPath}.copyRootId`,
            'expected the source slot root to match sourceGroupId',
          )
        }
      } else if (step > 0 && slot.copyRootId === sourceGroupId) {
        pushIssue(
          issues,
          `${slotPath}.copyRootId`,
          'only the included source slot may own the source group id',
        )
      }
    }
    if (validateId(slot.copyRootId, `${slotPath}.copyRootId`, issues)) {
      if (seenRootIds.has(slot.copyRootId)) {
        pushIssue(
          issues,
          `${slotPath}.copyRootId`,
          `duplicate radial slot root "${slot.copyRootId}"`,
        )
      }
      seenRootIds.add(slot.copyRootId)
    }
    if (!Array.isArray(slot.nodes) || slot.nodes.length === 0) {
      pushIssue(issues, `${slotPath}.nodes`, 'expected at least one owned node')
      return
    }
    let rootOwned = false
    slot.nodes.forEach((node, nodeIndex) => {
      const nodePath = `${slotPath}.nodes[${nodeIndex}]`
      if (!isRecord(node)) {
        pushIssue(issues, nodePath, 'expected a radial slot node object')
        return
      }
      for (const key of Object.keys(node)) {
        if (
          key !== 'sourceId' &&
          key !== 'nodeId' &&
          key !== 'position' &&
          key !== 'rotation' &&
          key !== 'scale' &&
          key !== 'mesh' &&
          key !== 'appearance'
        ) {
          pushIssue(issues, `${nodePath}.${key}`, `unknown radial slot node field "${key}"`)
        }
      }
      validateId(node.sourceId, `${nodePath}.sourceId`, issues)
      if (validateId(node.nodeId, `${nodePath}.nodeId`, issues)) {
        if (seenNodeIds.has(node.nodeId)) {
          pushIssue(issues, `${nodePath}.nodeId`, `duplicate owned node "${node.nodeId}"`)
        }
        seenNodeIds.add(node.nodeId)
        if (node.nodeId === slot.copyRootId) {
          rootOwned = true
        }
      }
      validateVec3(node.position, `${nodePath}.position`, issues)
      validateQuaternion(node.rotation, `${nodePath}.rotation`, issues)
      validateVec3(node.scale, `${nodePath}.scale`, issues)
      for (const digest of ['mesh', 'appearance'] as const) {
        if (
          node[digest] !== undefined &&
          (typeof node[digest] !== 'string' ||
            !RECIPE_SIGNATURE_PATTERN.test(node[digest] as string))
        ) {
          pushIssue(
            issues,
            `${nodePath}.${digest}`,
            'expected a 16-character lowercase hexadecimal signature',
          )
        }
      }
    })
    if (!rootOwned) {
      pushIssue(
        issues,
        `${slotPath}.nodes`,
        'expected the owned nodes to include the slot copy root',
      )
    }
  })
  if (includeSource === true && !sawSourceSlot) {
    pushIssue(
      issues,
      `${path}.slots`,
      'expected an included source slot (step 0) when includeSource is true',
    )
  }
  if (includeSource === false && sawSourceSlot) {
    pushIssue(
      issues,
      `${path}.slots`,
      'expected no source slot (step 0) when includeSource is false',
    )
  }
}

function validateCurvedArmorFinite(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  message: string,
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    pushIssue(issues, path, message)
  }
}

function validateCurvedArmorPlacement(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a generated placement object')
    return
  }
  for (const key of Object.keys(value)) {
    switch (key) {
      case 'childId':
      case 'bindingId':
      case 'position':
      case 'rotation':
      case 'scale':
      case 'supportPoint':
      case 'worldPoint':
      case 'tangent':
      case 'normal':
      case 'bitangent':
      case 'facetId':
      case 'clearance':
      case 'thetaUnwrapped':
      case 'preservedManualEdit':
        break
      default:
        pushIssue(issues, `${path}.${key}`, `unknown placement field "${key}"`)
    }
  }
  validateId(value.childId, `${path}.childId`, issues)
  validateId(value.bindingId, `${path}.bindingId`, issues)
  validateId(value.facetId, `${path}.facetId`, issues)
  for (const field of ['position', 'scale', 'supportPoint', 'worldPoint', 'tangent', 'normal', 'bitangent'] as const) {
    validateVec3(value[field], `${path}.${field}`, issues)
  }
  validateQuaternion(value.rotation, `${path}.rotation`, issues)
  validateCurvedArmorFinite(value.clearance, `${path}.clearance`, issues, 'expected a finite clearance number')
  if (value.thetaUnwrapped !== undefined) {
    validateCurvedArmorFinite(value.thetaUnwrapped, `${path}.thetaUnwrapped`, issues, 'expected a finite thetaUnwrapped number')
  }
  if (value.preservedManualEdit !== undefined && typeof value.preservedManualEdit !== 'boolean') {
    pushIssue(issues, `${path}.preservedManualEdit`, 'expected a boolean')
  }
}

/** Validate the saved binding set of one curved-armor recipe (G4). */
function validateCurvedArmorRecipeParams(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a curved-armor params object')
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'bindings') {
      pushIssue(issues, `${path}.${key}`, `unknown curved-armor field "${key}"`)
    }
  }
  if (!Array.isArray(value.bindings)) {
    pushIssue(issues, `${path}.bindings`, 'expected an array of curved-armor bindings')
    return
  }
  if (value.bindings.length === 0) {
    pushIssue(issues, `${path}.bindings`, 'expected at least one curved-armor binding')
  }
  if (value.bindings.length > 256) {
    pushIssue(issues, `${path}.bindings`, 'expected at most 256 curved-armor bindings')
  }
  const seenBindingIds = new Set<string>()
  const seenChildIds = new Set<string>()
  value.bindings.forEach((binding, bindingIndex) => {
    const bindingPath = `${path}.bindings[${bindingIndex}]`
    if (!isRecord(binding)) {
      pushIssue(issues, bindingPath, 'expected a curved-armor binding object')
      return
    }
    for (const key of Object.keys(binding)) {
      switch (key) {
        case 'version':
        case 'id':
        case 'childId':
        case 'supportId':
        case 'kind':
        case 'anchor':
        case 'clearance':
        case 'offset':
        case 'twistDegrees':
        case 'childScale':
        case 'initialTangent':
        case 'cylinder':
        case 'order':
        case 'dependsOnBindingIds':
        case 'strictAnchorPositions':
        case 'lastGeneratedPlacement':
        case 'manualPinAwaitingReflow':
          break
        default:
          pushIssue(issues, `${bindingPath}.${key}`, `unknown binding field "${key}"`)
      }
    }
    if (binding.version !== CURVED_ARMOR_RECIPE_VERSION) {
      pushIssue(issues, `${bindingPath}.version`, `expected curved-armor binding version ${CURVED_ARMOR_RECIPE_VERSION}`)
    }
    if (validateId(binding.id, `${bindingPath}.id`, issues)) {
      if (seenBindingIds.has(binding.id)) {
        pushIssue(issues, `${bindingPath}.id`, `duplicate binding id "${binding.id}"`)
      }
      seenBindingIds.add(binding.id)
    }
    if (validateId(binding.childId, `${bindingPath}.childId`, issues)) {
      if (seenChildIds.has(binding.childId)) {
        pushIssue(issues, `${bindingPath}.childId`, `duplicate bound child id "${binding.childId}"`)
      }
      seenChildIds.add(binding.childId)
    }
    validateId(binding.supportId, `${bindingPath}.supportId`, issues)
    if (binding.kind !== 'face' && binding.kind !== 'cylinder') {
      pushIssue(issues, `${bindingPath}.kind`, 'expected "face" or "cylinder"')
    }
    validateCurvedArmorFinite(binding.clearance, `${bindingPath}.clearance`, issues, 'expected a finite clearance number')
    validateVec3(binding.offset, `${bindingPath}.offset`, issues)
    validateCurvedArmorFinite(binding.twistDegrees, `${bindingPath}.twistDegrees`, issues, 'expected a finite twistDegrees number')
    validateVec3(binding.childScale, `${bindingPath}.childScale`, issues)
    validateVec3(binding.initialTangent, `${bindingPath}.initialTangent`, issues)
    if (!Number.isSafeInteger(binding.order)) {
      pushIssue(issues, `${bindingPath}.order`, 'expected a safe integer order')
    }
    // Saved face anchor.
    const anchor = binding.anchor
    if (!isRecord(anchor)) {
      pushIssue(issues, `${bindingPath}.anchor`, 'expected a saved face anchor object')
    } else {
      for (const key of Object.keys(anchor)) {
        switch (key) {
          case 'supportId':
          case 'faceId':
          case 'vertexIds':
          case 'triangleIndex':
          case 'barycentric':
          case 'initialNormal':
          case 'topologyDigest':
          case 'anchorPositionDigest':
            break
          default:
            pushIssue(issues, `${bindingPath}.anchor.${key}`, `unknown anchor field "${key}"`)
        }
      }
      if (anchor.supportId !== binding.supportId) {
        pushIssue(issues, `${bindingPath}.anchor.supportId`, 'expected the anchor supportId to match the binding supportId')
      }
      validateId(anchor.faceId, `${bindingPath}.anchor.faceId`, issues)
      if (!Array.isArray(anchor.vertexIds) || anchor.vertexIds.length !== 3) {
        pushIssue(issues, `${bindingPath}.anchor.vertexIds`, 'expected exactly 3 anchor vertex ids')
      } else {
        const seen = new Set<string>()
        anchor.vertexIds.forEach((vertexId, vertexIndex) => {
          const vertexPath = `${bindingPath}.anchor.vertexIds[${vertexIndex}]`
          if (validateId(vertexId, vertexPath, issues)) {
            if (seen.has(vertexId)) {
              pushIssue(issues, vertexPath, `duplicate anchor vertex id "${vertexId}"`)
            }
            seen.add(vertexId)
          }
        })
      }
      if (typeof anchor.triangleIndex !== 'number' || !Number.isSafeInteger(anchor.triangleIndex) || anchor.triangleIndex < 0) {
        pushIssue(issues, `${bindingPath}.anchor.triangleIndex`, 'expected a non-negative safe integer')
      }
      if (!Array.isArray(anchor.barycentric) || anchor.barycentric.length !== 3) {
        pushIssue(issues, `${bindingPath}.anchor.barycentric`, 'expected exactly 3 barycentric weights')
      } else {
        let sum = 0
        anchor.barycentric.forEach((weight, weightIndex) => {
          validateCurvedArmorFinite(weight, `${bindingPath}.anchor.barycentric[${weightIndex}]`, issues, 'expected a finite barycentric weight')
          if (typeof weight === 'number' && Number.isFinite(weight)) {
            sum += weight
            if (weight < -1e-6) {
              pushIssue(issues, `${bindingPath}.anchor.barycentric[${weightIndex}]`, 'expected barycentric weights >= 0')
            }
          }
        })
        if (Math.abs(sum - 1) > 1e-6) {
          pushIssue(issues, `${bindingPath}.anchor.barycentric`, 'expected barycentric weights to sum to 1')
        }
      }
      validateVec3(anchor.initialNormal, `${bindingPath}.anchor.initialNormal`, issues)
      for (const digest of ['topologyDigest', 'anchorPositionDigest'] as const) {
        if (typeof anchor[digest] !== 'string' || !RECIPE_SIGNATURE_PATTERN.test(anchor[digest] as string)) {
          pushIssue(issues, `${bindingPath}.anchor.${digest}`, 'expected a 16-character lowercase hexadecimal signature')
        }
      }
    }
    // Cylinder wrap parameters gate on kind.
    if (binding.kind === 'cylinder') {
      const cylinder = binding.cylinder
      if (!isRecord(cylinder)) {
        pushIssue(issues, `${bindingPath}.cylinder`, 'expected cylinder parameters for a cylinder binding')
      } else {
        for (const key of Object.keys(cylinder)) {
          if (key !== 'axis' && key !== 'centre' && key !== 'theta' && key !== 'axialNormalized' && key !== 'seamIndex') {
            pushIssue(issues, `${bindingPath}.cylinder.${key}`, `unknown cylinder field "${key}"`)
          }
        }
        if (cylinder.axis !== 'y') {
          pushIssue(issues, `${bindingPath}.cylinder.axis`, 'expected the Y cylinder axis')
        }
        if (!isRecord(cylinder.centre)) {
          pushIssue(issues, `${bindingPath}.cylinder.centre`, 'expected a cylinder centre object')
        } else {
          validateCurvedArmorFinite(cylinder.centre.x, `${bindingPath}.cylinder.centre.x`, issues, 'expected a finite centre x')
          validateCurvedArmorFinite(cylinder.centre.z, `${bindingPath}.cylinder.centre.z`, issues, 'expected a finite centre z')
        }
        validateCurvedArmorFinite(cylinder.theta, `${bindingPath}.cylinder.theta`, issues, 'expected a finite theta number')
        if (
          typeof cylinder.axialNormalized !== 'number' ||
          !Number.isFinite(cylinder.axialNormalized) ||
          cylinder.axialNormalized < 0 ||
          cylinder.axialNormalized > 1
        ) {
          pushIssue(issues, `${bindingPath}.cylinder.axialNormalized`, 'expected axialNormalized in [0, 1]')
        }
        if (cylinder.seamIndex !== undefined && (typeof cylinder.seamIndex !== 'number' || !Number.isSafeInteger(cylinder.seamIndex) || cylinder.seamIndex < 0)) {
          pushIssue(issues, `${bindingPath}.cylinder.seamIndex`, 'expected a non-negative safe integer seamIndex')
        }
      }
    } else if (binding.kind === 'face' && binding.cylinder !== undefined) {
      pushIssue(issues, `${bindingPath}.cylinder`, 'face bindings must not carry cylinder parameters')
    }
    if (binding.dependsOnBindingIds !== undefined) {
      if (!Array.isArray(binding.dependsOnBindingIds)) {
        pushIssue(issues, `${bindingPath}.dependsOnBindingIds`, 'expected an array of binding ids')
      } else {
        binding.dependsOnBindingIds.forEach((depId, depIndex) => {
          validateId(depId, `${bindingPath}.dependsOnBindingIds[${depIndex}]`, issues)
        })
      }
    }
    for (const flag of ['strictAnchorPositions', 'manualPinAwaitingReflow'] as const) {
      if (binding[flag] !== undefined && typeof binding[flag] !== 'boolean') {
        pushIssue(issues, `${bindingPath}.${flag}`, 'expected a boolean')
      }
    }
    if (binding.lastGeneratedPlacement !== undefined) {
      validateCurvedArmorPlacement(binding.lastGeneratedPlacement, `${bindingPath}.lastGeneratedPlacement`, issues)
    }
  })
}

/** Validate support/child ownership against the recipe bindings (G4). */
function validateCurvedArmorOwnership(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  params: unknown,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an ownership object')
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'supportIds' && key !== 'childIds') {
      pushIssue(issues, `${path}.${key}`, `unknown ownership field "${key}"`)
    }
  }
  const readIds = (field: 'supportIds' | 'childIds'): string[] | null => {
    const ids = value[field]
    if (!Array.isArray(ids)) {
      pushIssue(issues, `${path}.${field}`, 'expected an array of ids')
      return null
    }
    const seen = new Set<string>()
    let valid = true
    ids.forEach((id, idIndex) => {
      const idPath = `${path}.${field}[${idIndex}]`
      if (!validateId(id, idPath, issues)) {
        valid = false
        return
      }
      if (seen.has(id)) {
        pushIssue(issues, idPath, `duplicate owned id "${id}"`)
        valid = false
      }
      seen.add(id)
    })
    return valid ? (ids as string[]) : null
  }
  const supportIds = readIds('supportIds')
  const childIds = readIds('childIds')
  const bindings =
    isRecord(params) && Array.isArray(params.bindings)
      ? params.bindings.filter(isRecord)
      : []
  if (bindings.length > 0) {
    const expectedChildIds = bindings
      .map((binding) => binding.childId)
      .filter((id): id is string => typeof id === 'string')
    if (
      childIds !== null &&
      (childIds.length !== expectedChildIds.length ||
        childIds.some((id, index) => id !== expectedChildIds[index]))
    ) {
      pushIssue(issues, `${path}.childIds`, 'expected owned child ids to match the binding child ids in order')
    }
    const expectedSupportIds = [
      ...new Set(
        bindings
          .map((binding) => binding.supportId)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ].sort()
    if (
      supportIds !== null &&
      (supportIds.length !== expectedSupportIds.length ||
        supportIds.some((id, index) => id !== expectedSupportIds[index]))
    ) {
      pushIssue(issues, `${path}.supportIds`, 'expected owned support ids to be the sorted distinct binding support ids')
    }
  }
}

/**
 * Validate the opt-in procedural recipe array without touching any part.
 * Shared by the document validator and the manifest codec so malformed
 * recipes fail before a document is constructed.
 */
export function validateProceduralRecipeRecords(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (value === undefined) {
    return
  }
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected an array of procedural recipes')
    return
  }
  const recipePartIds = new Set<string>()
  const recipeSourceGroupIds = new Set<string>()
  const curvedArmorChildIds = new Set<string>()
  value.forEach((recipe, index) => {
    const recipePath = `${path}[${index}]`
    if (!isRecord(recipe)) {
      pushIssue(issues, recipePath, 'expected a procedural recipe object')
      return
    }
    const isRadial = recipe.kind === 'radial-assembly'
    const isPaired = recipe.kind === 'paired-control-surfaces'
    const isCurvedArmor = recipe.kind === 'curved-armor'
    for (const key of Object.keys(recipe)) {
      const allowed =
        key === 'kind' ||
        key === 'version' ||
        key === 'params' ||
        key === 'ownership' ||
        key === 'signature' ||
        (isRadial || isPaired
          ? key === 'sourceGroupId'
          : isCurvedArmor
            ? false
            : key === 'partId')
      if (!allowed) {
        pushIssue(issues, `${recipePath}.${key}`, `unknown procedural recipe field "${key}"`)
      }
    }
    if (!PROCEDURAL_RECIPE_KINDS.includes(recipe.kind as ProceduralRecipeKind)) {
      pushIssue(
        issues,
        `${recipePath}.kind`,
        `expected a supported recipe kind (${PROCEDURAL_RECIPE_KINDS.join(', ')})`,
      )
    }
    const kind = recipe.kind as ProceduralRecipeKind
    if (kind === 'annular-sector') {
      if (recipe.version !== ANNULAR_RECIPE_VERSION) {
        pushIssue(
          issues,
          `${recipePath}.version`,
          `expected annulus recipe version ${ANNULAR_RECIPE_VERSION}`,
        )
      }
    } else if (kind === 'longitudinal-loft') {
      if (recipe.version !== LONGITUDINAL_LOFT_RECIPE_VERSION) {
        pushIssue(
          issues,
          `${recipePath}.version`,
          `expected longitudinal loft recipe version ${LONGITUDINAL_LOFT_RECIPE_VERSION}`,
        )
      }
    } else if (kind === 'paired-control-surfaces') {
      if (recipe.version !== PAIRED_CONTROL_SURFACES_RECIPE_VERSION) {
        pushIssue(
          issues,
          `${recipePath}.version`,
          `expected paired control surfaces recipe version ${PAIRED_CONTROL_SURFACES_RECIPE_VERSION}`,
        )
      }
    } else if (kind === 'radial-assembly') {
      if (recipe.version !== RADIAL_ASSEMBLY_RECIPE_VERSION) {
        pushIssue(
          issues,
          `${recipePath}.version`,
          `expected radial assembly recipe version ${RADIAL_ASSEMBLY_RECIPE_VERSION}`,
        )
      }
    } else if (kind === 'curved-armor') {
      if (recipe.version !== CURVED_ARMOR_RECIPE_VERSION) {
        pushIssue(
          issues,
          `${recipePath}.version`,
          `expected curved armor recipe version ${CURVED_ARMOR_RECIPE_VERSION}`,
        )
      }
    }
    if (kind === 'curved-armor') {
      validateCurvedArmorRecipeParams(recipe.params, `${recipePath}.params`, issues)
      validateCurvedArmorOwnership(recipe.ownership, `${recipePath}.ownership`, issues, recipe.params)
      if (isRecord(recipe.params) && Array.isArray(recipe.params.bindings)) {
        recipe.params.bindings.forEach((binding, bindingIndex) => {
          if (!isRecord(binding) || typeof binding.childId !== 'string') {
            return
          }
          if (curvedArmorChildIds.has(binding.childId)) {
            pushIssue(
              issues,
              `${recipePath}.params.bindings[${bindingIndex}].childId`,
              `duplicate curved-armor owned child "${binding.childId}" across recipes`,
            )
          }
          curvedArmorChildIds.add(binding.childId)
        })
      }
      if (
        typeof recipe.signature !== 'string' ||
        !RECIPE_SIGNATURE_PATTERN.test(recipe.signature)
      ) {
        pushIssue(
          issues,
          `${recipePath}.signature`,
          'expected a 16-character lowercase hexadecimal signature',
        )
      }
      return
    }
    if (kind === 'radial-assembly') {
      if (validateId(recipe.sourceGroupId, `${recipePath}.sourceGroupId`, issues)) {
        if (recipeSourceGroupIds.has(recipe.sourceGroupId)) {
          pushIssue(
            issues,
            `${recipePath}.sourceGroupId`,
            `duplicate radial recipe for group "${recipe.sourceGroupId}"`,
          )
        }
        recipeSourceGroupIds.add(recipe.sourceGroupId)
      }
      validateRadialAssemblyRecipeParams(recipe.params, `${recipePath}.params`, issues)
      const params = isRecord(recipe.params) ? recipe.params : {}
      validateRadialAssemblyOwnership(
        recipe.ownership,
        `${recipePath}.ownership`,
        issues,
        recipe.sourceGroupId,
        params.includeSource,
      )
      if (
        typeof recipe.signature !== 'string' ||
        !RECIPE_SIGNATURE_PATTERN.test(recipe.signature)
      ) {
        pushIssue(
          issues,
          `${recipePath}.signature`,
          'expected a 16-character lowercase hexadecimal signature',
        )
      }
      return
    }
    if (kind === 'paired-control-surfaces') {
      if (validateId(recipe.sourceGroupId, `${recipePath}.sourceGroupId`, issues)) {
        if (recipeSourceGroupIds.has(recipe.sourceGroupId)) {
          pushIssue(
            issues,
            `${recipePath}.sourceGroupId`,
            `duplicate assembly recipe for group "${recipe.sourceGroupId}"`,
          )
        }
        recipeSourceGroupIds.add(recipe.sourceGroupId)
      }
      validatePairedControlSurfacesRecipeParams(recipe.params, `${recipePath}.params`, issues)
      validatePairedControlSurfacesOwnership(
        recipe.ownership,
        `${recipePath}.ownership`,
        issues,
        recipe.sourceGroupId,
      )
      if (
        typeof recipe.signature !== 'string' ||
        !RECIPE_SIGNATURE_PATTERN.test(recipe.signature)
      ) {
        pushIssue(
          issues,
          `${recipePath}.signature`,
          'expected a 16-character lowercase hexadecimal signature',
        )
      }
      return
    }
    if (!validateId(recipe.partId, `${recipePath}.partId`, issues)) {
      return
    }
    if (recipePartIds.has(recipe.partId)) {
      pushIssue(
        issues,
        `${recipePath}.partId`,
        `duplicate recipe for part "${recipe.partId}"`,
      )
    }
    recipePartIds.add(recipe.partId)
    if (!isRecord(recipe.ownership)) {
      pushIssue(issues, `${recipePath}.ownership`, 'expected an ownership object')
    } else {
      const ownership = recipe.ownership
      for (const key of Object.keys(ownership)) {
        if (key !== 'partId' && key !== 'vertexIds' && key !== 'faceIds') {
          pushIssue(
            issues,
            `${recipePath}.ownership.${key}`,
            `unknown ownership field "${key}"`,
          )
        }
      }
      if (ownership.partId !== recipe.partId) {
        pushIssue(
          issues,
          `${recipePath}.ownership.partId`,
          'expected the ownership partId to match the recipe partId',
        )
      }
      for (const field of ['vertexIds', 'faceIds'] as const) {
        const ids = ownership[field]
        if (!Array.isArray(ids)) {
          pushIssue(issues, `${recipePath}.ownership.${field}`, 'expected an array of ids')
          continue
        }
        const seen = new Set<string>()
        ids.forEach((id, idIndex) => {
          const idPath = `${recipePath}.ownership.${field}[${idIndex}]`
          if (!validateId(id, idPath, issues)) {
            return
          }
          if (seen.has(id)) {
            pushIssue(issues, idPath, `duplicate owned id "${id}"`)
          }
          seen.add(id)
        })
      }
    }
    if (typeof recipe.signature !== 'string' || !RECIPE_SIGNATURE_PATTERN.test(recipe.signature)) {
      pushIssue(
        issues,
        `${recipePath}.signature`,
        'expected a 16-character lowercase hexadecimal signature',
      )
    }
    if (kind === 'annular-sector') {
      validateAnnularRecipeParams(recipe.params, `${recipePath}.params`, issues)
    } else if (kind === 'longitudinal-loft') {
      validateLongitudinalLoftRecipeParams(recipe.params, `${recipePath}.params`, issues)
    }
  })
}

/**
 * Validate a candidate document and return every problem found. An empty
 * array means the document is safe to use. Paths in issues point at the
 * offending field so callers can surface actionable messages.
 */
export function validateProjectDocument(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (!isRecord(value)) {
    pushIssue(issues, '$', 'expected a project document object')
    return issues
  }

  validateId(value.id, 'id', issues)

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, 'name', 'expected a non-empty project name')
  }

  if (!isPositiveInteger(value.version)) {
    pushIssue(issues, 'version', 'expected a positive integer version')
  }

  if (value.textureSize !== undefined) {
    if (!isRecord(value.textureSize)) {
      pushIssue(issues, 'textureSize', 'expected a { width, height } object')
    } else {
      if (!isPositiveInteger(value.textureSize.width)) {
        pushIssue(
          issues,
          'textureSize.width',
          'expected a positive integer width',
        )
      }
      if (!isPositiveInteger(value.textureSize.height)) {
        pushIssue(
          issues,
          'textureSize.height',
          'expected a positive integer height',
        )
      }
    }
  }

  const groups = readArray(value.groups, 'groups', issues)
  const parts = readArray(value.parts, 'parts', issues)
  const textures = readArray(value.textures, 'textures', issues)

  // Materials are optional in older documents (absence means []); when
  // present every record needs a unique stable id, a non-empty name and a
  // valid colour. Face references are deliberately NOT required to resolve:
  // a dangling materialId is defined to fall back to baseColor.
  if (value.materials !== undefined) {
    const materials = readArray(value.materials, 'materials', issues)
    const materialIds = new Set<string>()
    materials.forEach((material, index) => {
      const path = `materials[${index}]`
      if (!isRecord(material)) {
        pushIssue(issues, path, 'expected a material object')
        return
      }
      if (validateId(material.id, `${path}.id`, issues)) {
        if (materialIds.has(material.id)) {
          pushIssue(
            issues,
            `${path}.id`,
            `duplicate material id "${material.id}"`,
          )
        }
        materialIds.add(material.id)
      }
      if (!isNonEmptyString(material.name)) {
        pushIssue(issues, `${path}.name`, 'expected a non-empty name')
      }
      validateRgba(material.color, `${path}.color`, issues)
      if (material.unlit !== undefined && typeof material.unlit !== 'boolean') {
        pushIssue(issues, `${path}.unlit`, 'expected a boolean unlit flag')
      }
      if (material.emissive !== undefined) {
        validateEmissiveTriple(material.emissive, `${path}.emissive`, issues)
      }
      if (material.emissiveStrength !== undefined) {
        const strength = material.emissiveStrength
        if (
          typeof strength !== 'number' ||
          !Number.isFinite(strength) ||
          strength < 0 ||
          strength > 32
        ) {
          pushIssue(
            issues,
            `${path}.emissiveStrength`,
            'expected a finite number in [0, 32]',
          )
        }
      }
      if (material.mapTint !== undefined) {
        validateEmissiveTriple(material.mapTint, `${path}.mapTint`, issues)
      }
      validateAlphaFields(material, path, issues)
      for (const field of ['metallic', 'roughness'] as const) {
        const value = material[field]
        if (
          value !== undefined &&
          (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
        ) {
          pushIssue(
            issues,
            `${path}.${field}`,
            'expected a finite number in [0, 1]',
          )
        }
      }
      if (
        material.doubleSided !== undefined &&
        typeof material.doubleSided !== 'boolean'
      ) {
        pushIssue(
          issues,
          `${path}.doubleSided`,
          'expected a boolean doubleSided flag',
        )
      }
      if (material.cinematic !== undefined) {
        const cinematicPath = `${path}.cinematic`
        if (!isRecord(material.cinematic)) {
          pushIssue(issues, cinematicPath, 'expected a material cinematic object')
        } else {
          const cinematic = material.cinematic
          for (const field of ['emissiveBypass', 'localLightIsolation'] as const) {
            if (cinematic[field] !== undefined && typeof cinematic[field] !== 'boolean') {
              pushIssue(
                issues,
                `${cinematicPath}.${field}`,
                `expected a boolean ${field} flag`,
              )
            }
          }
          if (
            cinematic.bands !== undefined &&
            (typeof cinematic.bands !== 'number' ||
              !Number.isSafeInteger(cinematic.bands) ||
              cinematic.bands < 2 ||
              cinematic.bands > 32)
          ) {
            pushIssue(
              issues,
              `${cinematicPath}.bands`,
              'expected an integer cinematic band count in [2, 32]',
            )
          }
          if (
            cinematic.strength !== undefined &&
            (typeof cinematic.strength !== 'number' ||
              !Number.isFinite(cinematic.strength) ||
              cinematic.strength < 0 ||
              cinematic.strength > 1)
          ) {
            pushIssue(
              issues,
              `${cinematicPath}.strength`,
              'expected a finite cinematic strength in [0, 1]',
            )
          }
        }
      }
    })
  }

  // Project presentation (R12) is optional in older documents; when
  // present each field must be a valid background/dither/antialias value.
  if (value.presentation !== undefined) {
    const presentationPath = 'presentation'
    if (!isRecord(value.presentation)) {
      pushIssue(issues, presentationPath, 'expected a presentation object')
    } else {
      const presentation = value.presentation
      if (presentation.background !== undefined && presentation.background !== 'transparent') {
        const background = presentation.background
        if (
          !Array.isArray(background) ||
          background.length !== 3 ||
          background.some(
            (channel) =>
              typeof channel !== 'number' ||
              !Number.isSafeInteger(channel) ||
              channel < 0 ||
              channel > 255,
          )
        ) {
          pushIssue(
            issues,
            `${presentationPath}.background`,
            "expected 'transparent' or an [r, g, b] array of integers 0-255",
          )
        }
      }
      for (const field of ['ditheredLighting', 'antialias', 'outlines', 'glow'] as const) {
        if (
          presentation[field] !== undefined &&
          typeof presentation[field] !== 'boolean'
        ) {
          pushIssue(
            issues,
            `${presentationPath}.${field}`,
            'expected a boolean',
          )
        }
      }
      const validateLightRecord = (
        light: unknown,
        path: string,
        label: string,
        withDirection: boolean,
      ): void => {
        if (light === undefined) return
        if (!isRecord(light)) {
          pushIssue(issues, path, `expected a ${label} light object`)
          return
        }
        const color = light.color
        if (
          !Array.isArray(color) ||
          color.length !== 3 ||
          color.some(
            (channel: unknown) =>
              typeof channel !== 'number' ||
              !Number.isSafeInteger(channel) ||
              channel < 0 ||
              channel > 255,
          )
        ) {
          pushIssue(
            issues,
            `${path}.color`,
            'expected an [r, g, b] array of integers 0-255',
          )
        }
        if (
          typeof light.intensity !== 'number' ||
          !Number.isFinite(light.intensity) ||
          light.intensity < 0
        ) {
          pushIssue(
            issues,
            `${path}.intensity`,
            'expected a finite nonnegative intensity',
          )
        }
        if (withDirection) {
          const direction = light.direction
          const valid =
            isRecord(direction) &&
            typeof direction.x === 'number' &&
            Number.isFinite(direction.x) &&
            typeof direction.y === 'number' &&
            Number.isFinite(direction.y) &&
            typeof direction.z === 'number' &&
            Number.isFinite(direction.z) &&
            Math.hypot(direction.x, direction.y, direction.z) > 0
          if (!valid) {
            pushIssue(
              issues,
              `${path}.direction`,
              'expected a finite nonzero direction vector',
            )
          }
        }
      }
      validateLightRecord(presentation.ambient, `${presentationPath}.ambient`, 'ambient', false)
      validateLightRecord(
        presentation.directional,
        `${presentationPath}.directional`,
        'directional',
        true,
      )
      if (presentation.pointLights !== undefined) {
        const lightsPath = `${presentationPath}.pointLights`
        if (!Array.isArray(presentation.pointLights)) {
          pushIssue(issues, lightsPath, 'expected a pointLights array')
        } else {
          if (presentation.pointLights.length > MAX_POINT_LIGHTS) {
            pushIssue(
              issues,
              lightsPath,
              `expected at most ${MAX_POINT_LIGHTS} point lights`,
            )
          }
          const lightIds = new Set<string>()
          presentation.pointLights.forEach((light: unknown, lightIndex: number) => {
            const path = `${lightsPath}[${lightIndex}]`
            if (!isRecord(light)) {
              pushIssue(issues, path, 'expected a point light object')
              return
            }
            if (typeof light.id !== 'string' || light.id.length === 0) {
              pushIssue(issues, `${path}.id`, 'expected a non-empty point light id')
            } else if (lightIds.has(light.id)) {
              pushIssue(issues, `${path}.id`, `duplicate point light id "${light.id}"`)
            } else {
              lightIds.add(light.id)
            }
            const color = light.color as readonly unknown[] | undefined
            if (
              !Array.isArray(color) ||
              color.length !== 3 ||
              color.some(
                (channel) =>
                  typeof channel !== 'number' ||
                  !Number.isSafeInteger(channel) ||
                  channel < 0 ||
                  channel > 255,
              )
            ) {
              pushIssue(
                issues,
                `${path}.color`,
                'expected an [r, g, b] array of integers 0-255',
              )
            }
            const position = light.position as Record<string, unknown> | undefined
            if (
              position === null ||
              typeof position !== 'object' ||
              !(['x', 'y', 'z'] as const).every(
                (axis) =>
                  typeof position[axis] === 'number' &&
                  Number.isFinite(position[axis]),
              )
            ) {
              pushIssue(
                issues,
                `${path}.position`,
                'expected a finite { x, y, z } position',
              )
            }
            if (
              typeof light.intensity !== 'number' ||
              !Number.isFinite(light.intensity) ||
              light.intensity < 0
            ) {
              pushIssue(
                issues,
                `${path}.intensity`,
                'expected a finite nonnegative intensity',
              )
            }
            if (
              typeof light.range !== 'number' ||
              !Number.isFinite(light.range) ||
              light.range <= 0
            ) {
              pushIssue(
                issues,
                `${path}.range`,
                'expected a finite positive range',
              )
            }
          })
        }
      }
      if (presentation.grain !== undefined) {
        const grainPath = `${presentationPath}.grain`
        if (!isRecord(presentation.grain)) {
          pushIssue(issues, grainPath, 'expected a grain object')
        } else {
          const grain = presentation.grain
          if (
            typeof grain.cellPx !== 'number' ||
            !Number.isFinite(grain.cellPx) ||
            grain.cellPx < 1 ||
            grain.cellPx > 6
          ) {
            pushIssue(
              issues,
              `${grainPath}.cellPx`,
              'expected a finite grain cell size in [1, 6]',
            )
          }
          if (
            typeof grain.strength !== 'number' ||
            !Number.isFinite(grain.strength) ||
            grain.strength < 0 ||
            grain.strength > 1
          ) {
            pushIssue(
              issues,
              `${grainPath}.strength`,
              'expected a finite grain strength in [0, 1]',
            )
          }
          if (
            typeof grain.bands !== 'number' ||
            !Number.isSafeInteger(grain.bands) ||
            grain.bands < 2 ||
            grain.bands > 16
          ) {
            pushIssue(
              issues,
              `${grainPath}.bands`,
              'expected an integer grain band count in [2, 16]',
            )
          }
        }
      }
      if (presentation.cinematicTone !== undefined) {
        const tonePath = `${presentationPath}.cinematicTone`
        if (!isRecord(presentation.cinematicTone)) {
          pushIssue(issues, tonePath, 'expected a cinematic tone object')
        } else {
          const tone = presentation.cinematicTone
          if (tone.enabled !== undefined && typeof tone.enabled !== 'boolean') {
            pushIssue(
              issues,
              `${tonePath}.enabled`,
              'expected a boolean enabled flag',
            )
          }
          const numericRanges = [
            ['blackPoint', 0, 0.999, 'input black point'],
            ['shadowFloor', 0, 1, 'shadow floor'],
            ['exposure', 0, 32, 'exposure'],
            ['shoulder', 0, 1, 'shoulder'],
            ['strength', 0, 1, 'strength'],
            ['cellPx', 1, 16, 'cell size'],
          ] as const
          for (const [field, min, max, label] of numericRanges) {
            const value = tone[field]
            if (
              value !== undefined &&
              (typeof value !== 'number' ||
                !Number.isFinite(value) ||
                value < min ||
                value > max)
            ) {
              pushIssue(
                issues,
                `${tonePath}.${field}`,
                `expected a finite cinematic ${label} in [${min}, ${max}]`,
              )
            }
          }
          if (
            tone.bands !== undefined &&
            (typeof tone.bands !== 'number' ||
              !Number.isSafeInteger(tone.bands) ||
              tone.bands < 2 ||
              tone.bands > 32)
          ) {
            pushIssue(
              issues,
              `${tonePath}.bands`,
              'expected an integer cinematic band count in [2, 32]',
            )
          }
          if (
            tone.restCellSize !== undefined &&
            (typeof tone.restCellSize !== 'number' ||
              !Number.isFinite(tone.restCellSize) ||
              tone.restCellSize <= 0 ||
              tone.restCellSize > 10)
          ) {
            pushIssue(
              issues,
              `${tonePath}.restCellSize`,
              'expected a finite cinematic rest cell size in (0, 10]',
            )
          }
          if (
            tone.anchor !== undefined &&
            tone.anchor !== 'rest' &&
            tone.anchor !== 'screen'
          ) {
            pushIssue(
              issues,
              `${tonePath}.anchor`,
              'expected "rest" or "screen" cinematic cell anchoring',
            )
          }
          if (
            tone.localCoupling !== undefined &&
            tone.localCoupling !== 'independent' &&
            tone.localCoupling !== 'legacy'
          ) {
            pushIssue(
              issues,
              `${tonePath}.localCoupling`,
              'expected "independent" or "legacy" cinematic local-light coupling',
            )
          }
        }
      }
      if (presentation.orderedFog !== undefined) {
        const fogPath = `${presentationPath}.orderedFog`
        if (!isRecord(presentation.orderedFog)) {
          pushIssue(issues, fogPath, 'expected an ordered fog object')
        } else {
          const fog = presentation.orderedFog
          if (fog.enabled !== undefined && typeof fog.enabled !== 'boolean') {
            pushIssue(
              issues,
              `${fogPath}.enabled`,
              'expected a boolean enabled flag',
            )
          }
          const numericRanges = [
            ['density', 0, 4, 'density'],
            ['heightDensity', 0, 4, 'height density'],
            ['clearDistance', 0, 1e6, 'clear distance'],
            ['farDistance', 0, 1e6, 'far distance'],
            ['orderedStrength', 0, 1, 'ordered strength'],
            ['cellPx', 1, 16, 'cell size'],
            ['scattering', 0, 4, 'scattering'],
            ['referenceHeight', -1e6, 1e6, 'reference height'],
            ['driftX', -100, 100, 'drift X'],
            ['driftY', -100, 100, 'drift Y'],
          ] as const
          for (const [field, min, max, label] of numericRanges) {
            const value = fog[field]
            if (
              value !== undefined &&
              (typeof value !== 'number' ||
                !Number.isFinite(value) ||
                value < min ||
                value > max)
            ) {
              pushIssue(
                issues,
                `${fogPath}.${field}`,
                `expected a finite ordered fog ${label} in [${min}, ${max}]`,
              )
            }
          }
          if (
            fog.skyDistance !== undefined &&
            (typeof fog.skyDistance !== 'number' ||
              !Number.isFinite(fog.skyDistance) ||
              fog.skyDistance <= 0 ||
              fog.skyDistance > 1e6)
          ) {
            pushIssue(
              issues,
              `${fogPath}.skyDistance`,
              'expected a finite ordered fog sky distance in (0, 1000000]',
            )
          }
          if (
            fog.levels !== undefined &&
            (typeof fog.levels !== 'number' ||
              !Number.isSafeInteger(fog.levels) ||
              fog.levels < 2 ||
              fog.levels > 32)
          ) {
            pushIssue(
              issues,
              `${fogPath}.levels`,
              'expected an integer ordered fog level count in [2, 32]',
            )
          }
          if (
            fog.worldCellSize !== undefined &&
            (typeof fog.worldCellSize !== 'number' ||
              !Number.isFinite(fog.worldCellSize) ||
              fog.worldCellSize <= 0 ||
              fog.worldCellSize > 10)
          ) {
            pushIssue(
              issues,
              `${fogPath}.worldCellSize`,
              'expected a finite ordered fog world cell size in (0, 10]',
            )
          }
          if (
            fog.heightScale !== undefined &&
            (typeof fog.heightScale !== 'number' ||
              !Number.isFinite(fog.heightScale) ||
              fog.heightScale <= 0 ||
              fog.heightScale > 1000)
          ) {
            pushIssue(
              issues,
              `${fogPath}.heightScale`,
              'expected a finite ordered fog height scale in (0, 1000]',
            )
          }
          if (
            isFiniteNumber(fog.clearDistance) &&
            isFiniteNumber(fog.farDistance) &&
            fog.farDistance < fog.clearDistance
          ) {
            pushIssue(
              issues,
              `${fogPath}.farDistance`,
              'expected ordered fog far distance to be at least the clear distance',
            )
          }
          if (fog.tint !== undefined) {
            if (!Array.isArray(fog.tint) || fog.tint.length !== 3) {
              pushIssue(
                issues,
                `${fogPath}.tint`,
                'expected an [r, g, b] ordered fog tint triple',
              )
            } else {
              fog.tint.forEach((channel: unknown, index: number) => {
                if (
                  typeof channel !== 'number' ||
                  !Number.isInteger(channel) ||
                  channel < 0 ||
                  channel > 255
                ) {
                  pushIssue(
                    issues,
                    `${fogPath}.tint[${index}]`,
                    'expected an integer fog tint channel in [0, 255]',
                  )
                }
              })
            }
          }
          if (
            fog.anchor !== undefined &&
            fog.anchor !== 'screen' &&
            fog.anchor !== 'world'
          ) {
            pushIssue(
              issues,
              `${fogPath}.anchor`,
              'expected "screen" or "world" ordered fog anchoring',
            )
          }
          if (
            fog.alphaPolicy !== undefined &&
            fog.alphaPolicy !== 'preserve' &&
            fog.alphaPolicy !== 'coverage'
          ) {
            pushIssue(
              issues,
              `${fogPath}.alphaPolicy`,
              'expected "preserve" or "coverage" ordered fog alpha policy',
            )
          }
          if (
            fog.backgroundPolicy !== undefined &&
            fog.backgroundPolicy !== 'clear' &&
            fog.backgroundPolicy !== 'sky'
          ) {
            pushIssue(
              issues,
              `${fogPath}.backgroundPolicy`,
              'expected "clear" or "sky" ordered fog background policy',
            )
          }
        }
      }
      if (presentation.localFogVolumes !== undefined) {
        const localFogPath = `${presentationPath}.localFogVolumes`
        if (!isRecord(presentation.localFogVolumes)) {
          pushIssue(issues, localFogPath, 'expected a local fog volumes object')
        } else {
          const config = presentation.localFogVolumes
          if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
            pushIssue(
              issues,
              `${localFogPath}.enabled`,
              'expected a boolean enabled flag',
            )
          }
          if (
            config.maxSamplesPerRay !== undefined &&
            (typeof config.maxSamplesPerRay !== 'number' ||
              !Number.isSafeInteger(config.maxSamplesPerRay) ||
              config.maxSamplesPerRay < 0 ||
              config.maxSamplesPerRay > 8)
          ) {
            pushIssue(
              issues,
              `${localFogPath}.maxSamplesPerRay`,
              'expected an integer local fog sample budget in [0, 8]',
            )
          }
          if (
            config.tier !== undefined &&
            config.tier !== 'marched' &&
            config.tier !== 'analytic'
          ) {
            pushIssue(
              issues,
              `${localFogPath}.tier`,
              'expected "marched" or "analytic" local fog tier',
            )
          }
          if (
            config.levels !== undefined &&
            (typeof config.levels !== 'number' ||
              !Number.isSafeInteger(config.levels) ||
              config.levels < 2 ||
              config.levels > 32)
          ) {
            pushIssue(
              issues,
              `${localFogPath}.levels`,
              'expected an integer local fog level count in [2, 32]',
            )
          }
          if (
            config.orderedStrength !== undefined &&
            (typeof config.orderedStrength !== 'number' ||
              !Number.isFinite(config.orderedStrength) ||
              config.orderedStrength < 0 ||
              config.orderedStrength > 1)
          ) {
            pushIssue(
              issues,
              `${localFogPath}.orderedStrength`,
              'expected a finite local fog ordered strength in [0, 1]',
            )
          }
          const volumesPath = `${localFogPath}.volumes`
          if (config.volumes === undefined) {
            pushIssue(
              issues,
              volumesPath,
              `expected 1 to ${MAX_LOCAL_FOG_VOLUMES} local fog volumes when the config is present`,
            )
          } else if (!Array.isArray(config.volumes)) {
            pushIssue(issues, volumesPath, 'expected a local fog volumes array')
          } else {
            if (
              config.volumes.length < 1 ||
              config.volumes.length > MAX_LOCAL_FOG_VOLUMES
            ) {
              pushIssue(
                issues,
                volumesPath,
                `expected 1 to ${MAX_LOCAL_FOG_VOLUMES} local fog volumes, received ${config.volumes.length}`,
              )
            }
            const volumeIds = new Set<string>()
            config.volumes.forEach((volume: unknown, volumeIndex: number) => {
              const volumePath = `${volumesPath}[${volumeIndex}]`
              if (!isRecord(volume)) {
                pushIssue(issues, volumePath, 'expected a local fog volume object')
                return
              }
              if (!isNonEmptyString(volume.id)) {
                pushIssue(
                  issues,
                  `${volumePath}.id`,
                  'expected a non-empty local fog volume id',
                )
              } else if (volumeIds.has(volume.id)) {
                pushIssue(
                  issues,
                  `${volumePath}.id`,
                  `duplicate local fog volume id "${volume.id}"`,
                )
              } else {
                volumeIds.add(volume.id)
              }
              const kind = volume.kind
              if (kind !== 'box' && kind !== 'sphere' && kind !== 'cone') {
                pushIssue(
                  issues,
                  `${volumePath}.kind`,
                  'expected "box", "sphere" or "cone" local fog volume kind',
                )
              }
              if (volume.enabled !== undefined && typeof volume.enabled !== 'boolean') {
                pushIssue(
                  issues,
                  `${volumePath}.enabled`,
                  'expected a boolean enabled flag',
                )
              }
              const volumeRanges = [
                ['density', 0, 4, 'density'],
                ['softness', 0, 1, 'softness'],
                ['scattering', 0, 4, 'scattering'],
                ['noiseAmount', 0, 1, 'noise amount'],
                ['driftX', -100, 100, 'drift X'],
                ['driftY', -100, 100, 'drift Y'],
                ['driftZ', -100, 100, 'drift Z'],
              ] as const
              for (const [field, min, max, label] of volumeRanges) {
                const value = volume[field]
                if (
                  value !== undefined &&
                  (typeof value !== 'number' ||
                    !Number.isFinite(value) ||
                    value < min ||
                    value > max)
                ) {
                  pushIssue(
                    issues,
                    `${volumePath}.${field}`,
                    `expected a finite local fog ${label} in [${min}, ${max}]`,
                  )
                }
              }
              if (
                volume.noiseScale !== undefined &&
                (typeof volume.noiseScale !== 'number' ||
                  !Number.isFinite(volume.noiseScale) ||
                  volume.noiseScale <= 0 ||
                  volume.noiseScale > 100)
              ) {
                pushIssue(
                  issues,
                  `${volumePath}.noiseScale`,
                  'expected a finite local fog noise scale in (0, 100]',
                )
              }
              if (
                volume.outerAngleDegrees !== undefined &&
                (typeof volume.outerAngleDegrees !== 'number' ||
                  !Number.isFinite(volume.outerAngleDegrees) ||
                  volume.outerAngleDegrees < 0 ||
                  volume.outerAngleDegrees >= 90)
              ) {
                pushIssue(
                  issues,
                  `${volumePath}.outerAngleDegrees`,
                  'expected a finite local fog outer angle in [0, 90)',
                )
              }
              if (
                volume.radius !== undefined &&
                (typeof volume.radius !== 'number' ||
                  !Number.isFinite(volume.radius) ||
                  volume.radius <= 0 ||
                  volume.radius > 1e6)
              ) {
                pushIssue(
                  issues,
                  `${volumePath}.radius`,
                  'expected a finite local fog radius in (0, 1000000]',
                )
              }
              if (
                volume.range !== undefined &&
                (typeof volume.range !== 'number' ||
                  !Number.isFinite(volume.range) ||
                  volume.range <= 0 ||
                  volume.range > 1e6)
              ) {
                pushIssue(
                  issues,
                  `${volumePath}.range`,
                  'expected a finite local fog range in (0, 1000000]',
                )
              }
              if (volume.tint !== undefined) {
                if (!Array.isArray(volume.tint) || volume.tint.length !== 3) {
                  pushIssue(
                    issues,
                    `${volumePath}.tint`,
                    'expected an [r, g, b] local fog tint triple',
                  )
                } else {
                  volume.tint.forEach((channel: unknown, channelIndex: number) => {
                    if (
                      typeof channel !== 'number' ||
                      !Number.isInteger(channel) ||
                      channel < 0 ||
                      channel > 255
                    ) {
                      pushIssue(
                        issues,
                        `${volumePath}.tint[${channelIndex}]`,
                        'expected an integer local fog tint channel in [0, 255]',
                      )
                    }
                  })
                }
              }
              const checkVec3 = (
                field: 'center' | 'halfExtents' | 'apex' | 'direction',
                positiveComponents: boolean,
              ): boolean => {
                const value = volume[field]
                if (value === undefined) return false
                if (!isRecord(value)) {
                  pushIssue(
                    issues,
                    `${volumePath}.${field}`,
                    `expected a finite local fog ${field} { x, y, z } object`,
                  )
                  return false
                }
                let ok = true
                for (const axis of ['x', 'y', 'z'] as const) {
                  const component = value[axis]
                  if (
                    typeof component !== 'number' ||
                    !Number.isFinite(component) ||
                    (positiveComponents ? !(component > 0) : false)
                  ) {
                    pushIssue(
                      issues,
                      `${volumePath}.${field}.${axis}`,
                      positiveComponents
                        ? `expected a finite positive local fog ${field} ${axis} component`
                        : `expected a finite local fog ${field} ${axis} component`,
                    )
                    ok = false
                  }
                }
                return ok
              }
              const hasCenter = checkVec3('center', false)
              checkVec3('halfExtents', true)
              const hasApex = checkVec3('apex', false)
              if (checkVec3('direction', false)) {
                const direction = volume.direction as {
                  x: number
                  y: number
                  z: number
                }
                if (
                  Math.hypot(direction.x, direction.y, direction.z) <= 1e-12
                ) {
                  pushIssue(
                    issues,
                    `${volumePath}.direction`,
                    'expected a nonzero local fog cone direction',
                  )
                }
              }
              if (volume.rotation !== undefined) {
                if (!isRecord(volume.rotation)) {
                  pushIssue(
                    issues,
                    `${volumePath}.rotation`,
                    'expected a finite local fog rotation quaternion { x, y, z, w }',
                  )
                } else {
                  let rotationOk = true
                  for (const component of ['x', 'y', 'z', 'w'] as const) {
                    const value = volume.rotation[component]
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                      pushIssue(
                        issues,
                        `${volumePath}.rotation.${component}`,
                        `expected a finite local fog rotation ${component} component`,
                      )
                      rotationOk = false
                    }
                  }
                  if (rotationOk) {
                    const rotation = volume.rotation as {
                      x: number
                      y: number
                      z: number
                      w: number
                    }
                    if (
                      Math.hypot(
                        rotation.x,
                        rotation.y,
                        rotation.z,
                        rotation.w,
                      ) <= 1e-12
                    ) {
                      pushIssue(
                        issues,
                        `${volumePath}.rotation`,
                        'expected a nonzero local fog rotation quaternion',
                      )
                    }
                  }
                }
              }
              if (
                volume.lightId !== undefined &&
                volume.lightId !== null &&
                !isNonEmptyString(volume.lightId)
              ) {
                pushIssue(
                  issues,
                  `${volumePath}.lightId`,
                  'expected a non-empty local fog light id or null',
                )
              }
              // Kind/geometry coupling (authored documents are exact;
              // lane-sampled crossings keep the resolver clamps).
              const boundLightId =
                typeof volume.lightId === 'string' && volume.lightId.length > 0
                  ? volume.lightId
                  : null
              if (kind === 'box') {
                if (volume.center === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.center`,
                    'expected a box local fog center',
                  )
                }
                if (volume.halfExtents === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.halfExtents`,
                    'expected box local fog half-extents',
                  )
                }
              } else if (kind === 'sphere') {
                if (volume.center === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.center`,
                    'expected a sphere local fog center',
                  )
                }
                if (volume.radius === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.radius`,
                    'expected a sphere local fog radius',
                  )
                }
              } else if (kind === 'cone' && boundLightId === null) {
                if (!hasApex && !hasCenter) {
                  pushIssue(
                    issues,
                    `${volumePath}.apex`,
                    'expected a cone local fog apex (or center alias)',
                  )
                }
                if (volume.direction === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.direction`,
                    'expected a cone local fog direction',
                  )
                }
                if (volume.range === undefined) {
                  pushIssue(
                    issues,
                    `${volumePath}.range`,
                    'expected a cone local fog range',
                  )
                }
              }
            })
          }
        }
      }
      if (presentation.seededParticles !== undefined) {
        const seededPath = `${presentationPath}.seededParticles`
        if (!isRecord(presentation.seededParticles)) {
          pushIssue(issues, seededPath, 'expected a seeded particles object')
        } else {
          const config = presentation.seededParticles
          if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
            pushIssue(issues, `${seededPath}.enabled`, 'expected a boolean enabled flag')
          }
          if (
            config.maxLiveParticles !== undefined &&
            (typeof config.maxLiveParticles !== 'number' ||
              !Number.isSafeInteger(config.maxLiveParticles) ||
              config.maxLiveParticles < 0 ||
              config.maxLiveParticles > 1024)
          ) {
            pushIssue(issues, `${seededPath}.maxLiveParticles`, 'expected an integer seeded particle live budget in [0, 1024]')
          }
          if (
            config.levels !== undefined &&
            (typeof config.levels !== 'number' ||
              !Number.isSafeInteger(config.levels) ||
              config.levels < 2 ||
              config.levels > 32)
          ) {
            pushIssue(issues, `${seededPath}.levels`, 'expected an integer seeded particle level count in [2, 32]')
          }
          if (
            config.orderedStrength !== undefined &&
            (typeof config.orderedStrength !== 'number' ||
              !Number.isFinite(config.orderedStrength) ||
              config.orderedStrength < 0 ||
              config.orderedStrength > 1)
          ) {
            pushIssue(issues, `${seededPath}.orderedStrength`, 'expected a finite seeded particle ordered strength in [0, 1]')
          }
          const emittersPath = `${seededPath}.emitters`
          if (config.emitters === undefined) {
            pushIssue(issues, emittersPath, `expected 1 to ${MAX_SEEDED_PARTICLE_EMITTERS} seeded particle emitters when the config is present`)
          } else if (!Array.isArray(config.emitters)) {
            pushIssue(issues, emittersPath, 'expected a seeded particle emitters array')
          } else {
            if (config.emitters.length < 1 || config.emitters.length > MAX_SEEDED_PARTICLE_EMITTERS) {
              pushIssue(issues, emittersPath, `expected 1 to ${MAX_SEEDED_PARTICLE_EMITTERS} seeded particle emitters, received ${config.emitters.length}`)
            }
            const emitterIds = new Set<string>()
            config.emitters.forEach((emitter: unknown, emitterIndex: number) => {
              const emitterPath = `${emittersPath}[${emitterIndex}]`
              if (!isRecord(emitter)) {
                pushIssue(issues, emitterPath, 'expected a seeded particle emitter object')
                return
              }
              if (!isNonEmptyString(emitter.id)) {
                pushIssue(issues, `${emitterPath}.id`, 'expected a non-empty seeded particle emitter id')
              } else if (emitterIds.has(emitter.id)) {
                pushIssue(issues, `${emitterPath}.id`, `duplicate seeded particle emitter id "${emitter.id}"`)
              } else {
                emitterIds.add(emitter.id)
              }
              if (emitter.preset !== undefined && emitter.preset !== 'dust' && emitter.preset !== 'exhaust' && emitter.preset !== 'haze') {
                pushIssue(issues, `${emitterPath}.preset`, 'expected "dust", "exhaust" or "haze" seeded particle preset')
              }
              if (emitter.enabled !== undefined && typeof emitter.enabled !== 'boolean') {
                pushIssue(issues, `${emitterPath}.enabled`, 'expected a boolean enabled flag')
              }
              if (emitter.parentId !== undefined && emitter.parentId !== null && !isNonEmptyString(emitter.parentId)) {
                pushIssue(issues, `${emitterPath}.parentId`, 'expected a non-empty seeded particle parent id or null')
              }
              if (emitter.shape !== undefined && emitter.shape !== 'point' && emitter.shape !== 'sphere' && emitter.shape !== 'box') {
                pushIssue(issues, `${emitterPath}.shape`, 'expected "point", "sphere" or "box" seeded particle shape')
              }
              const emitterRanges = [
                ['spawnRate', 0, 256, 'spawn rate'],
                ['lifetimeSeconds', 0, 30, 'lifetime'],
                ['lifetimeJitter', 0, 0.9, 'lifetime jitter'],
                ['velocityJitter', 0, 100, 'velocity jitter'],
                ['drag', 0, 20, 'drag'],
                ['wobbleAmplitude', 0, 10, 'wobble amplitude'],
                ['wobbleFrequency', 0, 20, 'wobble frequency'],
                ['sizeJitter', 0, 1, 'size jitter'],
                ['peakAlpha', 0, 1, 'peak alpha'],
                ['alphaFadeIn', 0, 0.9, 'alpha fade-in'],
                ['alphaFadeOut', 0, 0.9, 'alpha fade-out'],
                ['emissiveIntensity', 0, 8, 'emissive intensity'],
                ['softDistance', 0, 10, 'soft distance'],
                ['nearFadeDistance', 0, 100, 'near fade distance'],
                ['startTimeSeconds', -1e6, 1e6, 'start time'],
              ] as const
              for (const [field, min, max, label] of emitterRanges) {
                const value = emitter[field]
                if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)) {
                  pushIssue(issues, `${emitterPath}.${field}`, `expected a finite seeded particle ${label} in [${min}, ${max}]`)
                }
              }
              for (const field of ['startSize', 'endSize'] as const) {
                const value = emitter[field]
                if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100)) {
                  pushIssue(issues, `${emitterPath}.${field}`, `expected a finite seeded particle ${field} in (0, 100]`)
                }
              }
              if (emitter.radius !== undefined && (typeof emitter.radius !== 'number' || !Number.isFinite(emitter.radius) || emitter.radius <= 0 || emitter.radius > 1e6)) {
                pushIssue(issues, `${emitterPath}.radius`, 'expected a finite seeded particle radius in (0, 1000000]')
              }
              if (emitter.seed !== undefined && (typeof emitter.seed !== 'number' || !Number.isSafeInteger(emitter.seed) || emitter.seed < 0 || emitter.seed > 4294967295)) {
                pushIssue(issues, `${emitterPath}.seed`, 'expected an integer seeded particle seed in [0, 4294967295]')
              }
              if (emitter.tint !== undefined) {
                if (!Array.isArray(emitter.tint) || emitter.tint.length !== 3) {
                  pushIssue(issues, `${emitterPath}.tint`, 'expected an [r, g, b] seeded particle tint triple')
                } else {
                  emitter.tint.forEach((channel: unknown, channelIndex: number) => {
                    if (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 0 || channel > 255) {
                      pushIssue(issues, `${emitterPath}.tint[${channelIndex}]`, 'expected an integer seeded particle tint channel in [0, 255]')
                    }
                  })
                }
              }
              const checkVec3 = (field: 'position' | 'halfExtents' | 'velocity' | 'acceleration', positiveComponents: boolean, componentMax?: number): boolean => {
                const value = emitter[field]
                if (value === undefined) return false
                if (!isRecord(value)) {
                  pushIssue(issues, `${emitterPath}.${field}`, `expected a finite seeded particle ${field} { x, y, z } object`)
                  return false
                }
                let ok = true
                for (const axis of ['x', 'y', 'z'] as const) {
                  const component = value[axis]
                  if (typeof component !== 'number' || !Number.isFinite(component) || (positiveComponents ? !(component > 0) : false) || (componentMax !== undefined && Math.abs(component) > componentMax)) {
                    pushIssue(issues, `${emitterPath}.${field}.${axis}`, componentMax !== undefined ? `expected a finite seeded particle ${field} ${axis} component in [-${componentMax}, ${componentMax}]` : positiveComponents ? `expected a finite positive seeded particle ${field} ${axis} component` : `expected a finite seeded particle ${field} ${axis} component`)
                    ok = false
                  }
                }
                return ok
              }
              checkVec3('position', false)
              checkVec3('halfExtents', true)
              checkVec3('velocity', false, 1000)
              checkVec3('acceleration', false, 1000)
              if (emitter.rotation !== undefined) {
                if (!isRecord(emitter.rotation)) {
                  pushIssue(issues, `${emitterPath}.rotation`, 'expected a finite seeded particle rotation quaternion { x, y, z, w }')
                } else {
                  let rotationOk = true
                  for (const component of ['x', 'y', 'z', 'w'] as const) {
                    const value = emitter.rotation[component]
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                      pushIssue(issues, `${emitterPath}.rotation.${component}`, `expected a finite seeded particle rotation ${component} component`)
                      rotationOk = false
                    }
                  }
                  if (rotationOk) {
                    const rotation = emitter.rotation as { x: number; y: number; z: number; w: number }
                    if (Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w) <= 1e-12) {
                      pushIssue(issues, `${emitterPath}.rotation`, 'expected a nonzero seeded particle rotation quaternion')
                    }
                  }
                }
              }
            })
          }
        }
      }
      if (presentation.contactAO !== undefined) {
        const contactAOPath = `${presentationPath}.contactAO`
        if (!isRecord(presentation.contactAO)) {
          pushIssue(issues, contactAOPath, 'expected a contact AO object')
        } else {
          const record = presentation.contactAO
          const knownFields = new Set([
            'enabled', 'screenEnabled', 'contactEnabled', 'bakeEnabled',
            'radiusMeters', 'contactRadiusMeters', 'aoStrength',
            'ambientStrength', 'creviceStrength', 'contactStrength',
            'horizonBias', 'contactSoftness', 'edgeToleranceMeters',
            'edgeSlopeAllowance', 'directionCount', 'stepsPerDirection',
            'resolutionScale',
          ])
          for (const key of Object.keys(record)) {
            if (!knownFields.has(key)) {
              pushIssue(issues, `${contactAOPath}.${key}`, `unknown contact AO field "${key}"`)
            }
          }
          for (const field of ['enabled', 'screenEnabled', 'contactEnabled', 'bakeEnabled'] as const) {
            const value = record[field]
            if (value !== undefined && typeof value !== 'boolean') {
              pushIssue(issues, `${contactAOPath}.${field}`, 'expected a boolean enabled flag')
            }
          }
          const exclusiveRanges = [
            ['radiusMeters', 5, 'radius'],
            ['contactRadiusMeters', 2, 'contact radius'],
            ['contactSoftness', 1, 'contact softness'],
          ] as const
          for (const [field, max, label] of exclusiveRanges) {
            const value = record[field]
            if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max)) {
              pushIssue(issues, `${contactAOPath}.${field}`, `expected a finite contact AO ${label} in (0, ${max}]`)
            }
          }
          const inclusiveRanges = [
            ['aoStrength', 0, 1, 'AO strength'],
            ['ambientStrength', 0, 1, 'ambient strength'],
            ['creviceStrength', 0, 1, 'crevice strength'],
            ['contactStrength', 0, 1, 'contact strength'],
            ['horizonBias', 0, 0.9, 'horizon bias'],
            ['edgeToleranceMeters', 0, 2, 'edge tolerance'],
            ['edgeSlopeAllowance', 0, 20, 'edge slope allowance'],
            ['resolutionScale', 0.1, 1, 'resolution scale'],
          ] as const
          for (const [field, min, max, label] of inclusiveRanges) {
            const value = record[field]
            if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)) {
              pushIssue(issues, `${contactAOPath}.${field}`, `expected a finite contact AO ${label} in [${min}, ${max}]`)
            }
          }
          const intRanges = [
            ['directionCount', 4, 16, 'direction count'],
            ['stepsPerDirection', 1, 8, 'steps per direction'],
          ] as const
          for (const [field, min, max, label] of intRanges) {
            const value = record[field]
            if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)) {
              pushIssue(issues, `${contactAOPath}.${field}`, `expected an integer contact AO ${label} in [${min}, ${max}]`)
            }
          }
        }
      }
      if (presentation.directionSpace !== undefined) {
        const directionSpacePath = `${presentationPath}.directionSpace`
        if (presentation.directionSpace !== 'camera') {
          pushIssue(
            issues,
            directionSpacePath,
            'expected "camera"; omit the field for world space',
          )
        } else if (presentation.directional === undefined) {
          pushIssue(
            issues,
            directionSpacePath,
            'camera direction space requires an authored directional light',
          )
        }
      }
      if (
        presentation.defaultCameraId !== undefined &&
        (typeof presentation.defaultCameraId !== 'string' ||
          presentation.defaultCameraId.length === 0)
      ) {
        pushIssue(
          issues,
          `${presentationPath}.defaultCameraId`,
          'expected a non-empty startup camera id',
        )
      }
      if (
        presentation.outputCameraId !== undefined &&
        (typeof presentation.outputCameraId !== 'string' ||
          presentation.outputCameraId.length === 0)
      ) {
        pushIssue(
          issues,
          `${presentationPath}.outputCameraId`,
          'expected a non-empty output camera id',
        )
      }
    }
  }

  // Instance links (I03) are optional in older documents; when present
  // each record must be structurally sound with a unique copy root.
  // Dangling source/copy references are allowed here (broken status at
  // inspection time never invalidates the materialized geometry).
  if (value.instanceLinks !== undefined) {
    const linksPath = 'instanceLinks'
    if (!Array.isArray(value.instanceLinks)) {
      pushIssue(issues, linksPath, 'expected an instanceLinks array')
    } else {
      const copyRootIds = new Set<string>()
      value.instanceLinks.forEach((link: unknown, linkIndex: number) => {
        const path = `${linksPath}[${linkIndex}]`
        if (!isRecord(link)) {
          pushIssue(issues, path, 'expected an instance link object')
          return
        }
        for (const field of ['sourceGroupId', 'copyRootId', 'signature'] as const) {
          if (typeof link[field] !== 'string' || link[field].length === 0) {
            pushIssue(issues, `${path}.${field}`, `expected a non-empty ${field} string`)
          }
        }
        if (typeof link.copyRootId === 'string') {
          if (copyRootIds.has(link.copyRootId)) {
            pushIssue(issues, `${path}.copyRootId`, `duplicate copy root "${link.copyRootId}"`)
          }
          copyRootIds.add(link.copyRootId)
        }
        for (const field of ['nodeIds', 'faceIds'] as const) {
          const map = link[field]
          if (!isRecord(map)) {
            pushIssue(issues, `${path}.${field}`, `expected a ${field} record`)
          } else if (
            Object.values(map).some((target) => typeof target !== 'string' || target.length === 0)
          ) {
            pushIssue(issues, `${path}.${field}`, 'expected string target ids')
          }
        }
        if (link.materialOverrides !== undefined) {
          const overrides = link.materialOverrides
          if (
            !isRecord(overrides) ||
            Object.values(overrides).some(
              (target) => typeof target !== 'string' || target.length === 0,
            )
          ) {
            pushIssue(issues, `${path}.materialOverrides`, 'expected a record of replacement material ids')
          }
        }
        if (link.paintOverrides !== undefined) {
          const overrides = link.paintOverrides
          if (!isRecord(overrides)) {
            pushIssue(issues, `${path}.paintOverrides`, 'expected a paintOverrides record')
          } else {
            for (const [sourcePartId, faceIds] of Object.entries(overrides)) {
              if (sourcePartId.length === 0) {
                pushIssue(issues, `${path}.paintOverrides`, 'expected non-empty source part ids')
                continue
              }
              if (
                !Array.isArray(faceIds) ||
                faceIds.some(
                  (faceId) => typeof faceId !== 'string' || faceId.length === 0,
                )
              ) {
                pushIssue(
                  issues,
                  `${path}.paintOverrides.${sourcePartId}`,
                  'expected an array of source face ids',
                )
              }
            }
          }
        }
      })
    }
  }

  // Named cameras (R06) are optional in older documents (absence means
  // none); when present every record needs a unique id, a non-empty
  // name and a valid explicit pose (R04 fixed-camera rules).
  if (value.cameras !== undefined) {
    const cameras = readArray(value.cameras, 'cameras', issues)
    const cameraIds = new Set<string>()
    cameras.forEach((camera, index) => {
      const path = `cameras[${index}]`
      if (!isRecord(camera)) {
        pushIssue(issues, path, 'expected a camera object')
        return
      }
      if (validateId(camera.id, `${path}.id`, issues)) {
        if (cameraIds.has(camera.id)) {
          pushIssue(
            issues,
            `${path}.id`,
            `duplicate camera id "${camera.id}"`,
          )
        }
        cameraIds.add(camera.id)
      }
      if (!isNonEmptyString(camera.name) || camera.name.length > 120) {
        pushIssue(issues, `${path}.name`, 'expected a non-empty name')
      }
      validateVec3(camera.position, `${path}.position`, issues)
      validateVec3(camera.target, `${path}.target`, issues)
      if (camera.up !== undefined) {
        validateVec3(camera.up, `${path}.up`, issues)
      }
      const projectionValid =
        camera.projection === undefined ||
        camera.projection === 'perspective' ||
        camera.projection === 'orthographic'
      if (!projectionValid) {
        pushIssue(
          issues,
          `${path}.projection`,
          "expected 'perspective' or 'orthographic'",
        )
      }
      const fovValid =
        camera.fovDegrees === undefined ||
        (isFiniteNumber(camera.fovDegrees) &&
          camera.fovDegrees > 0 &&
          camera.fovDegrees < 180)
      if (!fovValid) {
        pushIssue(
          issues,
          `${path}.fovDegrees`,
          'expected a finite number > 0 and < 180',
        )
      }
      const orthoValid =
        camera.orthoHeight === undefined ||
        (isFiniteNumber(camera.orthoHeight) && camera.orthoHeight > 0)
      if (!orthoValid) {
        pushIssue(
          issues,
          `${path}.orthoHeight`,
          'expected a finite number > 0',
        )
      }
      if (camera.locked !== undefined && typeof camera.locked !== 'boolean') {
        pushIssue(issues, `${path}.locked`, 'expected a boolean locked flag')
      }
      if (camera.shift !== undefined) {
        const shift = camera.shift
        if (
          !isRecord(shift) ||
          !isFiniteNumber(shift.x) ||
          !isFiniteNumber(shift.y)
        ) {
          pushIssue(
            issues,
            `${path}.shift`,
            'expected a finite { x, y } normalized shift',
          )
        } else if (
          Object.keys(shift).some((key) => key !== 'x' && key !== 'y')
        ) {
          pushIssue(
            issues,
            `${path}.shift`,
            'shift accepts only x and y',
          )
        }
      }
      const hasNear = camera.near !== undefined
      const hasFar = camera.far !== undefined
      if (hasNear !== hasFar) {
        pushIssue(
          issues,
          hasNear ? `${path}.far` : `${path}.near`,
          'near and far must be supplied together',
        )
      }
      const nearValid =
        !hasNear || (isFiniteNumber(camera.near) && camera.near > 0)
      if (!nearValid) {
        pushIssue(
          issues,
          `${path}.near`,
          'expected a finite number > 0',
        )
      }
      const farValid =
        !hasFar || (isFiniteNumber(camera.far) && camera.far > 0)
      if (!farValid) {
        pushIssue(
          issues,
          `${path}.far`,
          'expected a finite number > 0',
        )
      }
      if (
        hasNear &&
        hasFar &&
        nearValid &&
        farValid &&
        isFiniteNumber(camera.near) &&
        isFiniteNumber(camera.far) &&
        !(camera.far > camera.near)
      ) {
        pushIssue(
          issues,
          `${path}.far`,
          'far must be greater than near',
        )
      }
      if (camera.binding !== undefined) {
        const bindingPath = `${path}.binding`
        if (!isRecord(camera.binding)) {
          pushIssue(issues, bindingPath, 'expected a camera binding object')
          return
        }
        const bindingRecord = camera.binding
        for (const key of Object.keys(bindingRecord)) {
          if (
            key !== 'attachment' &&
            key !== 'aim' &&
            key !== 'rotationOffset' &&
            key !== 'rollDegrees'
          ) {
            pushIssue(
              issues,
              `${bindingPath}.${key}`,
              'unknown camera binding field',
            )
          }
        }
        if (
          bindingRecord.attachment === undefined &&
          bindingRecord.aim === undefined
        ) {
          pushIssue(
            issues,
            bindingPath,
            'expected an attachment or aim node binding',
          )
        }
        const validateNodeBinding = (
          field: 'attachment' | 'aim',
        ): void => {
          const nodeBinding = bindingRecord[field]
          if (nodeBinding === undefined) return
          const fieldPath = `${bindingPath}.${field}`
          if (!isRecord(nodeBinding)) {
            pushIssue(issues, fieldPath, 'expected a node binding object')
            return
          }
          for (const key of Object.keys(nodeBinding)) {
            if (key !== 'nodeId' && key !== 'offset' && key !== 'space') {
              pushIssue(
                issues,
                `${fieldPath}.${key}`,
                'unknown node binding field',
              )
            }
          }
          if (!isNonEmptyString(nodeBinding.nodeId)) {
            pushIssue(
              issues,
              `${fieldPath}.nodeId`,
              'expected a non-empty node id',
            )
          }
          validateVec3(nodeBinding.offset, `${fieldPath}.offset`, issues)
          if (nodeBinding.space !== 'local' && nodeBinding.space !== 'world') {
            pushIssue(
              issues,
              `${fieldPath}.space`,
              "expected 'local' or 'world'",
            )
          }
        }
        validateNodeBinding('attachment')
        validateNodeBinding('aim')
        if (bindingRecord.rotationOffset !== undefined) {
          if (bindingRecord.attachment === undefined) {
            pushIssue(
              issues,
              `${bindingPath}.rotationOffset`,
              'rotationOffset requires an attachment binding',
            )
          }
          const rotation = bindingRecord.rotationOffset
          if (
            !isRecord(rotation) ||
            !isFiniteNumber(rotation.x) ||
            !isFiniteNumber(rotation.y) ||
            !isFiniteNumber(rotation.z) ||
            !isFiniteNumber(rotation.w) ||
            Object.keys(rotation).some(
              (key) =>
                key !== 'x' && key !== 'y' && key !== 'z' && key !== 'w',
            ) ||
            !(Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w) > 1e-12)
          ) {
            pushIssue(
              issues,
              `${bindingPath}.rotationOffset`,
              'expected a finite nonzero quaternion',
            )
          }
        }
        if (
          bindingRecord.rollDegrees !== undefined
          && !isFiniteNumber(bindingRecord.rollDegrees)
        ) {
          pushIssue(
            issues,
            `${bindingPath}.rollDegrees`,
            'expected a finite roll angle in degrees',
          )
        }
      }
      if (projectionValid && fovValid && orthoValid) {
        const effectiveProjection =
          camera.projection ??
          (camera.orthoHeight !== undefined ? 'orthographic' : 'perspective')
        if (camera.fovDegrees !== undefined && effectiveProjection === 'orthographic') {
          pushIssue(
            issues,
            `${path}.fovDegrees`,
            'fovDegrees is incompatible with orthographic projection',
          )
        }
        if (camera.orthoHeight !== undefined && effectiveProjection === 'perspective') {
          pushIssue(
            issues,
            `${path}.orthoHeight`,
            'orthoHeight is incompatible with perspective projection',
          )
        }
      }
      const position = camera.position as { x?: unknown; y?: unknown; z?: unknown } | undefined
      const target = camera.target as { x?: unknown; y?: unknown; z?: unknown } | undefined
      const up = camera.up as { x?: unknown; y?: unknown; z?: unknown } | undefined
      if (
        isRecord(position) && isRecord(target)
        && isFiniteNumber(position.x) && isFiniteNumber(position.y) && isFiniteNumber(position.z)
        && isFiniteNumber(target.x) && isFiniteNumber(target.y) && isFiniteNumber(target.z)
      ) {
        const viewX = (target.x as number) - (position.x as number)
        const viewY = (target.y as number) - (position.y as number)
        const viewZ = (target.z as number) - (position.z as number)
        const distance = Math.hypot(viewX, viewY, viewZ)
        if (!(distance > 1e-12)) {
          pushIssue(issues, `${path}.target`, 'target must differ from position')
        } else if (
          up !== undefined
          && isFiniteNumber(up.x) && isFiniteNumber(up.y) && isFiniteNumber(up.z)
        ) {
          const upLength = Math.hypot(up.x as number, up.y as number, up.z as number)
          if (!(upLength > 1e-12)) {
            pushIssue(issues, `${path}.up`, 'up must be nonzero')
          } else {
            const crossX = (viewY / distance) * (up.z as number) - (viewZ / distance) * (up.y as number)
            const crossY = (viewZ / distance) * (up.x as number) - (viewX / distance) * (up.z as number)
            const crossZ = (viewX / distance) * (up.y as number) - (viewY / distance) * (up.x as number)
            if (Math.hypot(crossX, crossY, crossZ) / upLength <= 1e-9) {
              pushIssue(
                issues,
                `${path}.up`,
                'up must not be parallel to the view direction',
              )
            }
          }
        }
      }
    })
  }

  issues.push(
    ...validateProjectExtras({
      assetExtras: value.assetExtras,
      groups: groups as { extras?: unknown }[],
      parts: parts as { extras?: unknown }[],
    }),
  )

  // Asset profiles (A1): validated shape, top-level-group placement and
  // document-wide assetId uniqueness at the load boundary.
  const assetProfileOf = (node: unknown): Record<string, unknown> | undefined => {
    if (!isRecord(node) || !isPlainRecord(node.extras)) {
      return undefined
    }
    return 'assetProfile' in node.extras
      ? (node.extras as Record<string, unknown>)
      : undefined
  }
  const seenAssetIds = new Map<string, string>()
  groups.forEach((group, index) => {
    const extras = isRecord(group) && isPlainRecord(group.extras) ? group.extras : undefined
    if (extras === undefined || !('assetProfile' in extras)) {
      return
    }
    const profilePath = `groups[${index}].extras.assetProfile`
    const profile = (extras as Record<string, unknown>).assetProfile
    issues.push(...validateAssetProfile(profile, profilePath))
    const parentGroupId = (group as { parentGroupId?: unknown }).parentGroupId
    if (parentGroupId !== null) {
      pushIssue(
        issues,
        profilePath,
        'assetProfile requires a top-level group (parentGroupId null)',
      )
    }
    if (isPlainRecord(profile) && typeof profile.assetId === 'string') {
      const prior = seenAssetIds.get(profile.assetId)
      if (prior !== undefined) {
        pushIssue(
          issues,
          `${profilePath}.assetId`,
          `duplicate assetId "${profile.assetId}" (first declared at ${prior})`,
        )
      } else {
        seenAssetIds.set(profile.assetId, profilePath)
      }
    }
  })
  parts.forEach((part, index) => {
    if (assetProfileOf(part) !== undefined) {
      pushIssue(
        issues,
        `parts[${index}].extras.assetProfile`,
        'assetProfile is only allowed on top-level groups',
      )
    }
  })

  // Sockets (A2): validated shape + name matches the carrying group;
  // sockets live on groups only.
  groups.forEach((group, index) => {
    const extras =
      isRecord(group) && isPlainRecord(group.extras) ? group.extras : undefined
    if (extras === undefined || !('socket' in extras)) {
      return
    }
    const socketPath = `groups[${index}].extras.socket`
    const expectedName =
      typeof (group as { name?: unknown }).name === 'string'
        ? ((group as { name: string }).name as string)
        : undefined
    issues.push(
      ...validateAssetSocket(
        (extras as Record<string, unknown>).socket,
        socketPath,
        expectedName,
      ),
    )
  })
  parts.forEach((part, index) => {
    const extras =
      isRecord(part) && isPlainRecord(part.extras) ? part.extras : undefined
    if (extras !== undefined && 'socket' in extras) {
      pushIssue(
        issues,
        `parts[${index}].extras.socket`,
        'socket is only allowed on groups',
      )
    }
  })

  const nodeIds = new Set<string>()
  const groupIds = new Set<string>()
  const parentById = new Map<string, string>()
  const parentPathById = new Map<string, string>()

  groups.forEach((group, index) => {
    const path = `groups[${index}]`
    if (!isRecord(group)) {
      pushIssue(issues, path, 'expected a group object')
      return
    }

    validateNode(group, path, issues, nodeIds)

    if (isNonEmptyString(group.id)) {
      groupIds.add(group.id)
    }

    const parentValue = group.parentGroupId
    if (parentValue === null) {
      return
    }

    if (!isNonEmptyString(parentValue)) {
      pushIssue(issues, `${path}.parentGroupId`, 'expected a group id or null')
      return
    }

    if (isNonEmptyString(group.id)) {
      parentById.set(group.id, parentValue)
      parentPathById.set(group.id, `${path}.parentGroupId`)
    }
  })

  for (const [groupId, parentId] of parentById) {
    if (!groupIds.has(parentId)) {
      pushIssue(
        issues,
        parentPathById.get(groupId) ?? 'groups',
        `references unknown parent group "${parentId}"`,
      )
    }
  }

  reportGroupCycles(parentById, parentPathById, issues)

  const partIds = new Set<string>()
  const allVertexIds = new Set<string>()
  const allFaceIds = new Set<string>()
  const faceTextureRefs: Array<{ textureId: string; path: string }> = []
  const textureOwnerRefs: Array<{ ownerPartId: string; path: string }> = []

  parts.forEach((part, index) => {
    const path = `parts[${index}]`
    if (!isRecord(part)) {
      pushIssue(issues, path, 'expected a part object')
      return
    }

    validateNode(part, path, issues, nodeIds)

    if (isNonEmptyString(part.id)) {
      partIds.add(part.id)
    }

    validateParentGroup(part.parentGroupId, `${path}.parentGroupId`, groupIds, issues)

    const partVertexIds = new Set<string>()
    validateMesh(
      part.mesh,
      `${path}.mesh`,
      issues,
      partVertexIds,
      allVertexIds,
      allFaceIds,
      faceTextureRefs,
    )
  })

  validateProceduralRecipeRecords(value.recipes, 'recipes', issues)
  if (Array.isArray(value.recipes)) {
    const recipePartIds = new Set<string>()
    value.recipes.forEach((recipe, index) => {
      if (!isRecord(recipe)) {
        return
      }
      if (recipe.kind === 'paired-control-surfaces') {
        if (
          isNonEmptyString(recipe.sourceGroupId) &&
          !groupIds.has(recipe.sourceGroupId)
        ) {
          pushIssue(
            issues,
            `recipes[${index}].sourceGroupId`,
            `references unknown group "${recipe.sourceGroupId}"`,
          )
        }
        const params = isRecord(recipe.params) ? recipe.params : {}
        if (
          isNonEmptyString(params.hullPartId) &&
          !partIds.has(params.hullPartId)
        ) {
          pushIssue(
            issues,
            `recipes[${index}].params.hullPartId`,
            `references unknown part "${params.hullPartId}"`,
          )
        }
        const ownership = isRecord(recipe.ownership) ? recipe.ownership : {}
        const mounts = Array.isArray(ownership.mounts) ? ownership.mounts : []
        mounts.forEach((mount, mountIndex) => {
          if (!isRecord(mount)) {
            return
          }
          if (
            isNonEmptyString(mount.mountGroupId) &&
            !groupIds.has(mount.mountGroupId)
          ) {
            pushIssue(
              issues,
              `recipes[${index}].ownership.mounts[${mountIndex}].mountGroupId`,
              `references unknown group "${mount.mountGroupId}"`,
            )
          }
          if (
            isNonEmptyString(mount.surfacePartId) &&
            !partIds.has(mount.surfacePartId)
          ) {
            pushIssue(
              issues,
              `recipes[${index}].ownership.mounts[${mountIndex}].surfacePartId`,
              `references unknown part "${mount.surfacePartId}"`,
            )
          }
          if (
            isNonEmptyString(mount.surfacePartId) &&
            isNonEmptyString(params.hullPartId) &&
            mount.surfacePartId === params.hullPartId
          ) {
            pushIssue(
              issues,
              `recipes[${index}].ownership.mounts[${mountIndex}].surfacePartId`,
              'cyclic ownership: a paired control surface cannot own the hull part',
            )
          }
        })
        return
      }
      if (recipe.kind === 'radial-assembly') {
        if (
          isNonEmptyString(recipe.sourceGroupId) &&
          !groupIds.has(recipe.sourceGroupId)
        ) {
          pushIssue(
            issues,
            `recipes[${index}].sourceGroupId`,
            `references unknown group "${recipe.sourceGroupId}"`,
          )
        }
        const ownership = isRecord(recipe.ownership) ? recipe.ownership : {}
        const slots = Array.isArray(ownership.slots) ? ownership.slots : []
        slots.forEach((slot, slotIndex) => {
          if (!isRecord(slot) || !Array.isArray(slot.nodes)) {
            return
          }
          slot.nodes.forEach((node, nodeIndex) => {
            if (
              !isRecord(node) ||
              !isNonEmptyString(node.nodeId) ||
              groupIds.has(node.nodeId) ||
              partIds.has(node.nodeId)
            ) {
              return
            }
            pushIssue(
              issues,
              `recipes[${index}].ownership.slots[${slotIndex}].nodes[${nodeIndex}].nodeId`,
              `references unknown node "${node.nodeId}"`,
            )
          })
        })
        const params = isRecord(recipe.params) ? recipe.params : {}
        if (
          isRecord(params.spoke) &&
          isNonEmptyString(params.spoke.partId) &&
          !partIds.has(params.spoke.partId)
        ) {
          pushIssue(
            issues,
            `recipes[${index}].params.spoke.partId`,
            `references unknown part "${params.spoke.partId}"`,
          )
        }
        return
      }
      if (recipe.kind === 'curved-armor') {
        const ownership = isRecord(recipe.ownership) ? recipe.ownership : {}
        const ownedIds: Array<readonly [unknown, string]> = [
          ...(Array.isArray(ownership.supportIds)
            ? ownership.supportIds.map(
                (id, idIndex) => [id, `recipes[${index}].ownership.supportIds[${idIndex}]`] as const,
              )
            : []),
          ...(Array.isArray(ownership.childIds)
            ? ownership.childIds.map(
                (id, idIndex) => [id, `recipes[${index}].ownership.childIds[${idIndex}]`] as const,
              )
            : []),
        ]
        for (const [id, idPath] of ownedIds) {
          if (isNonEmptyString(id) && !partIds.has(id)) {
            pushIssue(issues, idPath, `references unknown part "${id}"`)
          }
        }
        const params = isRecord(recipe.params) ? recipe.params : {}
        if (Array.isArray(params.bindings)) {
          params.bindings.forEach((binding, bindingIndex) => {
            if (!isRecord(binding)) {
              return
            }
            for (const field of ['supportId', 'childId'] as const) {
              const referenced = binding[field]
              if (isNonEmptyString(referenced) && !partIds.has(referenced)) {
                pushIssue(
                  issues,
                  `recipes[${index}].params.bindings[${bindingIndex}].${field}`,
                  `references unknown part "${referenced}"`,
                )
              }
            }
          })
        }
        return
      }
      if (!isNonEmptyString(recipe.partId)) {
        return
      }
      if (recipePartIds.has(recipe.partId)) {
        return
      }
      recipePartIds.add(recipe.partId)
      if (!partIds.has(recipe.partId)) {
        pushIssue(
          issues,
          `recipes[${index}].partId`,
          `references unknown part "${recipe.partId}"`,
        )
      }
    })
  }

  const textureIds = new Set<string>()

  textures.forEach((texture, index) => {
    const path = `textures[${index}]`
    if (!isRecord(texture)) {
      pushIssue(issues, path, 'expected a texture object')
      return
    }

    if (validateId(texture.id, `${path}.id`, issues)) {
      if (textureIds.has(texture.id)) {
        pushIssue(issues, `${path}.id`, `duplicate texture id "${texture.id}"`)
      }
      textureIds.add(texture.id)
    }

    if (!validateId(texture.ownerPartId, `${path}.ownerPartId`, issues)) {
      pushIssue(issues, `${path}.ownerPartId`, 'expected an owning part id')
    } else {
      textureOwnerRefs.push({
        ownerPartId: texture.ownerPartId,
        path: `${path}.ownerPartId`,
      })
    }

    if (!isPositiveInteger(texture.width)) {
      pushIssue(issues, `${path}.width`, 'expected a positive integer width')
    }

    if (!isPositiveInteger(texture.height)) {
      pushIssue(issues, `${path}.height`, 'expected a positive integer height')
    }

    if (
      texture.kind !== undefined &&
      texture.kind !== 'slot' &&
      texture.kind !== 'imported'
    ) {
      pushIssue(
        issues,
        `${path}.kind`,
        'expected "slot", "imported", or an omitted kind',
      )
    }

    if (texture.kind === 'imported') {
      validateImportedImageSource(
        texture.source,
        `${path}.source`,
        issues,
        texture.width,
        texture.height,
      )
    } else if (texture.source !== undefined) {
      pushIssue(
        issues,
        `${path}.source`,
        'expected no source metadata for a slot texture',
      )
    }

    if (texture.layout !== undefined) {
      const layoutPath = `${path}.layout`
      if (!isRecord(texture.layout)) {
        pushIssue(issues, layoutPath, 'expected a layout object')
      } else {
        const regions = texture.layout.regions
        if (!Array.isArray(regions)) {
          pushIssue(issues, `${layoutPath}.regions`, 'expected an array of layout regions')
        } else {
          if (regions.length > MAX_SHEET_LAYOUT_REGIONS) {
            pushIssue(
              issues,
              `${layoutPath}.regions`,
              `expected at most ${MAX_SHEET_LAYOUT_REGIONS} layout regions, received ${regions.length}`,
            )
          }
          const regionNames = new Set<string>()
          regions.forEach((region, regionIndex) => {
            const regionPath = `${layoutPath}.regions[${regionIndex}]`
            if (!isRecord(region)) {
              pushIssue(issues, regionPath, 'expected a layout region object')
              return
            }
            if (
              !isNonEmptyString(region.name) ||
              [...region.name].length > 120
            ) {
              pushIssue(
                issues,
                `${regionPath}.name`,
                'expected a nonblank region name of at most 120 characters',
              )
            } else if (regionNames.has(region.name)) {
              pushIssue(
                issues,
                `${regionPath}.name`,
                `duplicate region name "${region.name}"`,
              )
            } else {
              regionNames.add(region.name)
            }
            const bounds: Record<string, number> = {
              x: 0,
              y: 0,
              width: 1,
              height: 1,
            }
            for (const field of ['x', 'y', 'width', 'height'] as const) {
              if (
                !Number.isSafeInteger(region[field]) ||
                (region[field] as number) < bounds[field]
              ) {
                pushIssue(
                  issues,
                  `${regionPath}.${field}`,
                  `expected region ${field} to be an integer >= ${bounds[field]}`,
                )
              }
            }
            if (
              Number.isSafeInteger(region.x) &&
              Number.isSafeInteger(region.width) &&
              isPositiveInteger(texture.width) &&
              (region.x as number) + (region.width as number) > texture.width
            ) {
              pushIssue(
                issues,
                `${regionPath}.x`,
                'expected region to lie inside the texture width',
              )
            }
            if (
              Number.isSafeInteger(region.y) &&
              Number.isSafeInteger(region.height) &&
              isPositiveInteger(texture.height) &&
              (region.y as number) + (region.height as number) > texture.height
            ) {
              pushIssue(
                issues,
                `${regionPath}.y`,
                'expected region to lie inside the texture height',
              )
            }
          })
        }
        if (typeof texture.layout.locked !== 'boolean') {
          pushIssue(issues, `${layoutPath}.locked`, 'expected a boolean locked flag')
        }
      }
    }

    if (texture.normalMap !== undefined) {
      const normalPath = `${path}.normalMap`
      const normalMap = texture.normalMap
      if (!isRecord(normalMap)) {
        pushIssue(issues, normalPath, 'expected a normal map object')
      } else {
        if (normalMap.kind !== 'png' && normalMap.kind !== 'height') {
          pushIssue(
            issues,
            `${normalPath}.kind`,
            'expected "png" or "height" for a surface layer',
          )
        }
        if (typeof normalMap.enabled !== 'boolean') {
          pushIssue(
            issues,
            `${normalPath}.enabled`,
            'expected a boolean enabled flag',
          )
        }
        if (
          typeof normalMap.strength !== 'number' ||
          !Number.isFinite(normalMap.strength) ||
          normalMap.strength < TEXTURE_NORMAL_MAP_MIN_STRENGTH ||
          normalMap.strength > TEXTURE_NORMAL_MAP_MAX_STRENGTH
        ) {
          pushIssue(
            issues,
            `${normalPath}.strength`,
            `expected a finite normal map strength in [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}]`,
          )
        }
        if (!(normalMap.sourceBytes instanceof Uint8Array)) {
          pushIssue(
            issues,
            `${normalPath}.sourceBytes`,
            'expected normal map PNG bytes as a Uint8Array',
          )
        } else if (!hasPngSignature(normalMap.sourceBytes)) {
          pushIssue(
            issues,
            `${normalPath}.sourceBytes`,
            'expected normal map source bytes to be a PNG image',
          )
        }
        if (!isPositiveInteger(normalMap.width)) {
          pushIssue(
            issues,
            `${normalPath}.width`,
            'expected a positive integer normal map width',
          )
        } else if (
          isPositiveInteger(texture.width) &&
          normalMap.width !== texture.width
        ) {
          pushIssue(
            issues,
            `${normalPath}.width`,
            `expected normal map width ${texture.width}, received ${normalMap.width}`,
          )
        }
        if (!isPositiveInteger(normalMap.height)) {
          pushIssue(
            issues,
            `${normalPath}.height`,
            'expected a positive integer normal map height',
          )
        } else if (
          isPositiveInteger(texture.height) &&
          normalMap.height !== texture.height
        ) {
          pushIssue(
            issues,
            `${normalPath}.height`,
            `expected normal map height ${texture.height}, received ${normalMap.height}`,
          )
        }
      }
    }

    if (!(texture.pixels instanceof Uint8Array)) {
      pushIssue(issues, `${path}.pixels`, 'expected RGBA bytes as a Uint8Array')
      return
    }

    if (isPositiveInteger(texture.width) && isPositiveInteger(texture.height)) {
      const expectedLength = texture.width * texture.height * 4
      if (texture.pixels.length !== expectedLength) {
        pushIssue(
          issues,
          `${path}.pixels`,
          `expected ${expectedLength} RGBA bytes for ${texture.width}x${texture.height}, received ${texture.pixels.length}`,
        )
      }
    }
  })

  for (const ref of faceTextureRefs) {
    if (!textureIds.has(ref.textureId)) {
      pushIssue(issues, ref.path, `references unknown texture "${ref.textureId}"`)
    }
  }

  for (const ref of textureOwnerRefs) {
    if (!partIds.has(ref.ownerPartId)) {
      pushIssue(
        issues,
        ref.path,
        `references unknown owner part "${ref.ownerPartId}"`,
      )
    }
  }

  // Camera bindings (FL8.11) must reference existing part/group ids; a
  // dangling binding is rejected instead of silently surviving deletion.
  if (Array.isArray(value.cameras)) {
    value.cameras.forEach((camera, cameraIndex) => {
      if (!isRecord(camera) || !isRecord(camera.binding)) return
      for (const field of ['attachment', 'aim'] as const) {
        const binding = camera.binding[field]
        if (
          isRecord(binding) &&
          isNonEmptyString(binding.nodeId) &&
          !nodeIds.has(binding.nodeId)
        ) {
          pushIssue(
            issues,
            `cameras[${cameraIndex}].binding.${field}.nodeId`,
            `references unknown node "${binding.nodeId}"`,
          )
        }
      }
    })
  }

  // Typed cinematic lights (R01) are optional in older documents
  // (absence means none and legacy point lights stay untouched); when
  // present, parent/aim references must resolve against the node ids
  // collected above, ids must be unique (and must not collide with
  // surviving legacy point ids), and the enabled local lights must fit
  // the shared eight-slot budget alongside the legacy points.
  if (value.lights !== undefined) {
    const legacyPoints =
      isRecord(value.presentation) && Array.isArray(value.presentation.pointLights)
        ? (value.presentation.pointLights as unknown[])
        : []
    const legacyPointIds = new Set<string>()
    for (const point of legacyPoints) {
      if (isRecord(point) && isNonEmptyString(point.id)) {
        legacyPointIds.add(point.id)
      }
    }
    validateTypedLightRecords(value.lights, 'lights', issues, {
      nodeIds,
      legacyPointLightCount: legacyPoints.length,
      legacyPointLightIds: legacyPointIds,
    })
  }

  // M08–M10 cinematic records (1.17, format v45): optional in older
  // documents. Structural issues land at exact `bezierRoutes[i]` /
  // `pathConstraints[i]` / `cameraRigs[i]` paths; cross-references
  // (route parent, constraint subject/route/anchor, rig camera/clip/
  // subject/route and duplicate channel owners) resolve against the
  // document being validated. Dangling references REFUSE (coded at
  // preflight/resolution too) — they are never retargeted or scrubbed.
  const cinematicDocView = {
    parts: Array.isArray(value.parts) ? value.parts : [],
    groups: Array.isArray(value.groups) ? value.groups : [],
    clips: Array.isArray(value.clips) ? value.clips : [],
    cameras: Array.isArray(value.cameras) ? value.cameras : [],
  } as unknown as ProjectDocument
  if (value.bezierRoutes !== undefined) {
    if (!Array.isArray(value.bezierRoutes)) {
      pushIssue(issues, 'bezierRoutes', 'expected a bezierRoutes array')
    } else {
      const routeIds = new Set<string>()
      value.bezierRoutes.forEach((route: unknown, routeIndex: number) => {
        const path = `bezierRoutes[${routeIndex}]`
        for (const message of validateBezierPathRecord(route)) {
          pushIssue(issues, path, message)
        }
        if (isRecord(route) && isNonEmptyString(route.id)) {
          if (routeIds.has(route.id)) {
            pushIssue(issues, `${path}.id`, `duplicate bezier route id "${route.id}"`)
          }
          routeIds.add(route.id)
          if (route.space === 'local' && route.parentId !== undefined) {
            if (!isNonEmptyString(route.parentId) || !nodeIds.has(route.parentId)) {
              pushIssue(
                issues,
                `${path}.parentId`,
                `local bezier route parent "${String(route.parentId)}" is not in the document`,
              )
            }
          }
        } else if (isRecord(route)) {
          pushIssue(issues, `${path}.id`, 'bezier route id must be a nonblank string')
        }
      })
    }
  }
  if (value.pathConstraints !== undefined) {
    if (!Array.isArray(value.pathConstraints)) {
      pushIssue(issues, 'pathConstraints', 'expected a pathConstraints array')
    } else {
      const records = value.pathConstraints as PathConstraintRecord[]
      const routes = Array.isArray(value.bezierRoutes)
        ? (value.bezierRoutes as BezierPathRecord[])
        : []
      const indexById = new Map<string, number>()
      records.forEach((record, recordIndex) => {
        if (isRecord(record) && isNonEmptyString(record.id)) {
          indexById.set(record.id, recordIndex)
        }
      })
      let constraintIssues: string[] = []
      try {
        constraintIssues = validatePathConstraintRecords(
          records,
          cinematicDocView,
          routes,
        )
      } catch (error) {
        constraintIssues = [
          error instanceof Error ? error.message : String(error),
        ]
      }
      for (const message of constraintIssues) {
        const match = /^\[([^\]]+)\]\s*/.exec(message)
        const recordIndex = match === null ? undefined : indexById.get(match[1])
        pushIssue(
          issues,
          recordIndex === undefined
            ? 'pathConstraints'
            : `pathConstraints[${recordIndex}]`,
          message,
        )
      }
    }
  }
  if (value.cameraRigs !== undefined) {
    if (!Array.isArray(value.cameraRigs)) {
      pushIssue(issues, 'cameraRigs', 'expected a cameraRigs array')
    } else {
      const rigs = value.cameraRigs as CameraRigRecord[]
      if (rigs.length > MAX_CAMERA_RIGS) {
        pushIssue(
          issues,
          'cameraRigs',
          `camera rigs accept at most ${MAX_CAMERA_RIGS} records; received ${rigs.length}`,
        )
      }
      const routes = Array.isArray(value.bezierRoutes)
        ? (value.bezierRoutes as BezierPathRecord[])
        : []
      const rigIds = new Set<string>()
      rigs.forEach((rig: unknown, rigIndex: number) => {
        const path = `cameraRigs[${rigIndex}]`
        for (const message of validateCameraRigRecord(rig)) {
          pushIssue(issues, path, message)
        }
        if (isRecord(rig) && isNonEmptyString(rig.id)) {
          if (rigIds.has(rig.id)) {
            pushIssue(issues, `${path}.id`, `duplicate camera rig id "${rig.id}"`)
          }
          rigIds.add(rig.id)
        }
      })
      // Cross-reference / ownership errors only (key-conflict warnings
      // stay bake-preview material, not archive defects).
      const structurallySound = rigs.filter(
        (rig) => validateCameraRigRecord(rig).length === 0,
      )
      for (const rig of structurallySound) {
        const rigIndex = rigs.indexOf(rig)
        let diagnostics: ReturnType<typeof diagnoseCameraRigOwnership> = []
        try {
          diagnostics = diagnoseCameraRigOwnership(cinematicDocView, rig, {
            routes,
            peers: structurallySound,
          })
        } catch (error) {
          pushIssue(
            issues,
            `cameraRigs[${rigIndex}]`,
            error instanceof Error ? error.message : String(error),
          )
          continue
        }
        for (const diagnostic of diagnostics) {
          if (diagnostic.severity === 'error') {
            pushIssue(issues, `cameraRigs[${rigIndex}]`, diagnostic.message)
          }
        }
      }
    }
  }

  issues.push(
    ...validateAnimationClips(
      value.clips,
      nodeIds,
      'clips',
      Array.isArray(value.cameras) ? value.cameras : [],
      Array.isArray(value.textures) ? value.textures : [],
      Array.isArray(value.materials) ? value.materials : [],
      // R04 + A5 + R07 (3.21): typed-lamp (`light`), project-global,
      // ordered-fog and local-fog lanes validate against the composed
      // registry; cinematic-tone extension lanes keep the
      // pre-existing rejection at this boundary (see evidence 3.17).
      DOCUMENT_CLIP_PROPERTY_REGISTRY,
    ),
  )

  if (value.sharedRig !== undefined) {
    issues.push(...validateSharedRigDefinition(value.sharedRig))
  }

  if (value.skins !== undefined) {
    issues.push(...validatePartSkinRecords({
      parts: Array.isArray(value.parts) ? (value.parts as PartRecord[]) : [],
      groups: Array.isArray(value.groups) ? (value.groups as GroupRecord[]) : [],
      sharedRig: value.sharedRig as SharedRigDefinition | undefined,
      skins: value.skins as PartSkinRecord[],
    }))
  }

  return issues
}

/** Throw a detailed error when a candidate document is invalid. */
export function assertValidProjectDocument(
  value: unknown,
): asserts value is ProjectDocument {
  const issues = validateProjectDocument(value)
  if (issues.length > 0) {
    throw new ProjectDocumentValidationError(issues)
  }
}
