import { ShapeUtils, Vector2 } from 'three'
import type { Vec3 } from './document'

/** Unit outward normal for an ordered loop using Newell's method. */
export function faceNormal(
  corners: readonly Vec3[],
  epsilon = 1e-9,
): Vec3 | null {
  let x = 0
  let y = 0
  let z = 0
  for (let index = 0; index < corners.length; index += 1) {
    const a = corners[index]
    const b = corners[(index + 1) % corners.length]
    x += (a.y - b.y) * (a.z + b.z)
    y += (a.z - b.z) * (a.x + b.x)
    z += (a.x - b.x) * (a.y + b.y)
  }
  const length = Math.hypot(x, y, z)
  return length <= epsilon ? null : { x: x / length, y: y / length, z: z / length }
}

/** Drop the dominant normal axis for a stable 2D view of the face. */
export function faceProjection(normal: Vec3): (point: Vec3) => Vector2 {
  const { x, y, z } = normal
  if (Math.abs(x) >= Math.abs(y) && Math.abs(x) >= Math.abs(z)) {
    return (point) => new Vector2(point.y, point.z)
  }
  if (Math.abs(y) >= Math.abs(z)) {
    return (point) => new Vector2(point.z, point.x)
  }
  return (point) => new Vector2(point.x, point.y)
}

export function turn(a: Vector2, b: Vector2, c: Vector2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

type TriangleCorners = [number, number, number]

export function triangulateFace(
  corners: readonly Vec3[],
  normal: Vec3,
): TriangleCorners[] {
  const points = corners.map(faceProjection(normal))
  const winding = ShapeUtils.isClockWise(points) ? -1 : 1

  // Keep the original fan for convex faces, including their UV interpolation.
  if (points.every((point, index) =>
    winding * turn(
      point,
      points[(index + 1) % points.length],
      points[(index + 2) % points.length],
    ) > 0,
  )) {
    return points.slice(2).map((_, index) => [0, index + 1, index + 2])
  }

  return ShapeUtils.triangulateShape(points, []).map(([a, b, c]) =>
    winding * turn(points[a], points[b], points[c]) > 0
      ? [a, b, c]
      : [a, c, b],
  )
}
