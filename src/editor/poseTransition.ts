import * as THREE from 'three'
import { Quaternion } from 'three'
import type { Quaternion as QuaternionRecord, Vec3 } from './document'
import type { ProjectDocument } from './document'
import { resolvePoseBindings, savedPoses } from './poseLibrary'
import { resolveClipTracks, sampleClipPose, type LocalPose } from './animationPose'
import { ANIMATION_FPS } from './animationTypes'
import { createNodeWorldMatrix } from '../scene/sceneMath'

export type PoseTransitionEasing = 'linear' | 'eased'

export interface PoseTransitionSpec {
  fromPoseId: string
  toPoseId: string
  clipId: string
  start: number
  end: number
  overwrite?: boolean
  /** Opt-in smoothstep time map `t^2*(3-2*t)` applied before interpolating
   * local transforms. Default `'linear'` preserves legacy baked keys exactly.
   * Endpoints are always exact authored poses regardless of easing. */
  easing?: PoseTransitionEasing
}

/** Smoothstep time map for the opt-in eased bake. Exact at 0 and 1. */
export function smoothstep01(t: number): number {
  const clamped = Math.min(1, Math.max(0, t))
  return clamped * clamped * (3 - 2 * clamped)
}

/** Map a linear transition parameter through the requested easing. */
export function transitionBlend(t: number, easing: PoseTransitionEasing = 'linear'): number {
  return easing === 'eased' ? smoothstep01(t) : t
}

/** Plan a sampled transition between two saved poses without changing the input document. */
export function planPoseTransition(document: ProjectDocument, spec: PoseTransitionSpec): ProjectDocument {
  if (!Number.isSafeInteger(spec.start) || !Number.isSafeInteger(spec.end) || spec.start < 0 || spec.end <= spec.start) {
    throw new Error('transition range must be nonnegative integer frames with end greater than start')
  }
  const poses = savedPoses(document)
  const from = poses.find((pose) => pose.id === spec.fromPoseId)
  const to = poses.find((pose) => pose.id === spec.toPoseId)
  if (!from || !to) throw new Error('unknown saved pose')
  const controls = document.sharedRig?.controls ?? []
  if (new Set(controls.map(c => c.bindingName)).size !== controls.length ||
      new Set(controls.map(c => c.groupId)).size !== controls.length ||
      controls.some(c => !document.groups.some(group => group.id === c.groupId))) {
    throw new Error('Ambiguous or missing rig controls')
  }
  const fromBindings = resolvePoseBindings(document, from)
  const toBindings = resolvePoseBindings(document, to)
  if (fromBindings.size !== from.poses.length || toBindings.size !== to.poses.length ||
      poses.filter(p => p.id === from.id).length !== 1 || poses.filter(p => p.id === to.id).length !== 1)
    throw new Error('Ambiguous saved pose bindings')
  const ids = [...fromBindings.keys()].sort()
  if (ids.length !== toBindings.size || ids.some((id) => !toBindings.has(id))) throw new Error('pose bindings do not match')
  const clip = document.clips.find((item) => item.id === spec.clipId)
  if (!clip || spec.end > clip.endFrame || (spec.end - spec.start + 1) * ids.length > 8192 || !ids.length) throw new Error('invalid clip or transition budget')
  const existing = new Map(clip.tracks.map((track) => [track.nodeId, track]))
  const frames = Array.from({ length: spec.end - spec.start + 1 }, (_, i) => spec.start + i)
  for (const id of ids) {
    const track = existing.get(id)
    if (!spec.overwrite && track?.keys.some((key) => frames.includes(key.frame))) throw new Error(`transition overlaps existing keys for ${id}`)
  }
  const tracks = clip.tracks.map((track) => ({ ...track, keys: [...track.keys] }))
  for (const id of ids) {
    const a = fromBindings.get(id)!
    const b = toBindings.get(id)!
    const track = tracks.find((item) => item.nodeId === id)
    const retained = (track?.keys ?? []).filter((key) => key.frame < spec.start || key.frame > spec.end)
    const keys = frames.map(frame => {
      const rawT = (frame - spec.start) / (spec.end - spec.start)
      const t = transitionBlend(rawT, spec.easing ?? 'linear')
      const source = rawT === 0 ? a : b
      if (rawT === 0 || rawT === 1) return { frame, position: { ...source.position },
        rotation: { ...source.rotation }, scale: { ...source.scale } }
      const { x, y, z, w } = new Quaternion().copy(a.rotation).slerp(new Quaternion().copy(b.rotation), t)
      const mix = (left: typeof a.position, right: typeof b.position) => ({
        x: left.x + (right.x - left.x) * t, y: left.y + (right.y - left.y) * t,
        z: left.z + (right.z - left.z) * t,
      })
      return { frame, position: mix(a.position, b.position), rotation: { x, y, z, w }, scale: mix(a.scale, b.scale) }
    })
    if (track) track.keys = [...retained, ...keys].sort((x, y) => x.frame - y.frame)
    else tracks.push({ nodeId: id, keys })
  }
  return { ...document, clips: document.clips.map((item) => item.id === clip.id ? { ...item, tracks } : item) }
}

