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

import {
  cameraProjectionFor,
  type AnimationClip,
  type TimelineMarker,
  type CameraAnimationTrack,
  type CameraCut,
  type CameraPoseKey,
  type PoseKey,
} from './animationTypes'
import { ANIMATION_FPS } from './animationTypes'
import type {
  GroupRecord,
  NamedCameraRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'
import {
  evaluateLoopClosure,
  localPosesEqual,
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
    for (const track of clip.cameraTracks ?? []) {
      const last = track.keys[track.keys.length - 1]
      if (last !== undefined && last.frame > endFrame) {
        throw new Error(
          `Cannot shorten clip "${clipId}" to frame ${endFrame}: camera "${track.cameraId}" has a key at frame ${last.frame}`,
        )
      }
    }
    if (clip.textureKeys?.some((key) => key.frame > endFrame)) {
      throw new Error('Remove texture keys beyond the new end frame first')
    }
    if (clip.markers?.some((marker) => marker.frame > endFrame)) {
      throw new Error('Move or remove markers beyond the new end frame first')
    }
    for (const cut of clip.cameraCuts ?? []) {
      if (cut.frame > endFrame) {
        throw new Error(
          `Cannot shorten clip "${clipId}" to frame ${endFrame}: camera cuts include frame ${cut.frame}`,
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

/**
 * Whether two keys describe the same effective pose. Delegates to
 * `localPosesEqual`, the comparison Auto Key also uses, so a negated
 * quaternion representing the same turn never generates extra history.
 */
function sameEffectivePose(
  left: PoseKey,
  right: PoseKey,
  restScale: Vec3,
): boolean {
  return localPosesEqual(left, right, restScale)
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

/** Copy selected closed local tracks into an empty destination clip. */
export function repeatNodeTracks(
  document: ProjectDocument,
  sourceClipId: string,
  targetClipId: string,
  nodeIds: readonly string[],
  cycles: number,
  allowDisjointAppend = false,
): ProjectDocument {
  const source = findClip(document, sourceClipId)
  const target = findClip(document, targetClipId)
  if (source.id === target.id) throw new Error('source and target clips must differ')
  if (!source.loop || !target.loop) throw new Error('source and target clips must loop')
  if (!Number.isSafeInteger(cycles) || cycles < 2 || cycles > 32) throw new Error('cycles must be a safe integer from 2 through 32')
  const endFrame = source.endFrame * cycles
  if (!Number.isSafeInteger(endFrame) || target.endFrame !== endFrame) throw new Error('target duration must equal cycles × source endFrame using safe integer arithmetic')
  if (nodeIds.length < 1 || nodeIds.length > 32 || new Set(nodeIds).size !== nodeIds.length) throw new Error('nodeIds must contain 1–32 distinct ids')
  if ((!allowDisjointAppend && target.tracks.length) || (target.cameraTracks?.length ?? 0) || (target.cameraCuts?.length ?? 0) || (target.markers?.length ?? 0) || (target.textureKeys?.length ?? 0)) throw new Error('target clip must have no existing tracks or unrelated lanes')
  if (nodeIds.some(nodeId => target.tracks.some(track => track.nodeId === nodeId))) throw new Error('target already contains a selected node track')
  const resolved = new Map(resolveClipTracks(document, source).map(track => [track.nodeId, track]))
  const selected = nodeIds.map(nodeId => {
    const original = source.tracks.find(track => track.nodeId === nodeId)
    const track = resolved.get(nodeId)
    const node = document.parts.find(item => item.id === nodeId) ?? document.groups.find(item => item.id === nodeId)
    if (!original || !track || !node) throw new Error(`source has no track for node "${nodeId}"`)
    const closure = evaluateLoopClosure(document, { ...source, tracks: [original] })
    if (!closure.closed) throw new Error(`source track for node "${nodeId}" does not close`)
    const count = cycles * (track.keys.length - 1) + 1
    if (count > 2048) throw new Error(`repeated track for node "${nodeId}" exceeds 2048 keys`)
    return { nodeId, track, original, count }
  })
  const generatedCount = selected.reduce((sum, item) => sum + item.count, 0)
  if (!Number.isSafeInteger(generatedCount) || generatedCount > 8192) throw new Error('repeat command exceeds 8192 generated keys')
  const tracks = selected.map(({ nodeId, track, original }) => {
    // Preserve authored quaternion signs and optional scale. The evaluator
    // supplies only implicit rest and held endpoint keys.
    const authored = new Map(original.keys.map(key => [key.frame, key]))
    const keys: PoseKey[] = []
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      const limit = cycle === cycles - 1 ? track.keys.length : track.keys.length - 1
      for (let index = 0; index < limit; index += 1) {
        const key = authored.get(track.keys[index].frame) ?? track.keys[index]
        keys.push({ ...key, frame: key.frame + cycle * source.endFrame,
          position: { ...key.position }, rotation: { ...key.rotation },
          ...(key.scale === undefined ? {} : { scale: { ...key.scale } }) })
      }
    }
    return { nodeId, keys }
  })
  return replaceClip(document, targetClipId, clip => ({ ...clip, tracks: [...clip.tracks, ...tracks] }))
}

function requireCamera(
  document: ProjectDocument,
  cameraId: string,
): NamedCameraRecord {
  const camera = (document.cameras ?? []).find(
    (candidate) => candidate.id === cameraId,
  )
  if (camera === undefined) {
    throw new Error(`Cannot key unknown camera "${cameraId}"`)
  }
  return camera
}

function requireUnlockedCamera(camera: NamedCameraRecord): void {
  if (camera.locked === true) {
    throw new Error(
      `Cannot edit camera animation for locked camera "${camera.id}": unlock it first`,
    )
  }
}

function withCameraTracks(
  clip: AnimationClip,
  cameraTracks: CameraAnimationTrack[],
): AnimationClip {
  const { cameraTracks: _ignored, ...rest } = clip
  void _ignored
  return cameraTracks.length === 0
    ? rest
    : { ...rest, cameraTracks }
}

function normalizeCameraKey(
  key: CameraPoseKey,
  clip: AnimationClip,
  clipId: string,
  camera: NamedCameraRecord,
  cameraId: string,
): CameraPoseKey {
  requireFrame(key.frame, 'camera key frame')
  if (key.frame > clip.endFrame) {
    throw new Error(
      `Cannot set camera key at frame ${key.frame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }
  requireFiniteVec3(key.eye, 'camera key eye')
  if (!Number.isFinite(key.focus) || !(key.focus > 0)) {
    throw new Error('camera key focus must be finite and positive')
  }
  const rotation = normalizeQuaternion(key.rotation)
  const projection = cameraProjectionFor(camera)
  let lens: { fovDegrees: number } | { orthoHeight: number }
  if (projection === 'perspective') {
    if (key.orthoHeight !== undefined) {
      throw new Error(
        `Camera "${cameraId}" is perspective and cannot use orthoHeight keys`,
      )
    }
    if (
      key.fovDegrees === undefined
      || !Number.isFinite(key.fovDegrees)
      || key.fovDegrees <= 0
      || key.fovDegrees >= 180
    ) {
      throw new Error(
        `Camera "${cameraId}" key fovDegrees must be finite with 0 < fov < 180`,
      )
    }
    lens = { fovDegrees: key.fovDegrees }
  } else {
    if (key.fovDegrees !== undefined) {
      throw new Error(
        `Camera "${cameraId}" is orthographic and cannot use fovDegrees keys`,
      )
    }
    if (
      key.orthoHeight === undefined
      || !Number.isFinite(key.orthoHeight)
      || key.orthoHeight <= 0
    ) {
      throw new Error(
        `Camera "${cameraId}" key orthoHeight must be finite and positive`,
      )
    }
    lens = { orthoHeight: key.orthoHeight }
  }
  if (key.shift !== undefined) {
    if (
      !Number.isFinite(key.shift.x)
      || !Number.isFinite(key.shift.y)
      || Object.keys(key.shift).some((entry) => entry !== 'x' && entry !== 'y')
    ) {
      throw new Error('camera key shift must be a finite { x, y } object')
    }
  }
  if (key.hold !== undefined && (!Number.isFinite(key.hold) || key.hold < 0)) {
    throw new Error('camera key hold must be finite and non-negative')
  }
  if (
    key.easing !== undefined
    && key.easing !== 'linear'
    && key.easing !== 'eased'
  ) {
    throw new Error("camera key easing must be 'linear' or 'eased'")
  }

  return {
    frame: key.frame,
    eye: { ...key.eye },
    rotation,
    focus: key.focus,
    ...lens,
    ...(key.shift === undefined
      ? {}
      : { shift: { x: key.shift.x, y: key.shift.y } }),
    ...(key.hold === undefined ? {} : { hold: key.hold }),
    ...(key.easing === undefined ? {} : { easing: key.easing }),
  }
}

function sameEffectiveCameraKey(
  left: CameraPoseKey,
  right: CameraPoseKey,
): boolean {
  if (
    Math.abs(left.eye.x - right.eye.x) > 1e-9
    || Math.abs(left.eye.y - right.eye.y) > 1e-9
    || Math.abs(left.eye.z - right.eye.z) > 1e-9
  ) {
    return false
  }
  if (Math.abs(left.focus - right.focus) > 1e-9) {
    return false
  }
  const rotationDot =
    left.rotation.x * right.rotation.x
    + left.rotation.y * right.rotation.y
    + left.rotation.z * right.rotation.z
    + left.rotation.w * right.rotation.w
  if (Math.abs(rotationDot) <= 1 - 1e-9) {
    return false
  }
  if (
    Math.abs((left.fovDegrees ?? 0) - (right.fovDegrees ?? 0)) > 1e-9
    || Math.abs((left.orthoHeight ?? 0) - (right.orthoHeight ?? 0)) > 1e-9
  ) {
    return false
  }
  if (
    Math.abs((left.shift?.x ?? 0) - (right.shift?.x ?? 0)) > 1e-9
    || Math.abs((left.shift?.y ?? 0) - (right.shift?.y ?? 0)) > 1e-9
  ) {
    return false
  }
  return (
    (left.hold ?? 0) === (right.hold ?? 0)
    && (left.easing ?? 'linear') === (right.easing ?? 'linear')
  )
}

/**
 * Set or replace one full camera pose key at an integer frame (FL8.10).
 * Locked cameras reject before any document snapshot is built. Rewriting the
 * same effective pose returns the document unchanged.
 */
export function setCameraKey(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  key: CameraPoseKey,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const camera = requireCamera(document, cameraId)
  requireUnlockedCamera(camera)
  const storedKey = normalizeCameraKey(key, clip, clipId, camera, cameraId)

  const cameraTracks = clip.cameraTracks ?? []
  const existing = cameraTracks.find((track) => track.cameraId === cameraId)
  const current = existing?.keys.find(
    (candidate) => candidate.frame === storedKey.frame,
  )
  if (current !== undefined && sameEffectiveCameraKey(current, storedKey)) {
    return document
  }
  const keys = existing === undefined
    ? [storedKey]
    : [
        ...existing.keys.filter(
          (candidate) => candidate.frame !== storedKey.frame,
        ),
        storedKey,
      ]
  keys.sort((left, right) => left.frame - right.frame)

  const nextTracks = existing === undefined
    ? [...cameraTracks, { cameraId, keys }]
    : cameraTracks.map((track) =>
        track.cameraId === cameraId ? { ...track, keys } : track,
      )

  return replaceClip(document, clipId, (currentClip) =>
    withCameraTracks(currentClip, nextTracks),
  )
}

/**
 * Replace every camera key inside an inclusive frame range with a generated
 * batch (FL8.12). Keys outside the range keep their exact stored objects.
 * The whole range replacement is one pure document transformation: every
 * incoming key is validated before any snapshot is built, locked cameras and
 * out-of-range/duplicate frames reject, and re-applying an equivalent batch
 * returns the document unchanged so repeat applications add no undo step.
 */
export function replaceCameraKeysInRange(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  startFrame: number,
  endFrame: number,
  keys: readonly CameraPoseKey[],
): ProjectDocument {
  const clip = findClip(document, clipId)
  const camera = requireCamera(document, cameraId)
  requireUnlockedCamera(camera)
  requireFrame(startFrame, 'replacement start frame')
  requireFrame(endFrame, 'replacement end frame')
  if (endFrame < startFrame) {
    throw new Error(
      `Camera key replacement range ${startFrame}–${endFrame} must end at or after its start`,
    )
  }
  if (endFrame > clip.endFrame) {
    throw new Error(
      `Cannot replace camera keys in frames ${startFrame}–${endFrame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }
  if (keys.length === 0) {
    throw new Error(
      `Cannot replace camera keys in frames ${startFrame}–${endFrame} with an empty key set`,
    )
  }

  const storedKeys = keys.map((key) => {
    if (key.frame < startFrame || key.frame > endFrame) {
      throw new Error(
        `Generated camera key at frame ${key.frame} is outside replacement range ${startFrame}–${endFrame}`,
      )
    }
    return normalizeCameraKey(key, clip, clipId, camera, cameraId)
  })
  storedKeys.sort((left, right) => left.frame - right.frame)
  for (let index = 1; index < storedKeys.length; index += 1) {
    if (storedKeys[index].frame === storedKeys[index - 1].frame) {
      throw new Error(
        `Generated camera keys repeat frame ${storedKeys[index].frame}`,
      )
    }
  }

  const cameraTracks = clip.cameraTracks ?? []
  const existing = cameraTracks.find((track) => track.cameraId === cameraId)
  const existingKeys = existing?.keys ?? []
  const currentInRange = existingKeys
    .filter((key) => key.frame >= startFrame && key.frame <= endFrame)
    .sort((left, right) => left.frame - right.frame)
  const unchangedInRange =
    currentInRange.length === storedKeys.length &&
    currentInRange.every((key, index) =>
      sameEffectiveCameraKey(key, storedKeys[index]),
    )
  if (unchangedInRange && existing !== undefined) {
    return document
  }

  const preserved = existingKeys.filter(
    (key) => key.frame < startFrame || key.frame > endFrame,
  )
  const nextKeys = [...preserved, ...storedKeys].sort(
    (left, right) => left.frame - right.frame,
  )
  const nextTracks = existing === undefined
    ? [...cameraTracks, { cameraId, keys: nextKeys }]
    : cameraTracks.map((track) =>
        track.cameraId === cameraId ? { ...track, keys: nextKeys } : track,
      )

  return replaceClip(document, clipId, (currentClip) =>
    withCameraTracks(currentClip, nextTracks),
  )
}

/** Move one camera key to a new frame; occupied destinations reject. */
export function moveCameraKey(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  fromFrame: number,
  toFrame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const camera = requireCamera(document, cameraId)
  requireUnlockedCamera(camera)
  requireFrame(fromFrame, 'source camera key frame')
  requireFrame(toFrame, 'destination camera key frame')

  if (toFrame > clip.endFrame) {
    throw new Error(
      `Cannot move camera key to frame ${toFrame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }

  const track = (clip.cameraTracks ?? []).find(
    (candidate) => candidate.cameraId === cameraId,
  )
  if (track === undefined) {
    throw new Error(`Cannot find a camera key track for camera "${cameraId}"`)
  }

  const key = track.keys.find((candidate) => candidate.frame === fromFrame)
  if (key === undefined) {
    throw new Error(
      `Cannot find a camera key for camera "${cameraId}" at frame ${fromFrame}`,
    )
  }
  if (fromFrame === toFrame) {
    return document
  }
  if (track.keys.some((candidate) => candidate.frame === toFrame)) {
    throw new Error(
      `Cannot move camera key to frame ${toFrame}: camera "${cameraId}" already has a key there`,
    )
  }

  const keys = track.keys
    .map((candidate) =>
      candidate.frame === fromFrame
        ? { ...candidate, frame: toFrame }
        : candidate,
    )
    .sort((left, right) => left.frame - right.frame)

  return replaceClip(document, clipId, (currentClip) =>
    withCameraTracks(
      currentClip,
      (currentClip.cameraTracks ?? []).map((candidate) =>
        candidate.cameraId === cameraId ? { ...candidate, keys } : candidate,
      ),
    ),
  )
}

/**
 * Delete one camera key; removing the final key removes the camera track and
 * omits an empty cameraTracks field so legacy documents stay byte-identical.
 */
export function deleteCameraKey(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  frame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const camera = requireCamera(document, cameraId)
  requireUnlockedCamera(camera)
  requireFrame(frame, 'camera key frame')

  const track = (clip.cameraTracks ?? []).find(
    (candidate) => candidate.cameraId === cameraId,
  )
  if (track === undefined) {
    throw new Error(`Cannot find a camera key track for camera "${cameraId}"`)
  }
  const keys = track.keys.filter((candidate) => candidate.frame !== frame)
  if (keys.length === track.keys.length) {
    throw new Error(
      `Cannot find a camera key for camera "${cameraId}" at frame ${frame}`,
    )
  }
  const nextTracks = keys.length === 0
    ? (clip.cameraTracks ?? []).filter(
        (candidate) => candidate.cameraId !== cameraId,
      )
    : (clip.cameraTracks ?? []).map((candidate) =>
        candidate.cameraId === cameraId ? { ...candidate, keys } : candidate,
      )

  return replaceClip(document, clipId, (currentClip) =>
    withCameraTracks(currentClip, nextTracks),
  )
}

/**
 * Return the clip's sorted camera cut list, rejecting malformed stored data
 * before any new snapshot is built. An omitted or empty list is valid for
 * legacy clips; a nonempty list requires its first cut at frame zero,
 * strictly ascending integer frames inside the clip and known saved cameras.
 */
function readCameraCuts(
  document: ProjectDocument,
  clip: AnimationClip,
): CameraCut[] {
  const cuts = clip.cameraCuts ?? []
  let previousFrame: number | null = null
  return cuts.map((cut, index) => {
    const copy: CameraCut = { frame: cut.frame, cameraId: cut.cameraId }
    requireFrame(copy.frame, 'camera cut frame')
    if (copy.frame > clip.endFrame) {
      throw new Error(
        `Camera cut frame ${copy.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      )
    }
    requireNonEmpty(copy.cameraId, 'camera cut camera id')
    requireCamera(document, copy.cameraId)
    if (index === 0 && copy.frame !== 0) {
      throw new Error(
        `Camera cuts for clip "${clip.id}" must start with a cut at frame 0`,
      )
    }
    if (previousFrame !== null) {
      if (copy.frame === previousFrame) {
        throw new Error(
          `Camera cuts for clip "${clip.id}" repeat frame ${copy.frame}`,
        )
      }
      if (copy.frame < previousFrame) {
        throw new Error(
          `Camera cuts for clip "${clip.id}" must be sorted in ascending frame order`,
        )
      }
    }
    previousFrame = copy.frame
    return copy
  })
}

function withCameraCuts(
  clip: AnimationClip,
  cameraCuts: CameraCut[],
): AnimationClip {
  const { cameraCuts: _ignored, ...rest } = clip
  void _ignored
  return cameraCuts.length === 0
    ? rest
    : {
        ...rest,
        cameraCuts: cameraCuts.map((cut) => ({
          frame: cut.frame,
          cameraId: cut.cameraId,
        })),
      }
}

/**
 * Insert one hard camera cut into a clip (FL8.19). The first cut of a clip
 * must sit at frame zero; duplicate frames, frames outside the clip and
 * unknown camera ids reject without changing the document. Cuts never edit
 * the referenced camera record, so locked cameras remain valid selections.
 */
export function insertCameraCut(
  document: ProjectDocument,
  clipId: string,
  cut: CameraCut,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const cuts = readCameraCuts(document, clip)
  requireFrame(cut.frame, 'camera cut frame')
  requireNonEmpty(cut.cameraId, 'camera cut camera id')
  if (cut.frame > clip.endFrame) {
    throw new Error(
      `Cannot insert camera cut at frame ${cut.frame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }
  requireCamera(document, cut.cameraId)
  if (cuts.length === 0 && cut.frame !== 0) {
    throw new Error(
      `Cannot insert camera cut at frame ${cut.frame}: first camera cut must be at frame 0`,
    )
  }
  if (cuts.some((candidate) => candidate.frame === cut.frame)) {
    throw new Error(
      `Cannot insert camera cut at frame ${cut.frame}: a cut already exists there`,
    )
  }
  const next = [...cuts, { frame: cut.frame, cameraId: cut.cameraId }].sort(
    (left, right) => left.frame - right.frame,
  )
  return replaceClip(document, clipId, (current) =>
    withCameraCuts(current, next),
  )
}

/**
 * Retime one existing camera cut without changing its selected camera
 * (FL8.19). The frame-zero cut must remain at zero, collisions and frames
 * outside the clip reject; retiming onto its own frame is a no-op.
 */
export function retimeCameraCut(
  document: ProjectDocument,
  clipId: string,
  fromFrame: number,
  toFrame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const cuts = readCameraCuts(document, clip)
  requireFrame(fromFrame, 'source camera cut frame')
  requireFrame(toFrame, 'destination camera cut frame')
  if (toFrame > clip.endFrame) {
    throw new Error(
      `Cannot retime camera cut to frame ${toFrame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }
  const existing = cuts.find((candidate) => candidate.frame === fromFrame)
  if (existing === undefined) {
    throw new Error(
      `Cannot find a camera cut at frame ${fromFrame} in clip "${clipId}"`,
    )
  }
  if (fromFrame === toFrame) {
    return document
  }
  if (fromFrame === 0) {
    throw new Error(
      `Cannot retime frame-0 camera cut for clip "${clipId}": the sequence must start at frame 0`,
    )
  }
  if (cuts.some((candidate) => candidate.frame === toFrame)) {
    throw new Error(
      `Cannot retime camera cut to frame ${toFrame}: a cut already exists there`,
    )
  }
  const next = cuts
    .map((candidate) =>
      candidate.frame === fromFrame ? { ...candidate, frame: toFrame } : candidate,
    )
    .sort((left, right) => left.frame - right.frame)
  return replaceClip(document, clipId, (current) =>
    withCameraCuts(current, next),
  )
}

/**
 * Remove one camera cut (FL8.19). Removing the frame-zero cut while later
 * cuts remain would leave an invalid sequence and rejects; removing the last
 * cut omits `cameraCuts` so legacy documents stay byte-identical.
 */
export function removeCameraCut(
  document: ProjectDocument,
  clipId: string,
  frame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  const cuts = readCameraCuts(document, clip)
  requireFrame(frame, 'camera cut frame')
  if (!cuts.some((candidate) => candidate.frame === frame)) {
    throw new Error(
      `Cannot find a camera cut at frame ${frame} in clip "${clipId}"`,
    )
  }
  if (frame === 0 && cuts.length > 1) {
    throw new Error(
      `Cannot remove frame-0 camera cut for clip "${clipId}" while later cuts remain`,
    )
  }
  const next = cuts.filter((candidate) => candidate.frame !== frame)
  return replaceClip(document, clipId, (current) =>
    withCameraCuts(current, next),
  )
}

/** Session-compatible edit for {@link insertCameraCut}. */
export function insertCameraCutEdit(
  clipId: string,
  cut: CameraCut,
): DocumentEdit {
  return (document) => insertCameraCut(document, clipId, cut)
}

/** Session-compatible edit for {@link retimeCameraCut}. */
export function retimeCameraCutEdit(
  clipId: string,
  fromFrame: number,
  toFrame: number,
): DocumentEdit {
  return (document) => retimeCameraCut(document, clipId, fromFrame, toFrame)
}

/** Session-compatible edit for {@link removeCameraCut}. */
export function removeCameraCutEdit(
  clipId: string,
  frame: number,
): DocumentEdit {
  return (document) => removeCameraCut(document, clipId, frame)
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

/** Session-compatible edit for {@link setCameraKey}. */
export function setCameraKeyEdit(
  clipId: string,
  cameraId: string,
  key: CameraPoseKey,
): DocumentEdit {
  return (document) => setCameraKey(document, clipId, cameraId, key)
}

/** Session-compatible edit for {@link replaceCameraKeysInRange}. */
export function replaceCameraKeysInRangeEdit(
  clipId: string,
  cameraId: string,
  startFrame: number,
  endFrame: number,
  keys: readonly CameraPoseKey[],
): DocumentEdit {
  return (document) =>
    replaceCameraKeysInRange(
      document,
      clipId,
      cameraId,
      startFrame,
      endFrame,
      keys,
    )
}

/** Session-compatible edit for {@link moveCameraKey}. */
export function moveCameraKeyEdit(
  clipId: string,
  cameraId: string,
  fromFrame: number,
  toFrame: number,
): DocumentEdit {
  return (document) =>
    moveCameraKey(document, clipId, cameraId, fromFrame, toFrame)
}

/** Session-compatible edit for {@link deleteCameraKey}. */
export function deleteCameraKeyEdit(
  clipId: string,
  cameraId: string,
  frame: number,
): DocumentEdit {
  return (document) =>
    deleteCameraKey(document, clipId, cameraId, frame)
}

/** Edits use clip-local identifiers so renaming and moving preserve identity. */
export function editMarker(clipId: string, id: string, value: Omit<TimelineMarker, 'id'> | null): DocumentEdit {
  return (document) => replaceClip(document, clipId, (clip) => {
    requireNonEmpty(id, 'marker id')
    const { markers = [], ...rest } = clip
    const next = markers.filter((m) => m.id !== id)
    if (value !== null) {
      requireNonEmpty(value.name, 'marker name')
      requireFrame(value.frame, 'marker frame')
      if (value.frame > clip.endFrame) throw new Error('Marker outside clip')
      next.push({ id, name: value.name.trim(), frame: value.frame })
      next.sort((a, b) => a.frame - b.frame)
    } else if (next.length === markers.length) {
      throw new Error('Unknown marker')
    }
    return next.length ? { ...rest, markers: next } : rest
  })
}
