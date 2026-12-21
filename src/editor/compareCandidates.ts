import type { ProjectDocument } from './document'
import { silhouette } from './candidateSilhouette'
import { reviewMotion } from './automaticMotionReview'

/** Use source registration even if a candidate has changed its cameras. */
export function compareCandidates(source: ProjectDocument, candidate: ProjectDocument, step = 1, minimumIoU = 0.98) {
  if (!source.cameras?.length || !source.clips.length) throw Error('Source requires saved cameras and clips')
  if (!(minimumIoU >= 0 && minimumIoU <= 1)) throw Error('Invalid silhouette threshold')
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const camerasUnchanged = same(source.cameras, candidate.cameras)
  const clipsUnchanged = same(source.clips, candidate.clips)
  const bindings = (document: ProjectDocument) => new Map([...document.groups, ...document.parts]
    .map(node => [node.id, node.parentGroupId] as const))
  const left = bindings(source), right = bindings(candidate)
  const changedNodes = [...new Set([...left.keys(), ...right.keys()])].filter(id => left.get(id) !== right.get(id))
  const rigUnchanged = same(source.sharedRig, candidate.sharedRig)
  const triangles = (doc: ProjectDocument) => doc.parts.reduce((total, part) =>
    total + part.mesh.faces.reduce((sum, face) => sum + face.vertexIds.length - 2, 0), 0)
  const beforeTriangles = triangles(source), afterTriangles = triangles(candidate)
  const registered = { ...candidate, cameras: source.cameras }
  const clips = source.clips.map(clip => {
    const other = registered.clips.find(item => item.id === clip.id)
    if (!other || other.endFrame !== clip.endFrame) {
      return { id: clip.id, partial: true, reason: 'missing-clip-or-duration-mismatch', passed: false }
    }
    const spec = { clipId: clip.id, start: 0, end: clip.endFrame, step }
    const before = reviewMotion(source, spec)
    const after = reviewMotion(registered, spec)
    const prior = new Map(before.pairs.map(pair => [JSON.stringify(pair.partIds), new Set(pair.confirmedFrames)]))
    const newContacts = after.pairs.flatMap(pair => {
      const existing = prior.get(JSON.stringify(pair.partIds))
      const frames = pair.confirmedFrames.filter(frame => !existing?.has(frame))
      return frames.length ? [{ partIds: pair.partIds, frames }] : []
    })
    const views = source.cameras!.map(camera => {
      let worstIoU = 1, worstFrame = 0, measured = 0
      for (const frame of before.frames) {
        const a = silhouette(source, clip.id, frame, camera.id)
        const b = silhouette(registered, clip.id, frame, camera.id)
        let intersection = 0, union = 0
        for (let i = 0; i < a.length; i++) {
          intersection += a[i] & b[i]
          union += a[i] | b[i]
        }
        if (!union) continue
        measured++
        if (intersection / union < worstIoU) {
          worstIoU = intersection / union
          worstFrame = frame
        }
      }
      return { cameraId: camera.id, worstIoU, worstFrame, measured }
    })
    const partial = before.partial || after.partial || views.some(v => v.measured !== before.frames.length)
    return { id: clip.id, frames: before.frames, unsampled: before.unsampledFrameCount, partial,
      contactFramesReviewed: after.frames, newContacts, views,
      passed: !partial && !newContacts.length && views.every(v => v.worstIoU >= minimumIoU) }
  })
  return { step, minimumIoU, size: 96, camerasUnchanged, clipsUnchanged, clips,
    beforeTriangles, afterTriangles, triangleDelta: afterTriangles - beforeTriangles, changedNodes, rigUnchanged,
    passed: rigUnchanged && !changedNodes.length && camerasUnchanged && clipsUnchanged && clips.every(c => c.passed) }
}
