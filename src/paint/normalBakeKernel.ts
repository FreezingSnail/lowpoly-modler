/**
 * Deterministic geometry-to-normal bake kernel (8ya.1).
 *
 * Worker-safe pure kernel: no THREE, no document types. The caller packs
 * world-space source triangles and world-space receiver triangles (with
 * document image-space UVs; the single flip to renderer lower-left UVs
 * happens once in `derivePartGeometry`, and this kernel works in document
 * image space like the GLB exporter) into flat arrays; this module
 * rasterizes receiver UV triangles at page resolution,
 * casts a ray from each sample along the receiver interpolated corner
 * normal and accepts the first visible outward-facing source surface
 * (interpolated source normal in the same hemisphere as the receiver
 * normal) within an explicit distance, found through a uniform spatial
 * grid; back-facing underside/contact hits are ignored (8ya.4), and the
 * accepted hit normal is expressed in the receiver tangent frame.
 *
 * Tangent frame contract (shared with the viewport shader and the GLB
 * exporter): `T` is the world +u gradient orthogonalized against the
 * interpolated receiver corner normal; the effective bitangent is
 * `cross(N, T) * w` where `w` is the sign of `cross(N, T) · rawB` against
 * the raw +v gradient (`computeExportTangents` in `exportNormals.ts`).
 * Stored texels are canonical OpenGL tangent-space normals (+X right,
 * +Y along +v, +Z out), top-row-first RGBA, neutral (128,128,255) outside
 * mapped coverage. Degenerate UV triangles fall back to neutral and are
 * counted; nothing here allocates before the budget preflight passes.
 */

export type NormalBakeErrorCode =
  | 'invalid-input'
  | 'budget-exceeded'
  | 'conflict'
  | 'cancelled'
  | 'worker-error'
  | 'timeout'
  | 'stale'

export interface NormalBakeLimits {
  /** Max source triangles accepted before any raster allocation. */
  maxSourceTriangles: number
  /** Max receiver triangles (summed over pages) before allocation. */
  maxReceiverTriangles: number
  /** Max total output texels (sum of page areas) before allocation. */
  maxOutputTexels: number
  /** Max supersampled raster samples (upper-bound estimate). */
  maxSamples: number
  /** Max output pages per job. */
  maxPages: number
}

export const NORMAL_BAKE_DEFAULT_LIMITS: NormalBakeLimits = Object.freeze({
  maxSourceTriangles: 300_000,
  maxReceiverTriangles: 200_000,
  maxOutputTexels: 4_194_304,
  maxSamples: 32_000_000,
  // 24 (was 16): measured expanded frigate receiver set spans 22
  // pages (hull page + per-plate livery pages + atlas) in one dorsal
  // run; texel/sample budgets above remain the resource guards.
  maxPages: 24,
})

export function resolveNormalBakeLimits(
  overrides?: Partial<NormalBakeLimits>,
): NormalBakeLimits {
  const merged = { ...NORMAL_BAKE_DEFAULT_LIMITS, ...(overrides ?? {}) }
  for (const key of Object.keys(NORMAL_BAKE_DEFAULT_LIMITS) as Array<
    keyof NormalBakeLimits
  >) {
    const value = merged[key]
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(
        `Normal bake limit "${key}" must be a positive safe integer, received ${value}.`,
      )
    }
  }
  return merged
}

/** Floats per packed receiver triangle: pos9 + normal9 + uv6 + faceOrdinal1. */
export const NORMAL_BAKE_RECEIVER_STRIDE = 25

export interface NormalBakePageRequest {
  textureId: string
  width: number
  height: number
  /** Packed receiver triangles, stride {@link NORMAL_BAKE_RECEIVER_STRIDE}. */
  triangles: Float32Array
}

export type NormalBakeExecutor = 'typescript' | 'wasm' | 'native'

export interface NormalBakeKernelRequest {
  type: 'geometry-normal-bake'
  requestId: number
  /**
   * Executor switch (lowpoly-modler-a8h.11/a8h.13). Omitted keeps the direct
   * TypeScript kernel; `wasm` asks the worker to run the portable Rust bake
   * crate and fall back to TypeScript when the local Wasm assets are
   * unavailable. Ignored by the pure kernel. The web host runner selects
   * `wasm` by default; the desktop host runner uses native IPC with a
   * TypeScript worker fallback.
   */
  executor?: NormalBakeExecutor
  /** World-space projection search radius; finite and > 0. */
  projectionDistance: number
  /** Sub-samples per axis per texel (1..4); shallow bevels average cleanly. */
  supersample: number
  /** Gutter texels to extend island edge hits into (0..16). */
  gutter: number
  /** World positions, 9 floats per source triangle. */
  sourcePositions: Float32Array
  /** World corner normals (interpolated at hits), 9 floats per triangle. */
  sourceNormals: Float32Array
  pages: NormalBakePageRequest[]
  /**
   * When true, the result also lists the source triangle indices that were
   * hit (used) and hit ambiguously, for source-coverage eligibility (8ya.3).
   * Sorted ascending; omitted (empty) otherwise.
   */
  reportSourceUsage?: boolean
}

export interface NormalBakePageStats {
  textureId: string
  width: number
  height: number
  receiverTriangles: number
  degenerateReceiverTriangles: number
  mappedTexels: number
  hitTexels: number
  missTexels: number
  gutterTexels: number
  conflictTexels: number
  /** Texels shared by >1 receiver face whose surface samples and resulting
   * tangent normals agreed (equivalent overlap, 8ya.3). */
  equivalentOverlapTexels: number
  ambiguousSamples: number
  samples: number
}

export type NormalBakeKernelResult =
  | {
      ok: true
      pages: Array<{
        textureId: string
        width: number
        height: number
        /** Top-row-first RGBA tangent-space normals, alpha opaque. */
        pixels: Uint8ClampedArray
        stats: NormalBakePageStats
      }>
      sourceTriangles: number
      sourceTrianglesUsed: number
      degenerateSourceTriangles: number
      ambiguousSamples: number
      /** Present only when `reportSourceUsage` was set (8ya.3 coverage). */
      usedSourceTriangleIndices?: number[]
      ambiguousSourceTriangleIndices?: number[]
      /**
       * Per-source-triangle first-hit sample counts (8ya.4 follow-up),
       * parallel to source triangle order; present only with
       * `reportSourceUsage`.
       */
      sourceTriangleFirstHitCounts?: number[]
      /**
       * Per-source-triangle outward-facing ray-through sample counts
       * (any facing intersection along a receiver ray, first or
       * occluded behind another facing hit); present only with
       * `reportSourceUsage`. first/through estimates the sampled
       * visible fraction of a triangle.
       */
      sourceTriangleThroughCounts?: number[]
    }
  | {
      ok: false
      code: NormalBakeErrorCode
      message: string
      pages?: NormalBakePageStats[]
    }

