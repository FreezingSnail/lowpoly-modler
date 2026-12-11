/**
 * Immutable document edits for clips and pose keys.
 *
 * Every command receives a committed `ProjectDocument` and returns a new
 * snapshot without mutating the input. Callers route finished commands through
 * `EditorSession.apply`, so creating, renaming or deleting a clip, changing
 * its length or loop flag, and setting, moving or deleting a key each becomes
 * exactly one undo step.
 *
 * Keys are stored as sorted, distinct integer frames carrying the target
 * node's absolute local position and rotation. Setting a key at an occupied
 * frame replaces the pose there. Moving a key onto another occupied frame is
 * rejected instead of overwriting authored data. A clip edited shorter than
 * one of its keys is rejected, leaving the document untouched.
 */

import type { AnimationClip, PoseKey } from './animationTypes'
import { ANIMATION_FPS } from './animationTypes'
import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'
import {
  evaluateLoopClosure,
  normalizeQuaternion,
  resolveClipTracks,
  sampleClipPose,
} from './animationPose'
import type { DocumentEdit } from './session'

export interface CreateClipOptions {
  /** Stable clip id. Must not collide with an existing clip. */
  id: string
  /** User-facing clip name. Need not be unique. */
  name: string
  /** Positive final frame. Defaults to one second at the shared time base. */
  endFrame?: number
  /** Initial loop preference. Defaults to false. */
  loop?: boolean
}

function requireNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
}

function requireFrame(frame: number, label: string): void {
  if (!Number.isSafeInteger(frame) || frame < 0) {
    throw new Error(`${label} must be a non-negative integer frame`)
  }
}

function requireEndFrame(endFrame: number): void {
  if (!Number.isSafeInteger(endFrame) || endFrame <= 0) {
    throw new Error('clip end frame must be a positive integer')
  }
}

function requireFiniteVec3(value: Vec3, label: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(value[axis])) {
      throw new Error(`${label}.${axis} must be a finite number`)
    }
  }
}

function findClip(
  document: ProjectDocument,
  clipId: string,
): AnimationClip {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error(`Cannot find animation clip "${clipId}"`)
  }
  return clip
}

function replaceClip(
  document: ProjectDocument,
  clipId: string,
  update: (clip: AnimationClip) => AnimationClip,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const next = update(clip)
  return {
    ...document,
    clips: document.clips.map((candidate) =>
      candidate.id === clipId ? next : candidate,
    ),
  }
}

function requireNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord {
  const node =
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)

  if (node === undefined) {
    throw new Error(`Cannot key unknown node "${nodeId}"`)
  }

  return node
}

/** Build a clip with no tracks. */
export function createClip(
  document: ProjectDocument,
  options: CreateClipOptions,
): ProjectDocument {
  requireNonEmpty(options.id, 'clip id')
  requireNonEmpty(options.name, 'clip name')

  const endFrame = options.endFrame ?? ANIMATION_FPS
  requireEndFrame(endFrame)

  if (document.clips.some((clip) => clip.id === options.id)) {
    throw new Error(`Cannot create clip "${options.id}": id already exists`)
  }

  const clip: AnimationClip = {
    id: options.id,
    name: options.name,
    endFrame,
    loop: options.loop ?? false,
    tracks: [],
  }

  return { ...document, clips: [...document.clips, clip] }
}

/** Rename a clip; node tracks are preserved unchanged. */
export function renameClip(
  document: ProjectDocument,
  clipId: string,
  name: string,
): ProjectDocument {
  requireNonEmpty(name, 'clip name')
  return replaceClip(document, clipId, (clip) => ({ ...clip, name }))
}

/** Remove a clip and all of its tracks. */
export function deleteClip(
  document: ProjectDocument,
  clipId: string,
): ProjectDocument {
  findClip(document, clipId)
  return {
    ...document,
    clips: document.clips.filter((clip) => clip.id !== clipId),
  }
}

/**
 * Set a clip's final frame. Growing is always safe. Shrinking past an authored
 * key throws before any snapshot is built, so a failed edit loses no data.
 */
export function setClipLength(
  document: ProjectDocument,
  clipId: string,
  endFrame: number,
): ProjectDocument {
  requireEndFrame(endFrame)

  return replaceClip(document, clipId, (clip) => {
    for (const track of clip.tracks) {
      const last = track.keys[track.keys.length - 1]
      if (last !== undefined && last.frame > endFrame) {
        throw new Error(
          `Cannot shorten clip "${clipId}" to frame ${endFrame}: node "${track.nodeId}" has a key at frame ${last.frame}`,
        )
      }
    }

    return { ...clip, endFrame }
  })
}

