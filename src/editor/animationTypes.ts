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

/** Optional authored source rates for a clip (M01/M02); omission means 24. */
export const SUPPORTED_CLIP_FPS = [24, 30, 48, 60] as const

/** One supported clip source rate. */
export type ClipFps = (typeof SUPPORTED_CLIP_FPS)[number]

/**
 * Kind of target a typed property lane may address (M02). Only `node` and
 * `material` lanes are registered by default; `project` is the presentation
 * singleton and `light` / `environment` / `vfx` are extension points whose
 * descriptors register against the same contract (see `propertyLanes.ts`).
 * Camera lens values are deliberately absent: FOV stays on camera lanes.
 */
export type PropertyTargetKind =
  | 'node'
  | 'material'
  | 'project'
  | 'light'
  | 'environment'
  | 'vfx'

/**
 * One authored property value. Scalars are finite numbers, stepped lanes use
 * booleans or enum strings, and RGB lanes use linear-light triples (the same
 * encoding as material `emissive` / `mapTint` triples) unless their registry
 * descriptor declares sRGB encoding.
 */
export type PropertyLaneValue =
  | boolean
  | string
  | number
  | readonly [number, number, number]

/** Outgoing interpolation easing for a continuous property key. */
export type PropertyKeyEasing = 'linear' | 'eased'

/** One authored key on a typed property lane. */
export interface PropertyLaneKey {
  /** Integer frame from zero through the clip's `endFrame`. */
  frame: number
  /** Absolute authored value at this frame (never a delta or multiplier). */
  value: PropertyLaneValue
  /** Outgoing easing to the next key; continuous lanes only. */
  easing?: PropertyKeyEasing
}

/**
 * One sparse typed property lane, identified by target kind, stable target
 * id and allowlisted property. Keys are sparse: sampling clamps to the
 * endpoint keys outside the keyed interval and missing lanes inherit the
 * authored (rest) value instead of producing an override.
 */
export interface PropertyLane {
  /** Registered target kind, e.g. `'node'` or `'material'`. */
  targetKind: PropertyTargetKind
  /** Stable id of the target within its kind namespace. */
  targetId: string
  /** Allowlisted property name, resolved through the property registry. */
  property: string
  /** Sorted, distinct integer frames within the clip range; never empty. */
  keys: PropertyLaneKey[]
}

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

/**
 * One hard cut to a saved camera at an authored frame (FL8.19). The cut
 * starts one shot region (M05): the half-open range from this frame to the
 * next cut (or the clip end). Shot regions are derived from the cut lane —
 * a clip with no cuts is one implicit shot — so camera selection lives only
 * here and is never duplicated by shot metadata.
 */
export interface CameraCut {
  /** Integer frame at which the selected camera takes over. */
  frame: number
  /** Stable id of a named camera in the same project document. */
  cameraId: string
  /**
   * Optional persistent shot id (M05), unique within the clip's cut lane.
   * A repeated use of the same camera is a distinct cut with a distinct id.
   * Omitted on legacy cuts; derived shot regions then expose a null id.
   */
  id?: string
  /** Optional user-facing shot name (M05); omitted when unnamed. */
  name?: string
  /**
   * Optional user-defined grouping label shared by related shots (M05),
   * e.g. an act or sequence beat. Purely organizational: it never affects
   * sampling, validation of ranges, or the selected camera.
   */
  groupId?: string
}

/**
 * Composition mode of one clip-local animation layer (M06). `override`
 * blends toward the layer's sampled value; `additive` applies the layer's
 * delta against an explicit reference pose/value on top of the current
 * composed value. Layers evaluate in document order over the base tracks.
 */
export type AnimationLayerMode = 'override' | 'additive'

/**
 * Outgoing interpolation of one layer property key. `linear`/`eased` match
 * the base property lanes; `hold` steps to the next key and `cubic` uses
 * Bézier handles (scalar lanes only, see `animationLayers.ts`).
 */
export type AnimationLayerKeyEasing = PropertyKeyEasing | 'hold' | 'cubic'

/** One Bézier handle point of a scalar layer curve key, in frame/value space. */
export interface AnimationLayerCurveHandle {
  /** Handle frame; strictly between the neighbouring key frames (monotone). */
  frame: number
  /** Handle value, inside the lane's scalar domain. */
  value: number
}

/**
 * Explicit reference pose an additive pose layer measures its deltas
 * against (M06). Omitted tracks resolve against the node's rest pose at
 * evaluation time. A present scale must be positive on every axis: a
 * singular reference cannot define scale ratios.
 */
export interface AnimationLayerReferencePose {
  position: Vec3
  rotation: Quaternion
  scale?: Vec3
}

/** One pose track inside an animation layer, plus its additive reference. */
export interface AnimationLayerPoseTrack {
  /** Stable id of a group or part in the same project document. */
  nodeId: string
  /** Sorted, distinct integer frames within the clip range; never empty. */
  keys: PoseKey[]
  /** Additive-only reference pose; rejected on override layers. */
  referencePose?: AnimationLayerReferencePose
}

