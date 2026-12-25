/**
 * A1 unified pose-motion authoring: preview, bake and review for solved
 * poses on any compatible control chain.
 *
 * One pure planner joins the existing pieces instead of adding a second
 * clock or pose store:
 * - `twoBoneSolver` solves root/joint rotations for a world target + pole;
 * - `pointConstraint` solves a planted gripper point on a root-level node;
 * - `poseLibrary`/`poseTransition` supplies saved-pose transitions (linear
 *   by default, opt-in eased) as ordinary keys;
 * - `animationTargetEdits` turns any reviewed key set into ONE revision
 *   guarded, undoable edit with an explicit overwrite guard;
 * - planted intervals are then reviewed in world space.
 *
 * `SOURCE_FPS` (24, `ANIMATION_FPS`) is the legacy default when no clip rate
 * is supplied; with clip context, durations and marker/contact times derive
 * from the clip's authored rate via `clipClock` (`resolveClipFps`,
 * `frameToSeconds`), so sampling at 24/30/60/120 Hz presentation rates never
 * changes the authored duration, contact times, or interval count in seconds.
 */
import * as THREE from 'three'
import type { ProjectDocument, Quaternion, Vec3 } from './document'
import { ANIMATION_FPS, type AnimationClip, type ClipFps } from './animationTypes'
import { frameToSeconds, resolveClipFps } from './clipClock'
import { solveTwoBoneTarget, type TwoBoneStatus } from './twoBoneSolver'
import { previewPointConstraint, type PointConstraintResult } from './pointConstraint'
import { planPoseTransition, compareClipEndpoints, type PoseTransitionEasing, type ClipEndpointComparison } from './poseTransition'
import { resolvePoseBindings, savedPoses } from './poseLibrary'
import { bakeTargetKeysEdit, previewTargetBake, type SolvedPoseKey, type TargetBakePreview } from './animationTargetEdits'
import { evaluateLoopClosure, clipPoseOverrides, restPoseForNode, type LoopClosureReport } from './animationPose'
import { createNodeWorldMatrix, createParentWorldMatrix } from '../scene/sceneMath'
import type { DocumentEdit } from './session'

/** Legacy default rate for callers without clip context (all old archives). */
export const SOURCE_FPS = ANIMATION_FPS
export const PRESENTATION_HZ = [24, 30, 60, 120] as const
/** Analytic planted-contact tolerance (1 mm at meter scale). */
export const PLANTED_DRIFT_TOLERANCE = 0.001

const v3 = (v: Vec3) => new THREE.Vector3(v.x, v.y, v.z)
const out = (v: THREE.Vector3): Vec3 => ({ x: v.x, y: v.y, z: v.z })
const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

/** Source frame -> seconds at `fps` (legacy 24 by default). Frame 12 @24 = 0.5 s, @60 = 0.2 s. */
export function secondsAtFrame(frame: number, fps: ClipFps = ANIMATION_FPS): number {
  if (!Number.isFinite(frame)) throw new Error('frame must be finite')
  return frameToSeconds(frame, fps)
}
/** Seconds -> source frame at `fps` (fractional frames sample the same timeline). */
export function frameAtSecond(seconds: number, fps: ClipFps = ANIMATION_FPS): number {
  if (!Number.isFinite(seconds)) throw new Error('seconds must be finite')
  return seconds * fps
}

export interface PresentationSampling {
  hz: number
  startFrame: number
  endFrame: number
  startSecond: number
  endSecond: number
  durationSeconds: number
  /** Number of evenly spaced intervals: duration * hz (96 frames = 240 @60Hz). */
  intervalCount: number
  /** Inclusive sample times in seconds; length is intervalCount + 1. */
  timesSeconds: readonly number[]
}

/**
 * Sample a source-frame interval at an arbitrary presentation rate. The
 * interval count is `durationSeconds * hz`, so a 0-96 frame interval stays
 * 4.000 s with 240 intervals at 60 Hz, and loop closure adds no double hold.
 */
