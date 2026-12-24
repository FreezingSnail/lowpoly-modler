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
  type PropertyLane,
  type PropertyLaneKey,
  type PropertyLaneValue,
  type PropertyTargetKind,
} from './animationTypes'
import {
  PROJECT_PROPERTY_TARGET_ID,
  PROPERTY_LANE_REGISTRY,
  clonePropertyTracks,
  clonePropertyValue,
  materialConsumerPartIds,
  propertyDescriptorFor,
  propertyValueProblem,
  restPropertyValue,
  resolvePropertyTracks,
  samplePropertyLaneValue,
  type PropertyRegistry,
  type SampledPropertyEntry,
  type SampledPropertyOverlay,
} from './propertyLanes'
import { ANIMATION_FPS } from './animationTypes'
import {
  pruneDocumentCinematicRecordsForDeletedClip,
  type GroupRecord,
  type NamedCameraRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import {
  evaluateLoopClosure,
  localPosesEqual,
  normalizeQuaternion,
  resolveClipTracks,
  sampleClipPose,
} from './animationPose'
import { assertNestedSourceDeletable } from './nestedClips'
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

/**
 * Remove a clip and all of its tracks.
 *
 * C3 (1.7 recheck / 1.17 wiring): deleting a clip that other clips nest
 * as a source refuses coded (`nested-source-in-use`, naming the
 * referring instances) instead of leaving unresolved nested references
 * that refuse scrub at evaluation. Remove the instances or bake the
 * parent clips first.
 */
export function deleteClip(
  document: ProjectDocument,
  clipId: string,
): ProjectDocument {
  findClip(document, clipId)
  assertNestedSourceDeletable(document.clips, clipId)
  // R3 (1.17 repair): clip-scoped constraints/rigs scrub in the same
  // edit (prune-consistent with node delete), so the result validates.
  return pruneDocumentCinematicRecordsForDeletedClip(
    {
      ...document,
      clips: document.clips.filter((clip) => clip.id !== clipId),
    },
    clipId,
  )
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
    for (const lane of clip.propertyTracks ?? []) {
      const blocking = lane.keys.find((key) => key.frame > endFrame)
      if (blocking !== undefined) {
        throw new Error(
          `Cannot shorten clip "${clipId}" to frame ${endFrame}: ${lane.targetKind} target "${lane.targetId}" property "${lane.property}" has a key at frame ${blocking.frame}`,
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
    // M05: preserve optional shot metadata (id/name/groupId) on copies.
    const copy: CameraCut = {
      frame: cut.frame,
      cameraId: cut.cameraId,
      ...(cut.id === undefined ? {} : { id: cut.id }),
      ...(cut.name === undefined ? {} : { name: cut.name }),
      ...(cut.groupId === undefined ? {} : { groupId: cut.groupId }),
    }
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
          ...(cut.id === undefined ? {} : { id: cut.id }),
          ...(cut.name === undefined ? {} : { name: cut.name }),
          ...(cut.groupId === undefined ? {} : { groupId: cut.groupId }),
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
  if (cut.id !== undefined) {
    requireNonEmpty(cut.id, 'camera cut shot id')
    if (cuts.some((candidate) => candidate.id === cut.id)) {
      throw new Error(
        `Cannot insert camera cut at frame ${cut.frame}: shot id "${cut.id}" already exists in clip "${clipId}"`,
      )
    }
  }
  const next = [...cuts, {
    frame: cut.frame,
    cameraId: cut.cameraId,
    ...(cut.id === undefined ? {} : { id: cut.id }),
    ...(cut.name === undefined ? {} : { name: cut.name }),
    ...(cut.groupId === undefined ? {} : { groupId: cut.groupId }),
  }].sort(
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

// ---------------------------------------------------------------------------
// Typed property lanes (M03): bounded list/set/replace/delete authoring,
// effective-value readback, overlay application and export loss reporting.
// Lane identity is (targetKind, targetId, property) resolved through the
// M02 registry allowlist; arbitrary object paths are never accepted.
// ---------------------------------------------------------------------------

/** Maximum keys on one property lane authored through these edits. */
export const MAX_PROPERTY_KEYS_PER_LANE = 1024

/** Stable selector for one typed property lane. */
export interface PropertyLaneSelector {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
}

function propertyIdentity(selector: PropertyLaneSelector): string {
  return JSON.stringify([selector.targetKind, selector.targetId, selector.property])
}

function requirePropertyTarget(
  document: ProjectDocument,
  selector: PropertyLaneSelector,
  registry: PropertyRegistry = PROPERTY_LANE_REGISTRY,
  targetExists?: (targetKind: PropertyTargetKind, targetId: string) => boolean,
): void {
  const descriptor = propertyDescriptorFor(selector.targetKind, selector.property, registry)
  if (descriptor === undefined) {
    throw new Error(
      `Cannot author unregistered property "${selector.property}" on ${selector.targetKind} target "${selector.targetId}": only allowlisted registry properties are accepted (node.visible, material.emissiveStrength, material.emissive, material.opacity, material.tint)`,
    )
  }
  requireNonEmpty(selector.targetId, 'property target id')
  if (selector.targetKind === 'node') {
    requireNode(document, selector.targetId)
  } else if (selector.targetKind === 'material') {
    const material = (document.materials ?? []).find((c) => c.id === selector.targetId)
    if (material === undefined) {
      throw new Error(`Cannot author property key for unknown material target "${selector.targetId}"`)
    }
    if (selector.property === 'opacity' && material.alphaMode === 'OPAQUE') {
      throw new Error(
        `Cannot author opacity key on material "${selector.targetId}" with alphaMode OPAQUE: opaque materials ignore opacity fades; author the lane on a BLEND (or unspecified/MASK) material, or duplicate the material with an explicit blend mode first`,
      )
    }
  } else if (selector.targetKind === 'light') {
    // Extension-kind readback (authoring callers keep the builtin
    // default above, so light lanes still reject there as unregistered).
    // Existence comes from the caller's check when supplied, else from
    // the document's typed-light records.
    const exists =
      targetExists?.(selector.targetKind, selector.targetId) ??
      (document.lights ?? []).some((light) => light.id === selector.targetId)
    if (!exists) {
      throw new Error(`Cannot author property key for unknown light target "${selector.targetId}"`)
    }
  } else if (descriptor.singleton) {
    if (selector.targetId !== PROJECT_PROPERTY_TARGET_ID) {
      throw new Error(`Cannot author property key for unknown ${selector.targetKind} target "${selector.targetId}"`)
    }
  } else if (targetExists?.(selector.targetKind, selector.targetId) === true) {
    // Extension target verified by the caller's existence check.
  } else {
    throw new Error(
      `Cannot author property key for target kind "${selector.targetKind}": no built-in descriptor is registered for it in this editor`,
    )
  }
}

function normalizePropertyKey(
  clip: AnimationClip,
  selector: PropertyLaneSelector,
  key: PropertyLaneKey,
): PropertyLaneKey {
  const descriptor = propertyDescriptorFor(selector.targetKind, selector.property)!
  requireFrame(key.frame, 'property key frame')
  if (key.frame > clip.endFrame) {
    throw new Error(
      `Cannot set property key at frame ${key.frame} for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}": clip "${clip.id}" ends at ${clip.endFrame}`,
    )
  }
  const problem = propertyValueProblem(descriptor, key.value)
  if (problem !== null) {
    throw new Error(
      `Invalid property key at frame ${key.frame} for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}": ${problem}`,
    )
  }
  if (key.easing !== undefined) {
    if (key.easing !== 'linear' && key.easing !== 'eased') {
      throw new Error(`Property key easing for "${selector.property}" must be 'linear' or 'eased'`)
    }
    if (descriptor.interpolation === 'stepped') {
      throw new Error(
        `Property key easing is incompatible with stepped property "${selector.property}" on ${selector.targetKind} target "${selector.targetId}"`,
      )
    }
  }
  return {
    frame: key.frame,
    value: clonePropertyValue(key.value),
    ...(key.easing === undefined ? {} : { easing: key.easing }),
  }
}

function propertyValuesEqual(left: PropertyLaneValue, right: PropertyLaneValue): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === 3 &&
      right.length === 3 &&
      left[0] === right[0] &&
      left[1] === right[1] &&
      left[2] === right[2]
    )
  }
  return left === right
}

function propertyKeysEqual(
  left: readonly PropertyLaneKey[],
  right: readonly PropertyLaneKey[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (key, i) =>
        key.frame === right[i].frame &&
        (key.easing ?? undefined) === (right[i].easing ?? undefined) &&
        propertyValuesEqual(key.value, right[i].value),
    )
  )
}

function withPropertyTracks(
  clip: AnimationClip,
  propertyTracks: PropertyLane[],
): AnimationClip {
  const { propertyTracks: _ignored, ...rest } = clip
  void _ignored
  return propertyTracks.length === 0 ? rest : { ...rest, propertyTracks }
}

function findPropertyLane(
  clip: AnimationClip,
  selector: PropertyLaneSelector,
): PropertyLane | undefined {
  return (clip.propertyTracks ?? []).find(
    (lane) => propertyIdentity(lane) === propertyIdentity(selector),
  )
}

/**
 * Upsert one typed property key. A missing lane is created; an existing key
 * at the same frame is replaced. Rewriting the identical key returns the
 * input document unchanged (no history entry). One call is one undo step
 * when routed through `EditorSession.apply`.
 */
export function setPropertyKey(
  document: ProjectDocument,
  clipId: string,
  selector: PropertyLaneSelector,
  key: PropertyLaneKey,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requirePropertyTarget(document, selector)
  const stored = normalizePropertyKey(clip, selector, key)
  const existing = findPropertyLane(clip, selector)
  if (existing !== undefined) {
    const current = existing.keys.find((c) => c.frame === stored.frame)
    if (
      current !== undefined &&
      propertyValuesEqual(current.value, stored.value) &&
      (current.easing ?? undefined) === (stored.easing ?? undefined)
    ) {
      return document
    }
  }
  const keys = [
    ...(existing?.keys.filter((c) => c.frame !== stored.frame) ?? []),
    stored,
  ].sort((a, b) => a.frame - b.frame)
  if (keys.length > MAX_PROPERTY_KEYS_PER_LANE) {
    throw new Error(
      `Property lane for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" exceeds ${MAX_PROPERTY_KEYS_PER_LANE} keys`,
    )
  }
  const lane: PropertyLane = { ...selector, keys: keys.map((k) => ({ ...k, value: clonePropertyValue(k.value) })) }
  const tracks = existing === undefined
    ? [...clonePropertyTracks(clip.propertyTracks ?? []), lane]
    : clonePropertyTracks(clip.propertyTracks ?? []).map((c) =>
        propertyIdentity(c) === propertyIdentity(selector) ? lane : c,
      )
  return replaceClip(document, clipId, (current) => withPropertyTracks(current, tracks))
}

/**
 * Replace every key of one property lane with a bounded key set (1..1024
 * distinct in-range frames). Keys outside the lane are untouched; an
 * equivalent replacement returns the document unchanged.
 */
export function replacePropertyKeys(
  document: ProjectDocument,
  clipId: string,
  selector: PropertyLaneSelector,
  keys: readonly PropertyLaneKey[],
): ProjectDocument {
  const clip = findClip(document, clipId)
  requirePropertyTarget(document, selector)
  if (keys.length === 0 || keys.length > MAX_PROPERTY_KEYS_PER_LANE) {
    throw new Error(
      `Cannot replace property keys for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" with ${keys.length} keys: expected 1-${MAX_PROPERTY_KEYS_PER_LANE}`,
    )
  }
  const stored = keys.map((k) => normalizePropertyKey(clip, selector, k)).sort((a, b) => a.frame - b.frame)
  for (let i = 1; i < stored.length; i += 1) {
    if (stored[i].frame === stored[i - 1].frame) {
      throw new Error(
        `Replacement property keys for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" repeat frame ${stored[i].frame}`,
      )
    }
  }
  const existing = findPropertyLane(clip, selector)
  if (existing !== undefined && propertyKeysEqual(existing.keys, stored)) {
    return document
  }
  const lane: PropertyLane = { ...selector, keys: stored }
  const tracks = existing === undefined
    ? [...clonePropertyTracks(clip.propertyTracks ?? []), lane]
    : clonePropertyTracks(clip.propertyTracks ?? []).map((c) =>
        propertyIdentity(c) === propertyIdentity(selector) ? lane : c,
      )
  return replaceClip(document, clipId, (current) => withPropertyTracks(current, tracks))
}

/** Delete one property key; deleting the final key removes the lane. */
export function deletePropertyKey(
  document: ProjectDocument,
  clipId: string,
  selector: PropertyLaneSelector,
  frame: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requirePropertyTarget(document, selector)
  requireFrame(frame, 'property key frame')
  const existing = findPropertyLane(clip, selector)
  if (existing === undefined) {
    throw new Error(
      `Cannot find a property lane for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" in clip "${clipId}"`,
    )
  }
  const keys = existing.keys.filter((c) => c.frame !== frame)
  if (keys.length === existing.keys.length) {
    throw new Error(
      `Cannot find a property key for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" at frame ${frame}`,
    )
  }
  const all = clonePropertyTracks(clip.propertyTracks ?? [])
  const tracks =
    keys.length === 0
      ? all.filter((c) => propertyIdentity(c) !== propertyIdentity(selector))
      : all.map((c) =>
          propertyIdentity(c) === propertyIdentity(selector)
            ? { ...c, keys: keys.map((k) => ({ ...k, value: clonePropertyValue(k.value) })) }
            : c,
        )
  return replaceClip(document, clipId, (current) => withPropertyTracks(current, tracks))
}

/** Delete a whole property lane. */
export function deletePropertyTrack(
  document: ProjectDocument,
  clipId: string,
  selector: PropertyLaneSelector,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requirePropertyTarget(document, selector)
  if (findPropertyLane(clip, selector) === undefined) {
    throw new Error(
      `Cannot find a property lane for ${selector.targetKind} target "${selector.targetId}" property "${selector.property}" in clip "${clipId}"`,
    )
  }
  const tracks = clonePropertyTracks(clip.propertyTracks ?? []).filter(
    (c) => propertyIdentity(c) !== propertyIdentity(selector),
  )
  return replaceClip(document, clipId, (current) => withPropertyTracks(current, tracks))
}

/** Cloned property lanes of a clip in stable (kind, target, property) order. */
export function listPropertyTracks(
  document: ProjectDocument,
  clipId: string,
): PropertyLane[] {
  const clip = findClip(document, clipId)
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return clonePropertyTracks(clip.propertyTracks ?? []).sort(
    (a, b) =>
      byCodeUnit(a.targetKind, b.targetKind) ||
      byCodeUnit(a.targetId, b.targetId) ||
      byCodeUnit(a.property, b.property),
  )
}

/** Effective-value readback for one lane at one frame. */
export interface PropertyValueReadback {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
  readonly frame: number
  /** Sampled lane value, or the rest value when no lane is authored. */
  readonly effectiveValue: PropertyLaneValue | null
  /** `'key'` = derived from authored keys (endpoint-clamped outside the keyed interval); `'rest'` = authored document value. */
  readonly source: 'key' | 'rest'
  /** True when the frame lies outside the keyed interval and the endpoint key clamps. */
  readonly clamped: boolean
  readonly restValue: PropertyLaneValue | null
  readonly valueKind: string
  readonly interpolation: string
  readonly overlayDestination: string
  /** Parts sharing this material (material lanes only; empty for node lanes). */
  readonly consumerPartIds: readonly string[]
}

/** Options for {@link readPropertyValue}. */
export interface ReadPropertyValueOptions {
  /**
   * Registry to resolve the requested descriptor/lane against; defaults
   * to the built-in registry (backward compatible). Pass a merged
   * registry (e.g. `LIGHT_PROPERTY_REGISTRY`, builtins included) to read
   * extension lanes such as light `intensity`.
   */
  readonly registry?: PropertyRegistry
  /**
   * Existence check for extension target kinds (light/environment/VFX…)
   * forwarded to the shared resolver. For `light` targets it falls back
   * to the document's typed-light records when not supplied.
   */
  readonly targetExists?: (targetKind: PropertyTargetKind, targetId: string) => boolean
}

/**
 * Resolve the effective value and provenance of one property at `frame`.
 * Lane values are absolute — a key at zero rest intensity still sets the
 * property (dormant-eye case). Unknown targets/properties reject.
 *
 * Only the requested lane is resolved (against `registry`, the built-in
 * registry by default; a bare registry may be passed positionally). A
 * mixed clip carrying extension lanes — e.g. a light `intensity` lane
 * alongside material lanes, the canonical cinematic clip — therefore
 * does not fail an unrelated material/node readback with
 * `unregistered property "intensity"`; pass the merged registry (and
 * `targetExists` where needed) to read those extension lanes
 * themselves. The fifth argument accepts either an options object or a
 * bare `PropertyRegistry`.
 */
export function readPropertyValue(
  document: ProjectDocument,
  clipId: string,
  selector: PropertyLaneSelector,
  frame: number,
  optionsOrRegistry: ReadPropertyValueOptions | PropertyRegistry = {},
): PropertyValueReadback {
  const clip = findClip(document, clipId)
  const options: ReadPropertyValueOptions = optionsOrRegistry instanceof Map
    ? { registry: optionsOrRegistry as PropertyRegistry }
    : (optionsOrRegistry as ReadPropertyValueOptions)
  const registry = options.registry ?? PROPERTY_LANE_REGISTRY
  const targetExists: NonNullable<ReadPropertyValueOptions['targetExists']> = (targetKind, targetId) =>
    options.targetExists?.(targetKind, targetId) ??
    (targetKind === 'light' &&
      (document.lights ?? []).some((light) => light.id === targetId))
  requirePropertyTarget(document, selector, registry, targetExists)
  requireFrame(frame, 'property readback frame')
  if (frame > clip.endFrame) {
    throw new Error(
      `Cannot read property value at frame ${frame}: clip "${clipId}" ends at ${clip.endFrame}`,
    )
  }
  const descriptor = propertyDescriptorFor(selector.targetKind, selector.property, registry)!
  const rest = restPropertyValue(document, selector.targetKind, selector.targetId, selector.property, registry)
  const lane = findPropertyLane(clip, selector)
  let effectiveValue: PropertyLaneValue | null
  let source: PropertyValueReadback['source']
  let clamped = false
  if (lane === undefined || lane.keys.length === 0) {
    effectiveValue = rest === null ? null : clonePropertyValue(rest)
    source = 'rest'
  } else {
    // Resolve only the requested lane(s): unrelated lanes in a mixed
    // clip (registered only in an extension registry, or targeting
    // extension kinds) must not fail this readback. Duplicates of the
    // requested identity are kept so the resolver still rejects them.
    const requestedLanes = (clip.propertyTracks ?? []).filter(
      (candidate) => propertyIdentity(candidate) === propertyIdentity(selector),
    )
    const resolved = resolvePropertyTracks(
      document,
      { ...clip, propertyTracks: requestedLanes },
      { registry, targetExists },
    ).find((t) => propertyIdentity(t) === propertyIdentity(selector))
    if (resolved === undefined) throw new Error('Resolved property lane disappeared during readback')
    effectiveValue = samplePropertyLaneValue(descriptor, resolved.keys, frame)
    source = 'key'
    const first = resolved.keys[0].frame
    const last = resolved.keys[resolved.keys.length - 1].frame
    clamped = frame < first || frame > last
  }
  return {
    ...selector,
    frame,
    effectiveValue,
    source,
    clamped,
    restValue: rest === null ? null : clonePropertyValue(rest),
    valueKind: descriptor.valueKind,
    interpolation: descriptor.interpolation,
    overlayDestination: descriptor.overlayDestination,
    consumerPartIds:
      selector.targetKind === 'material'
        ? materialConsumerPartIds(document, selector.targetId)
        : [],
  }
}

/** One overlay entry a consumer could not apply, with the reason named. */
export interface PropertyOverlayUnsupported {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
  readonly overlayDestination: string
  readonly reason: string
}

/** Result of applying a sampled overlay to a document for rendering. */
export interface PropertyOverlayApplication {
  /** New document with material overlays applied; identity-equal to the input when no material lane applied. */
  readonly document: ProjectDocument
  /** Node ids whose sampled `visible` is false (consumers expand group descendants before hiding parts). */
  readonly hiddenNodeIds: readonly string[]
  readonly applied: readonly SampledPropertyEntry[]
  readonly unsupported: readonly PropertyOverlayUnsupported[]
}

/**
 * Apply a sampled property overlay onto a cloned document for a renderer.
 * Material destinations write absolute values onto fresh material records
 * (emissive / emissiveStrength / opacity-as-alpha / tint-as-mapTint), so the
 * existing appearance resolvers and render-key caches see ordinary record
 * edits. Opacity on an explicit OPAQUE material and unknown destinations
 * are reported unsupported instead of being silently applied or dropped.
 * Node visibility is returned as hidden ids — visibility is view state,
 * not a document field, so the base document is never rewritten for it.
 * The input document is never mutated.
 */
export function applyPropertyOverlay(
  document: ProjectDocument,
  overlay: SampledPropertyOverlay,
): PropertyOverlayApplication {
  const applied: SampledPropertyEntry[] = []
  const unsupported: PropertyOverlayUnsupported[] = []
  const hiddenNodeIds: string[] = []
  const materialPatches = new Map<string, { emissive?: [number, number, number]; emissiveStrength?: number; alpha?: number; mapTint?: [number, number, number] }>()
  const patchFor = (materialId: string) => {
    let patch = materialPatches.get(materialId)
    if (patch === undefined) {
      patch = {}
      materialPatches.set(materialId, patch)
    }
    return patch
  }
  for (const entry of overlay.values) {
    switch (entry.overlayDestination) {
      case 'nodeVisibility': {
        if (entry.targetKind !== 'node' || typeof entry.value !== 'boolean') {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: `nodeVisibility expects a boolean node value, received ${JSON.stringify(entry.value)}` })
          break
        }
        if (entry.value === false) hiddenNodeIds.push(entry.targetId)
        applied.push(entry)
        break
      }
      case 'materialEmissiveStrength': {
        const material = (document.materials ?? []).find((m) => m.id === entry.targetId)
        if (material === undefined || typeof entry.value !== 'number') {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: material === undefined ? `unknown material target "${entry.targetId}"` : 'materialEmissiveStrength expects a numeric value' })
          break
        }
        patchFor(entry.targetId).emissiveStrength = entry.value
        applied.push(entry)
        break
      }
      case 'materialEmissive': {
        const material = (document.materials ?? []).find((m) => m.id === entry.targetId)
        if (material === undefined || !Array.isArray(entry.value)) {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: material === undefined ? `unknown material target "${entry.targetId}"` : 'materialEmissive expects an [r,g,b] value' })
          break
        }
        patchFor(entry.targetId).emissive = [entry.value[0], entry.value[1], entry.value[2]]
        applied.push(entry)
        break
      }
      case 'materialOpacity': {
        const material = (document.materials ?? []).find((m) => m.id === entry.targetId)
        if (material === undefined || typeof entry.value !== 'number') {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: material === undefined ? `unknown material target "${entry.targetId}"` : 'materialOpacity expects a numeric value' })
          break
        }
        if (material.alphaMode === 'OPAQUE') {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: `material "${entry.targetId}" declares alphaMode OPAQUE; opacity overrides are not applied to opaque materials (author a BLEND material or remove the explicit mode)` })
          break
        }
        patchFor(entry.targetId).alpha = Math.round(Math.min(Math.max(entry.value, 0), 1) * 255)
        applied.push(entry)
        break
      }
      case 'materialTint': {
        const material = (document.materials ?? []).find((m) => m.id === entry.targetId)
        if (material === undefined || !Array.isArray(entry.value)) {
          unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: material === undefined ? `unknown material target "${entry.targetId}"` : 'materialTint expects an [r,g,b] value' })
          break
        }
        patchFor(entry.targetId).mapTint = [entry.value[0], entry.value[1], entry.value[2]]
        applied.push(entry)
        break
      }
      default:
        unsupported.push({ targetKind: entry.targetKind, targetId: entry.targetId, property: entry.property, overlayDestination: entry.overlayDestination, reason: `overlay destination "${entry.overlayDestination}" is not consumed by this renderer` })
        break
    }
  }
  let nextDocument = document
  if (materialPatches.size > 0) {
    nextDocument = {
      ...document,
      materials: (document.materials ?? []).map((material) => {
        const patch = materialPatches.get(material.id)
        if (patch === undefined) return material
        return {
          ...material,
          ...(patch.emissive === undefined ? {} : { emissive: patch.emissive }),
          ...(patch.emissiveStrength === undefined ? {} : { emissiveStrength: patch.emissiveStrength }),
          ...(patch.mapTint === undefined ? {} : { mapTint: patch.mapTint }),
          ...(patch.alpha === undefined
            ? {}
            : { color: [material.color[0], material.color[1], material.color[2], patch.alpha] as typeof material.color }),
        }
      }),
    }
  }
  return { document: nextDocument, hiddenNodeIds, applied, unsupported }
}

