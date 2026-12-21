/**
 * Validation for editable animation clips.
 *
 * The same rules apply to a live project document and to clip records read
 * from an archive: clip ids are unique, every node track targets an existing
 * node, every camera track targets an existing named camera, frames are sorted
 * distinct integers inside the clip, positions and camera eyes/foci are
 * finite, rotations are finite, nonzero unit quaternions, and camera lens
 * fields match the saved camera's fixed projection. Node and camera ids live
 * in separate namespaces, so the same string may identify both. An empty clip
 * list and a clip with no tracks are both valid.
 */

import {
  cameraProjectionFor,
  type AnimationClip,
  type CameraCut,
  type CameraProjectionKind,
} from './animationTypes'
import type { ValidationIssue } from './document'

/** Maximum distance from unit length accepted for an authored rotation. */
export const QUATERNION_UNIT_TOLERANCE = 1e-3

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
}

function readArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): unknown[] {
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected an array')
    return []
  }

  return value
}

function validatePosition(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z } object')
    return
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateRotation(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z, w } object')
    return
  }

  const channels = ['x', 'y', 'z', 'w'] as const
  let allFinite = true
  for (const axis of channels) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
      allFinite = false
    }
  }

  if (!allFinite) {
    return
  }

  const length = Math.hypot(
    value.x as number,
    value.y as number,
    value.z as number,
    value.w as number,
  )
  if (!Number.isFinite(length) || length === 0) {
    pushIssue(issues, path, 'expected a nonzero normalized quaternion')
    return
  }

  if (Math.abs(length - 1) > QUATERNION_UNIT_TOLERANCE) {
    pushIssue(issues, path, 'expected a normalized quaternion')
  }
}

function validateKey(
  value: unknown,
  path: string,
  endFrame: number | null,
  issues: ValidationIssue[],
): number | null {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a pose key object')
    return null
  }

  let frame: number | null = null
  if (!isNonNegativeInteger(value.frame)) {
    pushIssue(issues, `${path}.frame`, 'expected a non-negative integer frame')
  } else {
    frame = value.frame
    if (endFrame !== null && frame > endFrame) {
      pushIssue(
        issues,
        `${path}.frame`,
        `frame ${frame} exceeds the clip end frame ${endFrame}`,
      )
    }
  }

  validatePosition(value.position, `${path}.position`, issues)
  validateRotation(value.rotation, `${path}.rotation`, issues)
  if (value.scale !== undefined) {
    validatePosition(value.scale, `${path}.scale`, issues)
  }

  return frame
}

function validateTrack(
  value: unknown,
  path: string,
  endFrame: number | null,
  nodeIds: ReadonlySet<string>,
  trackNodeIds: Set<string>,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a track object')
    return
  }

  if (!isNonEmptyString(value.nodeId)) {
    pushIssue(issues, `${path}.nodeId`, 'expected a non-empty node id')
  } else {
    if (!nodeIds.has(value.nodeId)) {
      pushIssue(
        issues,
        `${path}.nodeId`,
        `references unknown node "${value.nodeId}"`,
      )
    }
    if (trackNodeIds.has(value.nodeId)) {
      pushIssue(
        issues,
        `${path}.nodeId`,
        `duplicate track for node "${value.nodeId}"`,
      )
    }
    trackNodeIds.add(value.nodeId)
  }

  const keys = readArray(value.keys, `${path}.keys`, issues)
  if (keys.length === 0) {
    pushIssue(issues, `${path}.keys`, 'expected at least one pose key')
  }

  let previousFrame: number | null = null
  keys.forEach((key, index) => {
    const keyPath = `${path}.keys[${index}]`
    const frame = validateKey(key, keyPath, endFrame, issues)
    if (frame === null) {
      return
    }

    if (previousFrame !== null) {
      if (frame === previousFrame) {
        pushIssue(issues, `${keyPath}.frame`, `duplicate frame ${frame}`)
      } else if (frame < previousFrame) {
        pushIssue(
          issues,
          `${keyPath}.frame`,
          'expected frames in ascending order',
        )
      }
    }
    previousFrame = frame
  })
}