/** One key of a layer property lane (base lane shape plus curve handles). */
export interface AnimationLayerPropertyKey {
  frame: number
  value: PropertyLaneValue
  easing?: AnimationLayerKeyEasing
  /** Incoming Bézier handle (scalar lanes); monotone between keys. */
  inHandle?: AnimationLayerCurveHandle
  /** Outgoing Bézier handle (scalar lanes); monotone between keys. */
  outHandle?: AnimationLayerCurveHandle
}

/** One typed property lane inside an animation layer (same identity as base). */
export interface AnimationLayerPropertyTrack {
  targetKind: PropertyTargetKind
  targetId: string
  property: string
  keys: AnimationLayerPropertyKey[]
}

/**
 * One ordered, weighted clip-local layer (M06). The first layer composes
 * over the base tracks, each later layer over the result so far, so
 * continuous channels may stack in document order. Ownership is exclusive
 * only where blending is undefined: a layer may not write a channel twice
 * and a stepped channel may be owned by at most one layer. `muted` is
 * persisted; solo is session-only preview state and is never stored here.
 */
export interface AnimationLayer {
  /** Stable layer id, unique within the clip. */
  id: string
  /** User-facing layer name. */
  name: string
  mode: AnimationLayerMode
  /** Blend weight in [0, 1]; 0 is an exact no-op, 1 is exact takeover/delta. */
  weight: number
  /** Persisted mute flag; omitted when false so legacy bytes are unchanged. */
  muted?: boolean
  /** Pose tracks written by this layer. */
  tracks?: AnimationLayerPoseTrack[]
  /** Property lanes written by this layer. */
  propertyTracks?: AnimationLayerPropertyTrack[]
}

/**
 * Local playback-rate multiplier of a nested clip instance (M07), as an
 * exact rational: `1` plays the source at natural speed (parent/source fps
 * conversion applied), `2` twice as fast, `1/2` half as fast. Structurally
 * the `clipClock` rational; declared here so the record type has no cycle.
 */
export interface ClipInstanceRate {
  numerator: number
  denominator: number
}

/**
 * One nested source-clip instance inside a parent clip (M07): a reusable
 * clip placed on the parent timeline with trim, local rate, repeat count
 * and a parent-clock start. Instances resolve BEFORE the parent's base
 * tracks and layers (shared evaluation order, see `nestedClips.ts`); the
 * source clip is referenced by stable id and never copied into the parent.
 */
export interface ClipInstance {
  /** Stable instance id, unique within the parent clip's instance list. */
  id: string
  /** Stable id of the source clip in the same project. */
  sourceClipId: string
  /** Parent-clock integer start frame, within [0, parent endFrame]. */
  startFrame: number
  /** Source-clock trim-in frame (inclusive); omitted means 0. */
  trimInFrame?: number
  /**
   * Source-clock trim-out frame (exclusive end of the trimmed segment);
   * omitted means the source clip's `endFrame`. A sample landing exactly
   * on the instance's terminal frame maps here (terminal hold).
   */
  trimOutFrame?: number
  /** Local rate multiplier rational; omitted means natural speed (1). */
  rate?: ClipInstanceRate
  /** Whole repeats of the trimmed segment (half-open); omitted means 1. */
  repeatCount?: number
  /** Optional user-facing instance name. */
  name?: string
}

/** A named clip with one track per animated node and optional camera lane. */
export interface AnimationClip {
  /** Stable clip id, unique within the project. */
  id: string
  /** User-facing clip name; need not be unique. */
  name: string
  /** Positive final frame. Frame zero is always the clip start. */
  endFrame: number
  /**
   * Optional authored source rate in frames per second (M01): one of
   * 24, 30, 48 or 60. Omission means {@link ANIMATION_FPS}; sampled frames
   * stay integer source frames on the clip clock.
   */
  fps?: ClipFps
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
  /**
   * Optional typed property lanes (M02): one sparse lane per
   * target-kind/target-id/property triple. Omitted (or empty, omitted on
   * write) keeps legacy documents byte-identical.
   */
  propertyTracks?: PropertyLane[]
  /**
   * Optional ordered animation layers (M06), evaluated in document order
   * after the base tracks and before constraints. Omitted (or empty,
   * omitted on write) keeps legacy documents byte-identical; a present
   * non-empty list gates the archive at formatVersion 44 because older
   * readers would otherwise silently drop composed animation.
   */
  layers?: AnimationLayer[]
  /**
   * Optional nested source-clip instances (M07), evaluated in document
   * order BEFORE this clip's base tracks and layers: nested time resolves
   * first from the absolute parent frame (trim / local rate / repeat /
   * parent start), then base, then layers, then constraints. Omitted (or
   * empty, omitted on write) keeps legacy documents byte-identical; a
   * present non-empty list gates the archive at formatVersion 45 — the
   * SHARED v45 gate also reserved for the M08–M10 routes/constraints/rigs
   * bundle (1.17 wiring selects the max feature version; see
   * `projectManifest.ts`) — because older readers would otherwise
   * silently drop nested animation.
   */
  instances?: ClipInstance[]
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
