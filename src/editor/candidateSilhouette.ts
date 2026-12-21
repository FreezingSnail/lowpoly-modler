import { resolveShotCameraPose, resolveNamedCameraPose } from '../export/shotResolution'
import { Matrix4, Vector3 } from 'three'
import type { ProjectDocument, MeshVertex } from './document'
import { clipPoseOverrides } from './animationPose'
import { createNodeWorldMatrix } from '../scene/sceneMath'

/** Rasterize visible part triangles into a deterministic binary mask for a saved camera. */
export function silhouette(document: ProjectDocument, clipId: string, frame: number, cameraId: string, size = 96): Uint8Array {
  if (!Number.isSafeInteger(size) || size < 1 || size > 2048) throw new Error('size must be an integer in 1..2048')
  if (!Number.isFinite(frame) || frame < 0) throw new Error('frame must be nonnegative and finite')
  const clip = document.clips.find((item) => item.id === clipId)
  if (!clip) throw new Error(`unknown clip: ${clipId}`)
  const record = document.cameras?.find((item) => item.id === cameraId)
  if (!record) throw new Error(`unknown camera: ${cameraId}`)
  const shot = resolveShotCameraPose(resolveNamedCameraPose(record), { width: size, height: size })
  const viewProjection = new Matrix4().fromArray([...shot.projectionMatrix])
    .multiply(new Matrix4().fromArray([...shot.viewMatrix]))
  const groups = new Map(document.groups.map((group) => [group.id, group]))
  const overrides = clipPoseOverrides(document, clip, frame)
  const output = new Uint8Array(size * size)
  const project = (vertex: MeshVertex, world: Matrix4): [number, number, number] | null => {
    if (!vertex) return null
    const point = new Vector3(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(world).applyMatrix4(viewProjection)
    return Number.isFinite(point.x + point.y + point.z) ? [(point.x * 0.5 + 0.5) * (size - 1), (1 - (point.y * 0.5 + 0.5)) * (size - 1), point.z] : null
  }
  const edge = (a: number[], b: number[], x: number, y: number) => (x - a[0]) * (b[1] - a[1]) - (y - a[1]) * (b[0] - a[0])
  for (const part of document.parts) {
    const world = createNodeWorldMatrix(part, document, overrides, groups)
    const projected = new Map(part.mesh.vertices.map(v => [v.id, project(v, world)]))
    for (const face of part.mesh.faces) {
      if (face.vertexIds.length < 3) continue
      const points = face.vertexIds.map((id) => projected.get(id))
      if (points.some((point) => !point)) continue
      for (let i = 1; i < points.length - 1; i++) {
        const a = points[0]!, b = points[i]!, c = points[i + 1]!
        if (a[2] < -1 || a[2] > 1 || b[2] < -1 || b[2] > 1 || c[2] < -1 || c[2] > 1) continue
        const area = edge(a, b, c[0], c[1])
        if (Math.abs(area) < 1e-9) continue
        const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])))
        const maxX = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])))
        const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])))
        const maxY = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])))
        for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
          const p = [x + 0.5, y + 0.5]
          const e0 = edge(a, b, p[0], p[1]), e1 = edge(b, c, p[0], p[1]), e2 = edge(c, a, p[0], p[1])
          if ((e0 >= 0 && e1 >= 0 && e2 >= 0) || (e0 <= 0 && e1 <= 0 && e2 <= 0)) output[y * size + x] = 1
        }
      }
    }
  }
  return output
}
