/**
 * Camera node bindings (FL8.11).
 *
 * A saved camera may ride an existing part or group and/or aim at one without
 * inserting a camera object into the model hierarchy. Resolution happens after
 * node poses and world matrices are sampled: points are transformed with the
 * node's full world matrix (including inherited scale), while orientation uses
 * only the node's orthonormal rotation so non-uniform scale never narrows or
 * stretches the lens. `local` offsets are transformed by the node matrix;
 * `world` offsets are added to the node origin in world axes.
 *
 * Target mode aims toward the transformed aim point with an authored twist
 * about the view direction, using world +Y as the deterministic reference up
 * and falling back to -Z at the poles. Missing nodes, singular matrices,
 * non-finite offsets and coincident aim directions reject with explicit
 * errors naming the camera, node and frame.
 */

import * as THREE from 'three'
import type {
  CameraBindingRecord,
  CameraBindingSpace,
  CameraNodeBinding,
  NamedCameraRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import {
  createNodeWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'

/** Minimal authored pose input to the shared binding resolver. */
export interface CameraBindingRawPose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
}

/** Resolved world-space camera pose after bindings, aim and roll. */
export interface ResolvedCameraBindingPose {
  readonly eye: Vec3
  readonly target: Vec3
  readonly rotation: Quaternion
  readonly up: Vec3
  readonly focus: number
}

export interface CameraBindingResolveOptions {
  readonly cameraId: string
  /**
   * True for a sampled camera key. Under an attachment, keyed eye (and, when
   * not aiming, rotation) are stored in the attachment's declared binding
   * space; without attachment they are world-space as authored.
   */
  readonly keyed?: boolean
  readonly poseOverrides?: PoseOverrideMap
  readonly frame?: number
}

const IDENTITY_QUATERNION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const SINGULAR_EPSILON = 1e-12
const AIM_EPSILON = 1e-9
const POLE_DOT_EPSILON = 1e-6

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function finiteVec3(value: Vec3, label: string): THREE.Vector3 {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
  ) {
    throw new RangeError(`${label} must have finite x, y and z components.`)
  }
  return new THREE.Vector3(value.x, value.y, value.z)
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function normalizeQuaternion(value: Quaternion, label: string): THREE.Quaternion {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
    || !Number.isFinite(value.w)
  ) {
    throw new RangeError(`${label} quaternion must have finite components.`)
  }
  const length = Math.hypot(value.x, value.y, value.z, value.w)
  if (!(length > 1e-12)) {
    throw new RangeError(`${label} quaternion must be nonzero.`)
  }
  return new THREE.Quaternion(
    value.x / length,
    value.y / length,
    value.z / length,
    value.w / length,
  )
}

function rotateByQuaternion(
  quaternion: THREE.Quaternion,
  vector: THREE.Vector3,
): THREE.Vector3 {
  return vector.clone().applyQuaternion(quaternion)
}

/**
 * Canonical orientation quaternion of a saved camera record from its
 * position/target/up basis, using the same lookAt convention as the fixed
 * camera resolver and key capture.
 */
export function cameraRecordOrientation(record: NamedCameraRecord): Quaternion {
  const eye = finiteVec3(record.position, `Camera "${record.id}" position`)
  const target = finiteVec3(record.target, `Camera "${record.id}" target`)
  const forward = target.clone().sub(eye)
  const distance = forward.length()
  if (!(distance > SINGULAR_EPSILON) || !Number.isFinite(distance)) {
    throw new RangeError(
      `Camera "${record.id}" target must differ from its position.`,
    )
  }
  const up = record.up === undefined
    ? new THREE.Vector3(0, 1, 0)
    : finiteVec3(record.up, `Camera "${record.id}" up`)
  const upLength = up.length()
  if (!(upLength > SINGULAR_EPSILON)) {
    throw new RangeError(`Camera "${record.id}" up must be nonzero.`)
  }
  up.divideScalar(upLength)
  forward.divideScalar(distance)
  if (
    new THREE.Vector3().crossVectors(forward, up).length() <= 1e-9
  ) {
    throw new RangeError(
      `Camera "${record.id}" up must not be parallel to the view direction.`,
    )
  }
  const look = new THREE.Matrix4().lookAt(eye, target, up)
  return toQuaternion(
    new THREE.Quaternion().setFromRotationMatrix(look).normalize(),
  )
}

