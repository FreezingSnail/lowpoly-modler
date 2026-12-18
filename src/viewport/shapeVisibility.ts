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

/** Optional deterministic work counters for tests and viewport diagnostics. */
export interface PointOcclusionCounters {
  /** One increment per sample ray cast around a corner (five by default). */
  samples: number
  /** Total raw intersections returned by the raycaster across samples. */
  intersections: number
}

/** Conservative raycast seam supplied by the caller (e.g. DocumentScene). */
export type OcclusionRaycast = (
  raycaster: THREE.Raycaster,
  objects: readonly THREE.Object3D[],
) => THREE.Intersection[]

export interface PointOcclusionOptions {
  /** Viewport width in CSS pixels, used to convert the sample disc to NDC. */
  viewportWidth: number
  /** Viewport height in CSS pixels. */
  viewportHeight: number
  /** Override the sample disc radius in CSS pixels. */
  sampleRadiusPx?: number
  /** Optional work counters incremented as samples are cast. */
  counters?: PointOcclusionCounters
  /**
   * Optional bounds-filtered raycast implementation. When omitted the
   * shared raycaster's exhaustive `intersectObjects(objects, false)` runs.
   */
  raycast?: OcclusionRaycast
  /**
   * Stop casting the remaining sample offsets once one sample already proves
   * occlusion. Equivalent to the all-sample Boolean rule but cheaper for
   * hidden corners; set false for an exhaustive reference comparison.
   * Defaults to true.
   */
  earlyTermination?: boolean
}

/** Pure inputs that determine cached corner occlusion for one selected part. */
export interface CornerVisibilityKeyInputs {
  partId: string
  /** Incremented whenever documents, poses, visibility or renderers change. */
  occluderVersion: number
  pointEditing: boolean
  viewportWidth: number
  viewportHeight: number
  pixelRatio: number
  cameraViewMatrix: readonly number[]
  cameraProjectionMatrix: readonly number[]
  sampleRadiusPx?: number
}

/**
 * Stable cache key covering every input that can change corner visibility:
 * selected part and occluder world/visibility generation, point mode, viewport
 * CSS size and DPR, camera view/projection matrices and the sample radius.
 * Selection styling (selected corner ids, hover face) is deliberately absent,
 * so changing only styling reuses cached occlusion.
 */
export function cornerVisibilityCacheKey(
  inputs: CornerVisibilityKeyInputs,
): string {
  const radius = inputs.sampleRadiusPx ?? OCCLUSION_SAMPLE_RADIUS_PX
  return [
    inputs.partId,
    `v${inputs.occluderVersion}`,
    inputs.pointEditing ? 'points' : 'faces',
    `${inputs.viewportWidth}x${inputs.viewportHeight}@${inputs.pixelRatio}`,
    `r${radius}`,
    inputs.cameraViewMatrix.join(','),
    inputs.cameraProjectionMatrix.join(','),
  ].join('|')
}

/** Last-value cache for one selected part's corner occlusion map. */
export class CornerOcclusionCache {
  private key: string | null = null
  private values: ReadonlyMap<string, boolean> = new Map()

  get cachedKey(): string | null {
    return this.key
  }

  get(key: string): ReadonlyMap<string, boolean> | null {
    return this.key === key ? this.values : null
  }

  set(key: string, values: ReadonlyMap<string, boolean>): void {
    this.key = key
    this.values = new Map(values)
  }

  clear(): void {
    this.key = null
    this.values = new Map()
  }
}

/** Inputs for evaluating each corner of a selected part against the scene. */
export interface CornerOcclusionQuery {
  vertexIds: readonly string[]
  worldOf: (vertexId: string) => THREE.Vector3
  /** Screen/projection visibility gate; hidden corners are never raycast. */
  isVisible?: (vertexId: string, world: THREE.Vector3) => boolean
  camera: THREE.Camera
  raycaster: THREE.Raycaster
  objects: readonly THREE.Object3D[]
  viewportWidth: number
  viewportHeight: number
  sampleRadiusPx?: number
  counters?: PointOcclusionCounters
  /** Optional conservative candidate-filtered raycast seam. */
  raycast?: OcclusionRaycast
  /** Defaults to true; false forces all five sample offsets per corner. */
  earlyTermination?: boolean
}

/**
 * Evaluate occlusion for each requested corner. Corners rejected by the
 * visibility gate are recorded as not occluded (they are hidden separately)
 * and cast no rays.
 */
export function queryCornerOcclusion(
  query: CornerOcclusionQuery,
): Map<string, boolean> {
  const options: PointOcclusionOptions = {
    viewportWidth: query.viewportWidth,
    viewportHeight: query.viewportHeight,
    ...(query.sampleRadiusPx === undefined
      ? {}
      : { sampleRadiusPx: query.sampleRadiusPx }),
    ...(query.counters === undefined ? {} : { counters: query.counters }),
    ...(query.raycast === undefined ? {} : { raycast: query.raycast }),
    ...(query.earlyTermination === undefined
      ? {}
      : { earlyTermination: query.earlyTermination }),
  }
  const results = new Map<string, boolean>()
  for (const vertexId of query.vertexIds) {
    const world = query.worldOf(vertexId)
    const visible =
      query.isVisible === undefined ? true : query.isVisible(vertexId, world)
    const occluded =
      visible &&
      isPointOccluded(
        world,
        query.camera,
        query.raycaster,
        query.objects,
        options,
      )
    results.set(vertexId, occluded)
  }
  return results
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
  const targets = objects
  const counters = options.counters
  const earlyTermination = options.earlyTermination !== false

  try {
    for (const [dx, dy] of offsets) {
      const ndc = new THREE.Vector2(
        projected.x + (dx * 2) / viewportWidth,
        projected.y - (dy * 2) / viewportHeight,
      )
      raycaster.setFromCamera(ndc, camera)
      if (counters !== undefined) {
        counters.samples += 1
      }

      const hits =
        options.raycast === undefined
          ? raycaster.intersectObjects(targets as THREE.Object3D[], false)
          : options.raycast(raycaster, targets)
      if (counters !== undefined) {
        counters.intersections += hits.length
      }

      let nearest = Number.POSITIVE_INFINITY
      for (const hit of hits) {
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
        // Any sample nearer than the corner's tolerance already proves the
        // corner occluded; terminating yields the same Boolean as scanning
        // every offset while avoiding remaining rays for hidden corners.
        if (earlyTermination && isDepthOccluded(cornerDepth, nearest)) {
          return true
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