/** One property lane the seconds-based GLB bridge cannot represent. */
export interface PropertyExportLoss {
  readonly clipId: string
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
  readonly overlayDestination: string
  readonly reason: string
}

/**
 * Explicit loss report for exporters: the GLB/animation-library bridge
 * writes pose (and camera) tracks only, so every authored property lane is
 * reported here instead of being silently dropped. Raster/shot delivery
 * through the scene renderer consumes the same lanes via
 * {@link applyPropertyOverlay}.
 */
export function propertyExportLossReport(
  document: { readonly clips?: AnimationClip[] | readonly AnimationClip[] },
  clipIds?: ReadonlySet<string>,
): PropertyExportLoss[] {
  const losses: PropertyExportLoss[] = []
  for (const clip of document.clips ?? []) {
    if (clipIds !== undefined && !clipIds.has(clip.id)) continue
    for (const lane of clip.propertyTracks ?? []) {
      const descriptor = propertyDescriptorFor(lane.targetKind, lane.property)
      losses.push({
        clipId: clip.id,
        targetKind: lane.targetKind,
        targetId: lane.targetId,
        property: lane.property,
        overlayDestination: descriptor?.overlayDestination ?? 'unknown',
        reason: `glTF export writes pose tracks only; property lane "${lane.property}" on ${lane.targetKind} target "${lane.targetId}" in clip "${clip.id}" is not represented and will not animate in the exported file (rendered delivery via the scene renderer does consume it)`,
      })
    }
  }
  return losses
}

