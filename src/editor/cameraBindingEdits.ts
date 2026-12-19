/**
 * Undoable camera node binding edits (FL8.11).
 *
 * `bindCameraToNodes` derives attachment/aim offsets in their declared spaces
 * from the camera's current world pose at a reference frame and converts
 * existing clip camera keys into binding-local storage so world placement is
 * preserved. `detachCameraBinding` is the inverse: it resolves the current
 * bound pose (and each keyed pose) back to ordinary world-space record/key
 * fields and removes the binding, so detaching at a frame never jumps.
 *
 * Both operations are pure `DocumentEdit` factories suitable for
 * `EditorSession.apply` (one undo step). Locked cameras reject unchanged.
 */

import * as THREE from 'three'
import type {
  AnimationClip,
  CameraPoseKey,
} from './animationTypes'
import type {
  CameraBindingRecord,
  CameraBindingSpace,
  CameraNodeBinding,
  NamedCameraRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import { cloneNamedCameraRecord } from './document'
import {
  cameraBindingLocalRotation,
  cameraBindingNodeFrame,
  cameraBindingOffsetFromWorld,
  cameraOrientationTwistDegrees,
  cameraRecordOrientation,
  resolveCameraBindingPose,
  resolveSavedCameraBindingPose,
  type ResolvedCameraBindingPose,
} from './cameraBindings'
import {
  clipPoseOverrides,
  resolveCameraTracks,
  sampleCameraTrack,
} from './animationPose'
import type { DocumentEdit } from './session'
import type { PoseOverrideMap } from '../scene/sceneMath'

/** One requested attachment or aim node binding; omitted offset is derived. */
export interface CameraBindingNodeRequest {
  readonly nodeId: string
  readonly space?: CameraBindingSpace
  /** Explicit offset in the declared space; omitted preserves world pose. */
  readonly offset?: Vec3
}

/** Options for binding one saved camera to node(s). */
export interface BindCameraOptions {
  readonly attachment?: CameraBindingNodeRequest
  readonly aim?: CameraBindingNodeRequest
  /** Explicit additive aim twist in degrees; omitted preserves pose twist. */
  readonly rollDegrees?: number
  /** Clip whose node poses/conversion frames describe the current motion. */
  readonly clipId?: string
  /** Reference frame for deriving static offsets and preserved placement. */
  readonly frame?: number
}

/** Options for detaching one saved camera back to world-space poses. */
export interface DetachCameraOptions {
  readonly clipId?: string
  readonly frame?: number
}

function requireCamera(
  document: ProjectDocument,
  cameraId: string,
): { record: NamedCameraRecord; index: number } {
  const cameras = document.cameras ?? []
  const index = cameras.findIndex((camera) => camera.id === cameraId)
  if (index === -1) {
    throw new Error(`Cannot edit unknown camera "${cameraId}"`)
  }
  return { record: cameras[index], index }
}

function requireUnlockedCamera(record: NamedCameraRecord): void {
  if (record.locked === true) {
    throw new Error(
      `Cannot edit camera binding for locked camera "${record.id}": unlock it first`,
    )
  }
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function finiteVec3(value: Vec3, label: string): Vec3 {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
  ) {
    throw new RangeError(`${label} must have finite x, y and z components.`)
  }
  return cloneVec3(value)
}

function requireNodeExists(
  document: ProjectDocument,
  nodeId: string,
  label: string,
): void {
  if (
    nodeId.trim().length === 0
    || (!document.parts.some((part) => part.id === nodeId)
      && !document.groups.some((group) => group.id === nodeId))
  ) {
    throw new RangeError(`${label} references unknown node "${nodeId}".`)
  }
}

function findClip(document: ProjectDocument, clipId: string): AnimationClip {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new RangeError(`Cannot resolve camera binding clip "${clipId}": unknown clip.`)
  }
  return clip
}

function requireFrame(frame: number, label: string): number {
  if (!Number.isFinite(frame) || frame < 0) {
    throw new RangeError(`${label} must be a finite non-negative frame.`)
  }
  return frame
}

