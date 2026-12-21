import type { ProjectDocument, Quaternion, Vec3 } from './document'
import type { AnimationTrack, PoseKey } from './animationTypes'
import { resolveClipTracks, sampleClipPose } from './animationPose'

export interface PhaseWaveSpec {
  clipId: string
  nodeIds: readonly string[]
  startFrame: number
  endFrame: number
  step: number
  cycles: number
  phaseDegrees: number
  staggerDegrees?: number
  amplitudeDegrees: number
  axis: Vec3
  envelope?: readonly number[]
  overwrite?: boolean
}

const finite = (n: number): boolean => Number.isFinite(n)
const normalize = (axis: Vec3): Vec3 => {
  const length = Math.hypot(axis.x, axis.y, axis.z)
  if (!finite(length) || length <= 1e-12) throw new Error('phase-wave axis must be finite and nonzero')
  return { x: axis.x / length, y: axis.y / length, z: axis.z / length }
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  }
}

function waveRotation(axis: Vec3, degrees: number): Quaternion {
  const half = degrees * Math.PI / 360
  const sin = Math.sin(half)
  return { x: axis.x * sin, y: axis.y * sin, z: axis.z * sin, w: Math.cos(half) }
}

/** Bake a phase-shifted local rotation wave into ordinary editable pose keys. */
export function planPhaseWave(document: ProjectDocument, spec: PhaseWaveSpec): ProjectDocument {
  const clipIndex = document.clips.findIndex((clip) => clip.id === spec.clipId)
  if (clipIndex < 0) throw new Error(`unknown clip "${spec.clipId}"`)
  const clip = document.clips[clipIndex]
  if (!Array.isArray(spec.nodeIds) || spec.nodeIds.length === 0 || new Set(spec.nodeIds).size !== spec.nodeIds.length) {
    throw new Error('phase-wave nodeIds must be nonempty and distinct')
  }
  if (![spec.startFrame, spec.endFrame, spec.step].every(Number.isSafeInteger) ||
      spec.startFrame < 0 || spec.endFrame <= spec.startFrame || spec.endFrame > clip.endFrame || spec.step < 1 ||
      !finite(spec.cycles) || !finite(spec.phaseDegrees) || !finite(spec.amplitudeDegrees)) {
    throw new Error('invalid phase-wave range or parameters')
  }
  const axis = normalize(spec.axis)
  const selected = new Set(spec.nodeIds)
  const known = new Set([...document.parts, ...document.groups].map((node) => node.id))
  for (const id of spec.nodeIds) {
    if (!known.has(id)) throw new Error(`unknown phase-wave node "${id}"`)
  }
  if (spec.envelope && (spec.envelope.length !== spec.nodeIds.length || spec.envelope.some((n) => !finite(n) || n < 0))) {
    throw new Error('phase-wave envelope must contain one finite nonnegative value per node')
  }
  const count = Math.ceil((spec.endFrame - spec.startFrame) / spec.step) + 1
  if (count > 2048 || count * selected.size > 8192 || selected.size > 64) throw Error('Wave key budget exceeded')
  const resolved = resolveClipTracks(document, clip).filter(track => selected.has(track.nodeId))
  const frames: number[] = []
  for (let frame = spec.startFrame; frame <= spec.endFrame; frame += spec.step) frames.push(frame)
  if (frames.at(-1) !== spec.endFrame) frames.push(spec.endFrame)
  const samples = new Map(frames.map(frame => [frame, sampleClipPose(resolved, frame)]))
  const inRange = (key: PoseKey) => key.frame >= spec.startFrame && key.frame <= spec.endFrame
  const tracks = new Map(clip.tracks.map((track) => [track.nodeId, track]))
  const rewritten = clip.tracks.map((track) => selected.has(track.nodeId) ? { ...track, keys: [...track.keys] } : track)

  spec.nodeIds.forEach((nodeId, nodeIndex) => {
    const prior = tracks.get(nodeId)
    const conflicts = prior?.keys.some(inRange) ?? false
    if (conflicts && spec.overwrite !== true) throw new Error(`phase-wave key conflict for "${nodeId}"`)
    const rest = document.parts.find((part) => part.id === nodeId) ?? document.groups.find((group) => group.id === nodeId)
    if (!rest) throw new Error(`unknown phase-wave node "${nodeId}"`)
    const keys: PoseKey[] = frames.map((frame) => {
      const pose = samples.get(frame)!.get(nodeId)
      const baseRotation = pose?.rotation ?? rest.rotation
      const phase = spec.phaseDegrees + (spec.staggerDegrees ?? 360 / spec.nodeIds.length) * nodeIndex
      const amplitude = spec.amplitudeDegrees * (spec.envelope?.[nodeIndex] ?? 1)
      const progress = frame === spec.endFrame && Number.isInteger(spec.cycles) ? 0 :
        (frame - spec.startFrame) / (spec.endFrame - spec.startFrame)
      const offset = amplitude * Math.sin(2 * Math.PI * spec.cycles * progress + phase * Math.PI / 180)
      if (!finite(offset)) throw Error('Wave amplitude or phase is out of range')
      const rotation = multiply(baseRotation, waveRotation(axis, offset))
      return {
        frame,
        position: pose?.position ?? rest.position,
        rotation,
        scale: pose?.scale ?? rest.scale,
      }
    })
    const mergedKeys = spec.overwrite
      ? [...(prior?.keys ?? []).filter((key) => !inRange(key)), ...keys].sort((a, b) => a.frame - b.frame)
      : [...(prior?.keys ?? []), ...keys].sort((a, b) => a.frame - b.frame)
    const track: AnimationTrack = { nodeId, keys: mergedKeys }
    const existingIndex = rewritten.findIndex((candidate) => candidate.nodeId === nodeId)
    if (existingIndex >= 0) rewritten[existingIndex] = track
    else rewritten.push(track)
  })

  return {
    ...document,
    clips: document.clips.map((candidate, index) => index === clipIndex ? { ...clip, tracks: rewritten } : candidate),
  }
}