/**
 * Deterministic per-invocation spatial query counters (lowpoly-modler-a8h.4
 * test seam). Only the previous query's six integer cell bounds and ordered
 * bucket references are reused; narrow-phase ray tests, visited stamps,
 * large-triangle candidates, source-usage counts and tie handling always
 * run again for every query.
 */
export interface NormalBakeQueryCounters {
  /** Receiver sample ray queries issued. */
  queries: number
  /** Queries reusing the previous six bounds' ordered bucket refs. */
  bucketCacheHits: number
  /** Queries that invalidated the cache and performed a lookup pass. */
  bucketCacheMisses: number
  /** Fresh spatial-grid lookup passes (first query or bounds changed). */
  bucketLookupPasses: number
  /** Map.get calls for cell keys (fresh passes only). */
  gridBucketLookups: number
  /** Ordered bucket references iterated (cached + fresh). */
  bucketReferencesIterated: number
  /** Bucket entries iterated (cached + fresh). */
  bucketEntriesIterated: number
  /** Source candidates offered to narrow-phase consideration. */
  candidateVisits: number
  /** Candidate visits skipped by per-sample visited stamps. */
  visitedStampsSkipped: number
  /** Exact rayTriangle narrow-phase invocations. */
  narrowRayTests: number
  /** Oversize source-list candidates considered on every query. */
  largeTriangleCandidates: number
}

export interface NormalBakeKernelOptions {
  limits?: NormalBakeLimits
  signal?: AbortSignal
  /**
   * Test seam: when false every query performs fresh grid lookups instead
   * of reusing the previous equal-bounds bucket references. Defaults true.
   */
  cacheSpatialBuckets?: boolean
  /** Test seam: observe deterministic query counters after this invocation. */
  onQueryCounters?: (counters: NormalBakeQueryCounters) => void
}

const NEUTRAL_R = 128
const NEUTRAL_G = 128
const NEUTRAL_B = 255

function encodeComponent(component: number): number {
  const clamped = Math.max(-1, Math.min(1, component))
  return Math.round((clamped * 0.5 + 0.5) * 255)
}

function failure(
  code: NormalBakeErrorCode,
  message: string,
  pages?: NormalBakePageStats[],
): NormalBakeKernelResult {
  return pages === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, pages }
}

/**
 * Validate a bake request and estimate raster work WITHOUT allocating any
 * output buffer: triangle counts, output texels and the supersampled
 * sample upper bound (summed receiver UV bounding boxes). Returns an error
 * message, or null when the request fits the limits.
 */
export function estimateNormalBakeWork(
  request: NormalBakeKernelRequest,
  limits: NormalBakeLimits,
): string | null {
  if (request === null || typeof request !== 'object') {
    return 'Normal bake request is malformed'
  }
  if (!Number.isFinite(request.projectionDistance) || request.projectionDistance <= 0) {
    return `Normal bake projection distance must be finite and positive, received ${request.projectionDistance}`
  }
  if (
    !Number.isSafeInteger(request.supersample) ||
    request.supersample < 1 ||
    request.supersample > 4
  ) {
    return `Normal bake supersample must be an integer in [1, 4], received ${request.supersample}`
  }
  if (
    !Number.isSafeInteger(request.gutter) ||
    request.gutter < 0 ||
    request.gutter > 16
  ) {
    return `Normal bake gutter must be an integer in [0, 16], received ${request.gutter}`
  }
  if (!(request.sourcePositions instanceof Float32Array) || !(request.sourceNormals instanceof Float32Array)) {
    return 'Normal bake source arrays must be Float32Array'
  }
  if (request.sourcePositions.length % 9 !== 0) {
    return 'Normal bake source positions length must be a multiple of 9'
  }
  if (request.sourceNormals.length !== request.sourcePositions.length) {
    return 'Normal bake source normals must match source positions length'
  }
  const sourceTriangles = request.sourcePositions.length / 9
  if (sourceTriangles > limits.maxSourceTriangles) {
    return `Normal bake source has ${sourceTriangles} triangles; the limit is ${limits.maxSourceTriangles}. Split the bake into smaller runs`
  }
  if (!Array.isArray(request.pages) || request.pages.length === 0) {
    return 'Normal bake needs at least one receiver page'
  }
  if (request.pages.length > limits.maxPages) {
    return `Normal bake spans ${request.pages.length} pages; the limit is ${limits.maxPages}`
  }
  let outputTexels = 0
  let receiverTriangles = 0
  let samples = 0
  const super2 = request.supersample * request.supersample
  for (const page of request.pages) {
    if (typeof page.textureId !== 'string' || page.textureId === '') {
      return 'Normal bake page is missing its texture id'
    }
    if (!Number.isSafeInteger(page.width) || page.width < 1 || !Number.isSafeInteger(page.height) || page.height < 1) {
      return `Normal bake page "${page.textureId}" has invalid dimensions ${page.width}x${page.height}`
    }
    if (!(page.triangles instanceof Float32Array) || page.triangles.length % NORMAL_BAKE_RECEIVER_STRIDE !== 0) {
      return `Normal bake page "${page.textureId}" receiver triangles are malformed`
    }
    outputTexels += page.width * page.height
    if (outputTexels > limits.maxOutputTexels) {
      return `Normal bake output is ${outputTexels} texels; the limit is ${limits.maxOutputTexels}. Split the bake into smaller runs`
    }
    const count = page.triangles.length / NORMAL_BAKE_RECEIVER_STRIDE
    receiverTriangles += count
    if (receiverTriangles > limits.maxReceiverTriangles) {
      return `Normal bake has ${receiverTriangles} receiver triangles; the limit is ${limits.maxReceiverTriangles}`
    }
    for (let t = 0; t < count; t += 1) {
      const base = t * NORMAL_BAKE_RECEIVER_STRIDE + 18
      const minU = Math.min(page.triangles[base]!, page.triangles[base + 2]!, page.triangles[base + 4]!)
      const maxU = Math.max(page.triangles[base]!, page.triangles[base + 2]!, page.triangles[base + 4]!)
      const minV = Math.min(page.triangles[base + 1]!, page.triangles[base + 3]!, page.triangles[base + 5]!)
      const maxV = Math.max(page.triangles[base + 1]!, page.triangles[base + 3]!, page.triangles[base + 5]!)
      if (!Number.isFinite(minU) || !Number.isFinite(maxU) || !Number.isFinite(minV) || !Number.isFinite(maxV)) {
        return `Normal bake page "${page.textureId}" receiver triangle ${t} has non-finite UVs`
      }
      const boxW = Math.max(0, Math.min(page.width, Math.floor(maxU * page.width) + 1) - Math.max(0, Math.floor(minU * page.width)))
      const boxH = Math.max(0, Math.min(page.height, Math.floor(maxV * page.height) + 1) - Math.max(0, Math.floor(minV * page.height)))
      samples += boxW * boxH * super2
      if (samples > limits.maxSamples) {
        return `Normal bake needs at least ${samples} raster samples; the limit is ${limits.maxSamples}. Split the bake into smaller runs`
      }
    }
  }
  return null
}