function poseOverridesAt(
  document: ProjectDocument,
  clip: AnimationClip | null,
  frame: number,
): PoseOverrideMap | undefined {
  if (clip === null) return undefined
  return clipPoseOverrides(document, clip, frame)
}

function recordWorldPose(
  record: NamedCameraRecord,
): ResolvedCameraBindingPose {
  const eye = finiteVec3(record.position, `Camera "${record.id}" position`)
  const target = finiteVec3(record.target, `Camera "${record.id}" target`)
  const rotation = cameraRecordOrientation(record)
  const forward = new THREE.Vector3(target.x - eye.x, target.y - eye.y, target.z - eye.z)
  const focus = forward.length()
  if (!(focus > 1e-12) || !Number.isFinite(focus)) {
    throw new RangeError(
      `Camera "${record.id}" target must differ from its position.`,
    )
  }
  // up carried by record orientation, matching the canonical look-at basis.
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(
    new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
  )
  return {
    eye,
    target,
    rotation,
    up: { x: up.x, y: up.y, z: up.z },
    focus,
  }
}

interface ReferencePose {
  readonly resolved: ResolvedCameraBindingPose
  /** Raw authored rotation at the reference frame before binding. */
  readonly authoredRotation: Quaternion
  readonly keyed: boolean
}

function referenceWorldPose(
  document: ProjectDocument,
  record: NamedCameraRecord,
  clip: AnimationClip | null,
  frame: number,
  poseOverrides: PoseOverrideMap | undefined,
): ReferencePose {
  if (clip !== null) {
    const tracks = resolveCameraTracks(document, clip)
    const track = tracks.find((candidate) => candidate.cameraId === record.id)
    if (track !== undefined) {
      const raw = sampleCameraTrack(track, record.id, frame)
      const rawPose = {
        eye: { ...raw.eye },
        rotation: { ...raw.rotation },
        focus: raw.focus,
      }
      if (record.binding === undefined) {
        return {
          resolved: {
            eye: { ...raw.eye },
            target: { ...raw.target },
            rotation: { ...raw.rotation },
            up: { ...raw.up },
            focus: raw.focus,
          },
          authoredRotation: { ...raw.rotation },
          keyed: true,
        }
      }
      const resolved = resolveCameraBindingPose(
        document,
        record,
        rawPose,
        {
          cameraId: record.id,
          keyed: true,
          ...(poseOverrides === undefined ? {} : { poseOverrides }),
          frame,
        },
      )
      return {
        resolved,
        authoredRotation: { ...raw.rotation },
        keyed: true,
      }
    }
  }
  const authoredRotation = cameraRecordOrientation(record)
  if (record.binding === undefined) {
    return {
      resolved: recordWorldPose(record),
      authoredRotation,
      keyed: false,
    }
  }
  const resolved = resolveSavedCameraBindingPose(document, record, {
    ...(poseOverrides === undefined ? {} : { poseOverrides }),
    frame,
  })
  return { resolved, authoredRotation, keyed: false }
}

function normalizeCameraKeyRotation(
  rotation: Quaternion,
  label: string,
): Quaternion {
  const length = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w)
  if (!(length > 1e-12) || !Number.isFinite(length)) {
    throw new RangeError(`${label} rotation must be finite and nonzero.`)
  }
  return {
    x: rotation.x / length,
    y: rotation.y / length,
    z: rotation.z / length,
    w: rotation.w / length,
  }
}

interface WorldKeyPose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
}

function decodeKeyWorldPose(
  document: ProjectDocument,
  record: NamedCameraRecord,
  key: CameraPoseKey,
  poseOverrides: PoseOverrideMap,
): WorldKeyPose {
  if (record.binding === undefined) {
    return {
      eye: cloneVec3(key.eye),
      rotation: normalizeCameraKeyRotation(
        key.rotation,
        `Camera "${record.id}" key at frame ${key.frame}`,
      ),
      focus: key.focus,
    }
  }
  const resolved = resolveCameraBindingPose(
    document,
    record,
    {
      eye: cloneVec3(key.eye),
      rotation: { ...key.rotation },
      focus: key.focus,
    },
    {
      cameraId: record.id,
      keyed: true,
      poseOverrides,
      frame: key.frame,
    },
  )
  return {
    eye: cloneVec3(resolved.eye),
    rotation: cloneVec3Q(resolved.rotation),
    focus: resolved.focus,
  }
}

