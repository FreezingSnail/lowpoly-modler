/**
 * Versioned JSON manifest for the editable project format.
 *
 * The manifest is a renderer-independent, JSON-safe view of a
 * `ProjectDocument`. Texture pixels are deliberately absent: the archive layer
 * resolves the referenced PNG payloads and passes them back through
 * `readTexturePixels` when parsing.
 */

import {
  DEFAULT_TEXTURE_PAGE_SIZE,
  ProjectDocumentValidationError,
  authoredFaceFlags,
  cloneJsonRecord,
  hasAuthoredFaceFlags,
  validateExtrasRecord,
  validateProjectDocument,
  validateProjectExtras,
  cloneNamedCameraRecord,
  cloneMaterialCinematicRecord,
  type NamedCameraRecord,
  type JsonRecord,
  type Face,
  type GroupRecord,
  type ImportedImageMetadata,
  type MaterialRecord,
  cloneInstanceLinks,
  cloneProjectPresentation,
  cloneProceduralRecipes,
  validateProceduralRecipeRecords,
  type InstanceLinkRecord,
  type ProceduralRecipeRecord,
  type ProjectPresentation,
  type Mesh,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureKind,
  type TextureLayout,
  type TexturePageSize,
  type TextureRecord,
  type ValidationIssue,
} from '../editor/document'
import {
  cloneAnimationClips,
  validateAnimationClips,
} from '../editor/animationClipValidation'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { createOrderedFogPropertyRegistry } from '../viewport/orderedFog'
import { createLocalFogPropertyRegistry } from '../viewport/localFogVolumes'
import { createContactAOPropertyRegistry } from '../viewport/contactAO'

/**
 * Mirrors document.ts (A5 + R07 wiring, 3.21; R09 wiring, 3.25):
 * ordered-fog, local-fog and contact-AO lanes validate at manifest
 * load against the composed light+fog+local-fog+contact-AO registry.
 */
const MANIFEST_CLIP_PROPERTY_REGISTRY = createContactAOPropertyRegistry(
  createLocalFogPropertyRegistry(
    createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
  ),
)
import type { AnimationClip } from '../editor/animationTypes'
import {
  cloneSharedRig,
  validateSharedRigDefinition,
  type SharedRigDefinition,
} from '../editor/sharedRig'
import { isDefaultTextureSize } from '../paint/textureSize'
import {
  clonePartSkins,
  validatePartSkinRecords,
  type PartSkinRecord,
} from '../editor/partSkin'
import {
  cloneTypedLights,
  validateTypedLightRecords,
  type TypedLightRecord,
} from '../editor/typedLights'
import {
  cloneBezierRoutes,
  cloneCameraRigs,
  clonePathConstraints,
  type BezierPathRecord,
  type CameraRigRecord,
  type PathConstraintRecord,
} from '../editor/document'
import { validateBezierPathRecord } from '../editor/bezierRoutes'
import { validatePathConstraintRecord } from '../editor/pathConstraints'
import {
  MAX_CAMERA_RIGS,
  validateCameraRigRecord,
} from '../editor/cameraRigs'

export const PROJECT_FORMAT = 'lowpoly-project'

/**
 * Newest archive version this codec can write. Version 1 is the original
 * slot-texture archive. Version 2 adds explicit imported texture records and
 * animation clips. Version 3 adds optional keyed local scale on animation
 * poses. Version 4 adds optional authored face settings (`smoothShading`,
 * `twoSided`); it carries the same clip and texture fields as version 3.
 * Version 5 adds the optional Shared Rig declaration; it carries the same
 * clip, texture and face fields as version 4. Version 6 adds named materials
 * (`materials` plus per-face `materialId` assignments); older versions omit
 * both, which loaders normalize to an empty list and null assignments. The
 * writer keeps the existing version selection otherwise, so untagged
 * projects stay byte-compatible and older readers reject versions 4, 5 and
 * 6 explicitly instead of silently dropping those settings. Version 7 adds
 * bounded validated extras (`assetExtras` plus per-node `extras`); older
 * versions omit both and reject the fields explicitly. Version 8 adds
 * unlit flags (record `unlit` plus per-face `unlit`); older versions omit
 * both and reject the fields explicitly. Version 9 adds emissive triples
 * (record/face `emissive`, non-black only); older versions omit and reject.
 * Version 10 adds linear map tints (record/face `mapTint`, non-identity
 * only); older versions omit and reject. Version 11 adds explicit alpha
 * mode/cutoff (record/face `alphaMode`/`alphaCutoff`) and optional
 * per-texture paint layouts (record `layout`); older versions omit and
 * reject those fields explicitly. Version 12 adds named saved cameras
 * (`cameras`, R06); older versions omit and reject the field explicitly.
 * Version 13 adds physical metallic/roughness factors on material
 * records (M02); older versions omit and reject those fields explicitly.
 * Version 14 adds project presentation defaults (`presentation`, R12);
 * older versions omit and reject the field explicitly. Version 15 adds
 * optional material `doubleSided` (M12); older versions omit and reject
 * the field explicitly. Version 16 adds optional material
 * `emissiveStrength` (M05); older versions omit and reject the field
 * explicitly. Version 17 adds presentation lighting (`ambient` /
 * `directional` inside `presentation`, M08); older versions omit and
 * reject those fields explicitly. Version 18 adds instance source
 * links (`instanceLinks`, I03); older versions omit and reject the
 * field explicitly. Version 19 adds per-instance material overrides
 * (`materialOverrides` inside link records, I07); older versions omit
 * and reject the field explicitly. Version 20 adds presentation point
 * lights (`pointLights` inside `presentation`, M09); older versions
 * omit and reject the field explicitly. Version 21 adds the startup
 * (default) camera id (`defaultCameraId` inside `presentation`, R08);
 * older versions omit and reject the field explicitly. Version 22 adds
 * the presentation glow toggle (`glow` inside `presentation`, M10);
 * older versions omit and reject the field explicitly. Version 23 adds
 * the optional shading profile (`grain` record and camera
 * `directionSpace` inside `presentation`, P02); older versions omit
 * and reject those fields explicitly. Version 24 adds opt-in procedural
 * recipe records (`recipes`, VUB.4), the radial-assembly recipe kind
 * (VUB.5, same field) and the longitudinal-loft recipe kind (editable
 * parametric lofts, same field) plus paired-control-surface bindings
 * (4m0.14, same field); older versions omit and reject the field
 * explicitly, so ordinary projects stay byte-identical below it. Version 25 adds
 * per-instance paint overrides (`paintOverrides` inside link records, I09);
 * older versions omit and reject the field explicitly, so projects without
 * them stay byte-identical below it. Version 26 adds the optional
 * per-texture normal-map layer (`normalMap` on a texture record, source
 * PNG under `surfaces/`; 7t3.1); older versions omit and reject the field
 * explicitly, so projects without a layer stay byte-identical below it.
 * Version 26 emission also closes the >= gates for layouts (11+),
 * materials (6+) and cameras (12+) so combined-feature projects no
 * longer drop those fields at higher versions. Version 27 adds camera
 * lock (`locked`), normalized framing shift (`shift`), manual depth planes
 * (`near`/`far`) on camera records and the explicit output camera id
 * (`outputCameraId` inside `presentation`, FL8.4); older versions omit and
 * reject those fields explicitly, so legacy documents stay byte-identical
 * below it. Version 27 emission keeps the >= gates for every older field.
 * Version 28 adds optional typed camera animation tracks
 * (`cameraTracks` inside animation clips, FL8.10); older versions omit and
 * reject that field explicitly, so projects without camera animation stay
 * byte-identical below it. Version 29 adds optional node bindings on saved
 * cameras (`binding` with attachment/aim node ids, offsets in declared local
 * or world spaces, optional attachment rotationOffset and aim rollDegrees,
 * FL8.11); older versions omit and reject that field explicitly. Version 30
 * adds optional hard camera cuts (`cameraCuts` inside animation clips, FL8.19);
 * older versions omit and reject that field explicitly, so projects without
 * cuts stay byte-identical below it. Version 31 adds optional timeline markers.
 * Version 32 adds stepped texture keys. Version 33 adds optional reusable
 * rig family/slot/library-clip metadata inside `sharedRig` (R4); older
 * versions reject those fields explicitly, legacy docs stay byte-identical.
 * Version 34 adds the opt-in skeletal rig profile (`profile: 'skin-v1'` +
 * `skeletal` joint guides inside `sharedRig`, S1); older versions reject
 * those fields explicitly, legacy docs stay byte-identical below it.
 * Version 35 adds native persistent skin records (`skins`, S3: per-part
 * weight rows + family stamp + rest snapshot); older versions reject the
 * field explicitly rather than stripping weights, legacy docs stay
 * byte-identical below it. Version 36 adds opt-in typed cinematic light
 * records (`lights`, R01: stable point/spot/directional/rectangular
 * emitters with parent bindings, local transforms, aim targets and
 * shadow flags); older versions omit and reject the field explicitly,
 * legacy presentation point lights keep their exact slots and are never
 * auto-migrated on load, so projects without typed lights stay
 * byte-identical below it. Version 37 adds the optional project
 * cinematic tone record (`cinematicTone` inside `presentation`, R05
 * wiring); older versions omit and reject the field explicitly, so
 * legacy projects stay byte-identical below it. Version 38 adds typed
 * clip property lanes (`propertyTracks` inside animation clips, M02/M03)
 * and explicit clip source rates (`fps` inside animation clips, M01);
 * older versions omit and reject those fields explicitly, so older
 * readers signal the unsupported required features instead of silently
 * dropping lanes, and projects without them stay byte-identical below it.
 * Version 39 adds the optional ordered-fog record (`orderedFog` inside
 * `presentation`, R06 wiring); older versions omit and reject the field
 * explicitly, so fogless documents keep their former minimum version and
 * emit no `orderedFog` key.
 * Version 40 adds the optional local-fog volumes config
 * (`localFogVolumes` inside `presentation`, R07 wiring: bounded
 * depth-clipped banks / spotlight shafts); older versions omit and
 * reject the field explicitly, so documents without local fog keep
 * their former minimum version and emit no `localFogVolumes` key.
 * Version 41 adds the optional seeded-particles config
 * (`seededParticles` inside `presentation`, R10 wiring: bounded
 * deterministic dust/exhaust/haze emitters); older versions omit and
 * reject the field explicitly, so documents without particles keep
 * their former minimum version and emit no `seededParticles` key.
 * Version 42 adds the optional contact-AO record (`contactAO` inside
 * `presentation`, R09 wiring: contact shadows / SSAO-lite / baked
 * vertex occlusion settings — bakes are derived, not persisted, at
 * this version; a baked-factor payload is a format-43 decision);
 * older versions omit and reject the field explicitly, so documents
 * without contact AO keep their former minimum version and emit no
 * `contactAO` key.
 * Version 43 adds optional shot metadata on camera cuts (`id`, `name`
 * and `groupId` inside `clips[].cameraCuts[]`, M05 wiring: persistent
 * shot-region identity derived from the cut lane); older versions omit
 * and reject those subfields explicitly at their exact paths, so
 * documents with bare legacy cuts keep their v30-era minimum version
 * and emit no shot-metadata bytes. This version is shared with the
 * deferred AO baked-factor payload decision above: when that payload
 * lands it gates at the same 43 rather than taking a new version.
 * Version 44 adds optional ordered animation layers (`layers` inside
 * animation clips, M06: weighted override/additive pose and property
 * layers composed in document order); older versions omit and reject the
 * field explicitly at its exact path, so older readers signal the
 * unsupported composition instead of silently dropping layered animation
 * (the propertyTracks-at-38 precedent), and layerless documents keep
 * their former minimum version and emit no `layers` bytes.
 * Version 45 is the SHARED gate for the M07–M10 composition bundle:
 * nested clip instances (`instances` inside animation clips, M07) land
 * here first, and the M08 routes (`bezierRoutes`) / M09 constraints
 * (`pathConstraints`) / M10 rigs (`cameraRigs`) land at the same version
 * (1.17 wiring; their evidence anticipates one joint bump to 45). The
 * writer selects the maximum feature version present, so a document
 * carrying any of those features emits 45 and older versions reject
 * each field explicitly at its exact path instead of silently dropping
 * composed animation; documents using none of them keep their former
 * minimum version and emit no v45 bytes. Taking 45 once, jointly,
 * avoids burning a version per feature.
 * Version 46 adds optional per-material cinematic tone overrides
 * (`cinematic` inside material records, 3.15: emissive bypass, local-light
 * isolation, bands and strength); older versions omit and reject the
 * field explicitly at its exact path instead of silently dropping a
 * material's tone overrides, and documents without them keep their
 * former minimum version and emit no v46 bytes.
 */