/**
 * Authored twist of an orientation about its own viewing direction in
 * degrees, measured against the same reference-up basis the aim builder uses
 * (world +Y, or -Z at the poles). Positive moves the top of frame toward
 * screen right.
 */
export function cameraOrientationTwistDegrees(
  rotation: Quaternion,
  label = 'Camera orientation',
): number {
  const quaternion = normalizeQuaternion(rotation, label)
  const forward = rotateByQuaternion(
    quaternion,
    new THREE.Vector3(0, 0, -1),
  ).normalize()
  const up = rotateByQuaternion(
    quaternion,
    new THREE.Vector3(0, 1, 0),
  )
  const referenceBase =
    Math.abs(forward.y) > 1 - POLE_DOT_EPSILON
      ? new THREE.Vector3(0, 0, -1)
      : new THREE.Vector3(0, 1, 0)
  const referenceUp = referenceBase
    .clone()
    .addScaledVector(forward, -referenceBase.dot(forward))
  if (!(referenceUp.length() > 1e-12)) {
    return 0
  }
  referenceUp.normalize()
  const actualUp = up
    .clone()
    .addScaledVector(forward, -up.dot(forward))
  if (!(actualUp.length() > 1e-12)) {
    return 0
  }
  actualUp.normalize()
  const cross = new THREE.Vector3().crossVectors(referenceUp, actualUp)
  const angle = Math.atan2(
    cross.dot(forward),
    referenceUp.dot(actualUp),
  )
  return THREE.MathUtils.radToDeg(angle)
}

/** Apply an authored twist around the camera's current view direction. */
function applyTwist(
  rotation: THREE.Quaternion,
  rollDegrees: number,
): THREE.Quaternion {
  if (!Number.isFinite(rollDegrees) || rollDegrees === 0) {
    return rotation.clone().normalize()
  }
  const forward = rotateByQuaternion(
    rotation,
    new THREE.Vector3(0, 0, -1),
  ).normalize()
  const twist = new THREE.Quaternion().setFromAxisAngle(
    forward,
    THREE.MathUtils.degToRad(rollDegrees),
  )
  return twist.multiply(rotation).normalize()
}

/** Orthonormalized world frame of one bound node, for resolution/conversion. */
export interface CameraBindingNodeFrame {
  readonly matrix: THREE.Matrix4
  readonly inverseMatrix: THREE.Matrix4
  readonly origin: THREE.Vector3
  /** Orthonormal node rotation (inherited scale removed). */
  readonly rotation: THREE.Quaternion
  readonly inverseRotation: THREE.Quaternion
}

