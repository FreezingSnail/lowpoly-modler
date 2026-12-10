/**
 * Editable animation records stored alongside the project document.
 *
 * Frames are integers on a shared 24 fps time base. A pose stores the node's
 * absolute local position and rotation, so it can be sampled without composing
 * neighbouring keys. The archive layer owns validation and persistence.
 */

import type { Quaternion, Vec3 } from './document'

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

/** A named clip with one track per animated node. */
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
}
