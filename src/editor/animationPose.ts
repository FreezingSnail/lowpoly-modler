/**
 * Deterministic pose resolution and sampling for authored animation clips.
 *
 * A stored track holds only the keys the user authored. Sampling a clip needs
 * a well-defined pose before the first key and after the last one, so the
 * resolver materialises explicit boundary keys: frame zero uses the target
 * node's rest transform unless the user keyed it, and the clip's end frame
 * holds the final authored pose. Resolved keys are normalized and share a
 * quaternion sign chain so the sampler and the GLB adapter interpret
 * sign-equivalent rotations the same way.
 *
 * This module is pure. It never mutates the document or a clip, and sampling
 * is independent of `EditorSession` revisions.
 */

import type {
  AnimationClip,
  AnimationTrack,
  PoseKey,
} from './animationTypes'
import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'

/** Absolute local pose for one node, ready for preview or export. */
export interface LocalPose {
  readonly position: Vec3
  readonly rotation: Quaternion
  /**
   * Absolute local scale. Sampling and rest poses always populate it; staged
   * previews that do not animate scale may omit it and keep the authored
   * scale.
   */
  readonly scale?: Vec3
}

/** A track whose boundary poses have been resolved against the document. */
export interface ResolvedClipTrack {
  readonly nodeId: string
  readonly keys: readonly PoseKey[]
}

/** Largest absolute position difference accepted at a loop seam. */
export const LOOP_CLOSURE_POSITION_TOLERANCE = 1e-6

/** Largest `1 - |dot|` quaternion difference accepted at a loop seam. */
export const LOOP_CLOSURE_ROTATION_TOLERANCE = 1e-9

/** Largest absolute scale difference accepted at a loop seam. */
export const LOOP_CLOSURE_SCALE_TOLERANCE = 1e-6

/** Which pose channels differ between a track's frame zero and clip end. */
export interface LoopClosureMismatch {
  readonly nodeId: string
  readonly nodeName: string
  readonly position: boolean
  readonly rotation: boolean
  readonly scale: boolean
}

/** Seam report for one clip; empty mismatches mean the loop closes. */
export interface LoopClosureReport {
  readonly loop: boolean
  readonly closed: boolean
  readonly mismatches: readonly LoopClosureMismatch[]
}

/** Normalize a finite, nonzero quaternion without changing its sign. */
export function normalizeQuaternion(rotation: Quaternion): Quaternion {
  const { x, y, z, w } = rotation
  if (![x, y, z, w].every(Number.isFinite)) {
    throw new Error('Cannot normalize a non-finite quaternion')
  }

  const length = Math.hypot(x, y, z, w)
  if (!(length > 0)) {
    throw new Error('Cannot normalize a zero-length quaternion')
  }

  return { x: x / length, y: y / length, z: z / length, w: w / length }
}

function dot(left: Quaternion, right: Quaternion): number {
  return (
    left.x * right.x +
    left.y * right.y +
    left.z * right.z +
    left.w * right.w
  )
}

function negate(rotation: Quaternion): Quaternion {
  return {
    x: -rotation.x,
    y: -rotation.y,
    z: -rotation.z,
    w: -rotation.w,
  }
}

function clonePose(pose: LocalPose): LocalPose {
  return {
    position: { ...pose.position },
    rotation: { ...pose.rotation },
    ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
  }
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

function restPose(node: PartRecord | GroupRecord): LocalPose {
  return {
    position: cloneVec3(node.position),
    rotation: normalizeQuaternion(node.rotation),
    scale: cloneVec3(node.scale),
  }
}

/**
 * The node's committed rest pose, or null when the id is not in the document.
 * Timeline key insertion uses this for a target that has no track yet.
 */
export function restPoseForNode(
  document: ProjectDocument,
  nodeId: string,
): LocalPose | null {
  const node = findNode(document, nodeId)
  return node === undefined ? null : restPose(node)
}

function asPoseKey(frame: number, pose: LocalPose): PoseKey {
  return {
    frame,
    position: cloneVec3(pose.position),
    rotation: { ...pose.rotation },
    ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
  }
}

/**
 * Normalize authored keys, sort a copy by frame and reject duplicate or
 * out-of-range frames. The input track and its key objects are not modified.
 */
function normalizedKeys(
  track: AnimationTrack,
  endFrame: number,
): PoseKey[] {
  if (track.keys.length === 0) {
    throw new Error(
      `Cannot resolve empty animation track for node "${track.nodeId}"`,
    )
  }

  const keys = track.keys.map((key): PoseKey => {
    if (
      !Number.isSafeInteger(key.frame) ||
      key.frame < 0 ||
      key.frame > endFrame
    ) {
      throw new Error(
        `Animation key frame ${key.frame} for node "${track.nodeId}" is outside 0-${endFrame}`,
      )
    }
    return {
      frame: key.frame,
      position: cloneVec3(key.position),
      rotation: normalizeQuaternion(key.rotation),
      ...(key.scale === undefined ? {} : { scale: cloneVec3(key.scale) }),
    }
  })

  keys.sort((left, right) => left.frame - right.frame)

  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index].frame === keys[index - 1].frame) {
      throw new Error(
        `Animation track for node "${track.nodeId}" repeats frame ${keys[index].frame}`,
      )
    }
  }

  return keys
}