function nodeBindingFrame(
  document: ProjectDocument,
  nodeId: string,
  cameraId: string,
  role: 'attachment' | 'aim',
  options: CameraBindingResolveOptions,
): CameraBindingNodeFrame {
  const node =
    document.parts.find((candidate) => candidate.id === nodeId)
    ?? document.groups.find((candidate) => candidate.id === nodeId)
  if (node === undefined) {
    throw new RangeError(
      `Cannot resolve camera "${cameraId}" ${role} node: unknown node "${nodeId}"${
        options.frame === undefined ? '' : ` at frame ${options.frame}`
      }.`,
    )
  }
  const matrix = createNodeWorldMatrix(
    node,
    document,
    options.poseOverrides,
  )
  const elements = matrix.elements
  if (elements.some((value) => !Number.isFinite(value))) {
    throw new RangeError(
      `Cannot resolve camera "${cameraId}" ${role} node "${nodeId}": world matrix is not finite.`,
    )
  }
  const xRaw = new THREE.Vector3(elements[0], elements[1], elements[2])
  const yRaw = new THREE.Vector3(elements[4], elements[5], elements[6])
  const zRaw = new THREE.Vector3(elements[8], elements[9], elements[10])
  const determinant = matrix.determinant()
  if (
    !(xRaw.length() > SINGULAR_EPSILON)
    || !(yRaw.length() > SINGULAR_EPSILON)
    || !(zRaw.length() > SINGULAR_EPSILON)
    || !Number.isFinite(determinant)
    || Math.abs(determinant) <= SINGULAR_EPSILON
  ) {
    throw new RangeError(
      `Cannot resolve camera "${cameraId}" ${role} node "${nodeId}": singular world transform.`,
    )
  }
  // Orthonormal rotation only: never let inherited scale reach the lens.
  // Nearest proper rotation via polar decomposition (Newton iteration) is
  // deterministic even when a non-uniform ancestor scale shears child axes.
  const linear = new THREE.Matrix3().setFromMatrix4(matrix)
  if (determinant < 0) {
    // Reflection: flip one scale axis before extracting the proper rotation.
    const e = linear.elements
    e[0] = -e[0]
    e[1] = -e[1]
    e[2] = -e[2]
  }
  let r = linear.clone()
  for (let iteration = 0; iteration < 12; iteration += 1) {
    const inverse = r.clone().invert()
    if (!Number.isFinite(inverse.elements[0])) {
      throw new RangeError(
        `Cannot resolve camera "${cameraId}" ${role} node "${nodeId}": singular world transform.`,
      )
    }
    const inverseTranspose = inverse.transpose()
    const next = new THREE.Matrix3()
    for (let element = 0; element < 9; element += 1) {
      next.elements[element] =
        (r.elements[element] + inverseTranspose.elements[element]) / 2
    }
    r = next
  }
  const re = r.elements
  const rotationMatrix = new THREE.Matrix4().set(
    re[0], re[3], re[6], 0,
    re[1], re[4], re[7], 0,
    re[2], re[5], re[8], 0,
    0, 0, 0, 1,
  )
  const rotation = new THREE.Quaternion()
    .setFromRotationMatrix(rotationMatrix)
    .normalize()
  const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(matrix)
  return {
    matrix,
    inverseMatrix: matrix.clone().invert(),
    origin,
    rotation,
    inverseRotation: rotation.clone().invert(),
  }
}

function bindingPoint(
  frame: CameraBindingNodeFrame,
  offset: Vec3,
  space: CameraBindingSpace,
  label: string,
): THREE.Vector3 {
  const local = finiteVec3(offset, label)
  if (space === 'local') {
    return local.applyMatrix4(frame.matrix)
  }
  if (space === 'world') {
    return frame.origin.clone().add(local)
  }
  throw new RangeError(`${label} space must be 'local' or 'world'.`)
}

/**
 * Aim orientation toward `target` from `eye` with `rollDegrees` of authored
 * twist. Reference up is world +Y, or deterministic -Z when the view
 * direction is within the pole band of ±Y.
 */
export function aimCameraOrientation(
  eye: Vec3,
  target: Vec3,
  rollDegrees: number,
  label: string,
): THREE.Quaternion {
  const eyeVec = finiteVec3(eye, `${label} eye`)
  const targetVec = finiteVec3(target, `${label} target`)
  const direction = targetVec.clone().sub(eyeVec)
  const distance = direction.length()
  if (!(distance > AIM_EPSILON) || !Number.isFinite(distance)) {
    throw new RangeError(
      `${label} aim direction is zero: eye and target must differ.`,
    )
  }
  direction.divideScalar(distance)
  const referenceBase =
    Math.abs(direction.y) > 1 - POLE_DOT_EPSILON
      ? new THREE.Vector3(0, 0, -1)
      : new THREE.Vector3(0, 1, 0)
  const up = referenceBase
    .clone()
    .addScaledVector(direction, -referenceBase.dot(direction))
  if (!(up.length() > 1e-12)) {
    throw new RangeError(`${label} aim direction has no reference up.`)
  }
  up.normalize()
  const right = new THREE.Vector3()
    .crossVectors(direction, up)
    .normalize()
  const basis = new THREE.Matrix4().makeBasis(
    right,
    up,
    direction.clone().negate(),
  )
  const base = new THREE.Quaternion()
    .setFromRotationMatrix(basis)
    .normalize()
  const twistDegrees = Number.isFinite(rollDegrees) ? rollDegrees : 0
  return applyTwist(base, twistDegrees)
}

