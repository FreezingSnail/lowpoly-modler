import { Triangle, Vector3 } from 'three'
import type { Face, ProjectDocument, TextureRecord } from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { PAINT_SLOT_SIZE, type AllocateUvResult } from './allocateUv'

interface PaintTriangle {
  destination: Triangle
  color: Face['baseColor']
  source: Triangle | null
  texture: TextureRecord | undefined
}

/** Sample the original faces into the new face's single atlas slot. */
export function copyJoinedFacePaint(
  before: ProjectDocument,
  { document, allocations: [slot] }: AllocateUvResult,
  positions: ReadonlyMap<string, Vector3>,
  sourceFaces: readonly Face[],
  outline: readonly string[],
  normal: Vector3,
): ProjectDocument {
  const target = document.textures.find((texture) => texture.id === slot.textureId)!
  const corners = outline.map((id) => positions.get(id)!)
  const [a, b, c] = triangulateFace(corners, normal)[0]
  const basis = new Triangle(corners[a], corners[b], corners[c])
  const toPixel = ({ u, v }: { u: number; v: number }): Vector3 =>
    new Vector3(u * target.width, v * target.height, 0)
  const [pa, pb, pc] = [a, b, c].map((index) => toPixel(slot.uvs[index]))
  const sourceTextures = new Map(before.textures.map((texture) => [texture.id, texture]))
  const destinationPoints = new Map<string, Vector3>()

  for (const id of new Set(sourceFaces.flatMap((face) => face.vertexIds))) {
    const weights = basis.getBarycoord(positions.get(id)!, new Vector3())!
    destinationPoints.set(id, pa.clone().multiplyScalar(weights.x)
      .addScaledVector(pb, weights.y)
      .addScaledVector(pc, weights.z))
  }

  const triangles: PaintTriangle[] = sourceFaces.flatMap((face) => {
    const points = face.vertexIds.map((id) => positions.get(id)!)
    const texture = face.textureId === null ? undefined : sourceTextures.get(face.textureId)
    const sourceUvs = face.uvs?.map(({ u, v }) => new Vector3(u, v, 0))
    const destination = face.vertexIds.map((id) => destinationPoints.get(id)!)
    return triangulateFace(points, faceNormal(points)!).map(([i, j, k]) => ({
      destination: new Triangle(destination[i], destination[j], destination[k]),
      color: face.baseColor,
      source: sourceUvs === undefined
        ? null
        : new Triangle(sourceUvs[i], sourceUvs[j], sourceUvs[k]),
      texture,
    }))
  })

  const pixels = target.pixels.slice()
  const pixel = new Vector3()
  const closest = new Vector3()
  const samplePoint = new Vector3()
  const weights = new Vector3()
  const uv = new Vector3()
  for (let y = slot.y; y < slot.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = slot.x; x < slot.x + PAINT_SLOT_SIZE; x += 1) {
      pixel.set(x + 0.5, y + 0.5, 0)
      let source: PaintTriangle | undefined
      // Pad the perimeter by one pixel so nearest filtering samples the
      // source colour even when the texel centre sits outside the UV outline.
      let nearest = 1
      for (const triangle of triangles) {
        triangle.destination.closestPointToPoint(pixel, closest)
        const distance = closest.distanceToSquared(pixel)
        if (distance < nearest) {
          source = triangle
          nearest = distance
          samplePoint.copy(closest)
          if (distance < 1e-12) break
        }
      }
      if (source === undefined) continue

      const offset = (y * target.width + x) * 4
      if (source.texture === undefined || source.source === null) {
        pixels.set(source.color, offset)
        continue
      }
      if (source.destination.getBarycoord(samplePoint, weights) === null) continue
      uv.copy(source.source.a).multiplyScalar(weights.x)
        .addScaledVector(source.source.b, weights.y)
        .addScaledVector(source.source.c, weights.z)
      const { width, height } = source.texture
      const u = Math.min(width - 1, Math.max(0, Math.floor(uv.x * width)))
      const v = Math.min(height - 1, Math.max(0, Math.floor(uv.y * height)))
      const sourceOffset = (v * width + u) * 4
      pixels.set(source.texture.pixels.subarray(sourceOffset, sourceOffset + 4), offset)
    }
  }

  return {
    ...document,
    textures: document.textures.map((texture) => texture === target
      ? { ...target, pixels }
      : texture),
  }
}
