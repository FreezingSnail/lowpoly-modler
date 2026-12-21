/**
 * Editable animation records stored alongside the project document.
 *
 * Frames are integers on a shared 24 fps time base. A pose stores the node's
 * absolute local position and rotation, so it can be sampled without composing
 * neighbouring keys. Camera animation lives in a separate clip lane keyed by
 * saved-camera id, never in the node track namespace. The archive layer owns
 * validation and persistence.
 */

import type { CameraFramingShift, Quaternion, Vec3 } from './document'

/** Frames per second shared by clip authoring, playback and export. */
export const ANIMATION_FPS = 24

/** One authored pose at an integer frame. */
export interface PoseKey {
  /** Integer frame from zero through the clip's `endFrame`. */
  frame: number
  /** Parent-space position of the target node's pivot. */
  position: Vec3
  /** Local XYZW rotation, normalized and nonzero. */
  rotation: Quaternion
  /**
   * Absolute local scale at this frame. Omitted keys inherit the target node's
   * rest scale, so clips authored before scale was animatable keep their exact
   * meaning.
   */
  scale?: Vec3
}

/** Keys for one existing part or group, ordered by frame. */
export interface AnimationTrack {
  /** Stable id of a group or part in the same project document. */
  nodeId: string
  /** Sorted, distinct integer frames within the clip range. */
  keys: PoseKey[]
}

/**
 * Outgoing interpolation mode for a camera key (FL8.10). `'eased'` applies
 * smoothstep to the interpolation parameter; `'linear'` keeps it constant
 * speed. The default is linear.
 */
export type CameraKeyEasing = 'linear' | 'eased'

/** Projection kind of a saved camera, derived from its record when omitted. */
export type CameraProjectionKind = 'perspective' | 'orthographic'

/**
 * Derive the projection of a camera record with the shared R06 rule: an
 * explicit `projection` wins, otherwise `orthoHeight` implies orthographic and
 * anything else resolves as perspective.
 */
export function cameraProjectionFor(record: {
  readonly projection?: unknown
  readonly orthoHeight?: unknown
}): CameraProjectionKind {
  if (record.projection === 'orthographic') {
    return 'orthographic'
  }
  if (record.projection === 'perspective') {
    return 'perspective'
  }
  return record.orthoHeight !== undefined ? 'orthographic' : 'perspective'
}

/**
 * One authored camera pose at an integer frame (FL8.10). Orientation is a
 * world-space unit quaternion; evaluation converts its local forward and up
 * into target/up for the shared shot resolver. `focus` is the positive
 * distance along local forward to the focus point (target = eye + forward *
 * focus). Lens fields are projection-specific and must match the saved camera
 * record's fixed projection: perspective keys carry `fovDegrees`, orthographic
 * keys carry `orthoHeight`.
 */
export interface CameraPoseKey {
  /** Integer frame from zero through the clip's `endFrame`. */
  frame: number
  /** World-space eye position. */
  eye: Vec3
  /** World-space unit XYZW orientation. */
  rotation: Quaternion
  /** Positive distance along local forward (-Z) to the focus target. */
  focus: number
  /** Perspective vertical FOV in degrees; finite, 0 < fov < 180. */
  fovDegrees?: number
  /** Orthographic frustum height in world units; finite and positive. */
  orthoHeight?: number
  /**
   * Normalized framing shift in full frame widths/heights, positive moving the
   * subject right/up. Omitted or zero is unshifted.
   */
  shift?: CameraFramingShift
  /** Outgoing hold length in frames before interpolation starts (default 0). */
  hold?: number
  /** Outgoing easing to the next key (default `'linear'`). */
  easing?: CameraKeyEasing
}

/** Camera pose keys for one saved camera, ordered by frame. */
export interface CameraAnimationTrack {
  /** Stable id of a named camera in the same project document. */
  cameraId: string
  /** Sorted, distinct integer frames within the clip range; never empty. */
  keys: CameraPoseKey[]
}

/** One hard cut to a saved camera at an authored frame (FL8.19). */
export interface CameraCut {
  /** Integer frame at which the selected camera takes over. */
  frame: number
  /** Stable id of a named camera in the same project document. */
  cameraId: string
}

/** A named clip with one track per animated node and optional camera lane. */
export interface AnimationClip {
  /** Stable clip id, unique within the project. */
  id: string
  /** User-facing clip name; need not be unique. */
  name: string
  /** Positive final frame. Frame zero is always the clip start. */
  endFrame: number
  /** Whether playback should repeat. Export keeps this as consumer metadata. */
  loop: boolean
  /** One unique target node per track. An empty clip is valid. */
  tracks: AnimationTrack[]
  /**
   * Optional typed camera animation lane (FL8.10): one unique track per saved
   * camera id. Camera ids are a separate namespace from node ids, so the same
   * string may identify both a node and a camera. Omitted clips stay
   * byte-identical to legacy documents.
   */
  cameraTracks?: CameraAnimationTrack[]
  /**
   * Optional sorted hard-cut lane (FL8.19): each entry selects one saved
   * camera from its frame onward for sequence shots. The first cut must sit
   * at frame zero and frames must be distinct, strictly ascending integers
   * within [0, endFrame]. Omitted (or empty, omitted on write) keeps legacy
   * documents byte-identical.
   */
  cameraCuts?: CameraCut[]
  /** Passive, clip-local annotations. Multiple names may share a frame. */
  markers?: TimelineMarker[]
  textureKeys?: TextureKey[]
}

export interface TextureKey {
  frame: number
  textureId: string
  /** Null explicitly returns to the authored base page. */
  variantId: string | null
}

export interface TimelineMarker {
  id: string
  name: string
  frame: number
}