function recordNodeBindingFrame(
  document: ProjectDocument,
  binding: CameraNodeBinding,
  role: 'attachment' | 'aim',
  cameraId: string,
  options: CameraBindingResolveOptions,
): CameraBindingNodeFrame {
  return nodeBindingFrame(
    document,
    binding.nodeId,
    cameraId,
    role,
    options,
  )
}

/** Public node-frame lookup used by binding conversion and inspection. */
export function cameraBindingNodeFrame(
  document: ProjectDocument,
  nodeId: string,
  cameraId: string,
  role: 'attachment' | 'aim',
  options: {
    readonly poseOverrides?: PoseOverrideMap
    readonly frame?: number
  } = {},
): CameraBindingNodeFrame {
  return nodeBindingFrame(document, nodeId, cameraId, role, {
    cameraId,
    ...options,
  })
}

/** Transform a binding offset in its declared space into world space. */
export function cameraBindingPointWorld(
  frame: CameraBindingNodeFrame,
  offset: Vec3,
  space: CameraBindingSpace,
  label: string,
): Vec3 {
  return toVec3(bindingPoint(frame, offset, space, label))
}

/** Convert a world point into a binding offset in its declared space. */
export function cameraBindingOffsetFromWorld(
  frame: CameraBindingNodeFrame,
  worldPoint: Vec3,
  space: CameraBindingSpace,
  label: string,
): Vec3 {
  const point = finiteVec3(worldPoint, label)
  if (space === 'local') {
    return toVec3(point.applyMatrix4(frame.inverseMatrix))
  }
  if (space === 'world') {
    return toVec3(point.sub(frame.origin))
  }
  throw new RangeError(`${label} space must be 'local' or 'world'.`)
}

/** Convert a world orientation into attachment-local rotation. */
export function cameraBindingLocalRotation(
  frame: CameraBindingNodeFrame,
  worldRotation: Quaternion,
  label: string,
): Quaternion {
  const world = normalizeQuaternion(worldRotation, label)
  return toQuaternion(
    frame.inverseRotation.clone().multiply(world).normalize(),
  )
}

/**
 * Resolve one raw pose (authored key or saved record) through the camera's
 * optional node bindings. Without a binding the raw world pose is returned
 * unchanged. Aim overrides orientation and focus; attachment overrides eye
 * and, without aim, orientation. The camera lens fields are never touched.
 */