export const PROJECT_FORMAT_VERSION = 46

/** Oldest archive version this codec can read. */
export const PROJECT_FORMAT_VERSION_MIN = 1

export type ProjectFormatVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29 | 30 | 31 | 32 | 33 | 34 | 35 | 36 | 37 | 38 | 39 | 40 | 41 | 42 | 43 | 44 | 45 | 46

/** Manifest surface layer; source bytes live in the surfaces/ payload. */
export interface ManifestNormalMapRecord {
  kind: 'png' | 'height'
  enabled: boolean
  strength: number
  /**
   * Canonical in-package path: `surfaces/<texture-id>-normal.png` for
   * imported normals, `surfaces/<texture-id>-height.png` for height (7t3.3).
   */
  image: string
  /** Decoded source width; must match the texture width. */
  width: number
  /** Decoded source height; must match the texture height. */
  height: number
}

/** Texture metadata stored in the manifest; pixels live in the PNG payload. */
export interface ManifestTextureRecord {
  id: string
  ownerPartId: string
  width: number
  height: number
  /** Canonical in-package path, always `textures/<id>.png`. */
  image: string
  /** Omitted for version-1 slot textures. */
  kind?: TextureKind
  /** Present when `kind` is `imported`. */
  source?: ImportedImageMetadata
  /** Present only in formatVersion 11 manifests (named paint layout). */
  layout?: TextureLayout
  /** Present only in formatVersion 26 manifests (normal-map layer, 7t3.1). */
  normalMap?: ManifestNormalMapRecord
}

export interface ProjectManifest {
  format: typeof PROJECT_FORMAT
  formatVersion: ProjectFormatVersion
  project: {
    id: string
    name: string
    version: number
  }
  /** Project-level shared atlas size; omitted when it is the default. */
  textureSize?: TexturePageSize
  groups: GroupRecord[]
  parts: PartRecord[]
  textures: ManifestTextureRecord[]
  /**
   * Animation clips. Omitted from version 1 manifests, which always open with
   * an empty clip list. Version 2 requires this field, even when empty.
   */
  clips?: AnimationClip[]
  /**
   * Optional Shared Rig declaration. Only version 5 manifests written by
   * this codec carry it; older versions reject the field explicitly.
   */
  sharedRig?: SharedRigDefinition
  /**
   * Native persistent skin records (S3). Only version 35 manifests written
   * by this codec carry it; older versions reject the field explicitly.
   */
  skins?: PartSkinRecord[]
  /**
   * Named reusable materials. Only version 6 manifests written by this
   * codec carry it (and per-face `materialId` assignments); older versions
   * load with an empty list and null assignments.
   */
  materials?: MaterialRecord[]
  /**
   * Named saved cameras (R06). Only version 12 manifests written by this
   * codec carry it; older versions reject the field explicitly.
   */
  cameras?: NamedCameraRecord[]
  /**
   * Project presentation defaults (R12). Only version 14 manifests
   * written by this codec carry it; older versions reject the field.
   */
  presentation?: ProjectPresentation
  /**
   * Source links for linked static copies (I03). Only version 18+
   * manifests written by this codec carry it; older versions reject
   * the field explicitly. Version 25 adds per-instance paint overrides
   * inside link records.
   */
  instanceLinks?: InstanceLinkRecord[]
  /**
   * Opt-in procedural generator records (VUB.4/VUB.5, editable
   * longitudinal lofts and paired control surfaces). Only version 24+
   * manifests written by this codec
   * carry it; older versions reject the field explicitly. Absence means
   * ordinary editable geometry.
   */
  recipes?: ProceduralRecipeRecord[]
  /**
   * Opt-in typed cinematic light records (R01). Only version 36+
   * manifests written by this codec carry it; older versions reject the
   * field explicitly. Absence means no typed lights (legacy presentation
   * point lights only, never auto-migrated).
   */
  lights?: TypedLightRecord[]
  /**
   * Bézier route records (M08). Only version 45 manifests written by
   * this codec carry them (shared M07–M10 gate); older versions reject
   * the field explicitly. Absence means no routes.
   */
  bezierRoutes?: BezierPathRecord[]
  /**
   * Path constraint records (M09). Only version 45 manifests carry
   * them; older versions reject explicitly. Absence means none.
   */
  pathConstraints?: PathConstraintRecord[]
  /**
   * Camera rig records (M10). Only version 45 manifests carry them;
   * older versions reject explicitly. Absence means none.
   */
  cameraRigs?: CameraRigRecord[]
  /**
   * Imported glTF `asset.extras` source contract. Only version 7 manifests
   * written by this codec carry it; older versions reject the field.
   */
  assetExtras?: JsonRecord
}

export class ProjectManifestValidationError extends Error {
  readonly issues: ValidationIssue[]

  constructor(issues: ValidationIssue[]) {
    const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
    super(`Invalid project manifest:\n${details.join('\n')}`)
    this.name = 'ProjectManifestValidationError'
    this.issues = issues
  }
}

const TEXTURE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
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

function validateString(
  value: unknown,
  path: string,
  message: string,
  issues: ValidationIssue[],
): void {
  if (!isNonEmptyString(value)) {
    pushIssue(issues, path, message)
  }
}

function validateVec3Shape(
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

function validateQuaternionShape(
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

function validateAlphaShape(
  value: { alphaMode?: unknown; alphaCutoff?: unknown },
  path: string,
  issues: ValidationIssue[],
  formatVersion?: ProjectFormatVersion,
): void {
  if (value.alphaMode !== undefined) {
    if (!['OPAQUE', 'MASK', 'BLEND'].includes(value.alphaMode as string)) {
      pushIssue(issues, `${path}.alphaMode`, 'expected OPAQUE, MASK or BLEND')
    } else if (formatVersion !== undefined && formatVersion < 11) {
      pushIssue(
        issues,
        `${path}.alphaMode`,
        `alpha modes require formatVersion 11, received ${formatVersion}`,
      )
    }
  }
  if (value.alphaCutoff !== undefined) {
    if (
      typeof value.alphaCutoff !== 'number' ||
      !Number.isFinite(value.alphaCutoff) ||
      value.alphaCutoff < 0
    ) {
      pushIssue(
        issues,
        `${path}.alphaCutoff`,
        'expected a finite nonnegative alpha cutoff',
      )
    } else if (formatVersion !== undefined && formatVersion < 11) {
      pushIssue(
        issues,
        `${path}.alphaCutoff`,
        `alpha cutoffs require formatVersion 11, received ${formatVersion}`,
      )
    }
  }
}

function validateEmissiveShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  formatVersion?: ProjectFormatVersion,
  label = 'emissive',
  minVersion: ProjectFormatVersion = 9,
): void {
  if (!Array.isArray(value) || value.length !== 3) {
    pushIssue(issues, path, 'expected an [r, g, b] emissive triple')
    return
  }
  value.forEach((channel, index) => {
    if (
      typeof channel !== 'number' ||
      !Number.isFinite(channel) ||
      channel < 0 ||
      channel > 1
    ) {
      pushIssue(
        issues,
        `${path}[${index}]`,
        'expected a finite emissive component in [0, 1]',
      )
    }
  })
  if (formatVersion !== undefined && formatVersion < minVersion) {
    pushIssue(
      issues,
      path,
      `${label} requires formatVersion ${minVersion}, received ${formatVersion}`,
    )
  }
}

function validateRgbaShape(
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

function validateUvShape(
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

function validateNodeShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  formatVersion?: ProjectFormatVersion,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a node object')
    return
  }

  validateString(value.id, `${path}.id`, 'expected a non-empty string id', issues)
  validateString(
    value.name,
    `${path}.name`,
    'expected a non-empty name',
    issues,
  )

  if (value.parentGroupId !== null && !isNonEmptyString(value.parentGroupId)) {
    pushIssue(issues, `${path}.parentGroupId`, 'expected a group id or null')
  }

  validateVec3Shape(value.position, `${path}.position`, issues)
  validateQuaternionShape(value.rotation, `${path}.rotation`, issues)
  validateVec3Shape(value.scale, `${path}.scale`, issues)
  validateVec3Shape(value.pivot, `${path}.pivot`, issues)

  if (value.extras !== undefined) {
    if (formatVersion !== undefined && formatVersion < 7) {
      pushIssue(
        issues,
        `${path}.extras`,
        `extras require formatVersion 7, received ${formatVersion}`,
      )
    }
    issues.push(...validateExtrasRecord(value.extras, `${path}.extras`))
  }
}

function validateFaceShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  formatVersion?: ProjectFormatVersion,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a face object')
    return
  }

  validateString(value.id, `${path}.id`, 'expected a non-empty string id', issues)

  const vertexIds = readArray(value.vertexIds, `${path}.vertexIds`, issues)
  if (vertexIds.length < 3) {
    pushIssue(
      issues,
      `${path}.vertexIds`,
      'expected at least three corner vertex ids',
    )
  }
  vertexIds.forEach((vertexId, corner) => {
    validateString(
      vertexId,
      `${path}.vertexIds[${corner}]`,
      'expected a non-empty string id',
      issues,
    )
  })

  validateRgbaShape(value.baseColor, `${path}.baseColor`, issues)

  if (value.materialId !== undefined) {
    if (value.materialId !== null && !isNonEmptyString(value.materialId)) {
      pushIssue(
        issues,
        `${path}.materialId`,
        'expected a material id or null',
      )
    } else if (
      value.materialId !== null &&
      formatVersion !== undefined &&
      formatVersion < 6
    ) {
      pushIssue(
        issues,
        `${path}.materialId`,
        `material assignments require formatVersion 6, received ${formatVersion}`,
      )
    }
  }

  if (value.emissive !== undefined) {
    validateEmissiveShape(value.emissive, `${path}.emissive`, issues, formatVersion)
  }
  if (value.mapTint !== undefined) {
    validateEmissiveShape(value.mapTint, `${path}.mapTint`, issues, formatVersion, 'mapTint', 10)
  }
  validateAlphaShape(value, path, issues, formatVersion)

  if (value.unlit !== undefined) {
    if (value.unlit !== true) {
      pushIssue(
        issues,
        `${path}.unlit`,
        'expected true when present; omit the field for lit shading',
      )
    } else if (formatVersion !== undefined && formatVersion < 8) {
      pushIssue(
        issues,
        `${path}.unlit`,
        `unlit faces require formatVersion 8, received ${formatVersion}`,
      )
    }
  }

  for (const flag of ['smoothShading', 'twoSided'] as const) {
    if (value[flag] === undefined) {
      continue
    }
    if (value[flag] !== true) {
      pushIssue(
        issues,
        `${path}.${flag}`,
        'expected true when present; omit the field to leave it unset',
      )
    } else if (formatVersion !== undefined && formatVersion < 4) {
      pushIssue(
        issues,
        `${path}.${flag}`,
        `authored face settings require formatVersion 4, received ${formatVersion}`,
      )
    }
  }

  if (value.textureId === null) {
    if (value.slot !== null) {
      pushIssue(issues, `${path}.slot`, 'expected null for an untextured face')
    }
    if (value.uvs !== null) {
      pushIssue(issues, `${path}.uvs`, 'expected null for an untextured face')
    }
    return
  }

  if (!isNonEmptyString(value.textureId)) {
    pushIssue(issues, `${path}.textureId`, 'expected a texture id or null')
    return
  }

  if (!isNonNegativeInteger(value.slot)) {
    pushIssue(
      issues,
      `${path}.slot`,
      'expected a non-negative integer texture slot',
    )
  }

  if (value.uvs === null) {
    pushIssue(issues, `${path}.uvs`, 'expected one UV pair per corner')
    return
  }

  if (!Array.isArray(value.uvs)) {
    pushIssue(issues, `${path}.uvs`, 'expected one UV pair per corner')
    return
  }

  value.uvs.forEach((uv, corner) => {
    validateUvShape(uv, `${path}.uvs[${corner}]`, issues)
  })
}

function validateMeshShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  formatVersion?: ProjectFormatVersion,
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

    validateString(
      vertex.id,
      `${vertexPath}.id`,
      'expected a non-empty string id',
      issues,
    )
    validateVec3Shape(vertex.position, `${vertexPath}.position`, issues)
  })

  faces.forEach((face, index) => {
    validateFaceShape(face, `${path}.faces[${index}]`, issues, formatVersion)
  })
}

function textureImagePath(id: string): string {
  return `textures/${id}.png`
}

function textureNormalMapPath(id: string, kind: 'png' | 'height' = 'png'): string {
  return kind === 'height'
    ? `surfaces/${id}-height.png`
    : `surfaces/${id}-normal.png`
}

function validateImportedSourceShape(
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

  validateString(
    value.name,
    `${path}.name`,
    'expected a non-empty source image name',
    issues,
  )

  if (value.uri !== null && !isNonEmptyString(value.uri)) {
    pushIssue(issues, `${path}.uri`, 'expected a source URI or null')
  }

  validateString(
    value.mimeType,
    `${path}.mimeType`,
    'expected a source image MIME type',
    issues,
  )
  if (
    isNonEmptyString(value.mimeType) &&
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
  } else if (
    isPositiveInteger(textureHeight) &&
    value.height !== textureHeight
  ) {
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

function validateTextureShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a texture object')
    return
  }

  let idIsSafe = false
  if (!isNonEmptyString(value.id)) {
    pushIssue(issues, `${path}.id`, 'expected a non-empty string id')
  } else if (!TEXTURE_ID_PATTERN.test(value.id)) {
    pushIssue(
      issues,
      `${path}.id`,
      'expected a package-safe texture id',
    )
  } else {
    idIsSafe = true
  }

  validateString(
    value.ownerPartId,
    `${path}.ownerPartId`,
    'expected an owning part id',
    issues,
  )

  if (!isPositiveInteger(value.width)) {
    pushIssue(issues, `${path}.width`, 'expected a positive integer width')
  }

  if (!isPositiveInteger(value.height)) {
    pushIssue(issues, `${path}.height`, 'expected a positive integer height')
  }

  if (
    value.kind !== undefined &&
    value.kind !== 'slot' &&
    value.kind !== 'imported'
  ) {
    pushIssue(
      issues,
      `${path}.kind`,
      'expected "slot", "imported", or an omitted kind',
    )
  }

  if (value.kind === 'imported') {
    validateImportedSourceShape(
      value.source,
      `${path}.source`,
      issues,
      value.width,
      value.height,
    )
  } else if (value.source !== undefined) {
    pushIssue(
      issues,
      `${path}.source`,
      'expected no source metadata for a slot texture',
    )
  }

  if (value.layout !== undefined) {
    const layoutPath = `${path}.layout`
    if (!isRecord(value.layout)) {
      pushIssue(issues, layoutPath, 'expected a layout object')
    } else {
      const regions = (value.layout as { regions?: unknown }).regions
      if (!Array.isArray(regions)) {
        pushIssue(issues, `${layoutPath}.regions`, 'expected an array of layout regions')
      } else {
        if (regions.length > 64) {
          pushIssue(
            issues,
            `${layoutPath}.regions`,
            `expected at most 64 layout regions, received ${regions.length}`,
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
            [...(region.name as string)].length > 120
          ) {
            pushIssue(
              issues,
              `${regionPath}.name`,
              'expected a nonblank region name of at most 120 characters',
            )
          } else if (regionNames.has(region.name as string)) {
            pushIssue(
              issues,
              `${regionPath}.name`,
              `duplicate region name "${region.name as string}"`,
            )
          } else {
            regionNames.add(region.name as string)
          }
          const bounds: Record<string, number> = { x: 0, y: 0, width: 1, height: 1 }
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
            isPositiveInteger(value.width) &&
            (region.x as number) + (region.width as number) > value.width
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
            isPositiveInteger(value.height) &&
            (region.y as number) + (region.height as number) > value.height
          ) {
            pushIssue(
              issues,
              `${regionPath}.y`,
              'expected region to lie inside the texture height',
            )
          }
        })
      }
      if (typeof (value.layout as { locked?: unknown }).locked !== 'boolean') {
        pushIssue(issues, `${layoutPath}.locked`, 'expected a boolean locked flag')
      }
    }
  }

  if (value.normalMap !== undefined) {
    const normalPath = `${path}.normalMap`
    const normalMap = value.normalMap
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
        normalMap.strength < 0 ||
        normalMap.strength > 4
      ) {
        pushIssue(
          issues,
          `${normalPath}.strength`,
          'expected a finite normal map strength in [0, 4]',
        )
      }
      if (!isPositiveInteger(normalMap.width)) {
        pushIssue(
          issues,
          `${normalPath}.width`,
          'expected a positive integer normal map width',
        )
      } else if (
        isPositiveInteger(value.width) &&
        normalMap.width !== value.width
      ) {
        pushIssue(
          issues,
          `${normalPath}.width`,
          `expected normal map width ${value.width}, received ${normalMap.width}`,
        )
      }
      if (!isPositiveInteger(normalMap.height)) {
        pushIssue(
          issues,
          `${normalPath}.height`,
          'expected a positive integer normal map height',
        )
      } else if (
        isPositiveInteger(value.height) &&
        normalMap.height !== value.height
      ) {
        pushIssue(
          issues,
          `${normalPath}.height`,
          `expected normal map height ${value.height}, received ${normalMap.height}`,
        )
      }
      if (!isNonEmptyString(normalMap.image)) {
        pushIssue(issues, `${normalPath}.image`, 'expected a normal map image path')
      } else if (idIsSafe && isNonEmptyString(value.id)) {
        const canonical = textureNormalMapPath(
          value.id,
          normalMap.kind === 'height' ? 'height' : 'png',
        )
        if (normalMap.image !== canonical) {
          pushIssue(
            issues,
            `${normalPath}.image`,
            `expected canonical in-package path "${canonical}", received "${normalMap.image}"`,
          )
        }
      }
    }
  }

  if (!isNonEmptyString(value.image)) {
    pushIssue(issues, `${path}.image`, 'expected a texture image path')
    return
  }

  if (idIsSafe && isNonEmptyString(value.id)) {
    const canonical = textureImagePath(value.id)
    if (value.image !== canonical) {
      pushIssue(
        issues,
        `${path}.image`,
        `expected canonical in-package path "${canonical}", received "${value.image}"`,
      )
    }
  }
}

/**
 * Validate only the manifest's JSON shape, format marker, version, and
 * canonical texture paths. Referential integrity is checked after the document
 * is reconstructed.
 */
