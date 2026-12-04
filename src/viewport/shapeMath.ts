/**
 * Pure geometry helpers for Shape-mode overlays and drag handles.
 *
 * The viewport projects document-space points into screen space, but the
 * pointer-to-distance mapping stays here so it is deterministic and testable
 * without a DOM or a renderer. Screen directions are unit vectors in CSS pixel
 * space with +Y down; `pixelsPerUnit` is the on-screen length of one part-local
 * unit along the same direction.
 */

import type { Vec3 } from '../editor/document'

const NORMAL_EPSILON = 1e-9

export interface ScreenVector {
  x: number
  y: number
}

/** Unit outward normal for an ordered loop using Newell's method. */
export function faceNormal(corners: readonly Vec3[]): Vec3 | null {
  if (corners.length < 3) {
    return null
  }

  let x = 0
  let y = 0
  let z = 0

  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    x += (current.y - next.y) * (current.z + next.z)
    y += (current.z - next.z) * (current.x + next.x)
    z += (current.x - next.x) * (current.y + next.y)
  }

  const length = Math.hypot(x, y, z)
  if (length < NORMAL_EPSILON) {
    return null
  }

  return { x: x / length, y: y / length, z: z / length }
}

/** Arithmetic mean of the supplied corner positions. */
export function pointCentroid(points: readonly Vec3[]): Vec3 {
  if (points.length === 0) {
    return { x: 0, y: 0, z: 0 }
  }

  let x = 0
  let y = 0
  let z = 0
  for (const point of points) {
    x += point.x
    y += point.y
    z += point.z
  }

  return { x: x / points.length, y: y / points.length, z: z / points.length }
}

/** Normalize a projection direction, falling back when it is degenerate. */
export function normalizedScreenDirection(
  direction: ScreenVector,
  fallback: ScreenVector = { x: 0, y: -1 },
): ScreenVector {
  const length = Math.hypot(direction.x, direction.y)
  if (length < 1e-6) {
    return fallback
  }
  return { x: direction.x / length, y: direction.y / length }
}

/**
 * Convert a pointer delta into a signed distance along one projected axis.
 * `snapStep` rounds the result to a stable increment when positive.
 */
export function axisDragAmount(
  deltaX: number,
  deltaY: number,
  direction: ScreenVector,
  pixelsPerUnit: number,
  snapStep: number | null,
): number {
  const pixels =
    deltaX * direction.x + deltaY * direction.y
  const units = pixels / Math.max(pixelsPerUnit, 1e-6)

  if (snapStep !== null && snapStep > 0) {
    return Math.round(units / snapStep) * snapStep
  }

  return units
}

/**
 * Pull distance from a projected drag. Negative movement clamps to zero so a
 * backwards drag leaves the document untouched instead of pushing the face in.
 */
export function pullDragDistance(
  deltaX: number,
  deltaY: number,
  direction: ScreenVector,
  pixelsPerUnit: number,
  snapStep: number | null,
  minimum = 0.001,
): number {
  const amount = axisDragAmount(
    deltaX,
    deltaY,
    direction,
    pixelsPerUnit,
    snapStep,
  )

  if (amount <= 0) {
    return 0
  }

  return Math.max(amount, minimum)
}