function validateCameraKey(
  value: unknown,
  path: string,
  endFrame: number | null,
  projection: CameraProjectionKind | null,
  issues: ValidationIssue[],
): number | null {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a camera pose key object')
    return null
  }

  let frame: number | null = null
  if (!isNonNegativeInteger(value.frame)) {
    pushIssue(issues, `${path}.frame`, 'expected a non-negative integer frame')
  } else {
    frame = value.frame
    if (endFrame !== null && frame > endFrame) {
      pushIssue(
        issues,
        `${path}.frame`,
        `frame ${frame} exceeds the clip end frame ${endFrame}`,
      )
    }
  }

  validatePosition(value.eye, `${path}.eye`, issues)
  validateRotation(value.rotation, `${path}.rotation`, issues)

  if (!isFiniteNumber(value.focus) || !(value.focus > 0)) {
    pushIssue(issues, `${path}.focus`, 'expected a finite positive focus distance')
  }

  const hasFov = value.fovDegrees !== undefined
  const hasOrtho = value.orthoHeight !== undefined
  if (hasFov) {
    if (
      !isFiniteNumber(value.fovDegrees)
      || value.fovDegrees <= 0
      || value.fovDegrees >= 180
    ) {
      pushIssue(
        issues,
        `${path}.fovDegrees`,
        'expected a finite number > 0 and < 180',
      )
    }
  }
  if (hasOrtho) {
    if (!isFiniteNumber(value.orthoHeight) || value.orthoHeight <= 0) {
      pushIssue(
        issues,
        `${path}.orthoHeight`,
        'expected a finite number > 0',
      )
    }
  }
  if (projection === 'perspective') {
    if (hasOrtho) {
      pushIssue(
        issues,
        `${path}.orthoHeight`,
        'orthoHeight is incompatible with perspective projection',
      )
    }
    if (!hasFov) {
      pushIssue(
        issues,
        `${path}.fovDegrees`,
        'expected a fovDegrees lens for perspective projection',
      )
    }
  } else if (projection === 'orthographic') {
    if (hasFov) {
      pushIssue(
        issues,
        `${path}.fovDegrees`,
        'fovDegrees is incompatible with orthographic projection',
      )
    }
    if (!hasOrtho) {
      pushIssue(
        issues,
        `${path}.orthoHeight`,
        'expected an orthoHeight lens for orthographic projection',
      )
    }
  }

  if (value.shift !== undefined) {
    const shift = value.shift
    if (
      !isRecord(shift)
      || !isFiniteNumber(shift.x)
      || !isFiniteNumber(shift.y)
      || Object.keys(shift).some((key) => key !== 'x' && key !== 'y')
    ) {
      pushIssue(
        issues,
        `${path}.shift`,
        'expected a finite { x, y } normalized shift',
      )
    }
  }

  if (value.hold !== undefined) {
    if (!isFiniteNumber(value.hold) || value.hold < 0) {
      pushIssue(
        issues,
        `${path}.hold`,
        'expected a finite non-negative hold length',
      )
    }
  }

  if (
    value.easing !== undefined
    && value.easing !== 'linear'
    && value.easing !== 'eased'
  ) {
    pushIssue(
      issues,
      `${path}.easing`,
      "expected 'linear' or 'eased'",
    )
  }

  return frame
}

function validateCameraTrack(
  value: unknown,
  path: string,
  endFrame: number | null,
  cameraById: ReadonlyMap<string, CameraProjectionKind>,
  trackCameraIds: Set<string>,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a camera track object')
    return
  }

  let projection: CameraProjectionKind | null = null
  if (!isNonEmptyString(value.cameraId)) {
    pushIssue(issues, `${path}.cameraId`, 'expected a non-empty camera id')
  } else {
    const known = cameraById.get(value.cameraId)
    if (known === undefined) {
      pushIssue(
        issues,
        `${path}.cameraId`,
        `references unknown camera "${value.cameraId}"`,
      )
    } else {
      projection = known
    }
    if (trackCameraIds.has(value.cameraId)) {
      pushIssue(
        issues,
        `${path}.cameraId`,
        `duplicate track for camera "${value.cameraId}"`,
      )
    }
    trackCameraIds.add(value.cameraId)
  }

  const keys = readArray(value.keys, `${path}.keys`, issues)
  if (keys.length === 0) {
    pushIssue(issues, `${path}.keys`, 'expected at least one camera pose key')
  }

  let previousFrame: number | null = null
  keys.forEach((key, index) => {
    const keyPath = `${path}.keys[${index}]`
    const frame = validateCameraKey(
      key,
      keyPath,
      endFrame,
      projection,
      issues,
    )
    if (frame === null) {
      return
    }

    if (previousFrame !== null) {
      if (frame === previousFrame) {
        pushIssue(issues, `${keyPath}.frame`, `duplicate frame ${frame}`)
      } else if (frame < previousFrame) {
        pushIssue(
          issues,
          `${keyPath}.frame`,
          'expected frames in ascending order',
        )
      }
    }
    previousFrame = frame
  })
}

