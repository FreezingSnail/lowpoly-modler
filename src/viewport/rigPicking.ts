/**
 * Screen-space rig hit testing (vxdf.16).
 *
 * Picking is driven only by the explicit `hitTargets` descriptors published
 * by `RigOverlay`; bone lines, markers, labels and hit proxies themselves are
 * never raycast, so rig visuals can never steal mesh clicks. Positions are
 * projected with the active camera's own view/projection matrices, so
 * perspective and orthographic cameras, near/far clipping and viewport
 * resizes all use the same code path.
 *
 * Candidate rules:
 * - targets already hidden/isolated by the overlay are absent; locked targets
 *   are skipped here;
 * - an eligible joint hit always wins over a link hit (including links at a
 *   shared endpoint);
 * - among equal-screen-distance candidates the nearer camera depth wins,
 *   then the lexicographically smaller stable id;
 * - segments are clipped to the near/far planes before projection, so a bone
 *   crossing the near plane is only pickable on its visible portion and
 *   zero-length links never register.
 */

import type * as THREE from 'three'
import type { RigHitTarget, RigHitTargetKind } from './rigOverlay'

/** Default pointer hit radius around a joint, in CSS pixels. */
export const RIG_PICK_JOINT_RADIUS_PX = 12
/** Default pointer hit radius around a bone link, in CSS pixels. */
export const RIG_PICK_SEGMENT_RADIUS_PX = 8
/** Screen-distance tolerance used to resolve equal-distance ties, in pixels. */
export const RIG_PICK_TIE_EPSILON_PX = 1e-6

export interface RigPickOptions {
  /** Active viewport camera; its world/projection matrices are read. */
  readonly camera: THREE.Camera
  /** Viewport CSS width in pixels. */
  readonly width: number
  /** Viewport CSS height in pixels. */
  readonly height: number
  /** Pointer X in CSS pixels from the viewport's left edge. */
  readonly x: number
  /** Pointer Y in CSS pixels from the viewport's top edge. */
  readonly y: number
  /** Optional joint hit radius override in CSS pixels. */
  readonly jointRadiusPx?: number
  /** Optional segment hit radius override in CSS pixels. */
  readonly segmentRadiusPx?: number
}

export interface RigPickResult {
  /** Stable joint id or `segment:<childJointId>` id. */
  readonly id: string
  readonly kind: RigHitTargetKind
  readonly jointId: string
  /** Stable segment/end-guide id for segment & end-guide hits; null for joint hits. */
  readonly segmentId: string | null
  readonly parentJointId: string | null
  readonly name: string
  /** Screen-space distance from the pointer in CSS pixels. */
  readonly distancePx: number
}

interface ProjectedPoint {
  readonly x: number
  readonly y: number
  readonly depth: number
}

interface Candidate {
  readonly target: RigHitTarget
  readonly distance: number
  readonly depth: number
}

const DEPTH_TIE_EPSILON = 1e-6
const DEGENERATE_SEGMENT_LENGTH = 1e-9
const CLIP_EPSILON = 1e-15

function positiveRadius(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback
}

function projectViewPoint(
  vx: number,
  vy: number,
  vz: number,
  projection: ArrayLike<number>,
  width: number,
  height: number,
): ProjectedPoint | null {
  const w =
    projection[3]! * vx +
    projection[7]! * vy +
    projection[11]! * vz +
    projection[15]!
  if (!(w > 1e-12) || !Number.isFinite(w)) {
    return null
  }
  const cx =
    projection[0]! * vx +
    projection[4]! * vy +
    projection[8]! * vz +
    projection[12]!
  const cy =
    projection[1]! * vx +
    projection[5]! * vy +
    projection[9]! * vz +
    projection[13]!
  const ndcX = cx / w
  const ndcY = cy / w
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) {
    return null
  }
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (1 - (ndcY * 0.5 + 0.5)) * height,
    depth: -vz,
  }
}