function allFinite(values: Float32Array): boolean {
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) return false
  }
  return true
}

interface RayHit {
  /** Ray parameter (world units along the unit receiver normal). */
  t: number
  /** Barycentric weights for corners 0,1,2 of the hit triangle. */
  w0: number
  w1: number
  w2: number
}

/** Two-sided Möller–Trumbore ray/triangle intersection (8ya.4). */
function rayTriangle(
  px: number, py: number, pz: number,
  dx: number, dy: number, dz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  out: RayHit,
): boolean {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
  const pvx = dy * e2z - dz * e2y
  const pvy = dz * e2x - dx * e2z
  const pvz = dx * e2y - dy * e2x
  const det = e1x * pvx + e1y * pvy + e1z * pvz
  if (Math.abs(det) <= 1e-12) return false
  const invDet = 1 / det
  const tvx = px - ax, tvy = py - ay, tvz = pz - az
  const u = (tvx * pvx + tvy * pvy + tvz * pvz) * invDet
  if (u < -1e-9 || u > 1 + 1e-9) return false
  const qvx = tvy * e1z - tvz * e1y
  const qvy = tvz * e1x - tvx * e1z
  const qvz = tvx * e1y - tvy * e1x
  const v = (dx * qvx + dy * qvy + dz * qvz) * invDet
  if (v < -1e-9 || u + v > 1 + 1e-9) return false
  out.t = (e2x * qvx + e2y * qvy + e2z * qvz) * invDet
  out.w0 = 1 - u - v; out.w1 = u; out.w2 = v
  return Number.isFinite(out.t)
}

interface SourceIndex {
  grid: Map<string, number[]>
  large: number[]
  cellSize: number
  degenerate: number
  count: number
}

/**
 * Last-query spatial cache (lowpoly-modler-a8h.4): only the previous
 * query's six integer cell bounds and ordered bucket references. Bounds
 * change invalidates; narrow-phase work is never cached. Scoped to one
 * bake invocation and discarded with its source index.
 */
interface SourceBucketQueryCache {
  active: boolean
  minGx: number
  maxGx: number
  minGy: number
  maxGy: number
  minGz: number
  maxGz: number
  buckets: number[][]
}

function createQueryCounters(): NormalBakeQueryCounters {
  return {
    queries: 0,
    bucketCacheHits: 0,
    bucketCacheMisses: 0,
    bucketLookupPasses: 0,
    gridBucketLookups: 0,
    bucketReferencesIterated: 0,
    bucketEntriesIterated: 0,
    candidateVisits: 0,
    visitedStampsSkipped: 0,
    narrowRayTests: 0,
    largeTriangleCandidates: 0,
  }
}

function buildSourceIndex(
  positions: Float32Array,
  distance: number,
): SourceIndex {
  const cellSize = distance
  const grid = new Map<string, number[]>()
  const large: number[] = []
  let degenerate = 0
  const count = positions.length / 9
  for (let i = 0; i < count; i += 1) {
    const b = i * 9
    const ax = positions[b]!, ay = positions[b + 1]!, az = positions[b + 2]!
    const bx = positions[b + 3]!, by = positions[b + 4]!, bz = positions[b + 5]!
    const cx = positions[b + 6]!, cy = positions[b + 7]!, cz = positions[b + 8]!
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
    const nx = e1y * e2z - e1z * e2y
    const ny = e1z * e2x - e1x * e2z
    const nz = e1x * e2y - e1y * e2x
    if (!(Math.hypot(nx, ny, nz) > 1e-12)) {
      degenerate += 1
      continue
    }
    const minCx = Math.floor((Math.min(ax, bx, cx) - distance) / cellSize)
    const maxCx = Math.floor((Math.max(ax, bx, cx) + distance) / cellSize)
    const minCy = Math.floor((Math.min(ay, by, cy) - distance) / cellSize)
    const maxCy = Math.floor((Math.max(ay, by, cy) + distance) / cellSize)
    const minCz = Math.floor((Math.min(az, bz, cz) - distance) / cellSize)
    const maxCz = Math.floor((Math.max(az, bz, cz) + distance) / cellSize)
    const cells = (maxCx - minCx + 1) * (maxCy - minCy + 1) * (maxCz - minCz + 1)
    if (!Number.isFinite(cells) || cells > 512) {
      large.push(i)
      continue
    }
    for (let gx = minCx; gx <= maxCx; gx += 1) {
      for (let gy = minCy; gy <= maxCy; gy += 1) {
        for (let gz = minCz; gz <= maxCz; gz += 1) {
          const key = `${gx},${gy},${gz}`
          let bucket = grid.get(key)
          if (bucket === undefined) {
            bucket = []
            grid.set(key, bucket)
          }
          bucket.push(i)
        }
      }
    }
  }
  return { grid, large, cellSize, degenerate, count }
}

interface SourceHit {
  index: number
  /** Accepted ray distance along the receiver normal (0 = flush). */
  distance: number
  w0: number
  w1: number
  w2: number
  ambiguous: boolean
}

/** Flush hits may land a rounding hair behind the receiver surface. */
const RAY_T_MIN = -1e-6
/** Competing-hit ordering/ambiguity epsilon, in ray-distance units. */
const RAY_TIE_EPSILON = 1e-12
const AMBIGUITY_T_EPSILON = 1e-6

