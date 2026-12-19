/**
 * Named-camera picker planning (R16 + FL8.4).
 *
 * Pure helpers translating between the live viewport rig pose
 * (`ViewportCameraState`), saved `NamedCameraRecord`s (R06) and the
 * persistent `save-camera` edit commands (R06/R07). Capture/replace/remove
 * go through `liveApi.execute` (undoable); recall only re-applies a pose to
 * the rig and never touches the document or selection.
 */

import * as THREE from 'three'
import type {
  CameraBindingRecord,
  CameraBindingSpace,
  CameraFramingShift,
  NamedCameraRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import type {
  SaveCameraCommand,
  SetPresentationCommand,
} from '../scripting/editDsl'
import type {
  ViewportCameraPoseInput,
  ViewportCameraState,
} from '../viewport/cameraControls'

/** Documented reference sensor height for focal-length readouts (FL8.4). */
export const REFERENCE_SENSOR_HEIGHT_MM = 24

/** First unused `camera-N` id for the given records (deterministic). */
export function nextNamedCameraId(
  cameras: readonly NamedCameraRecord[],
): string {
  const used = new Set(cameras.map((camera) => camera.id))
  let suffix = 1
  while (used.has(`camera-${suffix}`)) suffix += 1
  return `camera-${suffix}`
}

/**
 * Plan a capture of the current rig pose as a save-camera command.
 * With an existing `cameraId` (and matching record) the command replaces
 * that record in place, keeping its name unless `name` is given; without
 * one a fresh stable id and default name are derived. The effective rendered
 * up vector (including roll) is preserved whenever the rig supplies one.
 */
function bindingCommandFields(
  binding: CameraBindingRecord | undefined,
): Pick<
  SaveCameraCommand,
  | 'attachmentNodeId'
  | 'attachmentOffset'
  | 'attachmentSpace'
  | 'attachmentRotation'
  | 'aimNodeId'
  | 'aimOffset'
  | 'aimSpace'
  | 'aimRollDegrees'
> {
  if (binding === undefined) return {}
  return {
    ...(binding.attachment === undefined
      ? {}
      : {
          attachmentNodeId: binding.attachment.nodeId,
          attachmentOffset: { ...binding.attachment.offset },
          attachmentSpace: binding.attachment.space,
        }),
    ...(binding.rotationOffset === undefined
      ? {}
      : { attachmentRotation: { ...binding.rotationOffset } }),
    ...(binding.aim === undefined
      ? {}
      : {
          aimNodeId: binding.aim.nodeId,
          aimOffset: { ...binding.aim.offset },
          aimSpace: binding.aim.space,
        }),
    ...(binding.rollDegrees === undefined
      ? {}
      : { aimRollDegrees: binding.rollDegrees }),
  }
}

export function planCameraCapture(
  cameras: readonly NamedCameraRecord[],
  state: ViewportCameraState,
  options: { cameraId?: string; name?: string },
): SaveCameraCommand {
  const existing =
    options.cameraId !== undefined
      ? cameras.find((camera) => camera.id === options.cameraId)
      : undefined
  const cameraId = options.cameraId ?? nextNamedCameraId(cameras)
  const suffix =
    cameraId.startsWith('camera-') && /^\d+$/.test(cameraId.slice(7))
      ? cameraId.slice(7)
      : null
  const name =
    options.name?.trim() ||
    existing?.name ||
    (suffix !== null ? `Camera ${suffix}` : 'Camera')
  const ortho = state.projection === 'orthographic'
  return {
    type: 'save-camera',
    cameraId,
    name,
    position: { ...state.position },
    target: { ...state.target },
    ...(state.up === undefined ? {} : { up: { ...state.up } }),
    projection: ortho ? 'orthographic' : 'perspective',
    ...(ortho
      ? state.orthoHeight !== undefined
        ? { orthoHeight: state.orthoHeight }
        : {}
      : state.fovDegrees !== undefined
        ? { fovDegrees: state.fovDegrees }
        : {}),
    ...bindingCommandFields(existing?.binding),
    ...(existing !== undefined ? { replace: true } : {}),
  }
}

/**
 * Startup pose for project open (R08): the record named by
 * `presentation.defaultCameraId`, or null for legacy startup when unset
 * or when the record no longer exists (dangling ids fall back gracefully).
 */
export function startupCameraPose(
  document: Pick<ProjectDocument, 'cameras' | 'presentation'>,
): ViewportCameraPoseInput | null {
  const defaultId = document.presentation?.defaultCameraId
  if (defaultId === undefined) return null
  const record = (document.cameras ?? []).find(
    (camera) => camera.id === defaultId,
  )
  return record === undefined ? null : cameraPoseFromRecord(record)
}

/** Plan setting (or clearing, with null) the startup camera (R08). */
export function planSetStartupCamera(
  cameraId: string | null,
): SetPresentationCommand {
  return { type: 'set-presentation', defaultCameraId: cameraId }
}

/** Explicit output camera id selection, or null for no saved output choice. */
export function outputCameraIdOf(
  document: Pick<ProjectDocument, 'presentation'>,
): string | null {
  return document.presentation?.outputCameraId ?? null
}

/** Plan setting (or clearing, with null) the explicit output camera. */
export function planSetOutputCamera(
  cameraId: string | null,
): SetPresentationCommand {
  return { type: 'set-presentation', outputCameraId: cameraId }
}

/** Plan removing one saved camera record. */
export function planCameraRemove(cameraId: string): SaveCameraCommand {
  return { type: 'save-camera', cameraId, remove: true }
}

/**
 * Rig pose for recalling a saved record (transient; no document writes).
 * Lens fields mirror the record: omitted `projection` derives from
 * `orthoHeight`/`fovDegrees` (R06 records store supplied fields verbatim),
 * the stored up vector (including roll) is preserved, and lens-less legacy
 * records recall as bare position/target.
 */
export function cameraPoseFromRecord(
  record: NamedCameraRecord,
): ViewportCameraPoseInput {
  const projection =
    record.projection ??
    (record.orthoHeight !== undefined
      ? 'orthographic'
      : record.fovDegrees !== undefined
        ? 'perspective'
        : undefined)
  return {
    position: { ...record.position },
    target: { ...record.target },
    ...(record.up === undefined ? {} : { up: { ...record.up } }),
    ...(projection !== undefined ? { projection } : {}),
    ...(projection === 'orthographic' && record.orthoHeight !== undefined
      ? { orthoHeight: record.orthoHeight }
      : {}),
    ...(projection === 'perspective' && record.fovDegrees !== undefined
      ? { fovDegrees: record.fovDegrees }
      : {}),
  }
}

/**
 * Reference focal length in millimetres for a perspective vertical FOV:
 * `focal = (24 / 2) / tan(fov / 2)` (documented 24 mm reference height).
 * Throws RangeError for non-finite FOV outside (0, 180).
 */
export function focalLengthMmFromVerticalFovDegrees(fovDegrees: number): number {
  if (!Number.isFinite(fovDegrees) || fovDegrees <= 0 || fovDegrees >= 180) {
    throw new RangeError(
      `FOV must be finite with 0 < fov < 180 degrees; received ${fovDegrees}.`,
    )
  }
  return (
    REFERENCE_SENSOR_HEIGHT_MM /
    2 /
    Math.tan(THREE.MathUtils.degToRad(fovDegrees) / 2)
  )
}

/**
 * Vertical FOV in degrees for a reference focal length in millimetres using
 * the same documented 24 mm reference height. Throws RangeError for a
 * non-finite or non-positive focal length.
 */
export function verticalFovDegreesFromFocalLengthMm(focalMm: number): number {
  if (!Number.isFinite(focalMm) || focalMm <= 0) {
    throw new RangeError(
      `Focal length must be finite and > 0 mm; received ${focalMm}.`,
    )
  }
  return THREE.MathUtils.radToDeg(
    2 * Math.atan(REFERENCE_SENSOR_HEIGHT_MM / 2 / focalMm),
  )
}

function cleanZero(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value
}

export interface CameraOrientationReadout {
  /** World-space camera rotation in degrees (XYZ Euler order). */
  rotationDegrees: Vec3
  /**
   * Signed roll about the view direction in degrees relative to the
   * unrolled reference up: positive moves the top of frame toward screen
   * right (clockwise in the image). Overhead views fall back to -Z up.
   */
  rollDegrees: number
}

/**
 * Derive the inspector rotation and roll from a canonical position/target/up
 * pose (FL8.4). Orientation is stored once through target/up; rotation and
 * roll are read-only projections of that basis.
 */
export function cameraOrientationReadout(
  position: Vec3,
  target: Vec3,
  up?: Vec3,
): CameraOrientationReadout {
  const positionVec = new THREE.Vector3(position.x, position.y, position.z)
  const targetVec = new THREE.Vector3(target.x, target.y, target.z)
  if (
    ![positionVec.x, positionVec.y, positionVec.z, targetVec.x, targetVec.y, targetVec.z]
      .every(Number.isFinite)
  ) {
    throw new RangeError('Camera pose must have finite position and target.')
  }
  const forward = targetVec.clone().sub(positionVec)
  const distance = forward.length()
  if (!(distance > 1e-12) || !Number.isFinite(distance)) {
    throw new RangeError('Camera target must differ from its position.')
  }
  forward.divideScalar(distance)
  const upVec =
    up === undefined
      ? new THREE.Vector3(0, 1, 0)
      : new THREE.Vector3(up.x, up.y, up.z)
  if (![upVec.x, upVec.y, upVec.z].every(Number.isFinite)) {
    throw new RangeError('Camera up must have finite components.')
  }
  if (!(upVec.length() > 1e-12)) {
    throw new RangeError('Camera up must be nonzero.')
  }
  upVec.normalize()
  if (new THREE.Vector3().crossVectors(forward, upVec).length() <= 1e-9) {
    throw new RangeError('Camera up must not be parallel to the view direction.')
  }

  const lookMatrix = new THREE.Matrix4().lookAt(positionVec, targetVec, upVec)
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(lookMatrix)
  const euler = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ')
  const rotationDegrees: Vec3 = {
    x: cleanZero(THREE.MathUtils.radToDeg(euler.x)),
    y: cleanZero(THREE.MathUtils.radToDeg(euler.y)),
    z: cleanZero(THREE.MathUtils.radToDeg(euler.z)),
  }

  const referenceBase =
    Math.abs(forward.y) > 1 - 1e-6
      ? new THREE.Vector3(0, 0, -1)
      : new THREE.Vector3(0, 1, 0)
  const referenceUp = referenceBase
    .clone()
    .addScaledVector(forward, -referenceBase.dot(forward))
  referenceUp.normalize()
  const actualUp = upVec
    .clone()
    .addScaledVector(forward, -upVec.dot(forward))
  actualUp.normalize()
  const cross = new THREE.Vector3().crossVectors(referenceUp, actualUp)
  const rollDegrees = cleanZero(
    THREE.MathUtils.radToDeg(
      Math.atan2(cross.dot(forward), referenceUp.dot(actualUp)),
    ),
  )
  return { rotationDegrees, rollDegrees }
}

/** Reference focal length readout for a record, or null for orthographic. */
export function referenceFocalLengthMm(record: NamedCameraRecord): number | null {
  const projection =
    record.projection ??
    (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  if (projection !== 'perspective') return null
  return focalLengthMmFromVerticalFovDegrees(record.fovDegrees ?? 45)
}

/** Normalized shift copy, or null when absent/zero. */
function normalizedShift(
  shift: CameraFramingShift | null | undefined,
): CameraFramingShift | null {
  if (shift === undefined || shift === null) return null
  if (shift.x === 0 && shift.y === 0) return null
  return { x: shift.x, y: shift.y }
}

export interface CameraSavePatch {
  name?: string
  position?: Vec3
  target?: Vec3
  up?: Vec3 | null
  projection?: 'perspective' | 'orthographic'
  fovDegrees?: number | null
  orthoHeight?: number | null
  /** Explicit false sends the unlock bypass; absent preserves the record. */
  locked?: boolean
  /** Null clears the shift; undefined preserves. */
  shift?: CameraFramingShift | null
  /** Null clears the manual depth interval; undefined preserves. */
  near?: number | null
  far?: number | null
  /** Null clears the node binding; undefined preserves. */
  binding?: CameraBindingRecord | null
}

/**
 * Build one full-record `save-camera` replace command from an existing record
 * and a patch. Omitted patch fields preserve the record; null clears optional
 * fields; `locked: false` is explicitly carried so the apply path sees the
 * unlock bypass.
 */
export function planCameraSave(
  record: NamedCameraRecord,
  patch: CameraSavePatch = {},
): SaveCameraCommand {
  const projection = patch.projection ?? record.projection
  const fovDegrees =
    patch.fovDegrees === null
      ? undefined
      : patch.fovDegrees !== undefined
        ? patch.fovDegrees
        : record.fovDegrees
  const orthoHeight =
    patch.orthoHeight === null
      ? undefined
      : patch.orthoHeight !== undefined
        ? patch.orthoHeight
        : record.orthoHeight
  const up =
    patch.up === null ? undefined : patch.up !== undefined ? patch.up : record.up
  const shift =
    patch.shift !== undefined
      ? patch.shift
      : record.shift
  const near =
    patch.near !== undefined ? patch.near : record.near
  const far =
    patch.far !== undefined ? patch.far : record.far
  const hasManualDepth =
    near !== undefined && near !== null && far !== undefined && far !== null
  const locked =
    patch.locked !== undefined
      ? patch.locked
      : record.locked
  const binding =
    patch.binding === null
      ? undefined
      : patch.binding !== undefined
        ? patch.binding
        : record.binding
  const shiftValue = normalizedShift(shift ?? null)
  return {
    type: 'save-camera',
    cameraId: record.id,
    replace: true,
    name: patch.name ?? record.name,
    position: { ...(patch.position ?? record.position) },
    target: { ...(patch.target ?? record.target) },
    ...(up === undefined ? {} : { up: { ...up } }),
    ...(projection === undefined ? {} : { projection }),
    ...(projection !== 'orthographic' && fovDegrees !== undefined
      ? { fovDegrees }
      : {}),
    ...(projection !== 'perspective' && orthoHeight !== undefined
      ? { orthoHeight }
      : {}),
    ...(shiftValue === null ? {} : { shift: shiftValue }),
    ...(hasManualDepth ? { near: near as number, far: far as number } : {}),
    ...(locked === undefined ? {} : { locked }),
    ...bindingCommandFields(binding),
  }
}

/** Toggle or set the authored lock on one camera record (one undo step). */
export function planCameraLock(
  record: NamedCameraRecord,
  locked: boolean,
): SaveCameraCommand {
  return planCameraSave(record, { locked })
}

/** Editable string draft for the camera inspector (FL8.4). */
export interface CameraInspectorDraft {
  name: string
  positionX: string
  positionY: string
  positionZ: string
  targetX: string
  targetY: string
  targetZ: string
  upX: string
  upY: string
  upZ: string
  projection: 'perspective' | 'orthographic'
  fovDegrees: string
  orthoHeight: string
  shiftX: string
  shiftY: string
  near: string
  far: string
  attachmentNodeId: string
  attachmentOffsetX: string
  attachmentOffsetY: string
  attachmentOffsetZ: string
  attachmentSpace: CameraBindingSpace
  aimNodeId: string
  aimOffsetX: string
  aimOffsetY: string
  aimOffsetZ: string
  aimSpace: CameraBindingSpace
  aimRollDegrees: string
}

export interface CameraBindingDraftNodeRequest {
  readonly nodeId: string
  readonly offset?: Vec3
  readonly space: CameraBindingSpace
}

export interface CameraBindingDraftRequest {
  readonly attachment?: CameraBindingDraftNodeRequest
  readonly aim?: CameraBindingDraftNodeRequest
  readonly rollDegrees?: number
}

export type CameraBindingDraftPlan =
  | { ok: true; binding: CameraBindingDraftRequest | null }
  | { ok: false; error: string }

function formatDraftNumber(value: number | undefined): string {
  return value === undefined ? '' : String(value)
}

export function cameraInspectorDraftFromRecord(
  record: NamedCameraRecord,
): CameraInspectorDraft {
  const projection =
    record.projection ??
    (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  const up = record.up ?? { x: 0, y: 1, z: 0 }
  const binding = record.binding
  return {
    name: record.name,
    positionX: String(record.position.x),
    positionY: String(record.position.y),
    positionZ: String(record.position.z),
    targetX: String(record.target.x),
    targetY: String(record.target.y),
    targetZ: String(record.target.z),
    upX: String(up.x),
    upY: String(up.y),
    upZ: String(up.z),
    projection,
    fovDegrees: String(record.fovDegrees ?? 45),
    orthoHeight:
      record.orthoHeight !== undefined
        ? String(record.orthoHeight)
        : projection === 'orthographic'
          ? '4'
          : '',
    shiftX: record.shift === undefined ? '' : String(record.shift.x),
    shiftY: record.shift === undefined ? '' : String(record.shift.y),
    near: record.near === undefined ? '' : String(record.near),
    far: record.far === undefined ? '' : String(record.far),
    attachmentNodeId: binding?.attachment?.nodeId ?? '',
    attachmentOffsetX: formatDraftNumber(binding?.attachment?.offset.x),
    attachmentOffsetY: formatDraftNumber(binding?.attachment?.offset.y),
    attachmentOffsetZ: formatDraftNumber(binding?.attachment?.offset.z),
    attachmentSpace: binding?.attachment?.space ?? 'local',
    aimNodeId: binding?.aim?.nodeId ?? '',
    aimOffsetX: formatDraftNumber(binding?.aim?.offset.x),
    aimOffsetY: formatDraftNumber(binding?.aim?.offset.y),
    aimOffsetZ: formatDraftNumber(binding?.aim?.offset.z),
    aimSpace: binding?.aim?.space ?? 'local',
    aimRollDegrees: formatDraftNumber(binding?.rollDegrees),
  }
}

/**
 * Parse the binding fields of the camera inspector into a bind/detach plan
 * (FL8.11). Blank offset triples mean "derive to preserve current pose";
 * partially filled triples reject. Both node ids blank means explicit detach.
 */
export function planCameraBindingDraft(
  draft: CameraInspectorDraft,
): CameraBindingDraftPlan {
  const parseNode = (
    nodeId: string,
    x: string,
    y: string,
    z: string,
    space: string,
    label: string,
  ): CameraBindingDraftNodeRequest | string | null => {
    const trimmed = nodeId.trim()
    if (trimmed.length === 0) {
      if (
        x.trim() !== ''
        || y.trim() !== ''
        || z.trim() !== ''
      ) {
        return `${label} offsets require a node id.`
      }
      return null
    }
    const parts = [x, y, z].map((value) => value.trim())
    let offset: Vec3 | undefined
    if (parts.every((value) => value === '')) {
      offset = undefined
    } else if (parts.some((value) => value === '')) {
      return `${label} offset must supply all of x, y and z or stay blank.`
    } else {
      const parsed = parts.map((value) => Number(value))
      if (parsed.some((value) => !Number.isFinite(value))) {
        return `${label} offset must be finite numbers.`
      }
      offset = { x: parsed[0], y: parsed[1], z: parsed[2] }
    }
    if (space !== 'local' && space !== 'world') {
      return `${label} space must be local or world.`
    }
    return {
      nodeId: trimmed,
      ...(offset === undefined ? {} : { offset }),
      space,
    }
  }
  const attachment = parseNode(
    draft.attachmentNodeId,
    draft.attachmentOffsetX,
    draft.attachmentOffsetY,
    draft.attachmentOffsetZ,
    draft.attachmentSpace,
    'Attachment',
  )
  if (typeof attachment === 'string') return { ok: false, error: attachment }
  const aim = parseNode(
    draft.aimNodeId,
    draft.aimOffsetX,
    draft.aimOffsetY,
    draft.aimOffsetZ,
    draft.aimSpace,
    'Aim',
  )
  if (typeof aim === 'string') return { ok: false, error: aim }
  if (attachment === null && aim === null) {
    return { ok: true, binding: null }
  }
  let rollDegrees: number | undefined
  if (draft.aimRollDegrees.trim() !== '') {
    if (aim === null) {
      return { ok: false, error: 'Aim roll requires an aim node.' }
    }
    const roll = Number(draft.aimRollDegrees)
    if (!Number.isFinite(roll)) {
      return { ok: false, error: 'Aim roll must be a finite number of degrees.' }
    }
    rollDegrees = roll
  }
  return {
    ok: true,
    binding: {
      ...(attachment === null ? {} : { attachment }),
      ...(aim === null ? {} : { aim }),
      ...(rollDegrees === undefined ? {} : { rollDegrees }),
    },
  }
}

/**
 * Update an inspector draft's pose/lens fields from a live viewport state
 * while preserving authored name, framing shift and depth-plane fields
 * (used by the FL8.5 pilot draft preview).
 */
export function cameraInspectorDraftFromPose(
  state: ViewportCameraState,
  base: CameraInspectorDraft,
): CameraInspectorDraft {
  const projection = state.projection ?? base.projection
  const up = state.up ?? { x: 0, y: 1, z: 0 }
  return {
    ...base,
    positionX: String(state.position.x),
    positionY: String(state.position.y),
    positionZ: String(state.position.z),
    targetX: String(state.target.x),
    targetY: String(state.target.y),
    targetZ: String(state.target.z),
    upX: String(up.x),
    upY: String(up.y),
    upZ: String(up.z),
    projection,
    fovDegrees:
      state.fovDegrees !== undefined
        ? String(state.fovDegrees)
        : base.fovDegrees,
    orthoHeight:
      state.orthoHeight !== undefined
        ? String(state.orthoHeight)
        : base.orthoHeight,
  }
}

export type CameraPilotApplyResult =
  | { ok: true; command: SaveCameraCommand }
  | {
      ok: false
      code:
        | 'camera-missing'
        | 'camera-locked'
        | 'stale-revision'
        | 'camera-busy'
        | 'invalid-pose'
      message: string
    }

/**
 * Plan the single undoable Apply command for an FL8.5 pilot draft. Checks
 * the lock, project generation/revision pin and active-edit gate before
 * producing one replace save-camera command with the draft pose and lens
 * (preserving authored name, lock, framing shift and manual depth planes).
 */
export function planCameraPilotApply(input: {
  record: NamedCameraRecord | undefined
  draft: ViewportCameraState
  baselineRevision: number
  currentRevision: number
  baselineGeneration: number
  currentGeneration: number
  sessionIsEditing: boolean
  activeToolBlocked?: boolean
}): CameraPilotApplyResult {
  if (input.record === undefined) {
    return {
      ok: false,
      code: 'camera-missing',
      message: 'Piloted camera no longer exists',
    }
  }
  if (input.record.locked === true) {
    return {
      ok: false,
      code: 'camera-locked',
      message: 'Unlock the camera before applying the pilot draft',
    }
  }
  if (
    input.sessionIsEditing ||
    input.activeToolBlocked === true
  ) {
    return {
      ok: false,
      code: 'camera-busy',
      message: 'Finish the active tool or edit before applying the pilot draft',
    }
  }
  if (
    input.baselineRevision !== input.currentRevision ||
    input.baselineGeneration !== input.currentGeneration
  ) {
    return {
      ok: false,
      code: 'stale-revision',
      message:
        'Project changed since pilot started · cancel or re-enter pilot before applying',
    }
  }
  const state = input.draft
  const finiteVec = (value: Vec3): boolean =>
    [value.x, value.y, value.z].every(Number.isFinite)
  if (!finiteVec(state.position) || !finiteVec(state.target)) {
    return {
      ok: false,
      code: 'invalid-pose',
      message: 'Pilot draft must have finite position and target',
    }
  }
  const offset = new THREE.Vector3(
    state.position.x - state.target.x,
    state.position.y - state.target.y,
    state.position.z - state.target.z,
  )
  if (!(offset.length() > 1e-12)) {
    return {
      ok: false,
      code: 'invalid-pose',
      message: 'Pilot draft target must differ from its position',
    }
  }
  const projection = state.projection ?? 'perspective'
  if (projection === 'orthographic') {
    if (
      state.orthoHeight === undefined ||
      !Number.isFinite(state.orthoHeight) ||
      !(state.orthoHeight > 0)
    ) {
      return {
        ok: false,
        code: 'invalid-pose',
        message: 'Pilot draft orthographic height must be finite and > 0',
      }
    }
  } else {
    const fov = state.fovDegrees ?? 45
    if (!Number.isFinite(fov) || !(fov > 0) || !(fov < 180)) {
      return {
        ok: false,
        code: 'invalid-pose',
        message: 'Pilot draft vertical FOV must satisfy 0 < FOV < 180',
      }
    }
  }
  const up = state.up
  if (
    up !== undefined &&
    (!finiteVec(up) || Math.hypot(up.x, up.y, up.z) <= 1e-12)
  ) {
    return {
      ok: false,
      code: 'invalid-pose',
      message: 'Pilot draft up must be finite and nonzero',
    }
  }
  const command = planCameraSave(input.record, {
    position: state.position,
    target: state.target,
    ...(up === undefined ? {} : { up }),
    projection,
    fovDegrees:
      projection === 'perspective' ? state.fovDegrees ?? 45 : null,
    orthoHeight:
      projection === 'orthographic' ? state.orthoHeight! : null,
  })
  return { ok: true, command }
}

export type CameraInspectorSaveResult =
  | { ok: true; command: SaveCameraCommand }
  | { ok: false; error: string }

function parseDraftNumber(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

/**
 * Validate an inspector draft and build one undoable save-camera replace
 * command. Blank shift inputs mean no shift; blank near/far mean automatic
 * depth planes; partial near/far and invalid depth intervals reject.
 */
export function planCameraInspectorSave(
  record: NamedCameraRecord,
  draft: CameraInspectorDraft,
): CameraInspectorSaveResult {
  const name = draft.name.trim()
  if (name.length === 0) {
    return { ok: false, error: 'Camera name must not be blank.' }
  }
  if (name.length > 120) {
    return { ok: false, error: 'Camera name must be at most 120 characters.' }
  }
  const readVec = (
    x: string,
    y: string,
    z: string,
    label: string,
  ): Vec3 | string => {
    const parsed = [x, y, z].map((value) => parseDraftNumber(value))
    if (parsed.some((value) => value === null || Number.isNaN(value))) {
      return `${label} must have finite x, y and z components.`
    }
    return { x: parsed[0]!, y: parsed[1]!, z: parsed[2]! }
  }
  const position = readVec(
    draft.positionX,
    draft.positionY,
    draft.positionZ,
    'Position',
  )
  if (typeof position === 'string') return { ok: false, error: position }
  const target = readVec(draft.targetX, draft.targetY, draft.targetZ, 'Target')
  if (typeof target === 'string') return { ok: false, error: target }
  const up = readVec(draft.upX, draft.upY, draft.upZ, 'Up')
  if (typeof up === 'string') return { ok: false, error: up }
  const upLength = Math.hypot(up.x, up.y, up.z)
  if (!(upLength > 1e-12)) {
    return { ok: false, error: 'Up must be nonzero.' }
  }

  let projection: 'perspective' | 'orthographic'
  if (draft.projection === 'perspective' || draft.projection === 'orthographic') {
    projection = draft.projection
  } else {
    return { ok: false, error: 'Projection must be perspective or orthographic.' }
  }
  let fovDegrees: number | null = null
  let orthoHeight: number | null = null
  if (projection === 'perspective') {
    const fov = parseDraftNumber(draft.fovDegrees)
    if (fov === null || Number.isNaN(fov) || fov <= 0 || fov >= 180) {
      return {
        ok: false,
        error: 'Vertical FOV must be finite with 0 < FOV < 180.',
      }
    }
    fovDegrees = fov
  } else {
    const height = parseDraftNumber(draft.orthoHeight)
    if (height === null || Number.isNaN(height) || height <= 0) {
      return { ok: false, error: 'Ortho height must be finite and > 0.' }
    }
    orthoHeight = height
  }

  const shiftX = parseDraftNumber(draft.shiftX)
  const shiftY = parseDraftNumber(draft.shiftY)
  if (
    (shiftX !== null && Number.isNaN(shiftX))
    || (shiftY !== null && Number.isNaN(shiftY))
  ) {
    return { ok: false, error: 'Shift X and Shift Y must be finite numbers.' }
  }
  const shift: CameraFramingShift | null =
    shiftX === 0 && shiftY === 0
      ? null
      : shiftX === null && shiftY === null
        ? null
        : { x: shiftX ?? 0, y: shiftY ?? 0 }

  const nearText = draft.near.trim()
  const farText = draft.far.trim()
  let near: number | null = null
  let far: number | null = null
  if (nearText !== '' || farText !== '') {
    if (nearText === '' || farText === '') {
      return { ok: false, error: 'Near and far must be entered together.' }
    }
    const parsedNear = Number(nearText)
    const parsedFar = Number(farText)
    if (
      !Number.isFinite(parsedNear)
      || !Number.isFinite(parsedFar)
      || !(parsedNear > 0)
      || !(parsedFar > parsedNear)
    ) {
      return {
        ok: false,
        error: 'Depth planes require finite 0 < near < far.',
      }
    }
    near = parsedNear
    far = parsedFar
  }

  const command = planCameraSave(record, {
    name,
    position,
    target,
    up,
    projection,
    fovDegrees,
    orthoHeight,
    shift,
    near,
    far,
  })
  return { ok: true, command }
}