export function presentationSampleTimes(startFrame: number, endFrame: number, hz: number, fps: ClipFps = ANIMATION_FPS): PresentationSampling {
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame <= startFrame) {
    throw new Error('presentation interval must be integer frames with end greater than start')
  }
  if (!Number.isFinite(hz) || hz <= 0) throw new Error('presentation hz must be positive')
  const durationSeconds = frameToSeconds(endFrame - startFrame, fps)
  const intervalCount = Math.round(durationSeconds * hz)
  if (intervalCount < 1) throw new Error('presentation interval is shorter than one sample')
  const startSecond = secondsAtFrame(startFrame, fps)
  const endSecond = secondsAtFrame(endFrame, fps)
  const timesSeconds = Array.from({ length: intervalCount + 1 }, (_, i) => startSecond + (i / intervalCount) * durationSeconds)
  // Pin the terminal sample exactly so sampling rate can never drift the end.
  timesSeconds[timesSeconds.length - 1] = endSecond
  return { hz, startFrame, endFrame, startSecond, endSecond, durationSeconds, intervalCount, timesSeconds }
}

function findNode(document: ProjectDocument, nodeId: string) {
  return document.groups.find((g) => g.id === nodeId) ?? document.parts.find((p) => p.id === nodeId)
}

function worldPointAt(document: ProjectDocument, nodeId: string, localPoint: Vec3, overridesOverride?: ReturnType<typeof clipPoseOverrides>): Vec3 {
  const node = findNode(document, nodeId)
  if (!node) throw new Error(`unknown node "${nodeId}"`)
  const overrides = overridesOverride ?? new Map<string, { position: Vec3; rotation: Quaternion; scale?: Vec3 }>()
  const matrix = createNodeWorldMatrix(node, document, overrides)
  return out(v3(localPoint).applyMatrix4(matrix))
}

/** Flip quaternion signs along a key list so q/-q never causes a spin. */
export function alignKeyQuaternionSigns(keys: readonly SolvedPoseKey[]): SolvedPoseKey[] {
  const previousByNode = new Map<string, Quaternion>()
  return keys.map(({ nodeId, key }) => {
    const prev = previousByNode.get(nodeId)
    let rotation = { ...key.rotation }
    if (prev && prev.x * rotation.x + prev.y * rotation.y + prev.z * rotation.z + prev.w * rotation.w < 0) {
      rotation = { x: -rotation.x, y: -rotation.y, z: -rotation.z, w: -rotation.w }
    }
    previousByNode.set(nodeId, rotation)
    return { nodeId, key: { ...key, rotation } }
  })
}

export interface TwoBoneFrameDiagnostic {
  frame: number
  second: number
  status: TwoBoneStatus
  reachable: boolean
  target: Vec3
  pole: Vec3
  achieved: Vec3
  error: number
}

export interface MotionArc {
  nodeId: string
  points: readonly Vec3[]
  arcLength: number
}

export interface TwoBoneBakeSpec {
  clipId: string
  rootId: string
  jointId: string
  tipId: string
  startFrame: number
  endFrame: number
  /** World-space target per source frame, or a constant planted point. */
  target: Vec3 | ((frame: number) => Vec3)
  pole: Vec3 | ((frame: number) => Vec3)
}

export interface PoseMotionPlan {
  clipId: string
  keys: readonly SolvedPoseKey[]
  preview: TargetBakePreview
  replacedKeyCount: number
  /** True only when every replaced key was explicitly allowed to overwrite. */
  overwriteAllowed: boolean
  diagnostics: readonly TwoBoneFrameDiagnostic[]
  motionArcs: readonly MotionArc[]
  /** Loop-seam report for the (previewed) clip, before bake. */
  loopClosure: LoopClosureReport
  markerTimesSeconds: readonly { id: string; name: string; frame: number; second: number }[]
}

function clipOf(document: ProjectDocument, clipId: string): AnimationClip {
  const clip = document.clips.find((c) => c.id === clipId)
  if (!clip) throw new Error(`unknown clip "${clipId}"`)
  return clip
}

function replacedCount(document: ProjectDocument, clipId: string, keys: readonly SolvedPoseKey[]): number {
  const clip = clipOf(document, clipId)
  let count = 0
  for (const { nodeId, key } of keys) {
    if (clip.tracks.find((t) => t.nodeId === nodeId)?.keys.some((k) => k.frame === key.frame)) count += 1
  }
  return count
}

function makePreview(document: ProjectDocument, clipId: string, keys: readonly SolvedPoseKey[]): TargetBakePreview {
  return previewTargetBake(document, { clipId, keys, baseRevision: 0, currentRevision: 0 })
}