/**
 * Receiver-facing ray-cast hit (8ya.4): cast from the receiver sample
 * along its interpolated normal (unit `dir*`) and accept the first
 * outward-facing source surface within `maxDistance`. A candidate is
 * outward-facing when its interpolated source normal lies in the same
 * hemisphere as the receiver normal (`dot > 0`); back-facing
 * underside/contact faces (the entering side of a proud solid) are
 * skipped, so rays pass through them to the visible exit surface.
 * Competing hits resolve deterministically by (t, source index); a
 * second outward-facing hit at ~the same t with a differing normal
 * marks the sample ambiguous. Identical/near-equal overlapping hits
 * agree and stay unambiguous.
 */
function raySourceHit(
  index: SourceIndex,
  positions: Float32Array,
  normals: Float32Array,
  px: number, py: number, pz: number,
  dirx: number, diry: number, dirz: number,
  maxDistance: number,
  scratch: RayHit,
  visited: Int32Array,
  stamp: number,
  out: SourceHit,
  throughCounts: Uint32Array | null,
  bucketCache: SourceBucketQueryCache | null,
  counters: NormalBakeQueryCounters,
): boolean {
  let bestIndex = -1
  let bestT = Number.POSITIVE_INFINITY
  let bestW0 = 0, bestW1 = 0, bestW2 = 0
  let secondIndex = -1
  let secondT = Number.POSITIVE_INFINITY
  let secondW0 = 0, secondW1 = 0, secondW2 = 0

  const better = (t: number, i: number, otherT: number, otherIndex: number): boolean =>
    t < otherT - RAY_TIE_EPSILON ||
    (Math.abs(t - otherT) <= RAY_TIE_EPSILON && (otherIndex < 0 || i < otherIndex))

  const consider = (i: number): void => {
    counters.candidateVisits += 1
    if (visited[i] === stamp) {
      counters.visitedStampsSkipped += 1
      return
    }
    visited[i] = stamp
    counters.narrowRayTests += 1
    const b = i * 9
    const hit = rayTriangle(
      px, py, pz, dirx, diry, dirz,
      positions[b]!, positions[b + 1]!, positions[b + 2]!,
      positions[b + 3]!, positions[b + 4]!, positions[b + 5]!,
      positions[b + 6]!, positions[b + 7]!, positions[b + 8]!,
      scratch,
    )
    if (!hit || scratch.t < RAY_T_MIN || scratch.t > maxDistance + 1e-9) return
    const snx = scratch.w0 * normals[b]! + scratch.w1 * normals[b + 3]! + scratch.w2 * normals[b + 6]!
    const sny = scratch.w0 * normals[b + 1]! + scratch.w1 * normals[b + 4]! + scratch.w2 * normals[b + 7]!
    const snz = scratch.w0 * normals[b + 2]! + scratch.w1 * normals[b + 5]! + scratch.w2 * normals[b + 8]!
    const sl = Math.hypot(snx, sny, snz)
    if (!(sl > 1e-12)) return
    // Same-hemisphere facing test against the receiver normal.
    if ((snx * dirx + sny * diry + snz * dirz) / sl <= 0) return
    if (throughCounts !== null) throughCounts[i] = throughCounts[i]! + 1
    const t = scratch.t
    if (better(t, i, bestT, bestIndex)) {
      secondIndex = bestIndex; secondT = bestT
      secondW0 = bestW0; secondW1 = bestW1; secondW2 = bestW2
      bestIndex = i; bestT = t
      bestW0 = scratch.w0; bestW1 = scratch.w1; bestW2 = scratch.w2
    } else if (better(t, i, secondT, secondIndex)) {
      secondIndex = i; secondT = t
      secondW0 = scratch.w0; secondW1 = scratch.w1; secondW2 = scratch.w2
    }
  }

  const cellSize = index.cellSize
  const minGx = Math.floor((px - maxDistance) / cellSize)
  const maxGx = Math.floor((px + maxDistance) / cellSize)
  const minGy = Math.floor((py - maxDistance) / cellSize)
  const maxGy = Math.floor((py + maxDistance) / cellSize)
  const minGz = Math.floor((pz - maxDistance) / cellSize)
  const maxGz = Math.floor((pz + maxDistance) / cellSize)
  counters.queries += 1
  const cacheHit =
    bucketCache !== null &&
    bucketCache.active &&
    bucketCache.minGx === minGx &&
    bucketCache.maxGx === maxGx &&
    bucketCache.minGy === minGy &&
    bucketCache.maxGy === maxGy &&
    bucketCache.minGz === minGz &&
    bucketCache.maxGz === maxGz
  if (cacheHit) {
    counters.bucketCacheHits += 1
    const buckets = bucketCache.buckets
    for (let bi = 0; bi < buckets.length; bi += 1) {
      const bucket = buckets[bi]!
      counters.bucketReferencesIterated += 1
      counters.bucketEntriesIterated += bucket.length
      for (let ci = 0; ci < bucket.length; ci += 1) consider(bucket[ci]!)
    }
  } else {
    counters.bucketCacheMisses += 1
    counters.bucketLookupPasses += 1
    if (bucketCache !== null) {
      bucketCache.buckets.length = 0
      bucketCache.active = true
      bucketCache.minGx = minGx
      bucketCache.maxGx = maxGx
      bucketCache.minGy = minGy
      bucketCache.maxGy = maxGy
      bucketCache.minGz = minGz
      bucketCache.maxGz = maxGz
    }
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      for (let gy = minGy; gy <= maxGy; gy += 1) {
        for (let gz = minGz; gz <= maxGz; gz += 1) {
          counters.gridBucketLookups += 1
          const bucket = index.grid.get(`${gx},${gy},${gz}`)
          if (bucket !== undefined) {
            if (bucketCache !== null) bucketCache.buckets.push(bucket)
            counters.bucketReferencesIterated += 1
            counters.bucketEntriesIterated += bucket.length
            for (let ci = 0; ci < bucket.length; ci += 1) consider(bucket[ci]!)
          }
        }
      }
    }
  }
  counters.largeTriangleCandidates += index.large.length
  for (let li = 0; li < index.large.length; li += 1) consider(index.large[li]!)

  if (bestIndex < 0) return false
  out.index = bestIndex
  out.distance = Math.max(0, bestT)
  out.w0 = bestW0; out.w1 = bestW1; out.w2 = bestW2
  out.ambiguous = false
  if (secondIndex >= 0 && secondT <= bestT + AMBIGUITY_T_EPSILON) {
    const bb = bestIndex * 9
    const sb = secondIndex * 9
    const bnx = bestW0 * normals[bb]! + bestW1 * normals[bb + 3]! + bestW2 * normals[bb + 6]!
    const bny = bestW0 * normals[bb + 1]! + bestW1 * normals[bb + 4]! + bestW2 * normals[bb + 7]!
    const bnz = bestW0 * normals[bb + 2]! + bestW1 * normals[bb + 5]! + bestW2 * normals[bb + 8]!
    const snx = secondW0 * normals[sb]! + secondW1 * normals[sb + 3]! + secondW2 * normals[sb + 6]!
    const sny = secondW0 * normals[sb + 1]! + secondW1 * normals[sb + 4]! + secondW2 * normals[sb + 7]!
    const snz = secondW0 * normals[sb + 2]! + secondW1 * normals[sb + 5]! + secondW2 * normals[sb + 8]!
    const bl = Math.hypot(bnx, bny, bnz)
    const sl = Math.hypot(snx, sny, snz)
    if (bl > 1e-12 && sl > 1e-12) {
      const dot = (bnx * snx + bny * sny + bnz * snz) / (bl * sl)
      out.ambiguous = dot < 0.996
    }
  }
  return true
}

