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
  SUPPORTED_CLIP_FPS,
  type AnimationClip,
  type CameraCut,
  type CameraProjectionKind,
} from './animationTypes'
import {
  PROJECT_PROPERTY_TARGET_ID,
  clonePropertyTracks,
  propertyDescriptorFor,
  propertyValueProblem,
  type PropertyRegistry,
} from './propertyLanes'
import {
  MAX_ANIMATION_LAYERS_PER_CLIP,
  cloneAnimationLayers,
} from './animationLayers'
import {
  MAX_NESTED_INSTANCES_PER_CLIP,
  MAX_NESTED_REPEAT_COUNT,
  cloneNestedInstances,
} from './nestedClips'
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
  const shotIds = new Set<string>()
  cuts.forEach((cut, index) => {
    const cutPath = `${path}[${index}]`
    if (!isRecord(cut)) {
      pushIssue(issues, cutPath, 'expected a camera cut object')
      return
    }

    // M05 shot metadata: persistent cut ids are unique within the lane
    // (repeated cameras still take distinct ids); names/groups are
    // non-blank bounded text when present. All fields stay optional so
    // legacy cuts validate unchanged.
    if (cut.id !== undefined) {
      if (!isNonEmptyString(cut.id)) {
        pushIssue(issues, `${cutPath}.id`, 'expected a non-empty shot id')
      } else if (shotIds.has(cut.id)) {
        pushIssue(issues, `${cutPath}.id`, `duplicate shot id "${cut.id}"`)
      } else {
        shotIds.add(cut.id)
      }
    }
    if (cut.name !== undefined && !isNonEmptyString(cut.name)) {
      pushIssue(issues, `${cutPath}.name`, 'expected a non-empty shot name')
    }
    if (cut.groupId !== undefined && !isNonEmptyString(cut.groupId)) {
      pushIssue(issues, `${cutPath}.groupId`, 'expected a non-empty shot group id')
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

function validatePropertyTracks(
  value: unknown,
  path: string,
  endFrame: number | null,
  nodeIds: ReadonlySet<string>,
  materialIds: ReadonlySet<string> | undefined,
  issues: ValidationIssue[],
  registry?: PropertyRegistry,
): void {
  const tracks = readArray(value, path, issues)
  const identities = new Set<string>()
  tracks.forEach((track, index) => {
    const trackPath = `${path}[${index}]`
    if (!isRecord(track)) {
      pushIssue(issues, trackPath, 'expected a property track object')
      return
    }

    const targetKind = isNonEmptyString(track.targetKind)
      ? track.targetKind
      : null
    const targetId = isNonEmptyString(track.targetId) ? track.targetId : null
    const property = isNonEmptyString(track.property) ? track.property : null
    const targetKindOk = targetKind !== null
    const targetIdOk = targetId !== null
    const propertyOk = property !== null
    if (!targetKindOk) {
      pushIssue(issues, `${trackPath}.targetKind`, 'expected a non-empty target kind')
    }
    if (!targetIdOk) {
      pushIssue(issues, `${trackPath}.targetId`, 'expected a non-empty target id')
    }
    if (!propertyOk) {
      pushIssue(issues, `${trackPath}.property`, 'expected a non-empty property name')
    }

    const descriptor =
      targetKindOk && propertyOk
        ? propertyDescriptorFor(targetKind, property, registry)
        : undefined
    if (targetKindOk && propertyOk && descriptor === undefined) {
      pushIssue(
        issues,
        `${trackPath}.property`,
        `unregistered property "${property}" for target kind "${targetKind}"`,
      )
    }

    if (descriptor !== undefined && targetIdOk) {
      if (descriptor.singleton) {
        if (targetId !== PROJECT_PROPERTY_TARGET_ID) {
          pushIssue(
            issues,
            `${trackPath}.targetId`,
            `singleton ${targetKind} property tracks must target "${PROJECT_PROPERTY_TARGET_ID}"`,
          )
        }
      } else if (targetKind === 'node') {
        if (!nodeIds.has(targetId)) {
          pushIssue(
            issues,
            `${trackPath}.targetId`,
            `references unknown node "${targetId}"`,
          )
        }
      } else if (targetKind === 'material' && materialIds !== undefined) {
        if (!materialIds.has(targetId)) {
          pushIssue(
            issues,
            `${trackPath}.targetId`,
            `references unknown material "${targetId}"`,
          )
        }
      }
    }

    if (targetKindOk && targetIdOk && propertyOk) {
      const identity = JSON.stringify([
        track.targetKind,
        track.targetId,
        track.property,
      ])
      if (identities.has(identity)) {
        pushIssue(
          issues,
          trackPath,
          `duplicate property track for ${track.targetKind} target "${track.targetId}" property "${track.property}"`,
        )
      }
      identities.add(identity)
    }

    const keys = readArray(track.keys, `${trackPath}.keys`, issues)
    if (keys.length === 0) {
      pushIssue(issues, `${trackPath}.keys`, 'expected at least one property key')
    }

    let previousFrame: number | null = null
    keys.forEach((key, keyIndex) => {
      const keyPath = `${trackPath}.keys[${keyIndex}]`
      if (!isRecord(key)) {
        pushIssue(issues, keyPath, 'expected a property key object')
        return
      }

      let frame: number | null = null
      if (!isNonNegativeInteger(key.frame)) {
        pushIssue(issues, `${keyPath}.frame`, 'expected a non-negative integer frame')
      } else {
        frame = key.frame
        if (endFrame !== null && frame > endFrame) {
          pushIssue(
            issues,
            `${keyPath}.frame`,
            `frame ${frame} exceeds the clip end frame ${endFrame}`,
          )
        }
      }

      if (descriptor !== undefined) {
        const problem = propertyValueProblem(descriptor, key.value)
        if (problem !== null) {
          pushIssue(issues, `${keyPath}.value`, problem)
        }
        if (key.easing !== undefined) {
          if (key.easing !== 'linear' && key.easing !== 'eased') {
            pushIssue(issues, `${keyPath}.easing`, "expected 'linear' or 'eased'")
          } else if (descriptor.interpolation === 'stepped') {
            pushIssue(
              issues,
              `${keyPath}.easing`,
              'easing is incompatible with a stepped property lane',
            )
          }
        }
      }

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
  })
}

function validateAnimationCurveHandle(
  value: unknown,
  path: string,
  descriptor: { readonly min?: number; readonly max?: number },
  issues: ValidationIssue[],
): number | null {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a curve handle object')
    return null
  }
  let frame: number | null = null
  if (!isFiniteNumber(value.frame)) {
    pushIssue(issues, `${path}.frame`, 'expected a finite handle frame')
  } else {
    frame = value.frame
  }
  if (!isFiniteNumber(value.value)) {
    pushIssue(issues, `${path}.value`, 'expected a finite handle value')
  } else if (
    (descriptor.min !== undefined && value.value < descriptor.min) ||
    (descriptor.max !== undefined && value.value > descriptor.max)
  ) {
    pushIssue(
      issues,
      `${path}.value`,
      `handle value ${value.value} is outside the lane domain [${descriptor.min ?? '-inf'}, ${descriptor.max ?? 'inf'}]`,
    )
  }
  return frame
}

function validateAnimationLayers(
  value: unknown,
  path: string,
  endFrame: number | null,
  nodeIds: ReadonlySet<string>,
  materialIds: ReadonlySet<string> | undefined,
  issues: ValidationIssue[],
  registry?: PropertyRegistry,
): void {
  const layers = readArray(value, path, issues)
  if (layers.length > MAX_ANIMATION_LAYERS_PER_CLIP) {
    pushIssue(
      issues,
      path,
      `expected at most ${MAX_ANIMATION_LAYERS_PER_CLIP} animation layers, received ${layers.length}`,
    )
  }
  const layerIds = new Set<string>()
  // Exclusive stepped ownership across layers (M06): continuous channels
  // compose in document order, but a stepped channel may be owned by at
  // most one layer because discrete values cannot be stacked. The base
  // tracks are the composition substrate and are never counted here.
  const steppedChannelOwners = new Map<string, string>()
  const claimSteppedChannel = (
    channel: string,
    layerId: string,
    channelPath: string,
  ): void => {
    const owner = steppedChannelOwners.get(channel)
    if (owner !== undefined && owner !== layerId) {
      pushIssue(
        issues,
        channelPath,
        `stepped channel "${channel}" is already owned by animation layer "${owner}"; stepped ownership is exclusive`,
      )
    } else {
      steppedChannelOwners.set(channel, layerId)
    }
  }

  layers.forEach((layer, layerIndex) => {
    const layerPath = `${path}[${layerIndex}]`
    if (!isRecord(layer)) {
      pushIssue(issues, layerPath, 'expected an animation layer object')
      return
    }
    let layerId = ''
    if (!isNonEmptyString(layer.id)) {
      pushIssue(issues, `${layerPath}.id`, 'expected a non-empty layer id')
    } else {
      layerId = layer.id
      if (layerIds.has(layerId)) {
        pushIssue(issues, `${layerPath}.id`, `duplicate animation layer id "${layerId}"`)
      }
      layerIds.add(layerId)
    }
    if (!isNonEmptyString(layer.name)) {
      pushIssue(issues, `${layerPath}.name`, 'expected a non-empty layer name')
    }
    const mode = layer.mode === 'override' || layer.mode === 'additive' ? layer.mode : null
    if (mode === null) {
      pushIssue(issues, `${layerPath}.mode`, "expected 'override' or 'additive'")
    }
    if (
      !isFiniteNumber(layer.weight) ||
      (layer.weight as number) < 0 ||
      (layer.weight as number) > 1
    ) {
      pushIssue(issues, `${layerPath}.weight`, 'expected a finite layer weight in [0, 1]')
    }
    if (layer.muted !== undefined && typeof layer.muted !== 'boolean') {
      pushIssue(issues, `${layerPath}.muted`, 'expected a boolean muted flag')
    }

    if (layer.tracks !== undefined) {
      const tracks = readArray(layer.tracks, `${layerPath}.tracks`, issues)
      const trackNodeIds = new Set<string>()
      tracks.forEach((track, trackIndex) => {
        const trackPath = `${layerPath}.tracks[${trackIndex}]`
        if (!isRecord(track)) {
          pushIssue(issues, trackPath, 'expected a layer pose track object')
          return
        }
        if (!isNonEmptyString(track.nodeId)) {
          pushIssue(issues, `${trackPath}.nodeId`, 'expected a non-empty node id')
        } else {
          if (!nodeIds.has(track.nodeId)) {
            pushIssue(
              issues,
              `${trackPath}.nodeId`,
              `references unknown node "${track.nodeId}"`,
            )
          }
          if (trackNodeIds.has(track.nodeId)) {
            pushIssue(
              issues,
              `${trackPath}.nodeId`,
              `duplicate layer track for node "${track.nodeId}"`,
            )
          }
          trackNodeIds.add(track.nodeId)
        }
        if (track.referencePose !== undefined) {
          const refPath = `${trackPath}.referencePose`
          if (mode === 'override') {
            pushIssue(
              issues,
              refPath,
              'referencePose only applies to additive animation layers',
            )
          }
          if (!isRecord(track.referencePose)) {
            pushIssue(issues, refPath, 'expected a reference pose object')
          } else {
            validatePosition(track.referencePose.position, `${refPath}.position`, issues)
            validateRotation(track.referencePose.rotation, `${refPath}.rotation`, issues)
            if (track.referencePose.scale !== undefined) {
              validatePosition(track.referencePose.scale, `${refPath}.scale`, issues)
              const scale = track.referencePose.scale as Record<string, unknown>
              for (const axis of ['x', 'y', 'z'] as const) {
                if (
                  isFiniteNumber(scale[axis]) &&
                  !(scale[axis] as number > 0)
                ) {
                  pushIssue(
                    issues,
                    `${refPath}.scale.${axis}`,
                    'reference scale must be positive on every axis (singular references cannot define scale ratios)',
                  )
                }
              }
            }
          }
        }
        const keys = readArray(track.keys, `${trackPath}.keys`, issues)
        if (keys.length === 0) {
          pushIssue(issues, `${trackPath}.keys`, 'expected at least one pose key')
        }
        let previousFrame: number | null = null
        keys.forEach((key, keyIndex) => {
          const frame = validateKey(key, `${trackPath}.keys[${keyIndex}]`, endFrame, issues)
          if (isRecord(key) && isRecord(key.scale)) {
            for (const axis of ['x', 'y', 'z'] as const) {
              const component = (key.scale as Record<string, unknown>)[axis]
              if (mode === 'additive' && isFiniteNumber(component) && !(component > 0)) {
                pushIssue(
                  issues,
                  `${trackPath}.keys[${keyIndex}].scale.${axis}`,
                  'additive layer scale must be positive on every axis (scale ratios are positive only)',
                )
              }
            }
          }
          if (frame === null) return
          if (previousFrame !== null) {
            if (frame === previousFrame) {
              pushIssue(issues, `${trackPath}.keys[${keyIndex}].frame`, `duplicate frame ${frame}`)
            } else if (frame < previousFrame) {
              pushIssue(
                issues,
                `${trackPath}.keys[${keyIndex}].frame`,
                'expected frames in ascending order',
              )
            }
          }
          previousFrame = frame
        })
      })
    }

    if (layer.propertyTracks !== undefined) {
      const tracks = readArray(
        layer.propertyTracks,
        `${layerPath}.propertyTracks`,
        issues,
      )
      const identities = new Set<string>()
      tracks.forEach((track, trackIndex) => {
        const trackPath = `${layerPath}.propertyTracks[${trackIndex}]`
        if (!isRecord(track)) {
          pushIssue(issues, trackPath, 'expected a layer property track object')
          return
        }
        const targetKind = isNonEmptyString(track.targetKind) ? track.targetKind : null
        const targetId = isNonEmptyString(track.targetId) ? track.targetId : null
        const property = isNonEmptyString(track.property) ? track.property : null
        if (targetKind === null) {
          pushIssue(issues, `${trackPath}.targetKind`, 'expected a non-empty target kind')
        }
        if (targetId === null) {
          pushIssue(issues, `${trackPath}.targetId`, 'expected a non-empty target id')
        }
        if (property === null) {
          pushIssue(issues, `${trackPath}.property`, 'expected a non-empty property name')
        }
        const descriptor =
          targetKind !== null && property !== null
            ? propertyDescriptorFor(targetKind, property, registry)
            : undefined
        if (targetKind !== null && property !== null && descriptor === undefined) {
          pushIssue(
            issues,
            `${trackPath}.property`,
            `unregistered property "${property}" for target kind "${targetKind}"`,
          )
        }
        if (descriptor !== undefined && targetId !== null) {
          if (descriptor.singleton) {
            if (targetId !== PROJECT_PROPERTY_TARGET_ID) {
              pushIssue(
                issues,
                `${trackPath}.targetId`,
                `singleton ${targetKind} property tracks must target "${PROJECT_PROPERTY_TARGET_ID}"`,
              )
            }
          } else if (targetKind === 'node') {
            if (!nodeIds.has(targetId)) {
              pushIssue(
                issues,
                `${trackPath}.targetId`,
                `references unknown node "${targetId}"`,
              )
            }
          } else if (targetKind === 'material' && materialIds !== undefined) {
            if (!materialIds.has(targetId)) {
              pushIssue(
                issues,
                `${trackPath}.targetId`,
                `references unknown material "${targetId}"`,
              )
            }
          }
        }
        if (mode === 'additive' && descriptor?.interpolation === 'stepped') {
          pushIssue(
            issues,
            trackPath,
            'additive layers cannot write stepped (boolean/enum) property lanes; use stepped override ownership',
          )
        }
        if (targetKind !== null && targetId !== null && property !== null) {
          const identity = JSON.stringify([track.targetKind, track.targetId, track.property])
          if (identities.has(identity)) {
            pushIssue(
              issues,
              trackPath,
              `duplicate layer property track for ${track.targetKind} target "${track.targetId}" property "${track.property}"`,
            )
          }
          identities.add(identity)
          if (descriptor?.interpolation === 'stepped') {
            claimSteppedChannel(`property:${identity}`, layerId, trackPath)
          }
        }

        const keys = readArray(track.keys, `${trackPath}.keys`, issues)
        if (keys.length === 0) {
          pushIssue(issues, `${trackPath}.keys`, 'expected at least one property key')
        }
        const validFrames: (number | null)[] = []
        keys.forEach((key, keyIndex) => {
          validFrames.push(null)
          const keyPath = `${trackPath}.keys[${keyIndex}]`
          if (!isRecord(key)) {
            pushIssue(issues, keyPath, 'expected a layer property key object')
            return
          }
          let frame: number | null = null
          if (!isNonNegativeInteger(key.frame)) {
            pushIssue(issues, `${keyPath}.frame`, 'expected a non-negative integer frame')
          } else {
            frame = key.frame
            if (endFrame !== null && frame > endFrame) {
              pushIssue(
                issues,
                `${keyPath}.frame`,
                `frame ${frame} exceeds the clip end frame ${endFrame}`,
              )
            }
          }
          validFrames[keyIndex] = frame
          if (descriptor !== undefined) {
            const problem = propertyValueProblem(descriptor, key.value)
            if (problem !== null) {
              pushIssue(issues, `${keyPath}.value`, problem)
            }
            if (key.easing !== undefined) {
              const allowed = ['linear', 'eased', 'hold', 'cubic'] as const
              if (!(allowed as readonly string[]).includes(key.easing as string)) {
                pushIssue(issues, `${keyPath}.easing`, "expected 'linear', 'eased', 'hold' or 'cubic'")
              } else if (descriptor.interpolation === 'stepped') {
                pushIssue(
                  issues,
                  `${keyPath}.easing`,
                  'easing is incompatible with a stepped property lane',
                )
              } else if (
                descriptor.valueKind !== 'scalar' &&
                (key.easing === 'hold' || key.easing === 'cubic')
              ) {
                pushIssue(
                  issues,
                  `${keyPath}.easing`,
                  `'${key.easing}' interpolation requires a scalar lane`,
                )
              }
            }
            if (key.inHandle !== undefined || key.outHandle !== undefined) {
              if (descriptor.valueKind !== 'scalar') {
                pushIssue(
                  issues,
                  keyPath,
                  'curve handles require a scalar lane',
                )
              }
            }
          }
          if (key.inHandle !== undefined) {
            const handleFrame = validateAnimationCurveHandle(
              key.inHandle,
              `${keyPath}.inHandle`,
              descriptor ?? {},
              issues,
            )
            const previous = keys[keyIndex - 1]
            const previousFrame =
              isRecord(previous) && isNonNegativeInteger(previous.frame)
                ? (previous.frame as number)
                : null
            if (
              handleFrame !== null &&
              frame !== null &&
              (previousFrame === null ||
                !(handleFrame > previousFrame && handleFrame < frame))
            ) {
              pushIssue(
                issues,
                `${keyPath}.inHandle.frame`,
                'in-handle frame must lie strictly between the previous key frame and this key frame (monotone time)',
              )
            }
          }
          if (key.outHandle !== undefined) {
            const handleFrame = validateAnimationCurveHandle(
              key.outHandle,
              `${keyPath}.outHandle`,
              descriptor ?? {},
              issues,
            )
            const next = keys[keyIndex + 1]
            const nextFrame =
              isRecord(next) && isNonNegativeInteger(next.frame)
                ? (next.frame as number)
                : null
            if (
              handleFrame !== null &&
              frame !== null &&
              (nextFrame === null ||
                !(handleFrame > frame && handleFrame < nextFrame))
            ) {
              pushIssue(
                issues,
                `${keyPath}.outHandle.frame`,
                'out-handle frame must lie strictly between this key frame and the next key frame (monotone time)',
              )
            }
          }
        })
        let previousFrame: number | null = null
        validFrames.forEach((frame, keyIndex) => {
          if (frame === null) return
          if (previousFrame !== null) {
            if (frame === previousFrame) {
              pushIssue(issues, `${trackPath}.keys[${keyIndex}].frame`, `duplicate frame ${frame}`)
            } else if (frame < previousFrame) {
              pushIssue(
                issues,
                `${trackPath}.keys[${keyIndex}].frame`,
                'expected frames in ascending order',
              )
            }
          }
          previousFrame = frame
        })
      })
    }
  })
}

interface NestedSourceInfo {
  readonly endFrame: unknown
  readonly fps: unknown
}

function supportedFpsOrNull(value: unknown): number | null {
  return typeof value === 'number' &&
    (SUPPORTED_CLIP_FPS as readonly number[]).includes(value)
    ? value
    : null
}

/**
 * Nested source-clip instances (M07): structural archive validation.
 * Existence is checked against the FULL clip id set (forward references
 * allowed), trim windows against the source record when it is readable,
 * and the rational parent span against the parent end frame. Cycle,
 * depth/budget and channel-conflict refusal lives in the evaluator's
 * preflight (`planNestedExpansion`); archive validation adds a cycle
 * post-pass in {@link validateAnimationClips} so cyclic archives are
 * invalid documents, not just un-sampleable ones.
 */
function validateNestedInstances(
  value: unknown,
  path: string,
  endFrame: number | null,
  parentFps: unknown,
  allClipIds: ReadonlySet<string>,
  sourceInfoById: ReadonlyMap<string, NestedSourceInfo>,
  issues: ValidationIssue[],
): void {
  const instances = readArray(value, path, issues)
  if (instances.length > MAX_NESTED_INSTANCES_PER_CLIP) {
    pushIssue(
      issues,
      path,
      `expected at most ${MAX_NESTED_INSTANCES_PER_CLIP} nested instances, received ${instances.length}`,
    )
  }
  const parentFpsNumber = supportedFpsOrNull(parentFps) ?? 24
  const instanceIds = new Set<string>()
  instances.forEach((instance, index) => {
    const instancePath = `${path}[${index}]`
    if (!isRecord(instance)) {
      pushIssue(issues, instancePath, 'expected a nested clip instance object')
      return
    }
    if (!isNonEmptyString(instance.id)) {
      pushIssue(issues, `${instancePath}.id`, 'expected a non-empty instance id')
    } else if (instanceIds.has(instance.id)) {
      pushIssue(issues, `${instancePath}.id`, `duplicate nested instance id "${instance.id}"`)
    } else {
      instanceIds.add(instance.id)
    }
    const sourceId = isNonEmptyString(instance.sourceClipId) ? instance.sourceClipId : null
    if (sourceId === null) {
      pushIssue(issues, `${instancePath}.sourceClipId`, 'expected a non-empty source clip id')
    } else if (!allClipIds.has(sourceId)) {
      pushIssue(
        issues,
        `${instancePath}.sourceClipId`,
        `references unknown source clip "${sourceId}" (nested instances require an existing source clip)`,
      )
    }
    let startFrame: number | null = null
    if (!isNonNegativeInteger(instance.startFrame)) {
      pushIssue(issues, `${instancePath}.startFrame`, 'expected a non-negative integer start frame')
    } else {
      startFrame = instance.startFrame
      if (endFrame !== null && startFrame > endFrame) {
        pushIssue(issues, `${instancePath}.startFrame`, `start frame ${startFrame} exceeds the parent clip end frame ${endFrame}`)
      }
    }
    const trimIn =
      instance.trimInFrame === undefined
        ? 0
        : isNonNegativeInteger(instance.trimInFrame)
          ? instance.trimInFrame
          : null
    if (instance.trimInFrame !== undefined && trimIn === null) {
      pushIssue(issues, `${instancePath}.trimInFrame`, 'expected a non-negative integer trim-in frame')
    }
    const trimOutRaw = instance.trimOutFrame
    const trimOut =
      trimOutRaw === undefined
        ? null
        : isPositiveInteger(trimOutRaw)
          ? trimOutRaw
          : null
    if (trimOutRaw !== undefined && trimOut === null) {
      pushIssue(issues, `${instancePath}.trimOutFrame`, 'expected a positive integer trim-out frame')
    }
    if (trimIn !== null && trimOut !== null && trimIn >= trimOut) {
      pushIssue(issues, `${instancePath}.trimOutFrame`, `trim window [${trimIn}, ${trimOut}) must be non-empty (trimIn < trimOut)`)
    }
    let rateNumerator = 1
    let rateDenominator = 1
    let rateValid = true
    if (instance.rate !== undefined) {
      const rate = instance.rate
      if (
        !isRecord(rate) ||
        !isPositiveInteger(rate.numerator) ||
        !isPositiveInteger(rate.denominator)
      ) {
        pushIssue(issues, `${instancePath}.rate`, 'expected a positive rational rate { numerator, denominator } of safe integers')
        rateValid = false
      } else {
        rateNumerator = rate.numerator
        rateDenominator = rate.denominator
      }
    }
    let repeatCount = 1
    if (instance.repeatCount !== undefined) {
      if (
        !isPositiveInteger(instance.repeatCount) ||
        instance.repeatCount > MAX_NESTED_REPEAT_COUNT
      ) {
        pushIssue(issues, `${instancePath}.repeatCount`, `expected an integer repeat count in [1, ${MAX_NESTED_REPEAT_COUNT}]`)
      } else {
        repeatCount = instance.repeatCount
      }
    }
    if (instance.name !== undefined && !isNonEmptyString(instance.name)) {
      pushIssue(issues, `${instancePath}.name`, 'expected a non-empty instance name')
    }
    // Source-aware span check when the source record is readable.
    if (sourceId !== null && trimIn !== null && startFrame !== null && rateValid) {
      const info = sourceInfoById.get(sourceId)
      if (info !== undefined && isPositiveInteger(info.endFrame)) {
        const trimOutEffective = trimOut ?? info.endFrame
        if (trimOutEffective > info.endFrame) {
          pushIssue(
            issues,
            `${instancePath}.trimOutFrame`,
            `trim-out frame ${trimOutEffective} exceeds source clip "${sourceId}" end frame ${info.endFrame}`,
          )
        } else if (trimIn < trimOutEffective) {
          // Omitted source fps means the legacy default (24), exactly like
          // resolveClipFps — only an explicitly invalid fps skips the span
          // check (its own fps issue is reported by validateClip).
          const sourceFps =
            info.fps === undefined ? 24 : supportedFpsOrNull(info.fps)
          if (sourceFps !== null) {
            const span =
              (repeatCount * (trimOutEffective - trimIn) * parentFpsNumber * rateDenominator) /
              (sourceFps * rateNumerator)
            if (endFrame !== null && startFrame + span > endFrame + 1e-9) {
              pushIssue(
                issues,
                instancePath,
                `nested instance "${String(instance.id)}" (source "${sourceId}") spans parent frames [${startFrame}, ${startFrame + span}) beyond the parent end frame ${endFrame}; instances must lie inside their parent clip`,
              )
            }
          }
        }
      }
    }
  })
}

function validateClip(
  value: unknown,
  path: string,
  nodeIds: ReadonlySet<string>,
  cameraById: ReadonlyMap<string, CameraProjectionKind>,
  clipIds: Set<string>,
  issues: ValidationIssue[],
  materialIds?: ReadonlySet<string>,
  registry?: PropertyRegistry,
  allClipIds: ReadonlySet<string> = clipIds,
  sourceInfoById: ReadonlyMap<string, NestedSourceInfo> = new Map(),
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

  if (
    value.fps !== undefined &&
    !(SUPPORTED_CLIP_FPS as readonly number[]).includes(value.fps as number)
  ) {
    pushIssue(
      issues,
      `${path}.fps`,
      `expected a supported clip rate (${SUPPORTED_CLIP_FPS.join(', ')})`,
    )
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
  if (value.propertyTracks !== undefined) {
    validatePropertyTracks(
      value.propertyTracks,
      `${path}.propertyTracks`,
      endFrame,
      nodeIds,
      materialIds,
      issues,
      registry,
    )
  }
  if (value.layers !== undefined) {
    validateAnimationLayers(
      value.layers,
      `${path}.layers`,
      endFrame,
      nodeIds,
      materialIds,
      issues,
      registry,
    )
  }
  if (value.instances !== undefined) {
    validateNestedInstances(
      value.instances,
      `${path}.instances`,
      endFrame,
      value.fps,
      allClipIds,
      sourceInfoById,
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
  materials?: readonly unknown[],
  /**
   * Lane registry for property-track descriptors (R06 wiring,
   * lowpoly-modler-5pss.3.17). Omitted = the built-in registry
   * exactly as before; composed registries (fog/cinematic/light
   * extensions) are supplied by consumers that resolve those lanes.
   */
  registry?: PropertyRegistry,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const clips = readArray(value, path, issues)
  const clipIds = new Set<string>()
  const cameraById = cameraProjectionMap(cameras)
  // Undefined means the caller cannot attest material ids (older call
  // sites); material-lane existence is then checked at resolve time.
  const materialIds =
    materials === undefined
      ? undefined
      : new Set(
          materials.flatMap((material) =>
            isRecord(material) && isNonEmptyString(material.id)
              ? [material.id]
              : [],
          ),
        )
  const pages = new Map<string, unknown>()
  for (const page of textures) {
    if (isRecord(page) && isNonEmptyString(page.id)) pages.set(page.id, page)
  }
  // Nested instances (M07) may reference clips later in the list: pre-scan
  // the full id set (and readable source endFrame/fps) before validating.
  const allClipIds = new Set<string>()
  const sourceInfoById = new Map<string, NestedSourceInfo>()
  for (const clip of clips) {
    if (isRecord(clip) && isNonEmptyString(clip.id)) {
      allClipIds.add(clip.id)
      if (!sourceInfoById.has(clip.id)) {
        sourceInfoById.set(clip.id, { endFrame: clip.endFrame, fps: clip.fps })
      }
    }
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
      materialIds,
      registry,
      allClipIds,
      sourceInfoById,
    )
  })

  // Nested cycle post-pass (M07): DFS colours over clip-id -> source edges.
  // Diamond reuse (a source reached twice without re-entering the current
  // path) is not a cycle. Each back edge is reported once at its instance.
  const edgesByClipId = new Map<string, { instanceIndex: number; sourceClipId: string }[]>()
  clips.forEach((clip) => {
    if (!isRecord(clip) || !isNonEmptyString(clip.id) || !Array.isArray(clip.instances)) return
    const edges: { instanceIndex: number; sourceClipId: string }[] = []
    clip.instances.forEach((instance, instanceIndex) => {
      if (isRecord(instance) && isNonEmptyString(instance.sourceClipId)) {
        edges.push({ instanceIndex, sourceClipId: instance.sourceClipId })
      }
    })
    edgesByClipId.set(clip.id, edges)
  })
  const visitState = new Map<string, 'visiting' | 'done'>()
  const visitChain: string[] = []
  const visitForCycle = (clipId: string): void => {
    visitState.set(clipId, 'visiting')
    visitChain.push(clipId)
    for (const edge of edgesByClipId.get(clipId) ?? []) {
      const target = edge.sourceClipId
      if (!edgesByClipId.has(target) && !allClipIds.has(target)) continue
      if (visitState.get(target) === 'visiting') {
        const cycleStart = Math.max(0, visitChain.indexOf(target))
        const cycle = [...visitChain.slice(cycleStart), target]
        const clipIndex = clips.findIndex(
          (clip) => isRecord(clip) && clip.id === clipId,
        )
        pushIssue(
          issues,
          `${path}[${clipIndex}].instances[${edge.instanceIndex}].sourceClipId`,
          `nested clip cycle detected: ${cycle.join(' -> ')} (instance on clip "${clipId}" would re-enter "${target}")`,
        )
      } else if (visitState.get(target) === undefined) {
        visitForCycle(target)
      }
    }
    visitChain.pop()
    visitState.set(clipId, 'done')
  }
  for (const clipId of edgesByClipId.keys()) {
    if (visitState.get(clipId) === undefined) visitForCycle(clipId)
  }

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
    ...(clip.fps === undefined ? {} : { fps: clip.fps }),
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
            // M05 shot metadata rides the cut; legacy cuts simply omit it.
            ...(cut.id === undefined ? {} : { id: cut.id }),
            ...(cut.name === undefined ? {} : { name: cut.name }),
            ...(cut.groupId === undefined ? {} : { groupId: cut.groupId }),
          })),
        }),
    ...((clip.propertyTracks?.length ?? 0) === 0
      ? {}
      : { propertyTracks: clonePropertyTracks(clip.propertyTracks!) }),
    // M06 layers ride the clip record; legacy clips omit the field entirely.
    ...((clip.layers?.length ?? 0) === 0
      ? {}
      : { layers: cloneAnimationLayers(clip.layers!) }),
    // M07 nested instances ride the clip record (deep-copied, sources stay
    // shared by id); legacy clips omit the field entirely.
    ...((clip.instances?.length ?? 0) === 0
      ? {}
      : { instances: cloneNestedInstances(clip.instances!) }),
  }))
}
