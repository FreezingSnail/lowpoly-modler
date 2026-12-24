/**
 * Plain, renderer-independent description of an editable low-poly project.
 *
 * The module deliberately avoids React, the DOM, and Three.js objects. The
 * editor mutates a `ProjectDocument`; renderers and codecs derive their own
 * data from it. All entity identifiers are stable strings so they survive a
 * save/reopen round trip.
 */

import { validateAnimationClips } from './animationClipValidation'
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

export type { PartSkinRecord } from './partSkin'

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
export const PROCEDURAL_RECIPE_VERSIONS = {
  'annular-sector': ANNULAR_RECIPE_VERSION,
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

/** Any persisted recipe record. */
export type ProceduralRecipeRecord =
  | AnnularRecipeRecord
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
      ? options.materials.map((material) => ({
          id: material.id,
          name: material.name,
          color: [...material.color] as Rgba,
          ...(material.unlit === true ? { unlit: true } : {}),
          ...(material.emissive === undefined
            ? {}
            : { emissive: [...material.emissive] as [number, number, number] }),
          ...(material.mapTint === undefined
            ? {}
            : { mapTint: [...material.mapTint] as [number, number, number] }),
          ...(material.alphaMode === undefined
            ? {}
            : { alphaMode: material.alphaMode }),
          ...(material.alphaCutoff === undefined
            ? {}
            : { alphaCutoff: material.alphaCutoff }),
          ...(material.emissiveStrength === undefined
            ? {}
            : { emissiveStrength: material.emissiveStrength }),
          ...(material.metallic === undefined
            ? {}
            : { metallic: material.metallic }),
          ...(material.roughness === undefined
            ? {}
            : { roughness: material.roughness }),
          ...(material.doubleSided === undefined
            ? {}
            : { doubleSided: material.doubleSided }),
        }))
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
  value.forEach((recipe, index) => {
    const recipePath = `${path}[${index}]`
    if (!isRecord(recipe)) {
      pushIssue(issues, recipePath, 'expected a procedural recipe object')
      return
    }
    const isRadial = recipe.kind === 'radial-assembly'
    const isPaired = recipe.kind === 'paired-control-surfaces'
    for (const key of Object.keys(recipe)) {
      const allowed =
        key === 'kind' ||
        key === 'version' ||
        key === 'params' ||
        key === 'ownership' ||
        key === 'signature' ||
        (isRadial || isPaired ? key === 'sourceGroupId' : key === 'partId')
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

  issues.push(
    ...validateAnimationClips(
      value.clips,
      nodeIds,
      'clips',
      Array.isArray(value.cameras) ? value.cameras : [],
      Array.isArray(value.textures) ? value.textures : [],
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