/** Set the clip's stored loop preference. Playback remains a consumer setting. */
export function setClipLoop(
  document: ProjectDocument,
  clipId: string,
  loop: boolean,
): ProjectDocument {
  if (typeof loop !== 'boolean') {
    throw new Error('clip loop preference must be a boolean')
  }
  return replaceClip(document, clipId, (clip) => ({ ...clip, loop }))
}

/** Flip the clip's loop preference. */
export function toggleClipLoop(
  document: ProjectDocument,
  clipId: string,
): ProjectDocument {
  return replaceClip(document, clipId, (clip) => ({ ...clip, loop: !clip.loop }))
}

function componentsEqual(left: Vec3, right: Vec3): boolean {
  return (
    Math.abs(left.x - right.x) <= 1e-9 &&
    Math.abs(left.y - right.y) <= 1e-9 &&
    Math.abs(left.z - right.z) <= 1e-9
  )
}

/**
 * Whether two keys describe the same effective pose. An omitted scale means
 * the node's rest scale, and rotations compare by orientation, so a negated
 * quaternion representing the same turn is not a visible change.
 */
function sameEffectivePose(
  left: PoseKey,
  right: PoseKey,
  restScale: Vec3,
): boolean {
  if (!componentsEqual(left.position, right.position)) {
    return false
  }
  const leftScale = left.scale ?? restScale
  const rightScale = right.scale ?? restScale
  if (!componentsEqual(leftScale, rightScale)) {
    return false
  }
  const a = normalizeQuaternion(left.rotation)
  const b = normalizeQuaternion(right.rotation)
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
  return dot > 1 - 1e-9
}

/**
 * Capture both position and rotation for one target at one frame. An existing
 * key at that frame is replaced; a missing track is created. The rotation is
 * normalized so equivalent quaternion signs are accepted. Rewriting the pose
 * already stored at that frame returns the document unchanged, so Add
 * Keyframe at a sampled pose adds no history entry.
 */
export function setKey(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  key: PoseKey,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const node = requireNode(document, nodeId)
  requireFrame(key.frame, 'key frame')

  if (key.frame > clip.endFrame) {
    throw new Error(
      `Cannot set key at frame ${key.frame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }

  requireFiniteVec3(key.position, 'key position')
  if (key.scale !== undefined) {
    requireFiniteVec3(key.scale, 'key scale')
  }
  const rotation = normalizeQuaternion(key.rotation)
  const storedKey: PoseKey = {
    frame: key.frame,
    position: { ...key.position },
    rotation,
    ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
  }

  const existing = clip.tracks.find((track) => track.nodeId === nodeId)
  const current = existing?.keys.find((candidate) => candidate.frame === key.frame)
  if (
    current !== undefined &&
    sameEffectivePose(current, storedKey, node.scale)
  ) {
    return document
  }
  const keys = existing === undefined
    ? [storedKey]
    : [
        ...existing.keys.filter((candidate) => candidate.frame !== key.frame),
        storedKey,
      ]
  keys.sort((left, right) => left.frame - right.frame)

  const tracks = existing === undefined
    ? [...clip.tracks, { nodeId, keys }]
    : clip.tracks.map((track) =>
        track.nodeId === nodeId ? { ...track, keys } : track,
      )

  return replaceClip(document, clipId, () => ({ ...clip, tracks }))
}

/**
 * Move one key to a new frame without changing its pose. A destination frame
 * already occupied by another key is rejected. Moving a key onto its own frame
 * is a no-op.
 */
export function moveKey(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  fromFrame: number,
  toFrame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requireFrame(fromFrame, 'source key frame')
  requireFrame(toFrame, 'destination key frame')

  if (toFrame > clip.endFrame) {
    throw new Error(
      `Cannot move key to frame ${toFrame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }

  const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)
  if (track === undefined) {
    throw new Error(`Cannot find a key track for node "${nodeId}"`)
  }

  const key = track.keys.find((candidate) => candidate.frame === fromFrame)
  if (key === undefined) {
    throw new Error(
      `Cannot find a key for node "${nodeId}" at frame ${fromFrame}`,
    )
  }

  if (fromFrame === toFrame) {
    return document
  }

  if (track.keys.some((candidate) => candidate.frame === toFrame)) {
    throw new Error(
      `Cannot move key to frame ${toFrame}: node "${nodeId}" already has a key there`,
    )
  }

  const keys = track.keys
    .map((candidate) =>
      candidate.frame === fromFrame
        ? { ...candidate, frame: toFrame }
        : candidate,
    )
    .sort((left, right) => left.frame - right.frame)

  return replaceClip(document, clipId, () => ({
    ...clip,
    tracks: clip.tracks.map((candidate) =>
      candidate.nodeId === nodeId ? { ...candidate, keys } : candidate,
    ),
  }))
}

/**
 * Delete one key. Removing a track's final key removes the track too, keeping
 * the document valid; the clip itself remains.
 */
export function deleteKey(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  frame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requireFrame(frame, 'key frame')

  const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)
  if (track === undefined) {
    throw new Error(`Cannot find a key track for node "${nodeId}"`)
  }

  const keys = track.keys.filter((candidate) => candidate.frame !== frame)
  if (keys.length === track.keys.length) {
    throw new Error(`Cannot find a key for node "${nodeId}" at frame ${frame}`)
  }

  const tracks = keys.length === 0
    ? clip.tracks.filter((candidate) => candidate.nodeId !== nodeId)
    : clip.tracks.map((candidate) =>
        candidate.nodeId === nodeId ? { ...candidate, keys } : candidate,
      )

  return replaceClip(document, clipId, () => ({ ...clip, tracks }))
}

