/**
 * Validation for editable animation clips.
 *
 * The same rules apply to a live project document and to clip records read
 * from an archive: clip ids are unique, every track targets an existing node,
 * frames are sorted distinct integers inside the clip, positions are finite and
 * rotations are finite, nonzero unit quaternions. An empty clip list and a
 * clip with no tracks are both valid.
 */

import type { AnimationClip } from './animationTypes'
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

function validateClip(
  value: unknown,
  path: string,
  nodeIds: ReadonlySet<string>,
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
}

/**
 * Validate a clip list against the project's existing node ids. Paths start at
 * `clips` so they can be surfaced directly as document or manifest issues.
 */
export function validateAnimationClips(
  value: unknown,
  nodeIds: ReadonlySet<string>,
  path = 'clips',
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const clips = readArray(value, path, issues)
  const clipIds = new Set<string>()

  clips.forEach((clip, index) => {
    validateClip(clip, `${path}[${index}]`, nodeIds, clipIds, issues)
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
  }))
}
