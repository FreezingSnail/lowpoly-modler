/**
 * Revision-pinned single-frame PNG rendering for the desktop scene bridge.
 *
 * `render_scene` is read-only: it renders the committed document at exactly
 * the inspected revision through the existing turntable renderer, framing and
 * PNG encoder. It never reads the live selection, viewport, editor previews or
 * the live playhead; the rest pose is rendered unless the request names a
 * committed clip and an explicit frame.
 *
 * Sizes and angles are validated here, before any pixel buffer or WebGL
 * context is allocated. Omitted fields use the documented defaults.
 */

import { decode as decodePng, encode as encodePng } from 'fast-png'
import { namedCameras } from '../editor/document'
import { evaluateTextureKeys } from '../editor/textureKeys'
import type {
  CameraFramingShift,
  CinematicToneRecord,
  LocalFogVolumesConfig,
  OrderedFogRecord,
  ProjectDocument,
  SeededParticlesConfig,
  Vec3,
} from '../editor/document'
import { evaluateLightRig } from '../editor/lightEvaluation'
import { collectGroupPartIds } from '../editor/groupNodes'
import {
  clipPoseOverrides as layeredClipPoseOverrides,
  clipPropertyOverlay,
  documentClipCameraOptions,
} from '../editor/animationPose'
import { sampleClipCameraWithRigs } from '../editor/cameraRigs'
import { applyPropertyOverlay } from '../editor/animationEdits'
import { propertyDescriptorFor } from '../editor/propertyLanes'
import type { SampledPropertyOverlay } from '../editor/propertyLanes'
import {
  planGifExport,
  type GifAlphaPolicy,
  type GifDirection,
  type GifExportPlan,
  type GifExportSettingsInput,
  type GifPaletteBudget,
} from '../export/gifPlan'
import { planShotClearance, type ShotClearanceReport } from '../export/shotClearance'
import {
  buildFixedShotCamera,
  planFixedShotCamera,
  resolveNamedCameraPose,
  resolveSequenceCamera,
  shotCameraPoseFromSample,
  shotSourceKey,
  type ShotCameraPose,
  type ShotSource,
} from '../export/shotResolution'
import {
  planShotSeamReport,
  type ShotSeamReport,
  type ShotSeamSample,
} from '../export/shotSeam'
import { encodeSpriteSheetPng } from '../export/turntableSpriteSheet'
import {
  deriveSceneClipRange,
  renderTurntableFrames,
  type TurntableFrame,
  type TurntableFixedOrthographicCameraOptions,
  type TurntablePerspectiveCameraOptions,
  type TurntableRenderResult,
} from '../export/turntableRenderer'
import {
  planTurntableFraming,
  visiblePosedBounds,
} from '../export/turntableFraming'
import type { PoseOverrideMap } from '../viewport/meshGeometry'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import {
  cinematicToneSummary,
  resolveCinematicTone,
  type CinematicToneRecord as ViewportCinematicToneRecord,
  type ResolvedCinematicTone,
} from '../viewport/cinematicTone'
import {
  ORDERED_FOG_PROJECT_LANE_PROPERTIES,
  mergeOrderedFogOverlay,
  orderedFogSummary,
  resolveOrderedFog,
  type OrderedFogRecord as ViewportOrderedFogRecord,
  type ResolvedOrderedFog,
} from '../viewport/orderedFog'
import {
  LOCAL_FOG_PROJECT_LANE_PROPERTIES,
  LOCAL_FOG_VOLUME_LANE_PROPERTIES,
  MAX_LOCAL_FOG_VOLUMES,
  localFogSummary,
  localFogUnknownVolumeIds,
  mergeLocalFogOverlay,
  resolveLocalFogPlan,
  type LocalFogVolumesConfig as ViewportLocalFogVolumesConfig,
} from '../viewport/localFogVolumes'
import {
  SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES,
  SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES,
  MAX_LIVE_SEEDED_PARTICLES,
  mergeSeededParticleOverlay,
  resolveSeededParticlePlan,
  seededParticleUnknownEmitterIds,
  seededParticlesSummary,
  type SeededParticlesConfig as ViewportSeededParticlesConfig,
} from '../viewport/seededParticles'
import {
  CONTACT_AO_MATERIAL_LANE_PROPERTIES,
  CONTACT_AO_PROJECT_LANE_PROPERTIES,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  contactAOSummary,
  mergeContactAOOverlay,
  resolveContactAO,
  type ContactAORecord as ViewportContactAORecord,
} from '../viewport/contactAO'
import {
  summarizeArtProfile,
  type ResolvedArtProfileDiagnostics,
} from '../viewport/artProfiles'
import {
  resolveTypedLights,
  type ResolvedTypedLocalLight,
} from '../viewport/typedLightShading'
import { Box3, Vector3 } from 'three'
import type * as THREE from 'three'
import { fitPerspectiveDistance, orbitCameraPosition } from '../scene/sceneMath'
import { measureWorldSurface, roundSurfaceValue } from './worldSurfaceArea'
import type { SimplifyPreviewTotals } from './editDsl'

/** Smallest accepted output dimension in pixels. */
export const MIN_SCENE_RENDER_DIMENSION = 16
/** Largest accepted output dimension in pixels. */
export const MAX_SCENE_RENDER_DIMENSION = 1024
/** Default output width and height in pixels. */
export const DEFAULT_SCENE_RENDER_WIDTH = 512
export const DEFAULT_SCENE_RENDER_HEIGHT = 512
/** Front view: no rotation around world +Y. */
export const DEFAULT_SCENE_RENDER_YAW_DEGREES = 0
/** Slightly-above eye-level camera pitch used by the editor preview. */
export const DEFAULT_SCENE_RENDER_TILT_DEGREES = -20

/** Largest accepted fit padding: fraction of bounds size added per side. */
export const MAX_SCENE_RENDER_PADDING = 10
/** Largest accepted zoom multiplier (distance divisor). */
export const MAX_SCENE_RENDER_ZOOM = 1000
/** Default fit padding when omitted. */
export const DEFAULT_SCENE_RENDER_PADDING = 0
/** Default zoom when omitted. */
export const DEFAULT_SCENE_RENDER_ZOOM = 1
/** Vertical field of view matched to the editor perspective camera. */
export const DEFAULT_SCENE_RENDER_FOV_DEGREES = 45

/** Vertical FOV bounds (exclusive): a valid explicit fov is `0 < fov < 180`. */
export const SCENE_RENDER_MIN_FOV_DEGREES = 0
export const SCENE_RENDER_MAX_FOV_DEGREES = 180

/** Requested camera projection; absent means the legacy perspective fit. */
export type SceneRenderProjection = 'perspective' | 'orthographic'

/**
 * Explicit camera mode (R02). `'physical'` renders through a real
 * perspective camera fitted aspect-safely to the framing bounds; absent
 * keeps the legacy orthographic turntable raster.
 */
export type SceneRenderCameraMode = 'physical'

/**
 * Effective physical camera actually used (R02 result metadata, present
 * only in physical mode): fixed world pose, distance to the framing
 * centre, and clip planes. `framing` near/far/distance mirror these.
 */
export interface SceneRenderPhysicalCamera {
  mode: 'physical'
  /** Effective vertical FOV in degrees (explicit `fovDegrees` or the 45° default). */
  fovDegrees: number
  /** Width/height ratio the fit used. */
  aspect: number
  position: Vec3
  target: Vec3
  up: Vec3
  /** Camera-to-target distance from the aspect-safe bounding-sphere fit. */
  distance: number
  near: number
  far: number
}

export type SceneRenderViewName =
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'three-quarter'
  | 'top'

/**
 * Named view presets in editor-camera convention: `yawDegrees` is the orbit
 * yaw around world +Y (0 = camera on +Z), `tiltDegrees` the pitch (-90 looks
 * straight down). `render_scene` converts to its heading convention with
 * `renderYaw = -cameraYaw`; `frameNodes` uses the camera yaw directly.
 */
export const SCENE_RENDER_VIEW_PRESETS: Record<
  SceneRenderViewName,
  { yawDegrees: number; tiltDegrees: number }
> = {
  front: { yawDegrees: 0, tiltDegrees: 0 },
  back: { yawDegrees: 180, tiltDegrees: 0 },
  left: { yawDegrees: 90, tiltDegrees: 0 },
  right: { yawDegrees: -90, tiltDegrees: 0 },
  'three-quarter': { yawDegrees: 45, tiltDegrees: -20 },
  top: { yawDegrees: 0, tiltDegrees: -90 },
}

/** Plain axis-aligned bounds consumed by {@link computeCameraFraming}. */
export interface CameraFramingBounds {
  min: Vec3
  max: Vec3
}

export interface CameraFramingInput {
  bounds: CameraFramingBounds
  /** Viewport width/height ratio; must be finite and positive. */
  aspect: number
  /** Editor-camera orbit yaw in degrees. Default 0. */
  yawDegrees?: number
  /** Editor-camera pitch in degrees. Default -20. */
  tiltDegrees?: number
  /** Fraction of bounds size added per side (radius multiplier 1+padding). */
  padding?: number
  /** Distance divisor; >1 moves closer. Default 1. */
  zoom?: number
  /** Vertical field of view in degrees; default 45 (editor perspective). */
  fovDegrees?: number
  /** Only `'perspective'` (or absent) is accepted by this helper. */
  projection?: SceneRenderProjection
}

export interface CameraFraming {
  projection: 'perspective'
  center: [number, number, number]
  position: [number, number, number]
  /** Camera-to-center distance after padding and zoom. */
  distance: number
  /** Near plane: 2% of distance (always >0 and < distance). */
  near: number
  /** Far plane: distance + 2*effectiveRadius + near (> distance+radius). */
  far: number
  /** Effective bounding-sphere radius used for the fit (after padding). */
  radius: number
  /** Raw bounding-sphere radius of the bounds (fallback 0.5 when degenerate). */
  rawRadius: number
  yawDegrees: number
  tiltDegrees: number
  padding: number
  zoom: number
  fovDegrees: number
  aspect: number
}

/** Orthographic counterpart of {@link CameraFraming} (no FOV meaning). */
export interface OrthographicCameraFramingInput {
  bounds: CameraFramingBounds
  aspect: number
  yawDegrees?: number
  tiltDegrees?: number
  padding?: number
  zoom?: number
  /** Output cell width in pixels (positive integer). */
  width: number
  /** Output cell height in pixels (positive integer). */
  height: number
}

export interface OrthographicCameraFraming {
  projection: 'orthographic'
  /** Bounds center (identical for every view of the same target). */
  center: [number, number, number]
  position: [number, number, number]
  /** Camera-to-focus distance (placement only; ortho scale ignores it). */
  distance: number
  near: number
  far: number
  radius: number
  rawRadius: number
  yawDegrees: number
  tiltDegrees: number
  padding: number
  zoom: number
  aspect: number
  /** Full frustum extents in world units (2× half-extents). */
  frustumWidth: number
  frustumHeight: number
  /** World units spanned per pixel, inverse: pixels per world unit. */
  orthoScale: number
  pixelsPerUnit: number
  /** Projected bounds extents this frustum was fitted to contain. */
  projectedWidth: number
  projectedHeight: number
}

/**
 * Pure shared framing math (single source for `render_scene` structured
 * framing and the desktop `frameNodes` view action).
 *
 * The bounds are fitted by their bounding sphere in both frustum axes:
 * `distance = max(radiusEff / tan(vHalf), radiusEff / (tan(vHalf)*aspect)) / zoom`
 * where `radiusEff = rawRadius * (1 + padding)` and `rawRadius` is half the
 * bounds diagonal (0.5 fallback for a degenerate point). `near` is 2% of the
 * final distance; `far` is `distance + 2*radiusEff + near`, so
 * `0 < near < distance < far` and `far > distance + radiusEff` hold at every
 * accepted padding/zoom extreme. Camera position sits on the yaw/tilt orbit:
 * `center + distance * (cos(tilt)*sin(yaw), -sin(tilt), cos(tilt)*cos(yaw))`,
 * matching the editor perspective camera (tilt -90 = directly overhead).
 */
export function computeCameraFraming(input: CameraFramingInput): CameraFraming {
  const { bounds } = input
  const aspect = input.aspect
  const yawDegrees = input.yawDegrees ?? 0
  const tiltDegrees = input.tiltDegrees ?? DEFAULT_SCENE_RENDER_TILT_DEGREES
  const padding = input.padding ?? DEFAULT_SCENE_RENDER_PADDING
  const zoom = input.zoom ?? DEFAULT_SCENE_RENDER_ZOOM
  const fovDegrees = input.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES
  const coords = [bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z]
  if (!coords.every(Number.isFinite) || bounds.min.x > bounds.max.x
    || bounds.min.y > bounds.max.y || bounds.min.z > bounds.max.z) {
    throw new RangeError('Camera framing bounds must be finite with min <= max per axis.')
  }
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError('Camera framing aspect must be finite and positive.')
  }
  if (!Number.isFinite(yawDegrees) || !Number.isFinite(tiltDegrees)) {
    throw new RangeError('Camera framing angles must be finite.')
  }
  if (!Number.isFinite(padding) || padding < 0 || padding > MAX_SCENE_RENDER_PADDING) {
    throw new RangeError(`Camera framing padding must be from 0 to ${MAX_SCENE_RENDER_PADDING}.`)
  }
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom > MAX_SCENE_RENDER_ZOOM) {
    throw new RangeError(`Camera framing zoom must be > 0 and <= ${MAX_SCENE_RENDER_ZOOM}.`)
  }
  if (input.projection !== undefined && input.projection !== 'perspective') {
    throw new RangeError('computeCameraFraming only fits the perspective projection; use computeOrthographicFraming for orthographic.')
  }
  if (!Number.isFinite(fovDegrees) || fovDegrees <= SCENE_RENDER_MIN_FOV_DEGREES || fovDegrees >= SCENE_RENDER_MAX_FOV_DEGREES) {
    throw new RangeError('Camera framing fovDegrees must be between 0 and 180.')
  }
  const sizeX = bounds.max.x - bounds.min.x
  const sizeY = bounds.max.y - bounds.min.y
  const sizeZ = bounds.max.z - bounds.min.z
  const diagonal = Math.hypot(sizeX, sizeY, sizeZ)
  const rawRadius = diagonal > 0 ? diagonal / 2 : 0.5
  const radius = rawRadius * (1 + padding)
  const tanHalfV = Math.tan((fovDegrees * Math.PI) / 180 / 2)
  const distanceFit = Math.max(radius / tanHalfV, radius / (tanHalfV * aspect))
  const distance = distanceFit / zoom
  const center: [number, number, number] = [
    (bounds.min.x + bounds.max.x) / 2,
    (bounds.min.y + bounds.max.y) / 2,
    (bounds.min.z + bounds.max.z) / 2,
  ]
  const yaw = (yawDegrees * Math.PI) / 180
  const tilt = (tiltDegrees * Math.PI) / 180
  const orbitPosition = orbitCameraPosition({
    target: { x: center[0], y: center[1], z: center[2] },
    yawRadians: yaw,
    tiltRadians: tilt,
    distance,
  })
  const position: [number, number, number] = [
    orbitPosition.x, orbitPosition.y, orbitPosition.z,
  ]
  const near = distance * 0.02
  const far = distance + 2 * radius + near
  return {
    projection: 'perspective',
    center, position, distance, near, far, radius, rawRadius,
    yawDegrees, tiltDegrees, padding, zoom, fovDegrees, aspect,
  }
}

/**
 * Orthographic framing that describes the exact fit the turntable PNG
 * pipeline produces: the same `planTurntableFraming` inputs the renderer
 * uses (one heading angle = −editor yaw, cell = output size,
 * pixels-per-unit scale = zoom/(1+padding)). The frustum always contains
 * the projected bounds at the requested angle; `pixelsPerUnit` is
 * depth-independent (translating the bounds along the view direction
 * changes only `center`/`position`, never the scale). `distance` is
 * retained for placement consistency with the perspective helper but is
 * irrelevant to the orthographic image.
 */
export function computeOrthographicFraming(
  input: OrthographicCameraFramingInput,
): OrthographicCameraFraming {
  const { bounds } = input
  const aspect = input.aspect
  const yawDegrees = input.yawDegrees ?? 0
  const tiltDegrees = input.tiltDegrees ?? DEFAULT_SCENE_RENDER_TILT_DEGREES
  const padding = input.padding ?? DEFAULT_SCENE_RENDER_PADDING
  const zoom = input.zoom ?? DEFAULT_SCENE_RENDER_ZOOM
  if ((input as { fovDegrees?: unknown }).fovDegrees !== undefined) {
    throw new RangeError('Orthographic framing does not accept fovDegrees.')
  }
  const coords = [bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z]
  if (!coords.every(Number.isFinite) || bounds.min.x > bounds.max.x
    || bounds.min.y > bounds.max.y || bounds.min.z > bounds.max.z) {
    throw new RangeError('Camera framing bounds must be finite with min <= max per axis.')
  }
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError('Camera framing aspect must be finite and positive.')
  }
  if (!Number.isFinite(yawDegrees) || !Number.isFinite(tiltDegrees)) {
    throw new RangeError('Camera framing angles must be finite.')
  }
  if (!Number.isFinite(padding) || padding < 0 || padding > MAX_SCENE_RENDER_PADDING) {
    throw new RangeError(`Camera framing padding must be from 0 to ${MAX_SCENE_RENDER_PADDING}.`)
  }
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom > MAX_SCENE_RENDER_ZOOM) {
    throw new RangeError(`Camera framing zoom must be > 0 and <= ${MAX_SCENE_RENDER_ZOOM}.`)
  }
  if (!Number.isInteger(input.width) || input.width < 1
    || !Number.isInteger(input.height) || input.height < 1) {
    throw new RangeError('Orthographic framing width/height must be positive integers.')
  }
  const sizeX = bounds.max.x - bounds.min.x
  const sizeY = bounds.max.y - bounds.min.y
  const sizeZ = bounds.max.z - bounds.min.z
  const diagonal = Math.hypot(sizeX, sizeY, sizeZ)
  const rawRadius = diagonal > 0 ? diagonal / 2 : 0.5
  const radius = rawRadius * (1 + padding)
  const center: [number, number, number] = [
    (bounds.min.x + bounds.max.x) / 2,
    (bounds.min.y + bounds.max.y) / 2,
    (bounds.min.z + bounds.max.z) / 2,
  ]
  const box = new Box3(
    new Vector3(bounds.min.x, bounds.min.y, bounds.min.z),
    new Vector3(bounds.max.x, bounds.max.y, bounds.max.z),
  )
  const plan = planTurntableFraming({
    bounds: box,
    tiltDegrees,
    // Turntable angles are model headings; editor yaw is their negation.
    anglesDegrees: [-yawDegrees],
    cellWidth: input.width,
    cellHeight: input.height,
    pixelsPerUnitScale: zoom / (1 + padding),
  })
  const position: [number, number, number] = [
    plan.cameraPosition.x, plan.cameraPosition.y, plan.cameraPosition.z,
  ]
  return {
    projection: 'orthographic',
    center,
    position,
    distance: plan.cameraPosition.distanceTo(plan.focus),
    near: plan.near,
    far: plan.far,
    radius,
    rawRadius,
    yawDegrees,
    tiltDegrees,
    padding,
    zoom,
    aspect,
    frustumWidth: plan.halfWidth * 2,
    frustumHeight: plan.halfHeight * 2,
    orthoScale: plan.pixelsPerUnit,
    pixelsPerUnit: plan.pixelsPerUnit,
    projectedWidth: plan.projected.width,
    projectedHeight: plan.projected.height,
  }
}

export type SceneRenderFailureCode =
  | 'invalid-arguments'
  | 'stale-revision'
  | 'empty-scene'
  | 'unknown-part'
  | 'unknown-group'
  | 'unknown-camera'
  | 'camera-missing'
  | 'camera-changed'
  | 'unknown-node'
  | 'render-failed'
  | 'scene-too-large'
  | 'cancelled'

/** Fully normalized render request pinned to one committed revision. */
export interface SceneRenderRequest {
  baseRevision: number
  width: number
  height: number
  /** Opt-in compact raster; preserves aspect ratio and caps the long edge at 320px. */
  thumbnail?: boolean
  /** Render heading: world +Y scene rotation (0 = front). */
  yawDegrees: number
  tiltDegrees: number
  /** Fit padding fraction per side; default 0 (legacy tight fit). */
  padding?: number
  /** Distance divisor; default 1 (legacy). */
  zoom?: number
  /** Named preset the angles were resolved from, when supplied. */
  view?: SceneRenderViewName
  /** Parts whose posed union bounds the framing fits; omitted = whole scene. */
  targetPartIds?: string[]
  /** Groups whose descendant parts join the framing union. */
  targetGroupIds?: string[]
  /**
   * Committed clip to sample. With `clipId`, `frame` is required and must be
   * within the clip end frame. `frame` without `clipId` samples every clip
   * at that frame (per-clip sampler clamping). Omitting both = rest pose.
   */
  clipId?: string
  /** Exact frame to sample. */
  frame?: number
  /** Requested projection fit; absent = legacy perspective framing. */
  projection?: SceneRenderProjection
  /** Explicit vertical FOV (perspective only); absent = default 45. */
  fovDegrees?: number
  /**
   * Explicit camera mode: `'physical'` renders a real perspective camera
   * (aspect-safe fit, effective FOV above) instead of the legacy
   * orthographic raster. Absent = legacy behavior. Incompatible with
   * `projection: 'orthographic'`. In physical mode an explicit
   * `yawDegrees` is editor-camera yaw (converted to the render heading
   * once at parse, R03); in legacy mode it stays a render heading.
   */
  cameraMode?: SceneRenderCameraMode
  /**
   * Solid background or transparency (R09): an opaque RGB clear color
   * `[r, g, b]` (integers 0-255, alpha 255) or `'transparent'` (the
   * legacy clear). Absent = legacy transparent, byte-identical.
   */
  background?: SceneRenderBackground
  /**
   * PS1-style ordered dither lighting (R10): omitted keeps the legacy
   * default (`true`); `false` renders flat-lit matte materials with no
   * dither grain. Routed through the existing dithered-lighting path.
   */
  ditheredLighting?: boolean
  /**
   * Antialiasing (R10): omitted keeps the legacy default (`true` at
   * renderer construction). The result reports the effective setting
   * the renderer actually provides; unsupported requests report
   * `false` instead of claiming antialiasing.
   */
  antialias?: boolean
  /**
   * Low-poly edge outlines (R11): when true, a bounded crease/boundary
   * line overlay from mesh face-loop edges is drawn over the render.
   * Omitted/false keeps the legacy raster byte-identical.
   */
  outline?: boolean
  /**
   * Visible-pixel counting (V09): explicit part/group ids (1-16) whose
   * visible pixels are counted on a flat ID render against the entire
   * visible depth buffer (unselected geometry still occludes). Sample
   * size is capped at 256 on the longest side and reported. Absent =
   * no ID render (legacy result shape unchanged).
   */
  visiblePixelTargets?: string[]
  /**
   * Binary ID masks (baseline capture): when true the native ID pass also
   * returns bit-packed scene, visible and isolated silhouette masks for
   * each requested target (or the scene mask alone when no targets are
   * supplied). Mask bits are row-major, MSB-first, base64-encoded.
   * Incompatible with contact sheets (`views`/`frames`).
   */
  visiblePixelMasks?: boolean
  /**
   * Stored baseline camera (compact `review_model` compareTo): reuse exact
   * column-major view/projection matrices, pivot and rotation without any
   * auto-fit. Mutually exclusive with fit and camera selectors. Optional
   * `tolerateMissingTargets` skips deleted visiblePixelTargets ids and
   * reports them in `missingVisiblePixelTargets` instead of failing.
   */
  storedCamera?: SceneRenderStoredCameraRequest
  /**
   * Explicit fixed camera (R04): absolute pose + lens, fixed across
   * frames (clip samples never recenter it). Mutually exclusive with
   * `cameraMode`, `view`, explicit angles, fit targets, `padding`,
   * `zoom`, and the top-level `projection`/`fovDegrees` fit controls.
   */
  camera?: SceneRenderFixedCameraRequest
  /**
   * Named saved camera to render through (R07): resolved from the
   * document's saved cameras and rendered exactly like an explicit
   * fixed camera. Unknown ids fail `unknown-camera`. Incompatible with
   * every fit control (cameraMode, camera, view, angles, targets,
   * padding, zoom, top-level projection/fovDegrees).
   */
  cameraId?: string
  /**
   * Hard-cut sequence shot source (FL8.19): `{kind:'sequence'}` resolves the
   * clip's last camera cut at or before the sampled frame for single renders
   * and frame sheets. Requires `clipId` and `frame`; incompatible with fit
   * controls, saved-camera selectors, contact-sheet views/frames and stored
   * baselines. Explicit `cameraId`/`animated` overrides ignore cuts.
   */
  source?: ShotSource
  /**
   * Preview batch (V06, extended by 4m0.7/4m0.8/4m0.9): a normal edit
   * envelope pinned to the render revision, validated and planned on a
   * discarded working copy for this render only. Transform, additive, paint,
   * clip-key, delete-part, delete-group, reparent-node, simplify-parts and
   * bulk-edit-parts commands plan synchronously through the canonical planner
   * and impact helpers as commit (including key and texture ownership,
   * previewRevision pins, skipped-part/material/lock refusals and
   * linked-instance guards); async `weld-parts` runs the shared cancellable
   * Weld worker pipeline as a disposable candidate and includes its verified
   * geometry/winding/paint result fingerprint in the previewDigest. Anything
   * else rejects by command index before rendering or worker dispatch. The
   * committed document, revision, history, selection, playhead and dirty
   * state are untouched. Stored raw here; the live API validates and
   * evaluates it.
   */
  previewBatch?: unknown
  /**
   * Ready normal-bake candidate to render instead of the committed
   * document (8ya.2): the live API resolves the candidate id through the
   * shared bake registry and renders its document (maps applied,
   * committed document untouched). Incompatible with `previewBatch`.
   * Unknown/invalidated candidates fail `invalid-arguments`.
   */
  bakeCandidateId?: string
  /**
   * Parts hidden for this candidate comparison render only (8ya.2):
   * the proposed-removal set in the editor preview. Requires
   * `bakeCandidateId`; never mutates the committed document.
   */
  hidePartIds?: string[]
  /**
   * Proposed eligible removals to hide for this candidate comparison
   * render (8ya.3): alias of the hide set for the after-removal view.
   * The live API hides only parts the candidate reports eligible for
   * removal and unions this with `hidePartIds`. Requires
   * `bakeCandidateId`; never mutates the committed document.
   */
  removePartIds?: string[]
  /**
   * Directional light direction override for comparison renders
   * (8ya.2): replaces the authored directional direction (world space)
   * for this render only, so before/after can swap under two lights.
   */
  lightDirection?: Vec3
  /**
   * Isolate subjects (V05): when supplied (physical rendering only —
   * `cameraMode: 'physical'` or an explicit/saved camera), only these
   * nodes' parts are drawn; framing is computed independently from the
   * fit targets exactly as without isolation. Unknown ids fail
   * `unknown-node`. Committed visibility state is untouched.
   */
  isolateNodeIds?: string[]
  /**
   * Contact sheet (V03): 1-9 ordered cells rendered row-major into one
   * PNG at the fixed request cell size (`width` x `height` per cell).
   * Each entry is exactly one named preset `view` or a saved `cameraId`.
   * `columns` selects the grid width (default ceil(sqrt(count))); the
   * composite may not exceed 1024 px per side. Mutually exclusive with
   * the top-level `view`, explicit angles, `camera` and `cameraId`.
   */
  views?: SceneRenderViewRequest[]
  /** Contact-sheet columns (V03); only accepted with `views`. */
  columns?: number
  /**
   * Frame-comparison sheet (V04): 1-9 clip frame numbers, one cell per
   * frame in row-major order at the fixed cell size, all under a single
   * locked camera (explicit/saved camera when supplied, otherwise a fit
   * over the union of the sampled poses). Alternative to `views`;
   * incompatible with `views` and the single-render `frame`. Sampled
   * through `clipId` when supplied, else every committed clip.
   */
  frames?: number[]
  /**
   * Output clock / GIF-plan controls (FL8.16): validated through the shared
   * `planGifExport` planner when `clipId` is supplied. They never change
   * sampled poses; the returned normalized `settings`, `timing` and
   * `coverage` mirror the dialog plan. Supplying any of these requires
   * `clipId`.
   */
  repeat?: boolean
  frameStep?: number
  fps?: number
  startFrame?: number
  endFrame?: number
  speed?: number
  direction?: GifDirection
  paletteBudget?: GifPaletteBudget
  dither?: boolean
  alphaPolicy?: GifAlphaPolicy
  /**
   * Resolve a saved `cameraId` through the shared shot resolver using the
   * selected clip's camera lane at `frame` (FL8.17). Requires `cameraId`,
   * `clipId` and `frame`; incompatible with stored/fit/sheet cameras.
   */
  animated?: boolean
  /**
   * Targets whose frame-edge clipping is declared intentional (FL8.17):
   * 1-16 distinct ids that must be a subset of `visiblePixelTargets`.
   * Matching clipped compositions gain the `deliberate-crop` flag.
   */
  deliberateCropTargets?: string[]
  /**
   * Internal cell-only flag (FL8.16): resolve `cameraId` through the shared
   * shot resolver with the selected clip's camera lane at the cell frame.
   * Produced only by contact-sheet cell preparation; not accepted as a
   * top-level request field.
   */
  cameraAnimated?: boolean
}

/**
 * One contact-sheet cell request (V03, extended FL8.16): exactly one of
 * view/cameraId plus optional per-cell clip/frame sampling and camera-lane
 * animation (`animated` only with `cameraId` and requires clip + frame).
 */
export interface SceneRenderViewRequest {
  view?: SceneRenderViewName
  cameraId?: string
  /** Per-cell hard-cut sequence cell (FL8.19); requires clip + frame. */
  source?: ShotSource
  /** Per-cell committed clip override; requires `frame`. */
  clipId?: string
  /** Per-cell source frame (rest pose when omitted). */
  frame?: number
  /** Named camera animation lane flag (FL8.16); requires clip + frame. */
  animated?: boolean
}

/** Contact-sheet limits (V03): cells per sheet and composite side cap. */
export const MAX_CONTACT_SHEET_VIEWS = 9
export const MAX_CONTACT_SHEET_SIDE = 1024

/** Solid background: opaque RGB clear color or explicit transparency (R09). */
export type SceneRenderBackground =
  | readonly [number, number, number]
  | 'transparent'

/** Stored fixed camera inputs for baseline comparison renders (2uz.4). */
export interface SceneRenderStoredCameraRequest {
  viewMatrix: number[]
  projectionMatrix: number[]
  /** Pivot for the heading rotation and camera-relative composition. */
  pivot: Vec3
  /** Scene +Y rotation in degrees applied about the pivot (no auto-fit). */
  angleDegrees: number
  renderHeadingDegrees?: number
  rasterProjection?: 'orthographic' | 'perspective'
  framing?: Record<string, unknown>
  cameraId?: string
  expectedFixedCamera?: Record<string, unknown>
  tolerateMissingTargets?: boolean
}