export function validateProjectManifest(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (!isRecord(value)) {
    pushIssue(issues, '$', 'expected a project manifest object')
    return issues
  }

  if (value.format !== PROJECT_FORMAT) {
    pushIssue(
      issues,
      'format',
      `expected "${PROJECT_FORMAT}", received ${JSON.stringify(value.format)}`,
    )
  }

  const formatVersion = value.formatVersion
  const knownFormatVersion =
    formatVersion === 1 ||
    formatVersion === 2 ||
    formatVersion === 3 ||
    formatVersion === 4 ||
    formatVersion === 5 ||
    formatVersion === 6 ||
    formatVersion === 7 ||
    formatVersion === 8 ||
    formatVersion === 9 ||
    formatVersion === 10 ||
    formatVersion === 11 ||
    formatVersion === 12 ||
    formatVersion === 13 ||
    formatVersion === 14 ||
    formatVersion === 15 ||
    formatVersion === 16 ||
    formatVersion === 17 ||
    formatVersion === 18 ||
    formatVersion === 19 ||
    formatVersion === 20 ||
    formatVersion === 21 ||
    formatVersion === 22 ||
    formatVersion === 23 ||
    formatVersion === 24 ||
    formatVersion === 25 ||
    formatVersion === 26 ||
    formatVersion === 27 ||
    formatVersion === 28 ||
    formatVersion === 29 ||
    formatVersion === 30 ||
    formatVersion === 31 ||
    formatVersion === 32 ||
    formatVersion === 33 ||
    formatVersion === 34 ||
    formatVersion === 35 ||
    formatVersion === 36 ||
    formatVersion === 37 ||
    formatVersion === 38 ||
    formatVersion === 39 ||
    formatVersion === 40 ||
    formatVersion === 41 ||
    formatVersion === 42 ||
    formatVersion === 43 ||
    formatVersion === 44 ||
    formatVersion === 45 ||
    formatVersion === PROJECT_FORMAT_VERSION
  if (!knownFormatVersion) {
    pushIssue(
      issues,
      'formatVersion',
      `unsupported formatVersion ${JSON.stringify(formatVersion)}, expected ${PROJECT_FORMAT_VERSION_MIN} through ${PROJECT_FORMAT_VERSION}`,
    )
  }

  if (!isRecord(value.project)) {
    pushIssue(issues, 'project', 'expected a project object')
  } else {
    validateString(
      value.project.id,
      'project.id',
      'expected a non-empty string id',
      issues,
    )
    validateString(
      value.project.name,
      'project.name',
      'expected a non-empty project name',
      issues,
    )
    if (!isPositiveInteger(value.project.version)) {
      pushIssue(issues, 'project.version', 'expected a positive integer version')
    }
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
  const nodeIds = new Set<string>()

  groups.forEach((group, index) => {
    validateNodeShape(
      group,
      `groups[${index}]`,
      issues,
      knownFormatVersion ? formatVersion : undefined,
    )
    if (isRecord(group) && isNonEmptyString(group.id)) {
      nodeIds.add(group.id)
    }
  })

  parts.forEach((part, index) => {
    const path = `parts[${index}]`
    validateNodeShape(
      part,
      path,
      issues,
      knownFormatVersion ? formatVersion : undefined,
    )
    if (isRecord(part)) {
      validateMeshShape(
        part.mesh,
        `${path}.mesh`,
        issues,
        knownFormatVersion ? formatVersion : undefined,
      )
      if (isNonEmptyString(part.id)) {
        nodeIds.add(part.id)
      }
    } else {
      validateMeshShape(
        undefined,
        `${path}.mesh`,
        issues,
        knownFormatVersion ? formatVersion : undefined,
      )
    }
  })

  textures.forEach((texture, index) => {
    validateTextureShape(texture, `textures[${index}]`, issues)
    if (
      knownFormatVersion &&
      formatVersion < 11 &&
      isRecord(texture) &&
      texture.layout !== undefined
    ) {
      pushIssue(
        issues,
        `textures[${index}].layout`,
        `paint layout requires formatVersion 11, received ${formatVersion}`,
      )
    }
    if (
      knownFormatVersion &&
      formatVersion < 26 &&
      isRecord(texture) &&
      texture.normalMap !== undefined
    ) {
      pushIssue(
        issues,
        `textures[${index}].normalMap`,
        `normal map layer requires formatVersion 26, received ${formatVersion}`,
      )
    }
  })

  if (formatVersion === PROJECT_FORMAT_VERSION_MIN) {
    textures.forEach((texture, index) => {
      if (isRecord(texture) && texture.kind === 'imported') {
        pushIssue(
          issues,
          `textures[${index}].kind`,
          'imported textures require formatVersion 2',
        )
      }
    })
  } else if (
    formatVersion === 2 ||
    formatVersion === 3 ||
    formatVersion === 4 ||
    formatVersion === 5 ||
    formatVersion === 6 ||
    formatVersion === 7 ||
    formatVersion === 8 ||
    formatVersion === 9 ||
    formatVersion === 10 ||
    formatVersion === 11 ||
    formatVersion === 12 ||
    formatVersion === 13 ||
    formatVersion === 14 ||
    formatVersion === 15 ||
    formatVersion === 16 ||
    formatVersion === 17 ||
    formatVersion === 18 ||
    formatVersion === 19 ||
    formatVersion === 20 ||
    formatVersion === 21 ||
    formatVersion === 22 ||
    formatVersion === 23 ||
    formatVersion === 24 ||
    formatVersion === 25 ||
    formatVersion === 26 ||
    formatVersion === 27 ||
    formatVersion === 28 ||
    formatVersion === 29 ||
    formatVersion === 30 ||
    formatVersion === 31 ||
    formatVersion === 32 ||
    formatVersion === 33 ||
    formatVersion === 34 ||
    formatVersion === 35 ||
    formatVersion === 36 ||
    formatVersion === 37 ||
    formatVersion === 38 ||
    formatVersion === 39 ||
    formatVersion === 40 ||
    formatVersion === 41 ||
    formatVersion === 42 ||
    formatVersion === 43 ||
    formatVersion === 44 ||
    formatVersion === 45 ||
    formatVersion === PROJECT_FORMAT_VERSION
  ) {
    if (!Array.isArray(value.clips)) {
      pushIssue(
        issues,
        'clips',
        `expected a clips array for formatVersion ${formatVersion}`,
      )
    } else {
      issues.push(
        ...validateAnimationClips(
          value.clips,
          nodeIds,
          'clips',
          Array.isArray(value.cameras) ? value.cameras : [],
          Array.isArray(value.textures) ? value.textures : [],
          Array.isArray(value.materials) ? value.materials : [],
          // R04 + A5 + R07 (3.21): light/project/fog/local-fog lanes
          // validate against the composed registry (mirrors document.ts).
          MANIFEST_CLIP_PROPERTY_REGISTRY,
        ),
      )
      if (knownFormatVersion && formatVersion < 28) {
        value.clips.forEach((clip, clipIndex) => {
          if (
            isRecord(clip) &&
            clip.cameraTracks !== undefined
          ) {
            pushIssue(
              issues,
              `clips[${clipIndex}].cameraTracks`,
              `camera animation tracks require formatVersion 28, received ${formatVersion}`,
            )
          }
        })
      }
      if (knownFormatVersion && formatVersion < 32) {
        value.clips.forEach((clip, index) => {
          if (isRecord(clip) && clip.textureKeys !== undefined) {
            pushIssue(issues, `clips[${index}].textureKeys`, 'texture keys require formatVersion 32')
          }
        })
      }
      if (knownFormatVersion && formatVersion < 31) {
        value.clips.forEach((clip, index) => {
          if (isRecord(clip) && clip.markers !== undefined) {
            pushIssue(issues, `clips[${index}].markers`, 'markers require formatVersion 31')
          }
        })
      }
      if (knownFormatVersion && formatVersion < 30) {
        value.clips.forEach((clip, clipIndex) => {
          if (
            isRecord(clip) &&
            clip.cameraCuts !== undefined
          ) {
            pushIssue(
              issues,
              `clips[${clipIndex}].cameraCuts`,
              `camera cuts require formatVersion 30, received ${formatVersion}`,
            )
          }
        })
      }
      if (knownFormatVersion && formatVersion < 43) {
        value.clips.forEach((clip, clipIndex) => {
          if (!isRecord(clip) || !Array.isArray(clip.cameraCuts)) return
          clip.cameraCuts.forEach((cut, cutIndex) => {
            if (!isRecord(cut)) return
            for (const field of ['id', 'name', 'groupId'] as const) {
              if (cut[field] !== undefined) {
                pushIssue(
                  issues,
                  `clips[${clipIndex}].cameraCuts[${cutIndex}].${field}`,
                  `shot metadata requires formatVersion 43, received ${formatVersion} (older readers reject shot ids/names/groups rather than silently dropping shot regions)`,
                )
              }
            }
          })
        })
      }
      if (knownFormatVersion && formatVersion < 38) {
        value.clips.forEach((clip, clipIndex) => {
          if (!isRecord(clip)) return
          if (clip.propertyTracks !== undefined) {
            pushIssue(
              issues,
              `clips[${clipIndex}].propertyTracks`,
              `clip property tracks require formatVersion 38, received ${formatVersion} (older readers reject property lanes rather than silently dropping animation)`,
            )
          }
          if (clip.fps !== undefined) {
            pushIssue(
              issues,
              `clips[${clipIndex}].fps`,
              `explicit clip fps requires formatVersion 38, received ${formatVersion} (older readers reject authored clip rates rather than retiming to 24 fps)`,
            )
          }
        })
      }
      if (knownFormatVersion && formatVersion < 44) {
        value.clips.forEach((clip, clipIndex) => {
          if (!isRecord(clip)) return
          if (clip.layers !== undefined) {
            pushIssue(
              issues,
              `clips[${clipIndex}].layers`,
              `animation layers require formatVersion 44, received ${formatVersion} (older readers reject layered animation rather than silently dropping composed layers)`,
            )
          }
        })
      }
      // Shared v45 gate (M07–M10 bundle): nested instances, routes,
      // constraints and rigs land here, and the writer emits the maximum
      // feature version present (see header).
      if (knownFormatVersion && formatVersion < 45) {
        value.clips.forEach((clip, clipIndex) => {
          if (!isRecord(clip)) return
          if (clip.instances !== undefined) {
            pushIssue(
              issues,
              `clips[${clipIndex}].instances`,
              `nested clip instances require formatVersion 45, received ${formatVersion} (older readers reject nested animation rather than silently dropping composed instances)`,
            )
          }
        })
      }
    }
  }
  if (knownFormatVersion && formatVersion < 45) {
    for (const field of ['bezierRoutes', 'pathConstraints', 'cameraRigs'] as const) {
      if (value[field] !== undefined) {
        pushIssue(
          issues,
          field,
          `${field} require formatVersion 45, received ${formatVersion} (older readers reject composed cinematic animation rather than silently dropping routes/constraints/rigs)`,
        )
      }
    }
  }

  if (value.sharedRig !== undefined) {
    if (knownFormatVersion && formatVersion < 5) {
      pushIssue(
        issues,
        'sharedRig',
        `shared rig declaration requires formatVersion 5, received ${formatVersion}`,
      )
    }
    issues.push(...validateSharedRigDefinition(value.sharedRig))
    if (knownFormatVersion && formatVersion < 33 && isRecord(value.sharedRig)) {
      const sr = value.sharedRig as Record<string, unknown>
      for (const field of ['family', 'slots', 'libraryClips'] as const) {
        const v = sr[field]
        if (v !== undefined && !(Array.isArray(v) && v.length === 0)) {
          pushIssue(issues, `sharedRig.${field}`, `reusable rig ${field} requires formatVersion 33, received ${formatVersion}`)
        }
      }
    }
    if (knownFormatVersion && formatVersion < 34 && isRecord(value.sharedRig)) {
      const sr = value.sharedRig as Record<string, unknown>
      if (sr.skeletal !== undefined) {
        pushIssue(issues, 'sharedRig.skeletal', `skeletal rig profile requires formatVersion 34, received ${formatVersion}`)
      }
      if (sr.profile !== undefined && sr.profile !== 'rigid-v1') {
        pushIssue(issues, 'sharedRig.profile', `skeletal rig profile requires formatVersion 34, received ${formatVersion}`)
      } else if (sr.profile !== undefined && formatVersion < 34) {
        pushIssue(issues, 'sharedRig.profile', `rig profile requires formatVersion 34, received ${formatVersion}`)
      }
    }
  }

  if (value.skins !== undefined) {
    if (knownFormatVersion && formatVersion < 35) {
      pushIssue(
        issues,
        'skins',
        `native skin records require formatVersion 35, received ${formatVersion} (older readers reject skin data rather than stripping weights)`,
      )
    }
    issues.push(...validatePartSkinRecords({
      parts: Array.isArray(value.parts) ? (value.parts as PartRecord[]) : [],
      groups: Array.isArray(value.groups) ? (value.groups as GroupRecord[]) : [],
      sharedRig: value.sharedRig as SharedRigDefinition | undefined,
      skins: value.skins as PartSkinRecord[],
    }))
  }

  if (value.lights !== undefined) {
    if (knownFormatVersion && formatVersion < 36) {
      pushIssue(
        issues,
        'lights',
        `typed light records require formatVersion 36, received ${formatVersion} (older readers reject typed lights rather than dropping emitters)`,
      )
    }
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

  // M08–M10 cinematic records (1.17): structural validation at exact
  // paths plus resolved-reference checks (route ids referenced by
  // constraints/rigs must exist in `bezierRoutes`; subjects/cameras/
  // clips must exist). Full ownership/cycle checks run in document
  // validation on parse.
  const cinematicRouteIds = new Set<string>()
  if (value.bezierRoutes !== undefined) {
    const routes = readArray(value.bezierRoutes, 'bezierRoutes', issues)
    routes.forEach((route, routeIndex) => {
      const path = `bezierRoutes[${routeIndex}]`
      for (const message of validateBezierPathRecord(route)) {
        pushIssue(issues, path, message)
      }
      if (isRecord(route) && isNonEmptyString(route.id)) {
        if (cinematicRouteIds.has(route.id)) {
          pushIssue(issues, `${path}.id`, `duplicate bezier route id "${route.id}"`)
        }
        cinematicRouteIds.add(route.id)
        if (
          route.space === 'local'
          && route.parentId !== undefined
          && (!isNonEmptyString(route.parentId) || !nodeIds.has(route.parentId))
        ) {
          pushIssue(
            issues,
            `${path}.parentId`,
            `local bezier route parent "${String(route.parentId)}" is not in the document`,
          )
        }
      }
    })
  }
  if (value.pathConstraints !== undefined) {
    const records = readArray(value.pathConstraints, 'pathConstraints', issues)
    records.forEach((record, recordIndex) => {
      const path = `pathConstraints[${recordIndex}]`
      for (const message of validatePathConstraintRecord(record)) {
        pushIssue(issues, path, message)
      }
      if (!isRecord(record)) return
      if (isNonEmptyString(record.subjectId) && !nodeIds.has(record.subjectId)) {
        pushIssue(
          issues,
          `${path}.subjectId`,
          `path constraint subject "${record.subjectId}" is not in the document`,
        )
      }
      if (
        isNonEmptyString(record.pathRouteId)
        && !cinematicRouteIds.has(record.pathRouteId)
      ) {
        pushIssue(
          issues,
          `${path}.pathRouteId`,
          `path constraint route "${record.pathRouteId}" is not in the bezierRoutes collection`,
        )
      }
      if (isRecord(record.anchor) && isNonEmptyString(record.anchor.partId) && !nodeIds.has(record.anchor.partId)) {
        pushIssue(
          issues,
          `${path}.anchor.partId`,
          `path constraint anchor part "${record.anchor.partId}" is not in the document`,
        )
      }
    })
  }
  if (value.cameraRigs !== undefined) {
    const rigs = readArray(value.cameraRigs, 'cameraRigs', issues)
    if (rigs.length > MAX_CAMERA_RIGS) {
      pushIssue(
        issues,
        'cameraRigs',
        `camera rigs accept at most ${MAX_CAMERA_RIGS} records; received ${rigs.length}`,
      )
    }
    const cameraIds = new Set<string>()
    if (Array.isArray(value.cameras)) {
      for (const camera of value.cameras) {
        if (isRecord(camera) && isNonEmptyString(camera.id)) cameraIds.add(camera.id)
      }
    }
    const clipIds = new Set<string>()
    if (Array.isArray(value.clips)) {
      for (const clip of value.clips) {
        if (isRecord(clip) && isNonEmptyString(clip.id)) clipIds.add(clip.id)
      }
    }
    const rigIds = new Set<string>()
    rigs.forEach((rig, rigIndex) => {
      const path = `cameraRigs[${rigIndex}]`
      for (const message of validateCameraRigRecord(rig)) {
        pushIssue(issues, path, message)
      }
      if (!isRecord(rig)) return
      if (isNonEmptyString(rig.id)) {
        if (rigIds.has(rig.id)) {
          pushIssue(issues, `${path}.id`, `duplicate camera rig id "${rig.id}"`)
        }
        rigIds.add(rig.id)
      }
      if (isNonEmptyString(rig.cameraId) && !cameraIds.has(rig.cameraId)) {
        pushIssue(
          issues,
          `${path}.cameraId`,
          `camera rig camera "${rig.cameraId}" is not in the document`,
        )
      }
      if (isNonEmptyString(rig.clipId) && !clipIds.has(rig.clipId)) {
        pushIssue(
          issues,
          `${path}.clipId`,
          `camera rig clip "${rig.clipId}" is not in the document`,
        )
      }
      const position = isRecord(rig.position) ? rig.position : null
      if (position?.kind === 'path' && isNonEmptyString(position.routeId) && !cinematicRouteIds.has(position.routeId)) {
        pushIssue(
          issues,
          `${path}.position.routeId`,
          `camera rig route "${position.routeId}" is not in the bezierRoutes collection`,
        )
      }
      const aim = isRecord(rig.aim) ? rig.aim : null
      if (aim?.kind === 'path-tangent' && isNonEmptyString(aim.routeId) && !cinematicRouteIds.has(aim.routeId)) {
        pushIssue(
          issues,
          `${path}.aim.routeId`,
          `camera rig route "${aim.routeId}" is not in the bezierRoutes collection`,
        )
      }
    })
  }

  if (value.materials !== undefined) {
    if (knownFormatVersion && formatVersion < 6) {
      pushIssue(
        issues,
        'materials',
        `named materials require formatVersion 6, received ${formatVersion}`,
      )
    }
    const materials = readArray(value.materials, 'materials', issues)
    const materialIds = new Set<string>()
    materials.forEach((material, index) => {
      const path = `materials[${index}]`
      if (!isRecord(material)) {
        pushIssue(issues, path, 'expected a material object')
        return
      }
      if (isNonEmptyString(material.id)) {
        if (materialIds.has(material.id)) {
          pushIssue(
            issues,
            `${path}.id`,
            `duplicate material id "${material.id}"`,
          )
        }
        materialIds.add(material.id)
      } else {
        pushIssue(issues, `${path}.id`, 'expected a non-empty string id')
      }
      validateString(
        material.name,
        `${path}.name`,
        'expected a non-empty name',
        issues,
      )
      validateRgbaShape(material.color, `${path}.color`, issues)
      if (material.emissive !== undefined) {
        validateEmissiveShape(
          material.emissive,
          `${path}.emissive`,
          issues,
          knownFormatVersion ? formatVersion : undefined,
        )
      }
      if (material.mapTint !== undefined) {
        validateEmissiveShape(
          material.mapTint,
          `${path}.mapTint`,
          issues,
          knownFormatVersion ? formatVersion : undefined,
          'mapTint',
          10,
        )
      }
      validateAlphaShape(
        material,
        path,
        issues,
        knownFormatVersion ? formatVersion : undefined,
      )
      for (const field of ['metallic', 'roughness'] as const) {
        const value = material[field]
        if (value !== undefined) {
          if (knownFormatVersion && formatVersion < 13) {
            pushIssue(
              issues,
              `${path}.${field}`,
              `${field} factors require formatVersion 13, received ${formatVersion}`,
            )
          }
          if (!isFiniteNumber(value) || value < 0 || value > 1) {
            pushIssue(
              issues,
              `${path}.${field}`,
              'expected a finite number in [0, 1]',
            )
          }
        }
      }
      if (material.emissiveStrength !== undefined) {
        if (knownFormatVersion && formatVersion < 16) {
          pushIssue(
            issues,
            `${path}.emissiveStrength`,
            `emissiveStrength materials require formatVersion 16, received ${formatVersion}`,
          )
        }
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
      if (material.doubleSided !== undefined) {
        if (knownFormatVersion && formatVersion < 15) {
          pushIssue(
            issues,
            `${path}.doubleSided`,
            `doubleSided materials require formatVersion 15, received ${formatVersion}`,
          )
        }
        if (typeof material.doubleSided !== 'boolean') {
          pushIssue(
            issues,
            `${path}.doubleSided`,
            'expected a boolean doubleSided flag',
          )
        }
      }
      if (material.unlit !== undefined) {
        if (typeof material.unlit !== 'boolean') {
          pushIssue(issues, `${path}.unlit`, 'expected a boolean unlit flag')
        } else if (knownFormatVersion && formatVersion < 8) {
          pushIssue(
            issues,
            `${path}.unlit`,
            `unlit materials require formatVersion 8, received ${formatVersion}`,
          )
        }
      }
      if (material.cinematic !== undefined) {
        const cinematicPath = `${path}.cinematic`
        if (knownFormatVersion && formatVersion < 46) {
          pushIssue(
            issues,
            cinematicPath,
            `material cinematic overrides require formatVersion 46, received ${formatVersion} (older readers reject them rather than silently dropping material tone overrides)`,
          )
        }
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

  if (value.presentation !== undefined) {
    if (knownFormatVersion && formatVersion < 14) {
      pushIssue(
        issues,
        'presentation',
        `project presentation requires formatVersion 14, received ${formatVersion}`,
      )
    }
    if (!isRecord(value.presentation)) {
      pushIssue(issues, 'presentation', 'expected a presentation object')
    } else {
      const presentation = value.presentation
      if (
        presentation.background !== undefined &&
        presentation.background !== 'transparent' &&
        !(
          Array.isArray(presentation.background) &&
          presentation.background.length === 3 &&
          presentation.background.every(
            (channel) =>
              Number.isSafeInteger(channel) && channel >= 0 && channel <= 255,
          )
        )
      ) {
        pushIssue(
          issues,
          'presentation.background',
          "expected 'transparent' or an [r, g, b] array of integers 0-255",
        )
      }
      for (const field of ['ditheredLighting', 'antialias', 'outlines', 'glow'] as const) {
        if (
          presentation[field] !== undefined &&
          typeof presentation[field] !== 'boolean'
        ) {
          pushIssue(issues, `presentation.${field}`, 'expected a boolean')
        }
      }
      if (
        presentation.glow !== undefined &&
        knownFormatVersion &&
        formatVersion < 22
      ) {
        pushIssue(
          issues,
          'presentation.glow',
          `glow requires formatVersion 22, received ${formatVersion}`,
        )
      }
      const validateManifestLight = (
        light: unknown,
        field: 'ambient' | 'directional',
      ): void => {
        if (light === undefined) return
        const lightPath = `presentation.${field}`
        if (knownFormatVersion && formatVersion < 17) {
          pushIssue(
            issues,
            lightPath,
            `presentation lighting requires formatVersion 17, received ${formatVersion}`,
          )
        }
        if (!isRecord(light)) {
          pushIssue(issues, lightPath, `expected a ${field} light object`)
          return
        }
        if (
          !Array.isArray(light.color) ||
          light.color.length !== 3 ||
          light.color.some(
            (channel: unknown) =>
              typeof channel !== 'number' ||
              !Number.isSafeInteger(channel) ||
              channel < 0 ||
              channel > 255,
          )
        ) {
          pushIssue(
            issues,
            `${lightPath}.color`,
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
            `${lightPath}.intensity`,
            'expected a finite nonnegative intensity',
          )
        }
        if (field === 'directional') {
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
              `${lightPath}.direction`,
              'expected a finite nonzero direction vector',
            )
          }
        }
      }
      validateManifestLight(presentation.ambient, 'ambient')
      validateManifestLight(presentation.directional, 'directional')
      if (presentation.pointLights !== undefined) {
        const lightsPath = 'presentation.pointLights'
        if (knownFormatVersion && formatVersion < 20) {
          pushIssue(
            issues,
            lightsPath,
            `point lights require formatVersion 20, received ${formatVersion}`,
          )
        }
        if (!Array.isArray(presentation.pointLights)) {
          pushIssue(issues, lightsPath, 'expected a pointLights array')
        } else {
          if (presentation.pointLights.length > 8) {
            pushIssue(
              issues,
              lightsPath,
              'expected at most 8 point lights',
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
            const color = light.color as unknown[] | undefined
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
        const grainPath = 'presentation.grain'
        if (knownFormatVersion && formatVersion < 23) {
          pushIssue(
            issues,
            grainPath,
            `grain profile requires formatVersion 23, received ${formatVersion}`,
          )
        }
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
        const tonePath = 'presentation.cinematicTone'
        if (knownFormatVersion && formatVersion < 37) {
          pushIssue(
            issues,
            tonePath,
            `cinematic tone requires formatVersion 37, received ${formatVersion} (older readers reject the tone record rather than dropping to legacy shading)`,
          )
        }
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
            ['blackPoint', 0, 0.999],
            ['shadowFloor', 0, 1],
            ['exposure', 0, 32],
            ['shoulder', 0, 1],
            ['strength', 0, 1],
            ['cellPx', 1, 16],
          ] as const
          for (const [field, min, max] of numericRanges) {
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
                `expected a finite cinematic ${field} in [${min}, ${max}]`,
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
        const fogPath = 'presentation.orderedFog'
        if (knownFormatVersion && formatVersion < 39) {
          pushIssue(
            issues,
            fogPath,
            `ordered fog requires formatVersion 39, received ${formatVersion} (older readers reject the fog record rather than dropping to legacy shading)`,
          )
        }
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
            (fog.farDistance as number) < (fog.clearDistance as number)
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
        const localFogPath = 'presentation.localFogVolumes'
        if (knownFormatVersion && formatVersion < 40) {
          pushIssue(
            issues,
            localFogPath,
            `local fog volumes require formatVersion 40, received ${formatVersion} (older readers reject the local fog record rather than dropping to legacy shading)`,
          )
        }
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
              'expected 1 to 4 local fog volumes when the config is present',
            )
          } else if (!Array.isArray(config.volumes)) {
            pushIssue(issues, volumesPath, 'expected a local fog volumes array')
          } else {
            if (config.volumes.length < 1 || config.volumes.length > 4) {
              pushIssue(
                issues,
                volumesPath,
                `expected 1 to 4 local fog volumes, received ${config.volumes.length}`,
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
        const seededPath = 'presentation.seededParticles'
        if (knownFormatVersion && formatVersion < 41) {
          pushIssue(
            issues,
            seededPath,
            `seeded particles require formatVersion 41, received ${formatVersion} (older readers reject the seeded particles record rather than dropping to legacy shading)`,
          )
        }
        if (!isRecord(presentation.seededParticles)) {
          pushIssue(issues, seededPath, 'expected a seeded particles object')
        } else {
          const config = presentation.seededParticles
          if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
            pushIssue(issues, `${seededPath}.enabled`, 'expected a boolean enabled flag')
          }
          if (config.maxLiveParticles !== undefined && (typeof config.maxLiveParticles !== 'number' || !Number.isSafeInteger(config.maxLiveParticles) || config.maxLiveParticles < 0 || config.maxLiveParticles > 1024)) {
            pushIssue(issues, `${seededPath}.maxLiveParticles`, 'expected an integer seeded particle live budget in [0, 1024]')
          }
          if (config.levels !== undefined && (typeof config.levels !== 'number' || !Number.isSafeInteger(config.levels) || config.levels < 2 || config.levels > 32)) {
            pushIssue(issues, `${seededPath}.levels`, 'expected an integer seeded particle level count in [2, 32]')
          }
          if (config.orderedStrength !== undefined && (typeof config.orderedStrength !== 'number' || !Number.isFinite(config.orderedStrength) || config.orderedStrength < 0 || config.orderedStrength > 1)) {
            pushIssue(issues, `${seededPath}.orderedStrength`, 'expected a finite seeded particle ordered strength in [0, 1]')
          }
          const emittersPath = `${seededPath}.emitters`
          if (config.emitters === undefined) {
            pushIssue(issues, emittersPath, 'expected 1 to 32 seeded particle emitters when the config is present')
          } else if (!Array.isArray(config.emitters)) {
            pushIssue(issues, emittersPath, 'expected a seeded particle emitters array')
          } else {
            if (config.emitters.length < 1 || config.emitters.length > 32) {
              pushIssue(issues, emittersPath, `expected 1 to 32 seeded particle emitters, received ${config.emitters.length}`)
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
              const checkVec3 = (field: 'position' | 'halfExtents' | 'velocity' | 'acceleration', positiveComponents: boolean, componentMax?: number): void => {
                const value = emitter[field]
                if (value === undefined) return
                if (!isRecord(value)) {
                  pushIssue(issues, `${emitterPath}.${field}`, `expected a finite seeded particle ${field} { x, y, z } object`)
                  return
                }
                for (const axis of ['x', 'y', 'z'] as const) {
                  const component = value[axis]
                  if (typeof component !== 'number' || !Number.isFinite(component) || (positiveComponents ? !(component > 0) : false) || (componentMax !== undefined && Math.abs(component) > componentMax)) {
                    pushIssue(issues, `${emitterPath}.${field}.${axis}`, componentMax !== undefined ? `expected a finite seeded particle ${field} ${axis} component in [-${componentMax}, ${componentMax}]` : positiveComponents ? `expected a finite positive seeded particle ${field} ${axis} component` : `expected a finite seeded particle ${field} ${axis} component`)
                  }
                }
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
        const contactAOPath = 'presentation.contactAO'
        if (knownFormatVersion && formatVersion < 42) {
          pushIssue(
            issues,
            contactAOPath,
            `contact AO requires formatVersion 42, received ${formatVersion} (older readers reject the contact AO record rather than dropping to legacy shading)`,
          )
        }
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
        const directionSpacePath = 'presentation.directionSpace'
        if (knownFormatVersion && formatVersion < 23) {
          pushIssue(
            issues,
            directionSpacePath,
            `camera direction space requires formatVersion 23, received ${formatVersion}`,
          )
        }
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
      if (presentation.defaultCameraId !== undefined) {
        if (knownFormatVersion && formatVersion < 21) {
          pushIssue(
            issues,
            'presentation.defaultCameraId',
            `startup camera requires formatVersion 21, received ${formatVersion}`,
          )
        }
        if (
          typeof presentation.defaultCameraId !== 'string' ||
          presentation.defaultCameraId.length === 0
        ) {
          pushIssue(
            issues,
            'presentation.defaultCameraId',
            'expected a non-empty startup camera id string',
          )
        }
      }
      if (presentation.outputCameraId !== undefined) {
        if (knownFormatVersion && formatVersion < 27) {
          pushIssue(
            issues,
            'presentation.outputCameraId',
            `output camera requires formatVersion 27, received ${formatVersion}`,
          )
        }
        if (
          typeof presentation.outputCameraId !== 'string' ||
          presentation.outputCameraId.length === 0
        ) {
          pushIssue(
            issues,
            'presentation.outputCameraId',
            'expected a non-empty output camera id string',
          )
        }
      }
    }
  }

  if (value.instanceLinks !== undefined) {
    if (knownFormatVersion && formatVersion < 18) {
      pushIssue(
        issues,
        'instanceLinks',
        `instance links require formatVersion 18, received ${formatVersion}`,
      )
    }
    if (!Array.isArray(value.instanceLinks)) {
      pushIssue(issues, 'instanceLinks', 'expected an instanceLinks array')
    } else {
      value.instanceLinks.forEach((link: unknown, linkIndex: number) => {
        const path = `instanceLinks[${linkIndex}]`
        if (!isRecord(link)) {
          pushIssue(issues, path, 'expected an instance link object')
          return
        }
        for (const field of ['sourceGroupId', 'copyRootId', 'signature'] as const) {
          if (typeof link[field] !== 'string' || link[field].length === 0) {
            pushIssue(issues, `${path}.${field}`, `expected a non-empty ${field} string`)
          }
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
          if (knownFormatVersion && formatVersion < 19) {
            pushIssue(
              issues,
              `${path}.materialOverrides`,
              `material overrides require formatVersion 19, received ${formatVersion}`,
            )
          }
          if (
            !isRecord(link.materialOverrides) ||
            Object.values(link.materialOverrides).some(
              (target: unknown) => typeof target !== 'string' || target.length === 0,
            )
          ) {
            pushIssue(issues, `${path}.materialOverrides`, 'expected a record of replacement material ids')
          }
        }
        if (link.paintOverrides !== undefined) {
          if (knownFormatVersion && formatVersion < 25) {
            pushIssue(
              issues,
              `${path}.paintOverrides`,
              `paint overrides require formatVersion 25, received ${formatVersion}`,
            )
          }
          if (!isRecord(link.paintOverrides)) {
            pushIssue(issues, `${path}.paintOverrides`, 'expected a paintOverrides record')
          } else {
            for (const [sourcePartId, faceIds] of Object.entries(link.paintOverrides)) {
              if (sourcePartId.length === 0) {
                pushIssue(issues, `${path}.paintOverrides`, 'expected non-empty source part ids')
                continue
              }
              if (
                !Array.isArray(faceIds) ||
                faceIds.some(
                  (faceId: unknown) => typeof faceId !== 'string' || faceId.length === 0,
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

  if (value.recipes !== undefined) {
    if (knownFormatVersion && formatVersion < 24) {
      pushIssue(
        issues,
        'recipes',
        `procedural recipes require formatVersion 24, received ${formatVersion}`,
      )
    }
    validateProceduralRecipeRecords(value.recipes, 'recipes', issues)
  }

  if (value.cameras !== undefined) {
    if (knownFormatVersion && formatVersion < 12) {
      pushIssue(
        issues,
        'cameras',
        `named cameras require formatVersion 12, received ${formatVersion}`,
      )
    }
    const cameras = readArray(value.cameras, 'cameras', issues)
    const cameraIds = new Set<string>()
    cameras.forEach((camera, index) => {
      const path = `cameras[${index}]`
      if (!isRecord(camera)) {
        pushIssue(issues, path, 'expected a camera object')
        return
      }
      if (isNonEmptyString(camera.id)) {
        if (cameraIds.has(camera.id)) {
          pushIssue(
            issues,
            `${path}.id`,
            `duplicate camera id "${camera.id}"`,
          )
        }
        cameraIds.add(camera.id)
      } else {
        pushIssue(issues, `${path}.id`, 'expected a non-empty string id')
      }
      validateString(
        camera.name,
        `${path}.name`,
        'expected a non-empty name',
        issues,
      )
      validateVec3Shape(camera.position, `${path}.position`, issues)
      validateVec3Shape(camera.target, `${path}.target`, issues)
      if (camera.up !== undefined) {
        validateVec3Shape(camera.up, `${path}.up`, issues)
      }
      if (
        camera.projection !== undefined &&
        camera.projection !== 'perspective' &&
        camera.projection !== 'orthographic'
      ) {
        pushIssue(
          issues,
          `${path}.projection`,
          "expected 'perspective' or 'orthographic'",
        )
      }
      if (
        camera.fovDegrees !== undefined &&
        !(isFiniteNumber(camera.fovDegrees) && camera.fovDegrees > 0 && camera.fovDegrees < 180)
      ) {
        pushIssue(
          issues,
          `${path}.fovDegrees`,
          'expected a finite number > 0 and < 180',
        )
      }
      if (
        camera.orthoHeight !== undefined &&
        !(isFiniteNumber(camera.orthoHeight) && camera.orthoHeight > 0)
      ) {
        pushIssue(issues, `${path}.orthoHeight`, 'expected a finite number > 0')
      }
      if (camera.locked !== undefined) {
        if (knownFormatVersion && formatVersion < 27) {
          pushIssue(
            issues,
            `${path}.locked`,
            `camera lock requires formatVersion 27, received ${formatVersion}`,
          )
        }
        if (typeof camera.locked !== 'boolean') {
          pushIssue(issues, `${path}.locked`, 'expected a boolean locked flag')
        }
      }
      if (camera.shift !== undefined) {
        if (knownFormatVersion && formatVersion < 27) {
          pushIssue(
            issues,
            `${path}.shift`,
            `camera framing shift requires formatVersion 27, received ${formatVersion}`,
          )
        }
        if (
          !isRecord(camera.shift) ||
          !isFiniteNumber(camera.shift.x) ||
          !isFiniteNumber(camera.shift.y) ||
          Object.keys(camera.shift).some((key) => key !== 'x' && key !== 'y')
        ) {
          pushIssue(
            issues,
            `${path}.shift`,
            'expected a finite { x, y } normalized shift',
          )
        }
      }
      const hasNear = camera.near !== undefined
      const hasFar = camera.far !== undefined
      if (hasNear || hasFar) {
        if (knownFormatVersion && formatVersion < 27) {
          pushIssue(
            issues,
            hasNear ? `${path}.near` : `${path}.far`,
            `manual camera depth planes require formatVersion 27, received ${formatVersion}`,
          )
        }
        if (hasNear !== hasFar) {
          pushIssue(
            issues,
            hasNear ? `${path}.far` : `${path}.near`,
            'near and far must be supplied together',
          )
        }
        if (hasNear && !(isFiniteNumber(camera.near) && camera.near > 0)) {
          pushIssue(issues, `${path}.near`, 'expected a finite number > 0')
        }
        if (hasFar && !(isFiniteNumber(camera.far) && camera.far > 0)) {
          pushIssue(issues, `${path}.far`, 'expected a finite number > 0')
        }
        if (
          hasNear &&
          hasFar &&
          isFiniteNumber(camera.near) &&
          isFiniteNumber(camera.far) &&
          camera.near > 0 &&
          camera.far > 0 &&
          !(camera.far > camera.near)
        ) {
          pushIssue(issues, `${path}.far`, 'far must be greater than near')
        }
      }
      if (camera.binding !== undefined) {
        if (knownFormatVersion && formatVersion < 29) {
          pushIssue(
            issues,
            `${path}.binding`,
            `camera node bindings require formatVersion 29, received ${formatVersion}`,
          )
        }
        const bindingPath = `${path}.binding`
        if (!isRecord(camera.binding)) {
          pushIssue(issues, bindingPath, 'expected a camera binding object')
        } else {
          for (const key of Object.keys(camera.binding)) {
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
            camera.binding.attachment === undefined &&
            camera.binding.aim === undefined
          ) {
            pushIssue(
              issues,
              bindingPath,
              'expected an attachment or aim node binding',
            )
          }
          for (const field of ['attachment', 'aim'] as const) {
            const nodeBinding = camera.binding[field]
            if (nodeBinding === undefined) continue
            const fieldPath = `${bindingPath}.${field}`
            if (!isRecord(nodeBinding)) {
              pushIssue(issues, fieldPath, 'expected a node binding object')
              continue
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
            } else if (!nodeIds.has(nodeBinding.nodeId)) {
              pushIssue(
                issues,
                `${fieldPath}.nodeId`,
                `references unknown node "${nodeBinding.nodeId}"`,
              )
            }
            validateVec3Shape(nodeBinding.offset, `${fieldPath}.offset`, issues)
            if (nodeBinding.space !== 'local' && nodeBinding.space !== 'world') {
              pushIssue(
                issues,
                `${fieldPath}.space`,
                "expected 'local' or 'world'",
              )
            }
          }
          if (camera.binding.rotationOffset !== undefined) {
            if (camera.binding.attachment === undefined) {
              pushIssue(
                issues,
                `${bindingPath}.rotationOffset`,
                'rotationOffset requires an attachment binding',
              )
            }
            const rotation = camera.binding.rotationOffset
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
            camera.binding.rollDegrees !== undefined
            && !isFiniteNumber(camera.binding.rollDegrees)
          ) {
            pushIssue(
              issues,
              `${bindingPath}.rollDegrees`,
              'expected a finite roll angle in degrees',
            )
          }
        }
      }
    })
  }

  if (value.assetExtras !== undefined) {
    if (knownFormatVersion && formatVersion < 7) {
      pushIssue(
        issues,
        'assetExtras',
        `asset extras require formatVersion 7, received ${formatVersion}`,
      )
    }
    issues.push(...validateExtrasRecord(value.assetExtras, 'assetExtras'))
  }

  // Project-wide serialized extras budget across asset + node records.
  issues.push(
    ...validateProjectExtras({
      assetExtras: value.assetExtras,
      groups: groups as { extras?: unknown }[],
      parts: parts as { extras?: unknown }[],
    }).filter((issue) => issue.message.includes('256')),
  )

  return issues
}

function cloneVec3(value: { x: number; y: number; z: number }): {
  x: number
  y: number
  z: number
} {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneNode(node: NodeRecord): NodeRecord {
  return {
    id: node.id,
    name: node.name,
    parentGroupId: node.parentGroupId,
    position: cloneVec3(node.position),
    rotation: {
      x: node.rotation.x,
      y: node.rotation.y,
      z: node.rotation.z,
      w: node.rotation.w,
    },
    scale: cloneVec3(node.scale),
    pivot: cloneVec3(node.pivot),
    ...(node.extras === undefined
      ? {}
      : { extras: cloneJsonRecord(node.extras) }),
  }
}

function cloneFace(face: Face): Face {
  const base = {
    id: face.id,
    vertexIds: [...face.vertexIds],
    baseColor: [...face.baseColor] as Rgba,
    ...authoredFaceFlags(face),
    ...(face.unlit === true ? { unlit: true as const } : {}),
    ...(face.emissive !== undefined &&
    !(face.emissive[0] === 0 && face.emissive[1] === 0 && face.emissive[2] === 0)
      ? { emissive: [...face.emissive] as [number, number, number] }
      : {}),
    ...(face.mapTint !== undefined &&
    !(face.mapTint[0] === 1 && face.mapTint[1] === 1 && face.mapTint[2] === 1)
      ? { mapTint: [...face.mapTint] as [number, number, number] }
      : {}),
    ...(face.alphaMode === undefined ? {} : { alphaMode: face.alphaMode }),
    ...(face.alphaCutoff === undefined ? {} : { alphaCutoff: face.alphaCutoff }),
    // Assignments persist only when set; absence reads back as null.
    ...(face.materialId != null ? { materialId: face.materialId } : {}),
  }

  if (face.textureId === null) {
    return { ...base, textureId: null, slot: null, uvs: null }
  }

  return {
    ...base,
    textureId: face.textureId,
    slot: face.slot,
    uvs: face.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
  }
}

function cloneMesh(mesh: Mesh): Mesh {
  return {
    vertices: mesh.vertices.map((vertex) => ({
      id: vertex.id,
      position: cloneVec3(vertex.position),
    })),
    faces: mesh.faces.map(cloneFace),
  }
}

function clonePart(part: PartRecord): PartRecord {
  return {
    ...cloneNode(part),
    mesh: cloneMesh(part.mesh),
  }
}

/**
 * Produce a JSON-safe manifest, including stable IDs, hierarchy, transforms,
 * mesh corners, face loops, colours, and UV/slot bindings.
 *
 * The source document is validated first so an invalid project cannot be
 * written. Texture pixels are represented only by their canonical image path.
 */
export function serializeProjectManifest(
  document: ProjectDocument,
): ProjectManifest {
  const issues = validateProjectDocument(document)
  if (issues.length > 0) {
    throw new ProjectDocumentValidationError(issues)
  }

  const hasKeyedScale = document.clips.some((clip) =>
    clip.tracks.some((track) =>
      track.keys.some((key) => key.scale !== undefined),
    ),
  )

  const hasMaterials =
    (document.materials?.length ?? 0) > 0 ||
    document.parts.some((part) =>
      part.mesh.faces.some((face) => face.materialId != null),
    )

  const hasExtras =
    document.assetExtras !== undefined ||
    document.groups.some((group) => group.extras !== undefined) ||
    document.parts.some((part) => part.extras !== undefined)

  const hasUnlit =
    (document.materials ?? []).some((material) => material.unlit === true) ||
    document.parts.some((part) =>
      part.mesh.faces.some((face) => face.unlit !== undefined),
    )

  const nonBlack = (triple: readonly [number, number, number] | undefined): boolean =>
    triple !== undefined && !(triple[0] === 0 && triple[1] === 0 && triple[2] === 0)
  const hasEmissive =
    (document.materials ?? []).some((material) => nonBlack(material.emissive)) ||
    document.parts.some((part) =>
      part.mesh.faces.some((face) => nonBlack(face.emissive)),
    )

  const nonIdentity = (triple: readonly [number, number, number] | undefined): boolean =>
    triple !== undefined && !(triple[0] === 1 && triple[1] === 1 && triple[2] === 1)
  const hasMapTint =
    (document.materials ?? []).some((material) => nonIdentity(material.mapTint)) ||
    document.parts.some((part) =>
      part.mesh.faces.some((face) => nonIdentity(face.mapTint)),
    )

  const hasAlpha =
    (document.materials ?? []).some(
      (material) => material.alphaMode !== undefined || material.alphaCutoff !== undefined,
    ) ||
    document.parts.some((part) =>
      part.mesh.faces.some(
        (face) => face.alphaMode !== undefined || face.alphaCutoff !== undefined,
      ),
    )

  const hasLayout = document.textures.some(
    (texture) => texture.layout !== undefined,
  )

  const hasCameras = (document.cameras?.length ?? 0) > 0

  const hasCameraExtensions = (document.cameras ?? []).some(
    (camera) =>
      camera.locked !== undefined ||
      camera.shift !== undefined ||
      camera.near !== undefined ||
      camera.far !== undefined,
  )
  const hasOutputCamera = document.presentation?.outputCameraId !== undefined
  const hasCameraExtensionsV27 = hasCameraExtensions || hasOutputCamera

  const hasPhysicalFactors = (document.materials ?? []).some(
    (material) => material.metallic !== undefined || material.roughness !== undefined,
  )

  const hasDoubleSided = (document.materials ?? []).some(
    (material) => material.doubleSided !== undefined,
  )

  const hasEmissiveStrength = (document.materials ?? []).some(
    (material) => material.emissiveStrength !== undefined,
  )

  const hasLighting =
    document.presentation?.ambient !== undefined ||
    document.presentation?.directional !== undefined

  const hasPresentation =
    document.presentation !== undefined &&
    (document.presentation.background !== undefined ||
      document.presentation.ditheredLighting !== undefined ||
      document.presentation.grain !== undefined ||
      document.presentation.cinematicTone !== undefined ||
      document.presentation.orderedFog !== undefined ||
      document.presentation.localFogVolumes !== undefined ||
      document.presentation.seededParticles !== undefined ||
      document.presentation.contactAO !== undefined ||
      document.presentation.directionSpace !== undefined ||
      document.presentation.antialias !== undefined ||
      document.presentation.outlines !== undefined ||
      document.presentation.glow !== undefined ||
      document.presentation.defaultCameraId !== undefined ||
      document.presentation.outputCameraId !== undefined ||
      hasLighting)

  const hasInstanceLinks = (document.instanceLinks?.length ?? 0) > 0

  const hasMaterialOverrides = (document.instanceLinks ?? []).some(
    (link) => link.materialOverrides !== undefined && Object.keys(link.materialOverrides).length > 0,
  )

  const hasPaintOverrides = (document.instanceLinks ?? []).some(
    (link) =>
      link.paintOverrides !== undefined &&
      Object.values(link.paintOverrides).some((faceIds) => faceIds.length > 0),
  )

  const hasPointLights = (document.presentation?.pointLights?.length ?? 0) > 0

  const hasStartupCamera = document.presentation?.defaultCameraId !== undefined

  const hasGlow = document.presentation?.glow !== undefined

  const hasShadingProfile =
    document.presentation?.grain !== undefined ||
    document.presentation?.directionSpace !== undefined

  const hasRecipes = (document.recipes?.length ?? 0) > 0

  const hasNormalMap = document.textures.some(
    (texture) => texture.normalMap !== undefined,
  )

  const hasCameraBindings = (document.cameras ?? []).some(
    (camera) => camera.binding !== undefined,
  )

  const hasCameraTracks = document.clips.some(
    (clip) => clip.cameraTracks !== undefined,
  )

  const hasCameraCuts = document.clips.some(
    (clip) => (clip.cameraCuts?.length ?? 0) > 0,
  )

  const rig = document.sharedRig
  const hasRigProjectExtensions =
    rig?.family !== undefined ||
    (rig?.slots?.length ?? 0) > 0 ||
    (rig?.libraryClips?.length ?? 0) > 0

  const hasSkeletalProfile =
    rig?.profile !== undefined || rig?.skeletal !== undefined

  const hasSkins = (document.skins?.length ?? 0) > 0

  const hasTypedLights = (document.lights?.length ?? 0) > 0

  const hasCinematicTone =
    document.presentation?.cinematicTone !== undefined

  const hasClipPropertyTracksOrFps = document.clips.some(
    (clip) =>
      (clip.propertyTracks?.length ?? 0) > 0 || clip.fps !== undefined,
  )

  const hasOrderedFog =
    document.presentation?.orderedFog !== undefined

  const hasLocalFogVolumes =
    document.presentation?.localFogVolumes !== undefined

  const hasSeededParticles =
    document.presentation?.seededParticles !== undefined

  const hasContactAO =
    document.presentation?.contactAO !== undefined

  const hasShotMetadata = document.clips.some((clip) =>
    (clip.cameraCuts ?? []).some(
      (cut) =>
        cut.id !== undefined || cut.name !== undefined || cut.groupId !== undefined,
    ),
  )

  const hasAnimationLayers = document.clips.some(
    (clip) => (clip.layers?.length ?? 0) > 0,
  )

  const hasNestedInstances = document.clips.some(
    (clip) => (clip.instances?.length ?? 0) > 0,
  )

  const hasBezierRoutes = (document.bezierRoutes?.length ?? 0) > 0
  const hasPathConstraints = (document.pathConstraints?.length ?? 0) > 0
  const hasCameraRigs = (document.cameraRigs?.length ?? 0) > 0

  const hasMaterialCinematic = (document.materials ?? []).some(
    (material) => material.cinematic !== undefined,
  )

  const formatVersion: ProjectFormatVersion = hasMaterialCinematic
    ? 46
    : hasNestedInstances
    || hasBezierRoutes
    || hasPathConstraints
    || hasCameraRigs
    ? 45
    : hasAnimationLayers
    ? 44
    : hasShotMetadata
    ? 43
    : hasContactAO
    ? 42
    : hasSeededParticles
    ? 41
    : hasLocalFogVolumes
    ? 40
    : hasOrderedFog
    ? 39
    : hasClipPropertyTracksOrFps
    ? 38
    : hasCinematicTone
    ? 37
    : hasTypedLights
    ? 36
    : hasSkins
    ? 35
    : hasSkeletalProfile
    ? 34
    : hasRigProjectExtensions
    ? 33
    : document.clips.some((clip) => clip.textureKeys?.length)
    ? 32
    : document.clips.some((clip) => clip.markers?.length)
    ? 31
    : hasCameraCuts
    ? 30
    : hasCameraBindings
    ? 29
    : hasCameraTracks
    ? 28
    : hasCameraExtensionsV27
    ? 27
    : hasNormalMap
    ? 26
    : hasPaintOverrides
    ? 25
    : hasRecipes
    ? 24
    : hasShadingProfile
    ? 23
    : hasGlow
    ? 22
    : hasStartupCamera
    ? 21
    : hasPointLights
    ? 20
    : hasMaterialOverrides
    ? 19
    : hasInstanceLinks
    ? 18
    : hasLighting
    ? 17
    : hasEmissiveStrength
    ? 16
    : hasDoubleSided
    ? 15
    : hasPresentation
    ? 14
    : hasPhysicalFactors
    ? 13
    : hasCameras
    ? 12
    : hasAlpha || hasLayout
    ? 11
    : hasMapTint
      ? 10
      : hasEmissive
      ? 9
      : hasUnlit
      ? 8
      : hasExtras
        ? 7
        : hasMaterials
          ? 6
    : document.sharedRig !== undefined
      ? 5
      : hasAuthoredFaceFlags(document)
        ? 4
        : hasKeyedScale
          ? 3
          : document.clips.length > 0 ||
              document.textures.some(
                (texture) => texture.kind !== undefined,
              ) ||
              (document.textureSize !== undefined &&
                !isDefaultTextureSize(document.textureSize))
            ? 2
            : 1

  return {
    format: PROJECT_FORMAT,
    formatVersion,
    project: {
      id: document.id,
      name: document.name,
      version: document.version,
    },
    ...(document.textureSize !== undefined &&
    !isDefaultTextureSize(document.textureSize)
      ? {
          textureSize: {
            width: document.textureSize.width,
            height: document.textureSize.height,
          },
        }
      : {}),
    groups: document.groups.map(cloneNode),
    parts: document.parts.map(clonePart),
    textures: document.textures.map((texture) => {
      const base = {
        id: texture.id,
        ownerPartId: texture.ownerPartId,
        width: texture.width,
        height: texture.height,
        image: textureImagePath(texture.id),
        ...(formatVersion >= 11 && texture.layout !== undefined
          ? {
              layout: {
                regions: texture.layout.regions.map((region) => ({ ...region })),
                locked: texture.layout.locked,
              },
            }
          : {}),
        ...(formatVersion >= 26 && texture.normalMap !== undefined
          ? {
              normalMap: {
                kind: texture.normalMap.kind,
                enabled: texture.normalMap.enabled,
                strength: texture.normalMap.strength,
                image: textureNormalMapPath(texture.id, texture.normalMap.kind),
                width: texture.normalMap.width,
                height: texture.normalMap.height,
              },
            }
          : {}),
      }

      if (formatVersion === 1) {
        return base
      }

      if (texture.kind === 'imported' && texture.source !== undefined) {
        return {
          ...base,
          kind: 'imported' as const,
          source: {
            name: texture.source.name,
            uri: texture.source.uri,
            mimeType: texture.source.mimeType,
            width: texture.source.width,
            height: texture.source.height,
            wrap: 'clamp' as const,
          },
        }
      }

      if (texture.kind === 'slot') {
        return { ...base, kind: 'slot' as const }
      }

      return base
    }),
    ...(formatVersion !== 1
      ? { clips: cloneAnimationClips(document.clips) }
      : {}),
    ...(document.sharedRig === undefined
      ? {}
      : { sharedRig: cloneSharedRig(document.sharedRig) }),
    ...(formatVersion >= 6
      ? {
          materials: (document.materials ?? []).map((material) => ({
            id: material.id,
            name: material.name,
            color: [...material.color] as Rgba,
            ...(material.unlit === true ? { unlit: true } : {}),
            ...(material.alphaMode === undefined ? {} : { alphaMode: material.alphaMode }),
            ...(material.alphaCutoff === undefined ? {} : { alphaCutoff: material.alphaCutoff }),
            ...(material.emissive !== undefined &&
            !(material.emissive[0] === 0 && material.emissive[1] === 0 && material.emissive[2] === 0)
              ? { emissive: [...material.emissive] as [number, number, number] }
              : {}),
            ...(material.mapTint !== undefined &&
            !(material.mapTint[0] === 1 && material.mapTint[1] === 1 && material.mapTint[2] === 1)
              ? { mapTint: [...material.mapTint] as [number, number, number] }
              : {}),
            ...(material.emissiveStrength === undefined ? {} : { emissiveStrength: material.emissiveStrength }),
            ...(material.metallic === undefined ? {} : { metallic: material.metallic }),
            ...(material.roughness === undefined ? {} : { roughness: material.roughness }),
            ...(material.doubleSided === undefined ? {} : { doubleSided: material.doubleSided }),
            ...(formatVersion >= 46 && material.cinematic !== undefined
              ? { cinematic: cloneMaterialCinematicRecord(material.cinematic) }
              : {}),
          })),
        }
      : {}),
    ...(formatVersion >= 7 && document.assetExtras !== undefined
      ? { assetExtras: cloneJsonRecord(document.assetExtras) }
      : {}),
    ...(formatVersion >= 12
      ? { cameras: (document.cameras ?? []).map(cloneNamedCameraRecord) }
      : {}),
    ...(formatVersion >= 14 && document.presentation !== undefined
      ? { presentation: cloneProjectPresentation(document.presentation) }
      : {}),
    ...(formatVersion >= 18 && document.instanceLinks !== undefined
      ? { instanceLinks: cloneInstanceLinks(document.instanceLinks) }
      : {}),
    ...(formatVersion >= 24 && document.recipes !== undefined
      ? { recipes: cloneProceduralRecipes(document.recipes) }
      : {}),
    ...(formatVersion >= 35 && (document.skins?.length ?? 0) > 0
      ? { skins: clonePartSkins(document.skins!) }
      : {}),
    ...(formatVersion >= 36 && (document.lights?.length ?? 0) > 0
      ? { lights: cloneTypedLights(document.lights!) }
      : {}),
    ...(formatVersion >= 45 && (document.bezierRoutes?.length ?? 0) > 0
      ? { bezierRoutes: cloneBezierRoutes(document.bezierRoutes!) }
      : {}),
    ...(formatVersion >= 45 && (document.pathConstraints?.length ?? 0) > 0
      ? { pathConstraints: clonePathConstraints(document.pathConstraints!) }
      : {}),
    ...(formatVersion >= 45 && (document.cameraRigs?.length ?? 0) > 0
      ? { cameraRigs: cloneCameraRigs(document.cameraRigs!) }
      : {}),
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Validate an unknown manifest and reconstruct a document, resolving texture
 * pixels only through `readTexturePixels`. The reconstructed document is
 * validated before it is returned.
 */
export function parseProjectManifest(
  value: unknown,
  readTexturePixels: (imagePath: string) => Uint8Array,
  readNormalMapBytes?: (imagePath: string) => Uint8Array,
): ProjectDocument {
  const issues = validateProjectManifest(value)
  if (issues.length > 0) {
    throw new ProjectManifestValidationError(issues)
  }

  const manifest = value as ProjectManifest
  const textures: TextureRecord[] = []

  manifest.textures.forEach((texture, index) => {
    let pixels: Uint8Array
    try {
      pixels = readTexturePixels(texture.image)
    } catch (error) {
      pushIssue(
        issues,
        `textures[${index}].image`,
        `failed to read texture pixels from "${texture.image}": ${describeError(error)}`,
      )
      return
    }

    if (!(pixels instanceof Uint8Array)) {
      pushIssue(
        issues,
        `textures[${index}].image`,
        `texture pixel reader did not return RGBA bytes for "${texture.image}"`,
      )
      return
    }

    let normalMap: TextureRecord['normalMap']
    if (texture.normalMap !== undefined) {
      const normalPath = `textures[${index}].normalMap.image`
      if (readNormalMapBytes === undefined) {
        pushIssue(
          issues,
          normalPath,
          `normal map image "${texture.normalMap.image}" cannot be read: no normal map reader was provided`,
        )
        return
      }
      let sourceBytes: Uint8Array
      try {
        sourceBytes = readNormalMapBytes(texture.normalMap.image)
      } catch (error) {
        pushIssue(
          issues,
          normalPath,
          `failed to read normal map bytes from "${texture.normalMap.image}": ${describeError(error)}`,
        )
        return
      }
      if (!(sourceBytes instanceof Uint8Array)) {
        pushIssue(
          issues,
          normalPath,
          `normal map reader did not return bytes for "${texture.normalMap.image}"`,
        )
        return
      }
      normalMap = {
        kind: texture.normalMap.kind,
        enabled: texture.normalMap.enabled,
        strength: texture.normalMap.strength,
        sourceBytes: sourceBytes.slice(),
        width: texture.normalMap.width,
        height: texture.normalMap.height,
      }
    }

    textures.push({
      id: texture.id,
      ownerPartId: texture.ownerPartId,
      width: texture.width,
      height: texture.height,
      pixels,
      ...(normalMap === undefined ? {} : { normalMap }),
      ...(texture.kind === undefined ? {} : { kind: texture.kind }),
      ...(texture.layout !== undefined
        ? {
            layout: {
              regions: texture.layout.regions.map((region) => ({ ...region })),
              locked: texture.layout.locked,
            },
          }
        : {}),
      ...(texture.kind === 'imported' && texture.source !== undefined
        ? {
            source: {
              name: texture.source.name,
              uri: texture.source.uri,
              mimeType: texture.source.mimeType,
              width: texture.source.width,
              height: texture.source.height,
              wrap: texture.source.wrap,
            },
          }
        : {}),
    })
  })

  if (issues.length > 0) {
    throw new ProjectManifestValidationError(issues)
  }

  const document: ProjectDocument = {
    id: manifest.project.id,
    name: manifest.project.name,
    version: manifest.project.version,
    groups: manifest.groups.map(cloneNode),
    parts: manifest.parts.map(clonePart),
    materials: (manifest.materials ?? []).map((material) => ({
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
      ...(material.alphaMode === undefined ? {} : { alphaMode: material.alphaMode }),
      ...(material.alphaCutoff === undefined ? {} : { alphaCutoff: material.alphaCutoff }),
      ...(material.emissiveStrength === undefined ? {} : { emissiveStrength: material.emissiveStrength }),
      ...(material.metallic === undefined ? {} : { metallic: material.metallic }),
      ...(material.roughness === undefined ? {} : { roughness: material.roughness }),
      ...(material.doubleSided === undefined ? {} : { doubleSided: material.doubleSided }),
      ...(material.cinematic === undefined
        ? {}
        : { cinematic: cloneMaterialCinematicRecord(material.cinematic) }),
    })),
    textures,
    textureSize: {
      ...(manifest.textureSize ?? DEFAULT_TEXTURE_PAGE_SIZE),
    },
    clips:
      manifest.formatVersion !== 1
        ? cloneAnimationClips(manifest.clips ?? [])
        : [],
    ...(manifest.sharedRig === undefined
      ? {}
      : { sharedRig: cloneSharedRig(manifest.sharedRig) }),
    ...(manifest.assetExtras === undefined
      ? {}
      : { assetExtras: cloneJsonRecord(manifest.assetExtras) }),
    ...(manifest.cameras === undefined
      ? {}
      : { cameras: manifest.cameras.map(cloneNamedCameraRecord) }),
    ...(manifest.presentation === undefined
      ? {}
      : { presentation: cloneProjectPresentation(manifest.presentation) }),
    ...(manifest.instanceLinks === undefined
      ? {}
      : { instanceLinks: cloneInstanceLinks(manifest.instanceLinks) }),
    ...(manifest.recipes === undefined
      ? {}
      : { recipes: cloneProceduralRecipes(manifest.recipes) }),
    ...(manifest.formatVersion >= 35 && (manifest.skins?.length ?? 0) > 0
      ? { skins: clonePartSkins(manifest.skins!) }
      : {}),
    ...(manifest.lights === undefined
      ? {}
      : { lights: cloneTypedLights(manifest.lights) }),
    ...(manifest.bezierRoutes === undefined
      ? {}
      : { bezierRoutes: cloneBezierRoutes(manifest.bezierRoutes) }),
    ...(manifest.pathConstraints === undefined
      ? {}
      : { pathConstraints: clonePathConstraints(manifest.pathConstraints) }),
    ...(manifest.cameraRigs === undefined
      ? {}
      : { cameraRigs: cloneCameraRigs(manifest.cameraRigs) }),
  }

  const documentIssues = validateProjectDocument(document)
  if (documentIssues.length > 0) {
    throw new ProjectManifestValidationError(documentIssues)
  }

  return document
}