function projectWorldPoint(
  point: Readonly<{ x: number; y: number; z: number }>,
  view: ArrayLike<number>,
  projection: ArrayLike<number>,
  near: number,
  far: number,
  width: number,
  height: number,
): ProjectedPoint | null {
  const px = point.x
  const py = point.y
  const pz = point.z
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
    return null
  }
  const vx = view[0]! * px + view[4]! * py + view[8]! * pz + view[12]!
  const vy = view[1]! * px + view[5]! * py + view[9]! * pz + view[13]!
  const vz = view[2]! * px + view[6]! * py + view[10]! * pz + view[14]!
  if (
    !Number.isFinite(vx) ||
    !Number.isFinite(vy) ||
    !Number.isFinite(vz) ||
    !(vz <= -near) ||
    vz < -far
  ) {
    return null
  }
  return projectViewPoint(vx, vy, vz, projection, width, height)
}

function isBetterCandidate(
  distance: number,
  depth: number,
  id: string,
  best: Candidate | null,
): boolean {
  if (best === null) {
    return true
  }
  if (distance < best.distance - RIG_PICK_TIE_EPSILON_PX) {
    return true
  }
  if (distance > best.distance + RIG_PICK_TIE_EPSILON_PX) {
    return false
  }
  if (depth < best.depth - DEPTH_TIE_EPSILON) {
    return true
  }
  if (depth > best.depth + DEPTH_TIE_EPSILON) {
    return false
  }
  return id < best.target.id
}

function clipSegmentToViewRange(
  az: number,
  dz: number,
  near: number,
  far: number,
): { readonly t0: number; readonly t1: number } | null {
  let t0 = 0
  let t1 = 1
  // Near plane: z <= -near.
  if (Math.abs(dz) <= CLIP_EPSILON) {
    if (az > -near) {
      return null
    }
  } else {
    const t = (-near - az) / dz
    if (dz > 0) {
      if (t < t1) {
        t1 = t
      }
    } else if (t > t0) {
      t0 = t
    }
  }
  if (t0 > t1) {
    return null
  }
  // Far plane: z >= -far (only when the camera has a finite far plane).
  if (Number.isFinite(far)) {
    if (Math.abs(dz) <= CLIP_EPSILON) {
      if (az < -far) {
        return null
      }
    } else {
      const t = (-far - az) / dz
      if (dz > 0) {
        if (t > t0) {
          t0 = t
        }
      } else if (t < t1) {
        t1 = t
      }
    }
    if (t0 > t1) {
      return null
    }
  }
  if (t1 < 0 || t0 > 1) {
    return null
  }
  t0 = Math.max(0, Math.min(1, t0))
  t1 = Math.max(0, Math.min(1, t1))
  if (t1 < t0) {
    return null
  }
  return { t0, t1 }
}

function toPickResult(target: RigHitTarget, distancePx: number): RigPickResult {
  return {
    id: target.id,
    kind: target.kind,
    jointId: target.jointId,
    segmentId: target.kind === 'joint' ? null : target.id,
    parentJointId: target.parentJointId,
    name: target.name,
    distancePx,
  }
}

/**
 * Pick the best eligible rig target under a pointer given in viewport CSS
 * pixels. Returns null when nothing is in range or the viewport/camera input
 * is unusable. Pure: only refreshes the camera's world matrices.
 */