export function resolveCameraBindingPose(
  document: ProjectDocument,
  record: NamedCameraRecord,
  raw: CameraBindingRawPose,
  options: CameraBindingResolveOptions,
): ResolvedCameraBindingPose {
  const label = `Camera "${options.cameraId}"`
  const rawEye = finiteVec3(raw.eye, `${label} eye`)
  const rawRotation = normalizeQuaternion(
    raw.rotation,
    `${label} rotation`,
  )
  if (!Number.isFinite(raw.focus) || !(raw.focus > 0)) {
    throw new RangeError(`${label} focus must be finite and positive.`)
  }
  const binding = record.binding
  if (binding === undefined) {
    const target = rawEye
      .clone()
      .addScaledVector(
        rotateByQuaternion(
          rawRotation,
          new THREE.Vector3(0, 0, -1),
        ),
        raw.focus,
      )
    return {
      eye: toVec3(rawEye),
      target: toVec3(target),
      rotation: toQuaternion(rawRotation),
      up: toVec3(
        rotateByQuaternion(rawRotation, new THREE.Vector3(0, 1, 0)),
      ),
      focus: raw.focus,
    }
  }
  if (binding.attachment === undefined && binding.aim === undefined) {
    throw new RangeError(
      `${label} binding must declare an attachment or aim node.`,
    )
  }
  const attachmentFrame = binding.attachment === undefined
    ? null
    : recordNodeBindingFrame(
        document,
        binding.attachment,
        'attachment',
        options.cameraId,
        options,
      )
  const aimFrame = binding.aim === undefined
    ? null
    : recordNodeBindingFrame(
        document,
        binding.aim,
        'aim',
        options.cameraId,
        options,
      )

  let eye = rawEye
  if (binding.attachment !== undefined && attachmentFrame !== null) {
    const offset = options.keyed === true
      ? raw.eye
      : binding.attachment.offset
    eye = bindingPoint(
      attachmentFrame,
      offset,
      binding.attachment.space,
      `${label} attachment offset`,
    )
  }

  if (binding.aim !== undefined && aimFrame !== null) {
    const target = bindingPoint(
      aimFrame,
      binding.aim.offset,
      binding.aim.space,
      `${label} aim offset`,
    )
    const distance = target.clone().sub(eye).length()
    if (!(distance > AIM_EPSILON) || !Number.isFinite(distance)) {
      throw new RangeError(
        `${label} aim direction is zero toward node "${binding.aim.nodeId}"${
          options.frame === undefined ? '' : ` at frame ${options.frame}`
        }: eye and target coincide.`,
      )
    }
    const authoredTwist = cameraOrientationTwistDegrees(
      raw.rotation,
      `${label} authored orientation`,
    )
    const twist =
      authoredTwist + (binding.rollDegrees ?? 0)
    const rotation = aimCameraOrientation(
      toVec3(eye),
      toVec3(target),
      twist,
      label,
    )
    return {
      eye: toVec3(eye),
      target: toVec3(target),
      rotation: toQuaternion(rotation),
      up: toVec3(
        rotateByQuaternion(rotation, new THREE.Vector3(0, 1, 0)),
      ),
      focus: distance,
    }
  }

  let rotation: THREE.Quaternion
  if (attachmentFrame !== null) {
    let localRotation: THREE.Quaternion
    if (options.keyed === true) {
      localRotation = rawRotation
    } else {
      const offsetRotation = binding.rotationOffset ?? IDENTITY_QUATERNION
      localRotation = normalizeQuaternion(
        offsetRotation,
        `${label} attachment rotation`,
      )
    }
    rotation = attachmentFrame.rotation.clone().multiply(localRotation)
  } else {
    rotation = rawRotation
  }
  rotation = applyTwist(rotation, binding.rollDegrees ?? 0)
  const forward = rotateByQuaternion(
    rotation,
    new THREE.Vector3(0, 0, -1),
  )
  const target = eye.clone().addScaledVector(forward, raw.focus)
  return {
    eye: toVec3(eye),
    target: toVec3(target),
    rotation: toQuaternion(rotation),
    up: toVec3(
      rotateByQuaternion(rotation, new THREE.Vector3(0, 1, 0)),
    ),
    focus: raw.focus,
  }
}

/**
 * Resolve a saved camera record through its optional binding using rest node
 * poses or supplied clip pose overrides. Without a binding this is still a
 * deterministic world pose derived from the record's position/target/up.
 */
export function resolveSavedCameraBindingPose(
  document: ProjectDocument,
  record: NamedCameraRecord,
  options: {
    readonly poseOverrides?: PoseOverrideMap
    readonly frame?: number
  } = {},
): ResolvedCameraBindingPose {
  const eye = finiteVec3(
    record.position,
    `Camera "${record.id}" position`,
  )
  const target = finiteVec3(record.target, `Camera "${record.id}" target`)
  const focus = target.distanceTo(eye)
  if (!(focus > SINGULAR_EPSILON) || !Number.isFinite(focus)) {
    throw new RangeError(
      `Camera "${record.id}" target must differ from its position.`,
    )
  }
  return resolveCameraBindingPose(
    document,
    record,
    {
      eye: toVec3(eye),
      rotation: cameraRecordOrientation(record),
      focus,
    },
    {
      cameraId: record.id,
      keyed: false,
      ...(options.poseOverrides === undefined
        ? {}
        : { poseOverrides: options.poseOverrides }),
      ...(options.frame === undefined ? {} : { frame: options.frame }),
    },
  )
}

