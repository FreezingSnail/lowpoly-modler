/**
 * Pure bounds and orthographic-fitting math for one turntable capture.
 *
 * The live editor camera is represented by two angles captured when an export
 * starts: a scene heading that places frame zero in the current view direction
 * and a tilt that becomes the fixed camera pitch. The model then rotates about
 * world +Y through a pivot at the centre of the visible posed bounds in X/Z
 * and at the bottom of those bounds in Y.
 *
 * All requested angles are projected into the same camera basis before the
 * view is fitted, so every frame uses one pixel scale, one projected centre
 * and one orthographic frustum. This keeps an offset hierarchy or a tall/wide
 * silhouette from breathing during the turn.
 */

import * as THREE from 'three'
import {
  createPartWorldMatrix,
  derivePartGeometry,
  type PoseOverrideMap,
} from '../viewport/meshGeometry'
import type { ProjectDocument } from '../editor/document'

const EMPTY_HIDDEN_PART_IDS: ReadonlySet<string> = new Set<string>()
const Y_AXIS = new THREE.Vector3(0, 1, 0)

/**
 * Fraction of the shortest cell axis reserved on each side. A 64 px cell gets
 * a two-pixel margin; cells below four pixels have no room for one.
 */
export const TURNTABLE_EDGE_MARGIN_RATIO = 1 / 32

/** Reserved transparent border for one cell, in pixels on each side. */
export function turntableEdgeMargin(
  cellWidth: number,
  cellHeight: number,
): number {
  const shortest = Math.min(cellWidth, cellHeight)
  if (!Number.isFinite(shortest) || shortest < 4) {
    return 0
  }

  const desired = Math.max(
    1,
    Math.floor(shortest * TURNTABLE_EDGE_MARGIN_RATIO),
  )
  return Math.min(desired, Math.floor((shortest - 1) / 2))
}

/**
 * World bounds of the visible posed geometry. Hidden parts are skipped and
 * sampled pose overrides are applied exactly as the viewport composes them.
 * Returns null when the document has no visible geometry.
 */
export function visiblePosedBounds(
  document: ProjectDocument,
  hiddenPartIds: ReadonlySet<string> = EMPTY_HIDDEN_PART_IDS,
  poseOverrides?: PoseOverrideMap,
): THREE.Box3 | null {
  return createPosedBoundsSampler(document, hiddenPartIds)(poseOverrides)
}

/** One immutable capture snapshot. Rigid animation changes matrices only.
 * Retain just the position attributes for this scan, never GPU resources. */
export function createPosedBoundsSampler(
  document: ProjectDocument,
  hiddenPartIds: ReadonlySet<string>,
): (poses?: PoseOverrideMap) => THREE.Box3 | null {
  const meshes = document.parts
    .filter(part => !hiddenPartIds.has(part.id))
    .map(part => {
      const { geometry } = derivePartGeometry(part)
      try {
        return { part, positions: geometry.getAttribute('position') }
      } finally {
        geometry.dispose()
      }
    })
  const point = new THREE.Vector3()
  return poses => {
    const bounds = new THREE.Box3()
    for (const { part, positions } of meshes) {
      const matrix = createPartWorldMatrix(part, document, poses)
      for (let index = 0; index < positions.count; index += 1) {
        point.fromBufferAttribute(positions, index).applyMatrix4(matrix)
        bounds.expandByPoint(point)
      }
    }
    return bounds.isEmpty() ? null : bounds
  }
}

/** Camera basis for a fixed editor-style tilt with zero camera yaw. */
export interface TurntableCameraBasis {
  readonly forward: THREE.Vector3
  readonly right: THREE.Vector3
  readonly up: THREE.Vector3
}