/**
 * Preview (do not apply) a two-bone bake: solve root/joint rotations against
 * a world target/pole at every source frame, honouring animated ancestors
 * outside the chain (their sampled pose feeds the parent world matrix) and
 * preserving each keyed node's local position and scale. Tip is not keyed;
 * it follows its parent joint. Near-straight targets clamp to full reach and
 * unreachable targets clamp without stretching, both flagged in diagnostics.
 */
export function planTwoBoneBake(document: ProjectDocument, spec: TwoBoneBakeSpec): PoseMotionPlan {
  const clip = clipOf(document, spec.clipId)
  const fps = resolveClipFps(clip)
  if (!Number.isSafeInteger(spec.startFrame) || !Number.isSafeInteger(spec.endFrame) ||
      spec.startFrame < 0 || spec.endFrame <= spec.startFrame || spec.endFrame > clip.endFrame) {
    throw new Error('two-bone bake range must be integer frames inside the clip with end greater than start')
  }
  const root = findNode(document, spec.rootId)
  const joint = findNode(document, spec.jointId)
  const tip = findNode(document, spec.tipId)
  if (!root || !joint || !tip) throw new Error('two-bone bake requires existing root, joint and tip nodes')
  if (joint.parentGroupId !== spec.rootId || tip.parentGroupId !== spec.jointId) {
    throw new Error(`changed hierarchy: expected nested chain ${spec.rootId} > ${spec.jointId} > ${spec.tipId}; re-author the chain on the current hierarchy`)
  }
  const frames = Array.from({ length: spec.endFrame - spec.startFrame + 1 }, (_, i) => spec.startFrame + i)
  if (frames.length * 2 > 8192) throw new Error('two-bone bake exceeds the key budget')
  const targetAt = (f: number) => (typeof spec.target === 'function' ? spec.target(f) : { ...spec.target })
  const poleAt = (f: number) => (typeof spec.pole === 'function' ? spec.pole(f) : { ...spec.pole })
  const diagnostics: TwoBoneFrameDiagnostic[] = []
  const tipPoints: Vec3[] = []
  const rawKeys: SolvedPoseKey[] = []
  let previousBend: Vec3 | undefined
  let previousSolved: Map<string, { position: Vec3; rotation: Quaternion; scale?: Vec3 }> | null = null

  for (const frame of frames) {
    // 1.17: chain positions come from the composed sampler (nested →
    // base → layers → constraints), so a constraint-driven root feeds
    // the solver its live position.
    const sampled = clipPoseOverrides(document, clip, frame)
    // Ancestors outside the chain keep their sampled animation; the chain
    // itself is evaluated at rest geometry so the solver owns its rotations.
    const overrides = new Map(sampled)
    for (const id of [spec.rootId, spec.jointId, spec.tipId]) overrides.delete(id)
    const parentWorld = createParentWorldMatrix(root, document, overrides).toArray()
    const restWorld = (nodeId: string): Vec3 => {
      const node = findNode(document, nodeId)!
      const matrix = createNodeWorldMatrix(node, document, overrides)
      return out(v3(node.pivot).applyMatrix4(matrix))
    }
    const rootPos = sampled.get(spec.rootId)?.position ?? restPoseForNode(document, spec.rootId)!.position
    const jointPos = sampled.get(spec.jointId)?.position ?? restPoseForNode(document, spec.jointId)!.position
    const rootScale = sampled.get(spec.rootId)?.scale ?? restPoseForNode(document, spec.rootId)!.scale
    const jointScale = sampled.get(spec.jointId)?.scale ?? restPoseForNode(document, spec.jointId)!.scale
    const target = targetAt(frame)
    const pole = poleAt(frame)
    const result = solveTwoBoneTarget({
      root: restWorld(spec.rootId), joint: restWorld(spec.jointId), tip: restWorld(spec.tipId),
      target, pole, parentWorld, previousBend,
      rootRotation: root.rotation, jointRotation: joint.rotation,
    })
    diagnostics.push({
      frame, second: secondsAtFrame(frame, fps), status: result.status,
      reachable: result.status === 'reachable', target, pole,
      achieved: result.achieved, error: result.error,
    })
    tipPoints.push(result.achieved)
    rawKeys.push(
      { nodeId: spec.rootId, key: { frame, position: { ...rootPos }, rotation: { ...result.rootRotation }, ...(rootScale ? { scale: { ...rootScale } } : {}) } },
      { nodeId: spec.jointId, key: { frame, position: { ...jointPos }, rotation: { ...result.jointRotation }, ...(jointScale ? { scale: { ...jointScale } } : {}) } },
    )
    // Previous bend point (world joint position after this solve) keeps the
    // bend plane continuous through near-straight frames.
    const solvedOverrides = new Map(overrides)
    solvedOverrides.set(spec.rootId, { position: rootPos, rotation: result.rootRotation, ...(rootScale ? { scale: rootScale } : {}) })
    solvedOverrides.set(spec.jointId, { position: jointPos, rotation: result.jointRotation, ...(jointScale ? { scale: jointScale } : {}) })
    previousSolved = solvedOverrides
    previousBend = worldPointAt(document, spec.jointId, joint.pivot, solvedOverrides)
  }
  void previousSolved

  const keys = alignKeyQuaternionSigns(rawKeys)
  const arcLength = tipPoints.reduce((sum, p, i) => (i === 0 ? 0 : sum + dist(p, tipPoints[i - 1]!)), 0)
  return {
    clipId: spec.clipId,
    keys,
    preview: makePreview(document, spec.clipId, keys),
    replacedKeyCount: replacedCount(document, spec.clipId, keys),
    overwriteAllowed: false,
    diagnostics,
    motionArcs: [{ nodeId: spec.tipId, points: tipPoints, arcLength }],
    loopClosure: evaluateLoopClosure(document, clip),
    markerTimesSeconds: (clip.markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, second: secondsAtFrame(m.frame, fps) })),
  }
}

