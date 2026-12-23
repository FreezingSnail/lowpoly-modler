/**
 * X17 usability trial: common motion presets on one selected node target.
 *
 * Pure planning/edit layer over existing primitives, modelled on the camera
 * motion presets (`cameraMotionPresets.ts`) and the X15 pose clipboard:
 * - the base pose is the *resolved sampled* pose at the start frame
 *   (`resolveClipTracks` + `sampleClipPose`), falling back to the node rest
 *   pose when the target has no track yet — exactly what the author sees;
 * - generation writes ordinary `PoseKey`s through `setKey`/`deleteKey`, so
 *   one `session.apply` is one undo step and the result stays editable as
 *   normal timeline keys;
 * - existing target keys inside the generated range are a collision: apply
 *   refuses by default and only replaces them (deleting in-range keys,
 *   writing generated ones) with explicit `confirmReplace: true`. Keys
 *   outside the range and every other track stay byte-identical;
 * - Auto Key is never consulted: a preset writes its keys directly whatever
 *   the Auto Key switch says (disclosed in UI/status copy by callers).
 *
 * Sampling rules (disclosed in every plan):
 * - spin: total `strength` degrees about the chosen local axis, split into
 *   segments of at most 45° *and* at most 8 frames each, so the sampler's
 *   shortest-path slerp retains the intended direction through full turns;
 * - bob / swing: one sine cycle over the duration (positions/rotations ease
 *   out and return to the base pose at the end), keyed at least every
 *   4 frames and at least 8 segments;
 * - shake: seeded deterministic offsets (mulberry32 over `seed`) keyed at
 *   least every 2 frames, forced to the base pose at both ends.
 *
 * Repeat modes:
 * - `once`: the range is `[start, start + duration]` and must fit the clip;
 * - `loop-fill`: whole cycles of `duration` repeat from `start` until the
 *   clip end (a trailing partial cycle is dropped, never truncated into a
 *   seam jump). Spin loop-fill additionally requires `strength` to be a
 *   non-zero multiple of 360° so each cycle seam returns to the start
 *   orientation; bob/swing/shake cycles end at the base pose by construction.
 *
 * Idle (combined bob+swing) is deferred: it needs no new machinery but is
 * not shipped in this trial.
 */
import type { PoseKey } from './animationTypes'
import {
  localPosesEqual,
  normalizeQuaternion,
  resolveClipTracks,
  restPoseForNode,
  sampleClipPose,
  type LocalPose,
} from './animationPose'
import type { ProjectDocument, Quaternion, Vec3 } from './document'
import type { DocumentEdit } from './session'
import { deleteKey, setKey } from './animationEdits'

export const MOTION_PRESET_KINDS = ['spin', 'bob', 'swing', 'shake'] as const
export type MotionPresetKind = (typeof MOTION_PRESET_KINDS)[number]
export type MotionPresetAxis = 'x' | 'y' | 'z'
export type MotionPresetRepeat = 'once' | 'loop-fill'

/** Spin keys are at most this many degrees apart, retaining direction. */
export const MOTION_PRESET_MAX_SPIN_STEP_DEGREES = 45
export const MOTION_PRESET_MAX_SPIN_FRAME_STEP = 8
export const MAX_MOTION_PRESET_KEYS = 256
/** Bob/shake amplitude bound in metres (scene-scale sanity cap). */
export const MAX_MOTION_PRESET_AMPLITUDE = 100

export type MotionPresetClipLoop = 'preserved' | 'opened' | 'already-open' | 'not-at-end'

export interface MotionPresetRequest {
  kind: MotionPresetKind
  /** Integer start frame (usually the current frame). */
  startFrame: number
  /** Integer length of one motion cycle in frames (>= 1; per-kind minima apply). */
  durationFrames: number
  axis: MotionPresetAxis
  /**
   * spin: total signed degrees (non-zero, |.| <= 2880);
   * bob/shake: amplitude in metres along `axis` (0 < . <= 100);
   * swing: peak degrees (> 0, <= 180).
   */
  strength: number
  repeat: MotionPresetRepeat
  /** Deterministic shake seed (default 17). */
  seed?: number
}