/**
 * Bounded cinematic-tone inspection summary (R05 wiring): `null` when
 * no tone record is authored (legacy path). When a record is present,
 * `active` reports whether it resolves to the opt-in branch
 * (`enabled: false` → inactive, fields still shown at their resolved
 * defaults/bounds) and the remaining fields are the resolved tone
 * values — a fixed ten-field record, clamped by
 * `resolveCinematicTone`, so out-of-range authored values can never
 * widen the summary.
 */
export type SceneCinematicToneSummary = {
  /** True when the authored record resolves active (not disabled). */
  active: boolean
} & ResolvedCinematicTone

/**
 * Summarize one authored (persisted) cinematic tone record for
 * inspection, or `null` when absent. Pure and bounded: exactly the
 * resolved fields plus `active`.
 */
export function collectCinematicToneSummary(
  record: CinematicToneRecord | undefined,
): SceneCinematicToneSummary | null {
  if (record === undefined) return null
  const resolved: ResolvedCinematicTone | null = resolveCinematicTone(
    record as ViewportCinematicToneRecord,
  )
  // Disabled records still report their authored (clamped) bounds;
  // only the `active` flag distinguishes them from the live tone.
  const base = resolveCinematicTone({
    ...(record as ViewportCinematicToneRecord),
    enabled: true,
  })!
  const fields = cinematicToneSummary(base)!
  return {
    active: resolved !== null,
    ...(fields as unknown as ResolvedCinematicTone),
  }
}

/**
 * Bounded ordered-fog inspection summary (R06 wiring): `null` when no
 * fog record is authored (legacy path). When a record is present,
 * `active` reports whether it resolves to the opt-in branch
 * (`enabled: false` → inactive, fields still shown at their resolved
 * defaults/bounds) and the remaining fields are the resolved fog
 * values — a fixed record clamped by `resolveOrderedFog`, so
 * out-of-range authored values can never widen the summary. Baseline
 * `lightingChanged` comparisons flag fog edits automatically.
 */
export type SceneOrderedFogSummary = {
  /** True when the authored record resolves active (not disabled). */
  active: boolean
} & ResolvedOrderedFog

/**
 * Summarize one authored (persisted) ordered-fog record for
 * inspection, or `null` when absent. Pure and bounded: exactly the
 * resolved fields plus `active`.
 */
export function collectOrderedFogSummary(
  record: OrderedFogRecord | undefined,
): SceneOrderedFogSummary | null {
  if (record === undefined) return null
  const resolved: ResolvedOrderedFog | null = resolveOrderedFog(
    record as ViewportOrderedFogRecord,
  )
  // Disabled records still report their authored (clamped) bounds;
  // only the `active` flag distinguishes them from the live fog.
  const base = resolveOrderedFog({
    ...(record as ViewportOrderedFogRecord),
    enabled: true,
  })!
  const fields = orderedFogSummary(base)!
  return {
    active: resolved !== null,
    ...(fields as unknown as ResolvedOrderedFog),
  }
}

/**
 * Bounded local-fog inspection summary (R07 wiring): `null` when no
 * config is authored (legacy path). When a config is present the
 * summary is the resolved plan's `localFogSummary` (active, ≤4
 * volumes, report counts), or an inactive record with authored
 * bounds when the config resolves to no plan (disabled / no accepted
 * volume) — mirroring {@link collectOrderedFogSummary} so baseline
 * `lightingChanged` comparisons flag volume edits automatically.
 * Shaft volumes resolve only against evaluated lamps; callers pass
 * rest-evaluated locals (see `collectAppearanceLighting`).
 */
export type SceneLocalFogSummary = Readonly<Record<string, unknown>>

function restEvaluatedLocalLamps(
  document: ProjectDocument,
): ResolvedTypedLocalLight[] {
  try {
    const evaluated = evaluateLightRig(document, {})
    return [
      ...resolveTypedLights(evaluated.worldRecords, {
        legacyPointCount: evaluated.legacyPointCount,
      }).locals,
    ]
  } catch {
    return []
  }
}

/**
 * Summarize one authored (persisted) local-fog config for inspection,
 * or `null` when absent. Pure and bounded: exactly the resolved
 * plan summary plus `active` (false when present-but-inactive).
 */
export function collectLocalFogSummary(
  config: LocalFogVolumesConfig | undefined,
  lamps: readonly ResolvedTypedLocalLight[] = [],
): SceneLocalFogSummary | null {
  if (config === undefined) return null
  const viewportConfig = config as unknown as ViewportLocalFogVolumesConfig
  const { plan, report } = resolveLocalFogPlan(viewportConfig, lamps)
  const summary = localFogSummary(plan)
  if (summary !== null) return summary
  // Present but inactive: report the would-be resolved bounds (the
  // enabled-forced resolve) so edits still diff, flagged inactive.
  const forced = resolveLocalFogPlan(
    { ...viewportConfig, enabled: true },
    lamps,
  ).plan
  const forcedSummary = localFogSummary(forced)
  if (forcedSummary !== null) return { ...forcedSummary, active: false }
  return {
    active: false,
    volumeCount: 0,
    maxVolumes: MAX_LOCAL_FOG_VOLUMES,
    maxSamplesPerRay: 8,
    tier: viewportConfig.tier === 'analytic' ? 'analytic' : 'marched',
    levels: 4,
    orderedStrength: 0.9,
    volumes: [],
    report: {
      requestedCount: report.requestedCount,
      acceptedCount: 0,
      droppedCount: report.dropped.length,
      warnings: [...report.warnings],
      diagnostics: [...report.diagnostics],
    },
  }
}

/** Resolved seeded-particle summary shape (`seededParticlesSummary`), or null. */
export type SceneSeededParticlesSummary = NonNullable<
  ReturnType<typeof seededParticlesSummary>
>

/**
 * Summarize one authored (persisted) seeded-particle config for
 * inspection, or `null` when absent. Pure and bounded: exactly the
 * resolved plan summary; present-but-inactive configs report the
 * would-be resolved bounds flagged `active: false` (mirrors the
 * local-fog summary so baseline `lightingChanged` flags emitter edits).
 */
export function collectSeededParticlesSummary(
  config: SeededParticlesConfig | undefined,
): SceneSeededParticlesSummary | null {
  if (config === undefined) return null
  const viewportConfig = config as unknown as ViewportSeededParticlesConfig
  const { plan } = resolveSeededParticlePlan(viewportConfig)
  const summary = seededParticlesSummary(plan)
  if (summary !== null) return summary
  const forced = resolveSeededParticlePlan({
    ...viewportConfig,
    enabled: true,
  }).plan
  const forcedSummary = seededParticlesSummary(forced)
  if (forcedSummary !== null) return { ...forcedSummary, active: false }
  return {
    active: false,
    emitterCount: 0,
    maxLiveParticles: MAX_LIVE_SEEDED_PARTICLES,
    hardCap: MAX_LIVE_SEEDED_PARTICLES,
    analyticMaxLiveTotal: 0,
    levels: 4,
    orderedStrength: 0.9,
    emitters: [],
    report: {
      requestedCount: viewportConfig.emitters?.length ?? 0,
      acceptedCount: 0,
      droppedCount: 0,
      warnings: [],
      diagnostics: [],
    },
  }
}

/** Resolved contact-AO summary shape (`contactAOSummary`), or null. */
export type SceneContactAOSummary = NonNullable<
  ReturnType<typeof contactAOSummary>
>

/**
 * Summarize one authored (persisted) contact-AO record for inspection,
 * or `null` when absent. Pure and bounded: exactly the resolved plan
 * summary under the default capable-tier assumptions (authored
 * intent, like the fog summaries); the capture host's actual
 * depth-provider fallback is named by the live `DocumentScene`
 * diagnostics instead. Present-but-disabled records report the
 * would-be resolved bounds flagged `active: false` (mirrors the
 * seeded/local-fog summaries so baseline `lightingChanged` flags
 * contactAO edits).
 */
export function collectContactAOSummary(
  config: ViewportContactAORecord | undefined,
): SceneContactAOSummary | null {
  if (config === undefined) return null
  const { plan } = resolveContactAO(config)
  const summary = contactAOSummary(plan)
  if (summary !== null) return summary
  const forced = resolveContactAO({ ...config, enabled: true }).plan
  const forcedSummary = contactAOSummary(forced)
  if (forcedSummary !== null) return { ...forcedSummary, active: false }
  return null
}

/** Bounded R11 resolved art-profile diagnostics (3.28). */
export type SceneArtProfileSummary = Pick<
  ResolvedArtProfileDiagnostics,
  | 'profileId'
  | 'profileVersion'
  | 'legacy'
  | 'activeEffects'
  | 'fallbacks'
  | 'warnings'
  | 'diagnostics'
>

/** Effective lighting inputs reported with fixed-view appearance summaries. */
export interface SceneAppearanceLighting {
  background: 'transparent' | [number, number, number]
  ditheredLighting: boolean
  antialias: boolean
  outline: boolean
  glow: boolean
  grain: { cellPx: number; strength: number; bands: number } | null
  /** Resolved cinematic tone when authored (R05), else null (legacy). */
  cinematicTone: SceneCinematicToneSummary | null
  /** Resolved ordered fog when authored (R06), else null (legacy). */
  orderedFog: SceneOrderedFogSummary | null
  /** Resolved local fog volumes when authored (R07), else null (legacy). */
  localFog: SceneLocalFogSummary | null
  /** Resolved seeded particles when authored (R10, format 41), else null (legacy). */
  seededParticles: SceneSeededParticlesSummary | null
  /** Resolved contact AO when authored (R09, format 42), else null (legacy). */
  contactAO: SceneContactAOSummary | null
  /** R11 resolved art-profile diagnostics (3.28); legacy reports legacy: true. */
  artProfile: SceneArtProfileSummary
  directionSpace: 'world' | 'camera'
  ambient: { color: [number, number, number]; intensity: number } | null
  directional: {
    color: [number, number, number]
    intensity: number
    direction: Vec3
  } | null
  pointLights: Array<{
    id: string
    color: [number, number, number]
    position: Vec3
    intensity: number
    range: number
  }>
}

/** Fixed-view appearance summary over visible rendered pixels. */
export interface SceneAppearanceSummary {
  lighting: SceneAppearanceLighting
  scene: { visiblePixels: number; meanRgb: [number, number, number] | null }
  targets: Record<
    string,
    { visiblePixels: number; meanRgb: [number, number, number] | null }
  >
  caveats: string[]
}

/**
 * ID-mask composition evidence (lowpoly-modler-4m0.16): normalized occupied
 * bounds, edge margins, visible fraction and local silhouette-edge luminance
 * contrast derived from the same native ID-mask pass as `masks`. Measurements
 * are descriptive facts for one sampled frame, not an artistic score and not
 * evidence for unsampled poses.
 */
export interface SceneCompositionContrast {
  status: 'measured' | 'unmeasured'
  /** Documented local measure: mean absolute relative-luminance delta at silhouette edges. */
  measure: 'mean-absolute-relative-luminance-delta'
  /**
   * L = (0.2126*R + 0.7152*G + 0.0722*B) / 255 over RGBA frame samples; each
   * sample is one 4-neighbour transition from a visible silhouette pixel to a
   * non-silhouette pixel inside the frame at the reported sample resolution.
   */
  formula: 'mean |L(inside)-L(outside)| over 4-neighbour visible-silhouette to non-silhouette frame pairs'
  edgeSamples: number
  unknownBackgroundEdges: number
  meanAbsoluteDelta: number | null
  minAbsoluteDelta: number | null
  maxAbsoluteDelta: number | null
  reason?:
    | 'zero-silhouette'
    | 'no-visible-silhouette-edge'
    | 'unknown-background'
    | 'frame-unavailable'
}

export interface SceneCompositionTarget {
  /** Separate descriptive status for the sampled frame (no combined quality score). */
  status: 'measured' | 'clipped' | 'occluded' | 'unmeasurable'
  /** Normalized frame-edge bounds [0,1] spanning occupied silhouette pixels. */
  occupiedBounds: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    width: number
    height: number
  } | null
  /** Normalized distance from occupied silhouette bounds to each frame edge. */
  edgeMargins: {
    left: number
    right: number
    top: number
    bottom: number
    min: number
  } | null
  /** Visible pixels / isolated silhouette pixels at the sample size. */
  visibleFraction: number | null
  /** Visible pixels / total sample pixels. */
  visibleFrameFraction: number
  /** Silhouette pixels / total sample pixels. */
  occupiedFrameFraction: number
  silhouettePixels: number
  visiblePixels: number
  clipping: {
    clipped: boolean
    edges: Array<'left' | 'right' | 'top' | 'bottom'>
    /** True when the caller declared this target's edge clipping intentional. */
    deliberateCrop: boolean
  }
  /** Visible target pixels hidden by an alpha/masked non-target foreground part. */
  transparentForegroundPixels: number
  /** Separate flags: occluded, clipped, deliberate-crop, transparent, transparent-foreground, subpixel-mask, unknown-background, unmeasurable. */
  flags: string[]
  /** FNV-1a 64-bit lowercase hex over decoded mask bytes. */
  silhouetteMaskDigest: string | null
  visibleMaskDigest: string | null
  contrast: SceneCompositionContrast
}

export interface SceneCompositionEvidence {
  unit: 'normalized-frame'
  coordinateSystem: 'normalized 0..1 frame edges, origin top-left (x right, y down); occupiedBounds span [minPixel/width, (maxPixel+1)/width] at the sampled resolution'
  visibleFractionNote: 'visibleFraction is visiblePixels/silhouettePixels; occupiedFrameFraction is silhouettePixels/(sampleWidth*sampleHeight)'
  contrastNote: 'local luminance contrast is a descriptive per-frame measurement at silhouette edges; it is not a universal artistic score, transparent/unrendered background pixels yield unknown-background, and evidence covers only sampled frames and poses'
  sampleWidth: number
  sampleHeight: number
  targets: Record<string, SceneCompositionTarget>
  caveats: string[]
}

export interface SceneCompositionMatchContext {
  /** Camera matrices and framing matched between the two sampled frames. */
  cameraMatched: boolean
  /** Render resolution and ID-mask sample dimensions matched. */
  resolutionMatched: boolean
  /** Clip/frame pose matched (false skips deltas rather than guessing). */
  poseMatched: boolean
  /** Lighting inputs differ; contrast deltas are confounded. */
  lightingChanged: boolean
  /** Lighting inputs were unavailable for one side. */
  lightingUnmeasured: boolean
}

export interface SceneCompositionTargetComparison {
  status: 'compared' | 'partial' | 'skipped'
  reason?: string
  baseline: SceneCompositionTarget | null
  current: SceneCompositionTarget | null
  delta: {
    minEdgeMargin: number | null
    visibleFraction: number | null
    occupiedFrameFraction: number | null
    minX: number | null
    minY: number | null
    maxX: number | null
    maxY: number | null
  }
  contrast: {
    status: 'measured' | 'confounded-lighting' | 'lighting-unmeasured' | 'unmeasured'
    baselineMeanAbsoluteDelta: number | null
    currentMeanAbsoluteDelta: number | null
    delta: number | null
    caveat: string | null
  }
  /** Separate flags from both frames (current flags marked, lighting changes added). */
  flags: string[]
  caveats: string[]
}

export interface SceneCompositionComparison {
  status: 'compared' | 'partial' | 'skipped'
  reason?: string
  context: SceneCompositionMatchContext
  targets: Record<string, SceneCompositionTargetComparison>
  flags: string[]
  caveats: string[]
  /** Descriptive weak samples for this matched pair; no combined artistic score. */
  worstByMargin: Array<{ targetId: string; minEdgeMargin: number; flags: string[] }>
  worstByContrast: Array<{ targetId: string; meanAbsoluteDelta: number; flags: string[] }>
}

/** Explicit fixed-camera request fields (R04); lens rules in the parser. */
export interface SceneRenderFixedCameraRequest {
  position: Vec3
  target: Vec3
  /** Defaults to +Y; must not be parallel to the view direction. */
  up?: Vec3
  /** Defaults to 'orthographic' when `orthoHeight` is given, else 'perspective'. */
  projection?: SceneRenderProjection
  /** Perspective lens only: vertical FOV, finite and >0 and <180. */
  fovDegrees?: number
  /** Orthographic lens only: full frustum height in world units, finite and >0. */
  orthoHeight?: number
  /** Normalized framing shift in full frame widths/heights (FL8.4). */
  shift?: CameraFramingShift
  /** Manual near clip plane (paired with far): finite and 0 < near < far. */
  near?: number
  /** Manual far clip plane (paired with near): finite and > near. */
  far?: number
}

/** Effective explicit fixed camera actually used (R04 result metadata). */
export interface SceneRenderFixedCamera {
  mode: 'explicit'
  projection: SceneRenderProjection
  position: Vec3
  target: Vec3
  up: Vec3
  aspect: number
  distance: number
  near: number
  far: number
  fovDegrees: number | null
  orthoHeight: number | null
  /** Normalized framing shift actually applied (zero when unshifted). */
  shift: CameraFramingShift
  /** Present only when authored manual near/far planes were used. */
  manualDepth?: true
}

/** Measured geometry counts for one baseline scope (parts subset or scene). */
export interface SceneBaselineCounts {
  partCount: number
  groupCount: number
  faceCount: number
  paintableFaceCount: number
  clipCount: number
  materialCount: number
  vertexCount: number
  triangleCount: number
  mappedFaceCount: number
  normalMappedFaceCount: number
}

/** World-space mapped surface fractions at the sampled pose. */
export interface SceneBaselineSurface {
  unit: 'square-meters'
  measuredArea: number
  mappedArea: number
  mappedAreaFraction: number | null
  normalMappedArea: number
  normalMappedAreaFraction: number | null
  faceCount: number
  mappedFaceCount: number
  paintableFaceCount: number
  normalMappedFaceCount: number
  unmeasuredReason: string | null
}

export interface SceneBaselineTargetMetrics {
  kind: 'part' | 'group'
  memberPartIds: string[]
  counts: SceneBaselineCounts
  surface: SceneBaselineSurface
}

/** Native baseline measurements returned with ID masks (visiblePixelMasks). */
export interface SceneBaselineMetrics {
  scope: {
    targetIds: string[]
    counts: SceneBaselineCounts
    surface: SceneBaselineSurface
  }
  targets: Record<string, SceneBaselineTargetMetrics>
  scene: {
    counts: SceneBaselineCounts
    surface: SceneBaselineSurface
  }
}

/**
 * Per-command impact counts returned with a previewBatch render (4m0.8,
 * additive). One entry per `simplify-parts` or `bulk-edit-parts` command in
 * batch order, measured on the same discarded working document the planner
 * used (including the effects of earlier commands in the batch) through the
 * existing simplify-preview and bulk-edit-preview impact helpers:
 * - `simplify-parts` carries the simplify-preview totals
 *   (`beforeTriangles`, `afterTriangles`, `savedTriangles`,
 *   `simplifiableCount`, `skippedCount`, `unchangedCount`, and
 *   `skipReasonCounts` when present); a successful preview never contains a
 *   skipped part because skipped parts reject exactly like apply.
 * - `bulk-edit-parts` carries the bulk-edit-preview counts (`partCount`,
 *   `faceCount`, `mappedFaceCount`, `hiddenPartCount`, `lockedPartCount`);
 *   successful previews reject locked members and moving hidden members
 *   exactly like apply, while property edits may include hidden members.
 */
export type ScenePreviewCommandImpact =
  | ({
      /** Zero-based index into the previewBatch `commands` array. */
      commandIndex: number
      type: 'simplify-parts'
    } & SimplifyPreviewTotals)
  | {
      /** Zero-based index into the previewBatch `commands` array. */
      commandIndex: number
      type: 'bulk-edit-parts'
      /** Matched part count in document order. */
      partCount: number
      /** Faces carried by every matched part. */
      faceCount: number
      /** Matched faces with a texture mapping (recolor leaves these). */
      mappedFaceCount: number
      /** Matched hidden parts in host view state. */
      hiddenPartCount: number
      /** Matched locked parts in host view state. */
      lockedPartCount: number
    }

/** Effective animated named-camera resolution for one single-frame render (FL8.17). */
export interface SceneAnimatedCamera {
  mode: 'animated'
  cameraId: string
  clipId: string
  frame: number
  /** 'keys' for direct camera keys, 'rig' when a camera rig drove the sample (R2). */
  source: 'keys' | 'rig'
}

/**
 * Bounded seam summary derived from the shared shot seam semantics
 * (`planShotSeamReport`, FL8.14): advisory boundary evidence for one sampled
 * shot and output schedule only. Unsampled frames and automatic repairs are
 * never implied.
 */
export interface SceneSeamEvidence {
  available: boolean
  reason: string | null
  advisory: true
  seamKind: ShotSeamReport['seamKind']
  sourceId: string
  clipId: string
  repeat: boolean
  direction: GifDirection
  authoredStartFrame: number
  authoredBoundaryFrame: number
  scheduleSampleCount: number
  boundaryDisplayed: boolean
  boundaryOmitted: boolean
  tolerances: ShotSeamReport['tolerances']
  samples: Record<string, {
    role: string
    sourceFrame: number
    sampleId: string
    displayed: boolean
    sampleIndex: number | null
    cameraId: string | null
    projection: string
    projectedTarget: {
      state: string
      available: boolean
      insideFrame: boolean
      normalizedX: number | null
      normalizedY: number | null
      pixelX: number | null
      pixelY: number | null
    }
  } | null>
  startToBoundary: {
    eyeDistance: number
    targetDistance: number
    rotationDegrees: number
    lensChanged: boolean
    projectedTargetPixels: number | null
    projectedTargetUnavailableReason: string | null
  } | null
  displayedSeam: SceneSeamEvidence['startToBoundary']
  motion: {
    eyeVelocityJump: number | null
    angularVelocityJump: number | null
    targetVelocityJumpPixelsPerSecond: number | null
  } | null
  issues: Array<{
    code: string
    advisory: true
    detail: string
    measured: number | null
    tolerance: number | null
  }>
  issuesOmitted: number
  caveat: string
}

function summarizeShotSeamSample(sample: ShotSeamSample | null): SceneSeamEvidence['samples'][string] | null {
  if (sample === null) return null
  return {
    role: sample.role,
    sourceFrame: sample.sourceFrame,
    sampleId: sample.sampleId,
    displayed: sample.displayed,
    sampleIndex: sample.sampleIndex,
    cameraId: sample.cameraId,
    projection: sample.projection,
    projectedTarget: {
      state: sample.projectedTarget.state,
      available: sample.projectedTarget.available,
      insideFrame: sample.projectedTarget.insideFrame,
      normalizedX: sample.projectedTarget.normalizedX,
      normalizedY: sample.projectedTarget.normalizedY,
      pixelX: sample.projectedTarget.pixelX,
      pixelY: sample.projectedTarget.pixelY,
    },
  }
}

function summarizeShotSeamDelta(
  delta: ShotSeamReport['startToBoundary'],
): SceneSeamEvidence['startToBoundary'] {
  if (delta === null || delta === undefined) return null
  return {
    eyeDistance: delta.eyeDistance,
    targetDistance: delta.targetDistance,
    rotationDegrees: delta.rotationDegrees,
    lensChanged: delta.lens.changed,
    projectedTargetPixels: delta.projectedTarget.pixels,
    projectedTargetUnavailableReason: delta.projectedTarget.unavailableReason,
  }
}

function summarizeShotSeamReport(report: ShotSeamReport): SceneSeamEvidence {
  const MAX_ISSUES = 8
  const issues = report.issues.slice(0, MAX_ISSUES).map((issue) => ({
    code: issue.code,
    advisory: true as const,
    detail: issue.detail,
    measured: issue.measured,
    tolerance: issue.tolerance,
  }))
  return {
    available: report.available,
    reason: report.reason,
    advisory: true,
    seamKind: report.seamKind,
    sourceId: report.sourceId,
    clipId: report.clipId,
    repeat: report.repeat,
    direction: report.direction,
    authoredStartFrame: report.authoredStartFrame,
    authoredBoundaryFrame: report.authoredBoundaryFrame,
    scheduleSampleCount: report.scheduleSampleCount,
    boundaryDisplayed: report.boundaryDisplayed,
    boundaryOmitted: report.boundaryOmitted,
    tolerances: { ...report.tolerances },
    samples: {
      lastDisplayed: summarizeShotSeamSample(report.samples.lastDisplayed),
      boundary: summarizeShotSeamSample(report.samples.boundary),
      firstDisplayed: summarizeShotSeamSample(report.samples.firstDisplayed),
      authoredStart: summarizeShotSeamSample(report.samples.authoredStart),
      previousDisplayed: summarizeShotSeamSample(report.samples.previousDisplayed),
      secondDisplayed: summarizeShotSeamSample(report.samples.secondDisplayed),
    },
    startToBoundary: summarizeShotSeamDelta(report.startToBoundary),
    displayedSeam: summarizeShotSeamDelta(report.displayedSeam),
    motion: report.motion === null
      ? null
      : {
          eyeVelocityJump: report.motion.eyeVelocityJump,
          angularVelocityJump: report.motion.angularVelocityJump,
          targetVelocityJumpPixelsPerSecond:
            report.motion.targetVelocityJumpPixelsPerSecond,
        },
    issues,
    issuesOmitted: Math.max(0, report.issues.length - MAX_ISSUES),
    caveat:
      'Advisory seam/boundary evidence from shared shot seam semantics over the reported output schedule and sampled frames only; unsampled frames are never inferred and no automatic repair is applied.',
  }
}

/** Successful render result carried over the scene IPC and MCP boundary. */
export interface SceneRenderSuccess {
  ok: true
  revision: number
  width: number
  height: number
  /** Base64 PNG payload (stripped from MCP structuredContent by the sidecar). */
  png: string
  /**
   * Additive framing actually used: fit of the framing bounds (target
   * union or whole scene) at the sampled pose in the requested
   * projection (perspective helper by default). `yawDegrees` here is
   * editor-camera yaw (-render heading). Always present (additive).
   *
   * `framing.projection` names this requested fit only — it never
   * describes the PNG pixels (see `rasterProjection`). In particular the
   * legacy perspective fit's distance/FOV/near/far are a perspective
   * camera fit that the orthographic raster does not use; only an
   * orthographic request's framing is the raster's exact fit. (When the
   * internal perspective camera option is supplied, framing still
   * describes the requested fit, not the supplied camera.)
   */
  framing: CameraFraming | OrthographicCameraFraming
  /**
   * Actual projection of the PNG pixels (additive, R01). `'orthographic'`
   * for every legacy request: the raster comes from the turntable
   * renderer's one fixed orthographic camera, including legacy
   * perspective-fit and explicit-perspective requests. `'perspective'`
   * only when the internal camera option of `SceneRenderOptions` is
   * supplied (R14); the requested `projection` fit never changes this.
   */
  rasterProjection: TurntableRenderResult['rasterProjection']
  /**
   * Render heading actually used, in degrees (additive, R01): the world
   * +Y scene rotation passed to the turntable renderer (0 = front, the
   * request's `yawDegrees`). This is the negation of the editor-camera
   * yaw reported as `framing.yawDegrees` — the legacy heading convention.
   * Preset views are authored in editor yaw and converted by that
   * negation; explicit `yawDegrees` is a render heading in legacy mode
   * and editor yaw in physical mode (single conversion at parse, R03).
   */
  renderHeadingDegrees: number
  /**
   * Column-major view matrix of the camera actually used (R03, additive,
   * both modes). Legacy mode: the fixed tilt camera's matrix — the scene
   * heading rotation (`renderHeadingDegrees`) is applied separately by
   * the turntable pivot, so clip position is
   * `projectionMatrix * viewMatrix * pivotRotation(heading) * point`.
   * Physical mode: the orbiting camera's matrix with the pivot
   * unrotated, so `projectionMatrix * viewMatrix * point` is complete.
   */
  viewMatrix: number[]
  /** Column-major projection matrix of the camera actually used (R03, both modes). */
  projectionMatrix: number[]
  /**
   * Effective physical camera (R02, additive): present only when the
   * request supplied `cameraMode: 'physical'` and no internal camera
   * override was given. Absent on every legacy result.
   */
  camera?: SceneRenderPhysicalCamera
  /**
   * Effective explicit fixed camera (R04, additive): present only when
   * the request supplied `camera` (and no internal camera override did).
   */
  fixedCamera?: SceneRenderFixedCamera
  /** Animated saved-camera resolution metadata, when `animated:true` sampled the clip lane (FL8.17). */
  animatedCamera?: SceneAnimatedCamera
  /** Hard-cut sequence selection metadata for one sampled frame (FL8.19). */
  sequenceCamera?: {
    cameraId: string
    cutFrame: number
    animated: boolean
    /** Rig that drove the sample, when a camera rig owned it (R2). */
    rigId?: string
  }
  /** Bounded advisory seam evidence for a clip shot camera render (FL8.17). */
  seam?: SceneSeamEvidence
  /** Saved camera id resolved for this render (R07), when `cameraId` was supplied. */
  cameraId?: string
  /** Isolated node ids actually applied (V05), when `isolateNodeIds` was supplied. */
  isolatedNodeIds?: string[]
  /**
   * Preview digest (V08, additive; extended by 4m0.9): SHA-256 hex over
   * generation, base revision and the ordered validated preview commands
   * (label/result verbosity excluded), present only on previewBatch renders.
   * Binds deletion, replacement, hierarchy and additive candidates alike; for
   * batches containing `weld-parts` it also binds the verified worker result
   * fingerprint (reconstructed geometry, winding, transferred paint and baked
   * texture pixels), and commit recomputes it before publishing. Pass it as
   * `previewDigest` on apply_edits to commit exactly the reviewed batch; it
   * grants no authority beyond the ordinary commit checks.
   */
  previewDigest?: string
  /**
   * Preview impact counts (4m0.8, additive): present only on previewBatch
   * renders whose batch contains at least one `simplify-parts` or
   * `bulk-edit-parts` command. One entry per such command in batch order,
   * measured on the same discarded working copy before that command is
   * planned (so earlier commands are reflected) through the existing
   * simplify-preview and bulk-edit-preview impact helpers. A failing batch
   * returns no impacts and draws nothing.
   */
  previewImpacts?: ScenePreviewCommandImpact[]
  /**
   * Normal-bake candidate actually rendered (8ya.2, additive): present
   * only on candidate comparison renders, echoing the resolved
   * `bakeCandidateId` plus any hidden/light-override inputs.
   */
  bakeCandidateId?: string
  hiddenPartIds?: string[]
  removedPartIds?: string[]
  lightDirection?: Vec3
  /** Effective dithered lighting actually applied (R10; default true). */
  ditheredLighting: boolean
  /** Effective antialiasing the renderer actually provides (R10). */
  antialias: boolean
  /** Whether the edge-outline overlay was rendered (R11; default false). */
  outline: boolean
  /** Glow pass report (M10): requested/applied (+reason when unavailable). */
  glow?: { requested: boolean; applied: boolean; reason?: string }
  /**
   * Visible-pixel counts per requested target (V09, additive): present
   * only when `visiblePixelTargets` was supplied. Sample dimensions are
   * capped at 256 on the longest side; counts are vs the whole scene.
   */
  visiblePixels?: {
    sampleWidth: number
    sampleHeight: number
    counts: Record<string, number>
    silhouettes: Record<string, number>
    visibility: Record<
      string,
      {
        visiblePixels: number
        silhouettePixels: number
        visibilityRatio: number | null
        approximate: boolean
      }
    >
    caveats: string[]
    /** Bit-packed masks, present only when `visiblePixelMasks: true`. */
    masks?: {
      encoding: 'bits-base64'
      /** Whole visible scene coverage (owners != 0). */
      scene: string
      /** Visible pixels per requested target. */
      visible: Record<string, string>
      /** Isolated silhouette pixels per requested target. */
      silhouette: Record<string, string>
    }
    /** Normalized framing/contrast evidence, present only when `visiblePixelMasks: true`. */
    composition?: SceneCompositionEvidence
  }
  /**
   * Native baseline measurements (additive), present only when
   * `visiblePixelMasks: true`: resolved target membership, measured geometry
   * counts and mapped/normal-mapped world surface fractions at the sampled
   * pose for the requested targets and the whole scene.
   */
  baselineMetrics?: SceneBaselineMetrics
  /** Fixed-view appearance summary, present only when visiblePixelMasks is true. */
  appearance?: SceneAppearanceSummary
  /** Pivot actually used for the raster camera composition (additive). */
  rasterPivot?: Vec3
  /** Scene +Y rotation actually applied about rasterPivot (additive). */
  rasterAngleDegrees?: number
  /** Deleted visiblePixelTargets ids skipped under storedCamera.tolerateMissingTargets. */
  missingVisiblePixelTargets?: string[]
  /** Contact-sheet grid columns actually used (V03), when `views` was supplied. */
  columns?: number
  /**
   * Per-cell contact-sheet metadata in row-major order (V03): cell rect,
   * the entry that produced it, and that cell's own camera/framing
   * metadata. Top-level camera fields mirror the first cell.
   */
  cells?: SceneRenderContactCell[]
  /** Plan clip id when a validated shot plan was computed (FL8.16). */
  clipId?: string
  /** Effective cell/output gate rectangle in pixels (FL8.16). */
  gate?: { width: number; height: number }
  /** Composed sheet rectangle and grid (FL8.16). */
  sheet?: { width: number; height: number; columns: number; rows: number }
  /** Ordered source frame per cell, null for rest-pose cells (FL8.16). */
  sourceFrames?: Array<number | null>
  /** Output clock timing from the shared GIF planner (FL8.16). */
  timing?: SceneShotTiming
  /** Sheet-to-schedule coverage; never infers unsampled frames (FL8.16). */
  coverage?: SceneShotCoverage
  /** Normalized output settings suitable for the export dialog (FL8.16). */
  settings?: SceneShotNormalizedSettings
}