function validateCameraCuts(
  value: unknown,
  path: string,
  endFrame: number | null,
  cameraById: ReadonlyMap<string, CameraProjectionKind>,
  issues: ValidationIssue[],
): void {
  const cuts = readArray(value, path, issues)
  if (cuts.length === 0) {
    return
  }

  let previousFrame: number | null = null
  cuts.forEach((cut, index) => {
    const cutPath = `${path}[${index}]`
    if (!isRecord(cut)) {
      pushIssue(issues, cutPath, 'expected a camera cut object')
      return
    }

    let frame: number | null = null
    if (!isNonNegativeInteger(cut.frame)) {
      pushIssue(
        issues,
        `${cutPath}.frame`,
        'expected a non-negative integer frame',
      )
    } else {
      frame = cut.frame
      if (endFrame !== null && frame > endFrame) {
        pushIssue(
          issues,
          `${cutPath}.frame`,
          `frame ${frame} exceeds the clip end frame ${endFrame}`,
        )
      }
    }

    if (!isNonEmptyString(cut.cameraId)) {
      pushIssue(issues, `${cutPath}.cameraId`, 'expected a non-empty camera id')
    } else if (!cameraById.has(cut.cameraId)) {
      pushIssue(
        issues,
        `${cutPath}.cameraId`,
        `references unknown camera "${cut.cameraId}"`,
      )
    }

    if (frame === null) {
      return
    }
    if (index === 0 && frame !== 0) {
      pushIssue(
        issues,
        `${cutPath}.frame`,
        'first camera cut must be at frame 0',
      )
    }
    if (previousFrame !== null) {
      if (frame === previousFrame) {
        pushIssue(
          issues,
          `${cutPath}.frame`,
          `duplicate camera cut frame ${frame}`,
        )
      } else if (frame < previousFrame) {
        pushIssue(
          issues,
          `${cutPath}.frame`,
          'expected camera cuts in ascending frame order',
        )
      }
    }
    previousFrame = frame
  })
}

function validateClip(
  value: unknown,
  path: string,
  nodeIds: ReadonlySet<string>,
  cameraById: ReadonlyMap<string, CameraProjectionKind>,
  clipIds: Set<string>,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a clip object')
    return
  }

  if (!isNonEmptyString(value.id)) {
    pushIssue(issues, `${path}.id`, 'expected a non-empty string id')
  } else {
    if (clipIds.has(value.id)) {
      pushIssue(issues, `${path}.id`, `duplicate clip id "${value.id}"`)
    }
    clipIds.add(value.id)
  }

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, `${path}.name`, 'expected a non-empty clip name')
  }

  const endFrame = isPositiveInteger(value.endFrame) ? value.endFrame : null
  if (endFrame === null) {
    pushIssue(
      issues,
      `${path}.endFrame`,
      'expected a positive integer end frame',
    )
  }

  if (typeof value.loop !== 'boolean') {
    pushIssue(issues, `${path}.loop`, 'expected a boolean loop preference')
  }

  const tracks = readArray(value.tracks, `${path}.tracks`, issues)
  const trackNodeIds = new Set<string>()
  tracks.forEach((track, index) => {
    validateTrack(
      track,
      `${path}.tracks[${index}]`,
      endFrame,
      nodeIds,
      trackNodeIds,
      issues,
    )
  })

  if (value.cameraTracks !== undefined) {
    const cameraTracks = readArray(
      value.cameraTracks,
      `${path}.cameraTracks`,
      issues,
    )
    const trackCameraIds = new Set<string>()
    cameraTracks.forEach((track, index) => {
      validateCameraTrack(
        track,
        `${path}.cameraTracks[${index}]`,
        endFrame,
        cameraById,
        trackCameraIds,
        issues,
      )
    })
  }

  if (value.markers !== undefined) {
    const ids = new Set<string>()
    readArray(value.markers, `${path}.markers`, issues).forEach((m, i) => {
      if (!isRecord(m) || !isNonEmptyString(m.id) || ids.has(m.id) ||
          !isNonEmptyString(m.name) || !isNonNegativeInteger(m.frame) ||
          endFrame === null || m.frame > endFrame) {
        pushIssue(issues, `${path}.markers[${i}]`, 'expected a unique marker id, name and frame within clip')
        return
      }
      ids.add(m.id)
    })
  }
  if (value.cameraCuts !== undefined) {
    validateCameraCuts(
      value.cameraCuts,
      `${path}.cameraCuts`,
      endFrame,
      cameraById,
      issues,
    )
  }
}