export interface MotionPresetPlan {
  clipId: string
  nodeId: string
  kind: MotionPresetKind
  axis: MotionPresetAxis
  repeat: MotionPresetRepeat
  rangeStart: number
  rangeEnd: number
  cycles: number
  durationFrames: number
  strength: number
  seed: number
  basePose: LocalPose
  keys: readonly PoseKey[]
  keyFrames: readonly number[]
  /**
   * Existing key frames on the target track inside [rangeStart, rangeEnd]
   * that applying would change. A key already effectively equal to the
   * generated key at its frame (e.g. the base-pose key at range start) is
   * not a collision — writing it is a `setKey` no-op, which is also what
   * makes re-applying a matching preset report no new history.
   */
  collisions: readonly number[]
  requiresConfirmation: boolean
  /** Human-readable sampling rule actually used (for UI disclosure). */
  samplingRule: string
  /** True when the generated range ends at its first generated pose (per-cycle seam). */
  cycleSeamClosed: boolean
  /**
   * Compatibility alias: cycle seam closed AND the clip-loop wrap (end → 0)
   * is not opened by this preset. Prefer `cycleSeamClosed`/`clipLoopClosed`.
   */
  seamClosed: boolean
  /**
   * Effect on the clip-loop seam (frame `endFrame` wrapping to frame 0, no
   * interpolation across the wrap), predicted for the target node assuming
   * the preset is applied (with overwrite when collisions require it):
   * - `not-at-end`: an authored key after the generated range still
   *   determines the clip-end pose, so the preset cannot affect the wrap
   *   (null below). Also simulated when no authored key follows the range,
   *   because the resolver holds the last generated pose to the clip end;
   * - `preserved`: sampled frame-0 and end poses still match after apply;
   * - `opened`: they matched before and no longer match after;
   * - `already-open`: they did not match before and still do not.
   */
  clipLoop: MotionPresetClipLoop
  /** Post-apply clip-loop closure for the target; null only for `not-at-end`. */
  clipLoopClosed: boolean | null
  /** Largest rotation step between consecutive generated keys, degrees. */
  maxRotationStepDegrees: number
  /**
   * Key staged for preview: the generated key with maximum deviation from
   * the base pose (rotation angle from base first, position distance as
   * tie-break), so the preview is visibly displaced for every kind —
   * including bob/swing (midpoint of a sine cycle is the base pose) and
   * even-cycle loop-fill spin (midpoint is a cycle seam = base pose).
   */
  previewKey: PoseKey
}

export interface PlanMotionPresetOptions {
  /**
   * Caller-resolved exact block for this target (locked branch / hidden),
   * e.g. from the animation edit policy. Refuses the plan when true.
   */
  blocked?: boolean
  blockedReason?: string
}

function findClip(document: ProjectDocument, clipId: string) {
  const clip = document.clips.find((c) => c.id === clipId)
  if (!clip) throw new Error(`Cannot find animation clip "${clipId}"`)
  return clip
}

function requireInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer frame`)
  }
  return value
}

function quatMultiply(left: Quaternion, right: Quaternion): Quaternion {
  return normalizeQuaternion({
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  })
}

function axisAngle(axis: MotionPresetAxis, degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  const s = Math.sin(half)
  return normalizeQuaternion({
    x: axis === 'x' ? s : 0,
    y: axis === 'y' ? s : 0,
    z: axis === 'z' ? s : 0,
    w: Math.cos(half),
  })
}

function quatAngleDegrees(left: Quaternion, right: Quaternion): number {
  const dot =
    left.x * right.x + left.y * right.y + left.z * right.z + left.w * right.w
  return (2 * Math.acos(Math.min(Math.abs(dot), 1)) * 180) / Math.PI
}

/** mulberry32 — tiny deterministic PRNG for seeded shake offsets. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function clonePose(pose: LocalPose): LocalPose {
  return {
    position: { ...pose.position },
    rotation: { ...pose.rotation },
    ...(pose.scale ? { scale: { ...pose.scale } } : {}),
  }
}

function basePoseAt(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  frame: number,
): LocalPose {
  const clip = findClip(document, clipId)
  const sampled = sampleClipPose(resolveClipTracks(document, clip), frame).get(nodeId)
  const pose = sampled ?? restPoseForNode(document, nodeId)
  if (pose === null) throw new Error(`Cannot apply a motion preset: node "${nodeId}" no longer exists`)
  return clonePose(pose)
}

function validateStrength(kind: MotionPresetKind, strength: number): void {
  if (!Number.isFinite(strength) || strength === 0) {
    throw new Error('Motion preset strength must be a finite non-zero number')
  }
  if (kind === 'spin' && Math.abs(strength) > 2880) {
    throw new Error('Spin strength must be at most 2880 degrees (8 full turns)')
  }
  if ((kind === 'bob' || kind === 'shake') && strength < 0) {
    throw new Error(`${kind} strength (amplitude) must be greater than zero`)
  }
  if ((kind === 'bob' || kind === 'shake') && strength > MAX_MOTION_PRESET_AMPLITUDE) {
    throw new Error(
      `${kind} strength (amplitude) must be at most ${MAX_MOTION_PRESET_AMPLITUDE} metres`,
    )
  }
  if (kind === 'swing' && (strength < 0 || strength > 180)) {
    throw new Error('Swing strength must be between 0 and 180 degrees')
  }
}

/**
 * Plan a motion preset for one node target. Pure: commits and stages nothing.
 * Throws (writing nothing) for a missing clip/node, out-of-clip ranges,
 * invalid strength/duration, too-few frames for the sampling rule, or a
 * caller-resolved locked/hidden target.
 */
export function planMotionPreset(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  request: MotionPresetRequest,
  options: PlanMotionPresetOptions = {},
): MotionPresetPlan {
  if (options.blocked === true) {
    throw new Error(
      options.blockedReason ??
        `Motion preset target "${nodeId}" is locked or hidden; unlock and show it first.`,
    )
  }
  const clip = findClip(document, clipId)
  if (!restPoseForNode(document, nodeId)) {
    throw new Error(`Cannot apply a motion preset: node "${nodeId}" no longer exists`)
  }
  if (!(MOTION_PRESET_KINDS as readonly string[]).includes(request.kind)) {
    throw new Error(`Unknown motion preset "${String(request.kind)}"; expected one of ${MOTION_PRESET_KINDS.join(', ')}`)
  }
  if (!['x', 'y', 'z'].includes(request.axis)) {
    throw new Error(`Motion preset axis must be x, y or z; received "${String(request.axis)}"`)
  }
  if (request.repeat !== 'once' && request.repeat !== 'loop-fill') {
    throw new Error(`Motion preset repeat must be "once" or "loop-fill"; received "${String(request.repeat)}"`)
  }
  const start = requireInt(request.startFrame, 'preset start frame')
  const duration = requireInt(request.durationFrames, 'preset duration')
  if (duration < 1) throw new Error('Motion preset duration must be at least 1 frame')
  if (start > clip.endFrame) {
    throw new Error(`Motion preset start frame ${start} is outside clip "${clipId}" (ends at ${clip.endFrame})`)
  }
  validateStrength(request.kind, request.strength)
  const seed = request.seed ?? 17
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error('Motion preset seed must be a non-negative integer')
  }

  // Resolve the generated range and cycle count.
  let rangeEnd: number
  let cycles: number
  if (request.repeat === 'once') {
    rangeEnd = start + duration
    if (rangeEnd > clip.endFrame) {
      throw new Error(
        `Motion preset range ${start}-${rangeEnd} is outside clip "${clipId}" (ends at ${clip.endFrame}); shorten the duration or move the start earlier`,
      )
    }
    cycles = 1
  } else {
    cycles = Math.floor((clip.endFrame - start) / duration)
    if (cycles < 1) {
      throw new Error(
        `Loop-fill needs at least one full ${duration}-frame cycle inside clip "${clipId}" from frame ${start} (ends at ${clip.endFrame})`,
      )
    }
    rangeEnd = start + cycles * duration
    if (request.kind === 'spin') {
      const turns = request.strength / 360
      if (Math.abs(turns - Math.round(turns)) > 1e-9 || Math.round(turns) === 0) {
        throw new Error(
          'Loop-fill spin requires strength to be a non-zero multiple of 360 degrees so each cycle seam returns to the start orientation',
        )
      }
    }
  }
  const totalFrames = rangeEnd - start

  // Segments per cycle, per the disclosed sampling rules.
  let segmentsPerCycle: number
  let samplingRule: string
  switch (request.kind) {
    case 'spin': {
      segmentsPerCycle = Math.max(
        Math.ceil(Math.abs(request.strength) / MOTION_PRESET_MAX_SPIN_STEP_DEGREES),
        Math.ceil(duration / MOTION_PRESET_MAX_SPIN_FRAME_STEP),
        1,
      )
      samplingRule = `spin keys every <=${MOTION_PRESET_MAX_SPIN_STEP_DEGREES}° and <=${MOTION_PRESET_MAX_SPIN_FRAME_STEP} frames`
      break
    }
    case 'bob':
    case 'swing': {
      segmentsPerCycle = Math.max(8, Math.ceil(duration / 4))
      samplingRule = 'sine cycle keyed at least every 4 frames (min 8 segments), returning to the base pose at each cycle end'
      break
    }
    case 'shake': {
      segmentsPerCycle = Math.max(2, Math.ceil(duration / 2))
      samplingRule = `seeded shake (seed ${seed}) keyed at least every 2 frames, at the base pose at each cycle end`
      break
    }
  }
  if (segmentsPerCycle > duration) {
    throw new Error(
      `Motion preset "${request.kind}" needs at least ${segmentsPerCycle} frame steps for its sampling rule (${samplingRule}); lengthen the duration`,
    )
  }
  const keyCount = segmentsPerCycle * cycles + 1
  if (keyCount > MAX_MOTION_PRESET_KEYS) {
    throw new Error(
      request.repeat === 'loop-fill'
        ? `Motion preset would generate ${keyCount} keys (max ${MAX_MOTION_PRESET_KEYS}); reduce cycles by using a longer duration or once mode, or shorten the duration/strength`
        : `Motion preset would generate ${keyCount} keys (max ${MAX_MOTION_PRESET_KEYS}); shorten the duration or strength`,
    )
  }

  const base = basePoseAt(document, clipId, nodeId, start)
  const rand = seededRandom(seed)
  const keys: PoseKey[] = []
  const totalSegments = segmentsPerCycle * cycles
  for (let i = 0; i <= totalSegments; i += 1) {
    const frame = start + Math.round((i * totalFrames) / totalSegments)
    if (keys.length > 0 && frame <= keys[keys.length - 1].frame) continue // rounding guard; segments<=duration keeps steps >=1 per cycle but loop-fill joins cycles
    const cycleProgress = (i % segmentsPerCycle) / segmentsPerCycle
    const atCycleEnd = i % segmentsPerCycle === 0 && i > 0
    const progress = atCycleEnd ? 0 : cycleProgress
    const position: Vec3 = { ...base.position }
    let rotation: Quaternion = { ...base.rotation }
    if (request.kind === 'spin') {
      const cycleIndex = Math.floor(i / segmentsPerCycle)
      const inCycle = i - cycleIndex * segmentsPerCycle
      const degrees = (request.strength * (cycleIndex * segmentsPerCycle + inCycle)) / segmentsPerCycle
      rotation = quatMultiply(base.rotation, axisAngle(request.axis, degrees))
    } else if (request.kind === 'bob') {
      const offset = request.strength * Math.sin(2 * Math.PI * progress)
      position[request.axis] += offset
    } else if (request.kind === 'swing') {
      const degrees = request.strength * Math.sin(2 * Math.PI * progress)
      rotation = quatMultiply(base.rotation, axisAngle(request.axis, degrees))
    } else {
      // shake: endpoints of each cycle pinned to base; interior seeded.
      if (progress !== 0) {
        position[request.axis] += request.strength * (rand() * 2 - 1)
      }
    }
    keys.push({
      frame,
      position,
      rotation,
      ...(base.scale ? { scale: { ...base.scale } } : {}),
    })
  }
  // Rounding must never drop the final range-end key.
  if (keys[keys.length - 1]?.frame !== rangeEnd) {
    keys[keys.length - 1] = { ...keys[keys.length - 1], frame: rangeEnd }
  }

  let maxRotationStepDegrees = 0
  for (let i = 1; i < keys.length; i += 1) {
    maxRotationStepDegrees = Math.max(
      maxRotationStepDegrees,
      quatAngleDegrees(keys[i - 1].rotation, keys[i].rotation),
    )
  }
  const first = keys[0]
  const last = keys[keys.length - 1]
  const cycleSeamClosed =
    request.kind === 'spin'
      ? Math.abs(request.strength * cycles) % 360 === 0 ||
        Math.abs(quatAngleDegrees(first.rotation, last.rotation)) <= 1e-6
      : last.position.x === first.position.x &&
        last.position.y === first.position.y &&
        last.position.z === first.position.z &&
        quatAngleDegrees(first.rotation, last.rotation) <= 1e-6

  const existing = clip.tracks.find((t) => t.nodeId === nodeId)?.keys ?? []
  const rest = restPoseForNode(document, nodeId)
  const restScale = rest?.scale ?? { x: 1, y: 1, z: 1 }
  const generatedByFrame = new Map(keys.map((k) => [k.frame, k]))
  const collisions = existing
    .filter((k) => k.frame >= start && k.frame <= rangeEnd)
    .filter((k) => {
      const generated = generatedByFrame.get(k.frame)
      return generated === undefined || !localPosesEqual(k, generated, restScale)
    })
    .map((k) => k.frame)
    .sort((a, b) => a - b)

  // Clip-loop seam (frame endFrame wraps to frame 0 with no interpolation).
  // Predicted by simulating the target track after replacing the generated
  // range, then sampling frame 0 vs clip end through the real resolver —
  // the same semantics evaluateLoopClosure uses. Simulated when the
  // generated range reaches the clip end OR when the target has no authored
  // key after the range (the resolver then holds the last generated pose to
  // the clip end, so replacing the final authored key still changes the
  // end pose). Null/not-at-end only when an authored key after the range
  // still determines the clip-end pose.
  let clipLoop: MotionPresetClipLoop = 'not-at-end'
  let clipLoopClosed: boolean | null = null
  const reachesClipEndDetermination =
    rangeEnd === clip.endFrame || !existing.some((k) => k.frame > rangeEnd)
  if (reachesClipEndDetermination && rest !== null) {
    const poseAt = (trackKeys: readonly PoseKey[], frame: number) => {
      const synthetic = {
        ...clip,
        tracks: [{ nodeId, keys: [...trackKeys] }],
      }
      const resolved = resolveClipTracks(document, synthetic)
      return sampleClipPose(resolved, frame).get(nodeId) ?? null
    }
    const preClosed = existing.length === 0
      ? true // untracked nodes are absent from the loop-closure report
      : (() => {
          const p0 = poseAt(existing, 0)
          const pEnd = poseAt(existing, clip.endFrame)
          return p0 !== null && pEnd !== null && localPosesEqual(p0, pEnd, restScale)
        })()
    const postKeys = [
      ...existing.filter((k) => k.frame < start || k.frame > rangeEnd),
      ...keys,
    ]
    const post0 = poseAt(postKeys, 0)
    const postEnd = poseAt(postKeys, clip.endFrame)
    const postClosed =
      post0 !== null && postEnd !== null && localPosesEqual(post0, postEnd, restScale)
    clipLoopClosed = postClosed
    clipLoop = postClosed ? 'preserved' : preClosed ? 'opened' : 'already-open'
  }
  const seamClosed = cycleSeamClosed && clipLoopClosed !== false

  // Preview key: maximum deviation from base — rotation angle from base
  // first, position distance breaking ties (pure bob/shake have zero
  // rotation everywhere, so position decides there).
  let previewKey = keys[0]
  let bestRotation = -1
  let bestPositionDist = -1
  for (const candidate of keys) {
    const rotation = quatAngleDegrees(candidate.rotation, base.rotation)
    const positionDist = Math.hypot(
      candidate.position.x - base.position.x,
      candidate.position.y - base.position.y,
      candidate.position.z - base.position.z,
    )
    if (
      rotation > bestRotation + 1e-9 ||
      (Math.abs(rotation - bestRotation) <= 1e-9 && positionDist > bestPositionDist)
    ) {
      previewKey = candidate
      bestRotation = rotation
      bestPositionDist = positionDist
    }
  }

  return {
    clipId,
    nodeId,
    kind: request.kind,
    axis: request.axis,
    repeat: request.repeat,
    rangeStart: start,
    rangeEnd,
    cycles,
    durationFrames: duration,
    strength: request.strength,
    seed,
    basePose: base,
    keys,
    keyFrames: keys.map((k) => k.frame),
    collisions,
    requiresConfirmation: collisions.length > 0,
    samplingRule,
    cycleSeamClosed,
    seamClosed,
    clipLoop,
    clipLoopClosed,
    maxRotationStepDegrees,
    previewKey,
  }
}

/**
 * Apply a preset plan as one document transformation (one undo step at the
 * session). Re-plans against the live document so a target/clip/range change
 * since preview is honoured. Without `confirmReplace`, any existing key in
 * range refuses; with it, in-range keys are replaced by the generated keys.
 * Keys outside the range and all other tracks are untouched. Re-applying an
 * identical preset returns the same document (no new history).
 */
export function applyMotionPreset(
  document: ProjectDocument,
  plan: MotionPresetPlan,
  options: { confirmReplace?: boolean } = {},
): ProjectDocument {
  const live = planMotionPreset(document, plan.clipId, plan.nodeId, {
    kind: plan.kind,
    startFrame: plan.rangeStart,
    durationFrames: plan.durationFrames,
    axis: plan.axis,
    strength: plan.strength,
    repeat: plan.repeat,
    seed: plan.seed,
  })
  if (live.requiresConfirmation && options.confirmReplace !== true) {
    throw new Error(
      `Motion preset would replace ${live.collisions.length} existing key(s) on "${plan.nodeId}" at frame(s) ${live.collisions.join(', ')} in range ${live.rangeStart}-${live.rangeEnd}; confirm overwrite to continue`,
    )
  }
  let next = document
  // On confirmed replace, delete in-range keys first (generated frames are
  // then written fresh); without collisions this range is empty.
  if (options.confirmReplace === true) {
    const generated = new Set<number>(live.keyFrames)
    for (const frame of live.collisions) {
      if (!generated.has(frame)) next = deleteKey(next, plan.clipId, plan.nodeId, frame)
    }
  }
  for (const key of live.keys) {
    next = setKey(next, plan.clipId, plan.nodeId, {
      ...key,
      position: { ...key.position },
      rotation: { ...key.rotation },
      ...(key.scale ? { scale: { ...key.scale } } : {}),
    })
  }
  return next
}

export function applyMotionPresetEdit(
  plan: MotionPresetPlan,
  options: { confirmReplace?: boolean } = {},
): DocumentEdit {
  return (document) => applyMotionPreset(document, plan, options)
}

/** Current-pose helper for callers that only need the sampled base pose. */
export function motionPresetBasePose(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  frame: number,
): LocalPose {
  return basePoseAt(document, clipId, nodeId, frame)
}