/** Unit basis vectors for the fixed export camera at one tilt. */
export function turntableCameraBasis(
  tiltDegrees: number,
): TurntableCameraBasis {
  if (!Number.isFinite(tiltDegrees)) {
    throw new RangeError(
      `Turntable tilt must be a finite number; received ${tiltDegrees}.`,
    )
  }

  const tilt = THREE.MathUtils.degToRad(tiltDegrees)
  const cosTilt = Math.cos(tilt)
  const sinTilt = Math.sin(tilt)

  return {
    forward: new THREE.Vector3(0, sinTilt, -cosTilt),
    right: new THREE.Vector3(1, 0, 0),
    up: new THREE.Vector3(0, cosTilt, sinTilt),
  }
}

/** Screen-space bounds over every requested angle. */
export interface TurntableProjectedBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  width: number
  height: number
}

function boxCorners(bounds: THREE.Box3): THREE.Vector3[] {
  return [
    new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.min.z),
    new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.max.z),
    new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.min.z),
    new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.max.z),
    new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.min.z),
    new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.max.z),
    new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.min.z),
    new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.max.z),
  ]
}

/**
 * Project every rotated bounds corner into the fixed camera basis. The result
 * is expressed relative to the world pivot, so `0` is the projected pivot.
 */
export function projectedTurntableBounds(
  bounds: THREE.Box3,
  pivot: THREE.Vector3,
  tiltDegrees: number,
  anglesDegrees: readonly number[],
): TurntableProjectedBounds {
  if (bounds.isEmpty()) {
    throw new RangeError('Cannot project empty turntable bounds.')
  }
  if (anglesDegrees.length === 0) {
    throw new RangeError('Cannot fit a turntable without shot angles.')
  }

  const { right, up } = turntableCameraBasis(tiltDegrees)
  const corners = boxCorners(bounds)
  const rotated = new THREE.Vector3()

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const angleDegrees of anglesDegrees) {
    if (!Number.isFinite(angleDegrees)) {
      throw new RangeError(
        `Turntable angle must be finite; received ${angleDegrees}.`,
      )
    }

    const angle = THREE.MathUtils.degToRad(angleDegrees)
    for (const corner of corners) {
      rotated
        .copy(corner)
        .sub(pivot)
        .applyAxisAngle(Y_AXIS, angle)

      const x = rotated.dot(right)
      const y = rotated.dot(up)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  }
}

/** One fixed orthographic framing reused by every turntable frame. */
export interface TurntableFraming {
  /** Rotation centre: bounds centre in X/Z, bottom of the bounds in Y. */
  readonly pivot: THREE.Vector3
  /** Device-independent pixel scale shared by all frames. */
  readonly pixelsPerUnit: number
  /** Projected union centre, expressed relative to the projected pivot. */
  readonly projectedCenterX: number
  readonly projectedCenterY: number
  /** Transparent margin reserved on each side of the cell. */
  readonly marginPixels: number
  readonly cellWidth: number
  readonly cellHeight: number
  /** Orthographic half-extents in world units. */
  readonly halfWidth: number
  readonly halfHeight: number
  readonly near: number
  readonly far: number
  readonly cameraPosition: THREE.Vector3
  readonly focus: THREE.Vector3
  readonly anglesDegrees: readonly number[]
  readonly projected: TurntableProjectedBounds
}

export interface TurntableFramingInput {
  bounds: THREE.Box3
  tiltDegrees: number
  anglesDegrees: readonly number[]
  cellWidth: number
  cellHeight: number
  /**
   * Multiplier on the fitted pixels-per-unit (render_scene zoom/(1+padding)).
   * Default 1 keeps the legacy tight fit byte-for-byte.
   */
  pixelsPerUnitScale?: number
}

/**
 * Fit one orthographic camera to the union of every rotated angle.
 *
 * The margin is reserved before the scale is chosen. A degenerate axis falls
 * back to the other axis; completely flat point-like bounds are rejected.
 */