/** Shared format-neutral timing summary for one validated shot plan (FL8.16). */
export interface SceneShotTiming {
  sourceTicksPerSecond: number
  speedNumerator: number
  speedDenominator: number
  speed: number
  ticksPerSecond: number
  totalTicks: number
  /** Exact output duration before GIF centisecond quantization. */
  exactDurationSeconds: number
  /** Effective GIF duration after centisecond quantization. */
  durationSeconds: number
  totalDelayCs: number
  frameStep: number
  fps: number
  effectiveFps: number
  startFrame: number
  endFrame: number
  direction: GifDirection
  repeat: boolean
  sampleCount: number
  sampleFrames: number[]
  holdsTicks: number[]
  delaysCs: number[]
}

/** Normalized output/GIF settings suitable for the export dialog (FL8.16). */
export interface SceneShotNormalizedSettings {
  clipId: string
  width: number
  height: number
  background:
    | { kind: 'transparent' }
    | { kind: 'solid'; color: [number, number, number] }
  repeat: boolean
  frameStep: number
  fps: number
  effectiveFps: number
  startFrame: number
  endFrame: number
  speed: number
  direction: GifDirection
  paletteBudget: GifPaletteBudget
  paletteColors: number
  dither: boolean
  alphaPolicy: GifAlphaPolicy
  frameCount: number
  durationSeconds: number
  totalDelayCs: number
  filename: string
}

/**
 * Honest coverage of the output sample schedule by the sheet's source frames:
 * never claims anything about unsampled frames.
 */
export interface SceneShotCoverage {
  plannedSampleCount: number
  uniquePlannedFrameCount: number
  sampledCellCount: number
  matchedCellCount: number
  unmatchedCellIndices: number[]
  /** Cell indices sampled from a clip other than the top-level plan clip. */
  mismatchedClipCellIndices: number[]
  restCellIndices: number[]
  coveredUniqueFrames: number[]
  coveredSampleCount: number
  unsampledSampleCount: number
  unsampledUniqueFrames: number[]
  unsampledUniqueFramesTruncated: boolean
  complete: boolean
  caveat: string
}

/** One planned/sampled comparison-sheet cell with exact matrices (FL8.16). */
export interface SceneShotPlanCell extends Omit<SceneRenderContactCell, 'frame' | 'source'> {
  clipId?: string
  frame: number | null
  animated: boolean
  source:
    | { kind: 'view'; view: SceneRenderViewName }
    | { kind: 'camera'; cameraId: string; animated: boolean }
    | { kind: 'sequence'; cameraId: string; animated: boolean }
    | { kind: 'fit' }
  framing: CameraFraming | OrthographicCameraFraming
}

/** Plan metadata shared by render_scene sheets and the shot-plan query. */
export interface SceneShotPlanMetadata {
  clipId: string
  gate: { width: number; height: number }
  sheet: { width: number; height: number; columns: number; rows: number }
  sourceFrames: Array<number | null>
  timing: SceneShotTiming
  coverage: SceneShotCoverage
  settings: SceneShotNormalizedSettings
}

/** Per-cell metadata for one contact-sheet render (V03). */
export interface SceneRenderContactCell {
  index: number
  column: number
  row: number
  x: number
  y: number
  width: number
  height: number
  view?: SceneRenderViewName
  cameraId?: string
  /** Sampled clip id for this cell (FL8.16, additive). */
  clipId?: string
  /** Sampled clip frame (V04/FL8.16), present on frame-comparison and
   * frame-sampled view cells. */
  frame?: number | null
  /** True when a named camera resolved its clip camera lane (FL8.16). */
  animated?: boolean
  /** Per-cell shot source metadata for hard-cut sequence cells (FL8.19). */
  source?: { kind: 'sequence'; cameraId: string; animated?: boolean }
  framing: CameraFraming | OrthographicCameraFraming
  camera?: SceneRenderPhysicalCamera
  fixedCamera?: SceneRenderFixedCamera
  isolatedNodeIds?: string[]
  /** Typed property-lane consumption for this render (M03), when any lane applied or was left unconsumed. */
  propertyOverlay?: ScenePropertyOverlayReport
  renderHeadingDegrees: number
  rasterProjection: TurntableRenderResult['rasterProjection']
  viewMatrix: number[]
  projectionMatrix: number[]
}

export interface SceneRenderFailure {
  ok: false
  code: SceneRenderFailureCode
  message: string
}

export type SceneRenderResult = SceneRenderSuccess | SceneRenderFailure

/** Typed failure thrown by the rendering helper before it reaches the IPC. */
export class SceneRenderError extends Error {
  readonly code: SceneRenderFailureCode

  constructor(code: SceneRenderFailureCode, message: string) {
    super(message)
    this.name = 'SceneRenderError'
    this.code = code
  }
}

export interface SceneRenderOptions {
  /** Test seam passed through to the turntable renderer. */
  rendererFactory?: (
    canvas: HTMLCanvasElement,
  ) => import('three').WebGLRenderer
  /**
   * Internal perspective camera for the single pinned frame (R14),
   * passed through to the turntable renderer. Not a request field: no
   * DSL/MCP change. Omitted keeps the legacy orthographic raster.
   */
  camera?: TurntablePerspectiveCameraOptions
  /** Internal fixed orthographic camera override (R04), passed through when supplied. */
  fixedOrthographicCamera?: TurntableFixedOrthographicCameraOptions
  /**
   * Internal locked framing bounds (V04): when supplied, every cell fits
   * this one bounds box instead of its own sampled pose bounds, so a
   * frame-comparison sheet shares one fit. Not a request field.
   */
  lockedFramingBounds?: THREE.Box3
  /** Cancellation signal checked between cells/frames and before publish. */
  signal?: AbortSignal
  /** Internal: nested cell renders skip shot-plan metadata. */
  omitShotPlan?: boolean
}

const REQUEST_FIELDS = new Set([
  'baseRevision',
  'width',
  'height',
  'thumbnail',
  'yawDegrees',
  'tiltDegrees',
  'clipId',
  'frame',
  'view',
  'targetPartIds',
  'targetGroupIds',
  'padding',
  'zoom',
  'projection',
  'fovDegrees',
  'cameraMode',
  'camera',
  'cameraId',
  'source',
  'previewBatch',
  'bakeCandidateId',
  'hidePartIds',
  'removePartIds',
  'lightDirection',
  'isolateNodeIds',
  'views',
  'columns',
  'frames',
  'background',
  'ditheredLighting',
  'antialias',
  'outline',
  'visiblePixelTargets',
  'visiblePixelMasks',
  'storedCamera',
  'repeat',
  'frameStep',
  'fps',
  'startFrame',
  'endFrame',
  'speed',
  'direction',
  'paletteBudget',
  'dither',
  'alphaPolicy',
  'animated',
  'deliberateCropTargets',
])

const VIEW_NAMES = new Set<string>(Object.keys(SCENE_RENDER_VIEW_PRESETS))

/** Visible-pixel targets (V09): 1-16 distinct non-blank ids. */
export function requireVisiblePixelTargets(
  value: unknown,
): string[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.visiblePixelTargets must be an array of id strings.',
    )
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.visiblePixelTargets entries must be non-empty id strings.',
      )
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      ids.push(entry)
    }
  }
  if (ids.length < 1 || ids.length > 16) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.visiblePixelTargets must name between 1 and 16 targets.',
    )
  }
  return ids
}

const STORED_CAMERA_FIELDS = new Set([
  'viewMatrix',
  'projectionMatrix',
  'pivot',
  'angleDegrees',
  'renderHeadingDegrees',
  'rasterProjection',
  'framing',
  'cameraId',
  'expectedFixedCamera',
  'tolerateMissingTargets',
])

function requireFiniteMatrix(value: unknown, field: string): number[] {
  if (
    !Array.isArray(value)
    || value.length !== 16
    || !value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.storedCamera.${field} must be a 16-number finite matrix.`,
    )
  }
  return [...value] as number[]
}

function requireStoredCamera(value: unknown): SceneRenderStoredCameraRequest | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.storedCamera must be an object.',
    )
  }
  for (const key of Object.keys(value)) {
    if (!STORED_CAMERA_FIELDS.has(key)) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.storedCamera does not accept field "${key}".`,
      )
    }
  }
  const viewMatrix = requireFiniteMatrix(value.viewMatrix, 'viewMatrix')
  const projectionMatrix = requireFiniteMatrix(value.projectionMatrix, 'projectionMatrix')
  const pivot = value.pivot
  if (
    !isRecord(pivot)
    || typeof pivot.x !== 'number' || !Number.isFinite(pivot.x)
    || typeof pivot.y !== 'number' || !Number.isFinite(pivot.y)
    || typeof pivot.z !== 'number' || !Number.isFinite(pivot.z)
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.storedCamera.pivot must be a finite {x,y,z} vector.',
    )
  }
  if (
    typeof value.angleDegrees !== 'number'
    || !Number.isFinite(value.angleDegrees)
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.storedCamera.angleDegrees must be finite.',
    )
  }
  let renderHeadingDegrees: number | undefined
  if (value.renderHeadingDegrees !== undefined) {
    if (typeof value.renderHeadingDegrees !== 'number' || !Number.isFinite(value.renderHeadingDegrees)) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.renderHeadingDegrees must be finite.',
      )
    }
    renderHeadingDegrees = value.renderHeadingDegrees
  }
  let rasterProjection: 'orthographic' | 'perspective' | undefined
  if (value.rasterProjection !== undefined) {
    if (value.rasterProjection !== 'orthographic' && value.rasterProjection !== 'perspective') {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.rasterProjection must be perspective or orthographic.',
      )
    }
    rasterProjection = value.rasterProjection
  }
  let framing: Record<string, unknown> | undefined
  if (value.framing !== undefined) {
    if (!isRecord(value.framing)) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.framing must be an object.',
      )
    }
    framing = value.framing
  }
  let cameraId: string | undefined
  if (value.cameraId !== undefined) {
    if (typeof value.cameraId !== 'string' || value.cameraId.trim().length === 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.cameraId must be a non-empty string.',
      )
    }
    cameraId = value.cameraId
  }
  let expectedFixedCamera: Record<string, unknown> | undefined
  if (value.expectedFixedCamera !== undefined) {
    if (!isRecord(value.expectedFixedCamera)) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.expectedFixedCamera must be an object.',
      )
    }
    expectedFixedCamera = value.expectedFixedCamera
  }
  let tolerateMissingTargets: boolean | undefined
  if (value.tolerateMissingTargets !== undefined) {
    if (typeof value.tolerateMissingTargets !== 'boolean') {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.storedCamera.tolerateMissingTargets must be a boolean.',
      )
    }
    tolerateMissingTargets = value.tolerateMissingTargets
  }
  return {
    viewMatrix,
    projectionMatrix,
    pivot: { x: pivot.x as number, y: pivot.y as number, z: pivot.z as number },
    angleDegrees: value.angleDegrees,
    ...(renderHeadingDegrees === undefined ? {} : { renderHeadingDegrees }),
    ...(rasterProjection === undefined ? {} : { rasterProjection }),
    ...(framing === undefined ? {} : { framing }),
    ...(cameraId === undefined ? {} : { cameraId }),
    ...(expectedFixedCamera === undefined ? {} : { expectedFixedCamera }),
    ...(tolerateMissingTargets === undefined ? {} : { tolerateMissingTargets }),
  }
}

function vec3EqualApprox(a: unknown, b: unknown, tolerance = 1e-6): boolean {
  if (!isRecord(a) || !isRecord(b)) return false
  return (['x', 'y', 'z'] as const).every((axis) => {
    const av = a[axis]
    const bv = b[axis]
    return typeof av === 'number' && typeof bv === 'number'
      && Number.isFinite(av) && Number.isFinite(bv)
      && Math.abs(av - bv) <= tolerance
  })
}

function namedCameraMatchesStoredCamera(
  record: {
    position: Vec3
    target: Vec3
    up?: Vec3
    projection?: string
    fovDegrees?: number
    orthoHeight?: number
    shift?: CameraFramingShift
    near?: number
    far?: number
  },
  expected: Record<string, unknown>,
): boolean {
  if (isRecord(expected.position) && !vec3EqualApprox(record.position, expected.position)) {
    return false
  }
  if (isRecord(expected.target) && !vec3EqualApprox(record.target, expected.target)) {
    return false
  }
  const currentUp = record.up ?? { x: 0, y: 1, z: 0 }
  if (isRecord(expected.up) && !vec3EqualApprox(currentUp, expected.up)) {
    return false
  }
  const currentProjection = record.projection
    ?? (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  if (typeof expected.projection === 'string' && currentProjection !== expected.projection) {
    return false
  }
  if (expected.projection === 'orthographic'
    && typeof record.orthoHeight === 'number'
    && typeof expected.orthoHeight === 'number'
    && Math.abs(record.orthoHeight - expected.orthoHeight) > 1e-6) {
    return false
  }
  if (expected.projection === 'perspective'
    && typeof record.fovDegrees === 'number'
    && typeof expected.fovDegrees === 'number'
    && Math.abs(record.fovDegrees - expected.fovDegrees) > 1e-6) {
    return false
  }
  if (isRecord(expected.shift)) {
    const currentShift = record.shift ?? { x: 0, y: 0 }
    if (
      typeof expected.shift.x === 'number'
      && typeof expected.shift.y === 'number'
      && (Math.abs(currentShift.x - expected.shift.x) > 1e-6
        || Math.abs(currentShift.y - expected.shift.y) > 1e-6)
    ) {
      return false
    }
  }
  if (expected.manualDepth === true) {
    if (
      typeof record.near !== 'number'
      || typeof record.far !== 'number'
      || (typeof expected.near === 'number'
        && Math.abs(record.near - expected.near) > 1e-6)
      || (typeof expected.far === 'number'
        && Math.abs(record.far - expected.far) > 1e-6)
    ) {
      return false
    }
  } else if (record.near !== undefined || record.far !== undefined) {
    return false
  }
  return true
}

export function collectAppearanceLighting(
  document: ProjectDocument,
  effective: {
    background: SceneRenderBackground | undefined
    ditheredLighting: boolean
    antialias: boolean
    outline: boolean
    glow: boolean
  },
): SceneAppearanceLighting {
  const presentation = document.presentation
  const background = effective.background === undefined || effective.background === 'transparent'
    ? 'transparent' as const
    : [effective.background[0], effective.background[1], effective.background[2]] as [number, number, number]
  return {
    background,
    ditheredLighting: effective.ditheredLighting,
    antialias: effective.antialias,
    outline: effective.outline,
    glow: effective.glow,
    grain: presentation?.grain === undefined
      ? null
      : {
          cellPx: presentation.grain.cellPx,
          strength: presentation.grain.strength,
          bands: presentation.grain.bands,
        },
    cinematicTone: collectCinematicToneSummary(presentation?.cinematicTone),
    orderedFog: collectOrderedFogSummary(presentation?.orderedFog),
    localFog:
      presentation?.localFogVolumes === undefined
        ? null
        : collectLocalFogSummary(
            presentation.localFogVolumes,
            restEvaluatedLocalLamps(document),
          ),
    seededParticles:
      presentation?.seededParticles === undefined
        ? null
        : collectSeededParticlesSummary(presentation.seededParticles),
    contactAO:
      presentation?.contactAO === undefined
        ? null
        : collectContactAOSummary(
            presentation.contactAO as unknown as ViewportContactAORecord,
          ),
    artProfile: (() => {
      const summary = summarizeArtProfile(document)
      return {
        profileId: summary.profileId,
        profileVersion: summary.profileVersion,
        legacy: summary.legacy,
        activeEffects: [...summary.activeEffects],
        fallbacks: summary.fallbacks.map((entry) => ({ ...entry })),
        warnings: [...summary.warnings],
        diagnostics: [...summary.diagnostics],
      }
    })(),
    directionSpace: presentation?.directionSpace === 'camera' ? 'camera' : 'world',
    ambient: presentation?.ambient === undefined
      ? null
      : {
          color: [
            presentation.ambient.color[0],
            presentation.ambient.color[1],
            presentation.ambient.color[2],
          ],
          intensity: presentation.ambient.intensity,
        },
    directional: presentation?.directional === undefined
      ? null
      : {
          color: [
            presentation.directional.color[0],
            presentation.directional.color[1],
            presentation.directional.color[2],
          ],
          intensity: presentation.directional.intensity,
          direction: { ...presentation.directional.direction },
        },
    pointLights: (presentation?.pointLights ?? []).map((light) => ({
      id: light.id,
      color: [light.color[0], light.color[1], light.color[2]],
      position: { ...light.position },
      intensity: light.intensity,
      range: light.range,
    })),
  }
}

function requireSequenceSourceValue(
  value: unknown,
  label: string,
): { readonly kind: 'sequence' } | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      `${label} must be an object {kind:"sequence"}.`,
    )
  }
  for (const key of Object.keys(value)) {
    if (key !== 'kind') {
      throw new SceneRenderError(
        'invalid-arguments',
        `${label} does not accept field "${key}".`,
      )
    }
  }
  if (value.kind !== 'sequence') {
    throw new SceneRenderError(
      'invalid-arguments',
      `${label}.kind must be "sequence"; explicit saved-camera shots use cameraId/animated.`,
    )
  }
  return { kind: 'sequence' }
}

/**
 * Validate contact-sheet views (V03, extended FL8.16/FL8.19): 1-9 entries,
 * each exactly one of a named preset `view`, a saved `cameraId` or a
 * `source: {kind:'sequence'}` hard-cut cell, optional per-cell
 * `clipId`/`frame` sampling and `animated` camera-lane flag. Unknown fields
 * reject by name.
 */
export function requireContactViews(
  value: unknown,
): SceneRenderViewRequest[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CONTACT_SHEET_VIEWS) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.views must name between 1 and ${MAX_CONTACT_SHEET_VIEWS} views.`,
    )
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.views[${index}] must be an object with view or cameraId.`,
      )
    }
    for (const key of Object.keys(entry)) {
      if (
        key !== 'view'
        && key !== 'cameraId'
        && key !== 'source'
        && key !== 'clipId'
        && key !== 'frame'
        && key !== 'animated'
      ) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}] does not accept field "${key}".`,
        )
      }
    }
    const hasView = entry.view !== undefined
    const hasCameraId = entry.cameraId !== undefined
    const hasSource = entry.source !== undefined
    if (Number(hasView) + Number(hasCameraId) + Number(hasSource) !== 1) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.views[${index}] must supply exactly one of view, cameraId or source.`,
      )
    }
    const source = requireSequenceSourceValue(
      entry.source,
      `render_scene.views[${index}].source`,
    )
    let clipId: string | undefined
    if (entry.clipId !== undefined) {
      if (typeof entry.clipId !== 'string' || entry.clipId.trim().length === 0) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].clipId must be a non-empty clip id.`,
        )
      }
      clipId = entry.clipId
    }
    let frame: number | undefined
    if (entry.frame !== undefined) {
      if (
        typeof entry.frame !== 'number'
        || !Number.isSafeInteger(entry.frame)
        || entry.frame < 0
      ) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].frame must be a non-negative JavaScript-safe integer.`,
        )
      }
      frame = entry.frame
    }
    if (clipId !== undefined && frame === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.views[${index}].clipId requires render_scene.views[${index}].frame.`,
      )
    }
    let animated: boolean | undefined
    if (entry.animated !== undefined) {
      if (typeof entry.animated !== 'boolean') {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].animated must be a boolean.`,
        )
      }
      if (hasView || hasSource) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].animated requires cameraId; preset views and sequences are static cells.`,
        )
      }
      if (entry.animated && frame === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].animated requires render_scene.views[${index}].frame.`,
        )
      }
      animated = entry.animated
    }
    if (hasView) {
      if (typeof entry.view !== 'string' || !VIEW_NAMES.has(entry.view)) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].view must be one of ${[...VIEW_NAMES].join(', ')}.`,
        )
      }
      return {
        view: entry.view as SceneRenderViewName,
        ...(clipId === undefined ? {} : { clipId }),
        ...(frame === undefined ? {} : { frame }),
      }
    }
    if (source !== undefined) {
      if (frame === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].source sequence requires render_scene.views[${index}].frame.`,
        )
      }
      return {
        source,
        ...(clipId === undefined ? {} : { clipId }),
        ...(frame === undefined ? {} : { frame }),
      }
    }
    if (typeof entry.cameraId !== 'string' || entry.cameraId.trim().length === 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.views[${index}].cameraId must be a non-empty string.`,
      )
    }
    return {
      cameraId: entry.cameraId,
      ...(clipId === undefined ? {} : { clipId }),
      ...(frame === undefined ? {} : { frame }),
      ...(animated === undefined ? {} : { animated }),
    }
  })
}

/** Default contact-sheet columns: ceil(sqrt(cell count)) (V03). */
export function defaultContactSheetColumns(viewCount: number): number {
  return Math.ceil(Math.sqrt(viewCount))
}

/**
 * Resolve and validate contact-sheet grid geometry (V03) before any
 * rendering: columns within the view count, composite within the side cap.
 */
export function contactSheetLayout(
  viewCount: number,
  columns: number | undefined,
  cellWidth: number,
  cellHeight: number,
): { columns: number; rows: number; width: number; height: number } {
  const resolved = columns ?? defaultContactSheetColumns(viewCount)
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > viewCount) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.columns must be an integer from 1 to ${viewCount} when views are supplied.`,
    )
  }
  const rows = Math.ceil(viewCount / resolved)
  const width = resolved * cellWidth
  const height = rows * cellHeight
  if (width > MAX_CONTACT_SHEET_SIDE || height > MAX_CONTACT_SHEET_SIDE) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.views composite ${width}x${height} exceeds the ${MAX_CONTACT_SHEET_SIDE}px per-side limit.`,
    )
  }
  return { columns: resolved, rows, width, height }
}

/**
 * Validate frame-comparison frames (V04): 1-9 non-negative safe-integer
 * clip frame numbers. Range against a named clip is checked at render
 * time by the shared pose sampler, before any cell renders.
 */
export function requireContactFrames(value: unknown): number[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CONTACT_SHEET_VIEWS) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.frames must name between 1 and ${MAX_CONTACT_SHEET_VIEWS} frames.`,
    )
  }
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frames entries must be non-negative safe-integer frame numbers.',
      )
    }
  }
  return [...value]
}

/** Validate an optional id list; entries are deduped preserving order. */
export function requireIdList(
  value: unknown,
  field: 'targetPartIds' | 'targetGroupIds' | 'isolateNodeIds' | 'hidePartIds' | 'removePartIds',
): string[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.${field} must be an array of id strings.`,
    )
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.${field} entries must be non-empty id strings.`,
      )
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      ids.push(entry)
    }
  }
  return ids
}

/**
 * Resolve target part/group ids to the union of part ids to frame. Unknown
 * parts/groups are distinct stable failures. Group targets include every
 * descendant part.
 */
export function resolveTargetPartIds(
  document: ProjectDocument,
  targetPartIds: readonly string[] = [],
  targetGroupIds: readonly string[] = [],
): string[] {
  const partIds = new Set<string>()
  for (const partId of targetPartIds) {
    if (!document.parts.some((part) => part.id === partId)) {
      throw new SceneRenderError(
        'unknown-part',
        `render_scene targetPartIds names unknown part "${partId}".`,
      )
    }
    partIds.add(partId)
  }
  for (const groupId of targetGroupIds) {
    if (!document.groups.some((group) => group.id === groupId)) {
      throw new SceneRenderError(
        'unknown-group',
        `render_scene targetGroupIds names unknown group "${groupId}".`,
      )
    }
    for (const partId of collectGroupPartIds(document, groupId)) {
      partIds.add(partId)
    }
  }
  return [...partIds]
}

/**
 * Posed world bounds over exactly `partIds` (null when none has geometry).
 * Reuses the turntable bounds walk with every non-target part hidden.
 */
export function posedBoundsForPartIds(
  document: ProjectDocument,
  partIds: ReadonlySet<string>,
  poseOverrides?: PoseOverrideMap,
): THREE.Box3 | null {
  const hidden = new Set<string>()
  for (const part of document.parts) {
    if (!partIds.has(part.id)) {
      hidden.add(part.id)
    }
  }
  return visiblePosedBounds(document, hidden, poseOverrides)
}

function requirePadding(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_SCENE_RENDER_PADDING
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_SCENE_RENDER_PADDING) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.padding must be a finite number from 0 to ${MAX_SCENE_RENDER_PADDING}.`,
    )
  }
  return value
}

function requireZoom(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_SCENE_RENDER_ZOOM
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_SCENE_RENDER_ZOOM) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.zoom must be a finite number > 0 and <= ${MAX_SCENE_RENDER_ZOOM}.`,
    )
  }
  return value
}

function requireCameraMode(value: unknown): SceneRenderCameraMode | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value !== 'physical') {
    throw new SceneRenderError(
      'invalid-arguments',
      "render_scene.cameraMode must be 'physical' when supplied.",
    )
  }
  return value
}

function requireRenderBoolean(
  value: unknown,
  field: 'ditheredLighting' | 'antialias' | 'outline' | 'visiblePixelMasks' | 'thumbnail',
): boolean | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.${field} must be a boolean.`,
    )
  }
  return value
}

function requireBackground(value: unknown): SceneRenderBackground | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value === 'transparent') {
    return 'transparent'
  }
  if (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every(
      (channel) =>
        typeof channel === 'number' &&
        Number.isSafeInteger(channel) &&
        channel >= 0 &&
        channel <= 255,
    )
  ) {
    return [value[0], value[1], value[2]] as const
  }
  throw new SceneRenderError(
    'invalid-arguments',
    "render_scene.background must be 'transparent' or an [r, g, b] array of integers 0-255.",
  )
}

function requireProjection(value: unknown): SceneRenderProjection | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value !== 'perspective' && value !== 'orthographic') {
    throw new SceneRenderError(
      'invalid-arguments',
      "render_scene.projection must be 'perspective' or 'orthographic'.",
    )
  }
  return value
}

function requireFovDegrees(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= SCENE_RENDER_MIN_FOV_DEGREES ||
    value >= SCENE_RENDER_MAX_FOV_DEGREES
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.fovDegrees must be a finite number > ${SCENE_RENDER_MIN_FOV_DEGREES} and < ${SCENE_RENDER_MAX_FOV_DEGREES}.`,
    )
  }
  return value
}

function requireView(value: unknown): SceneRenderViewName | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || !VIEW_NAMES.has(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.view must be one of ${[...VIEW_NAMES].join(', ')}.`,
    )
  }
  return value as SceneRenderViewName
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireDimension(
  value: unknown,
  field: 'width' | 'height',
  fallback: number,
): number {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.${field} must be an integer from ${MIN_SCENE_RENDER_DIMENSION} to ${MAX_SCENE_RENDER_DIMENSION}.`,
    )
  }
  if (
    value < MIN_SCENE_RENDER_DIMENSION ||
    value > MAX_SCENE_RENDER_DIMENSION
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.${field} must be an integer from ${MIN_SCENE_RENDER_DIMENSION} to ${MAX_SCENE_RENDER_DIMENSION}.`,
    )
  }
  return value
}

function requireAngle(
  value: unknown,
  field: 'yawDegrees' | 'tiltDegrees',
  fallback: number,
): number {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.${field} must be a finite number.`,
    )
  }
  return value
}

function requireClipId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId must be a non-empty clip id.',
    )
  }
  return value
}

function requireFrame(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.frame must be a non-negative JavaScript-safe integer.',
    )
  }
  return value
}

/**
 * Resolve pose overrides for a request. Named clip: frame required and must
 * be within the clip end frame. Frame alone: every committed clip is sampled
 * at that frame; the pure sampler clamps each track to its boundary poses,
 * so frames past a clip's end hold its final pose. Neither: rest pose.
 * Sampling never touches the document, revision, playhead or history.
 */
function clipPoseOverrides(
  document: ProjectDocument,
  request: SceneRenderRequest,
): PoseOverrideMap {
  const frame = request.frame
  if (request.clipId === undefined) {
    if (frame === undefined) {
      return new Map()
    }
    const poses = new Map<string, ReturnType<typeof layeredClipPoseOverrides> extends ReadonlyMap<string, infer P> ? P : never>()
    for (const clip of document.clips) {
      // M06: layered sampling (animationPose clipPoseOverrides) so renders
      // compose ordered layers exactly like workspace/export paths.
      for (const [nodeId, pose] of layeredClipPoseOverrides(document, clip, frame)) {
        poses.set(nodeId, pose)
      }
    }
    return poses
  }
  const clip = document.clips.find((candidate) => candidate.id === request.clipId)
  if (clip === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId does not name a committed clip.',
    )
  }
  if (frame === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId and render_scene.frame must be supplied together.',
    )
  }
  if (frame > clip.endFrame) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
    )
  }
  return layeredClipPoseOverrides(document, clip, frame)
}

/** What the shot renderer applied (or could not apply) from property lanes. */
export interface ScenePropertyOverlayReport {
  frame: number
  appliedCount: number
  hiddenNodeIds: string[]
  unsupported: Array<{
    targetKind: string
    targetId: string
    property: string
    overlayDestination: string
    reason: string
  }>
  /** Lanes using non-built-in registry properties, left unconsumed by this renderer. */
  unconsumedLaneCount: number
}

