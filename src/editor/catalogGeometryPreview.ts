import { Vector3 } from 'three'
import type { ProjectDocument } from './document'
import { createNodeWorldMatrix } from '../scene/sceneMath'

export const BUILT_IN_CATALOG_PREVIEW_REVISION = 'builtin-geometry-v1'
const PREVIEW_WIDTH = 96
const PREVIEW_HEIGHT = 72
const CACHE_LIMIT = 64
const previewCache = new Map<string, string>()

function colorForFace(color: readonly number[], brightness: number): string {
  const channels = color.slice(0, 3).map((value) => Math.max(0, Math.min(255, Math.round(value * brightness))))
  return `#${channels.map((value) => value.toString(16).padStart(2, '0')).join('')}`
}

/** Project actual transformed catalog faces into a small isolated vector still. */
export function projectCatalogGeometryPreview(document: ProjectDocument): string {
  const camera = new Vector3(4, 3, 5).normalize()
  const right = new Vector3(0, 1, 0).cross(camera).normalize()
  const up = camera.clone().cross(right).normalize()
  const light = camera.clone().addScaledVector(up, 0.65).normalize()
  const polygons: Array<{ points: Vector3[]; depth: number; fill: string }> = []

  for (const part of document.parts) {
    const matrix = createNodeWorldMatrix(part, document)
    const positions = new Map(part.mesh.vertices.map((vertex) => [
      vertex.id,
      new Vector3(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(matrix),
    ]))
    for (const face of part.mesh.faces) {
      const points = face.vertexIds.map((id) => positions.get(id)).filter((point): point is Vector3 => point !== undefined)
      if (points.length < 3) continue
      const normal = points[1]!.clone().sub(points[0]!).cross(points[2]!.clone().sub(points[0]!)).normalize()
      const brightness = 0.42 + Math.max(0, normal.dot(light)) * 0.58
      polygons.push({
        points,
        depth: points.reduce((sum, point) => sum + point.dot(camera), 0) / points.length,
        fill: colorForFace(face.baseColor, brightness),
      })
    }
  }
  if (polygons.length === 0) throw new Error('Catalog model has no previewable faces')

  const projected = polygons.map((polygon) => ({
    ...polygon,
    xy: polygon.points.map((point) => [point.dot(right), -point.dot(up)] as const),
  }))
  // Personal assets may exceed the engine's argument limit for Math.min(...points).
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const polygon of projected) {
    for (const [x, y] of polygon.xy) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  const width = Math.max(maxX - minX, 1e-6)
  const height = Math.max(maxY - minY, 1e-6)
  const scale = Math.min((PREVIEW_WIDTH - 12) / width, (PREVIEW_HEIGHT - 10) / height)
  const offsetX = (PREVIEW_WIDTH - width * scale) / 2 - minX * scale
  const offsetY = (PREVIEW_HEIGHT - height * scale) / 2 - minY * scale
  const faces = projected
    .sort((a, b) => a.depth - b.depth)
    .map(({ xy, fill }) => {
      const points = xy.map(([x, y]) => `${(x * scale + offsetX).toFixed(1)},${(y * scale + offsetY).toFixed(1)}`).join(' ')
      return `<polygon points="${points}" fill="${fill}" stroke="#24252a" stroke-opacity=".34" stroke-width=".55" stroke-linejoin="round"/>`
    }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PREVIEW_WIDTH} ${PREVIEW_HEIGHT}"><rect width="100%" height="100%" rx="5" fill="#e9e4d5"/>${faces}</svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

export function cachedCatalogGeometryPreview(
  provider: string,
  id: string,
  revision: string,
  document: ProjectDocument,
): string {
  const key = `${provider}:${id}:${revision}:svg-v1`
  const cached = previewCache.get(key)
  if (cached !== undefined) {
    previewCache.delete(key)
    previewCache.set(key, cached)
    return cached
  }
  const result = projectCatalogGeometryPreview(document)
  previewCache.set(key, result)
  while (previewCache.size > CACHE_LIMIT) previewCache.delete(previewCache.keys().next().value!)
  return result
}

export function catalogGeometryPreviewCacheSize(): number {
  return previewCache.size
}

export function clearCatalogGeometryPreviewCache(): void {
  previewCache.clear()
}