/** Node ids referenced by one camera binding, in attachment/aim order. */
export function cameraBindingNodeIds(
  binding: CameraBindingRecord | undefined,
): string[] {
  if (binding === undefined) return []
  const ids: string[] = []
  if (binding.attachment !== undefined) ids.push(binding.attachment.nodeId)
  if (binding.aim !== undefined) ids.push(binding.aim.nodeId)
  return ids
}

function cloneNodeBinding(binding: CameraNodeBinding): CameraNodeBinding {
  return {
    nodeId: binding.nodeId,
    offset: cloneVec3(binding.offset),
    space: binding.space,
  }
}

function cloneCameraBinding(binding: CameraBindingRecord): CameraBindingRecord {
  return {
    ...(binding.attachment === undefined
      ? {}
      : { attachment: cloneNodeBinding(binding.attachment) }),
    ...(binding.aim === undefined
      ? {}
      : { aim: cloneNodeBinding(binding.aim) }),
    ...(binding.rotationOffset === undefined
      ? {}
      : { rotationOffset: { ...binding.rotationOffset } }),
    ...(binding.rollDegrees === undefined
      ? {}
      : { rollDegrees: binding.rollDegrees }),
  }
}

/**
 * Remove or rewrite camera node bindings after node deletion or id
 * remapping. A binding whose last node reference disappears is removed
 * entirely, so no orphan reference survives. Unrelated records and fields
 * keep their exact object identity when nothing changes.
 */
export function remapCameraBindingReferences(
  document: ProjectDocument,
  remap: ReadonlyMap<string, string | null>,
): ProjectDocument {
  if (document.cameras === undefined || remap.size === 0) return document
  let changed = false
  const cameras = document.cameras.map((camera) => {
    const binding = camera.binding
    if (binding === undefined) return camera
    let cameraChanged = false
    const rewrite = (
      nodeBinding: CameraNodeBinding | undefined,
    ): CameraNodeBinding | undefined | null => {
      if (nodeBinding === undefined) return undefined
      if (!remap.has(nodeBinding.nodeId)) return nodeBinding
      const nextId = remap.get(nodeBinding.nodeId)
      if (nextId === null || nextId === undefined) {
        cameraChanged = true
        return null
      }
      if (nextId === nodeBinding.nodeId) return nodeBinding
      cameraChanged = true
      return { ...nodeBinding, nodeId: nextId }
    }
    const attachment = rewrite(binding.attachment)
    const aim = rewrite(binding.aim)
    if (!cameraChanged) return camera
    changed = true
    const nextAttachment =
      attachment === null || attachment === undefined ? undefined : attachment
    const nextAim = aim === null || aim === undefined ? undefined : aim
    if (nextAttachment === undefined && nextAim === undefined) {
      const { binding: _removed, ...withoutBinding } = camera
      return withoutBinding
    }
    const nextBinding: CameraBindingRecord = {
      ...(nextAttachment === undefined
        ? {}
        : { attachment: cloneNodeBinding(nextAttachment) }),
      ...(nextAim === undefined ? {} : { aim: cloneNodeBinding(nextAim) }),
      ...(binding.rotationOffset === undefined || nextAttachment === undefined
        ? {}
        : { rotationOffset: { ...binding.rotationOffset } }),
      ...(binding.rollDegrees === undefined
        ? {}
        : { rollDegrees: binding.rollDegrees }),
    }
    return { ...camera, binding: nextBinding }
  })
  return changed ? { ...document, cameras } : document
}

/** Clear every camera binding reference to deleted node ids (FL8.11). */
export function clearCameraBindingsForDeletedNodes(
  document: ProjectDocument,
  deletedNodeIds: ReadonlySet<string>,
): ProjectDocument {
  if (deletedNodeIds.size === 0) return document
  const remap = new Map<string, null>()
  for (const nodeId of deletedNodeIds) remap.set(nodeId, null)
  return remapCameraBindingReferences(document, remap)
}

/** Clone one binding record for editor paths that keep exact shape. */
export function cloneCameraBindingRecord(
  binding: CameraBindingRecord,
): CameraBindingRecord {
  return cloneCameraBinding(binding)
}