/**
 * Copy every open track's resolved frame-zero pose to the clip end frame.
 *
 * The resolver supplies the node rest pose when a track has no frame-zero key
 * and holds the last authored pose when the end key is missing, so both cases
 * close exactly as previewed. Matching tracks are left byte-identical and an
 * already-closed clip returns the same document. One call is one undo step;
 * nothing rewrites clips on load or export.
 */
export function closeLoop(
  document: ProjectDocument,
  clipId: string,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const report = evaluateLoopClosure(document, clip)
  if (report.mismatches.length === 0) {
    return document
  }

  const openNodeIds = new Set(
    report.mismatches.map((mismatch) => mismatch.nodeId),
  )
  const resolvedById = new Map(
    resolveClipTracks(document, clip).map((track) => [track.nodeId, track]),
  )

  const tracks = clip.tracks.map((track) => {
    if (!openNodeIds.has(track.nodeId)) {
      return track
    }

    const resolved = resolvedById.get(track.nodeId)
    const pose = resolved === undefined
      ? undefined
      : sampleClipPose([resolved], 0).get(track.nodeId)
    if (pose === undefined) {
      throw new Error(
        `Cannot close loop for node "${track.nodeId}": no resolved frame-zero pose`,
      )
    }

    const endKey: PoseKey = {
      frame: clip.endFrame,
      position: { ...pose.position },
      rotation: { ...pose.rotation },
      ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
    }
    const keys = [
      ...track.keys.filter((key) => key.frame !== clip.endFrame),
      endKey,
    ].sort((left, right) => left.frame - right.frame)

    return { ...track, keys }
  })

  return replaceClip(document, clipId, () => ({ ...clip, tracks }))
}

/** Session-compatible edit for {@link createClip}. */
export function createClipEdit(options: CreateClipOptions): DocumentEdit {
  return (document) => createClip(document, options)
}

/** Session-compatible edit for {@link renameClip}. */
export function renameClipEdit(
  clipId: string,
  name: string,
): DocumentEdit {
  return (document) => renameClip(document, clipId, name)
}

/** Session-compatible edit for {@link deleteClip}. */
export function deleteClipEdit(clipId: string): DocumentEdit {
  return (document) => deleteClip(document, clipId)
}

/** Session-compatible edit for {@link setClipLength}. */
export function setClipLengthEdit(
  clipId: string,
  endFrame: number,
): DocumentEdit {
  return (document) => setClipLength(document, clipId, endFrame)
}

/** Session-compatible edit for {@link setClipLoop}. */
export function setClipLoopEdit(
  clipId: string,
  loop: boolean,
): DocumentEdit {
  return (document) => setClipLoop(document, clipId, loop)
}

/** Session-compatible edit for {@link toggleClipLoop}. */
export function toggleClipLoopEdit(clipId: string): DocumentEdit {
  return (document) => toggleClipLoop(document, clipId)
}

/** Session-compatible edit for {@link setKey}. */
export function setKeyEdit(
  clipId: string,
  nodeId: string,
  key: PoseKey,
): DocumentEdit {
  return (document) => setKey(document, clipId, nodeId, key)
}

/** Session-compatible edit for {@link moveKey}. */
export function moveKeyEdit(
  clipId: string,
  nodeId: string,
  fromFrame: number,
  toFrame: number,
): DocumentEdit {
  return (document) => moveKey(document, clipId, nodeId, fromFrame, toFrame)
}

/** Session-compatible edit for {@link deleteKey}. */
export function deleteKeyEdit(
  clipId: string,
  nodeId: string,
  frame: number,
): DocumentEdit {
  return (document) => deleteKey(document, clipId, nodeId, frame)
}

/** Session-compatible edit for {@link closeLoop}. */
export function closeLoopEdit(clipId: string): DocumentEdit {
  return (document) => closeLoop(document, clipId)
}