/** Fallback perpendicular tangent (mirrors exportNormals fallbackTangent). */
function fallbackTangent(
  nx: number, ny: number, nz: number,
  out: { x: number; y: number; z: number },
): void {
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz)
  let ux = 0, uy = 0, uz = 0
  if (ax <= ay && ax <= az) ux = 1
  else if (ay <= az) uy = 1
  else uz = 1
  let tx = ny * uz - nz * uy
  let ty = nz * ux - nx * uz
  let tz = nx * uy - ny * ux
  const length = Math.hypot(tx, ty, tz)
  if (!(length > 1e-12)) {
    tx = 1; ty = 0; tz = 0
  } else {
    tx /= length; ty /= length; tz /= length
  }
  out.x = tx; out.y = ty; out.z = tz
}

interface PageAccum {
  sumX: Float32Array
  sumY: Float32Array
  sumZ: Float32Array
  inside: Uint8Array
  hit: Uint8Array
  owner: Int32Array
  conflict: Uint8Array
  /** First-owner surface-sample position sum/count (equivalent-overlap check). */
  posSumX: Float32Array
  posSumY: Float32Array
  posSumZ: Float32Array
  posCount: Uint32Array
  equivalent: Uint8Array
}

/**
 * Run the bake kernel synchronously. Pure and deterministic: identical
 * requests produce byte-identical pages. `signal` aborts between texel
 * rows with a typed 'cancelled' failure.
 */