/** Angle in degrees between two orientations; q and -q are equal (0..180). */
export function rotationAngleDegrees(a: QuaternionRecord, b: QuaternionRecord): number {
  const qa = new THREE.Quaternion(a.x, a.y, a.z, a.w).normalize()
  const qb = new THREE.Quaternion(b.x, b.y, b.z, b.w).normalize()
  const dot = Math.min(1, Math.abs(qa.dot(qb)))
  return THREE.MathUtils.radToDeg(2 * Math.acos(dot))
}

export interface ClipEndpointJointDelta {
  nodeId: string
  /** Local (parent-space) position delta: to - from. */
  positionDelta: Vec3
  positionDistance: number
  /** Unsigned orientation angle; a whole turn (q vs -q) measures 0. */
  rotationAngleDegrees: number
  scaleDelta: Vec3
}

export interface ClipEndpointContactDelta {
  nodeId: string
  localPoint: Vec3
  fromWorld: Vec3
  toWorld: Vec3
  /** Model/world-space delta: to - from. Correct under parent transforms
   * and root motion because both endpoints use full sampled world matrices. */
  worldDelta: Vec3
  distance: number
}

export interface ClipEndpointComparison {
  fromClipId: string
  toClipId: string
  fromFrame: number
  toFrame: number
  /** True when from and to are the same clip (loop seam). */
  sameClip: boolean
  /** Local joint deltas for the union of tracked nodes, sorted by nodeId. */
  joints: ClipEndpointJointDelta[]
  /** World-space contact deltas for each requested contact node. */
  contacts: ClipEndpointContactDelta[]
  /** World displacement of the root node pivot (explicit or topmost ancestor
   * of the first contact/tracked node); null when no node resolves. */
  root: { nodeId: string; fromWorld: Vec3; toWorld: Vec3; worldDelta: Vec3; distance: number } | null
  /** Exact endpoint equality in local terms (q/-q equivalent). */
  equal: boolean
  maxContactDistance: number
  maxJointPositionDistance: number
}

export interface ClipEndpointComparisonOptions {
  contactNodeIds?: readonly string[]
  /** Per-contact local point (in node geometry space); defaults to node pivot. */
  contactLocalPoints?: Readonly<Record<string, Vec3>>
  rootNodeId?: string
}

function endpointPose(document: ProjectDocument, clipId: string, atEnd: boolean): { clip: ProjectDocument['clips'][number]; frame: number; poses: ReadonlyMap<string, LocalPose> } {
  const clip = document.clips.find((item) => item.id === clipId)
  if (!clip) throw new Error(`unknown clip "${clipId}"`)
  const frame = atEnd ? clip.endFrame : 0
  return { clip, frame, poses: sampleClipPose(resolveClipTracks(document, clip), frame) }
}

function restLocalPose(document: ProjectDocument, nodeId: string): LocalPose {
  const node = document.parts.find((p) => p.id === nodeId) ?? document.groups.find((g) => g.id === nodeId)
  if (!node) throw new Error(`unknown node "${nodeId}"`)
  return { position: { ...node.position }, rotation: { ...node.rotation }, scale: { ...node.scale } }
}

function worldPointOf(document: ProjectDocument, nodeId: string, poses: ReadonlyMap<string, LocalPose>, localPoint: Vec3): Vec3 {
  const node = document.parts.find((p) => p.id === nodeId) ?? document.groups.find((g) => g.id === nodeId)
  if (!node) throw new Error(`unknown node "${nodeId}"`)
  const overrides = new Map([...poses].map(([id, pose]) => [id, { position: pose.position, rotation: pose.rotation, ...(pose.scale ? { scale: pose.scale } : {}) }]))
  const matrix = createNodeWorldMatrix(node, document, overrides)
  const p = new THREE.Vector3(localPoint.x, localPoint.y, localPoint.z).applyMatrix4(matrix)
  return { x: p.x, y: p.y, z: p.z }
}