/**
 * Make equivalent quaternion signs consistent along a track. Rotations are
 * already normalized; flipping a key keeps the same orientation while making
 * its components lie on the same hemisphere as the previous key.
 */
function alignSigns(keys: PoseKey[]): PoseKey[] {
  const aligned: PoseKey[] = []
  let previous: Quaternion | null = null

  for (const key of keys) {
    const rotation: Quaternion =
      previous !== null && dot(previous, key.rotation) < 0
        ? negate(key.rotation)
        : key.rotation
    aligned.push({ ...key, rotation })
    previous = rotation
  }

  return aligned
}

/**
 * Resolve every stored track into a deterministic key list with explicit
 * boundary poses:
 *
 * - a track without a frame-zero key starts at the node's rest transform;
 * - a track whose final key precedes the clip end holds that pose at the end;
 * - authored frame-zero and end-frame keys are kept as the explicit override;
 * - rotations are normalized and share a shortest-path sign chain.
 *
 * Clips with no keys for a node simply omit that node; renderers leave it in
 * its rest pose. The resolver throws for an invalid track rather than silently
 * changing authored data.
 */
export function resolveClipTracks(
  document: ProjectDocument,
  clip: AnimationClip,
): ResolvedClipTrack[] {
  return clip.tracks.map((track) => {
    const node = findNode(document, track.nodeId)
    if (node === undefined) {
      throw new Error(
        `Cannot resolve animation track for unknown node "${track.nodeId}"`,
      )
    }

    const rest = restPose(node)
    const keys = normalizedKeys(track, clip.endFrame).map(
      (key): PoseKey =>
        key.scale === undefined
          ? {
              ...key,
              scale: cloneVec3(rest.scale ?? { x: 1, y: 1, z: 1 }),
            }
          : key,
    )

    if (keys[0].frame > 0) {
      keys.unshift(asPoseKey(0, rest))
    }

    const last = keys[keys.length - 1]
    if (last.frame < clip.endFrame) {
      keys.push(asPoseKey(clip.endFrame, last))
    }

    return {
      nodeId: track.nodeId,
      keys: alignSigns(keys),
    }
  })
}

function lerp(left: number, right: number, blend: number): number {
  return left + (right - left) * blend
}

function lerpVec3(
  left: Vec3,
  right: Vec3,
  blend: number,
): Vec3 {
  return {
    x: lerp(left.x, right.x, blend),
    y: lerp(left.y, right.y, blend),
    z: lerp(left.z, right.z, blend),
  }
}

/**
 * Shortest-path spherical interpolation with a normalized linear fallback for
 * nearly identical orientations. Equivalent quaternion signs are compared on
 * the same hemisphere before blending.
 */
function slerp(
  left: Quaternion,
  right: Quaternion,
  blend: number,
): Quaternion {
  let rightOnPath = right
  let cosine = dot(left, right)

  if (cosine < 0) {
    rightOnPath = negate(right)
    cosine = -cosine
  }

  const clamped = Math.min(Math.max(cosine, -1), 1)

  if (clamped > 0.9995) {
    return normalizeQuaternion({
      x: lerp(left.x, rightOnPath.x, blend),
      y: lerp(left.y, rightOnPath.y, blend),
      z: lerp(left.z, rightOnPath.z, blend),
      w: lerp(left.w, rightOnPath.w, blend),
    })
  }

  const theta = Math.acos(clamped)
  const sinTheta = Math.sin(theta)
  const leftWeight = Math.sin((1 - blend) * theta) / sinTheta
  const rightWeight = Math.sin(blend * theta) / sinTheta

  return normalizeQuaternion({
    x: left.x * leftWeight + rightOnPath.x * rightWeight,
    y: left.y * leftWeight + rightOnPath.y * rightWeight,
    z: left.z * leftWeight + rightOnPath.z * rightWeight,
    w: left.w * leftWeight + rightOnPath.w * rightWeight,
  })
}