interface PropertyApplicationForRequest {
  document: ProjectDocument
  /** Part ids hidden by node `visible=false` lanes (group descendants expanded). */
  hiddenPartIds: Set<string>
  report: ScenePropertyOverlayReport | null
}

/**
 * Consume typed property lanes (M03) for one render request through the
 * same sampler the editor readback uses. Built-in registry lanes are
 * sampled here; lanes registered only by extensions (cinematic tone, light
 * rigs…) are counted as unconsumed instead of failing the render. R06
 * wiring: fog lanes resolve through the merged fog+cinematic registry and
 * are consumed by merging the sampled overlay onto the applied document's
 * presentation fog record (`mergeOrderedFogOverlay`), so the capture rig
 * resolves animated fog exactly like committed fog; every other
 * extension destination still falls through to `applyPropertyOverlay`'s
 * unsupported report. Frame-only requests merge every clip in document
 * order (later clips win per lane); named clips sample exactly that clip.
 * Material overlays rewrite fresh material records on a cloned document
 * so resolvers/render-keys see ordinary edits; node-hidden groups expand
 * to their descendant parts. The base document is never mutated.
 */
function propertyApplicationForRequest(
  document: ProjectDocument,
  request: SceneRenderRequest,
): PropertyApplicationForRequest {
  const frame = request.frame
  const identity = (): PropertyApplicationForRequest => ({
    document,
    hiddenPartIds: new Set<string>(),
    report: null,
  })
  if (frame === undefined) return identity()
  // R07+R10+R09 wiring: the merged contact-AO registry (built-ins +
  // fog + cinematic + local fog + seeded particles + contact AO)
  // threads vfx volume lanes, vfx emitter lanes, project tier lanes
  // and contact-AO project lanes through the same sampler;
  // evaluateClipLightRig-style light lanes stay unconsumed here
  // exactly as before. `targetExists` resolves any `vfx` id at the
  // lane layer (volume ids and emitter ids alike); unknown
  // volume/emitter ids are then ignored by their merges and
  // reported unsupported below, never silently dropped. Contact-AO
  // material lanes are harvested and reported unsupported (material
  // override feeding is deferred like the cinematic override — see
  // evidence 3.25), never silently dropped.
  const registry = MERGED_CONTACT_AO_PROPERTY_REGISTRY
  const sampleOptions = {
    registry,
    targetExists: (targetKind: string) => targetKind === 'vfx',
  } as const
  const builtinClip = (clip: ProjectDocument['clips'][number]) => {
    const lanes = (clip.propertyTracks ?? []).filter(
      (lane) =>
        propertyDescriptorFor(lane.targetKind, lane.property, registry) !==
        undefined,
    )
    return {
      clip: { ...clip, propertyTracks: lanes },
      unconsumed: (clip.propertyTracks ?? []).length - lanes.length,
    }
  }
  let overlay: SampledPropertyOverlay
  let unconsumedLaneCount = 0
  if (request.clipId !== undefined) {
    const clip = document.clips.find((c) => c.id === request.clipId)
    if (clip === undefined) return identity()
    const builtin = builtinClip(clip)
    unconsumedLaneCount = builtin.unconsumed
    // M06: clipPropertyOverlay composes ordered property layers over the
    // base overlay through the same registry/targetExists options.
    overlay = clipPropertyOverlay(document, builtin.clip, frame, sampleOptions)
  } else {
    const merged = new Map<string, SampledPropertyOverlay['values'][number]>()
    for (const clip of document.clips) {
      const builtin = builtinClip(clip)
      unconsumedLaneCount += builtin.unconsumed
      for (const entry of clipPropertyOverlay(
        document,
        builtin.clip,
        frame,
        sampleOptions,
      ).values) {
        merged.set(JSON.stringify([entry.targetKind, entry.targetId, entry.property]), entry)
      }
    }
    overlay = { frame, values: [...merged.values()] }
  }
  // R06 wiring: fog lanes are consumed here (merged onto the applied
  // document's presentation record below), never by the generic overlay
  // applier, whose destinations do not include fog.
  const fogProperties = new Set<string>(ORDERED_FOG_PROJECT_LANE_PROPERTIES)
  const fogValues = overlay.values.filter(
    (entry) =>
      entry.targetKind === 'project' && fogProperties.has(entry.property),
  )
  // R07 wiring: local-fog lanes split out the same way — project
  // tier lanes plus per-volume `vfx` lanes — and merge onto the
  // applied document's local-fog config below. Unknown volume ids
  // are ignored by the merge and reported unsupported (never
  // silently dropped), per `localFogUnknownVolumeIds`.
  const localFogProjectProperties = new Set<string>(
    LOCAL_FOG_PROJECT_LANE_PROPERTIES,
  )
  const localFogVolumeProperties = new Set<string>(
    LOCAL_FOG_VOLUME_LANE_PROPERTIES,
  )
  const isLocalFogValue = (entry: SampledPropertyOverlay['values'][number]) =>
    (entry.targetKind === 'project' &&
      localFogProjectProperties.has(entry.property)) ||
    (entry.targetKind === 'vfx' &&
      localFogVolumeProperties.has(entry.property))
  const localFogValues = overlay.values.filter(isLocalFogValue)
  // R10 wiring: seeded-particle lanes split out the same way — project
  // lanes plus per-emitter `vfx` lanes — and merge onto the applied
  // document's seeded-particle config below. Unknown emitter ids are
  // ignored by the merge and reported unsupported (never silently
  // dropped), per `seededParticleUnknownEmitterIds`.
  const seededProjectProperties = new Set<string>(
    SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES,
  )
  const seededEmitterProperties = new Set<string>(
    SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES,
  )
  const isSeededParticleValue = (entry: SampledPropertyOverlay['values'][number]) =>
    (entry.targetKind === 'project' &&
      seededProjectProperties.has(entry.property)) ||
    (entry.targetKind === 'vfx' &&
      seededEmitterProperties.has(entry.property))
  const seededParticleValues = overlay.values.filter(isSeededParticleValue)
  // R09 wiring: contact-AO project lanes merge onto the applied
  // presentation record below; per-material contact lanes count as applied
  // and feed DocumentScene.sync material overrides via lightSample.
  const contactAOProjectProperties = new Set<string>(
    CONTACT_AO_PROJECT_LANE_PROPERTIES,
  )
  const contactAOMaterialProperties = new Set<string>(
    CONTACT_AO_MATERIAL_LANE_PROPERTIES,
  )
  const isContactAOProjectValue = (entry: SampledPropertyOverlay['values'][number]) =>
    entry.targetKind === 'project' && contactAOProjectProperties.has(entry.property)
  const isContactAOMaterialValue = (entry: SampledPropertyOverlay['values'][number]) =>
    entry.targetKind === 'material' && contactAOMaterialProperties.has(entry.property)
  const contactAOValues = overlay.values.filter(isContactAOProjectValue)
  const contactAOMaterialValues = overlay.values.filter(isContactAOMaterialValue)
  const restValues = overlay.values.filter(
    (entry) =>
      (entry.targetKind !== 'project' || !fogProperties.has(entry.property)) &&
      !isLocalFogValue(entry) &&
      !isSeededParticleValue(entry) &&
      !isContactAOProjectValue(entry) &&
      !isContactAOMaterialValue(entry),
  )
  const applied = applyPropertyOverlay(document, { frame, values: restValues })
  let appliedDocument = applied.document
  let fogAppliedCount = 0
  if (fogValues.length > 0) {
    const mergedFog = mergeOrderedFogOverlay(
      appliedDocument.presentation?.orderedFog as
        | ViewportOrderedFogRecord
        | undefined,
      { frame, values: fogValues },
    )
    if (mergedFog !== null) {
      fogAppliedCount = fogValues.length
      appliedDocument = {
        ...appliedDocument,
        presentation: {
          ...appliedDocument.presentation,
          orderedFog: mergedFog as unknown as OrderedFogRecord,
        },
      }
    }
  }
  let localFogAppliedCount = 0
  const localFogUnsupported: ScenePropertyOverlayReport['unsupported'] = []
  if (localFogValues.length > 0) {
    const baseConfig = appliedDocument.presentation?.localFogVolumes as
      | ViewportLocalFogVolumesConfig
      | undefined
    const mergedLocalFog = mergeLocalFogOverlay(baseConfig, {
      frame,
      values: localFogValues,
    })
    if (mergedLocalFog !== null) {
      const unknownIds = new Set(
        localFogUnknownVolumeIds(baseConfig, { frame, values: localFogValues }),
      )
      for (const entry of localFogValues) {
        if (entry.targetKind === 'vfx' && unknownIds.has(entry.targetId)) {
          localFogUnsupported.push({
            targetKind: entry.targetKind,
            targetId: entry.targetId,
            property: entry.property,
            overlayDestination: entry.overlayDestination,
            reason: `unknown local fog volume "${entry.targetId}"`,
          })
        } else {
          localFogAppliedCount += 1
        }
      }
      appliedDocument = {
        ...appliedDocument,
        presentation: {
          ...appliedDocument.presentation,
          localFogVolumes: mergedLocalFog as unknown as LocalFogVolumesConfig,
        },
      }
    }
  }
  let seededParticleAppliedCount = 0
  const seededParticleUnsupported: ScenePropertyOverlayReport['unsupported'] = []
  if (seededParticleValues.length > 0) {
    const baseConfig = appliedDocument.presentation?.seededParticles as
      | ViewportSeededParticlesConfig
      | undefined
    const mergedSeeded = mergeSeededParticleOverlay(baseConfig, {
      frame,
      values: seededParticleValues,
    })
    if (mergedSeeded !== null) {
      const unknownIds = new Set(
        seededParticleUnknownEmitterIds(baseConfig, {
          frame,
          values: seededParticleValues,
        }),
      )
      for (const entry of seededParticleValues) {
        if (entry.targetKind === 'vfx' && unknownIds.has(entry.targetId)) {
          seededParticleUnsupported.push({
            targetKind: entry.targetKind,
            targetId: entry.targetId,
            property: entry.property,
            overlayDestination: entry.overlayDestination,
            reason: `unknown seeded particle emitter "${entry.targetId}"`,
          })
        } else {
          seededParticleAppliedCount += 1
        }
      }
      appliedDocument = {
        ...appliedDocument,
        presentation: {
          ...appliedDocument.presentation,
          seededParticles: mergedSeeded as unknown as SeededParticlesConfig,
        },
      }
    }
  }
  let contactAOAppliedCount = 0
  if (contactAOValues.length > 0) {
    const baseConfig = appliedDocument.presentation?.contactAO as
      | ViewportContactAORecord
      | undefined
    const mergedContactAO = mergeContactAOOverlay(baseConfig, {
      frame,
      values: contactAOValues,
    })
    if (mergedContactAO !== null) {
      contactAOAppliedCount = contactAOValues.length
      appliedDocument = {
        ...appliedDocument,
        presentation: {
          ...appliedDocument.presentation,
          contactAO: mergedContactAO as unknown as NonNullable<
            ProjectDocument['presentation']
          >['contactAO'],
        },
      }
    }
  }
  // R09 material-lane feeding: sampled material overrides are consumed by
  // DocumentScene.sync via lightSample.propertyOverlay, so they are applied
  // (never silently dropped) rather than reported unsupported.
  const contactAOMaterialAppliedCount = contactAOMaterialValues.length
  const hiddenPartIds = new Set<string>()
  const groupIds = new Set(document.groups.map((g) => g.id))
  for (const nodeId of applied.hiddenNodeIds) {
    if (groupIds.has(nodeId)) {
      for (const partId of collectGroupPartIds(document, nodeId)) hiddenPartIds.add(partId)
    } else {
      hiddenPartIds.add(nodeId)
    }
  }
  const report: ScenePropertyOverlayReport | null =
    overlay.values.length === 0 && unconsumedLaneCount === 0
      ? null
      : {
          frame,
          appliedCount:
            applied.applied.length +
            fogAppliedCount +
            localFogAppliedCount +
            seededParticleAppliedCount +
            contactAOAppliedCount +
            contactAOMaterialAppliedCount,
          hiddenNodeIds: [...applied.hiddenNodeIds],
          unsupported: [
            ...applied.unsupported.map((u) => ({ ...u })),
            ...localFogUnsupported,
            ...seededParticleUnsupported,
          ],
          unconsumedLaneCount,
        }
  return { document: appliedDocument, hiddenPartIds, report }
}

/**
 * Validate the outer `render_scene` arguments and fill documented defaults.
 * Unknown fields, a missing or unsafe revision, out-of-range sizes and
 * non-finite angles are rejected before the scene is read.
 */
const FIXED_CAMERA_FIELDS = new Set([
  'position',
  'target',
  'up',
  'projection',
  'fovDegrees',
  'orthoHeight',
  'shift',
  'near',
  'far',
])

function fixedCameraError(message: string): SceneRenderError {
  return new SceneRenderError('invalid-arguments', message)
}

function requireFixedCameraVec3(
  camera: Record<string, unknown>,
  field: 'position' | 'target' | 'up',
  required: boolean,
): Vec3 | undefined {
  const value = camera[field]
  if (value === undefined) {
    if (required) {
      throw fixedCameraError(`render_scene.camera.${field} is required.`)
    }
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw fixedCameraError(`render_scene.camera.${field} must be a {x,y,z} vector.`)
  }
  const vec = value as Record<string, unknown>
  for (const axis of ['x', 'y', 'z'] as const) {
    if (typeof vec[axis] !== 'number' || !Number.isFinite(vec[axis])) {
      throw fixedCameraError(`render_scene.camera.${field}.${axis} must be finite.`)
    }
  }
  return { x: vec.x as number, y: vec.y as number, z: vec.z as number }
}

/**
 * Validate an explicit fixed camera (R04), reporting the offending
 * `camera.*` field. Singular poses (position == target), parallel or
 * zero up vectors, and mixed lenses reject here.
 */
function requireFixedCamera(value: unknown): SceneRenderFixedCameraRequest | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw fixedCameraError('render_scene.camera must be an object.')
  }
  const camera = value as Record<string, unknown>
  for (const key of Object.keys(camera)) {
    if (!FIXED_CAMERA_FIELDS.has(key)) {
      throw fixedCameraError(`render_scene.camera.${key} is not an accepted field.`)
    }
  }
  const position = requireFixedCameraVec3(camera, 'position', true)!
  const target = requireFixedCameraVec3(camera, 'target', true)!
  const up = requireFixedCameraVec3(camera, 'up', false)
  const viewX = target.x - position.x
  const viewY = target.y - position.y
  const viewZ = target.z - position.z
  const distance = Math.hypot(viewX, viewY, viewZ)
  if (!(distance > 1e-12)) {
    throw fixedCameraError(
      'render_scene.camera.target must differ from render_scene.camera.position.',
    )
  }
  if (up !== undefined) {
    const upLength = Math.hypot(up.x, up.y, up.z)
    if (!(upLength > 1e-12)) {
      throw fixedCameraError('render_scene.camera.up must be nonzero.')
    }
    const crossX = (viewY / distance) * up.z - (viewZ / distance) * up.y
    const crossY = (viewZ / distance) * up.x - (viewX / distance) * up.z
    const crossZ = (viewX / distance) * up.y - (viewY / distance) * up.x
    if (Math.hypot(crossX, crossY, crossZ) / upLength <= 1e-9) {
      throw fixedCameraError(
        'render_scene.camera.up must not be parallel to the view direction.',
      )
    }
  }

  let projection: SceneRenderProjection | undefined
  if (camera.projection !== undefined) {
    if (camera.projection !== 'perspective' && camera.projection !== 'orthographic') {
      throw fixedCameraError(
        "render_scene.camera.projection must be 'perspective' or 'orthographic'.",
      )
    }
    projection = camera.projection
  }
  let fovDegrees: number | undefined
  if (camera.fovDegrees !== undefined) {
    if (
      typeof camera.fovDegrees !== 'number'
      || !Number.isFinite(camera.fovDegrees)
      || camera.fovDegrees <= 0
      || camera.fovDegrees >= 180
    ) {
      throw fixedCameraError(
        'render_scene.camera.fovDegrees must be finite and > 0 and < 180.',
      )
    }
    fovDegrees = camera.fovDegrees
  }
  let orthoHeight: number | undefined
  if (camera.orthoHeight !== undefined) {
    if (
      typeof camera.orthoHeight !== 'number'
      || !Number.isFinite(camera.orthoHeight)
      || camera.orthoHeight <= 0
    ) {
      throw fixedCameraError(
        'render_scene.camera.orthoHeight must be finite and > 0.',
      )
    }
    orthoHeight = camera.orthoHeight
  }
  if (fovDegrees !== undefined && orthoHeight !== undefined) {
    throw fixedCameraError(
      'render_scene.camera.fovDegrees is incompatible with render_scene.camera.orthoHeight; supply only the lens for the projection.',
    )
  }
  if (fovDegrees !== undefined && projection === 'orthographic') {
    throw fixedCameraError(
      'render_scene.camera.fovDegrees is incompatible with render_scene.camera.projection orthographic.',
    )
  }
  if (orthoHeight !== undefined && projection === 'perspective') {
    throw fixedCameraError(
      'render_scene.camera.orthoHeight is incompatible with render_scene.camera.projection perspective.',
    )
  }
  const resolvedProjection = projection
    ?? (orthoHeight !== undefined ? 'orthographic' : 'perspective')
  if (resolvedProjection === 'orthographic' && orthoHeight === undefined) {
    throw fixedCameraError(
      'render_scene.camera.orthoHeight is required for an orthographic fixed camera.',
    )
  }
  let shift: CameraFramingShift | undefined
  if (camera.shift !== undefined) {
    if (
      !isRecord(camera.shift)
      || !Number.isFinite(camera.shift.x)
      || !Number.isFinite(camera.shift.y)
      || Object.keys(camera.shift).some((key) => key !== 'x' && key !== 'y')
    ) {
      throw fixedCameraError(
        'render_scene.camera.shift must be a finite {x,y} normalized shift.',
      )
    }
    shift = {
      x: camera.shift.x as number,
      y: camera.shift.y as number,
    }
  }
  let near: number | undefined
  if (camera.near !== undefined) {
    if (
      typeof camera.near !== 'number'
      || !Number.isFinite(camera.near)
      || camera.near <= 0
    ) {
      throw fixedCameraError(
        'render_scene.camera.near must be finite and > 0.',
      )
    }
    near = camera.near
  }
  let far: number | undefined
  if (camera.far !== undefined) {
    if (
      typeof camera.far !== 'number'
      || !Number.isFinite(camera.far)
      || camera.far <= 0
    ) {
      throw fixedCameraError(
        'render_scene.camera.far must be finite and > 0.',
      )
    }
    far = camera.far
  }
  if ((near === undefined) !== (far === undefined)) {
    throw fixedCameraError(
      'render_scene.camera.near and render_scene.camera.far must be supplied together.',
    )
  }
  if (near !== undefined && far !== undefined && !(far > near)) {
    throw fixedCameraError(
      'render_scene.camera.far must be greater than render_scene.camera.near.',
    )
  }
  return {
    position,
    target,
    ...(up === undefined ? {} : { up }),
    ...(projection === undefined ? {} : { projection }),
    ...(fovDegrees === undefined ? {} : { fovDegrees }),
    ...(orthoHeight === undefined ? {} : { orthoHeight }),
    ...(shift === undefined ? {} : { shift }),
    ...(near === undefined ? {} : { near }),
    ...(far === undefined ? {} : { far }),
  }
}