function topmostAncestorId(document: ProjectDocument, nodeId: string): string {
  const byId = new Map(document.groups.map((g) => [g.id, g]))
  let current = document.groups.find((g) => g.id === nodeId) ?? document.parts.find((p) => p.id === nodeId)
  if (!current) return nodeId
  const seen = new Set<string>([nodeId])
  let parentId: string | null = current.parentGroupId
  let top = nodeId
  while (parentId !== null && !seen.has(parentId) && byId.has(parentId)) {
    seen.add(parentId)
    top = parentId
    parentId = byId.get(parentId)!.parentGroupId
  }
  return top
}

/**
 * Compare the end pose of `fromClipId` with the start pose of `toClipId`
 * (pass the same id twice for a loop seam). Local joint deltas, model-space
 * contact deltas and root displacement are reported separately so a
 * translating root is never mistaken for local joint drift, and contact
 * drift is measured in world space under parent transforms/root motion.
 */
export function compareClipEndpoints(
  document: ProjectDocument,
  fromClipId: string,
  toClipId: string,
  options: ClipEndpointComparisonOptions = {},
): ClipEndpointComparison {
  const from = endpointPose(document, fromClipId, true)
  const to = endpointPose(document, toClipId, false)
  const ids = [...new Set([...from.poses.keys(), ...to.poses.keys()])].sort()
  const joints: ClipEndpointJointDelta[] = ids.map((nodeId) => {
    const a = from.poses.get(nodeId) ?? restLocalPose(document, nodeId)
    const b = to.poses.get(nodeId) ?? restLocalPose(document, nodeId)
    const positionDelta = { x: b.position.x - a.position.x, y: b.position.y - a.position.y, z: b.position.z - a.position.z }
    const as = a.scale ?? { x: 1, y: 1, z: 1 }
    const bs = b.scale ?? { x: 1, y: 1, z: 1 }
    return {
      nodeId,
      positionDelta,
      positionDistance: Math.hypot(positionDelta.x, positionDelta.y, positionDelta.z),
      rotationAngleDegrees: rotationAngleDegrees(a.rotation, b.rotation),
      scaleDelta: { x: bs.x - as.x, y: bs.y - as.y, z: bs.z - as.z },
    }
  })
  const contactIds = options.contactNodeIds ?? []
  const contacts: ClipEndpointContactDelta[] = contactIds.map((nodeId) => {
    const node = document.parts.find((p) => p.id === nodeId) ?? document.groups.find((g) => g.id === nodeId)
    if (!node) throw new Error(`unknown contact node "${nodeId}"`)
    const localPoint = options.contactLocalPoints?.[nodeId] ?? { ...node.pivot }
    const fromWorld = worldPointOf(document, nodeId, from.poses, localPoint)
    const toWorld = worldPointOf(document, nodeId, to.poses, localPoint)
    const worldDelta = { x: toWorld.x - fromWorld.x, y: toWorld.y - fromWorld.y, z: toWorld.z - fromWorld.z }
    return { nodeId, localPoint, fromWorld, toWorld, worldDelta, distance: Math.hypot(worldDelta.x, worldDelta.y, worldDelta.z) }
  })
  const rootNodeId = options.rootNodeId ?? (contactIds[0] !== undefined ? topmostAncestorId(document, contactIds[0]) : ids[0] !== undefined ? topmostAncestorId(document, ids[0]) : null)
  let root: ClipEndpointComparison['root'] = null
  if (rootNodeId !== null) {
    const node = document.parts.find((p) => p.id === rootNodeId) ?? document.groups.find((g) => g.id === rootNodeId)
    if (node) {
      const pivot = { ...node.pivot }
      const fromWorld = worldPointOf(document, rootNodeId, from.poses, pivot)
      const toWorld = worldPointOf(document, rootNodeId, to.poses, pivot)
      const worldDelta = { x: toWorld.x - fromWorld.x, y: toWorld.y - fromWorld.y, z: toWorld.z - fromWorld.z }
      root = { nodeId: rootNodeId, fromWorld, toWorld, worldDelta, distance: Math.hypot(worldDelta.x, worldDelta.y, worldDelta.z) }
    }
  }
  const equal = joints.every((j) => j.positionDistance <= 1e-9 && j.rotationAngleDegrees <= 1e-6 && Math.hypot(j.scaleDelta.x, j.scaleDelta.y, j.scaleDelta.z) <= 1e-9)
  return {
    fromClipId, toClipId, fromFrame: from.frame, toFrame: to.frame,
    sameClip: fromClipId === toClipId,
    joints, contacts, root, equal,
    maxContactDistance: contacts.reduce((m, c) => Math.max(m, c.distance), 0),
    maxJointPositionDistance: joints.reduce((m, j) => Math.max(m, j.positionDistance), 0),
  }
}

export { ANIMATION_FPS }