function sampleTrack(
  keys: readonly PoseKey[],
  frame: number,
): LocalPose {
  const first = keys[0]
  const last = keys[keys.length - 1]

  if (frame <= first.frame) {
    return clonePose(first)
  }
  if (frame >= last.frame) {
    return clonePose(last)
  }

  let low = 0
  let high = keys.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (keys[middle].frame <= frame) {
      low = middle
    } else {
      high = middle
    }
  }

  const lower = keys[low]
  const upper = keys[high]
  const span = upper.frame - lower.frame
  const blend = span === 0 ? 0 : (frame - lower.frame) / span

  return {
    position: lerpVec3(lower.position, upper.position, blend),
    rotation: slerp(lower.rotation, upper.rotation, blend),
    scale: lerpVec3(
      lower.scale ?? { x: 1, y: 1, z: 1 },
      upper.scale ?? { x: 1, y: 1, z: 1 },
      blend,
    ),
  }
}

/**
 * Sample resolved tracks at an integer or fractional frame and return a
 * read-only map from node id to its local pose override. Frames before the
 * first key or after the last one clamp to the boundary pose. Calling this
 * never touches the document or an `EditorSession` revision.
 */
export function sampleClipPose(
  tracks: readonly ResolvedClipTrack[],
  frame: number,
): ReadonlyMap<string, LocalPose> {
  if (!Number.isFinite(frame)) {
    throw new Error('Animation sample frame must be a finite number')
  }

  const poses = new Map<string, LocalPose>()
  for (const track of tracks) {
    if (track.keys.length === 0) {
      continue
    }
    poses.set(track.nodeId, sampleTrack(track.keys, frame))
  }

  return poses
}

function vec3Within(
  left: Vec3,
  right: Vec3,
  tolerance: number,
): boolean {
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.z - right.z) <= tolerance
  )
}

function rotationWithin(
  left: Quaternion,
  right: Quaternion,
  tolerance: number,
): boolean {
  // q and -q describe the same orientation, so compare on the unsigned
  // shortest-path hemisphere.
  return Math.abs(dot(left, right)) >= 1 - tolerance
}

/**
 * Whether two local poses describe the same effective transform. An omitted
 * scale means `restScale`, and rotations compare by orientation, so a negated
 * quaternion representing the same turn is not a visible change. This is the
 * shared tolerance behind the manual key writer's no-op check and Auto Key's
 * changed-pose test, so both paths agree on what counts as a change.
 */
export function localPosesEqual(
  left: LocalPose,
  right: LocalPose,
  restScale: Vec3,
): boolean {
  if (!vec3Within(left.position, right.position, 1e-9)) {
    return false
  }
  const leftScale = left.scale ?? restScale
  const rightScale = right.scale ?? restScale
  if (!vec3Within(leftScale, rightScale, 1e-9)) {
    return false
  }
  const a = normalizeQuaternion(left.rotation)
  const b = normalizeQuaternion(right.rotation)
  return Math.abs(dot(a, b)) > 1 - 1e-9
}

/**
 * Compare each resolved track's frame-zero and end-frame pose.
 *
 * Resolving first applies the normal boundary rules: a missing frame-zero key
 * starts at the node rest pose and a missing end key holds the final authored
 * pose. This makes a rest-derived start and an absent end key visible instead
 * of looking falsely equal. The report is pure and never edits the document.
 * Non-loop clips are still measured so callers can decide whether to warn.
 */
export function evaluateLoopClosure(
  document: ProjectDocument,
  clip: AnimationClip,
): LoopClosureReport {
  const tracks = resolveClipTracks(document, clip)
  const mismatches: LoopClosureMismatch[] = []

  for (const track of tracks) {
    const start = sampleTrack(track.keys, 0)
    const end = sampleTrack(track.keys, clip.endFrame)
    const startScale = start.scale ?? { x: 1, y: 1, z: 1 }
    const endScale = end.scale ?? { x: 1, y: 1, z: 1 }
    const position = !vec3Within(
      start.position,
      end.position,
      LOOP_CLOSURE_POSITION_TOLERANCE,
    )
    const rotation = !rotationWithin(
      start.rotation,
      end.rotation,
      LOOP_CLOSURE_ROTATION_TOLERANCE,
    )
    const scale = !vec3Within(
      startScale,
      endScale,
      LOOP_CLOSURE_SCALE_TOLERANCE,
    )

    if (position || rotation || scale) {
      const node = findNode(document, track.nodeId)
      mismatches.push({
        nodeId: track.nodeId,
        nodeName: node?.name ?? track.nodeId,
        position,
        rotation,
        scale,
      })
    }
  }

  return {
    loop: clip.loop,
    closed: mismatches.length === 0,
    mismatches,
  }
}