export function parseSceneRenderRequest(value: unknown): SceneRenderRequest {
  if (!isRecord(value)) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene arguments must be an object.',
    )
  }
  for (const key of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(key)) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene does not accept field "${key}".`,
      )
    }
  }

  const baseRevision = value.baseRevision
  if (
    typeof baseRevision !== 'number' ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.baseRevision must be a non-negative JavaScript-safe integer.',
    )
  }

  const clipId = value.clipId === undefined ? undefined : requireClipId(value.clipId)
  const frame = value.frame === undefined ? undefined : requireFrame(value.frame)
  // A frames sheet (V04) or per-cell framed views sheet (FL8.16) supplies
  // frames per cell, so clipId may stand without a top-level frame there.
  if (
    clipId !== undefined
    && frame === undefined
    && value.frames === undefined
    && value.views === undefined
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId and render_scene.frame must be supplied together.',
    )
  }

  const cameraMode = requireCameraMode(value.cameraMode)
  const background = requireBackground(value.background)
  const ditheredLighting = requireRenderBoolean(value.ditheredLighting, 'ditheredLighting')
  const antialias = requireRenderBoolean(value.antialias, 'antialias')
  const outline = requireRenderBoolean(value.outline, 'outline')
  const visiblePixelTargets = requireVisiblePixelTargets(value.visiblePixelTargets)
  const visiblePixelMasks = value.visiblePixelMasks === undefined
    ? undefined
    : requireRenderBoolean(value.visiblePixelMasks, 'visiblePixelMasks')
  const storedCamera = requireStoredCamera(value.storedCamera)
  const view = requireView(value.view)
  const preset = view === undefined ? undefined : SCENE_RENDER_VIEW_PRESETS[view]
  // Precedence per axis: explicit angle > view preset > legacy default.
  // SINGLE yaw conversion point (R03): the resolved editor-camera yaw is
  // converted to the legacy render heading (its negation) exactly here.
  // Physical mode interprets an explicit yaw as editor yaw (same as
  // presets and `framing.yawDegrees`); legacy mode keeps accepting an
  // explicit yaw as a render heading verbatim. Presets are editor yaw in
  // both modes, so they convert identically either way.
  const explicitYaw = value.yawDegrees !== undefined
    ? requireAngle(value.yawDegrees, 'yawDegrees', DEFAULT_SCENE_RENDER_YAW_DEGREES)
    : undefined
  const editorYaw = explicitYaw ?? preset?.yawDegrees ?? DEFAULT_SCENE_RENDER_YAW_DEGREES
  const yawDegrees = cameraMode === 'physical' || explicitYaw === undefined
    ? (editorYaw === 0 ? 0 : -editorYaw)
    : explicitYaw
  const tiltDegrees = value.tiltDegrees !== undefined
    ? requireAngle(value.tiltDegrees, 'tiltDegrees', DEFAULT_SCENE_RENDER_TILT_DEGREES)
    : preset?.tiltDegrees ?? DEFAULT_SCENE_RENDER_TILT_DEGREES

  const targetPartIds = requireIdList(value.targetPartIds, 'targetPartIds')
  const targetGroupIds = requireIdList(value.targetGroupIds, 'targetGroupIds')
  if ((targetPartIds !== undefined || targetGroupIds !== undefined)
    && (targetPartIds?.length ?? 0) + (targetGroupIds?.length ?? 0) === 0) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene targetPartIds/targetGroupIds must name at least one target when supplied.',
    )
  }
  const isolateNodeIds = requireIdList(value.isolateNodeIds, 'isolateNodeIds')
  if (isolateNodeIds !== undefined && isolateNodeIds.length === 0) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.isolateNodeIds must name at least one node when supplied.',
    )
  }

  const projection = requireProjection(value.projection)
  const fovDegrees = requireFovDegrees(value.fovDegrees)
  if (projection === 'orthographic' && fovDegrees !== undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.fovDegrees is incompatible with projection orthographic.',
    )
  }
  if (cameraMode === 'physical' && projection === 'orthographic') {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.cameraMode physical is incompatible with projection orthographic.',
    )
  }
  const camera = requireFixedCamera(value.camera)
  if (camera !== undefined) {
    // Explicit fixed camera (R04) replaces every fit control: each
    // supplied fit field is rejected by name.
    const conflicts: Array<[boolean, string]> = [
      [cameraMode !== undefined, 'render_scene.cameraMode'],
      [view !== undefined, 'render_scene.view'],
      [value.yawDegrees !== undefined, 'render_scene.yawDegrees'],
      [value.tiltDegrees !== undefined, 'render_scene.tiltDegrees'],
      [targetPartIds !== undefined, 'render_scene.targetPartIds'],
      [targetGroupIds !== undefined, 'render_scene.targetGroupIds'],
      [value.padding !== undefined, 'render_scene.padding'],
      [value.zoom !== undefined, 'render_scene.zoom'],
      [projection !== undefined, 'render_scene.projection'],
      [fovDegrees !== undefined, 'render_scene.fovDegrees'],
    ]
    for (const [present, field] of conflicts) {
      if (present) {
        throw fixedCameraError(
          `render_scene.camera is incompatible with ${field}; choose fit or explicit camera.`,
        )
      }
    }
  }

  let cameraId: string | undefined
  if (value.cameraId !== undefined) {
    if (typeof value.cameraId !== 'string' || value.cameraId.trim().length === 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.cameraId must be a non-empty string.',
      )
    }
    cameraId = value.cameraId
    const idConflicts: Array<[boolean, string]> = [
      [cameraMode !== undefined, 'render_scene.cameraMode'],
      [camera !== undefined, 'render_scene.camera'],
      [view !== undefined, 'render_scene.view'],
      [value.yawDegrees !== undefined, 'render_scene.yawDegrees'],
      [value.tiltDegrees !== undefined, 'render_scene.tiltDegrees'],
      [targetPartIds !== undefined, 'render_scene.targetPartIds'],
      [targetGroupIds !== undefined, 'render_scene.targetGroupIds'],
      [value.padding !== undefined, 'render_scene.padding'],
      [value.zoom !== undefined, 'render_scene.zoom'],
      [projection !== undefined, 'render_scene.projection'],
      [fovDegrees !== undefined, 'render_scene.fovDegrees'],
    ]
    for (const [present, field] of idConflicts) {
      if (present) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.cameraId is incompatible with ${field}; choose fit, explicit camera, or a named camera.`,
        )
      }
    }
  }

  const source = requireSequenceSourceValue(value.source, 'render_scene.source')
  if (source !== undefined) {
    const sourceConflicts: Array<[boolean, string]> = [
      [cameraMode !== undefined, 'render_scene.cameraMode'],
      [camera !== undefined, 'render_scene.camera'],
      [cameraId !== undefined, 'render_scene.cameraId'],
      [view !== undefined, 'render_scene.view'],
      [value.yawDegrees !== undefined, 'render_scene.yawDegrees'],
      [value.tiltDegrees !== undefined, 'render_scene.tiltDegrees'],
      [targetPartIds !== undefined, 'render_scene.targetPartIds'],
      [targetGroupIds !== undefined, 'render_scene.targetGroupIds'],
      [value.padding !== undefined, 'render_scene.padding'],
      [value.zoom !== undefined, 'render_scene.zoom'],
      [projection !== undefined, 'render_scene.projection'],
      [fovDegrees !== undefined, 'render_scene.fovDegrees'],
      [storedCamera !== undefined, 'render_scene.storedCamera'],
      [value.views !== undefined, 'render_scene.views'],
      [value.animated !== undefined, 'render_scene.animated'],
    ]
    for (const [present, field] of sourceConflicts) {
      if (present) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.source sequence is incompatible with ${field}; choose sequence, a saved camera, or fit.`,
        )
      }
    }
    if (clipId === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.source sequence requires render_scene.clipId.',
      )
    }
    if (value.frames === undefined && frame === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.source sequence requires render_scene.frame (or a frames sheet).',
      )
    }
  }

  // Contact sheet (V03): per-cell view/cameraId replaces every top-level
  // camera control; fit controls apply to preset cells only, so they
  // reject when any saved-camera cell is present (mirroring cameraId).
  // Frame-comparison sheet (V04): frames are the alternative to views and
  // replace the single-render frame; shared camera controls (view/angles,
  // camera/cameraId, fit fields) define the one locked camera.
  const contactFrames = requireContactFrames(value.frames)
  let framesColumns: number | undefined
  if (contactFrames !== undefined) {
    if (value.views !== undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frames is incompatible with render_scene.views; choose views or frames for a contact sheet.',
      )
    }
    if (value.frame !== undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frames is incompatible with render_scene.frame; choose a single frame or a frames sheet.',
      )
    }
    if (visiblePixelTargets !== undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frames is incompatible with render_scene.visiblePixelTargets.',
      )
    }
    if (visiblePixelMasks === true) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frames is incompatible with render_scene.visiblePixelMasks.',
      )
    }
    framesColumns = value.columns === undefined
      ? defaultContactSheetColumns(contactFrames.length)
      : value.columns as number
    if (
      typeof framesColumns !== 'number'
      || !Number.isInteger(framesColumns)
      || framesColumns < 1
      || framesColumns > contactFrames.length
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.columns must be an integer from 1 to ${contactFrames.length} when frames are supplied.`,
      )
    }
  }

  const contactViews = requireContactViews(value.views)
  let contactColumns: number | undefined
  if (contactViews === undefined) {
    if (value.columns !== undefined && contactFrames === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.columns requires render_scene.views.',
      )
    }
  } else {
    contactColumns = value.columns === undefined
      ? defaultContactSheetColumns(contactViews.length)
      : value.columns as number
    if (
      typeof contactColumns !== 'number'
      || !Number.isInteger(contactColumns)
      || contactColumns < 1
      || contactColumns > contactViews.length
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.columns must be an integer from 1 to ${contactViews.length} when views are supplied.`,
      )
    }
    const sheetConflicts: Array<[boolean, string]> = [
      [view !== undefined, 'render_scene.view'],
      [value.yawDegrees !== undefined, 'render_scene.yawDegrees'],
      [value.tiltDegrees !== undefined, 'render_scene.tiltDegrees'],
      [camera !== undefined, 'render_scene.camera'],
      [cameraId !== undefined, 'render_scene.cameraId'],
      [visiblePixelTargets !== undefined, 'render_scene.visiblePixelTargets'],
      [visiblePixelMasks === true, 'render_scene.visiblePixelMasks'],
    ]
    for (const [present, field] of sheetConflicts) {
      if (present) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views is incompatible with ${field}; choose a single render or a contact sheet.`,
        )
      }
    }
    if (contactViews.some((entry) => entry.cameraId !== undefined || entry.source !== undefined)) {
      const cameraCellConflicts: Array<[boolean, string]> = [
        [cameraMode !== undefined, 'render_scene.cameraMode'],
        [targetPartIds !== undefined, 'render_scene.targetPartIds'],
        [targetGroupIds !== undefined, 'render_scene.targetGroupIds'],
        [value.padding !== undefined, 'render_scene.padding'],
        [value.zoom !== undefined, 'render_scene.zoom'],
        [projection !== undefined, 'render_scene.projection'],
        [fovDegrees !== undefined, 'render_scene.fovDegrees'],
      ]
      for (const [present, field] of cameraCellConflicts) {
        if (present) {
          throw new SceneRenderError(
            'invalid-arguments',
            `render_scene.views cameraId entries are incompatible with ${field}; choose fit views or saved cameras.`,
          )
        }
      }
      // Animated camera cells inherit the top-level clip when the cell omits
      // its own; require that clip explicitly rather than inventing one.
      contactViews.forEach((entry, index) => {
        if (
          (entry.animated === true || entry.source !== undefined)
          && entry.clipId === undefined
          && clipId === undefined
        ) {
          throw new SceneRenderError(
            'invalid-arguments',
            `render_scene.views[${index}]${entry.source !== undefined ? '.source sequence' : '.animated'} requires render_scene.clipId or render_scene.views[${index}].clipId.`,
          )
        }
      })
    }
    if (clipId !== undefined && frame === undefined) {
      contactViews.forEach((entry, index) => {
        if (entry.frame === undefined) {
          throw new SceneRenderError(
            'invalid-arguments',
            `render_scene.views[${index}].frame is required when render_scene.clipId is supplied without render_scene.frame.`,
          )
        }
      })
    }
  }

  // Output clock / GIF plan fields (FL8.16): validate shapes here and pin
  // them to a committed clip; the shared planner validates divisors, range
  // ordering, speed and delay representability before any allocation.
  const clockFields = [
    'repeat',
    'frameStep',
    'fps',
    'startFrame',
    'endFrame',
    'speed',
    'direction',
    'paletteBudget',
    'dither',
    'alphaPolicy',
  ] as const
  for (const field of clockFields) {
    if (value[field] !== undefined && clipId === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.${field} requires render_scene.clipId.`,
      )
    }
  }
  let repeat: boolean | undefined
  if (value.repeat !== undefined) {
    if (typeof value.repeat !== 'boolean') {
      throw new SceneRenderError('invalid-arguments', 'render_scene.repeat must be a boolean.')
    }
    repeat = value.repeat
  }
  let frameStep: number | undefined
  if (value.frameStep !== undefined) {
    if (
      typeof value.frameStep !== 'number'
      || !Number.isSafeInteger(value.frameStep)
      || value.frameStep < 1
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.frameStep must be a positive JavaScript-safe integer.',
      )
    }
    frameStep = value.frameStep
  }
  let fps: number | undefined
  if (value.fps !== undefined) {
    if (typeof value.fps !== 'number' || !Number.isFinite(value.fps) || value.fps <= 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.fps must be a finite positive number.',
      )
    }
    fps = value.fps
  }
  let startFrame: number | undefined
  if (value.startFrame !== undefined) {
    if (
      typeof value.startFrame !== 'number'
      || !Number.isSafeInteger(value.startFrame)
      || value.startFrame < 0
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.startFrame must be a non-negative JavaScript-safe integer.',
      )
    }
    startFrame = value.startFrame
  }
  let endFrame: number | undefined
  if (value.endFrame !== undefined) {
    if (
      typeof value.endFrame !== 'number'
      || !Number.isSafeInteger(value.endFrame)
      || value.endFrame <= 0
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.endFrame must be a positive JavaScript-safe integer.',
      )
    }
    endFrame = value.endFrame
  }
  let speed: number | undefined
  if (value.speed !== undefined) {
    if (typeof value.speed !== 'number' || !Number.isFinite(value.speed) || value.speed <= 0) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.speed must be a finite positive number.',
      )
    }
    speed = value.speed
  }
  let direction: GifDirection | undefined
  if (value.direction !== undefined) {
    if (
      value.direction !== 'forward'
      && value.direction !== 'reverse'
      && value.direction !== 'bounce'
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        "render_scene.direction must be 'forward', 'reverse' or 'bounce'.",
      )
    }
    direction = value.direction
  }
  let paletteBudget: GifPaletteBudget | undefined
  if (value.paletteBudget !== undefined) {
    if (value.paletteBudget !== 'low' && value.paletteBudget !== 'high') {
      throw new SceneRenderError(
        'invalid-arguments',
        "render_scene.paletteBudget must be 'low' or 'high'.",
      )
    }
    paletteBudget = value.paletteBudget
  }
  let dither: boolean | undefined
  if (value.dither !== undefined) {
    if (typeof value.dither !== 'boolean') {
      throw new SceneRenderError('invalid-arguments', 'render_scene.dither must be a boolean.')
    }
    dither = value.dither
  }
  let alphaPolicy: GifAlphaPolicy | undefined
  if (value.alphaPolicy !== undefined) {
    if (value.alphaPolicy !== 'binary' && value.alphaPolicy !== 'composite') {
      throw new SceneRenderError(
        'invalid-arguments',
        "render_scene.alphaPolicy must be 'binary' or 'composite'.",
      )
    }
    alphaPolicy = value.alphaPolicy
  }

  let animated: boolean | undefined
  if (value.animated !== undefined) {
    if (typeof value.animated !== 'boolean') {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.animated must be a boolean.',
      )
    }
    animated = value.animated
    if (animated) {
      if (cameraId === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.animated requires render_scene.cameraId.',
        )
      }
      if (clipId === undefined || frame === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.animated requires render_scene.clipId and render_scene.frame.',
        )
      }
      const animatedConflicts: Array<[boolean, string]> = [
        [storedCamera !== undefined, 'render_scene.storedCamera'],
        [contactViews !== undefined, 'render_scene.views'],
        [contactFrames !== undefined, 'render_scene.frames'],
        [camera !== undefined, 'render_scene.camera'],
      ]
      for (const [present, field] of animatedConflicts) {
        if (present) {
          throw new SceneRenderError(
            'invalid-arguments',
            `render_scene.animated is incompatible with ${field}.`,
          )
        }
      }
    }
  }

  let deliberateCropTargets: string[] | undefined
  if (value.deliberateCropTargets !== undefined) {
    if (!Array.isArray(value.deliberateCropTargets)
      || value.deliberateCropTargets.length < 1
      || value.deliberateCropTargets.length > 16) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.deliberateCropTargets must contain 1 to 16 distinct target ids.',
      )
    }
    const ids: string[] = []
    for (const entry of value.deliberateCropTargets) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.deliberateCropTargets entries must be non-empty id strings.',
        )
      }
      if (ids.includes(entry)) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.deliberateCropTargets must name distinct ids.',
        )
      }
      ids.push(entry)
    }
    if (visiblePixelTargets === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.deliberateCropTargets requires render_scene.visiblePixelTargets.',
      )
    }
    for (const id of ids) {
      if (!visiblePixelTargets.includes(id)) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.deliberateCropTargets id "${id}" is not in render_scene.visiblePixelTargets.`,
        )
      }
    }
    deliberateCropTargets = ids
  }
  if (storedCamera !== undefined) {
    const storedConflicts: Array<[boolean, string]> = [
      [animated === true, 'render_scene.animated'],
      [cameraMode !== undefined, 'render_scene.cameraMode'],
      [camera !== undefined, 'render_scene.camera'],
      [cameraId !== undefined, 'render_scene.cameraId'],
      [view !== undefined, 'render_scene.view'],
      [value.yawDegrees !== undefined, 'render_scene.yawDegrees'],
      [value.tiltDegrees !== undefined, 'render_scene.tiltDegrees'],
      [targetPartIds !== undefined, 'render_scene.targetPartIds'],
      [targetGroupIds !== undefined, 'render_scene.targetGroupIds'],
      [value.padding !== undefined, 'render_scene.padding'],
      [value.zoom !== undefined, 'render_scene.zoom'],
      [projection !== undefined, 'render_scene.projection'],
      [fovDegrees !== undefined, 'render_scene.fovDegrees'],
      [isolateNodeIds !== undefined, 'render_scene.isolateNodeIds'],
      [contactViews !== undefined, 'render_scene.views'],
      [contactFrames !== undefined, 'render_scene.frames'],
    ]
    for (const [present, field] of storedConflicts) {
      if (present) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.storedCamera is incompatible with ${field}; reuse stored fixed matrices without fit controls.`,
        )
      }
    }
  }

  if (
    isolateNodeIds !== undefined
    && cameraMode !== 'physical'
    && camera === undefined
    && cameraId === undefined
    && source === undefined
    && !(contactViews !== undefined
      && contactViews.every((entry) => entry.cameraId !== undefined || entry.source !== undefined))
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.isolateNodeIds requires physical rendering (cameraMode physical or an explicit/saved camera).',
    )
  }

  let previewBatch: unknown
  if (value.previewBatch !== undefined) {
    if (
      typeof value.previewBatch !== 'object'
      || value.previewBatch === null
      || Array.isArray(value.previewBatch)
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.previewBatch must be an edit batch object.',
      )
    }
    previewBatch = value.previewBatch
  }

  // Normal-bake candidate comparison (8ya.2): opaque candidate id plus
  // optional hidden parts and a world-space light override. The live
  // API resolves the candidate; this parser only bounds the shape.
  let bakeCandidateId: string | undefined
  if (value.bakeCandidateId !== undefined) {
    if (
      typeof value.bakeCandidateId !== 'string' ||
      value.bakeCandidateId.trim().length === 0 ||
      value.bakeCandidateId.length > 128
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.bakeCandidateId must be a non-empty id string.',
      )
    }
    bakeCandidateId = value.bakeCandidateId
  }
  const hidePartIds = requireIdList(value.hidePartIds, 'hidePartIds')
  if (hidePartIds !== undefined && hidePartIds.length > 1024) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.hidePartIds names too many parts (limit 1024).',
    )
  }
  if (hidePartIds !== undefined && bakeCandidateId === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.hidePartIds requires bakeCandidateId.',
    )
  }
  const removePartIds = requireIdList(value.removePartIds, 'removePartIds')
  if (removePartIds !== undefined && removePartIds.length > 1024) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.removePartIds names too many parts (limit 1024).',
    )
  }
  if (removePartIds !== undefined && bakeCandidateId === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.removePartIds requires bakeCandidateId.',
    )
  }
  if (bakeCandidateId !== undefined && previewBatch !== undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.bakeCandidateId is incompatible with previewBatch.',
    )
  }
  let lightDirection: Vec3 | undefined
  if (value.lightDirection !== undefined) {
    const raw = value.lightDirection as { x?: unknown; y?: unknown; z?: unknown } | null
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.lightDirection must be an {x,y,z} vector.',
      )
    }
    const { x, y, z } = raw
    if (
      typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' ||
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
      Math.hypot(x, y, z) <= 1e-8
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.lightDirection must be a finite non-zero vector.',
      )
    }
    lightDirection = { x, y, z }
  }
  if (storedCamera !== undefined) {
    const lateStoredConflicts: Array<[boolean, string]> = [
      [previewBatch !== undefined, 'render_scene.previewBatch'],
      [bakeCandidateId !== undefined, 'render_scene.bakeCandidateId'],
      [hidePartIds !== undefined, 'render_scene.hidePartIds'],
      [removePartIds !== undefined, 'render_scene.removePartIds'],
      [lightDirection !== undefined, 'render_scene.lightDirection'],
    ]
    for (const [present, field] of lateStoredConflicts) {
      if (present) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.storedCamera is incompatible with ${field}; reuse stored fixed matrices without fit controls.`,
        )
      }
    }
  }

  const thumbnail = requireRenderBoolean(value.thumbnail, 'thumbnail')
  if (thumbnail === true && (contactViews !== undefined || contactFrames !== undefined)) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.thumbnail is incompatible with views and frames sheets.',
    )
  }
  let width = requireDimension(value.width, 'width', DEFAULT_SCENE_RENDER_WIDTH)
  let height = requireDimension(value.height, 'height', DEFAULT_SCENE_RENDER_HEIGHT)
  if (thumbnail === true) {
    const scale = Math.min(1, 320 / Math.max(width, height))
    const thumbnailWidth = Math.round(width * scale)
    const thumbnailHeight = Math.round(height * scale)
    if (thumbnailWidth < MIN_SCENE_RENDER_DIMENSION || thumbnailHeight < MIN_SCENE_RENDER_DIMENSION) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.thumbnail would produce ${thumbnailWidth}x${thumbnailHeight}, below the ${MIN_SCENE_RENDER_DIMENSION}px minimum dimension.`,
      )
    }
    width = thumbnailWidth
    height = thumbnailHeight
  }
  if (contactViews !== undefined) {
    // Reject oversized composites at parse, before any rendering (V03).
    contactSheetLayout(contactViews.length, contactColumns, width, height)
  }
  if (contactFrames !== undefined) {
    // Same composite cap for frame sheets (V04), at parse time.
    contactSheetLayout(contactFrames.length, framesColumns, width, height)
  }

  return {
    baseRevision,
    width,
    height,
    ...(thumbnail === undefined ? {} : { thumbnail }),
    yawDegrees,
    tiltDegrees,
    padding: value.padding === undefined && thumbnail === true
      && camera === undefined && cameraId === undefined && storedCamera === undefined && source === undefined
      ? 0.08
      : requirePadding(value.padding),
    zoom: requireZoom(value.zoom),
    ...(view === undefined ? {} : { view }),
    ...(targetPartIds === undefined ? {} : { targetPartIds }),
    ...(targetGroupIds === undefined ? {} : { targetGroupIds }),
    ...(clipId === undefined ? {} : { clipId }),
    ...(frame === undefined ? {} : { frame }),
    ...(projection === undefined ? {} : { projection }),
    ...(fovDegrees === undefined ? {} : { fovDegrees }),
    ...(cameraMode === undefined ? {} : { cameraMode }),
    ...(camera === undefined ? {} : { camera }),
    ...(cameraId === undefined ? {} : { cameraId }),
    ...(source === undefined ? {} : { source }),
    ...(previewBatch === undefined ? {} : { previewBatch }),
    ...(bakeCandidateId === undefined ? {} : { bakeCandidateId }),
    ...(hidePartIds === undefined ? {} : { hidePartIds }),
    ...(removePartIds === undefined ? {} : { removePartIds }),
    ...(lightDirection === undefined ? {} : { lightDirection }),
    ...(isolateNodeIds === undefined ? {} : { isolateNodeIds }),
    ...(background === undefined ? {} : { background }),
    ...(ditheredLighting === undefined ? {} : { ditheredLighting }),
    ...(antialias === undefined ? {} : { antialias }),
    ...(outline === undefined ? {} : { outline }),
    ...(visiblePixelTargets === undefined ? {} : { visiblePixelTargets }),
    ...(visiblePixelMasks === undefined ? {} : { visiblePixelMasks }),
    ...(storedCamera === undefined ? {} : { storedCamera }),
    ...(contactViews === undefined ? {} : { views: contactViews }),
    ...(contactFrames === undefined ? {} : { frames: contactFrames }),
    ...((contactColumns ?? framesColumns) === undefined
      ? {}
      : { columns: contactColumns ?? framesColumns }),
    ...(repeat === undefined ? {} : { repeat }),
    ...(frameStep === undefined ? {} : { frameStep }),
    ...(fps === undefined ? {} : { fps }),
    ...(startFrame === undefined ? {} : { startFrame }),
    ...(endFrame === undefined ? {} : { endFrame }),
    ...(speed === undefined ? {} : { speed }),
    ...(direction === undefined ? {} : { direction }),
    ...(paletteBudget === undefined ? {} : { paletteBudget }),
    ...(dither === undefined ? {} : { dither }),
    ...(alphaPolicy === undefined ? {} : { alphaPolicy }),
    ...(animated === undefined ? {} : { animated }),
    ...(deliberateCropTargets === undefined ? {} : { deliberateCropTargets }),
  }
}

function framePng(frame: TurntableFrame): Uint8Array {
  return encodePng({
    width: frame.width,
    height: frame.height,
    data: frame.rgba,
    channels: 4,
    depth: 8,
  })
}

/** Standard base64 without `Buffer`, suitable for the native scene frame. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function throwIfRenderCancelled(options: SceneRenderOptions): void {
  if (options.signal?.aborted === true) {
    throw new SceneRenderError('cancelled', 'render_scene was cancelled.')
  }
}

interface PreparedContactCell {
  index: number
  entry: SceneRenderViewRequest
  cellRequest: SceneRenderRequest
  clipId?: string
  frame?: number
  cameraId?: string
  view?: SceneRenderViewName
  animated: boolean
  source?: { kind: 'sequence'; cameraId: string; animated: boolean }
}

function fixedCameraRequestFromPose(
  pose: ShotCameraPose,
): SceneRenderFixedCameraRequest {
  if (
    (pose.near === undefined) !== (pose.far === undefined)
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'Animated camera clip range requires paired near and far planes.',
    )
  }
  if (
    pose.projection === 'orthographic'
    && (pose.orthoHeight === undefined || !Number.isFinite(pose.orthoHeight))
  ) {
    throw new SceneRenderError(
      'invalid-arguments',
      'Animated orthographic camera requires a positive orthoHeight.',
    )
  }
  return {
    position: { ...pose.position },
    target: { ...pose.target },
    ...(pose.up === undefined ? {} : { up: { ...pose.up } }),
    projection: pose.projection,
    ...(pose.fovDegrees === undefined ? {} : { fovDegrees: pose.fovDegrees }),
    ...(pose.orthoHeight === undefined ? {} : { orthoHeight: pose.orthoHeight }),
    ...(pose.shift === undefined
      ? {}
      : { shift: { x: pose.shift.x, y: pose.shift.y } }),
    ...(pose.near === undefined ? {} : { near: pose.near }),
    ...(pose.far === undefined ? {} : { far: pose.far }),
  }
}

/**
 * Validate and prepare every contact-sheet cell before any renderer
 * allocation: per-cell clip/frame ranges, saved camera existence and
 * animated camera-lane resolution all fail before the first cell renders.
 */
function prepareContactSheetCells(
  document: ProjectDocument,
  request: SceneRenderRequest,
): PreparedContactCell[] {
  const views = request.views ?? []
  return views.map((entry, index) => {
    const cellFrame = entry.frame ?? request.frame
    const cellClipId = entry.clipId ?? request.clipId
    if (entry.clipId !== undefined) {
      const clip = document.clips.find((candidate) => candidate.id === entry.clipId)
      if (clip === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].clipId does not name a committed clip.`,
        )
      }
      if (cellFrame === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].clipId requires render_scene.views[${index}].frame.`,
        )
      }
      if (cellFrame > clip.endFrame) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
        )
      }
    }
    const baseRequest: SceneRenderRequest = {
      ...request,
      views: undefined,
      columns: undefined,
      visiblePixelTargets: undefined,
      visiblePixelMasks: undefined,
      clipId: cellClipId,
      frame: cellFrame,
      view: undefined,
      camera: undefined,
      cameraId: undefined,
      source: undefined,
      cameraMode: entry.view !== undefined ? request.cameraMode : undefined,
      cameraAnimated: undefined,
    }
    if (entry.source !== undefined) {
      if (entry.source.kind !== 'sequence') {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].source is not a supported sequence source.`,
        )
      }
      if (cellFrame === undefined || cellClipId === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].source sequence requires clip and frame.`,
        )
      }
      const clip = document.clips.find((candidate) => candidate.id === cellClipId)
      if (clip === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          entry.clipId !== undefined
            ? `render_scene.views[${index}].clipId does not name a committed clip.`
            : 'render_scene.clipId does not name a committed clip.',
        )
      }
      if (cellFrame > clip.endFrame) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
        )
      }
      let resolved: ReturnType<typeof resolveSequenceCamera>
      try {
        resolved = resolveSequenceCamera(document, clip, cellFrame, documentClipCameraOptions(document, clip))
      } catch (error) {
        throw new SceneRenderError(
          'invalid-arguments',
          error instanceof Error
            ? `render_scene.views[${index}].source sequence: ${error.message}`
            : `render_scene.views[${index}].source sequence is invalid.`,
        )
      }
      const cellRequest: SceneRenderRequest = {
        ...baseRequest,
        camera: fixedCameraRequestFromPose(resolved.pose),
      }
      clipPoseOverrides(document, cellRequest)
      return {
        index,
        entry,
        cellRequest,
        clipId: cellClipId,
        frame: cellFrame,
        cameraId: resolved.cameraId,
        animated: resolved.animated,
        source: {
          kind: 'sequence',
          cameraId: resolved.cameraId,
          animated: resolved.animated,
        },
      }
    }
    if (entry.view !== undefined) {
      const preset = SCENE_RENDER_VIEW_PRESETS[entry.view]
      const cellRequest: SceneRenderRequest = {
        ...baseRequest,
        view: entry.view,
        // Presets are editor yaw; stored yaw is the render heading.
        yawDegrees: -preset.yawDegrees,
        tiltDegrees: preset.tiltDegrees,
      }
      // Validate clip/frame before any renderer allocation.
      clipPoseOverrides(document, cellRequest)
      return {
        index,
        entry,
        cellRequest,
        ...(cellClipId === undefined ? {} : { clipId: cellClipId }),
        ...(cellFrame === undefined ? {} : { frame: cellFrame }),
        view: entry.view,
        animated: false,
      }
    }
    const record = namedCameras(document).find(
      (candidate) => candidate.id === entry.cameraId,
    )
    if (record === undefined) {
      throw new SceneRenderError(
        'unknown-camera',
        `unknown camera "${entry.cameraId}"`,
      )
    }
    if (entry.animated === true) {
      if (cellFrame === undefined || cellClipId === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].animated requires clip and frame.`,
        )
      }
      const clip = document.clips.find((candidate) => candidate.id === cellClipId)
      if (clip === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          entry.clipId !== undefined
            ? `render_scene.views[${index}].clipId does not name a committed clip.`
            : 'render_scene.clipId does not name a committed clip.',
        )
      }
      if (cellFrame > clip.endFrame) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
        )
      }
      // 1.17: rigs/routes/constraints from the document drive the
      // animated camera exactly like live sampling (no rigs → keys).
      const sample = sampleClipCameraWithRigs(
        document,
        clip,
        record.id,
        cellFrame,
        documentClipCameraOptions(document, clip),
      )
      if (sample === null) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.views[${index}].cameraId "${record.id}" has no camera animation track in clip "${clip.id}" at frame ${cellFrame}.`,
        )
      }
      const pose = shotCameraPoseFromSample(record, sample)
      const poseRequest = fixedCameraRequestFromPose(pose)
      const cellRequest: SceneRenderRequest = {
        ...baseRequest,
        camera: poseRequest,
      }
      clipPoseOverrides(document, cellRequest)
      return {
        index,
        entry,
        cellRequest,
        clipId: cellClipId,
        frame: cellFrame,
        cameraId: record.id,
        animated: true,
      }
    }
    const cellRequest: SceneRenderRequest = {
      ...baseRequest,
      cameraId: record.id,
    }
    clipPoseOverrides(document, cellRequest)
    return {
      index,
      entry,
      cellRequest,
      ...(cellClipId === undefined ? {} : { clipId: cellClipId }),
      ...(cellFrame === undefined ? {} : { frame: cellFrame }),
      cameraId: record.id,
      animated: false,
    }
  })
}

/** Build the shared GIF planner settings from a render request (FL8.16). */
function shotSettingsInputForRender(
  document: ProjectDocument,
  request: SceneRenderRequest,
): GifExportSettingsInput {
  let background: GifExportSettingsInput['background']
  const requestedBackground = request.background
  if (requestedBackground === 'transparent') {
    background = { kind: 'transparent' }
  } else if (requestedBackground !== undefined) {
    background = {
      kind: 'solid',
      color: [requestedBackground[0], requestedBackground[1], requestedBackground[2]],
    }
  } else if (document.presentation?.background !== undefined) {
    const color = document.presentation.background
    background = color === 'transparent'
      ? { kind: 'transparent' }
      : { kind: 'solid', color: [color[0], color[1], color[2]] }
  } else {
    background = { kind: 'transparent' }
  }
  return {
    width: request.width,
    height: request.height,
    background,
    ...(request.repeat === undefined ? {} : { repeat: request.repeat }),
    ...(request.frameStep === undefined ? {} : { frameStep: request.frameStep }),
    ...(request.fps === undefined ? {} : { fps: request.fps }),
    ...(request.startFrame === undefined ? {} : { startFrame: request.startFrame }),
    ...(request.endFrame === undefined ? {} : { endFrame: request.endFrame }),
    ...(request.speed === undefined ? {} : { speed: request.speed }),
    ...(request.direction === undefined ? {} : { direction: request.direction }),
    ...(request.paletteBudget === undefined
      ? {}
      : { paletteBudget: request.paletteBudget }),
    ...(request.dither === undefined ? {} : { dither: request.dither }),
    ...(request.alphaPolicy === undefined
      ? {}
      : { alphaPolicy: request.alphaPolicy }),
    ...(request.source === undefined ? {} : { source: request.source }),
  }
}

/** Validate the clip output clock through the shared planner (FL8.16). */
function planShotExportForRequest(
  document: ProjectDocument,
  request: SceneRenderRequest,
): GifExportPlan {
  if (request.clipId === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'A shot plan requires a committed clipId.',
    )
  }
  try {
    return planGifExport(
      document,
      request.clipId,
      shotSettingsInputForRender(document, request),
      new Set<string>(),
    )
  } catch (error) {
    throw new SceneRenderError(
      'invalid-arguments',
      error instanceof Error
        ? error.message
        : 'The shot plan settings are invalid.',
    )
  }
}

function shotTimingFromPlan(plan: GifExportPlan): SceneShotTiming {
  return {
    sourceTicksPerSecond: plan.schedule.clock.sourceTicksPerSecond,
    speedNumerator: plan.schedule.clock.speedNumerator,
    speedDenominator: plan.schedule.clock.speedDenominator,
    speed: plan.schedule.clock.speed,
    ticksPerSecond: plan.schedule.clock.ticksPerSecond,
    totalTicks: plan.schedule.clock.totalTicks,
    exactDurationSeconds: plan.schedule.clock.durationSeconds,
    durationSeconds: plan.durationSeconds,
    totalDelayCs: plan.totalDelayCs,
    frameStep: plan.frameStep,
    fps: plan.fps,
    effectiveFps: plan.effectiveFps,
    startFrame: plan.startFrame,
    endFrame: plan.endFrame,
    direction: plan.direction,
    repeat: plan.repeat,
    sampleCount: plan.frameCount,
    sampleFrames: [...plan.sampleFrames],
    holdsTicks: [...plan.holdsTicks],
    delaysCs: [...plan.delaysCs],
  }
}

function shotSettingsFromPlan(plan: GifExportPlan): SceneShotNormalizedSettings {
  return {
    clipId: plan.clipId,
    width: plan.width,
    height: plan.height,
    background: plan.background.kind === 'transparent'
      ? { kind: 'transparent' }
      : {
          kind: 'solid',
          color: [
            plan.background.color[0],
            plan.background.color[1],
            plan.background.color[2],
          ],
        },
    repeat: plan.repeat,
    frameStep: plan.frameStep,
    fps: plan.fps,
    effectiveFps: plan.effectiveFps,
    startFrame: plan.startFrame,
    endFrame: plan.endFrame,
    speed: plan.speed,
    direction: plan.direction,
    paletteBudget: plan.paletteBudget,
    paletteColors: plan.paletteColors,
    dither: plan.dither,
    alphaPolicy: plan.alphaPolicy,
    frameCount: plan.frameCount,
    durationSeconds: plan.durationSeconds,
    totalDelayCs: plan.totalDelayCs,
    filename: plan.filename,
  }
}

function shotCoverageFromPlan(
  plan: GifExportPlan,
  cells: ReadonlyArray<{ frame?: number | null; clipId?: string }>,
): SceneShotCoverage {
  const plannedUnique: number[] = []
  const plannedSet = new Set<number>()
  for (const frame of plan.sampleFrames) {
    if (!plannedSet.has(frame)) {
      plannedSet.add(frame)
      plannedUnique.push(frame)
    }
  }
  const cellSet = new Set<number>()
  const restCellIndices: number[] = []
  const unmatchedCellIndices: number[] = []
  const mismatchedClipCellIndices: number[] = []
  let matchedCellCount = 0
  cells.forEach((cell, index) => {
    const frame = cell.frame ?? null
    const cellClipId = cell.clipId ?? plan.clipId
    const clipMatches = cellClipId === plan.clipId
    if (!clipMatches) {
      mismatchedClipCellIndices.push(index)
    }
    if (frame === null) {
      restCellIndices.push(index)
      return
    }
    if (!clipMatches) {
      unmatchedCellIndices.push(index)
      return
    }
    cellSet.add(frame)
    if (plannedSet.has(frame)) {
      matchedCellCount += 1
    } else {
      unmatchedCellIndices.push(index)
    }
  })
  const coveredUniqueFrames = plannedUnique.filter((frame) => cellSet.has(frame))
  const unsampledUniqueAll = plannedUnique.filter((frame) => !cellSet.has(frame))
  const MAX_LISTED_FRAMES = 64
  const unsampledUniqueFrames = unsampledUniqueAll.slice(0, MAX_LISTED_FRAMES)
  const coveredSampleCount = plan.sampleFrames.reduce(
    (sum, frame) => sum + (cellSet.has(frame) ? 1 : 0),
    0,
  )
  const unsampledSampleCount = plan.frameCount - coveredSampleCount
  const complete =
    restCellIndices.length === 0
    && unmatchedCellIndices.length === 0
    && mismatchedClipCellIndices.length === 0
    && unsampledUniqueAll.length === 0
  return {
    plannedSampleCount: plan.frameCount,
    uniquePlannedFrameCount: plannedUnique.length,
    sampledCellCount: cells.length,
    matchedCellCount,
    unmatchedCellIndices,
    mismatchedClipCellIndices,
    restCellIndices,
    coveredUniqueFrames,
    coveredSampleCount,
    unsampledSampleCount,
    unsampledUniqueFrames,
    unsampledUniqueFramesTruncated: unsampledUniqueAll.length > unsampledUniqueFrames.length,
    complete,
    caveat:
      'Coverage compares rendered cell source frames and clip identity with the top-level clip and its output sample schedule; mismatched-clip cells are unmatched and never cover scheduled samples. It never infers unsampled frames or full coverage and makes no visibility, appearance or motion conclusion for unsampled frames.',
  }
}

function buildShotPlanMetadata(
  request: SceneRenderRequest,
  plan: GifExportPlan,
  cells: ReadonlyArray<{ frame?: number | null; clipId?: string }>,
  sheet: { width: number; height: number; columns: number; rows: number },
): SceneShotPlanMetadata {
  const sourceFrames = cells.map((cell) => cell.frame ?? null)
  return {
    clipId: plan.clipId,
    gate: { width: request.width, height: request.height },
    sheet,
    sourceFrames,
    timing: shotTimingFromPlan(plan),
    coverage: shotCoverageFromPlan(plan, cells),
    settings: shotSettingsFromPlan(plan),
  }
}

/**
 * Render a contact sheet (V03): every view is rendered through the single
 * -frame path at the fixed cell size under one shared pose, then composed
 * row-major through the turntable sprite compositor. Top-level camera
 * metadata mirrors the first cell; per-cell metadata rides in `cells`.
 */
async function renderContactSheet(
  document: ProjectDocument,
  revision: number,
  request: SceneRenderRequest,
  options: SceneRenderOptions,
  layout: { columns: number; rows: number; width: number; height: number },
): Promise<SceneRenderSuccess> {
  const prepared = prepareContactSheetCells(document, request)
  const gifPlan = request.clipId === undefined
    ? undefined
    : planShotExportForRequest(document, request)
  const rendered: SceneRenderSuccess[] = []
  try {
    for (const cell of prepared) {
      throwIfRenderCancelled(options)
      rendered.push(await renderScenePng(
        document,
        revision,
        cell.cellRequest,
        { ...options, omitShotPlan: true },
      ))
    }
  } catch (error) {
    if (error instanceof SceneRenderError) {
      throw error
    }
    throw new SceneRenderError(
      'render-failed',
      error instanceof Error
        ? `The renderer could not produce a PNG: ${error.message}`
        : 'The renderer could not produce a PNG.',
    )
  }
  throwIfRenderCancelled(options)
  const first = rendered[0]
  let png: string
  if (rendered.length === 1) {
    // The turntable compositor requires at least two shots; one cell is
    // the identity composition.
    png = first.png
  } else {
    const frames = rendered.map((cell) => {
      const decoded = decodePng(base64ToBytes(cell.png))
      return { width: decoded.width, height: decoded.height, rgba: Uint8Array.from(decoded.data) }
    })
    png = bytesToBase64(encodeSpriteSheetPng(frames, {
      shotCount: frames.length,
      cellWidth: request.width,
      cellHeight: request.height,
      columns: layout.columns,
      gap: 0,
      startAngleDegrees: 0,
    }))
  }
  const cells: SceneRenderContactCell[] = prepared.map((preparedCell, index) => {
    const entry = preparedCell.entry
    const cell = rendered[index]
    const column = index % layout.columns
    const row = Math.floor(index / layout.columns)
    return {
      index,
      column,
      row,
      x: column * request.width,
      y: row * request.height,
      width: request.width,
      height: request.height,
      ...(entry.view === undefined ? {} : { view: entry.view }),
      ...(preparedCell.cameraId === undefined ? {} : { cameraId: preparedCell.cameraId }),
      ...(preparedCell.clipId === undefined ? {} : { clipId: preparedCell.clipId }),
      ...(preparedCell.frame === undefined ? {} : { frame: preparedCell.frame }),
      ...(preparedCell.animated ? { animated: true } : {}),
      ...(preparedCell.source === undefined ? {} : { source: preparedCell.source }),
      framing: cell.framing,
      ...(cell.camera === undefined ? {} : { camera: cell.camera }),
      ...(cell.fixedCamera === undefined ? {} : { fixedCamera: cell.fixedCamera }),
      ...(cell.isolatedNodeIds === undefined
        ? {}
        : { isolatedNodeIds: cell.isolatedNodeIds }),
      renderHeadingDegrees: cell.renderHeadingDegrees,
      rasterProjection: cell.rasterProjection,
      viewMatrix: cell.viewMatrix,
      projectionMatrix: cell.projectionMatrix,
    }
  })
  const sheet = { width: layout.width, height: layout.height, columns: layout.columns, rows: layout.rows }
  const planMetadata = gifPlan === undefined
    ? {}
    : buildShotPlanMetadata(request, gifPlan, cells, sheet)
  return {
    ...first,
    width: layout.width,
    height: layout.height,
    png,
    columns: layout.columns,
    cells,
    ...planMetadata,
  }
}

/**
 * Render a frame-comparison sheet (V04): every requested clip frame is
 * sampled through the shared pose sampler and rendered under one locked
 * camera — the explicit/saved camera when supplied, otherwise one fit
 * over the union of all sampled pose bounds (physical or legacy per the
 * request mode). All frame ranges validate before any cell renders.
 * Composed row-major exactly like a views sheet; top-level camera
 * metadata mirrors the first cell.
 */
async function renderFramesSheet(
  document: ProjectDocument,
  revision: number,
  request: SceneRenderRequest,
  options: SceneRenderOptions,
  layout: { columns: number; rows: number; width: number; height: number },
): Promise<SceneRenderSuccess> {
  const frames = request.frames!
  const gifPlan = request.clipId === undefined
    ? undefined
    : planShotExportForRequest(document, request)
  // Validate every frame and accumulate the locked fit bounds first, so
  // an invalid clip frame fails before any cell renders.
  const hasTargets = (request.targetPartIds?.length ?? 0)
    + (request.targetGroupIds?.length ?? 0) > 0
  const targetPartIds = hasTargets
    ? new Set(resolveTargetPartIds(
      document,
      request.targetPartIds ?? [],
      request.targetGroupIds ?? [],
    ))
    : null
  const union = new Box3()
  let unionEmpty = true
  for (const frameNumber of frames) {
    const poseOverrides = clipPoseOverrides(document, { ...request, frame: frameNumber })
    const bounds = targetPartIds === null
      ? visiblePosedBounds(document, new Set<string>(), poseOverrides)
      : posedBoundsForPartIds(document, targetPartIds, poseOverrides)
    if (bounds === null) {
      throw new SceneRenderError(
        'empty-scene',
        hasTargets
          ? 'The render_scene targets contain no visible geometry to frame.'
          : 'The committed project has no visible geometry to render.',
      )
    }
    if (unionEmpty) {
      union.copy(bounds)
      unionEmpty = false
    } else {
      union.union(bounds)
    }
  }

  const rendered: SceneRenderSuccess[] = []
  try {
    for (const frameNumber of frames) {
      throwIfRenderCancelled(options)
      rendered.push(await renderScenePng(
        document,
        revision,
        {
          ...request,
          views: undefined,
          frames: undefined,
          columns: undefined,
          visiblePixelTargets: undefined,
          visiblePixelMasks: undefined,
          clipId: request.clipId,
          frame: frameNumber,
        },
        { ...options, lockedFramingBounds: union, omitShotPlan: true },
      ))
    }
  } catch (error) {
    if (error instanceof SceneRenderError) {
      throw error
    }
    throw new SceneRenderError(
      'render-failed',
      error instanceof Error
        ? `The renderer could not produce a PNG: ${error.message}`
        : 'The renderer could not produce a PNG.',
    )
  }
  throwIfRenderCancelled(options)

  const first = rendered[0]
  let png: string
  if (rendered.length === 1) {
    png = first.png
  } else {
    const sheetFrames = rendered.map((cell) => {
      const decoded = decodePng(base64ToBytes(cell.png))
      return { width: decoded.width, height: decoded.height, rgba: Uint8Array.from(decoded.data) }
    })
    png = bytesToBase64(encodeSpriteSheetPng(sheetFrames, {
      shotCount: sheetFrames.length,
      cellWidth: request.width,
      cellHeight: request.height,
      columns: layout.columns,
      gap: 0,
      startAngleDegrees: 0,
    }))
  }
  const cells: SceneRenderContactCell[] = frames.map((frameNumber, index) => {
    const cell = rendered[index]
    const column = index % layout.columns
    const row = Math.floor(index / layout.columns)
    return {
      index,
      column,
      row,
      x: column * request.width,
      y: row * request.height,
      width: request.width,
      height: request.height,
      ...(request.view === undefined ? {} : { view: request.view }),
      ...(cell.cameraId === undefined ? {} : { cameraId: cell.cameraId }),
      ...(request.clipId === undefined ? {} : { clipId: request.clipId }),
      frame: frameNumber,
      ...(cell.sequenceCamera === undefined
        ? {}
        : {
            source: {
              kind: 'sequence' as const,
              cameraId: cell.sequenceCamera.cameraId,
              animated: cell.sequenceCamera.animated,
            },
          }),
      framing: cell.framing,
      ...(cell.camera === undefined ? {} : { camera: cell.camera }),
      ...(cell.fixedCamera === undefined ? {} : { fixedCamera: cell.fixedCamera }),
      ...(cell.isolatedNodeIds === undefined
        ? {}
        : { isolatedNodeIds: cell.isolatedNodeIds }),
      renderHeadingDegrees: cell.renderHeadingDegrees,
      rasterProjection: cell.rasterProjection,
      viewMatrix: cell.viewMatrix,
      projectionMatrix: cell.projectionMatrix,
    }
  })
  const sheet = { width: layout.width, height: layout.height, columns: layout.columns, rows: layout.rows }
  const planMetadata = gifPlan === undefined
    ? {}
    : buildShotPlanMetadata(request, gifPlan, cells, sheet)
  return {
    ...first,
    width: layout.width,
    height: layout.height,
    png,
    columns: layout.columns,
    cells,
    ...planMetadata,
  }
}

/**
 * Render one committed frame and encode it as a base64 PNG.
 *
 * The request revision must already match the editor revision; the live API
 * owns that check so a render cannot race with a committed edit.
 */
export async function renderScenePng(
  document: ProjectDocument,
  revision: number,
  request: SceneRenderRequest,
  options: SceneRenderOptions = {},
): Promise<SceneRenderSuccess> {
  throwIfRenderCancelled(options)
  if (request.views !== undefined && request.views.length > 0) {
    if (request.views.length > MAX_CONTACT_SHEET_VIEWS) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.views must name between 1 and ${MAX_CONTACT_SHEET_VIEWS} views.`,
      )
    }
    const layout = contactSheetLayout(
      request.views.length,
      request.columns,
      request.width,
      request.height,
    )
    return renderContactSheet(document, revision, request, options, layout)
  }
  if (request.frames !== undefined && request.frames.length > 0) {
    if (request.frames.length > MAX_CONTACT_SHEET_VIEWS) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.frames must name between 1 and ${MAX_CONTACT_SHEET_VIEWS} frames.`,
      )
    }
    const layout = contactSheetLayout(
      request.frames.length,
      request.columns,
      request.width,
      request.height,
    )
    return renderFramesSheet(document, revision, request, options, layout)
  }
  const storedCamera = request.storedCamera
  let effectiveVisiblePixelTargets = request.visiblePixelTargets
  let missingVisiblePixelTargets: string[] | undefined
  if (storedCamera !== undefined) {
    if (storedCamera.cameraId !== undefined) {
      const record = namedCameras(document).find(
        (candidate) => candidate.id === storedCamera.cameraId,
      )
      if (record === undefined) {
        throw new SceneRenderError(
          'camera-missing',
          `stored baseline camera "${storedCamera.cameraId}" is missing from the current project.`,
        )
      }
      if (
        storedCamera.expectedFixedCamera !== undefined
        && !namedCameraMatchesStoredCamera(record, storedCamera.expectedFixedCamera)
      ) {
        throw new SceneRenderError(
          'camera-changed',
          `stored baseline camera "${storedCamera.cameraId}" changed pose or lens since capture.`,
        )
      }
    }
  }
  if (effectiveVisiblePixelTargets !== undefined) {
    if (storedCamera?.tolerateMissingTargets === true) {
      missingVisiblePixelTargets = []
      const kept: string[] = []
      for (const id of effectiveVisiblePixelTargets) {
        const partMatch = document.parts.some((part) => part.id === id)
        const groupMatch = document.groups.some((group) => group.id === id)
        if (partMatch && groupMatch) {
          throw new SceneRenderError(
            'unknown-node',
            `render_scene visiblePixelTargets id "${id}" is ambiguous: matches both a part and a group.`,
          )
        }
        if (partMatch || groupMatch) {
          kept.push(id)
        } else {
          missingVisiblePixelTargets!.push(id)
        }
      }
      effectiveVisiblePixelTargets = kept
    } else {
      // Validate target ids before rendering any pixels: unknown ids and ids
      // matching both a part and a group fail with their stable codes.
      resolveVisiblePixelTargets(document, effectiveVisiblePixelTargets)
    }
  }
  if (request.clipId !== undefined && request.frame !== undefined) {
    const clip = document.clips.find((candidate) => candidate.id === request.clipId)
    if (clip !== undefined) document = evaluateTextureKeys(document, clip, request.frame)
  }
  const poseOverrides = clipPoseOverrides(document, request)
  // Typed property lanes (M03): sample and apply onto a cloned document for
  // this render only (base document/revision untouched). Identity when the
  // request names no frame/clip lanes.
  const propertyApplication = propertyApplicationForRequest(document, request)
  document = propertyApplication.document
  const singleGifPlan = request.clipId !== undefined && options.omitShotPlan !== true
    ? planShotExportForRequest(document, request)
    : undefined
  // Presentation resolution (R12): explicit per-render options win
  // over saved project presentation, which wins over legacy defaults.
  const effectiveBackground = request.background ?? document.presentation?.background
  const effectiveDitheredLighting =
    request.ditheredLighting ?? document.presentation?.ditheredLighting ?? true
  const resolvedAntialias = request.antialias ?? document.presentation?.antialias
  const effectiveOutline = request.outline ?? document.presentation?.outlines ?? false
  const effectiveGlow = document.presentation?.glow ?? false
  const padding = request.padding ?? DEFAULT_SCENE_RENDER_PADDING
  const zoom = request.zoom ?? DEFAULT_SCENE_RENDER_ZOOM
  const hasTargets = (request.targetPartIds?.length ?? 0) + (request.targetGroupIds?.length ?? 0) > 0
  let framingBounds: THREE.Box3 | null
  if (options.lockedFramingBounds !== undefined) {
    // Locked fit (V04): every frame-comparison cell fits the one union
    // bounds computed by renderFramesSheet, never its own pose bounds.
    framingBounds = options.lockedFramingBounds.clone()
  } else if (hasTargets) {
    const partIds = resolveTargetPartIds(
      document,
      request.targetPartIds ?? [],
      request.targetGroupIds ?? [],
    )
    framingBounds = posedBoundsForPartIds(document, new Set(partIds), poseOverrides)
    if (framingBounds === null) {
      throw new SceneRenderError(
        'empty-scene',
        'The render_scene targets contain no visible geometry to frame.',
      )
    }
  } else {
    framingBounds = visiblePosedBounds(document, propertyApplication.hiddenPartIds, poseOverrides)
    if (framingBounds === null) {
      throw new SceneRenderError(
        'empty-scene',
        'The committed project has no visible geometry to render.',
      )
    }
  }
  // Structured framing describes the requested projection's fit of the
  // framing bounds. Legacy PNG pixels always come from the turntable
  // orthographic pipeline (preserved): for an orthographic request the
  // structured framing is that pipeline's exact planTurntableFraming
  // fit; for perspective it remains the shared perspective-helper fit
  // (explicit fovDegrees honored there). Physical mode (R02, below)
  // instead renders through the real perspective camera it computes.
  const framingBoundsInput = {
    min: { x: framingBounds.min.x, y: framingBounds.min.y, z: framingBounds.min.z },
    max: { x: framingBounds.max.x, y: framingBounds.max.y, z: framingBounds.max.z },
  }
  let framing = request.projection === 'orthographic'
    ? computeOrthographicFraming({
        bounds: framingBoundsInput,
        aspect: request.width / request.height,
        yawDegrees: -request.yawDegrees,
        tiltDegrees: request.tiltDegrees,
        padding,
        zoom,
        width: request.width,
        height: request.height,
      })
    : computeCameraFraming({
        bounds: framingBoundsInput,
        aspect: request.width / request.height,
        yawDegrees: -request.yawDegrees,
        tiltDegrees: request.tiltDegrees,
        padding,
        zoom,
        fovDegrees: request.fovDegrees,
      })

  // Physical mode (R02): replace the legacy raster with a real perspective
  // camera. The pose orbits the framing centre by editor yaw (-heading:
  // +Z toward +X, negative tilt looking down), so the turntable pivot
  // stays unrotated (angle 0) and the heading conversion happens once,
  // here. Distance fits the padded bounding sphere inside BOTH frustum
  // axes (cone fit), so every bounds corner projects inside the frame;
  // clip planes bracket the sphere along the view direction.
  let physicalCamera: SceneRenderPhysicalCamera | undefined
  let turntableCamera: TurntablePerspectiveCameraOptions | undefined = options.camera
  let headingDegrees = request.yawDegrees
  let turntableAnglesDegrees: readonly number[] = [request.yawDegrees]
  if (storedCamera !== undefined) {
    turntableCamera = undefined
    headingDegrees = storedCamera.angleDegrees
    turntableAnglesDegrees = [storedCamera.angleDegrees]
  }
  if (request.cameraMode === 'physical' && request.projection !== 'orthographic') {
    const base = framing as CameraFraming
    const aspect = request.width / request.height
    const fovDegrees = request.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES
    const distance = fitPerspectiveDistance(base.radius, fovDegrees, aspect) / zoom
    const editorYaw = (-request.yawDegrees * Math.PI) / 180
    const tilt = (request.tiltDegrees * Math.PI) / 180
    const center: Vec3 = { x: base.center[0], y: base.center[1], z: base.center[2] }
    const position: Vec3 = orbitCameraPosition({
      target: center,
      yawRadians: editorYaw,
      tiltRadians: tilt,
      distance,
    })
    const up: Vec3 = {
      x: Math.sin(tilt) * Math.sin(editorYaw),
      y: Math.cos(tilt),
      z: Math.sin(tilt) * Math.cos(editorYaw),
    }
    const closest = distance - base.radius
    const near = closest > 0 ? closest / 2 : distance * 0.05
    const far = (distance + base.radius) * 2
    physicalCamera = {
      mode: 'physical',
      fovDegrees,
      aspect,
      position,
      target: center,
      up,
      distance,
      near,
      far,
    }
    framing = { ...base, position: [position.x, position.y, position.z], distance, near, far }
    turntableCamera ??= {
      fovDegrees,
      aspect,
      position,
      target: center,
      up,
      near,
      far,
    }
    headingDegrees = 0
    turntableAnglesDegrees = [0]
  }

  // Explicit fixed camera (R04): pose supplied absolute, clip planes
  // derived from scene depth; never refit per sampled frame. An internal
  // camera override (options.camera / fixedOrthographicCamera) wins and
  // suppresses the computed metadata.
  let fixedCamera: SceneRenderFixedCamera | undefined
  let fixedOrthographicCamera: TurntableFixedOrthographicCameraOptions | undefined =
    storedCamera === undefined ? options.fixedOrthographicCamera : undefined
  // Named camera resolution (R07): a saved record renders exactly like
  // the equivalent explicit fixed camera; unknown ids fail by name.
  let explicitCamera = storedCamera === undefined ? request.camera : undefined
  let resolvedCameraId: string | undefined
  let animatedCamera: SceneAnimatedCamera | undefined
  if (storedCamera === undefined && explicitCamera === undefined && request.cameraId !== undefined) {
    const record = namedCameras(document).find(
      (candidate) => candidate.id === request.cameraId,
    )
    if (record === undefined) {
      throw new SceneRenderError(
        'unknown-camera',
        `unknown camera "${request.cameraId}"`,
      )
    }
    if (request.animated === true) {
      const clip = document.clips.find(
        (candidate) => candidate.id === request.clipId,
      )
      if (clip === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.clipId does not name a committed clip.',
        )
      }
      const frame = request.frame
      if (frame === undefined) {
        throw new SceneRenderError(
          'invalid-arguments',
          'render_scene.animated requires render_scene.clipId and render_scene.frame.',
        )
      }
      if (frame > clip.endFrame) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
        )
      }
      // 1.17: rigs/routes/constraints from the document drive the
      // animated camera exactly like live sampling (no rigs → keys).
      const sample = sampleClipCameraWithRigs(
        document,
        clip,
        record.id,
        frame,
        documentClipCameraOptions(document, clip),
      )
      if (sample === null) {
        throw new SceneRenderError(
          'invalid-arguments',
          `render_scene.cameraId "${record.id}" has no camera animation track in clip "${clip.id}" at frame ${frame}.`,
        )
      }
      explicitCamera = fixedCameraRequestFromPose(
        shotCameraPoseFromSample(record, sample),
      )
      resolvedCameraId = record.id
      animatedCamera = {
        mode: 'animated',
        cameraId: record.id,
        clipId: clip.id,
        frame,
        // R2: honest source labelling when a rig drove the sample.
        source: 'rigId' in sample && sample.rigId !== undefined ? 'rig' : 'keys',
      }
    } else {
      explicitCamera = {
        position: { ...record.position },
        target: { ...record.target },
        ...(record.up === undefined ? {} : { up: { ...record.up } }),
        ...(record.projection === undefined ? {} : { projection: record.projection }),
        ...(record.fovDegrees === undefined ? {} : { fovDegrees: record.fovDegrees }),
        ...(record.orthoHeight === undefined ? {} : { orthoHeight: record.orthoHeight }),
        ...(record.shift === undefined ? {} : { shift: { x: record.shift.x, y: record.shift.y } }),
        ...(record.near === undefined ? {} : { near: record.near }),
        ...(record.far === undefined ? {} : { far: record.far }),
      }
      resolvedCameraId = record.id
    }
  }
  let sequenceCamera: SceneRenderSuccess['sequenceCamera']
  if (
    storedCamera === undefined
    && explicitCamera === undefined
    && request.cameraId === undefined
    && request.source?.kind === 'sequence'
  ) {
    const clip = document.clips.find(
      (candidate) => candidate.id === request.clipId,
    )
    if (clip === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.clipId does not name a committed clip.',
      )
    }
    const frame = request.frame
    if (frame === undefined) {
      throw new SceneRenderError(
        'invalid-arguments',
        'render_scene.source sequence requires render_scene.clipId and render_scene.frame.',
      )
    }
    if (frame > clip.endFrame) {
      throw new SceneRenderError(
        'invalid-arguments',
        `render_scene.frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
      )
    }
    let resolved: ReturnType<typeof resolveSequenceCamera>
    try {
      resolved = resolveSequenceCamera(document, clip, frame, documentClipCameraOptions(document, clip))
    } catch (error) {
      throw new SceneRenderError(
        'invalid-arguments',
        error instanceof Error
          ? `render_scene.source sequence: ${error.message}`
          : 'render_scene.source sequence is invalid.',
      )
    }
    explicitCamera = fixedCameraRequestFromPose(resolved.pose)
    resolvedCameraId = resolved.cameraId
    sequenceCamera = {
      cameraId: resolved.cameraId,
      cutFrame: resolved.cutFrame,
      animated: resolved.animated,
      ...(resolved.rigId === undefined ? {} : { rigId: resolved.rigId }),
    }
  }
  if (
    explicitCamera !== undefined
    && options.camera === undefined
    && options.fixedOrthographicCamera === undefined
  ) {
    const requested = explicitCamera
    const projection = requested.projection
      ?? (requested.orthoHeight !== undefined ? 'orthographic' : 'perspective')
    const aspect = request.width / request.height
    const up: Vec3 = requested.up ?? { x: 0, y: 1, z: 0 }
    // Clip derives from the REST-pose scene bounds, not the sampled
    // frame's bounds, so the fixed camera (planes included) is identical
    // at every sampled frame; the 0.5x/2x margins absorb pose motion.
    // Manual finite 0 < near < far overrides the derived interval.
    const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
      ?? framingBounds
    const manualClip = requested.near !== undefined || requested.far !== undefined
    if (
      manualClip
      && (requested.near === undefined
        || requested.far === undefined
        || !Number.isFinite(requested.near)
        || !Number.isFinite(requested.far)
        || !(requested.near > 0)
        || !(requested.far > requested.near))
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'Camera clip range requires finite near > 0 and far > near.',
      )
    }
    const manuallyShifted =
      requested.shift !== undefined
      && Number.isFinite(requested.shift.x)
      && Number.isFinite(requested.shift.y)
    if (
      requested.shift !== undefined
      && !manuallyShifted
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'Camera shift must have finite x and y.',
      )
    }
    const clip = manualClip
      ? {
          near: requested.near!,
          far: requested.far!,
          distance: Math.hypot(
            requested.target.x - requested.position.x,
            requested.target.y - requested.position.y,
            requested.target.z - requested.position.z,
          ),
        }
      : deriveSceneClipRange(requested.position, requested.target, restBounds)
    const shift = manuallyShifted
      ? { x: requested.shift!.x, y: requested.shift!.y }
      : undefined
    fixedCamera = {
      mode: 'explicit',
      projection,
      position: { ...requested.position },
      target: { ...requested.target },
      up: { ...up },
      aspect,
      distance: clip.distance,
      near: clip.near,
      far: clip.far,
      fovDegrees: projection === 'perspective'
        ? (requested.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES)
        : null,
      orthoHeight: projection === 'orthographic' ? (requested.orthoHeight ?? null) : null,
      shift: shift === undefined ? { x: 0, y: 0 } : { ...shift },
      ...(manualClip ? { manualDepth: true as const } : {}),
    }
    if (projection === 'perspective') {
      turntableCamera = {
        fovDegrees: fixedCamera.fovDegrees!,
        aspect,
        position: fixedCamera.position,
        target: fixedCamera.target,
        up: fixedCamera.up,
        near: clip.near,
        far: clip.far,
        ...(shift === undefined ? {} : { shift }),
      }
    } else {
      fixedOrthographicCamera = {
        height: fixedCamera.orthoHeight!,
        aspect,
        position: fixedCamera.position,
        target: fixedCamera.target,
        up: fixedCamera.up,
        near: clip.near,
        far: clip.far,
        ...(shift === undefined ? {} : { shift }),
      }
    }
  }

  // Isolation (V05): filter drawing independently of framing above —
  // framing bounds/camera were computed from the full fit targets, and
  // only the capture snapshot's hidden set changes here.
  let isolatedNodeIds: string[] | undefined
  let snapshotHiddenPartIds = new Set<string>()
  if (request.isolateNodeIds !== undefined && request.isolateNodeIds.length > 0) {
    const keptPartIds = new Set<string>()
    for (const isolateId of request.isolateNodeIds) {
      const asPart = document.parts.some((part) => part.id === isolateId)
      const asGroup = document.groups.some((group) => group.id === isolateId)
      if (asPart && asGroup) {
        throw new SceneRenderError(
          'unknown-node',
          `ambiguous isolate node "${isolateId}" matches both a part and a group`,
        )
      }
      if (asPart) {
        keptPartIds.add(isolateId)
      } else if (asGroup) {
        for (const partId of collectGroupPartIds(document, isolateId)) {
          keptPartIds.add(partId)
        }
      } else {
        throw new SceneRenderError(
          'unknown-node',
          `unknown isolate node "${isolateId}"`,
        )
      }
    }
    snapshotHiddenPartIds = new Set(
      document.parts
        .map((part) => part.id)
        .filter((partId) => !keptPartIds.has(partId)),
    )
    isolatedNodeIds = [...request.isolateNodeIds]
  }
  // Node-hidden property lanes hide parts from the capture on top of any
  // isolation set (M03); framing above already excluded them.
  if (propertyApplication.hiddenPartIds.size > 0) {
    snapshotHiddenPartIds = new Set([
      ...snapshotHiddenPartIds,
      ...propertyApplication.hiddenPartIds,
    ])
  }

  let frame: TurntableFrame
  let rasterProjection: TurntableRenderResult['rasterProjection']
  let viewMatrix: readonly number[]
  let projectionMatrix: readonly number[]
  let effectiveAntialias = false
  let glowReport: { requested: boolean; applied: boolean; reason?: string } | undefined
  let turntablePivot: Vec3 = { x: 0, y: 0, z: 0 }
  try {
    const result = await renderTurntableFrames(
      {
        document,
        hiddenPartIds: snapshotHiddenPartIds,
        poseOverrides,
        ...(request.clipId !== undefined && request.frame !== undefined
          ? (() => {
              const sampleClip = document.clips.find(
                (candidate) => candidate.id === request.clipId,
              )
              return sampleClip === undefined
                ? {}
                : { lightSample: { clip: sampleClip, frame: request.frame } }
            })()
          : {}),
        headingDegrees,
        tiltDegrees: request.tiltDegrees,
        framingBounds,
        framingScale: zoom / (1 + padding),
        ditheredLighting: effectiveDitheredLighting,
        ...(resolvedAntialias === undefined
          ? {}
          : { antialias: resolvedAntialias }),
        ...(effectiveOutline ? { outline: true } : {}),
        ...(effectiveGlow ? { glow: true } : {}),
        ...(effectiveBackground === undefined || effectiveBackground === 'transparent'
          ? {}
          : {
              clearColor: {
                r: effectiveBackground[0],
                g: effectiveBackground[1],
                b: effectiveBackground[2],
              },
            }),
        settings: {
          // The grid contract still validates the cell size; the explicit
          // angle override below renders exactly one pinned view.
          shotCount: 2,
          cellWidth: request.width,
          cellHeight: request.height,
          columns: 1,
          gap: 0,
          startAngleDegrees: 0,
        },
      },
      {
        anglesDegrees: turntableAnglesDegrees,
        ...(options.rendererFactory === undefined
          ? {}
          : { rendererFactory: options.rendererFactory }),
        ...(turntableCamera === undefined ? {} : { camera: turntableCamera }),
        ...(fixedOrthographicCamera === undefined
          ? {}
          : { fixedOrthographicCamera }),
        ...(storedCamera === undefined
          ? {}
          : {
              fixedCameraMatrices: {
                viewMatrix: storedCamera.viewMatrix,
                projectionMatrix: storedCamera.projectionMatrix,
                pivot: storedCamera.pivot,
                ...(storedCamera.rasterProjection === undefined
                  ? {}
                  : { rasterProjection: storedCamera.rasterProjection }),
              },
            }),
      },
    )
    frame = result.frames[0]
    rasterProjection = result.rasterProjection
    viewMatrix = result.viewMatrix
    projectionMatrix = result.projectionMatrix
    effectiveAntialias = result.antialias
    glowReport = result.glow
    turntablePivot = {
      x: result.framing.pivot.x,
      y: result.framing.pivot.y,
      z: result.framing.pivot.z,
    }
    if (storedCamera !== undefined) {
      turntablePivot = { ...storedCamera.pivot }
      rasterProjection = storedCamera.rasterProjection ?? rasterProjection
    }
  } catch (error) {
    if (error instanceof SceneRenderError) {
      throw error
    }
    throw new SceneRenderError(
      'render-failed',
      error instanceof Error
        ? `The renderer could not produce a PNG: ${error.message}`
        : 'The renderer could not produce a PNG.',
    )
  }

  if (frame === undefined) {
    throw new SceneRenderError(
      'render-failed',
      'The renderer returned no frame.',
    )
  }

  const png = framePng(frame)
  if (storedCamera?.framing !== undefined) {
    framing = storedCamera.framing as unknown as typeof framing
  }
  // Render heading = the request yaw handed to the turntable renderer;
  // framing reports its negation (editor-camera yaw). Normalize -0.
  const framingYaw = typeof (framing as { yawDegrees?: unknown }).yawDegrees === 'number'
    ? (framing as { yawDegrees: number }).yawDegrees
    : 0
  const renderHeadingDegrees = storedCamera?.renderHeadingDegrees
    ?? (framingYaw === 0 ? 0 : -framingYaw)
  const appearanceLighting = request.visiblePixelMasks === true
    ? collectAppearanceLighting(document, {
        background: effectiveBackground,
        ditheredLighting: effectiveDitheredLighting,
        antialias: effectiveAntialias,
        outline: effectiveOutline,
        glow: effectiveGlow,
      })
    : undefined
  const visiblePixelsResult = effectiveVisiblePixelTargets === undefined
    && request.visiblePixelMasks !== true
    ? undefined
    : countVisiblePixels(
        document,
        poseOverrides,
        {
          viewMatrix,
          projectionMatrix,
          pivot: turntablePivot,
          angleDegrees: turntableAnglesDegrees[0] ?? 0,
        },
        effectiveVisiblePixelTargets ?? [],
        request.width,
        request.height,
        request.visiblePixelMasks === true,
        appearanceLighting === undefined
          ? undefined
          : { frame, lighting: appearanceLighting },
        request.deliberateCropTargets === undefined
          ? undefined
          : new Set(request.deliberateCropTargets),
      )
  const appearanceSummary = visiblePixelsResult?.appearance
  const visiblePixelsData = visiblePixelsResult === undefined
    ? undefined
    : (() => {
        const { appearance: _appearance, ...rest } = visiblePixelsResult
        return rest
      })()
  throwIfRenderCancelled(options)
  const singleSheet = {
    width: frame.width,
    height: frame.height,
    columns: 1,
    rows: 1,
  }
  const singlePlanMetadata = singleGifPlan === undefined
    ? {}
    : buildShotPlanMetadata(
        request,
        singleGifPlan,
        [{ frame: request.frame ?? null }],
        singleSheet,
      )
  let seam: SceneSeamEvidence | undefined
  const seamSource: ShotSource | undefined =
    request.cameraId !== undefined
      ? {
          kind: 'camera',
          cameraId: request.cameraId,
          animated: request.animated === true,
        }
      : request.source?.kind === 'sequence'
        ? { kind: 'sequence' }
        : undefined
  if (singleGifPlan !== undefined && seamSource !== undefined) {
    const clip = document.clips.find((candidate) => candidate.id === request.clipId)
    if (clip !== undefined) {
      try {
        seam = summarizeShotSeamReport(planShotSeamReport({
          document,
          clip,
          source: seamSource,
          schedule: singleGifPlan.schedule,
          width: request.width,
          height: request.height,
          hiddenPartIds: snapshotHiddenPartIds,
        }))
      } catch (error) {
        seam = {
          available: false,
          reason: error instanceof Error ? error.message : 'seam evidence failed',
          advisory: true,
          seamKind: 'missing-coverage',
          sourceId: shotSourceKey(seamSource),
          clipId: singleGifPlan.clipId,
          repeat: singleGifPlan.repeat,
          direction: singleGifPlan.direction,
          authoredStartFrame: singleGifPlan.startFrame,
          authoredBoundaryFrame: singleGifPlan.endFrame,
          scheduleSampleCount: singleGifPlan.frameCount,
          boundaryDisplayed: false,
          boundaryOmitted: singleGifPlan.repeat,
          tolerances: {
            positionMeters: 1e-4,
            rotationDegrees: 0.05,
            lensFovDegrees: 0.01,
            lensOrthoHeight: 1e-4,
            framingShift: 1e-4,
            projectedTargetPixels: 1,
            velocityMetersPerSecond: 1e-3,
            angularVelocityDegreesPerSecond: 0.1,
          },
          samples: {
            lastDisplayed: null,
            boundary: null,
            firstDisplayed: null,
            authoredStart: null,
            previousDisplayed: null,
            secondDisplayed: null,
          },
          startToBoundary: null,
          displayedSeam: null,
          motion: null,
          issues: [{
            code: 'missing-coverage',
            advisory: true,
            detail: error instanceof Error ? error.message : 'seam evidence failed',
            measured: null,
            tolerance: null,
          }],
          issuesOmitted: 0,
          caveat:
            'Advisory seam evidence was unavailable for this shot request; unsampled frames are never inferred.',
        }
      }
    }
  }
  return {
    ok: true,
    revision,
    width: frame.width,
    height: frame.height,
    png: bytesToBase64(png),
    framing,
    rasterProjection,
    renderHeadingDegrees,
    viewMatrix: [...viewMatrix],
    projectionMatrix: [...projectionMatrix],
    ...(physicalCamera !== undefined && options.camera === undefined
      ? { camera: physicalCamera }
      : {}),
    ...(fixedCamera !== undefined ? { fixedCamera } : {}),
    ...(animatedCamera !== undefined ? { animatedCamera } : {}),
    ...(sequenceCamera === undefined ? {} : { sequenceCamera }),
    ...(seam === undefined ? {} : { seam }),
    ...(isolatedNodeIds === undefined ? {} : { isolatedNodeIds }),
    ...(propertyApplication.report === null
      ? {}
      : { propertyOverlay: propertyApplication.report }),
    ...(fixedCamera !== undefined && resolvedCameraId !== undefined
      ? { cameraId: resolvedCameraId }
      : {}),
    ditheredLighting: effectiveDitheredLighting,
    antialias: effectiveAntialias,
    outline: effectiveOutline,
    ...(glowReport === undefined ? {} : { glow: glowReport }),
    ...(request.visiblePixelMasks === true
      ? {
          rasterPivot: { ...turntablePivot },
          rasterAngleDegrees: turntableAnglesDegrees[0] ?? 0,
        }
      : {}),
    ...(missingVisiblePixelTargets === undefined ? {} : { missingVisiblePixelTargets }),
    ...(visiblePixelsData === undefined ? {} : { visiblePixels: visiblePixelsData }),
    ...(appearanceSummary === undefined ? {} : { appearance: appearanceSummary }),
    ...(request.visiblePixelMasks === true
      ? {
          baselineMetrics: collectBaselineMetrics(
            document,
            poseOverrides,
            effectiveVisiblePixelTargets ?? [],
          ),
        }
      : {}),
    ...singlePlanMetadata,
  }
}

