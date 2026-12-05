/**
 * Occlusion test for Edit Points corner targets.
 *
 * A corner is only selectable when a small screen-space disc around its
 * projected position is not covered by nearer rendered geometry. Sampling a
 * centre point plus four cardinal offsets keeps silhouette and tangent points
 * (for example the cylinder front rim seen exactly edge-on in Top view)
 * selectable, while a back cap directly beneath the front rim is rejected.
 *
 * Depth is measured in camera/view space: `-z` after transforming a point by
 * the camera's inverse world matrix. A nearer surface occludes the corner when
 * it is closer by more than a small relative tolerance with an absolute floor.
 */

import * as THREE from 'three'

/** Relative share of the view depth added to the occlusion tolerance. */
export const OCCLUSION_RELATIVE_TOLERANCE = 0.002
/** Small absolute floor so shallow depths still get a usable tolerance. */
export const OCCLUSION_ABSOLUTE_TOLERANCE = 1e-4
/** Radius in CSS pixels of the screen-space sample disc around a corner. */
export const OCCLUSION_SAMPLE_RADIUS_PX = 2

export interface PointOcclusionOptions {
  /** Viewport width in CSS pixels, used to convert the sample disc to NDC. */
  viewportWidth: number
  /** Viewport height in CSS pixels. */
  viewportHeight: number
  /** Override the sample disc radius in CSS pixels. */
  sampleRadiusPx?: number
}

/** Depth tolerance for an occluder at the given absolute view depth. */
export function cornerDepthTolerance(depth: number): number {
  return Math.max(
    OCCLUSION_RELATIVE_TOLERANCE * Math.abs(depth),
    OCCLUSION_ABSOLUTE_TOLERANCE,
  )
}

/**
 * True when the nearest surface is closer than the corner by more than the
 * tolerance. A missing (non-finite) hit never occludes. Points at or behind
 * the camera are treated as hidden.
 */
export function isDepthOccluded(
  cornerDepth: number,
  nearestDepth: number,
  tolerance = cornerDepthTolerance(cornerDepth),
): boolean {
  if (!Number.isFinite(cornerDepth) || cornerDepth <= 0) {
    return true
  }
  if (!Number.isFinite(nearestDepth)) {
    return false
  }
  return nearestDepth < cornerDepth - tolerance
}

const SAMPLE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [OCCLUSION_SAMPLE_RADIUS_PX, 0],
  [-OCCLUSION_SAMPLE_RADIUS_PX, 0],
  [0, OCCLUSION_SAMPLE_RADIUS_PX],
  [0, -OCCLUSION_SAMPLE_RADIUS_PX],
]

/** Camera-space view depth for a world-space point. */
function viewDepth(
  world: THREE.Vector3,
  camera: THREE.Camera,
): number {
  return -world.clone().applyMatrix4(camera.matrixWorldInverse).z
}

/**
 * Decide whether a world-space corner is hidden behind nearer geometry.
 *
 * Each sample ray reports its nearest surface depth. Rays that miss entirely
 * are ignored; a ray that sees only the corner's own surface reports a depth
 * at or behind the corner and stays visible. If any sample is blocked by
 * nearer geometry the corner is rejected, which keeps hidden back targets out
 * of the point workflow while tangent front-rim corners remain selectable.
 * The caller must keep the camera `matrixWorldInverse` and the objects' world
 * matrices up to date.
 */
export function isPointOccluded(
  world: THREE.Vector3,
  camera: THREE.Camera,
  raycaster: THREE.Raycaster,
  objects: readonly THREE.Object3D[],
  options: PointOcclusionOptions,
): boolean {
  const { viewportWidth, viewportHeight } = options
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) {
    return false
  }

  const cornerDepth = viewDepth(world, camera)
  if (!Number.isFinite(cornerDepth) || cornerDepth <= 0) {
    return true
  }

  const projected = world.clone().project(camera)
  if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y)) {
    return true
  }

  const radius = options.sampleRadiusPx ?? OCCLUSION_SAMPLE_RADIUS_PX
  const offsets =
    radius === OCCLUSION_SAMPLE_RADIUS_PX
      ? SAMPLE_OFFSETS
      : SAMPLE_OFFSETS.map(
          ([dx, dy]) => [dx === 0 ? 0 : Math.sign(dx) * radius, dy === 0 ? 0 : Math.sign(dy) * radius] as const,
        )

  // Ignore the global near/far clipping so the depth comparison is exact.
  const previousNear = raycaster.near
  const previousFar = raycaster.far
  raycaster.near = 0
  raycaster.far = Number.POSITIVE_INFINITY

  let nearestAny = Number.POSITIVE_INFINITY
  let sawHit = false

  try {
    for (const [dx, dy] of offsets) {
      const ndc = new THREE.Vector2(
        projected.x + (dx * 2) / viewportWidth,
        projected.y - (dy * 2) / viewportHeight,
      )
      raycaster.setFromCamera(ndc, camera)

      let nearest = Number.POSITIVE_INFINITY
      for (const hit of raycaster.intersectObjects([...objects], false)) {
        if (hit.point === undefined) {
          continue
        }
        const depth = viewDepth(hit.point, camera)
        if (Number.isFinite(depth) && depth < nearest) {
          nearest = depth
        }
      }

      if (Number.isFinite(nearest)) {
        sawHit = true
        if (nearest < nearestAny) {
          nearestAny = nearest
        }
      }
    }
  } finally {
    raycaster.near = previousNear
    raycaster.far = previousFar
  }

  if (!sawHit) {
    return false
  }

  // A corner is selectable only while no sample in its small disc is covered
  // by nearer geometry. Tangent samples at the corner's own surface depth do
  // not occlude it, so a front rim stays visible; a back rim covered by the
  // front cap is rejected even when one boundary sample slips past a
  // triangulation seam.
  return isDepthOccluded(cornerDepth, nearestAny)
}
