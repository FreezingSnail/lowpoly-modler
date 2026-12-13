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

function cross2(
  a: Vector2,
  b: Vector2,
  c: Vector2,
): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/** Undirected corner pair key used to test whether a boundary span is emitted. */
function spanKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

/**
 * Maximal chains of collinear boundary corners between two strict corners,
 * returned in loop order as `[start, ...intermediates, end]`.
 */
function collinearChains(points: readonly Vector2[]): number[][] {
  const count = points.length
  if (count < 3) {
    return []
  }
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }
  const extentSquared = (maxX - minX) ** 2 + (maxY - minY) ** 2
  // Relative to the projected patch, a genuinely shallow corner stays well
  // above this bound while an interpolated boundary point sits at roundoff.
  const crossTolerance = Math.max(extentSquared, 1e-300) * 1e-12

  const isCollinearMiddle = (index: number): boolean => {
    const previous = points[(index - 1 + count) % count]
    const current = points[index]
    const next = points[(index + 1) % count]
    if (Math.abs(cross2(previous, current, next)) > crossTolerance) {
      return false
    }
    // Betweenness: the projected fraction along previous->next lies in [0, 1].
    const dx = next.x - previous.x
    const dy = next.y - previous.y
    const lengthSquared = dx * dx + dy * dy
    if (lengthSquared <= 0) {
      return false
    }
    const along = ((current.x - previous.x) * dx + (current.y - previous.y) * dy) / lengthSquared
    return along >= -1e-9 && along <= 1 + 1e-9
  }

  // Anchor at a strict corner and walk offsets monotonically for exactly one
  // revolution, using modulo only to look up the original corner. A wrapped
  // cursor reset to a chain endpoint would re-encounter chains that cross
  // index 0 forever. The final offset revisits the anchor to flush the
  // closing run.
  const anchor = points.findIndex(
    (_, index) => !isCollinearMiddle(index),
  )
  if (anchor === -1) {
    return []
  }
  const chains: number[][] = []
  let chain = [anchor]
  for (let offset = 1; offset <= count; offset += 1) {
    const index = (anchor + offset) % count
    if (offset < count && isCollinearMiddle(index)) {
      chain.push(index)
      continue
    }
    // Non-middle corner closes the current run and starts the next one.
    // Emit only runs carrying at least one middle corner.
    if (chain.length > 1) {
      chains.push([...chain, index])
    }
    chain = [index]
  }
  return chains
}

/**
 * Deterministically reinsert collinear boundary corners that an earcut-style
 * triangulation dropped. A dropped point leaves its whole straight boundary
 * chain replaced by one long span; the triangle carrying that span is fanned
 * from the triangle's opposite corner through the chain corners, in the
 * triangle's own orientation, so every boundary sub-span is emitted exactly
 * once and no degenerate triangle is created. Chains whose long span is not
 * carried by any triangle are left untouched (callers that need conforming
 * spans validate and reject).
 */
function repairCollinearBoundary(
  points: readonly Vector2[],
  triangles: TriangleCorners[],
): TriangleCorners[] {
  const chains = collinearChains(points)
  if (chains.length === 0) {
    return triangles
  }

  let result = triangles.map((triangle) => [...triangle] as TriangleCorners)

  // Each repair consumes one long span; rescanning keeps fan pieces that
  // still carry another chain's long span available for the next pass.
  for (let pass = 0; pass <= chains.length; pass += 1) {
    const emitted = new Set<string>()
    for (const [a, b, c] of result) {
      emitted.add(spanKey(a, b))
      emitted.add(spanKey(b, c))
      emitted.add(spanKey(c, a))
    }

    let repaired = false
    for (const chain of chains) {
      let missing = false
      for (let i = 0; i + 1 < chain.length; i += 1) {
        if (!emitted.has(spanKey(chain[i], chain[i + 1]))) {
          missing = true
          break
        }
      }
      if (!missing) {
        continue
      }
      const start = chain[0]
      const end = chain[chain.length - 1]
      const triangleIndex = result.findIndex((triangle) =>
        triangle.includes(start) && triangle.includes(end),
      )
      if (triangleIndex === -1) {
        continue
      }
      const carrier = result[triangleIndex]
      const opposite = carrier.find((corner) => corner !== start && corner !== end)
      if (opposite === undefined) {
        continue
      }
      const carrierTurn = turn(points[carrier[0]], points[carrier[1]], points[carrier[2]])
      if (carrierTurn === 0) {
        continue
      }
      const wantSign = Math.sign(carrierTurn)
      const fan: TriangleCorners[] = []
      let valid = true
      for (let i = 0; i + 1 < chain.length; i += 1) {
        const a = chain[i]
        const b = chain[i + 1]
        const subTurn = turn(points[a], points[b], points[opposite])
        if (subTurn === 0 || Math.sign(subTurn) !== wantSign) {
          valid = false
          break
        }
        fan.push([a, b, opposite])
      }
      if (!valid) {
        continue
      }
      result = [
        ...result.slice(0, triangleIndex),
        ...fan,
        ...result.slice(triangleIndex + 1),
      ]
      repaired = true
      break
    }
    if (!repaired) {
      break
    }
  }
  return result
}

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

  const triangles = ShapeUtils.triangulateShape(points, []).map(([a, b, c]) =>
    winding * turn(points[a], points[b], points[c]) > 0
      ? [a, b, c] as TriangleCorners
      : [a, c, b] as TriangleCorners,
  )
  return repairCollinearBoundary(points, triangles)
}
