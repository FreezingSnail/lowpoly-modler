/**
 * Named-camera picker planning (R16).
 *
 * Pure helpers translating between the live viewport rig pose
 * (`ViewportCameraState`), saved `NamedCameraRecord`s (R06) and the
 * persistent `save-camera` edit commands (R06/R07). Capture/replace/remove
 * go through `liveApi.execute` (undoable); recall only re-applies a pose to
 * the rig and never touches the document or selection.
 */

import type {
  NamedCameraRecord,
  ProjectDocument,
} from '../editor/document'
import type {
  SaveCameraCommand,
  SetPresentationCommand,
} from '../scripting/editDsl'
import type {
  ViewportCameraPoseInput,
  ViewportCameraState,
} from '../viewport/cameraControls'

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
 * one a fresh stable id and default name are derived.
 */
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
    projection: ortho ? 'orthographic' : 'perspective',
    ...(ortho
      ? state.orthoHeight !== undefined
        ? { orthoHeight: state.orthoHeight }
        : {}
      : state.fovDegrees !== undefined
        ? { fovDegrees: state.fovDegrees }
        : {}),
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

/** Plan removing one saved camera record. */
export function planCameraRemove(cameraId: string): SaveCameraCommand {
  return { type: 'save-camera', cameraId, remove: true }
}

/**
 * Rig pose for recalling a saved record (transient; no document writes).
 * Lens fields mirror the record: omitted `projection` derives from
 * `orthoHeight`/`fovDegrees` (R06 records store supplied fields verbatim),
 * and lens-less legacy records recall as bare position/target.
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
    ...(projection !== undefined ? { projection } : {}),
    ...(projection === 'orthographic' && record.orthoHeight !== undefined
      ? { orthoHeight: record.orthoHeight }
      : {}),
    ...(projection === 'perspective' && record.fovDegrees !== undefined
      ? { fovDegrees: record.fovDegrees }
      : {}),
  }
}