export function bakeNormalsKernel(
  request: NormalBakeKernelRequest,
  options?: NormalBakeKernelOptions,
): NormalBakeKernelResult {
  const counters = createQueryCounters()
  const done = (result: NormalBakeKernelResult): NormalBakeKernelResult => {
    options?.onQueryCounters?.(counters)
    return result
  }
  const limits = options?.limits ?? NORMAL_BAKE_DEFAULT_LIMITS
  const estimateError = estimateNormalBakeWork(request, limits)
  if (estimateError !== null) {
    const code: NormalBakeErrorCode =
      estimateError.includes('limit is') || estimateError.includes('limit')
        ? 'budget-exceeded'
        : 'invalid-input'
    return done(failure(code, estimateError))
  }
  if (!allFinite(request.sourcePositions) || !allFinite(request.sourceNormals)) {
    return done(failure('invalid-input', 'Normal bake source geometry contains non-finite values'))
  }
  for (const page of request.pages) {
    if (!allFinite(page.triangles)) {
      return done(failure('invalid-input', `Normal bake page "${page.textureId}" receiver geometry contains non-finite values`))
    }
  }
  if (options?.signal?.aborted) {
    return done(failure('cancelled', 'Normal bake was cancelled'))
  }

  const distance = request.projectionDistance
  const supersample = request.supersample
  const index = buildSourceIndex(request.sourcePositions, distance)
  const bucketCache: SourceBucketQueryCache | null =
    options?.cacheSpatialBuckets === false
      ? null
      : {
          active: false,
          minGx: 0,
          maxGx: 0,
          minGy: 0,
          maxGy: 0,
          minGz: 0,
          maxGz: 0,
          buckets: [],
        }
  const visited = new Int32Array(Math.max(1, index.count))
  let stamp = 0
  const scratch: RayHit = { t: 0, w0: 0, w1: 0, w2: 0 }
  const hit: SourceHit = { index: -1, distance: 0, w0: 0, w1: 0, w2: 0, ambiguous: false }
  const usedSource = new Uint8Array(Math.max(1, index.count))
  const ambiguousSource = new Uint8Array(Math.max(1, index.count))
  const reportUsage = request.reportSourceUsage === true
  const firstHitCounts = reportUsage ? new Uint32Array(Math.max(1, index.count)) : null
  const throughCounts = reportUsage ? new Uint32Array(Math.max(1, index.count)) : null
  let ambiguousTotal = 0

  const outPages: NormalBakeKERNELPage[] = []

  for (const page of request.pages) {
    const { width, height } = page
    const texelCount = width * height
    const pixels = new Uint8ClampedArray(texelCount * 4)
    for (let i = 0; i < texelCount; i += 1) {
      pixels[i * 4] = NEUTRAL_R
      pixels[i * 4 + 1] = NEUTRAL_G
      pixels[i * 4 + 2] = NEUTRAL_B
      pixels[i * 4 + 3] = 255
    }
    const accum: PageAccum = {
      sumX: new Float32Array(texelCount),
      sumY: new Float32Array(texelCount),
      sumZ: new Float32Array(texelCount),
      inside: new Uint8Array(texelCount),
      hit: new Uint8Array(texelCount),
      owner: new Int32Array(texelCount),
      conflict: new Uint8Array(texelCount),
      posSumX: new Float32Array(texelCount),
      posSumY: new Float32Array(texelCount),
      posSumZ: new Float32Array(texelCount),
      posCount: new Uint32Array(texelCount),
      equivalent: new Uint8Array(texelCount),
    }
    const stats: NormalBakePageStats = {
      textureId: page.textureId,
      width,
      height,
      receiverTriangles: page.triangles.length / NORMAL_BAKE_RECEIVER_STRIDE,
      degenerateReceiverTriangles: 0,
      mappedTexels: 0,
      hitTexels: 0,
      missTexels: 0,
      gutterTexels: 0,
      conflictTexels: 0,
      equivalentOverlapTexels: 0,
      ambiguousSamples: 0,
      samples: 0,
    }

    const triCount = stats.receiverTriangles
    for (let t = 0; t < triCount; t += 1) {
      if (options?.signal?.aborted) {
        return done(failure('cancelled', 'Normal bake was cancelled'))
      }
      const b = t * NORMAL_BAKE_RECEIVER_STRIDE
      const tr = page.triangles
      const p0x = tr[b]!, p0y = tr[b + 1]!, p0z = tr[b + 2]!
      const p1x = tr[b + 3]!, p1y = tr[b + 4]!, p1z = tr[b + 5]!
      const p2x = tr[b + 6]!, p2y = tr[b + 7]!, p2z = tr[b + 8]!
      const n0x = tr[b + 9]!, n0y = tr[b + 10]!, n0z = tr[b + 11]!
      const n1x = tr[b + 12]!, n1y = tr[b + 13]!, n1z = tr[b + 14]!
      const n2x = tr[b + 15]!, n2y = tr[b + 16]!, n2z = tr[b + 17]!
      const u0 = tr[b + 18]!, v0 = tr[b + 19]!
      const u1 = tr[b + 20]!, v1 = tr[b + 21]!
      const u2 = tr[b + 22]!, v2 = tr[b + 23]!
      const faceOrdinal = tr[b + 24]!

      const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z
      const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z
      const du1 = u1 - u0, dv1 = v1 - v0
      const du2 = u2 - u0, dv2 = v2 - v0
      const det = du1 * dv2 - du2 * dv1
      if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
        stats.degenerateReceiverTriangles += 1
        continue
      }
      const invDet = 1 / det
      const rawTx = (e1x * dv2 - e2x * dv1) * invDet
      const rawTy = (e1y * dv2 - e2y * dv1) * invDet
      const rawTz = (e1z * dv2 - e2z * dv1) * invDet
      const rawBx = (e2x * du1 - e1x * du2) * invDet
      const rawBy = (e2y * du1 - e1y * du2) * invDet
      const rawBz = (e2z * du1 - e1z * du2) * invDet
      // Geometric face normal fallback for zero interpolated normals.
      let gnx = e1y * e2z - e1z * e2y
      let gny = e1z * e2x - e1x * e2z
      let gnz = e1x * e2y - e1y * e2x
      const gl = Math.hypot(gnx, gny, gnz)
      if (gl > 1e-12) { gnx /= gl; gny /= gl; gnz /= gl } else { gnx = 0; gny = 0; gnz = 1 }
      // World-space texel diagonal for equivalent-overlap surface-sample
      // tolerance (8ya.3): coincident surfaces sampled at different
      // sub-texel offsets stay within about one texel diagonal.
      const texelDiag = Math.max(
        1e-3,
        Math.hypot(
          Math.hypot(rawTx, rawTy, rawTz) / width,
          Math.hypot(rawBx, rawBy, rawBz) / height,
        ),
      )

      const xMin = Math.max(0, Math.floor(Math.min(u0, u1, u2) * width))
      const xMax = Math.min(width - 1, Math.floor(Math.max(u0, u1, u2) * width))
      const yMin = Math.max(0, Math.floor(Math.min(v0, v1, v2) * height))
      const yMax = Math.min(height - 1, Math.floor(Math.max(v0, v1, v2) * height))

      for (let y = yMin; y <= yMax; y += 1) {
        for (let x = xMin; x <= xMax; x += 1) {
          const texel = y * width + x
          for (let sy = 0; sy < supersample; sy += 1) {
            for (let sx = 0; sx < supersample; sx += 1) {
              const su = (x + (sx + 0.5) / supersample) / width
              const sv = (y + (sy + 0.5) / supersample) / height
              // Barycentric in UV space (winding-independent).
              const bw0 = ((v1 - v2) * (su - u2) + (u2 - u1) * (sv - v2)) / det
              const bw1 = ((v2 - v0) * (su - u2) + (u0 - u2) * (sv - v2)) / det
              const bw2 = 1 - bw0 - bw1
              if (bw0 < -1e-9 || bw1 < -1e-9 || bw2 < -1e-9) continue
              stats.samples += 1
              const ownerMark = faceOrdinal + 1
              const isDifferentOwner =
                accum.owner[texel] !== 0 && accum.owner[texel] !== ownerMark
              if (accum.owner[texel] === 0) {
                accum.owner[texel] = ownerMark
              }
              accum.inside[texel] = 1
              const wx = bw0 * p0x + bw1 * p1x + bw2 * p2x
              const wy = bw0 * p0y + bw1 * p1y + bw2 * p2y
              const wz = bw0 * p0z + bw1 * p1z + bw2 * p2z
              if (!isDifferentOwner) {
                accum.posSumX[texel] = accum.posSumX[texel]! + wx
                accum.posSumY[texel] = accum.posSumY[texel]! + wy
                accum.posSumZ[texel] = accum.posSumZ[texel]! + wz
                accum.posCount[texel] = accum.posCount[texel]! + 1
              } else {
                // Equivalent overlap (8ya.3): a second face may share this
                // texel only when its surface sample agrees with the first
                // owner's average surface sample (within ~one texel
                // diagonal) — checked against resulting normals below.
                // Surface samples that disagree are incompatible.
                const count = Math.max(1, accum.posCount[texel]!)
                const dx = wx - accum.posSumX[texel]! / count
                const dy = wy - accum.posSumY[texel]! / count
                const dz = wz - accum.posSumZ[texel]! / count
                if (dx * dx + dy * dy + dz * dz > texelDiag * texelDiag) {
                  accum.conflict[texel] = 1
                  continue
                }
              }
              // Interpolated receiver corner normal: the ray-cast
              // direction (8ya.4) and the tangent frame's N.
              let rnx = bw0 * n0x + bw1 * n1x + bw2 * n2x
              let rny = bw0 * n0y + bw1 * n1y + bw2 * n2y
              let rnz = bw0 * n0z + bw1 * n1z + bw2 * n2z
              const rl = Math.hypot(rnx, rny, rnz)
              if (rl > 1e-12) { rnx /= rl; rny /= rl; rnz /= rl } else { rnx = gnx; rny = gny; rnz = gnz }

              stamp += 1
              if (stamp >= 2_000_000_000) {
                visited.fill(0)
                stamp = 1
              }
              const found = raySourceHit(
                index, request.sourcePositions, request.sourceNormals,
                wx, wy, wz, rnx, rny, rnz, distance, scratch, visited, stamp, hit,
                throughCounts, bucketCache, counters,
              )
              if (!found) {
                if (isDifferentOwner && accum.hit[texel] === 1) {
                  accum.conflict[texel] = 1
                }
                continue
              }
              usedSource[hit.index] = 1
              if (firstHitCounts !== null) {
                firstHitCounts[hit.index] = firstHitCounts[hit.index]! + 1
              }
              if (hit.ambiguous) {
                ambiguousSource[hit.index] = 1
                stats.ambiguousSamples += 1
                ambiguousTotal += 1
              }
              const sb = hit.index * 9
              let snx = hit.w0 * request.sourceNormals[sb]! + hit.w1 * request.sourceNormals[sb + 3]! + hit.w2 * request.sourceNormals[sb + 6]!
              let sny = hit.w0 * request.sourceNormals[sb + 1]! + hit.w1 * request.sourceNormals[sb + 4]! + hit.w2 * request.sourceNormals[sb + 7]!
              let snz = hit.w0 * request.sourceNormals[sb + 2]! + hit.w1 * request.sourceNormals[sb + 5]! + hit.w2 * request.sourceNormals[sb + 8]!
              const sl = Math.hypot(snx, sny, snz)
              if (!(sl > 1e-12)) continue
              snx /= sl; sny /= sl; snz /= sl

              const dotNT = rnx * rawTx + rny * rawTy + rnz * rawTz
              let tx = rawTx - rnx * dotNT
              let ty = rawTy - rny * dotNT
              let tz = rawTz - rnz * dotNT
              const tl = Math.hypot(tx, ty, tz)
              if (!(tl > 1e-12)) {
                const fb = { x: 0, y: 0, z: 0 }
                fallbackTangent(rnx, rny, rnz, fb)
                tx = fb.x; ty = fb.y; tz = fb.z
              } else {
                tx /= tl; ty /= tl; tz /= tl
              }
              const cx = rny * tz - rnz * ty
              const cy = rnz * tx - rnx * tz
              const cz = rnx * ty - rny * tx
              const handedness = cx * rawBx + cy * rawBy + cz * rawBz
              const w = handedness < 0 ? -1 : 1
              const bxv = cx * w, byv = cy * w, bzv = cz * w
              const kx = snx * tx + sny * ty + snz * tz
              const ky = snx * bxv + sny * byv + snz * bzv
              const kz = snx * rnx + sny * rny + snz * rnz
              if (isDifferentOwner && accum.hit[texel] === 1) {
                // Resulting tangent normals must agree (same ambiguous-hit
                // tolerance as the source disambiguation): equivalent
                // overlap averages in; incompatible overlap conflicts.
                const ax = accum.sumX[texel]!, ay = accum.sumY[texel]!, az = accum.sumZ[texel]!
                const al = Math.hypot(ax, ay, az)
                const kl = Math.hypot(kx, ky, kz)
                if (al > 1e-12 && kl > 1e-12) {
                  const dot = (ax * kx + ay * ky + az * kz) / (al * kl)
                  if (dot < 0.996) {
                    accum.conflict[texel] = 1
                    continue
                  }
                }
                accum.equivalent[texel] = 1
              }
              accum.sumX[texel] = accum.sumX[texel]! + kx
              accum.sumY[texel] = accum.sumY[texel]! + ky
              accum.sumZ[texel] = accum.sumZ[texel]! + kz
              accum.hit[texel] = 1
            }
          }
        }
      }
    }

    for (let i = 0; i < texelCount; i += 1) {
      if (accum.inside[i] === 1) stats.mappedTexels += 1
      if (accum.conflict[i] === 1) stats.conflictTexels += 1
      if (accum.equivalent[i] === 1 && accum.conflict[i] !== 1) {
        stats.equivalentOverlapTexels += 1
      }
      if (accum.hit[i] === 1) {
        stats.hitTexels += 1
        const sx = accum.sumX[i]!, sy = accum.sumY[i]!, sz = accum.sumZ[i]!
        const len = Math.hypot(sx, sy, sz)
        const o = i * 4
        if (len > 1e-12) {
          pixels[o] = encodeComponent(sx / len)
          pixels[o + 1] = encodeComponent(sy / len)
          pixels[o + 2] = encodeComponent(sz / len)
        }
        pixels[o + 3] = 255
      }
    }
    stats.missTexels = stats.mappedTexels - stats.hitTexels

    // Gutter extension: deterministic multi-source BFS into unmapped
    // texels only; mapped misses stay neutral (they carry coverage info).
    if (request.gutter > 0 && stats.hitTexels > 0) {
      const dist = new Int32Array(texelCount).fill(-1)
      const queue = new Int32Array(texelCount)
      let qHead = 0
      let qTail = 0
      for (let i = 0; i < texelCount; i += 1) {
        if (accum.hit[i] === 1) {
          dist[i] = 0
          queue[qTail++] = i
        }
      }
      const neighbours = [-1, 0, 0, -1, 1, 0, 0, 1]
      while (qHead < qTail) {
        const current = queue[qHead++]!
        const d = dist[current]!
        if (d >= request.gutter) continue
        const cx = current % width
        const cy = Math.floor(current / width)
        for (let n = 0; n < neighbours.length; n += 2) {
          const nx = cx + neighbours[n]!
          const ny = cy + neighbours[n + 1]!
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
          const ni = ny * width + nx
          if (dist[ni] !== -1 || accum.inside[ni] === 1) continue
          dist[ni] = d + 1
          const so = current * 4
          const to = ni * 4
          pixels[to] = pixels[so]!
          pixels[to + 1] = pixels[so + 1]!
          pixels[to + 2] = pixels[so + 2]!
          pixels[to + 3] = 255
          stats.gutterTexels += 1
          queue[qTail++] = ni
        }
      }
    }

    outPages.push({ textureId: page.textureId, width, height, pixels, stats })
  }

  const pageStats = outPages.map((p) => p.stats)
  const conflicted = pageStats.find((s) => s.conflictTexels > 0)
  if (conflicted !== undefined) {
    return done(failure(
      'conflict',
      `Normal bake receiver UVs overlap incompatibly on page "${conflicted.textureId}" (${conflicted.conflictTexels} conflicting texels from different faces with disagreeing surface samples or resulting normals). Isolate the receivers or resolve the overlap`,
      pageStats,
    ))
  }

  let used = 0
  const usedIndices: number[] = []
  const ambiguousIndices: number[] = []
  for (let i = 0; i < index.count; i += 1) {
    if (usedSource[i] === 1) {
      used += 1
      if (request.reportSourceUsage === true) usedIndices.push(i)
    }
    if (request.reportSourceUsage === true && ambiguousSource[i] === 1) {
      ambiguousIndices.push(i)
    }
  }
  return done({
    ok: true,
    pages: outPages,
    sourceTriangles: index.count,
    sourceTrianglesUsed: used,
    degenerateSourceTriangles: index.degenerate,
    ambiguousSamples: ambiguousTotal,
    ...(request.reportSourceUsage === true
      ? {
          usedSourceTriangleIndices: usedIndices,
          ambiguousSourceTriangleIndices: ambiguousIndices,
          sourceTriangleFirstHitCounts: Array.from(firstHitCounts ?? []),
          sourceTriangleThroughCounts: Array.from(throughCounts ?? []),
        }
      : {}),
  })
}

