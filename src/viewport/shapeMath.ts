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

export { faceNormal } from '../editor/faceGeometry'

/** Faces that project to less than this many pixels use the upward fallback. */
export const PULL_ARROW_MIN_PIXELS = 8
/** Screen-space distance from the face centroid to the pull affordance. */
export const PULL_HANDLE_FALLBACK_PX_PER_UNIT = 110

export const PULL_FACE_LABEL = 'Pull Face'
export const PULL_FACE_HINT = 'Drag outward to lengthen the whole face'
export const PULL_FACE_FACING_HINT =
  'Face points at camera · drag upward to pull'

export interface ScreenVector {
  x: number
  y: number
}

export interface PullHandlePlacement {
  /** Unit screen direction from the face centroid toward the handle. */
  direction: ScreenVector
  /** On-screen length of one part-local unit along the direction. */
  pixelsPerUnit: number
  /** True when the projected normal collapsed and the upward fallback is used. */
  facingCamera: boolean
  /** Rotation for an arrow glyph aligned with the outward direction. */
  arrowAngleDeg: number
  label: string
  hint: string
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

/** Screen-space angle of a unit direction; +Y points down, matching CSS. */
export function screenDirectionAngle(direction: ScreenVector): number {
  return (Math.atan2(direction.y, direction.x) * 180) / Math.PI
}

/**
 * Place the Pull Face affordance from a projected outward normal.
 *
 * A normal pointing at the camera collapses to almost no screen movement. In
 * that case the handle stays visible, points upward and explains the gesture
 * instead of disappearing or leaving an ambiguous tiny arrow.
 */
export function pullHandlePlacement(
  projectedNormal: ScreenVector,
  projectedPixels: number,
  fallbackPixelsPerUnit = PULL_HANDLE_FALLBACK_PX_PER_UNIT,
): PullHandlePlacement {
  const facingCamera = projectedPixels < PULL_ARROW_MIN_PIXELS
  const direction = facingCamera
    ? { x: 0, y: -1 }
    : normalizedScreenDirection(projectedNormal)

  return {
    direction,
    pixelsPerUnit: facingCamera ? fallbackPixelsPerUnit : projectedPixels,
    facingCamera,
    arrowAngleDeg: screenDirectionAngle(direction),
    label: PULL_FACE_LABEL,
    hint: facingCamera ? PULL_FACE_FACING_HINT : PULL_FACE_HINT,
  }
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
