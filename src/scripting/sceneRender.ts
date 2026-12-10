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
import type { ProjectDocument } from '../editor/document'
import {
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
import {
  renderTurntableFrames,
  type TurntableFrame,
} from '../export/turntableRenderer'
import { visiblePosedBounds } from '../export/turntableFraming'
import type { PoseOverrideMap } from '../viewport/meshGeometry'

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

export type SceneRenderFailureCode =
  | 'invalid-arguments'
  | 'stale-revision'
  | 'empty-scene'
  | 'render-failed'
  | 'scene-too-large'

/** Fully normalized render request pinned to one committed revision. */
export interface SceneRenderRequest {
  baseRevision: number
  width: number
  height: number
  yawDegrees: number
  tiltDegrees: number
  /**
   * Committed clip to sample. `clipId` and `frame` are supplied together;
   * omitting both renders the committed rest pose.
   */
  clipId?: string
  /** Exact frame within the named clip, inclusive of 0 and endFrame. */
  frame?: number
}

/** Successful render result carried over the scene IPC and MCP boundary. */
export interface SceneRenderSuccess {
  ok: true
  revision: number
  width: number
  height: number
  /** Standard base64 of one PNG image. */
  png: string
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
}

const REQUEST_FIELDS = new Set([
  'baseRevision',
  'width',
  'height',
  'yawDegrees',
  'tiltDegrees',
  'clipId',
  'frame',
])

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
 * Resolve the optional clip/frame pair into pose overrides. Both fields must
 * be present together; the frame may not exceed the clip's end frame. Unknown
 * clips and out-of-range frames are stable invalid-arguments failures.
 */
function clipPoseOverrides(
  document: ProjectDocument,
  request: SceneRenderRequest,
): PoseOverrideMap {
  if (request.clipId === undefined) {
    return new Map()
  }
  const clip = document.clips.find((candidate) => candidate.id === request.clipId)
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
      'render_scene.clipId and render_scene.frame must be supplied together.',
    )
  }
  if (frame > clip.endFrame) {
    throw new SceneRenderError(
      'invalid-arguments',
      `render_scene.frame must be an integer from 0 to ${clip.endFrame} for clip "${clip.id}".`,
    )
  }
  return sampleClipPose(resolveClipTracks(document, clip), frame)
}

/**
 * Validate the outer `render_scene` arguments and fill documented defaults.
 * Unknown fields, a missing or unsafe revision, out-of-range sizes and
 * non-finite angles are rejected before the scene is read.
 */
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
  if ((clipId === undefined) !== (frame === undefined)) {
    throw new SceneRenderError(
      'invalid-arguments',
      'render_scene.clipId and render_scene.frame must be supplied together.',
    )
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
    yawDegrees: requireAngle(
      value.yawDegrees,
      'yawDegrees',
      DEFAULT_SCENE_RENDER_YAW_DEGREES,
    ),
    tiltDegrees: requireAngle(
      value.tiltDegrees,
      'tiltDegrees',
      DEFAULT_SCENE_RENDER_TILT_DEGREES,
    ),
    ...(clipId === undefined ? {} : { clipId }),
    ...(frame === undefined ? {} : { frame }),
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
  if (visiblePosedBounds(document, new Set<string>(), poseOverrides) === null) {
    throw new SceneRenderError(
      'empty-scene',
      'The committed project has no visible geometry to render.',
    )
  }

  let frame: TurntableFrame
  try {
    const result = await renderTurntableFrames(
      {
        document,
        hiddenPartIds: new Set<string>(),
        poseOverrides,
        headingDegrees: request.yawDegrees,
        tiltDegrees: request.tiltDegrees,
        ditheredLighting: true,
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
        anglesDegrees: [request.yawDegrees],
        ...(options.rendererFactory === undefined
          ? {}
          : { rendererFactory: options.rendererFactory }),
      },
    )
    frame = result.frames[0]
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
  return {
    ok: true,
    revision,
    width: frame.width,
    height: frame.height,
    png: bytesToBase64(png),
  }
}