/**
 * Pure camera/framing resolution for one prepared contact cell: mirrors the
 * renderer path without allocating WebGL or pixels so `shot-plan` and the
 * rendered sheet return matching matrices (FL8.16).
 */
function computePreparedCellMetadata(
  document: ProjectDocument,
  prepared: PreparedContactCell,
) {
  const cellRequest = prepared.cellRequest
  const poseOverrides = clipPoseOverrides(document, cellRequest)
  // M03 parity: shot-plan framing excludes the same lane-hidden parts the
  // renderer hides (materials do not affect bounds).
  const cellPropertyApplication = propertyApplicationForRequest(document, cellRequest)
  const padding = cellRequest.padding ?? DEFAULT_SCENE_RENDER_PADDING
  const zoom = cellRequest.zoom ?? DEFAULT_SCENE_RENDER_ZOOM
  const hasTargets = (cellRequest.targetPartIds?.length ?? 0)
    + (cellRequest.targetGroupIds?.length ?? 0) > 0
  let framingBounds: Box3 | null
  if (hasTargets) {
    const partIds = resolveTargetPartIds(
      document,
      cellRequest.targetPartIds ?? [],
      cellRequest.targetGroupIds ?? [],
    )
    framingBounds = posedBoundsForPartIds(document, new Set(partIds), poseOverrides)
    if (framingBounds === null) {
      throw new SceneRenderError(
        'empty-scene',
        'The render_scene targets contain no visible geometry to frame.',
      )
    }
  } else {
    framingBounds = visiblePosedBounds(document, cellPropertyApplication.hiddenPartIds, poseOverrides)
    if (framingBounds === null) {
      throw new SceneRenderError(
        'empty-scene',
        'The committed project has no visible geometry to render.',
      )
    }
  }
  const boundsInput = {
    min: { x: framingBounds.min.x, y: framingBounds.min.y, z: framingBounds.min.z },
    max: { x: framingBounds.max.x, y: framingBounds.max.y, z: framingBounds.max.z },
  }
  let framing: CameraFraming | OrthographicCameraFraming =
    cellRequest.projection === 'orthographic'
      ? computeOrthographicFraming({
          bounds: boundsInput,
          aspect: cellRequest.width / cellRequest.height,
          yawDegrees: -cellRequest.yawDegrees,
          tiltDegrees: cellRequest.tiltDegrees,
          padding,
          zoom,
          width: cellRequest.width,
          height: cellRequest.height,
        })
      : computeCameraFraming({
          bounds: boundsInput,
          aspect: cellRequest.width / cellRequest.height,
          yawDegrees: -cellRequest.yawDegrees,
          tiltDegrees: cellRequest.tiltDegrees,
          padding,
          zoom,
          fovDegrees: cellRequest.fovDegrees,
        })

  // Named cameras (static record or prepared animated explicit pose) use
  // the explicit fixed-camera branch, matching renderScenePng.
  let explicitRequest: SceneRenderFixedCameraRequest | undefined = cellRequest.camera
  if (explicitRequest === undefined && cellRequest.cameraId !== undefined) {
    const record = namedCameras(document).find(
      (candidate) => candidate.id === cellRequest.cameraId,
    )
    if (record === undefined) {
      throw new SceneRenderError(
        'unknown-camera',
        `unknown camera "${cellRequest.cameraId}"`,
      )
    }
    const pose = resolveNamedCameraPose(record)
    explicitRequest = {
      position: { ...pose.position },
      target: { ...pose.target },
      ...(pose.up === undefined ? {} : { up: { ...pose.up } }),
      ...(pose.projection === undefined ? {} : { projection: pose.projection }),
      ...(pose.fovDegrees === undefined ? {} : { fovDegrees: pose.fovDegrees }),
      ...(pose.orthoHeight === undefined ? {} : { orthoHeight: pose.orthoHeight }),
      ...(pose.shift === undefined ? {} : { shift: { ...pose.shift } }),
      ...(pose.near === undefined ? {} : { near: pose.near }),
      ...(pose.far === undefined ? {} : { far: pose.far }),
    }
  }

  const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
    ?? framingBounds
  let physicalCamera: SceneRenderPhysicalCamera | undefined
  let fixedCamera: SceneRenderFixedCamera | undefined
  let turntableCamera: TurntablePerspectiveCameraOptions | undefined
  let fixedOrthographicCamera: TurntableFixedOrthographicCameraOptions | undefined
  let headingDegrees = cellRequest.yawDegrees
  const pitchDegrees = cellRequest.tiltDegrees

  if (explicitRequest === undefined && cellRequest.cameraMode === 'physical'
    && cellRequest.projection !== 'orthographic') {
    const base = framing as CameraFraming
    const aspect = cellRequest.width / cellRequest.height
    const fovDegrees = cellRequest.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES
    const distance = fitPerspectiveDistance(base.radius, fovDegrees, aspect) / zoom
    const editorYaw = (-cellRequest.yawDegrees * Math.PI) / 180
    const tilt = (cellRequest.tiltDegrees * Math.PI) / 180
    const center: Vec3 = { x: base.center[0], y: base.center[1], z: base.center[2] }
    const position: Vec3 = orbitCameraPosition({
      target: center,
      yawRadians: editorYaw,
      tiltRadians: tilt,
      distance,
    })
    const up: Vec3 = {
      x: Math.sin(tilt) * Math.sin(editorYaw),
      y: Math.cos(tilt),
      z: Math.sin(tilt) * Math.cos(editorYaw),
    }
    const closest = distance - base.radius
    const near = closest > 0 ? closest / 2 : distance * 0.05
    const far = (distance + base.radius) * 2
    physicalCamera = {
      mode: 'physical',
      fovDegrees,
      aspect,
      position,
      target: center,
      up,
      distance,
      near,
      far,
    }
    framing = { ...base, position: [position.x, position.y, position.z], distance, near, far }
    turntableCamera = {
      fovDegrees,
      aspect,
      position,
      target: center,
      up,
      near,
      far,
    }
    headingDegrees = 0
  }

  if (explicitRequest !== undefined) {
    const requested = explicitRequest
    const projection = requested.projection
      ?? (requested.orthoHeight !== undefined ? 'orthographic' : 'perspective')
    const aspect = cellRequest.width / cellRequest.height
    const up: Vec3 = requested.up ?? { x: 0, y: 1, z: 0 }
    const manualClip = requested.near !== undefined || requested.far !== undefined
    if (
      manualClip
      && (requested.near === undefined
        || requested.far === undefined
        || !Number.isFinite(requested.near)
        || !Number.isFinite(requested.far)
        || !(requested.near > 0)
        || !(requested.far > requested.near))
    ) {
      throw new SceneRenderError(
        'invalid-arguments',
        'Camera clip range requires finite near > 0 and far > near.',
      )
    }
    const shift = requested.shift === undefined
      ? undefined
      : { x: requested.shift.x, y: requested.shift.y }
    const clip = manualClip
      ? {
          near: requested.near!,
          far: requested.far!,
          distance: Math.hypot(
            requested.target.x - requested.position.x,
            requested.target.y - requested.position.y,
            requested.target.z - requested.position.z,
          ),
        }
      : deriveSceneClipRange(requested.position, requested.target, restBounds)
    fixedCamera = {
      mode: 'explicit',
      projection,
      position: { ...requested.position },
      target: { ...requested.target },
      up: { ...up },
      aspect,
      distance: clip.distance,
      near: clip.near,
      far: clip.far,
      fovDegrees: projection === 'perspective'
        ? (requested.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES)
        : null,
      orthoHeight: projection === 'orthographic'
        ? (requested.orthoHeight ?? null)
        : null,
      shift: shift === undefined ? { x: 0, y: 0 } : { ...shift },
      ...(manualClip ? { manualDepth: true as const } : {}),
    }
    if (projection === 'perspective') {
      turntableCamera = {
        fovDegrees: fixedCamera.fovDegrees!,
        aspect,
        position: fixedCamera.position,
        target: fixedCamera.target,
        up: fixedCamera.up,
        near: clip.near,
        far: clip.far,
        ...(shift === undefined ? {} : { shift }),
      }
    } else {
      fixedOrthographicCamera = {
        height: fixedCamera.orthoHeight!,
        aspect,
        position: fixedCamera.position,
        target: fixedCamera.target,
        up: fixedCamera.up,
        near: clip.near,
        far: clip.far,
        ...(shift === undefined ? {} : { shift }),
      }
    }
    headingDegrees = cellRequest.yawDegrees
  }

  const turntableFraming = planTurntableFraming({
    bounds: framingBounds,
    tiltDegrees: pitchDegrees,
    anglesDegrees: [headingDegrees],
    cellWidth: cellRequest.width,
    cellHeight: cellRequest.height,
    pixelsPerUnitScale: zoom / (1 + padding),
  })
  const fixedPlan = planFixedShotCamera(
    {
      ...(turntableCamera === undefined ? {} : { camera: turntableCamera }),
      ...(fixedOrthographicCamera === undefined
        ? {}
        : { fixedOrthographicCamera }),
    },
    cellRequest.width,
    cellRequest.height,
    framingBounds,
  )
  const camera = buildFixedShotCamera({
    plan: fixedPlan,
    framing: turntableFraming,
    tiltDegrees: pitchDegrees,
    cellWidth: cellRequest.width,
    cellHeight: cellRequest.height,
  })
  const framingYaw = typeof (framing as { yawDegrees?: unknown }).yawDegrees === 'number'
    ? (framing as { yawDegrees: number }).yawDegrees
    : 0
  const renderHeadingDegrees = explicitRequest === undefined
    ? (framingYaw === 0 ? 0 : -framingYaw)
    : (cellRequest.yawDegrees === 0 ? 0 : cellRequest.yawDegrees)
  return {
    framing,
    ...(physicalCamera === undefined ? {} : { camera: physicalCamera }),
    ...(fixedCamera === undefined ? {} : { fixedCamera }),
    renderHeadingDegrees,
    rasterProjection: fixedPlan.rasterProjection,
    viewMatrix: [...camera.matrixWorldInverse.elements],
    projectionMatrix: [...camera.projectionMatrix.elements],
  }
}