export function planTurntableFraming(
  input: TurntableFramingInput,
): TurntableFraming {
  if (!Number.isInteger(input.cellWidth) || input.cellWidth < 1) {
    throw new RangeError(
      `Turntable cell width must be a positive integer; received ${input.cellWidth}.`,
    )
  }
  if (!Number.isInteger(input.cellHeight) || input.cellHeight < 1) {
    throw new RangeError(
      `Turntable cell height must be a positive integer; received ${input.cellHeight}.`,
    )
  }
  if (input.bounds.isEmpty()) {
    throw new RangeError('Cannot frame empty turntable bounds.')
  }

  const basis = turntableCameraBasis(input.tiltDegrees)
  const pivot = input.bounds.getCenter(new THREE.Vector3())
  pivot.y = input.bounds.min.y

  const projected = projectedTurntableBounds(
    input.bounds,
    pivot,
    input.tiltDegrees,
    input.anglesDegrees,
  )
  const marginPixels = turntableEdgeMargin(
    input.cellWidth,
    input.cellHeight,
  )
  const usableWidth = input.cellWidth - marginPixels * 2
  const usableHeight = input.cellHeight - marginPixels * 2

  if (usableWidth < 1 || usableHeight < 1) {
    throw new RangeError(
      'Turntable cell is too small to reserve an edge margin.',
    )
  }

  const scaleCandidates: number[] = []
  if (projected.width > Number.EPSILON) {
    scaleCandidates.push(usableWidth / projected.width)
  }
  if (projected.height > Number.EPSILON) {
    scaleCandidates.push(usableHeight / projected.height)
  }
  if (scaleCandidates.length === 0) {
    throw new RangeError(
      'Cannot frame degenerate turntable bounds with no extent.',
    )
  }

  const pixelsPerUnitScale = input.pixelsPerUnitScale ?? 1
  if (!Number.isFinite(pixelsPerUnitScale) || pixelsPerUnitScale <= 0) {
    throw new RangeError(
      `Turntable framing scale must be finite and positive; received ${pixelsPerUnitScale}.`,
    )
  }
  const pixelsPerUnit = Math.min(...scaleCandidates) * pixelsPerUnitScale
  const projectedCenterX = (projected.minX + projected.maxX) / 2
  const projectedCenterY = (projected.minY + projected.maxY) / 2

  const focus = pivot
    .clone()
    .addScaledVector(basis.right, projectedCenterX)
    .addScaledVector(basis.up, projectedCenterY)

  // Depth is measured from the projected centre along the camera forward
  // axis. Pushing the camera beyond the maximum depth keeps all corners in
  // front of the near plane regardless of the model's placement.
  const corners = boxCorners(input.bounds)
  const depth = new THREE.Vector3()
  let maxAbsDepth = 0
  let minDepth = Number.POSITIVE_INFINITY
  let maxDepth = Number.NEGATIVE_INFINITY

  for (const cornerstone of corners) {
    depth.copy(cornerstone).sub(focus)
    const along = depth.dot(basis.forward)
    maxAbsDepth = Math.max(maxAbsDepth, Math.abs(along))
    minDepth = Math.min(minDepth, along)
    maxDepth = Math.max(maxDepth, along)
  }

  const depthSpan = Math.max(1, maxDepth - minDepth)
  const distance = maxAbsDepth + depthSpan + 1
  const cameraPosition = focus
    .clone()
    .addScaledVector(basis.forward, -distance)
  const near = 0.01
  const far = distance + maxDepth + depthSpan + 1

  return {
    pivot,
    pixelsPerUnit,
    projectedCenterX,
    projectedCenterY,
    marginPixels,
    cellWidth: input.cellWidth,
    cellHeight: input.cellHeight,
    halfWidth: input.cellWidth / (2 * pixelsPerUnit),
    halfHeight: input.cellHeight / (2 * pixelsPerUnit),
    near,
    far,
    cameraPosition,
    focus,
    anglesDegrees: [...input.anglesDegrees],
    projected,
  }
}