export interface PlantedPointBakeSpec {
  clipId: string
  nodeId: string
  startFrame: number
  endFrame: number
  /** Fixed world point the node's local point must hold for the interval. */
  worldPoint: Vec3
  localPoint?: Vec3
  localAxis?: Vec3
  desiredWorldDirection?: Vec3
}

/**
 * Preview a planted point bake via `pointConstraint` for a root-level node
 * (unit rest scale). The solved pose is constant across the interval, so the
 * contact holds exactly; moving parents require the two-bone planner.
 */
export function planPlantedPointBake(document: ProjectDocument, spec: PlantedPointBakeSpec): PoseMotionPlan & { pointConstraint: PointConstraintResult } {
  const clip = clipOf(document, spec.clipId)
  const fps = resolveClipFps(clip)
  const node = findNode(document, spec.nodeId)
  if (!node) throw new Error(`unknown node "${spec.nodeId}"`)
  if (node.parentGroupId !== null) {
    throw new Error('planted point bake requires a root-level node; use planTwoBoneBake when a parent moves')
  }
  const rest = restPoseForNode(document, spec.nodeId)!
  const scale = rest.scale ?? { x: 1, y: 1, z: 1 }
  if (Math.abs(scale.x - 1) > 1e-9 || Math.abs(scale.y - 1) > 1e-9 || Math.abs(scale.z - 1) > 1e-9) {
    throw new Error('planted point bake requires unit rest scale on the planted node')
  }
  if (!Number.isSafeInteger(spec.startFrame) || !Number.isSafeInteger(spec.endFrame) ||
      spec.startFrame < 0 || spec.endFrame <= spec.startFrame || spec.endFrame > clip.endFrame) {
    throw new Error('planted point bake range must be integer frames inside the clip')
  }
  const solved = previewPointConstraint({
    origin: rest.position, rotation: rest.rotation,
    localPoint: spec.localPoint ?? { ...node.pivot },
    worldTarget: spec.worldPoint,
    ...(spec.localAxis ? { localAxis: spec.localAxis } : {}),
    ...(spec.desiredWorldDirection ? { desiredWorldDirection: spec.desiredWorldDirection } : {}),
  })
  if (solved.status !== 'reachable') throw new Error(`planted point constraint is ${solved.status}`)
  const keys: SolvedPoseKey[] = Array.from({ length: spec.endFrame - spec.startFrame + 1 }, (_, i) => ({
    nodeId: spec.nodeId,
    key: { frame: spec.startFrame + i, position: { ...solved.position }, rotation: { ...solved.rotation }, scale: { ...scale } },
  }))
  return {
    clipId: spec.clipId, keys,
    preview: makePreview(document, spec.clipId, keys),
    replacedKeyCount: replacedCount(document, spec.clipId, keys),
    overwriteAllowed: false,
    diagnostics: Array.from({ length: spec.endFrame - spec.startFrame + 1 }, (_, i) => ({
      frame: spec.startFrame + i, second: secondsAtFrame(spec.startFrame + i, fps), status: 'reachable' as TwoBoneStatus,
      reachable: true, target: { ...spec.worldPoint }, pole: { ...spec.worldPoint },
      achieved: { ...solved.achievedPoint }, error: solved.pointError,
    })),
    motionArcs: [{ nodeId: spec.nodeId, points: keys.map(() => ({ ...solved.achievedPoint })), arcLength: 0 }],
    loopClosure: evaluateLoopClosure(document, clip),
    markerTimesSeconds: (clip.markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, second: secondsAtFrame(m.frame, fps) })),
    pointConstraint: solved,
  }
}