export function pickRigTarget(
  targets: readonly RigHitTarget[],
  options: RigPickOptions,
): RigPickResult | null {
  const { camera, width, height, x: pointerX, y: pointerY } = options
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(pointerX) ||
    !Number.isFinite(pointerY)
  ) {
    return null
  }
  const jointRadius = positiveRadius(
    options.jointRadiusPx,
    RIG_PICK_JOINT_RADIUS_PX,
  )
  const segmentRadius = positiveRadius(
    options.segmentRadiusPx,
    RIG_PICK_SEGMENT_RADIUS_PX,
  )

  camera.updateWorldMatrix(true, false)
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert()
  const view = camera.matrixWorldInverse.elements
  const projection = camera.projectionMatrix.elements
  const cameraRange = camera as THREE.Camera & {
    readonly near?: unknown
    readonly far?: unknown
  }
  const nearValue = cameraRange.near
  const farValue = cameraRange.far
  const near =
    typeof nearValue === 'number' && Number.isFinite(nearValue) && nearValue > 0
      ? nearValue
      : 1e-6
  const far =
    typeof farValue === 'number' &&
    Number.isFinite(farValue) &&
    farValue > near
      ? farValue
      : Infinity

  let bestJoint: Candidate | null = null
  let bestSegment: Candidate | null = null
  let bestEndGuide: Candidate | null = null

  for (const target of targets) {
    if (target.locked) {
      continue
    }
    if (target.kind === 'joint' || target.kind === 'end-guide') {
      const projected = projectWorldPoint(
        target.kind === 'end-guide' ? target.to : target.from,
        view,
        projection,
        near,
        far,
        width,
        height,
      )
      if (projected === null) {
        continue
      }
      const distance = Math.hypot(
        projected.x - pointerX,
        projected.y - pointerY,
      )
      if (distance > jointRadius + 1e-9) {
        continue
      }
      if (target.kind === 'end-guide') {
        if (isBetterCandidate(distance, projected.depth, target.id, bestEndGuide)) {
          bestEndGuide = { target, distance, depth: projected.depth }
        }
      } else if (
        isBetterCandidate(
          distance,
          projected.depth,
          target.id,
          bestJoint,
        )
      ) {
        bestJoint = { target, distance, depth: projected.depth }
      }
      continue
    }

    const fx = target.from.x
    const fy = target.from.y
    const fz = target.from.z
    const tx = target.to.x
    const ty = target.to.y
    const tz = target.to.z
    if (
      !Number.isFinite(fx) ||
      !Number.isFinite(fy) ||
      !Number.isFinite(fz) ||
      !Number.isFinite(tx) ||
      !Number.isFinite(ty) ||
      !Number.isFinite(tz)
    ) {
      continue
    }
    if (Math.hypot(tx - fx, ty - fy, tz - fz) <= DEGENERATE_SEGMENT_LENGTH) {
      continue
    }
    const ax = view[0]! * fx + view[4]! * fy + view[8]! * fz + view[12]!
    const ay = view[1]! * fx + view[5]! * fy + view[9]! * fz + view[13]!
    const az = view[2]! * fx + view[6]! * fy + view[10]! * fz + view[14]!
    const bx = view[0]! * tx + view[4]! * ty + view[8]! * tz + view[12]!
    const by = view[1]! * tx + view[5]! * ty + view[9]! * tz + view[13]!
    const bz = view[2]! * tx + view[6]! * ty + view[10]! * tz + view[14]!
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz)
    ) {
      continue
    }
    const clipped = clipSegmentToViewRange(az, bz - az, near, far)
    if (clipped === null) {
      continue
    }
    const dax = bx - ax
    const day = by - ay
    const daz = bz - az
    const acx = ax + dax * clipped.t0
    const acy = ay + day * clipped.t0
    const acz = az + daz * clipped.t0
    const bcx = ax + dax * clipped.t1
    const bcy = ay + day * clipped.t1
    const bcz = az + daz * clipped.t1
    const projectedA = projectViewPoint(
      acx,
      acy,
      acz,
      projection,
      width,
      height,
    )
    const projectedB = projectViewPoint(
      bcx,
      bcy,
      bcz,
      projection,
      width,
      height,
    )
    if (projectedA === null || projectedB === null) {
      continue
    }
    const abx = projectedB.x - projectedA.x
    const aby = projectedB.y - projectedA.y
    const lengthSq = abx * abx + aby * aby
    let s = 0
    if (lengthSq > 1e-12) {
      s =
        ((pointerX - projectedA.x) * abx +
          (pointerY - projectedA.y) * aby) /
        lengthSq
      s = Math.max(0, Math.min(1, s))
    }
    const closestX = projectedA.x + abx * s
    const closestY = projectedA.y + aby * s
    const distance = Math.hypot(closestX - pointerX, closestY - pointerY)
    if (distance > segmentRadius + 1e-9) {
      continue
    }
    const depth = projectedA.depth + (projectedB.depth - projectedA.depth) * s
    if (
      isBetterCandidate(distance, depth, target.id, bestSegment)
    ) {
      bestSegment = { target, distance, depth }
    }
  }

  if (bestJoint !== null) {
    return toPickResult(bestJoint.target, bestJoint.distance)
  }
  if (bestEndGuide !== null) {
    return toPickResult(bestEndGuide.target, bestEndGuide.distance)
  }
  if (bestSegment !== null) {
    return toPickResult(bestSegment.target, bestSegment.distance)
  }
  return null
}