function cameraProjectionMap(
  cameras: readonly unknown[],
): Map<string, CameraProjectionKind> {
  const result = new Map<string, CameraProjectionKind>()
  for (const camera of cameras) {
    if (!isRecord(camera)) {
      continue
    }
    if (typeof camera.id === 'string' && camera.id.length > 0) {
      result.set(camera.id, cameraProjectionFor(camera))
    }
  }
  return result
}

/**
 * Validate a clip list against the project's existing node ids and optional
 * named camera records. Paths start at `clips` so they can be surfaced
 * directly as document or manifest issues. Camera ids are validated in their
 * own namespace, separate from node ids.
 */
export function validateAnimationClips(
  value: unknown,
  nodeIds: ReadonlySet<string>,
  path = 'clips',
  cameras: readonly unknown[] = [],
  textures: readonly unknown[] = [],
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const clips = readArray(value, path, issues)
  const clipIds = new Set<string>()
  const cameraById = cameraProjectionMap(cameras)
  const pages = new Map<string, unknown>()
  for (const page of textures) {
    if (isRecord(page) && isNonEmptyString(page.id)) pages.set(page.id, page)
  }

  clips.forEach((clip, index) => {
    if (isRecord(clip) && clip.textureKeys !== undefined) {
      const lane = `${path}[${index}].textureKeys`
      const seen = new Set<string>()
      readArray(clip.textureKeys, lane, issues).forEach((key, i) => {
        if (!isRecord(key) || !isNonEmptyString(key.textureId) || !isNonNegativeInteger(key.frame) ||
          !isPositiveInteger(clip.endFrame) || key.frame > clip.endFrame ||
          (key.variantId !== null && !isNonEmptyString(key.variantId))) {
          pushIssue(issues, `${lane}[${i}]`, 'invalid texture key')
          return
        }
        const id = JSON.stringify([key.textureId, key.frame])
        const page = pages.get(key.textureId)
        const source = key.variantId === null ? page : pages.get(key.variantId)
        if (seen.has(id) || !isRecord(page) || !isRecord(source) ||
          page.width !== source.width || page.height !== source.height) {
          pushIssue(issues, `${lane}[${i}]`, 'expected unique frame and matching texture pages')
        }
        seen.add(id)
      })
    }
    validateClip(
      clip,
      `${path}[${index}]`,
      nodeIds,
      cameraById,
      clipIds,
      issues,
    )
  })

  return issues
}

/** Clone clips into plain JSON-safe records without sharing key arrays. */
export function cloneAnimationClips(
  clips: readonly AnimationClip[],
): AnimationClip[] {
  return clips.map((clip) => ({
    id: clip.id,
    name: clip.name,
    endFrame: clip.endFrame,
    loop: clip.loop,
    tracks: clip.tracks.map((track) => ({
      nodeId: track.nodeId,
      keys: track.keys.map((key) => ({
        frame: key.frame,
        position: { ...key.position },
        rotation: { ...key.rotation },
        ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
      })),
    })),
    ...(clip.textureKeys?.length ? {
      textureKeys: clip.textureKeys.map(({ textureId, frame, variantId }) => ({ textureId, frame, variantId })),
    } : {}),
    ...(clip.markers?.length ? {
      markers: clip.markers.map(({ id, name, frame }) => ({ id, name, frame })),
    } : {}),
    ...(clip.cameraTracks === undefined
      ? {}
      : {
          cameraTracks: clip.cameraTracks.map((track) => ({
            cameraId: track.cameraId,
            keys: track.keys.map((key) => ({
              frame: key.frame,
              eye: { ...key.eye },
              rotation: { ...key.rotation },
              focus: key.focus,
              ...(key.fovDegrees === undefined
                ? {}
                : { fovDegrees: key.fovDegrees }),
              ...(key.orthoHeight === undefined
                ? {}
                : { orthoHeight: key.orthoHeight }),
              ...(key.shift === undefined
                ? {}
                : { shift: { x: key.shift.x, y: key.shift.y } }),
              ...(key.hold === undefined ? {} : { hold: key.hold }),
              ...(key.easing === undefined ? {} : { easing: key.easing }),
            })),
          })),
        }),
    ...((clip.cameraCuts?.length ?? 0) === 0
      ? {}
      : {
          cameraCuts: clip.cameraCuts!.map((cut): CameraCut => ({
            frame: cut.frame,
            cameraId: cut.cameraId,
          })),
        }),
  }))
}