function cloneVec3Q(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/** Rotate an orientation by `degrees` about its own view direction. */
function twistWorldRotation(rotation: Quaternion, degrees: number): Quaternion {
  const base = new THREE.Quaternion(
    rotation.x,
    rotation.y,
    rotation.z,
    rotation.w,
  ).normalize()
  if (!Number.isFinite(degrees) || degrees === 0) {
    return {
      x: base.x,
      y: base.y,
      z: base.z,
      w: base.w,
    }
  }
  const forward = new THREE.Vector3(0, 0, -1)
    .applyQuaternion(base)
    .normalize()
  const twist = new THREE.Quaternion().setFromAxisAngle(
    forward,
    THREE.MathUtils.degToRad(degrees),
  )
  const result = twist.multiply(base).normalize()
  return {
    x: result.x,
    y: result.y,
    z: result.z,
    w: result.w,
  }
}

function encodeKeyForBinding(
  document: ProjectDocument,
  cameraId: string,
  binding: CameraBindingRecord,
  key: CameraPoseKey,
  worldPose: WorldKeyPose,
  poseOverrides: PoseOverrideMap | undefined,
): CameraPoseKey {
  let eye = cloneVec3(worldPose.eye)
  let rotation = cloneVec3Q(worldPose.rotation)
  if (binding.attachment !== undefined) {
    const frame = cameraBindingNodeFrame(
      document,
      binding.attachment.nodeId,
      cameraId,
      'attachment',
      {
        ...(poseOverrides === undefined ? {} : { poseOverrides }),
        frame: key.frame,
      },
    )
    eye = cameraBindingOffsetFromWorld(
      frame,
      worldPose.eye,
      binding.attachment.space,
      `Camera "${cameraId}" key eye`,
    )
    // Aimed keys keep the decoded world rotation so the binding's authored
    // twist (and roll delta) is measured from the same world orientation.
    if (binding.aim === undefined) {
      rotation = cameraBindingLocalRotation(
        frame,
        worldPose.rotation,
        `Camera "${cameraId}" key rotation`,
      )
    }
  }
  return {
    ...key,
    eye,
    rotation,
    focus: worldPose.focus,
  }
}

function convertKeysForBinding(
  document: ProjectDocument,
  record: NamedCameraRecord,
  nextBinding: CameraBindingRecord | undefined,
): ProjectDocument {
  const previousRoll = record.binding?.rollDegrees ?? 0
  let anyChanged = false
  const clips = document.clips.map((clip) => {
    const trackIndex = (clip.cameraTracks ?? []).findIndex(
      (track) => track.cameraId === record.id,
    )
    if (trackIndex === -1) return clip
    const tracks = clip.cameraTracks ?? []
    const track = tracks[trackIndex]
    let trackChanged = false
    const keys = track.keys.map((key) => {
      const poseOverrides = clipPoseOverrides(document, clip, key.frame)
      const worldPose = decodeKeyWorldPose(
        document,
        record,
        key,
        poseOverrides,
      )
      if (nextBinding === undefined) {
        return {
          ...key,
          eye: cloneVec3(worldPose.eye),
          rotation: cloneVec3Q(worldPose.rotation),
          focus: worldPose.focus,
        }
      }
      // A binding roll is applied on top of stored orientation, so removing
      // the previous roll from the decoded world pose lets the next binding's
      // explicit roll set (not accumulate on) the same base twist.
      const storedWorldPose = nextBinding.rollDegrees !== undefined
        && previousRoll !== 0
        ? {
            ...worldPose,
            rotation: twistWorldRotation(worldPose.rotation, -previousRoll),
          }
        : worldPose
      return encodeKeyForBinding(
        document,
        record.id,
        nextBinding,
        key,
        storedWorldPose,
        poseOverrides,
      )
    })
    trackChanged = keys.some(
      (key, index) =>
        key.eye.x !== track.keys[index].eye.x
        || key.eye.y !== track.keys[index].eye.y
        || key.eye.z !== track.keys[index].eye.z
        || key.focus !== track.keys[index].focus
        || key.rotation.x !== track.keys[index].rotation.x
        || key.rotation.y !== track.keys[index].rotation.y
        || key.rotation.z !== track.keys[index].rotation.z
        || key.rotation.w !== track.keys[index].rotation.w,
    )
    if (!trackChanged) return clip
    anyChanged = true
    const nextTracks = tracks.map((candidate, index) =>
      index === trackIndex ? { ...candidate, keys } : candidate,
    )
    return { ...clip, cameraTracks: nextTracks }
  })
  if (!anyChanged) return document
  return { ...document, clips }
}

function bindingForOptions(
  document: ProjectDocument,
  record: NamedCameraRecord,
  frame: number,
  poseOverrides: PoseOverrideMap | undefined,
  options: BindCameraOptions,
  reference: ReferencePose,
): CameraBindingRecord {
  if (options.attachment === undefined && options.aim === undefined) {
    throw new Error(
      `Cannot bind camera "${record.id}": specify an attachment or aim node.`,
    )
  }
  if (
    options.rollDegrees !== undefined
    && !Number.isFinite(options.rollDegrees)
  ) {
    throw new RangeError(
      `Camera "${record.id}" binding rollDegrees must be finite.`,
    )
  }
  let attachment: CameraNodeBinding | undefined
  if (options.attachment !== undefined) {
    const request = options.attachment
    requireNodeExists(
      document,
      request.nodeId,
      `Camera "${record.id}" attachment`,
    )
    const space = request.space ?? 'local'
    // Validate the node frame even when an explicit offset is supplied so a
    // singular transform rejects at binding time, not only on first playback.
    const nodeFrame = cameraBindingNodeFrame(
      document,
      request.nodeId,
      record.id,
      'attachment',
      {
        ...(poseOverrides === undefined ? {} : { poseOverrides }),
        frame,
      },
    )
    const offset = request.offset !== undefined
      ? finiteVec3(request.offset, `Camera "${record.id}" attachment offset`)
      : cameraBindingOffsetFromWorld(
          nodeFrame,
          reference.resolved.eye,
          space,
          `Camera "${record.id}" attachment offset`,
        )
    attachment = { nodeId: request.nodeId, offset, space }
  }
  let aim: CameraNodeBinding | undefined
  if (options.aim !== undefined) {
    const request = options.aim
    requireNodeExists(document, request.nodeId, `Camera "${record.id}" aim`)
    const space = request.space ?? 'local'
    const nodeFrame = cameraBindingNodeFrame(
      document,
      request.nodeId,
      record.id,
      'aim',
      {
        ...(poseOverrides === undefined ? {} : { poseOverrides }),
        frame,
      },
    )
    const offset = request.offset !== undefined
      ? finiteVec3(request.offset, `Camera "${record.id}" aim offset`)
      : cameraBindingOffsetFromWorld(
          nodeFrame,
          reference.resolved.target,
          space,
          `Camera "${record.id}" aim offset`,
        )
    aim = { nodeId: request.nodeId, offset, space }
  }
  if (attachment !== undefined && aim === undefined) {
    const attachmentFrame = cameraBindingNodeFrame(
      document,
      attachment.nodeId,
      record.id,
      'attachment',
      {
        ...(poseOverrides === undefined ? {} : { poseOverrides }),
        frame,
      },
    )
    const previousRoll = record.binding?.rollDegrees ?? 0
    // Derive the local base orientation without the previous explicit roll so
    // reapplying the same roll is idempotent and a changed roll sets the new
    // authored twist relative to that base. Omitted roll keeps the old value
    // (or preserves the resolved pose when no roll was stored).
    const baseRotation = twistWorldRotation(
      reference.resolved.rotation,
      -previousRoll,
    )
    const rollDegrees = options.rollDegrees !== undefined
      ? options.rollDegrees
      : previousRoll !== 0
        ? previousRoll
        : undefined
    const rotationOffset = cameraBindingLocalRotation(
      attachmentFrame,
      baseRotation,
      `Camera "${record.id}" attachment rotation`,
    )
    const binding: CameraBindingRecord = {
      attachment,
      rotationOffset,
      ...(rollDegrees === undefined ? {} : { rollDegrees }),
    }
    return binding
  }
  const previousRoll = record.binding?.rollDegrees ?? 0
  const desiredTwist = cameraOrientationTwistDegrees(
    reference.resolved.rotation,
    `Camera "${record.id}" orientation`,
  )
  // Keyed aim conversion stores the decoded world base rotation (previous
  // explicit roll removed when the next binding carries one), so keyed
  // explicit roll sets that field directly. Static records keep their authored
  // record orientation because binding never rewrites position/target/up.
  const storedAuthoredRotation = reference.keyed
    ? reference.resolved.rotation
    : reference.authoredRotation
  const authoredTwist = cameraOrientationTwistDegrees(
    storedAuthoredRotation,
    `Camera "${record.id}" authored orientation`,
  )
  const delta = desiredTwist - authoredTwist
  let rollDegrees: number | undefined
  if (options.rollDegrees !== undefined) {
    rollDegrees = reference.keyed
      ? options.rollDegrees
      : delta - previousRoll + options.rollDegrees
  } else {
    rollDegrees = Math.abs(delta) > 1e-10 ? delta : undefined
  }
  return {
    ...(attachment === undefined ? {} : { attachment }),
    ...(aim === undefined ? {} : { aim }),
    ...(rollDegrees === undefined ? {} : { rollDegrees }),
  }
}

/**
 * Bind a saved camera to an attachment (ride) and/or aim node, preserving the
 * current world placement at the reference frame and converting all clip
 * camera keys into binding-local storage so keyed placement is preserved.
 * Returns a new document; unknown nodes/cameras, locked cameras, singular node
 * frames and invalid offsets throw before any mutation.
 */
export function bindCameraToNodes(
  document: ProjectDocument,
  cameraId: string,
  options: BindCameraOptions,
): ProjectDocument {
  const { record, index } = requireCamera(document, cameraId)
  requireUnlockedCamera(record)
  const clip = options.clipId === undefined
    ? null
    : findClip(document, options.clipId)
  const frame = requireFrame(options.frame ?? 0, 'Camera binding reference frame')
  const poseOverrides = poseOverridesAt(document, clip, frame)
  const reference = referenceWorldPose(
    document,
    record,
    clip,
    frame,
    poseOverrides,
  )
  const binding = bindingForOptions(
    document,
    record,
    frame,
    poseOverrides,
    options,
    reference,
  )
  const converted = convertKeysForBinding(document, record, binding)
  const nextRecord: NamedCameraRecord = {
    ...cloneNamedCameraRecord(record),
    binding,
  }
  const cameras = (converted.cameras ?? []).map((camera, cameraIndex) =>
    cameraIndex === index ? nextRecord : camera,
  )
  return { ...converted, cameras }
}

/** Session-compatible edit for {@link bindCameraToNodes}. */
export function bindCameraToNodesEdit(
  cameraId: string,
  options: BindCameraOptions,
): DocumentEdit {
  return (document) => bindCameraToNodes(document, cameraId, options)
}

/**
 * Detach a bound camera, baking its resolved world pose at the reference frame
 * into the saved record (`position`/`target`/`up`) and converting every clip
 * camera key back to world-space `eye`/`rotation`/`focus` so no frame jumps.
 * Idempotent when the camera has no binding. Locked cameras reject.
 */
export function detachCameraBinding(
  document: ProjectDocument,
  cameraId: string,
  options: DetachCameraOptions = {},
): ProjectDocument {
  const { record, index } = requireCamera(document, cameraId)
  requireUnlockedCamera(record)
  if (record.binding === undefined) return document
  const clip = options.clipId === undefined
    ? null
    : findClip(document, options.clipId)
  const frame = requireFrame(options.frame ?? 0, 'Camera detach reference frame')
  const poseOverrides = poseOverridesAt(document, clip, frame)
  const reference = referenceWorldPose(
    document,
    record,
    clip,
    frame,
    poseOverrides,
  )
  const converted = convertKeysForBinding(document, record, undefined)
  let nextDocument = converted
  // When the camera has a clip lane and the detach frame is not already keyed,
  // bake one world-space key there so detaching between keys cannot jump.
  if (
    clip !== null
    && Number.isSafeInteger(frame)
    && frame >= 0
    && frame <= clip.endFrame
  ) {
    const trackIndex = (clip.cameraTracks ?? []).findIndex(
      (track) => track.cameraId === record.id,
    )
    if (trackIndex !== -1) {
      const currentTrack = converted.clips
        .find((candidate) => candidate.id === clip.id)
        ?.cameraTracks?.[trackIndex]
      if (
        currentTrack !== undefined
        && !currentTrack.keys.some((key) => key.frame === frame)
      ) {
        const rawTrack = resolveCameraTracks(document, clip).find(
          (track) => track.cameraId === record.id,
        )
        const rawSample = rawTrack === undefined
          ? null
          : sampleCameraTrack(rawTrack, record.id, frame)
        const projection = record.projection
          ?? (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
        const key: CameraPoseKey = {
          frame,
          eye: { ...reference.resolved.eye },
          rotation: { ...reference.resolved.rotation },
          focus: reference.resolved.focus,
          ...(projection === 'perspective'
            ? {
                fovDegrees:
                  rawSample?.fovDegrees
                  ?? record.fovDegrees
                  ?? 45,
              }
            : {
                orthoHeight:
                  rawSample?.orthoHeight
                  ?? record.orthoHeight
                  ?? 1,
              }),
          ...(rawSample === null
            ? {}
            : { shift: { x: rawSample.shift.x, y: rawSample.shift.y } }),
        }
        nextDocument = {
          ...converted,
          clips: converted.clips.map((candidate) =>
            candidate.id === clip.id
              ? {
                  ...candidate,
                  cameraTracks: (candidate.cameraTracks ?? []).map(
                    (track, index) =>
                      index === trackIndex
                        ? {
                            ...track,
                            keys: [...track.keys, key].sort(
                              (left, right) => left.frame - right.frame,
                            ),
                          }
                        : track,
                  ),
                }
              : candidate,
          ),
        }
      }
    }
  }
  const {
    binding: _removed,
    ...withoutBinding
  } = cloneNamedCameraRecord(record)
  const nextRecord: NamedCameraRecord = {
    ...withoutBinding,
    position: { ...reference.resolved.eye },
    target: { ...reference.resolved.target },
    up: { ...reference.resolved.up },
  }
  const cameras = (nextDocument.cameras ?? []).map((camera, cameraIndex) =>
    cameraIndex === index ? nextRecord : camera,
  )
  return { ...nextDocument, cameras }
}

/** Session-compatible edit for {@link detachCameraBinding}. */
export function detachCameraBindingEdit(
  cameraId: string,
  options: DetachCameraOptions = {},
): DocumentEdit {
  return (document) => detachCameraBinding(document, cameraId, options)
}

/**
 * Convert one already world-authored camera pose key into the record's current
 * binding space, so sampling/reopening at `key.frame` reproduces the world
 * pose. Unbound records return their key unchanged.
 */
export function encodeBoundCameraKey(
  document: ProjectDocument,
  record: NamedCameraRecord,
  key: CameraPoseKey,
  clip?: AnimationClip,
): CameraPoseKey {
  if (record.binding === undefined) return key
  const poseOverrides = clip === undefined
    ? undefined
    : clipPoseOverrides(document, clip, key.frame)
  return encodeKeyForBinding(
    document,
    record.id,
    record.binding,
    key,
    {
      eye: cloneVec3(key.eye),
      rotation: normalizeCameraKeyRotation(
        key.rotation,
        `Camera "${record.id}" key at frame ${key.frame}`,
      ),
      focus: key.focus,
    },
    poseOverrides,
  )
}

/**
 * Build a world-authored camera pose key at `frame` for a possibly bound
 * record: the resolved world pose is immediately encoded into the camera's
 * current binding space so resolution at that frame reproduces the pose.
 */
export function cameraPoseKeyForBinding(
  document: ProjectDocument,
  record: NamedCameraRecord,
  frame: number,
  options: {
    readonly clip?: AnimationClip
    readonly hold?: number
    readonly easing?: CameraPoseKey['easing']
    readonly eye?: Vec3
    readonly rotation?: Quaternion
    readonly focus?: number
    readonly fovDegrees?: number
    readonly orthoHeight?: number
    readonly shift?: CameraPoseKey['shift']
  } = {},
): CameraPoseKey {
  if (!Number.isSafeInteger(frame) || frame < 0) {
    throw new RangeError(
      `Camera key frame must be a non-negative integer; received ${frame}.`,
    )
  }
  const poseOverrides = options.clip === undefined
    ? undefined
    : clipPoseOverrides(document, options.clip, frame)
  let worldPose: WorldKeyPose
  if (record.binding === undefined) {
    if (options.eye !== undefined && options.rotation !== undefined) {
      worldPose = {
        eye: finiteVec3(options.eye, `Camera "${record.id}" key eye`),
        rotation: normalizeCameraKeyRotation(
          options.rotation,
          `Camera "${record.id}" key rotation`,
        ),
        focus: options.focus ?? 1,
      }
    } else {
      const resolved = resolveSavedCameraBindingPose(document, record, {
        ...(poseOverrides === undefined ? {} : { poseOverrides }),
        frame,
      })
      worldPose = {
        eye: cloneVec3(resolved.eye),
        rotation: cloneVec3Q(resolved.rotation),
        focus: resolved.focus,
      }
    }
  } else if (options.eye !== undefined && options.rotation !== undefined) {
    worldPose = {
      eye: finiteVec3(options.eye, `Camera "${record.id}" key eye`),
      rotation: normalizeCameraKeyRotation(
        options.rotation,
        `Camera "${record.id}" key rotation`,
      ),
      focus: options.focus ?? 1,
    }
  } else {
    const resolved = resolveSavedCameraBindingPose(document, record, {
      ...(poseOverrides === undefined ? {} : { poseOverrides }),
      frame,
    })
    worldPose = {
      eye: cloneVec3(resolved.eye),
      rotation: cloneVec3Q(resolved.rotation),
      focus: resolved.focus,
    }
  }
  const projection = record.projection
    ?? (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  const key: CameraPoseKey = {
    frame,
    eye: cloneVec3(worldPose.eye),
    rotation: cloneVec3Q(worldPose.rotation),
    focus: worldPose.focus,
    ...(projection === 'perspective'
      ? { fovDegrees: options.fovDegrees ?? record.fovDegrees ?? 45 }
      : {
          orthoHeight:
            options.orthoHeight ?? record.orthoHeight,
        }),
    ...(options.shift === undefined
      ? record.shift === undefined
        ? {}
        : { shift: { x: record.shift.x, y: record.shift.y } }
      : { shift: { x: options.shift.x, y: options.shift.y } }),
    ...(options.hold === undefined ? {} : { hold: options.hold }),
    ...(options.easing === undefined ? {} : { easing: options.easing }),
  }
  if (record.binding === undefined) return key
  const overrides = options.clip === undefined
    ? undefined
    : clipPoseOverrides(document, options.clip, frame)
  return encodeKeyForBinding(
    document,
    record.id,
    record.binding,
    key,
    worldPose,
    overrides,
  )
}
