import { Quaternion } from 'three'
import type { ProjectDocument } from './document'
import { resolvePoseBindings, savedPoses } from './poseLibrary'

export interface PoseTransitionSpec {
  fromPoseId: string
  toPoseId: string
  clipId: string
  start: number
  end: number
  overwrite?: boolean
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
      const t = (frame - spec.start) / (spec.end - spec.start)
      const source = t === 0 ? a : b
      if (t === 0 || t === 1) return { frame, position: { ...source.position },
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