/**
 * Read-only validated shot plan (FL8.16): resolves each contact-sheet cell's
 * camera/frame pair, exact matrices, gate, output clock timing, coverage and
 * normalized dialog settings without allocating WebGL or PNG pixels.
 */
export function computeShotPlan(
  document: ProjectDocument,
  request: SceneRenderRequest,
  clearance?: { subjectIds: string[]; safeInset?: number; hiddenPartIds: ReadonlySet<string> },
): SceneShotPlanMetadata & { cells: SceneShotPlanCell[]; clearance?: ShotClearanceReport } {
  if (request.views === undefined || request.views.length === 0) {
    throw new SceneRenderError(
      'invalid-arguments',
      'shot-plan requires between 1 and 9 contact-sheet views.',
    )
  }
  const layout = contactSheetLayout(
    request.views.length,
    request.columns,
    request.width,
    request.height,
  )
  const prepared = prepareContactSheetCells(document, request)
  const gifPlan = planShotExportForRequest(document, request)
  const cells: SceneShotPlanCell[] = prepared.map((preparedCell, index) => {
    const entry = preparedCell.entry
    const metadata = computePreparedCellMetadata(document, preparedCell)
    const column = index % layout.columns
    const row = Math.floor(index / layout.columns)
    const source: SceneShotPlanCell['source'] =
      preparedCell.source !== undefined
        ? {
            kind: 'sequence',
            cameraId: preparedCell.source.cameraId,
            animated: preparedCell.source.animated,
          }
        : entry.view !== undefined
          ? { kind: 'view', view: entry.view }
          : {
              kind: 'camera',
              cameraId: entry.cameraId!,
              animated: preparedCell.animated,
            }
    return {
      index,
      column,
      row,
      x: column * request.width,
      y: row * request.height,
      width: request.width,
      height: request.height,
      ...(entry.view === undefined ? {} : { view: entry.view }),
      ...(preparedCell.cameraId === undefined ? {} : { cameraId: preparedCell.cameraId }),
      ...(preparedCell.clipId === undefined ? {} : { clipId: preparedCell.clipId }),
      frame: preparedCell.frame ?? null,
      animated: preparedCell.animated,
      source,
      ...metadata,
    }
  })
  const sheet = {
    width: layout.width,
    height: layout.height,
    columns: layout.columns,
    rows: layout.rows,
  }
  let report: ShotClearanceReport | undefined
  if (clearance) {
    const source = cells[0].source
    if (cells.length !== 1 || source.kind === 'view') {
      throw new SceneRenderError('invalid-arguments', 'Clearance requires one saved camera or sequence.')
    }
    report = planShotClearance({
      ...clearance, document, clip: gifPlan.clip, schedule: gifPlan.schedule,
      source: source.kind === 'sequence' ? { kind: 'sequence' } : source,
      width: gifPlan.width, height: gifPlan.height,
    })
  }
  return {
    ...(report ? { clearance: report } : {}),
    ...buildShotPlanMetadata(request, gifPlan, cells, sheet),
    cells,
  }
}

/** Normalized `frameNodes` view-action arguments (editor-camera convention). */
export interface FrameNodesRequest {
  targetPartIds?: string[]
  targetGroupIds?: string[]
  padding: number
  zoom: number
  view?: SceneRenderViewName
  /** Editor-camera orbit yaw (explicit) or preset yaw; not render heading. */
  yawDegrees: number
  tiltDegrees: number
  aspect?: number
}

const FRAME_NODES_FIELDS = new Set([
  'targetPartIds', 'targetGroupIds', 'padding', 'zoom', 'view',
  'yawDegrees', 'tiltDegrees', 'aspect',
])

/** Validate `frameNodes` arguments; bounds/target resolution happens after. */
export function parseFrameNodesRequest(value: unknown): FrameNodesRequest {
  if (!isRecord(value)) {
    throw new SceneRenderError('invalid-arguments', 'frameNodes arguments must be an object.')
  }
  for (const key of Object.keys(value)) {
    if (!FRAME_NODES_FIELDS.has(key)) {
      throw new SceneRenderError('invalid-arguments', `frameNodes does not accept field "${key}".`)
    }
  }
  const view = requireView(value.view)
  const preset = view === undefined ? undefined : SCENE_RENDER_VIEW_PRESETS[view]
  const yawDegrees = value.yawDegrees !== undefined
    ? requireAngle(value.yawDegrees, 'yawDegrees', 0)
    : preset?.yawDegrees ?? 0
  const tiltDegrees = value.tiltDegrees !== undefined
    ? requireAngle(value.tiltDegrees, 'tiltDegrees', DEFAULT_SCENE_RENDER_TILT_DEGREES)
    : preset?.tiltDegrees ?? DEFAULT_SCENE_RENDER_TILT_DEGREES
  const targetPartIds = requireIdList(value.targetPartIds, 'targetPartIds')
  const targetGroupIds = requireIdList(value.targetGroupIds, 'targetGroupIds')
  if ((targetPartIds !== undefined || targetGroupIds !== undefined)
    && (targetPartIds?.length ?? 0) + (targetGroupIds?.length ?? 0) === 0) {
    throw new SceneRenderError(
      'invalid-arguments',
      'frameNodes targetPartIds/targetGroupIds must name at least one target when supplied.',
    )
  }
  let aspect: number | undefined
  if (value.aspect !== undefined) {
    if (typeof value.aspect !== 'number' || !Number.isFinite(value.aspect) || value.aspect <= 0) {
      throw new SceneRenderError('invalid-arguments', 'frameNodes.aspect must be finite and positive.')
    }
    aspect = value.aspect
  }
  return {
    ...(targetPartIds === undefined ? {} : { targetPartIds }),
    ...(targetGroupIds === undefined ? {} : { targetGroupIds }),
    padding: requirePadding(value.padding),
    zoom: requireZoom(value.zoom),
    ...(view === undefined ? {} : { view }),
    yawDegrees,
    tiltDegrees,
    ...(aspect === undefined ? {} : { aspect }),
  }
}

export type FrameNodesFailureCode =
  | 'invalid-arguments'
  | 'unknown-part'
  | 'unknown-group'
  | 'empty-scene'
  | 'unsupported-host'
  | 'no-saved-view'
  | 'host-failed'

export type FrameNodesResult =
  | {
      ok: true
      framing: CameraFraming
      /** Camera position applied to the host (plain vec3). */
      position: Vec3
      /** Controls target applied to the host (framing center). */
      target: Vec3
      applied: true
    }
  | {
      ok: false
      code: FrameNodesFailureCode
      message: string
      /** Present whenever framing was computable before the failure. */
      framing?: CameraFraming
    }

export interface RestoreViewSuccess {
  ok: true
  /**
   * Camera state reapplied to the host. Optional lens fields mirror the
   * saved editor pose (R05) and are omitted for legacy saves.
   */
  cameraState: {
    position: Vec3
    target: Vec3
    fovDegrees?: number
    projection?: 'perspective' | 'orthographic'
    orthoHeight?: number
  }
}

export type RestoreViewResult =
  | RestoreViewSuccess
  | { ok: false; code: FrameNodesFailureCode; message: string }

// --- Visible-pixel counting (V09): flat ID rasterization against the
// whole visible depth buffer. Kept in a separable region at EOF.

interface ClipVertexV09 {
  x: number
  y: number
  z: number
  w: number
}

const FRUSTUM_PLANES_V09: ReadonlyArray<(p: ClipVertexV09) => number> = [
  (p) => p.x + p.w,
  (p) => -p.x + p.w,
  (p) => p.y + p.w,
  (p) => -p.y + p.w,
  (p) => p.z + p.w,
  (p) => -p.z + p.w,
]

function clipPolygonV09(polygon: ClipVertexV09[]): ClipVertexV09[] {
  let current = polygon
  for (const plane of FRUSTUM_PLANES_V09) {
    if (current.length === 0) break
    const clipped: ClipVertexV09[] = []
    for (let index = 0; index < current.length; index += 1) {
      const point = current[index]
      const previous = current[(index + current.length - 1) % current.length]
      const pointDistance = plane(point)
      const previousDistance = plane(previous)
      const pointInside = pointDistance >= 0
      const previousInside = previousDistance >= 0
      if (pointInside !== previousInside) {
        const t = previousDistance / (previousDistance - pointDistance)
        clipped.push({
          x: previous.x + (point.x - previous.x) * t,
          y: previous.y + (point.y - previous.y) * t,
          z: previous.z + (point.z - previous.z) * t,
          w: previous.w + (point.w - previous.w) * t,
        })
      }
      if (pointInside) clipped.push(point)
    }
    current = clipped
  }
  return current
}

/**
 * Count visible sample pixels per requested target (V09) by flat ID
 * rasterization: every visible part's fan triangles are posed,
 * pivot-rotated like the turntable capture, clipped in homogeneous
 * space, and rasterized at the sample resolution with a depth buffer
 * over the ENTIRE visible scene (unselected geometry occludes).
 * Sample size is capped at 256 on the longest side.
 */
/** Rasterize posed triangles into a per-pixel owner buffer (V09/V02). */
function rasterizeOwnersV09(
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  camera: {
    viewMatrix: readonly number[]
    projectionMatrix: readonly number[]
    pivot: Vec3
    angleDegrees: number
  },
  sampleWidth: number,
  sampleHeight: number,
  onlyParts: ReadonlySet<string> | null,
): Int32Array {
  const view = camera.viewMatrix
  const proj = camera.projectionMatrix
  const vp = new Array<number>(16).fill(0)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) sum += proj[k * 4 + row] * view[col * 4 + k]
      vp[col * 4 + row] = sum
    }
  }
  const angleRad = (camera.angleDegrees * Math.PI) / 180
  const cos = Math.cos(angleRad)
  const sin = Math.sin(angleRad)
  const pivot = camera.pivot
  const pivotTransform = (p: Vec3): Vec3 => {
    const rx = p.x - pivot.x
    const rz = p.z - pivot.z
    return {
      x: pivot.x + rx * cos + rz * sin,
      y: p.y,
      z: pivot.z + (-rx * sin + rz * cos),
    }
  }
  const owners = new Int32Array(sampleWidth * sampleHeight)
  const depths = new Float32Array(sampleWidth * sampleHeight).fill(Number.POSITIVE_INFINITY)
  const partIndexById = new Map(document.parts.map((part, index) => [part.id, index + 1]))

  const rasterizeTriangle = (
    a: ClipVertexV09,
    b: ClipVertexV09,
    c: ClipVertexV09,
    owner: number,
  ): void => {
    if (!(a.w > 0) || !(b.w > 0) || !(c.w > 0)) return
    const pts = [a, b, c].map((p) => ({ x: p.x / p.w, y: p.y / p.w, z: p.z / p.w }))
    const minPx = Math.max(
      0,
      Math.floor(((Math.min(pts[0].x, pts[1].x, pts[2].x) + 1) / 2) * sampleWidth),
    )
    const maxPx = Math.min(
      sampleWidth - 1,
      Math.floor(((Math.max(pts[0].x, pts[1].x, pts[2].x) + 1) / 2) * sampleWidth),
    )
    const minPy = Math.max(
      0,
      Math.floor(((1 - Math.max(pts[0].y, pts[1].y, pts[2].y)) / 2) * sampleHeight),
    )
    const maxPy = Math.min(
      sampleHeight - 1,
      Math.floor(((1 - Math.min(pts[0].y, pts[1].y, pts[2].y)) / 2) * sampleHeight),
    )
    const [p0, p1, p2] = pts
    const denom = (p1.y - p2.y) * (p0.x - p2.x) + (p2.x - p1.x) * (p0.y - p2.y)
    if (denom === 0) return
    for (let py = minPy; py <= maxPy; py += 1) {
      const ny = 1 - ((py + 0.5) * 2) / sampleHeight
      for (let px = minPx; px <= maxPx; px += 1) {
        const nx = ((px + 0.5) * 2) / sampleWidth - 1
        const w0 = ((p1.y - p2.y) * (nx - p2.x) + (p2.x - p1.x) * (ny - p2.y)) / denom
        const w1 = ((p2.y - p0.y) * (nx - p2.x) + (p0.x - p2.x) * (ny - p2.y)) / denom
        const w2 = 1 - w0 - w1
        if (w0 < 0 || w1 < 0 || w2 < 0) continue
        const depth = w0 * p0.z + w1 * p1.z + w2 * p2.z
        const index = py * sampleWidth + px
        if (depth < depths[index]) {
          depths[index] = depth
          owners[index] = owner
        }
      }
    }
  }

  for (const part of document.parts) {
    if (onlyParts !== null && !onlyParts.has(part.id)) continue
    const owner = partIndexById.get(part.id) ?? 0
    const matrix = createNodeWorldMatrix(part, document, poseOverrides)
    const worldOf = (vertexId: string): Vec3 | null => {
      const vertex = part.mesh.vertices.find((candidate) => candidate.id === vertexId)
      if (vertex === undefined) return null
      const p = vertex.position
      const wx =
        matrix.elements[0] * p.x + matrix.elements[4] * p.y + matrix.elements[8] * p.z + matrix.elements[12]
      const wy =
        matrix.elements[1] * p.x + matrix.elements[5] * p.y + matrix.elements[9] * p.z + matrix.elements[13]
      const wz =
        matrix.elements[2] * p.x + matrix.elements[6] * p.y + matrix.elements[10] * p.z + matrix.elements[14]
      return pivotTransform({ x: wx, y: wy, z: wz })
    }
    for (const face of part.mesh.faces) {
      const loop: ClipVertexV09[] = []
      let complete = true
      for (const vertexId of face.vertexIds) {
        const world = worldOf(vertexId)
        if (world === null) {
          complete = false
          break
        }
        loop.push({
          x: vp[0] * world.x + vp[4] * world.y + vp[8] * world.z + vp[12],
          y: vp[1] * world.x + vp[5] * world.y + vp[9] * world.z + vp[13],
          z: vp[2] * world.x + vp[6] * world.y + vp[10] * world.z + vp[14],
          w: vp[3] * world.x + vp[7] * world.y + vp[11] * world.z + vp[15],
        })
      }
      if (!complete || loop.length < 3) continue
      const polygon = clipPolygonV09(loop)
      for (let i = 1; i + 1 < polygon.length; i += 1) {
        rasterizeTriangle(polygon[0], polygon[i], polygon[i + 1], owner)
      }
    }
  }
  return owners
}

function partHasAlphaApproximation(document: ProjectDocument, partId: string): boolean {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) return false
  return part.mesh.faces.some((face) => {
    if (face.alphaCutoff !== undefined) return true
    const materialId = face.materialId ?? null
    if (materialId === null) return false
    const record = (document.materials ?? []).find(
      (candidate) => candidate.id === materialId,
    )
    return (
      record?.alphaMode === 'BLEND' ||
      record?.alphaMode === 'MASK' ||
      record?.alphaCutoff !== undefined
    )
  })
}

/** Resolve target ids to their part sets, rejecting unknown or ambiguous ids. */
function resolveVisiblePixelTargets(
  document: ProjectDocument,
  targetIds: readonly string[],
): Map<string, Set<string>> {
  const targetParts = new Map<string, Set<string>>()
  for (const id of targetIds) {
    const partMatch = document.parts.some((part) => part.id === id)
    const groupMatch = document.groups.some((group) => group.id === id)
    if (partMatch && groupMatch) {
      throw new SceneRenderError(
        'unknown-node',
        `render_scene visiblePixelTargets id "${id}" is ambiguous: matches both a part and a group.`,
      )
    }
    if (partMatch) {
      targetParts.set(id, new Set([id]))
    } else if (groupMatch) {
      targetParts.set(id, new Set(collectGroupPartIds(document, id)))
    } else {
      throw new SceneRenderError(
        'unknown-part',
        `render_scene visiblePixelTargets names unknown part or group "${id}".`,
      )
    }
  }
  return targetParts
}

function emptyBaselineCounts(): SceneBaselineCounts {
  return {
    partCount: 0,
    groupCount: 0,
    faceCount: 0,
    paintableFaceCount: 0,
    clipCount: 0,
    materialCount: 0,
    vertexCount: 0,
    triangleCount: 0,
    mappedFaceCount: 0,
    normalMappedFaceCount: 0,
  }
}

function emptyBaselineSurface(
  faceCount: number,
  unmeasuredReason: string | null,
): SceneBaselineSurface {
  return {
    unit: 'square-meters',
    measuredArea: 0,
    mappedArea: 0,
    mappedAreaFraction: null,
    normalMappedArea: 0,
    normalMappedAreaFraction: null,
    faceCount,
    mappedFaceCount: 0,
    paintableFaceCount: 0,
    normalMappedFaceCount: 0,
    unmeasuredReason,
  }
}

/**
 * Measured baseline metrics for the requested targets and whole scene:
 * resolved part membership, geometry counts and world-space mapped /
 * normal-mapped surface area fractions at the sampled pose. Read-only.
 */