type NormalBakeKERNELPage = {
  textureId: string
  width: number
  height: number
  pixels: Uint8ClampedArray
  stats: NormalBakePageStats
}

/** Optional comparison-build diagnostics; never part of result parity. */
export interface NormalBakeWorkerDiagnostics {
  executor: NormalBakeExecutor
  fallback?: string
  initMs?: number
  packMs?: number
  copyInBytes?: number
  bakeMs?: number
  copyOutBytes?: number
  unpackMs?: number
  kernelMs?: number
  wasmMemoryBytes?: number
  /** Native executor (a8h.12): IPC round trip including Rust kernel. */
  ipcMs?: number
  /** Native executor: Rust-reported kernel duration from the job frame. */
  kernelNanos?: number
  transportInBytes?: number
  transportOutBytes?: number
  jobId?: number
  totalMs: number
}

export type NormalBakeWorkerResponse =
  | {
      type: 'geometry-normal-bake-result'
      requestId: number
      result: NormalBakeKernelResult
      diagnostics?: NormalBakeWorkerDiagnostics
    }
  | {
      type: 'geometry-normal-bake-result'
      requestId: number
      result: { ok: false; code: 'worker-error'; message: string }
      diagnostics?: NormalBakeWorkerDiagnostics
    }

export interface NormalBakeWorkerLike {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  terminate(): void
  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
}