export interface TransitionBakeSpec {
  fromPoseId: string
  toPoseId: string
  clipId: string
  start: number
  end: number
  /** Default 'linear' (legacy keys unchanged); 'eased' applies smoothstep. */
  easing?: PoseTransitionEasing
  overwrite?: boolean
}

/** Preview a saved-pose transition bake (poseLibrary via poseTransition). */
export function planTransitionBake(document: ProjectDocument, spec: TransitionBakeSpec): PoseMotionPlan & { document: ProjectDocument; easing: PoseTransitionEasing } {
  const easing = spec.easing ?? 'linear'
  const next = planPoseTransition(document, { ...spec, easing })
  const poses = savedPoses(document)
  const from = poses.find((p) => p.id === spec.fromPoseId)!
  const nodeIds = [...resolvePoseBindings(document, from).keys()]
  const clip = clipOf(next, spec.clipId)
  const keys: SolvedPoseKey[] = []
  for (const nodeId of nodeIds) {
    for (const key of clip.tracks.find((t) => t.nodeId === nodeId)?.keys ?? []) {
      if (key.frame >= spec.start && key.frame <= spec.end) keys.push({ nodeId, key: { ...key } })
    }
  }
  const replaced = replacedCount(document, spec.clipId, keys)
  if (replaced > 0 && !spec.overwrite) throw new Error('transition bake would overwrite existing keys; pass overwrite explicitly')
  return {
    clipId: spec.clipId, keys,
    preview: previewTargetBake(document, { clipId: spec.clipId, keys, baseRevision: 0, currentRevision: 0 }),
    replacedKeyCount: replaced, overwriteAllowed: spec.overwrite === true,
    diagnostics: [], motionArcs: [],
    loopClosure: evaluateLoopClosure(document, clipOf(document, spec.clipId)),
    markerTimesSeconds: (clipOf(document, spec.clipId).markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, second: secondsAtFrame(m.frame, resolveClipFps(clipOf(document, spec.clipId))) })),
    document: next, easing,
  }
}

/**
 * Turn a reviewed plan into ONE revision-guarded document edit (one undo
 * restores every prior key). Replacing existing keys requires
 * `overwrite: true`; without it the edit rejects before mutating.
 */
export function bakePoseMotionEdit(
  plan: PoseMotionPlan,
  options: { baseRevision: number; currentRevision: number; overwrite?: boolean },
): DocumentEdit {
  return (document) => {
    const replaced = replacedCount(document, plan.clipId, plan.keys)
    if (replaced > 0 && options.overwrite !== true && !plan.overwriteAllowed) {
      throw new Error('pose motion bake would overwrite existing keys; pass overwrite explicitly')
    }
    const targetPlan = { clipId: plan.clipId, keys: plan.keys, baseRevision: options.baseRevision, currentRevision: options.currentRevision }
    return bakeTargetKeysEdit(targetPlan, options.baseRevision)(document)
  }
}

export type RootDisplacementClass = 'in-place' | 'translating' | 'unclassified'

export function classifyRootDisplacement(comparison: ClipEndpointComparison, tolerance = 1e-6): RootDisplacementClass {
  if (!comparison.root) return 'unclassified'
  return comparison.root.distance <= tolerance ? 'in-place' : 'translating'
}

export interface PlantedContactReview {
  nodeId: string
  localPoint: Vec3
  startFrame: number
  endFrame: number
  startSecond: number
  endSecond: number
  /** World point held at the interval start (the planted reference). */
  referenceWorld: Vec3
  maxDrift: number
  withinTolerance: boolean
  tolerance: number
  samples: readonly { second: number; frame: number; world: Vec3; drift: number }[]
}

