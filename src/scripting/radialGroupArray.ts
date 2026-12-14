import * as THREE from 'three'
import type { Quaternion, Vec3 } from '../editor/document'

/** Parent-local rotation axes accepted by radial commands. */
export type RadialGroupAxis = 'x' | 'y' | 'z'

/** One computed copy placement for `radial-group-array`. */
export interface RadialGroupPlacement {
  /** Deterministic stable id `${idPrefix}-${step}`. */
  readonly id: string
  /** Step number inside the ring (1..count, never 0). */
  readonly step: number
  /** Parent-local copy-root position. */
  readonly position: Vec3
  /** Parent-local copy-root rotation. */
  readonly rotation: Quaternion
}

/** Source pose and ring parameters for {@link planRadialGroupPlacements}. */
export interface RadialGroupArrayPlanInput {
  /** Source group root position in its parent space. */
  readonly position: Vec3
  /** Source group root rotation in its parent space. */
  readonly rotation: Quaternion
  readonly axis: RadialGroupAxis
  /** Parent-local centre of rotation. */
  readonly pivot: Vec3
  /** Signed total sweep in degrees, |sweep| <= 360. */
  readonly sweepDegrees: number
  /** Total slots including the source slot when `includeSource` is true. */
  readonly count: number
  /** Initial angle offset in degrees added to every copy step angle. */
  readonly phaseDegrees?: number
  /** Compose the step axis rotation with the source rotation (default true). */
  readonly alignRotation?: boolean
  /** Step 0 is the existing source group (default true). */
  readonly includeSource?: boolean
  /** Stable id base; copies are `${idPrefix}-${step}`. */
  readonly idPrefix: string
}

const AXIS_VECTORS: Record<RadialGroupAxis, THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
}

/**
 * Compute the copy placements of one `radial-group-array` command with the
 * exact endpoint rules of `radial-array`:
 *
 * - Step `k` sits at `pivot + R(phase + k*stepAngle) * (source - pivot)`
 *   with `R` the right-handed rotation about `axis`.
 * - A complete circle (`|sweep| == 360`) divides the sweep by the total
 *   step count, so the last copy stops one step short of the seam and the
 *   first position is never duplicated.
 * - A partial arc (`|sweep| < 360`) divides by `totalSteps - 1`, so both
 *   endpoints are inclusive.
 * - `totalSteps` is `count` with `includeSource` (step 0 is the existing
 *   source and is never moved) and `count + 1` without it.
 * - `alignRotation` (default true) pre-multiplies the source rotation by
 *   the step axis rotation; false keeps the source rotation verbatim.
 *
 * The returned array never contains step 0: the included source is the
 * caller's existing group, not a copy. The function is pure and does not
 * inspect the document.
 */
export function planRadialGroupPlacements(
  input: RadialGroupArrayPlanInput,
): RadialGroupPlacement[] {
  const includeSource = input.includeSource !== false
  const alignRotation = input.alignRotation !== false
  const phaseDegrees = input.phaseDegrees ?? 0
  const totalSteps = includeSource ? input.count : input.count + 1
  const completeCircle = Math.abs(input.sweepDegrees) === 360
  const divisor = completeCircle ? totalSteps : totalSteps - 1
  const stepAngleDegrees = divisor > 0 ? input.sweepDegrees / divisor : 0
  const axisVector = AXIS_VECTORS[input.axis]
  const relative = new THREE.Vector3(
    input.position.x - input.pivot.x,
    input.position.y - input.pivot.y,
    input.position.z - input.pivot.z,
  )
  const sourceQuaternion = new THREE.Quaternion(
    input.rotation.x,
    input.rotation.y,
    input.rotation.z,
    input.rotation.w,
  )

  const firstStep = 1
  const lastStep = includeSource ? input.count - 1 : input.count
  const placements: RadialGroupPlacement[] = []
  for (let step = firstStep; step <= lastStep; step += 1) {
    const angleDegrees = phaseDegrees + step * stepAngleDegrees
    const angleRadians = (angleDegrees * Math.PI) / 180
    const axisRotation = new THREE.Quaternion().setFromAxisAngle(
      axisVector,
      angleRadians,
    )
    const rotated = relative.clone().applyQuaternion(axisRotation)
    const position = {
      x: input.pivot.x + rotated.x,
      y: input.pivot.y + rotated.y,
      z: input.pivot.z + rotated.z,
    }
    const composed = axisRotation.multiply(sourceQuaternion)
    const rotation = alignRotation
      ? normalizeRadialQuaternion(composed)
      : { ...input.rotation }
    placements.push({
      id: `${input.idPrefix}-${step}`,
      step,
      position,
      rotation,
    })
  }
  return placements
}

/** Normalize a quaternion to unit length; degenerate input stays as given. */
function normalizeRadialQuaternion(quaternion: THREE.Quaternion): Quaternion {
  const length = Math.hypot(
    quaternion.x,
    quaternion.y,
    quaternion.z,
    quaternion.w,
  )
  if (!Number.isFinite(length) || length <= 1e-12) {
    return {
      x: quaternion.x,
      y: quaternion.y,
      z: quaternion.z,
      w: quaternion.w,
    }
  }
  return {
    x: quaternion.x / length,
    y: quaternion.y / length,
    z: quaternion.z / length,
    w: quaternion.w / length,
  }
}
