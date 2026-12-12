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

import { encode as encodePng } from 'fast-png'
import type { ProjectDocument, Vec3 } from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import {
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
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
import { Box3, Vector3 } from 'three'
import type * as THREE from 'three'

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
  const cosTilt = Math.cos(tilt)
  const position: [number, number, number] = [
    center[0] + distance * cosTilt * Math.sin(yaw),
    center[1] - distance * Math.sin(tilt),
    center[2] + distance * cosTilt * Math.cos(yaw),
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
  | 'render-failed'
  | 'scene-too-large'

/** Fully normalized render request pinned to one committed revision. */
export interface SceneRenderRequest {
  baseRevision: number
  width: number
  height: number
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
   * Explicit fixed camera (R04): absolute pose + lens, fixed across
   * frames (clip samples never recenter it). Mutually exclusive with
   * `cameraMode`, `view`, explicit angles, fit targets, `padding`,
   * `zoom`, and the top-level `projection`/`fovDegrees` fit controls.
   */
  camera?: SceneRenderFixedCameraRequest
}

/** Solid background: opaque RGB clear color or explicit transparency (R09). */
export type SceneRenderBackground =
  | readonly [number, number, number]
  | 'transparent'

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
  /** Effective dithered lighting actually applied (R10; default true). */
  ditheredLighting: boolean
  /** Effective antialiasing the renderer actually provides (R10). */
  antialias: boolean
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
}

const REQUEST_FIELDS = new Set([
  'baseRevision',
  'width',
  'height',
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
  'background',
  'ditheredLighting',
  'antialias',
])

const VIEW_NAMES = new Set<string>(Object.keys(SCENE_RENDER_VIEW_PRESETS))

/** Validate an optional id list; entries are deduped preserving order. */
export function requireIdList(
  value: unknown,
  field: 'targetPartIds' | 'targetGroupIds',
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
  field: 'ditheredLighting' | 'antialias',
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
    const poses = new Map<string, ReturnType<typeof sampleClipPose> extends ReadonlyMap<string, infer P> ? P : never>()
    for (const clip of document.clips) {
      for (const [nodeId, pose] of sampleClipPose(resolveClipTracks(document, clip), frame)) {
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
  return new Map(sampleClipPose(resolveClipTracks(document, clip), frame))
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
  return {
    position,
    target,
    ...(up === undefined ? {} : { up }),
    ...(projection === undefined ? {} : { projection }),
    ...(fovDegrees === undefined ? {} : { fovDegrees }),
    ...(orthoHeight === undefined ? {} : { orthoHeight }),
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
  if (clipId !== undefined && frame === undefined) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId and render_scene.frame must be supplied together.',
    )
  }

  const cameraMode = requireCameraMode(value.cameraMode)
  const background = requireBackground(value.background)
  const ditheredLighting = requireRenderBoolean(value.ditheredLighting, 'ditheredLighting')
  const antialias = requireRenderBoolean(value.antialias, 'antialias')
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

  return {
    baseRevision,
    width: requireDimension(
      value.width,
      'width',
      DEFAULT_SCENE_RENDER_WIDTH,
    ),
    height: requireDimension(
      value.height,
      'height',
      DEFAULT_SCENE_RENDER_HEIGHT,
    ),
    yawDegrees,
    tiltDegrees,
    padding: requirePadding(value.padding),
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
    ...(background === undefined ? {} : { background }),
    ...(ditheredLighting === undefined ? {} : { ditheredLighting }),
    ...(antialias === undefined ? {} : { antialias }),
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
  const poseOverrides = clipPoseOverrides(document, request)
  const padding = request.padding ?? DEFAULT_SCENE_RENDER_PADDING
  const zoom = request.zoom ?? DEFAULT_SCENE_RENDER_ZOOM
  const hasTargets = (request.targetPartIds?.length ?? 0) + (request.targetGroupIds?.length ?? 0) > 0
  let framingBounds: THREE.Box3 | null
  if (hasTargets) {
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
    framingBounds = visiblePosedBounds(document, new Set<string>(), poseOverrides)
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
  if (request.cameraMode === 'physical' && request.projection !== 'orthographic') {
    const base = framing as CameraFraming
    const aspect = request.width / request.height
    const fovDegrees = request.fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES
    const verticalHalf = (fovDegrees * Math.PI) / 180 / 2
    const horizontalHalf = Math.atan(Math.tan(verticalHalf) * aspect)
    const fitHalfAngle = Math.min(verticalHalf, horizontalHalf)
    const distance = base.radius / Math.sin(fitHalfAngle) / zoom
    const editorYaw = (-request.yawDegrees * Math.PI) / 180
    const tilt = (request.tiltDegrees * Math.PI) / 180
    const center: Vec3 = { x: base.center[0], y: base.center[1], z: base.center[2] }
    const position: Vec3 = {
      x: center.x + distance * Math.cos(tilt) * Math.sin(editorYaw),
      y: center.y - distance * Math.sin(tilt),
      z: center.z + distance * Math.cos(tilt) * Math.cos(editorYaw),
    }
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
    options.fixedOrthographicCamera
  if (
    request.camera !== undefined
    && options.camera === undefined
    && options.fixedOrthographicCamera === undefined
  ) {
    const requested = request.camera
    const projection = requested.projection
      ?? (requested.orthoHeight !== undefined ? 'orthographic' : 'perspective')
    const aspect = request.width / request.height
    const up: Vec3 = requested.up ?? { x: 0, y: 1, z: 0 }
    // Clip derives from the REST-pose scene bounds, not the sampled
    // frame's bounds, so the fixed camera (planes included) is identical
    // at every sampled frame; the 0.5x/2x margins absorb pose motion.
    const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
      ?? framingBounds
    const clip = deriveSceneClipRange(requested.position, requested.target, restBounds)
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
      }
    }
  }

  let frame: TurntableFrame
  let rasterProjection: TurntableRenderResult['rasterProjection']
  let viewMatrix: readonly number[]
  let projectionMatrix: readonly number[]
  let effectiveAntialias = false
  try {
    const result = await renderTurntableFrames(
      {
        document,
        hiddenPartIds: new Set<string>(),
        poseOverrides,
        headingDegrees,
        tiltDegrees: request.tiltDegrees,
        framingBounds,
        framingScale: zoom / (1 + padding),
        ditheredLighting: request.ditheredLighting ?? true,
        ...(request.antialias === undefined
          ? {}
          : { antialias: request.antialias }),
        ...(request.background === undefined || request.background === 'transparent'
          ? {}
          : {
              clearColor: {
                r: request.background[0],
                g: request.background[1],
                b: request.background[2],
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
      },
    )
    frame = result.frames[0]
    rasterProjection = result.rasterProjection
    viewMatrix = result.viewMatrix
    projectionMatrix = result.projectionMatrix
    effectiveAntialias = result.antialias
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
  // Render heading = the request yaw handed to the turntable renderer;
  // framing reports its negation (editor-camera yaw). Normalize -0.
  const renderHeadingDegrees = framing.yawDegrees === 0 ? 0 : -framing.yawDegrees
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
    ditheredLighting: request.ditheredLighting ?? true,
    antialias: effectiveAntialias,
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
  /** Camera state reapplied to the host. */
  cameraState: { position: Vec3; target: Vec3 }
}

export type RestoreViewResult =
  | RestoreViewSuccess
  | { ok: false; code: FrameNodesFailureCode; message: string }