export interface PoseMotionReview {
  clipId: string
  durationSeconds: number
  endFrame: number
  loop: boolean
  /** Intervals per presentation rate; 96-frame clip: 96/120/240/480. */
  intervalsByHz: Readonly<Record<number, number>>
  markerTimesSeconds: readonly { id: string; name: string; frame: number; second: number }[]
  loopClosure: LoopClosureReport
  endpoints: ClipEndpointComparison
  rootDisplacement: RootDisplacementClass
  /** No double hold: interval count at source rate equals endFrame-start. */
  loopIntervalCount: number
  planted: readonly PlantedContactReview[]
  motionArcs: readonly MotionArc[]
}

/**
 * Review a clip as authored: timing at every presentation rate, marker
 * times in seconds, loop seam, root displacement class, world-space planted
 * contact drift over each interval, and contact motion arcs. Sampling rate
 * changes sample density only -- duration and contact times are identical.
 */
export function reviewPlantedContacts(
  document: ProjectDocument,
  clipId: string,
  contacts: readonly { nodeId: string; localPoint?: Vec3; startFrame: number; endFrame: number; worldPoint?: Vec3 }[],
  hz = 60,
  tolerance = PLANTED_DRIFT_TOLERANCE,
): PlantedContactReview[] {
  const clip = clipOf(document, clipId)
  const fps = resolveClipFps(clip)
  return contacts.map((contact) => {
    const node = findNode(document, contact.nodeId)
    if (!node) throw new Error(`unknown contact node "${contact.nodeId}"`)
    const localPoint = contact.localPoint ?? { ...node.pivot }
    const sampling = presentationSampleTimes(contact.startFrame, contact.endFrame, hz, fps)
    const samples = sampling.timesSeconds.map((second) => {
      const frame = frameAtSecond(second, fps)
      const world = worldPointAt(document, contact.nodeId, localPoint, clipPoseOverrides(document, clip, frame))
      return { second, frame, world, drift: 0 }
    })
    const referenceWorld = contact.worldPoint ?? samples[0]!.world
    for (const s of samples) s.drift = dist(s.world, referenceWorld)
    const maxDrift = samples.reduce((m, s) => Math.max(m, s.drift), 0)
    return {
      nodeId: contact.nodeId, localPoint,
      startFrame: contact.startFrame, endFrame: contact.endFrame,
      startSecond: secondsAtFrame(contact.startFrame, fps), endSecond: secondsAtFrame(contact.endFrame, fps),
      referenceWorld, maxDrift, withinTolerance: maxDrift <= tolerance, tolerance, samples,
    }
  })
}

export function reviewPoseMotion(
  document: ProjectDocument,
  clipId: string,
  options: {
    contactNodeIds?: readonly string[]
    contactLocalPoints?: Readonly<Record<string, Vec3>>
    rootNodeId?: string
    planted?: readonly { nodeId: string; localPoint?: Vec3; startFrame: number; endFrame: number; worldPoint?: Vec3 }[]
    hz?: number
    driftTolerance?: number
  } = {},
): PoseMotionReview {
  const clip = clipOf(document, clipId)
  const fps = resolveClipFps(clip)
  const hz = options.hz ?? 60
  const intervalsByHz: Record<number, number> = {}
  for (const rate of PRESENTATION_HZ) {
    intervalsByHz[rate] = Math.round(frameToSeconds(clip.endFrame, fps) * rate)
  }
  const endpoints = compareClipEndpoints(document, clipId, clipId, {
    contactNodeIds: options.contactNodeIds,
    contactLocalPoints: options.contactLocalPoints,
    rootNodeId: options.rootNodeId,
  })
  const planted = reviewPlantedContacts(document, clipId, options.planted ?? [], hz, options.driftTolerance)
  const motionArcs: MotionArc[] = planted.map((p) => ({
    nodeId: p.nodeId,
    points: p.samples.map((s) => s.world),
    arcLength: p.samples.reduce((sum, s, i) => (i === 0 ? 0 : sum + dist(s.world, p.samples[i - 1]!.world)), 0),
  }))
  return {
    clipId,
    durationSeconds: secondsAtFrame(clip.endFrame, fps),
    endFrame: clip.endFrame,
    loop: clip.loop,
    intervalsByHz,
    markerTimesSeconds: (clip.markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, second: secondsAtFrame(m.frame, fps) })),
    loopClosure: evaluateLoopClosure(document, clip),
    endpoints,
    rootDisplacement: classifyRootDisplacement(endpoints),
    loopIntervalCount: intervalsByHz[fps] ?? clip.endFrame,
    planted,
    motionArcs,
  }
}