/** Session-compatible edit for {@link setPropertyKey}. */
export function setPropertyKeyEdit(
  clipId: string,
  selector: PropertyLaneSelector,
  key: PropertyLaneKey,
): DocumentEdit {
  return (document) => setPropertyKey(document, clipId, selector, key)
}

/** Session-compatible edit for {@link replacePropertyKeys}. */
export function replacePropertyKeysEdit(
  clipId: string,
  selector: PropertyLaneSelector,
  keys: readonly PropertyLaneKey[],
): DocumentEdit {
  return (document) => replacePropertyKeys(document, clipId, selector, keys)
}

/** Session-compatible edit for {@link deletePropertyKey}. */
export function deletePropertyKeyEdit(
  clipId: string,
  selector: PropertyLaneSelector,
  frame: number,
): DocumentEdit {
  return (document) => deletePropertyKey(document, clipId, selector, frame)
}

/** Session-compatible edit for {@link deletePropertyTrack}. */
export function deletePropertyTrackEdit(
  clipId: string,
  selector: PropertyLaneSelector,
): DocumentEdit {
  return (document) => deletePropertyTrack(document, clipId, selector)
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

// ---------------------------------------------------------------------------
// Duration-preserving FPS conversion and ripple remaps (M04 phase 1). The
// pure planner lives in `timeRemap.ts`; these re-exports keep one import
// site for clip editing alongside the edits above.
// ---------------------------------------------------------------------------

export {
  applyTimeRemap,
  applyTimeRemapPlan,
  applyTimeRemapToClip,
  BUILT_IN_TIME_OWNERS,
  createTimeOwnerRegistry,
  enumerateTimeLanes,
  MAX_TIME_REMAP_MOVED_KEYS,
  MAX_TIME_REMAP_MOVED_KEYS_PER_LANE,
  MAX_TIME_REMAP_WARNINGS,
  planDocumentTimeRemap,
  planTimeRemap,
  TIME_OWNER_REGISTRY,
  timeRemapEdit,
  type EnumeratedTimeLanes,
  type TimeLaneEasedSegment,
  type TimeLaneHoldSpec,
  type TimeLaneSpec,
  type TimeOwnerRemapper,
  type TimeRemapContext,
  type TimeRemapCounts,
  type TimeRemapEndpoint,
  type TimeRemapEntry,
  type TimeRemapHoldPlan,
  type TimeRemapIssue,
  type TimeRemapIssueCode,
  type TimeRemapLanePlan,
  type TimeRemapOperation,
  type TimeRemapOptions,
  type TimeRemapPlan,
  type TimeRemapScope,
  type UnregisteredTimeOwner,
} from './timeRemap'