export function collectBaselineMetrics(
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  targetIds: readonly string[],
): SceneBaselineMetrics {
  const measureParts = (
    parts: readonly ProjectDocument['parts'][number][],
    options: { scene: boolean },
  ): { counts: SceneBaselineCounts; surface: SceneBaselineSurface } => {
    const counts = emptyBaselineCounts()
    if (options.scene) {
      counts.groupCount = document.groups.length
      counts.clipCount = document.clips.length
      counts.materialCount = document.materials?.length ?? 0
    } else {
      const materialIds = new Set<string>()
      for (const part of parts) {
        for (const face of part.mesh.faces) {
          const materialId = face.materialId ?? null
          if (materialId !== null) materialIds.add(materialId)
        }
      }
      counts.materialCount = materialIds.size
    }
    const totals = measureWorldSurface(document, parts, poseOverrides)
    counts.partCount = totals.partCount
    counts.vertexCount = totals.vertexCount
    counts.faceCount = totals.faceCount
    counts.triangleCount = totals.triangleCount
    counts.paintableFaceCount = totals.paintableFaceCount
    counts.mappedFaceCount = totals.mappedFaceCount
    counts.normalMappedFaceCount = totals.normalMappedFaceCount
    const measuredArea = totals.measuredArea
    const mappedArea = totals.mappedArea
    const normalMappedArea = totals.normalMappedArea
    const faceCount = totals.faceCount
    const unmeasuredReason =
      faceCount === 0
        ? parts.length === 0
          ? 'no-member-parts'
          : 'no-faces'
        : measuredArea <= 0
          ? 'zero-surface-area'
          : null
    const surface: SceneBaselineSurface = {
      unit: 'square-meters',
      measuredArea: roundSurfaceValue(measuredArea),
      mappedArea: roundSurfaceValue(mappedArea),
      mappedAreaFraction:
        measuredArea > 0 ? roundSurfaceValue(mappedArea / measuredArea) : null,
      normalMappedArea: roundSurfaceValue(normalMappedArea),
      normalMappedAreaFraction:
        measuredArea > 0 ? roundSurfaceValue(normalMappedArea / measuredArea) : null,
      faceCount,
      mappedFaceCount: totals.mappedFaceCount,
      paintableFaceCount: totals.paintableFaceCount,
      normalMappedFaceCount: totals.normalMappedFaceCount,
      unmeasuredReason,
    }
    return { counts, surface }
  }

  const scene = measureParts(document.parts, { scene: true })
  const targetParts = targetIds.length === 0
    ? new Map<string, Set<string>>()
    : resolveVisiblePixelTargets(document, targetIds)
  const partById = new Map(document.parts.map((part) => [part.id, part] as const))
  const targets: Record<string, SceneBaselineTargetMetrics> = {}
  const scopeSet = new Set<string>()
  for (const targetId of targetIds) {
    const memberSet = targetParts.get(targetId) ?? new Set<string>()
    const memberParts: ProjectDocument['parts'][number][] = []
    for (const part of document.parts) {
      if (memberSet.has(part.id)) memberParts.push(part)
    }
    const kind: 'part' | 'group' = partById.has(targetId) ? 'part' : 'group'
    const measured = measureParts(memberParts, { scene: false })
    targets[targetId] = {
      kind,
      memberPartIds: memberParts.map((part) => part.id),
      counts: measured.counts,
      surface: measured.surface,
    }
    for (const partId of memberSet) {
      scopeSet.add(partId)
    }
  }
  const scopeParts = document.parts.filter((part) => scopeSet.has(part.id))
  const scopeMeasured = targetIds.length === 0
    ? {
        counts: emptyBaselineCounts(),
        surface: emptyBaselineSurface(0, 'no-targets'),
      }
    : measureParts(scopeParts, { scene: false })
  return {
    scope: {
      targetIds: [...targetIds],
      counts: scopeMeasured.counts,
      surface: scopeMeasured.surface,
    },
    targets,
    scene,
  }
}

export function countVisiblePixels(
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  camera: {
    viewMatrix: readonly number[]
    projectionMatrix: readonly number[]
    pivot: Vec3
    angleDegrees: number
  },
  targetIds: readonly string[],
  width: number,
  height: number,
  includeMasks = false,
  appearanceContext?: {
    frame: TurntableFrame
    lighting: SceneAppearanceLighting
  },
  deliberateCropTargets?: ReadonlySet<string>,
): {
  sampleWidth: number
  sampleHeight: number
  counts: Record<string, number>
  silhouettes: Record<string, number>
  visibility: Record<
    string,
    {
      visiblePixels: number
      silhouettePixels: number
      visibilityRatio: number | null
      approximate: boolean
    }
  >
  caveats: string[]
  masks?: {
    encoding: 'bits-base64'
    scene: string
    visible: Record<string, string>
    silhouette: Record<string, string>
  }
  composition?: SceneCompositionEvidence
  appearance?: SceneAppearanceSummary
} {
  const targetParts = targetIds.length === 0
    ? new Map<string, Set<string>>()
    : resolveVisiblePixelTargets(document, targetIds)

  const scale = Math.min(1, 256 / Math.max(width, height))
  const sampleWidth = Math.max(1, Math.round(width * scale))
  const sampleHeight = Math.max(1, Math.round(height * scale))
  const partIdByIndex = new Map(
    document.parts.map((part, index) => [index + 1, part.id]),
  )
  const countOwners = (owners: Int32Array): Record<string, number> => {
    const result: Record<string, number> = {}
    for (const id of targetIds) result[id] = 0
    for (let index = 0; index < owners.length; index += 1) {
      const owner = owners[index]
      if (owner === 0) continue
      const partId = partIdByIndex.get(owner)
      if (partId === undefined) continue
      for (const [targetId, partSet] of targetParts) {
        if (partSet.has(partId)) result[targetId] += 1
      }
    }
    return result
  }
  const maskBytesFor = (
    owners: Int32Array,
    partSet: ReadonlySet<string> | null,
  ): Uint8Array => {
    const bytes = new Uint8Array(Math.ceil((sampleWidth * sampleHeight) / 8))
    for (let index = 0; index < owners.length; index += 1) {
      const owner = owners[index]
      if (owner === 0) continue
      let covered = true
      if (partSet !== null) {
        const partId = partIdByIndex.get(owner)
        covered = partId !== undefined && partSet.has(partId)
      }
      if (!covered) continue
      bytes[index >> 3] |= 1 << (7 - (index & 7))
    }
    return bytes
  }
  const maskOwners = (
    owners: Int32Array,
    partSet: ReadonlySet<string> | null,
  ): string => bytesToBase64(maskBytesFor(owners, partSet))
  const fnv1a64Hex = (bytes: Uint8Array): string => {
    let hash = 0xcbf29ce484222325n
    const prime = 0x100000001b3n
    const mask = 0xffffffffffffffffn
    for (const byte of bytes) {
      hash ^= BigInt(byte)
      hash = (hash * prime) & mask
    }
    return hash.toString(16).padStart(16, '0')
  }

  const allOwners = rasterizeOwnersV09(
    document,
    poseOverrides,
    camera,
    sampleWidth,
    sampleHeight,
    null,
  )
  const counts = countOwners(allOwners)
  const sceneMask = includeMasks ? maskOwners(allOwners, null) : ''
  const visibleMasks: Record<string, string> = {}
  for (const [targetId, partSet] of targetParts) {
    if (includeMasks) visibleMasks[targetId] = maskOwners(allOwners, partSet)
  }
  // Isolated silhouettes: one pass per target with only its parts
  // drawn, so fellow targets cannot occlude each other either.
  const silhouettes: Record<string, number> = {}
  const silhouetteMasks: Record<string, string> = {}
  const isolatedOwnersByTarget = new Map<string, Int32Array>()
  for (const id of targetIds) {
    const isolatedOwners = rasterizeOwnersV09(
      document,
      poseOverrides,
      camera,
      sampleWidth,
      sampleHeight,
      targetParts.get(id) ?? new Set<string>(),
    )
    isolatedOwnersByTarget.set(id, isolatedOwners)
    const isolated = countOwners(isolatedOwners)
    silhouettes[id] = isolated[id]
    if (includeMasks) {
      silhouetteMasks[id] = maskOwners(
        isolatedOwners,
        targetParts.get(id) ?? new Set<string>(),
      )
    }
  }

  const visibility: Record<
    string,
    {
      visiblePixels: number
      silhouettePixels: number
      visibilityRatio: number | null
      approximate: boolean
    }
  > = {}
  let alphaApproximated = false
  let subpixel = false
  for (const id of targetIds) {
    const visiblePixels = counts[id]
    const silhouettePixels = silhouettes[id]
    const alpha = [...(targetParts.get(id) ?? [])].some((partId) =>
      partHasAlphaApproximation(document, partId),
    )
    const approximate = alpha || (silhouettePixels > 0 && silhouettePixels < 4)
    if (alpha) alphaApproximated = true
    if (silhouettePixels > 0 && silhouettePixels < 4) subpixel = true
    visibility[id] = {
      visiblePixels,
      silhouettePixels,
      visibilityRatio: silhouettePixels === 0 ? null : visiblePixels / silhouettePixels,
      approximate,
    }
  }
  const caveats: string[] = []
  if (alphaApproximated) caveats.push('alpha-approximated')
  if (subpixel) caveats.push('subpixel-target')
  const roundComposition = (value: number): number => {
    const rounded = Math.round(value * 1_000_000) / 1_000_000
    return rounded === 0 ? 0 : rounded
  }
  let composition: SceneCompositionEvidence | undefined
  if (includeMasks) {
    const frame = appearanceContext?.frame
    const frameWidth = frame?.width ?? 0
    const frameHeight = frame?.height ?? 0
    const frameAvailable =
      frame !== undefined
      && frameWidth > 0
      && frameHeight > 0
      && frame.rgba.length >= frameWidth * frameHeight * 4
    const rgbaAt = (
      sampleX: number,
      sampleY: number,
    ): [number, number, number, number] => {
      if (!frameAvailable || frame === undefined) return [0, 0, 0, 0]
      const fx = Math.min(
        frameWidth - 1,
        Math.max(0, Math.floor(((sampleX + 0.5) * frameWidth) / sampleWidth)),
      )
      const fy = Math.min(
        frameHeight - 1,
        Math.max(0, Math.floor(((sampleY + 0.5) * frameHeight) / sampleHeight)),
      )
      const offset = (fy * frameWidth + fx) * 4
      return [
        frame.rgba[offset] ?? 0,
        frame.rgba[offset + 1] ?? 0,
        frame.rgba[offset + 2] ?? 0,
        frame.rgba[offset + 3] ?? 0,
      ]
    }
    const luminance = (r: number, g: number, b: number): number =>
      (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
    const totalSamplePixels = sampleWidth * sampleHeight
    const compositionTargets: Record<string, SceneCompositionTarget> = {}
    const compositionCaveats: string[] = []
    for (const id of targetIds) {
      const partSet = targetParts.get(id) ?? new Set<string>()
      const silhouetteOwners = isolatedOwnersByTarget.get(id) ?? allOwners
      const silhouetteMask = new Uint8Array(totalSamplePixels)
      const visibleMask = new Uint8Array(totalSamplePixels)
      for (let index = 0; index < totalSamplePixels; index += 1) {
        const silOwner = silhouetteOwners[index]
        const silPart = silOwner === 0 ? undefined : partIdByIndex.get(silOwner)
        if (silPart !== undefined && partSet.has(silPart)) {
          silhouetteMask[index] = 1
        }
        const visOwner = allOwners[index]
        const visPart = visOwner === 0 ? undefined : partIdByIndex.get(visOwner)
        if (visPart !== undefined && partSet.has(visPart)) {
          visibleMask[index] = 1
        }
      }
      let minPx = sampleWidth
      let minPy = sampleHeight
      let maxPx = -1
      let maxPy = -1
      let silhouetteCount = 0
      let visibleCount = 0
      for (let py = 0; py < sampleHeight; py += 1) {
        for (let px = 0; px < sampleWidth; px += 1) {
          const index = py * sampleWidth + px
          if (silhouetteMask[index] === 1) {
            silhouetteCount += 1
            if (px < minPx) minPx = px
            if (px > maxPx) maxPx = px
            if (py < minPy) minPy = py
            if (py > maxPy) maxPy = py
          }
          if (visibleMask[index] === 1) visibleCount += 1
        }
      }
      const silhouettePixels = silhouettes[id] ?? silhouetteCount
      const visiblePixels = counts[id] ?? visibleCount
      const alpha = [...partSet].some((partId) =>
        partHasAlphaApproximation(document, partId),
      )
      const hasSilhouette = silhouettePixels > 0 && maxPx >= 0 && maxPy >= 0
      const clippingEdges: Array<'left' | 'right' | 'top' | 'bottom'> = []
      if (hasSilhouette) {
        if (minPx === 0) clippingEdges.push('left')
        if (maxPx === sampleWidth - 1) clippingEdges.push('right')
        if (minPy === 0) clippingEdges.push('top')
        if (maxPy === sampleHeight - 1) clippingEdges.push('bottom')
      }
      const deliberateCrop = deliberateCropTargets?.has(id) === true
      const clipping = {
        clipped: clippingEdges.length > 0,
        edges: clippingEdges,
        deliberateCrop,
      }
      const occupiedBounds = hasSilhouette
        ? {
            minX: roundComposition(minPx / sampleWidth),
            minY: roundComposition(minPy / sampleHeight),
            maxX: roundComposition((maxPx + 1) / sampleWidth),
            maxY: roundComposition((maxPy + 1) / sampleHeight),
            width: roundComposition((maxPx - minPx + 1) / sampleWidth),
            height: roundComposition((maxPy - minPy + 1) / sampleHeight),
          }
        : null
      const edgeMargins = hasSilhouette
        ? {
            left: roundComposition(minPx / sampleWidth),
            right: roundComposition((sampleWidth - 1 - maxPx) / sampleWidth),
            top: roundComposition(minPy / sampleHeight),
            bottom: roundComposition((sampleHeight - 1 - maxPy) / sampleHeight),
            min: roundComposition(
              Math.min(
                minPx / sampleWidth,
                (sampleWidth - 1 - maxPx) / sampleWidth,
                minPy / sampleHeight,
                (sampleHeight - 1 - maxPy) / sampleHeight,
              ),
            ),
          }
        : null
      const visibleFraction = hasSilhouette
        ? roundComposition(visiblePixels / silhouettePixels)
        : null
      let edgeSamples = 0
      let unknownBackgroundEdges = 0
      let deltaSum = 0
      let minDelta = Number.POSITIVE_INFINITY
      let maxDelta = Number.NEGATIVE_INFINITY
      let contrastReason: SceneCompositionContrast['reason'] | undefined
      if (!frameAvailable) {
        contrastReason = 'frame-unavailable'
      } else if (!hasSilhouette) {
        contrastReason = 'zero-silhouette'
      } else {
        for (let py = 0; py < sampleHeight; py += 1) {
          for (let px = 0; px < sampleWidth; px += 1) {
            const index = py * sampleWidth + px
            if (visibleMask[index] !== 1) continue
            const neighbors: Array<[number, number]> = []
            if (px > 0) neighbors.push([px - 1, py])
            if (px + 1 < sampleWidth) neighbors.push([px + 1, py])
            if (py > 0) neighbors.push([px, py - 1])
            if (py + 1 < sampleHeight) neighbors.push([px, py + 1])
            for (const [nx, ny] of neighbors) {
              const neighborIndex = ny * sampleWidth + nx
              if (silhouetteMask[neighborIndex] === 1) continue
              edgeSamples += 1
              const inside = rgbaAt(px, py)
              const outside = rgbaAt(nx, ny)
              if (inside[3] < 255 || outside[3] < 255) {
                unknownBackgroundEdges += 1
                continue
              }
              const delta = Math.abs(
                luminance(inside[0], inside[1], inside[2])
                - luminance(outside[0], outside[1], outside[2]),
              )
              deltaSum += delta
              if (delta < minDelta) minDelta = delta
              if (delta > maxDelta) maxDelta = delta
            }
          }
        }
        if (edgeSamples === 0) {
          contrastReason = 'no-visible-silhouette-edge'
        } else if (unknownBackgroundEdges === edgeSamples) {
          contrastReason = 'unknown-background'
        }
      }
      const measuredEdges = edgeSamples - unknownBackgroundEdges
      const contrastMeasured =
        frameAvailable
        && hasSilhouette
        && measuredEdges > 0
        && minDelta !== Number.POSITIVE_INFINITY
      const contrast: SceneCompositionContrast = {
        status: contrastMeasured ? 'measured' : 'unmeasured',
        measure: 'mean-absolute-relative-luminance-delta',
        formula:
          'mean |L(inside)-L(outside)| over 4-neighbour visible-silhouette to non-silhouette frame pairs',
        edgeSamples,
        unknownBackgroundEdges,
        meanAbsoluteDelta: contrastMeasured
          ? roundComposition(deltaSum / measuredEdges)
          : null,
        minAbsoluteDelta: contrastMeasured
          ? roundComposition(minDelta)
          : null,
        maxAbsoluteDelta: contrastMeasured
          ? roundComposition(maxDelta)
          : null,
        ...(contrastReason === undefined ? {} : { reason: contrastReason }),
      }
      let transparentForegroundPixels = 0
      for (let index = 0; index < totalSamplePixels; index += 1) {
        if (silhouetteMask[index] !== 1 || visibleMask[index] === 1) continue
        const owner = allOwners[index]
        if (owner === 0) continue
        const ownerPart = partIdByIndex.get(owner)
        if (ownerPart === undefined || partSet.has(ownerPart)) continue
        if (partHasAlphaApproximation(document, ownerPart)) {
          transparentForegroundPixels += 1
        }
      }
      const flags: string[] = []
      if (!hasSilhouette) {
        flags.push('unmeasurable')
      } else if (visiblePixels === 0) {
        flags.push('occluded')
      }
      if (clipping.clipped) flags.push('clipped')
      if (clipping.clipped && deliberateCrop) flags.push('deliberate-crop')
      if (alpha) flags.push('transparent')
      if (transparentForegroundPixels > 0) flags.push('transparent-foreground')
      if (hasSilhouette && silhouettePixels > 0 && silhouettePixels < 4) {
        flags.push('subpixel-mask')
      }
      if (contrast.reason === 'unknown-background') {
        flags.push('unknown-background')
      }
      for (const flag of flags) {
        if (!compositionCaveats.includes(flag)) compositionCaveats.push(flag)
      }
      let status: SceneCompositionTarget['status']
      if (!hasSilhouette) status = 'unmeasurable'
      else if (visiblePixels === 0) status = 'occluded'
      else if (clipping.clipped) status = 'clipped'
      else status = 'measured'
      const silhouetteBytes = maskBytesFor(silhouetteOwners, partSet)
      const visibleBytes = maskBytesFor(allOwners, partSet)
      compositionTargets[id] = {
        status,
        occupiedBounds,
        edgeMargins,
        visibleFraction,
        visibleFrameFraction: roundComposition(
          visiblePixels / totalSamplePixels,
        ),
        occupiedFrameFraction: roundComposition(
          silhouettePixels / totalSamplePixels,
        ),
        silhouettePixels,
        visiblePixels,
        clipping,
        transparentForegroundPixels,
        flags,
        silhouetteMaskDigest: hasSilhouette
          ? fnv1a64Hex(silhouetteBytes)
          : null,
        visibleMaskDigest: visiblePixels > 0 ? fnv1a64Hex(visibleBytes) : null,
        contrast,
      }
    }
    composition = {
      unit: 'normalized-frame',
      coordinateSystem:
        'normalized 0..1 frame edges, origin top-left (x right, y down); occupiedBounds span [minPixel/width, (maxPixel+1)/width] at the sampled resolution',
      visibleFractionNote:
        'visibleFraction is visiblePixels/silhouettePixels; occupiedFrameFraction is silhouettePixels/(sampleWidth*sampleHeight)',
      contrastNote:
        'local luminance contrast is a descriptive per-frame measurement at silhouette edges; it is not a universal artistic score, transparent/unrendered background pixels yield unknown-background, and evidence covers only sampled frames and poses',
      sampleWidth,
      sampleHeight,
      targets: compositionTargets,
      caveats: compositionCaveats,
    }
  }
  let appearance: SceneAppearanceSummary | undefined
  if (appearanceContext !== undefined) {
    const frame = appearanceContext.frame
    const frameWidth = frame.width
    const frameHeight = frame.height
    const rgbAt = (sampleX: number, sampleY: number): [number, number, number] => {
      const fx = Math.min(
        frameWidth - 1,
        Math.max(0, Math.floor(((sampleX + 0.5) * frameWidth) / sampleWidth)),
      )
      const fy = Math.min(
        frameHeight - 1,
        Math.max(0, Math.floor(((sampleY + 0.5) * frameHeight) / sampleHeight)),
      )
      const offset = (fy * frameWidth + fx) * 4
      return [
        frame.rgba[offset] ?? 0,
        frame.rgba[offset + 1] ?? 0,
        frame.rgba[offset + 2] ?? 0,
      ]
    }
    const meanRgb = (
      included: (partId: string) => boolean,
    ): { visiblePixels: number; meanRgb: [number, number, number] | null } => {
      let red = 0
      let green = 0
      let blue = 0
      let pixels = 0
      for (let py = 0; py < sampleHeight; py += 1) {
        for (let px = 0; px < sampleWidth; px += 1) {
          const owner = allOwners[py * sampleWidth + px]
          if (owner === 0) continue
          const partId = partIdByIndex.get(owner)
          if (partId === undefined || !included(partId)) continue
          const [r, g, b] = rgbAt(px, py)
          red += r
          green += g
          blue += b
          pixels += 1
        }
      }
      return {
        visiblePixels: pixels,
        meanRgb: pixels === 0
          ? null
          : [
              Math.round((red / pixels) * 1000) / 1000,
              Math.round((green / pixels) * 1000) / 1000,
              Math.round((blue / pixels) * 1000) / 1000,
            ],
      }
    }
    const appearanceTargets: SceneAppearanceSummary['targets'] = {}
    for (const id of targetIds) {
      const memberSet = targetParts.get(id) ?? new Set<string>()
      appearanceTargets[id] = meanRgb((partId) => memberSet.has(partId))
    }
    appearance = {
      lighting: appearanceContext.lighting,
      scene: meanRgb(() => true),
      targets: appearanceTargets,
      caveats: [
        'meanRgb is a fixed-view average over visible pixels; it can be confounded by lighting, shading, alpha and coverage changes',
      ],
    }
  }
  return {
    sampleWidth,
    sampleHeight,
    counts,
    silhouettes,
    visibility,
    caveats,
    ...(includeMasks
      ? {
          masks: {
            encoding: 'bits-base64' as const,
            scene: sceneMask,
            visible: visibleMasks,
            silhouette: silhouetteMasks,
          },
          ...(composition === undefined ? {} : { composition }),
        }
      : {}),
    ...(appearance === undefined ? {} : { appearance }),
  }
}

/**
 * Compare composition evidence from two sampled frames only when their
 * camera matrices/framing, resolution and pose are matched. Skips numeric
 * deltas otherwise, reports lighting changes as contrast confounders and
 * imposes no universal artistic score. Unsampled poses are never inferred.
 */
export function compareSceneCompositionEvidence(
  baseline: SceneCompositionEvidence | undefined,
  current: SceneCompositionEvidence | undefined,
  context: SceneCompositionMatchContext,
): SceneCompositionComparison {
  const round = (value: number): number => {
    const rounded = Math.round(value * 1_000_000) / 1_000_000
    return rounded === 0 ? 0 : rounded
  }
  const emptyDelta = {
    minEdgeMargin: null,
    visibleFraction: null,
    occupiedFrameFraction: null,
    minX: null,
    minY: null,
    maxX: null,
    maxY: null,
  }
  const baseFlags: string[] = []
  if (context.lightingChanged) baseFlags.push('lighting-changed')
  if (context.lightingUnmeasured) baseFlags.push('lighting-unmeasured')
  let skipReason: string | undefined
  if (!context.cameraMatched) skipReason = 'camera-changed'
  else if (!context.resolutionMatched) skipReason = 'resolution-changed'
  else if (!context.poseMatched) skipReason = 'pose-unmatched'
  else if (baseline === undefined || current === undefined) {
    skipReason = 'composition-unavailable'
  }
  const targets: Record<string, SceneCompositionTargetComparison> = {}
  const flags: string[] = [...baseFlags]
  const addFlag = (flag: string): void => {
    if (!flags.includes(flag)) flags.push(flag)
  }
  if (skipReason !== undefined) {
    for (const id of Object.keys(baseline?.targets ?? current?.targets ?? {})) {
      targets[id] = {
        status: 'skipped',
        reason: skipReason,
        baseline: baseline?.targets[id] ?? null,
        current: current?.targets[id] ?? null,
        delta: { ...emptyDelta },
        contrast: {
          status:
            context.lightingChanged
              ? 'confounded-lighting'
              : context.lightingUnmeasured
                ? 'lighting-unmeasured'
                : 'unmeasured',
          baselineMeanAbsoluteDelta: null,
          currentMeanAbsoluteDelta: null,
          delta: null,
          caveat: skipReason,
        },
        flags: [...baseFlags],
        caveats: [skipReason],
      }
    }
    return {
      status: 'skipped',
      reason: skipReason,
      context,
      targets,
      flags,
      caveats: [
        `Composition deltas skipped (${skipReason}); evidence covers only matched sampled frames and never infers unsampled poses.`,
      ],
      worstByMargin: [],
      worstByContrast: [],
    }
  }
  const baseEvidence = baseline as SceneCompositionEvidence
  const currentEvidence = current as SceneCompositionEvidence
  const ids: string[] = []
  for (const id of [
    ...Object.keys(baseEvidence.targets),
    ...Object.keys(currentEvidence.targets),
  ]) {
    if (!ids.includes(id)) ids.push(id)
  }
  let partial = false
  const marginRows: Array<{
    targetId: string
    minEdgeMargin: number
    flags: string[]
  }> = []
  const contrastRows: Array<{
    targetId: string
    meanAbsoluteDelta: number
    flags: string[]
  }> = []
  for (const id of ids) {
    const baseTarget = baseEvidence.targets[id]
    const currentTarget = currentEvidence.targets[id]
    if (baseTarget === undefined || currentTarget === undefined) {
      partial = true
      targets[id] = {
        status: 'partial',
        reason:
          baseTarget === undefined
            ? 'baseline-target-unmeasured'
            : 'current-target-unmeasured',
        baseline: baseTarget ?? null,
        current: currentTarget ?? null,
        delta: { ...emptyDelta },
        contrast: {
          status:
            context.lightingChanged
              ? 'confounded-lighting'
              : context.lightingUnmeasured
                ? 'lighting-unmeasured'
                : 'unmeasured',
          baselineMeanAbsoluteDelta:
            baseTarget?.contrast.meanAbsoluteDelta ?? null,
          currentMeanAbsoluteDelta:
            currentTarget?.contrast.meanAbsoluteDelta ?? null,
          delta: null,
          caveat: baseTarget === undefined || currentTarget === undefined
            ? 'target-not-measured-in-both-frames'
            : null,
        },
        flags: [
          ...new Set([
            ...(baseTarget?.flags ?? []),
            ...(currentTarget?.flags ?? []),
            ...baseFlags,
          ]),
        ],
        caveats: ['Target composition evidence was not measured in both frames; deltas were skipped.'],
      }
      for (const flag of targets[id].flags) addFlag(flag)
      continue
    }
    const targetFlags = [
      ...new Set([...baseTarget.flags, ...currentTarget.flags, ...baseFlags]),
    ]
    for (const flag of targetFlags) addFlag(flag)
    const contrastMeasured =
      !context.lightingChanged
      && !context.lightingUnmeasured
      && baseTarget.contrast.status === 'measured'
      && currentTarget.contrast.status === 'measured'
      && baseTarget.contrast.meanAbsoluteDelta !== null
      && currentTarget.contrast.meanAbsoluteDelta !== null
    const contrastStatus: SceneCompositionTargetComparison['contrast']['status'] =
      context.lightingChanged
        ? 'confounded-lighting'
        : context.lightingUnmeasured
          ? 'lighting-unmeasured'
          : contrastMeasured
            ? 'measured'
            : 'unmeasured'
    const contrastCaveat = context.lightingChanged
      ? 'Lighting inputs changed between sampled frames; edge-contrast deltas are confounded and were not computed.'
      : context.lightingUnmeasured
        ? 'Lighting inputs were unavailable for one sampled frame; edge-contrast deltas are unverified.'
        : contrastMeasured
          ? null
          : currentTarget.contrast.reason
            ?? baseTarget.contrast.reason
            ?? 'contrast-unmeasured'
    const baselineMean = baseTarget.contrast.meanAbsoluteDelta
    const currentMean = currentTarget.contrast.meanAbsoluteDelta
    const deltaMinMargin =
      baseTarget.edgeMargins !== null && currentTarget.edgeMargins !== null
        ? round(currentTarget.edgeMargins.min - baseTarget.edgeMargins.min)
        : null
    const deltaVisible =
      baseTarget.visibleFraction !== null && currentTarget.visibleFraction !== null
        ? round(currentTarget.visibleFraction - baseTarget.visibleFraction)
        : null
    const deltaFrame =
      round(currentTarget.occupiedFrameFraction - baseTarget.occupiedFrameFraction)
    const deltaBounds = (
      field: 'minX' | 'minY' | 'maxX' | 'maxY',
    ): number | null =>
      baseTarget.occupiedBounds !== null && currentTarget.occupiedBounds !== null
        ? round(currentTarget.occupiedBounds[field] - baseTarget.occupiedBounds[field])
        : null
    const contrastDelta = contrastMeasured
      ? round((currentMean as number) - (baselineMean as number))
      : null
    const caveats: string[] = []
    if (context.lightingChanged) caveats.push('lighting-changed')
    if (context.lightingUnmeasured) caveats.push('lighting-unmeasured')
    for (const flag of targetFlags) {
      if (flag === 'occluded' || flag === 'clipped' || flag === 'transparent'
        || flag === 'transparent-foreground' || flag === 'deliberate-crop'
        || flag === 'missing-masks' || flag === 'missing-composition'
        || flag === 'subpixel-mask' || flag === 'unknown-background') {
        caveats.push(flag)
      }
    }
    targets[id] = {
      status: 'compared',
      baseline: baseTarget,
      current: currentTarget,
      delta: {
        minEdgeMargin: deltaMinMargin,
        visibleFraction: deltaVisible,
        occupiedFrameFraction: deltaFrame,
        minX: deltaBounds('minX'),
        minY: deltaBounds('minY'),
        maxX: deltaBounds('maxX'),
        maxY: deltaBounds('maxY'),
      },
      contrast: {
        status: contrastStatus,
        baselineMeanAbsoluteDelta: baselineMean,
        currentMeanAbsoluteDelta: currentMean,
        delta: contrastDelta,
        caveat: contrastCaveat,
      },
      flags: targetFlags,
      caveats: [...new Set(caveats)],
    }
    if (currentTarget.edgeMargins !== null) {
      marginRows.push({
        targetId: id,
        minEdgeMargin: currentTarget.edgeMargins.min,
        flags: targetFlags,
      })
    }
    if (contrastMeasured && currentMean !== null) {
      contrastRows.push({
        targetId: id,
        meanAbsoluteDelta: round(currentMean),
        flags: targetFlags,
      })
    }
  }
  marginRows.sort((left, right) =>
    left.minEdgeMargin - right.minEdgeMargin
    || left.targetId.localeCompare(right.targetId))
  contrastRows.sort((left, right) =>
    left.meanAbsoluteDelta - right.meanAbsoluteDelta
    || left.targetId.localeCompare(right.targetId))
  return {
    status: partial ? 'partial' : 'compared',
    context,
    targets,
    flags,
    caveats: [
      'Composition comparison reuses matched sampled frames only (same camera matrices/framing, resolution and pose); numeric framing/contrast measurements are descriptive and never prove visual improvement; unsampled poses are never inferred.',
    ],
    worstByMargin: marginRows,
    worstByContrast: contrastRows,
  }
}