export interface RunNormalBakeOptions {
  workerFactory?: () => NormalBakeWorkerLike
  signal?: AbortSignal
  timeoutMs?: number
  limits?: NormalBakeLimits
  /**
   * Explicit executor override. Omitted keeps this worker supervisor's
   * TypeScript path; `NormalBakeHostRunner` (a8h.13) selects `wasm` for web
   * and `typescript` for desktop fallback jobs.
   */
  executor?: NormalBakeExecutor
  /** Optional comparison-build observer for worker diagnostics. */
  onDiagnostics?: (diagnostics: NormalBakeWorkerDiagnostics) => void
}

export interface NormalBakeHandle {
  promise: Promise<NormalBakeKernelResult>
  cancel: () => void
}

function defaultWorkerFactory(): NormalBakeWorkerLike {
  return new Worker(new URL('./normalBakeKernel.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as NormalBakeWorkerLike
}

function isKernelResult(value: unknown): value is NormalBakeKernelResult {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { ok?: unknown }
  return candidate.ok === true || candidate.ok === false
}

/**
 * Run the bake in a fresh local worker. Limits are enforced BEFORE the
 * worker starts (no output allocation happens for over-budget requests);
 * the worker is terminated exactly once on success, failure, error,
 * timeout, or cancellation. Operational failures resolve as typed
 * failures; they never reject.
 */
export function runNormalBake(
  request: NormalBakeKernelRequest,
  options: RunNormalBakeOptions = {},
): NormalBakeHandle {
  let resolvePromise: (result: NormalBakeKernelResult) => void = () => {}
  const promise = new Promise<NormalBakeKernelResult>((resolve) => {
    resolvePromise = resolve
  })

  const limits = options.limits ?? NORMAL_BAKE_DEFAULT_LIMITS
  const estimateError = estimateNormalBakeWork(request, limits)
  if (estimateError !== null) {
    const code: NormalBakeErrorCode =
      estimateError.includes('limit is') || estimateError.includes('limit')
        ? 'budget-exceeded'
        : 'invalid-input'
    resolvePromise(failure(code, estimateError))
    return { promise, cancel: () => {} }
  }
  if (options.signal?.aborted) {
    resolvePromise(failure('cancelled', 'Normal bake was cancelled before it started'))
    return { promise, cancel: () => {} }
  }

  let worker: NormalBakeWorkerLike | null = null
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const settle = (result: NormalBakeKernelResult): void => {
    if (settled) return
    settled = true
    if (timer !== null) clearTimeout(timer)
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort)
    }
    if (worker !== null) {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.terminate()
      worker = null
    }
    resolvePromise(result)
  }
  const onAbort = (): void => {
    settle(failure('cancelled', 'Normal bake was cancelled'))
  }
  const onMessage = (event: { data?: unknown }): void => {
    const data = event.data as NormalBakeWorkerResponse | null
    if (
      data === null ||
      typeof data !== 'object' ||
      data.type !== 'geometry-normal-bake-result' ||
      !isKernelResult(data.result)
    ) {
      settle(failure('worker-error', 'Normal bake worker returned a malformed response'))
      return
    }
    if (data.diagnostics !== undefined) {
      try {
        options.onDiagnostics?.(data.diagnostics)
      } catch {
        // Comparison diagnostics are observational; never fail the bake.
      }
    }
    settle(data.result)
  }
  const onError = (event: { message?: string }): void => {
    settle(
      failure(
        'worker-error',
        `Normal bake worker failed: ${event.message ?? 'unknown worker error'}`,
      ),
    )
  }

  try {
    worker = (options.workerFactory ?? defaultWorkerFactory)()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle(failure('worker-error', `Could not start the Normal bake worker: ${message}`))
    return { promise, cancel: () => {} }
  }

  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true })
  }
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 120_000
  timer = setTimeout(() => {
    settle(failure('timeout', 'Normal bake timed out in the worker'))
  }, timeoutMs)

  const transfer: Transferable[] = [
    request.sourcePositions.buffer,
    request.sourceNormals.buffer,
  ]
  for (const page of request.pages) {
    transfer.push(page.triangles.buffer)
  }
  const dispatchedRequest =
    options.executor === undefined ? request : { ...request, executor: options.executor }
  try {
    worker.postMessage(dispatchedRequest, transfer)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle(failure('worker-error', `Could not dispatch the Normal bake: ${message}`))
  }

  return { promise, cancel: onAbort }
}
