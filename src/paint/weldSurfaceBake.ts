/**
 * Bake mixed surviving paint across simplified Weld seams.
 *
 * Consumes the committed surface mapping (`WeldSurfaceMappingSuccess` from
 * `weldSurfaceMapping.ts`). Direct `solid` and `texture` faces pass through
 * unchanged. Every `bake` face is rasterized into an editable island on one
 * new packed sheet texture (the `kind: 'imported'` representation used by
 * `packTextureSheet.ts`, so islands are not limited to 32 px paint slots):
 *
 * - the output polygon is projected onto an orthonormal basis of its plane;
 * - island resolution is chosen from the surviving fragments' source texel
 *   density along each projected axis (the maximum density over fragments,
 *   scaled by `densityScale`), with a minimum longest-axis size so solid-only
 *   seams still get editable resolution and colour boundaries stay sharp;
 * - each output texel centre is sampled through the visible-fragment helpers
 *   from `weldSurfaceMapping.ts` (destination-first precedence, barycentric
 *   source UVs, nearest texel, clamp-to-edge), so paint that existed only on
 *   removed interior faces - which never appear in a bake mapping's surviving
 *   fragments - cannot appear on the exterior;
 * - texels whose centres fall outside the polygon are filled from the nearest
 *   covered texel, and the one-pixel (configurable) gutter around each island
 *   replicates island edge texels, so a neighbouring contrasting island can
 *   never bleed into this face;
 * - islands are shelf-packed with power-of-two sheet dimensions under the
 *   same `maxAxis`/`maxPixels` limits as the packed sheet, gutter included.
 *
 * Planning and layout happen before any sheet pixel buffer is allocated, and
 * the input mesh, mappings and source textures are never mutated: success
 * returns a candidate mesh plus texture additions (the new sheet only), and
 * an overflow returns a typed failure with no partial mesh or texture, so the
 * caller can discard it before any document edit. Source textures needed by
 * other (direct or unselected) faces are not returned modified or pruned;
 * ownership/pruning stays with the Weld orchestrator.
 */

import type {
  Face,
  Mesh,
  MappedFace,
  Rgba,
  TextureRecord,
  Uv,
  Vec3,
} from '../editor/document'
import { faceNormal } from '../editor/faceGeometry'
import {
  evaluateWeldFragmentUv,
  findVisibleWeldFragment,
  sampleWeldFragmentColor,
  type WeldBakeMapping,
  type WeldSurfaceFragment,
  type WeldSurfaceMappingSuccess,
} from './weldSurfaceMapping'
import {
  DEFAULT_MAX_SHEET_AXIS,
  DEFAULT_MAX_SHEET_PIXELS,
  DEFAULT_SHEET_GUTTER,
  planShelfPackLayout,
  requiredShelfPackSize,
  type PackableRect,
  type PixelRect,
  type ShelfPackLayout,
} from './packTextureSheet'

/** Source name recorded on the weld bake sheet texture. */
export const WELD_BAKE_SHEET_SOURCE_NAME = 'Weld bake sheet'

/** Default base id for the new bake sheet; suffixes avoid collisions. */
export const WELD_BAKE_SHEET_TEXTURE_ID = 'weld-bake-sheet'

/** Default minimum longest-axis island side, in pixels. */
export const DEFAULT_WELD_BAKE_MINIMUM_ISLAND_SIZE = 32

export type WeldSurfaceBakePhase = 'plan' | 'raster' | 'gutter' | 'assemble'

/** Deterministic counts of the work performed by one bake call. */
export interface WeldSurfaceBakeCounters {
  /** Bake faces (islands) planned for the sheet. */
  bakeFaces: number
  /** Islands whose pixels were rasterized. */
  rasterizedIslands: number
  /** Interior texel count across every island (width * height). */
  rasterizedTexels: number
  /** Texels directly sampled from a visible surviving fragment. */
  sampledTexels: number
  /** Uncovered texels filled from the nearest covered texel (spreads). */
  nearestFillTexels: number
  /** Islands with some directly sampled and some nearest-filled texels. */
  partialCoverageIslands: number
  /** Thin sliver islands that needed the nearest-fragment fallback pass. */
  sliverFallbackIslands: number
  /** Replicated gutter texels written around the islands. */
  gutterTexels: number
  /** Textured surviving fragments inspected while planning the islands. */
  texturedFragments: number
  /** Final sheet dimensions and texel/byte counts (0 when nothing baked). */
  sheetWidth: number
  sheetHeight: number
  sheetTexels: number
  sheetBytes: number
}

/** Phase timings (milliseconds) and counters for one bake call. */
export interface WeldSurfaceBakeMetrics {
  phases: {
    planMs: number
    rasterMs: number
    gutterMs: number
    assembleMs: number
    totalMs: number
  }
  counters: WeldSurfaceBakeCounters
}

export interface WeldSurfaceBakeCancelledFailure {
  ok: false
  code: 'cancelled'
  message: string
}

export interface WeldSurfaceBakeOptions {
  /** Part that owns the new sheet texture (the Weld destination). */
  ownerPartId: string
  /** Padding replicated around every island; defaults to 1. */
  gutter?: number
  /** Largest accepted sheet width or height; defaults to the pack limit. */
  maxAxis?: number
  /** Largest accepted sheet pixel count; defaults to the pack limit. */
  maxPixels?: number
  /** Minimum longest-axis island side in pixels; defaults to 32. */
  minimumIslandSize?: number
  /** Multiplier on source texel density when sizing islands; defaults to 1. */
  densityScale?: number
  /** Base id for the new sheet texture; collisions get a numeric suffix. */
  sheetTextureId?: string
  /**
   * Optional cancellation signal. Aborting at a phase or row boundary
   * returns a typed `cancelled` failure before any sheet pixel buffer or
   * mesh is exposed.
   */
  signal?: AbortSignal
  /** Optional phase-entry observer used by instrumentation and tests. */
  onPhase?: (phase: WeldSurfaceBakePhase) => void
}

/** One baked island as placed in the new sheet. */
export interface WeldBakedIslandReport {
  faceId: string
  reason: WeldBakeMapping['reason']
  sheetTextureId: string
  /** Sequential slot assigned to this face on the sheet, in bake order. */
  slot: number
  /** Paintable interior rectangle in sheet pixels, excluding the gutter. */
  sheetRect: PixelRect
  /** Island content size in pixels (same extents as `sheetRect`). */
  islandSize: { width: number; height: number }
  /** Highest source texel density over surviving fragments, per axis. */
  sourceDensity: { x: number; y: number }
  /** Effective island resolution per world unit along each projected axis. */
  effectiveDensity: { x: number; y: number }
  fragmentCount: number
}

export interface WeldSurfaceBakeSuccess {
  ok: true
  /** Candidate mesh: bake faces mapped onto the new sheet, others copied. */
  mesh: Mesh
  /** New texture records created by the bake (the sheet, when any). */
  textureAdditions: readonly TextureRecord[]
  /** Alias of `textureAdditions` (the same array) for convenience. */
  textures: readonly TextureRecord[]
  islands: readonly WeldBakedIslandReport[]
  bakedCount: number
  sheetTextureId: string | null
  sheet: { width: number; height: number } | null
}

export interface WeldSurfaceBakeOverflowFailure {
  ok: false
  code: 'overflow'
  message: string
  required: { width: number; height: number }
  limits: { maxAxis: number; maxPixels: number }
}

export interface WeldSurfaceBakeInvalidFailure {
  ok: false
  code: 'invalid-input' | 'missing-texture' | 'unsupported-uv'
  message: string
  faceId?: string
  textureId?: string | null
}

export type WeldSurfaceBakeFailure =
  | WeldSurfaceBakeOverflowFailure
  | WeldSurfaceBakeInvalidFailure
  | WeldSurfaceBakeCancelledFailure

export type WeldSurfaceBakeResult =
  | WeldSurfaceBakeSuccess
  | WeldSurfaceBakeFailure

interface ResolvedOptions {
  ownerPartId: string
  gutter: number
  maxAxis: number
  maxPixels: number
  minimumIslandSize: number
  densityScale: number
  sheetTextureId: string
}

class BakeError extends Error {
  readonly failure: WeldSurfaceBakeFailure

  constructor(failure: WeldSurfaceBakeFailure) {
    super(failure.message)
    this.name = 'BakeError'
    this.failure = failure
  }
}

function invalid(
  message: string,
  faceId?: string,
  textureId?: string | null,
): BakeError {
  return new BakeError({
    ok: false,
    code: 'invalid-input',
    message,
    ...(faceId !== undefined ? { faceId } : {}),
    ...(textureId !== undefined ? { textureId } : {}),
  })
}

function missingTexture(
  faceId: string,
  textureId: string,
  partId: string,
): BakeError {
  return new BakeError({
    ok: false,
    code: 'missing-texture',
    message: `Weld bake face "${faceId}" fragment from part "${partId}" references unknown texture "${textureId}"`,
    faceId,
    textureId,
  })
}

function unsupportedUv(faceId: string, partId: string, detail: string): BakeError {
  return new BakeError({
    ok: false,
    code: 'unsupported-uv',
    message: `Weld bake face "${faceId}" fragment from part "${partId}": ${detail}`,
    faceId,
    textureId: null,
  })
}

function overflow(
  required: { width: number; height: number },
  limits: { maxAxis: number; maxPixels: number },
): BakeError {
  return new BakeError({
    ok: false,
    code: 'overflow',
    message:
      `Weld bake islands need at least ${required.width} x ${required.height} px, ` +
      `but the limits are ${limits.maxAxis} px per axis and ` +
      `${limits.maxPixels} px total. Retry with a lower densityScale or ` +
      'minimumIslandSize, or raise the sheet limits.',
    required,
    limits,
  })
}

function cancelledError(): BakeError {
  return new BakeError({
    ok: false,
    code: 'cancelled',
    message: 'Weld bake was cancelled',
  })
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function createBakeMetrics(): WeldSurfaceBakeMetrics {
  return {
    phases: {
      planMs: 0,
      rasterMs: 0,
      gutterMs: 0,
      assembleMs: 0,
      totalMs: 0,
    },
    counters: {
      bakeFaces: 0,
      rasterizedIslands: 0,
      rasterizedTexels: 0,
      sampledTexels: 0,
      nearestFillTexels: 0,
      partialCoverageIslands: 0,
      sliverFallbackIslands: 0,
      gutterTexels: 0,
      texturedFragments: 0,
      sheetWidth: 0,
      sheetHeight: 0,
      sheetTexels: 0,
      sheetBytes: 0,
    },
  }
}

function resolveOptions(options: WeldSurfaceBakeOptions): ResolvedOptions {
  const opts = options ?? ({} as WeldSurfaceBakeOptions)
  const ownerPartId = opts.ownerPartId
  if (typeof ownerPartId !== 'string' || ownerPartId.trim().length === 0) {
    throw invalid('Weld bake requires a non-blank ownerPartId for the new sheet texture')
  }
  const gutter = opts.gutter ?? DEFAULT_SHEET_GUTTER
  if (!Number.isSafeInteger(gutter) || gutter < 0) {
    throw invalid('Weld bake gutter must be a non-negative integer')
  }
  const maxAxis = opts.maxAxis ?? DEFAULT_MAX_SHEET_AXIS
  if (!Number.isSafeInteger(maxAxis) || maxAxis < 1) {
    throw invalid('Weld bake maxAxis must be a positive integer')
  }
  const maxPixels = opts.maxPixels ?? DEFAULT_MAX_SHEET_PIXELS
  if (!Number.isSafeInteger(maxPixels) || maxPixels < 1) {
    throw invalid('Weld bake maxPixels must be a positive integer')
  }
  const minimumIslandSize =
    opts.minimumIslandSize ?? DEFAULT_WELD_BAKE_MINIMUM_ISLAND_SIZE
  if (!Number.isSafeInteger(minimumIslandSize) || minimumIslandSize < 2) {
    throw invalid('Weld bake minimumIslandSize must be an integer of at least 2')
  }
  const densityScale = opts.densityScale ?? 1
  if (!Number.isFinite(densityScale) || densityScale <= 0) {
    throw invalid('Weld bake densityScale must be positive and finite')
  }
  const requestedSheetId = opts.sheetTextureId?.trim()
  if (opts.sheetTextureId !== undefined && !requestedSheetId) {
    throw invalid('Weld bake sheetTextureId must not be blank')
  }
  return {
    ownerPartId,
    gutter,
    maxAxis,
    maxPixels,
    minimumIslandSize,
    densityScale,
    sheetTextureId: requestedSheetId ?? WELD_BAKE_SHEET_TEXTURE_ID,
  }
}

// ---- Small vector helpers ----------------------------------------------------

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

function isValidRgba(value: Rgba): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (channel) =>
        Number.isInteger(channel) && channel >= 0 && channel <= 255,
    )
  )
}

function triangleCrossLength(
  points: readonly [Vec3, Vec3, Vec3],
): number {
  const value = cross(sub(points[1], points[0]), sub(points[2], points[0]))
  return Math.hypot(value.x, value.y, value.z)
}

// ---- Face plane projection -----------------------------------------------------

interface BakePlane {
  origin: Vec3
  tangent: Vec3
  bitangent: Vec3
  normal: Vec3
  minX: number
  minY: number
  spanX: number
  spanY: number
  cornerPoints: Array<{ x: number; y: number }>
}

function projectPoint(plane: BakePlane, point: Vec3): { x: number; y: number } {
  const relative = sub(point, plane.origin)
  return { x: dot(relative, plane.tangent), y: dot(relative, plane.bitangent) }
}

function unprojectPoint(
  plane: BakePlane,
  x: number,
  y: number,
): Vec3 {
  return {
    x: plane.origin.x + plane.tangent.x * x + plane.bitangent.x * y,
    y: plane.origin.y + plane.tangent.y * x + plane.bitangent.y * y,
    z: plane.origin.z + plane.tangent.z * x + plane.bitangent.z * y,
  }
}

const PLANE_EPSILON = 1e-12

function buildPlane(corners: readonly Vec3[], faceId: string): BakePlane {
  const normal = faceNormal(corners, 0)
  if (normal === null) {
    throw invalid(`Weld bake face "${faceId}" has no well-defined normal`, faceId)
  }
  // First usable edge gives the island x-axis, matching the paint
  // projection discipline of `projectFace` in allocateUv.ts.
  let tangent: Vec3 | null = null
  for (let index = 0; index < corners.length; index += 1) {
    const edge = sub(corners[(index + 1) % corners.length], corners[index])
    const along = dot(edge, normal)
    const projected: Vec3 = {
      x: edge.x - normal.x * along,
      y: edge.y - normal.y * along,
      z: edge.z - normal.z * along,
    }
    const length = Math.hypot(projected.x, projected.y, projected.z)
    if (length > PLANE_EPSILON) {
      tangent = {
        x: projected.x / length,
        y: projected.y / length,
        z: projected.z / length,
      }
      break
    }
  }
  if (tangent === null) {
    const axes: Vec3[] = [
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: 1 },
    ]
    axes.sort((a, b) => Math.abs(dot(a, normal)) - Math.abs(dot(b, normal)))
    const crossed = cross(normal, axes[0])
    const length = Math.hypot(crossed.x, crossed.y, crossed.z)
    if (!(length > PLANE_EPSILON)) {
      throw invalid(
        `Weld bake face "${faceId}" has no usable tangent on its plane`,
        faceId,
      )
    }
    tangent = {
      x: crossed.x / length,
      y: crossed.y / length,
      z: crossed.z / length,
    }
  }
  const bitangent = cross(normal, tangent)
  const plane: BakePlane = {
    origin: corners[0],
    tangent,
    bitangent,
    normal,
    minX: Infinity,
    minY: Infinity,
    spanX: 0,
    spanY: 0,
    cornerPoints: [],
  }
  let maxX = -Infinity
  let maxY = -Infinity
  for (const corner of corners) {
    const point = projectPoint(plane, corner)
    plane.cornerPoints.push(point)
    if (point.x < plane.minX) plane.minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < plane.minY) plane.minY = point.y
    if (point.y > maxY) maxY = point.y
  }
  plane.spanX = maxX - plane.minX
  plane.spanY = maxY - plane.minY
  if (!(plane.spanX > 0) || !(plane.spanY > 0)) {
    throw invalid(
      `Weld bake face "${faceId}" has no projected area on its own plane`,
      faceId,
    )
  }
  return plane
}

// ---- Source texel density -------------------------------------------------------

/**
 * Source texels traversed per world unit along each projected axis for one
 * textured fragment: the lengths of the Jacobian columns of the fragment's
 * plane-to-source-texel affine map. Null density (zero) for a fragment whose
 * projected triangle is degenerate.
 */
function fragmentDensity(
  fragment: WeldSurfaceFragment,
  plane: BakePlane,
  texture: TextureRecord,
  faceId: string,
): { x: number; y: number } {
  const projected = fragment.positions.map((point) =>
    projectPoint(plane, point),
  )
  const texels: Array<{ x: number; y: number }> = []
  for (let corner = 0; corner < 3; corner += 1) {
    const uv = evaluateWeldFragmentUv(fragment, fragment.positions[corner])
    if (uv === null || !Number.isFinite(uv.u) || !Number.isFinite(uv.v)) {
      throw unsupportedUv(
        faceId,
        fragment.partId,
        'a textured fragment corner has no usable source UV mapping',
      )
    }
    texels.push({ x: uv.u * texture.width, y: uv.v * texture.height })
  }
  const ax = projected[1].x - projected[0].x
  const ay = projected[1].y - projected[0].y
  const bx = projected[2].x - projected[0].x
  const by = projected[2].y - projected[0].y
  const det = ax * by - bx * ay
  if (!(Math.abs(det) > 0) || !Number.isFinite(det)) {
    return { x: 0, y: 0 }
  }
  const qax = texels[1].x - texels[0].x
  const qay = texels[1].y - texels[0].y
  const qbx = texels[2].x - texels[0].x
  const qby = texels[2].y - texels[0].y
  // Columns of Q * P^-1: texel-space movement per projected world unit.
  const colX = {
    x: (by * qax - ay * qbx) / det,
    y: (by * qay - ay * qby) / det,
  }
  const colY = {
    x: (-bx * qax + ax * qbx) / det,
    y: (-bx * qay + ax * qby) / det,
  }
  const densityX = Math.hypot(colX.x, colX.y)
  const densityY = Math.hypot(colY.x, colY.y)
  if (!Number.isFinite(densityX) || !Number.isFinite(densityY)) {
    throw unsupportedUv(
      faceId,
      fragment.partId,
      'a textured fragment has a non-finite source texel density',
    )
  }
  return { x: densityX, y: densityY }
}

// ---- Island rasterization ---------------------------------------------------------

function closestPointOnSegment(
  point: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
): { x: number; y: number } {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSq = dx * dx + dy * dy
  if (!(lengthSq > 0)) return { ...a }
  const t = Math.min(
    1,
    Math.max(
      0,
      ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq,
    ),
  )
  return { x: a.x + dx * t, y: a.y + dy * t }
}

/** Closest point on a projected triangle (interior points return themselves). */
function closestPointOnTriangle(
  point: { x: number; y: number },
  tri: readonly [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }],
): { x: number; y: number } {
  const [a, b, c] = tri
  const det = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)
  if (Math.abs(det) > 0) {
    const w1 =
      ((point.x - a.x) * (c.y - a.y) - (point.y - a.y) * (c.x - a.x)) / det
    const w2 =
      ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)) / det
    const w0 = 1 - w1 - w2
    if (w0 >= -1e-9 && w1 >= -1e-9 && w2 >= -1e-9) return { ...point }
  }
  let best: { x: number; y: number } | null = null
  let bestDistance = Infinity
  for (const [p, q] of [
    [a, b],
    [b, c],
    [c, a],
  ] as const) {
    const candidate = closestPointOnSegment(point, p, q)
    const distance =
      (candidate.x - point.x) * (candidate.x - point.x) +
      (candidate.y - point.y) * (candidate.y - point.y)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best!
}

interface IslandPlan extends PackableRect {
  mapping: WeldBakeMapping
  plane: BakePlane
  width: number
  height: number
  sourceDensity: { x: number; y: number }
  effectiveDensity: { x: number; y: number }
}

interface RasterizeIslandStats {
  pixels: Uint8Array
  pass1Filled: number
  sampled: number
  nearestFill: number
  sliverFallback: boolean
}

function rasterizeIsland(
  plan: IslandPlan,
  textures: readonly TextureRecord[],
  checkCancelled: () => void,
): RasterizeIslandStats {
  const { mapping, plane, width, height } = plan
  const pixels = new Uint8Array(width * height * 4)
  const filled = new Uint8Array(width * height)
  let filledCount = 0
  let sampled = 0

  const store = (index: number, color: Rgba): void => {
    const offset = index * 4
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
    filled[index] = 1
    filledCount += 1
    sampled += 1
  }

  // Pass 1: sample only surviving fragments at output texel centres.
  for (let y = 0; y < height; y += 1) {
    checkCancelled()
    const planeY = plane.minY + ((y + 0.5) / height) * plane.spanY
    for (let x = 0; x < width; x += 1) {
      const planeX = plane.minX + ((x + 0.5) / width) * plane.spanX
      const point = unprojectPoint(plane, planeX, planeY)
      const fragment = findVisibleWeldFragment(mapping.fragments, point)
      if (fragment === null) continue
      const color = sampleWeldFragmentColor(fragment, point, textures)
      if (color === null) continue
      store(y * width + x, color)
    }
  }

  const pass1Filled = filledCount
  let sliverFallback = false
  if (filledCount === 0) {
    sliverFallback = true
    // Thin sliver that no texel centre lands inside: clamp each texel centre
    // to the nearest point of the nearest surviving fragment and sample there.
    const projectedFragments = mapping.fragments.map((fragment) => ({
      fragment,
      tri: fragment.positions.map((point) =>
        projectPoint(plane, point),
      ) as [
        { x: number; y: number },
        { x: number; y: number },
        { x: number; y: number },
      ],
    }))
    for (let y = 0; y < height; y += 1) {
      checkCancelled()
      const planeY = plane.minY + ((y + 0.5) / height) * plane.spanY
      for (let x = 0; x < width; x += 1) {
        const planeX = plane.minX + ((x + 0.5) / width) * plane.spanX
        let bestFragment: WeldSurfaceFragment | null = null
        let bestPoint: { x: number; y: number } | null = null
        let bestDistance = Infinity
        for (const { fragment, tri } of projectedFragments) {
          const closest = closestPointOnTriangle({ x: planeX, y: planeY }, tri)
          const distance =
            (closest.x - planeX) * (closest.x - planeX) +
            (closest.y - planeY) * (closest.y - planeY)
          if (distance < bestDistance) {
            bestDistance = distance
            bestFragment = fragment
            bestPoint = closest
          }
        }
        if (bestFragment === null || bestPoint === null) continue
        const point = unprojectPoint(plane, bestPoint.x, bestPoint.y)
        const color = sampleWeldFragmentColor(bestFragment, point, textures)
        if (color === null) continue
        store(y * width + x, color)
      }
    }
  }

  if (filledCount === 0) {
    throw invalid(
      `Weld bake face "${mapping.faceId}" has no surviving fragment paint to sample`,
      mapping.faceId,
    )
  }

  // Pass 2: fill centres outside the polygon from the nearest covered texel
  // (multi-source BFS over the island grid, row-major deterministic order).
  const queue: number[] = []
  for (let index = 0; index < width * height; index += 1) {
    if (filled[index] === 1) queue.push(index)
  }
  const filledBeforeSpread = filledCount
  for (let head = 0; head < queue.length; head += 1) {
    if ((head & 1023) === 0) checkCancelled()
    const index = queue[head]
    const x = index % width
    const y = Math.floor(index / width)
    const neighbours: Array<[number, number]> = [
      [x - 1, y],
      [x + 1, y],
      [x, y - 1],
      [x, y + 1],
    ]
    for (const [nx, ny] of neighbours) {
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
      const neighbour = ny * width + nx
      if (filled[neighbour] === 1) continue
      const from = index * 4
      const to = neighbour * 4
      pixels[to] = pixels[from]
      pixels[to + 1] = pixels[from + 1]
      pixels[to + 2] = pixels[from + 2]
      pixels[to + 3] = pixels[from + 3]
      filled[neighbour] = 1
      queue.push(neighbour)
      filledCount += 1
    }
  }

  return {
    pixels,
    pass1Filled,
    sampled,
    nearestFill: filledCount - filledBeforeSpread,
    sliverFallback,
  }
}

// ---- Copy helpers ----------------------------------------------------------------

function copyFace(face: Face): Face {
  if (face.textureId === null) {
    return {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: [...face.baseColor] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    }
  }
  return {
    id: face.id,
    vertexIds: [...face.vertexIds],
    baseColor: [...face.baseColor] as Rgba,
    textureId: face.textureId,
    slot: face.slot,
    uvs: face.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
  }
}

function chooseSheetTextureId(
  requested: string,
  taken: ReadonlySet<string>,
): string {
  if (!taken.has(requested)) return requested
  let suffix = 1
  while (taken.has(`${requested}-${suffix}`)) {
    suffix += 1
  }
  return `${requested}-${suffix}`
}

function ceilForSize(value: number): number {
  // Absorb floating-point noise just above an exact integer (e.g. a density
  // product that is mathematically 128) without shrinking genuine sizes.
  return Math.ceil(value - 1e-9 * Math.max(1, value))
}

// ---- Main entry point --------------------------------------------------------------

/**
 * Bake every `bake` face of a committed Weld surface mapping into padded
 * islands on one new packed sheet texture. Returns the candidate mesh and
 * the sheet as a texture addition, or a typed failure (before any document
 * edit could be derived from it) when the islands cannot fit the limits or
 * a surviving fragment cannot be sampled. Inputs are never mutated.
 */
export function bakeWeldSurfaces(
  surfaces: WeldSurfaceMappingSuccess,
  textures: readonly TextureRecord[],
  options: WeldSurfaceBakeOptions,
): WeldSurfaceBakeResult {
  return bakeWeldSurfacesWithMetrics(surfaces, textures, options).result
}

/**
 * Instrumented bake entry point: identical result to {@link bakeWeldSurfaces}
 * plus deterministic counters and per-phase timings (planning, rasterizing,
 * gutter replication and mesh/sheet assembly).
 */
export function bakeWeldSurfacesWithMetrics(
  surfaces: WeldSurfaceMappingSuccess,
  textures: readonly TextureRecord[],
  options: WeldSurfaceBakeOptions,
): { result: WeldSurfaceBakeResult; metrics: WeldSurfaceBakeMetrics } {
  const metrics = createBakeMetrics()
  const started = nowMs()
  let result: WeldSurfaceBakeResult
  try {
    result = bakeWeldSurfacesOrThrow(surfaces, textures, options, metrics)
  } catch (error) {
    if (error instanceof BakeError) {
      result = error.failure
    } else {
      throw error
    }
  }
  metrics.phases.totalMs = nowMs() - started
  return { result, metrics }
}

function bakeWeldSurfacesOrThrow(
  surfaces: WeldSurfaceMappingSuccess,
  textures: readonly TextureRecord[],
  options: WeldSurfaceBakeOptions,
  metrics: WeldSurfaceBakeMetrics,
): WeldSurfaceBakeSuccess {
  const signal = options.signal
  const checkCancelled = (): void => {
    if (signal?.aborted) {
      throw cancelledError()
    }
  }
  const enterPhase = (phase: WeldSurfaceBakePhase): void => {
    options.onPhase?.(phase)
    checkCancelled()
  }
  const planStarted = nowMs()
  enterPhase('plan')
  const resolved = resolveOptions(options)

  if (
    surfaces === null ||
    typeof surfaces !== 'object' ||
    !Array.isArray(surfaces.mesh?.faces) ||
    !Array.isArray(surfaces.mesh?.vertices) ||
    !Array.isArray(surfaces.mappings)
  ) {
    throw invalid('Weld bake requires a committed surface mapping with a mesh')
  }
  if (surfaces.mesh.faces.length !== surfaces.mappings.length) {
    throw invalid(
      'Weld bake mesh faces do not match its surface mappings',
    )
  }
  if (!Array.isArray(textures)) {
    throw invalid('Weld bake requires the source texture records')
  }

  const verticesById = new Map<string, Vec3>()
  for (const vertex of surfaces.mesh.vertices) {
    if (!isFiniteVec3(vertex.position)) {
      throw invalid(`Weld bake vertex "${vertex.id}" is not finite`)
    }
    if (verticesById.has(vertex.id)) {
      throw invalid(`Weld bake has duplicate vertex id "${vertex.id}"`)
    }
    verticesById.set(vertex.id, vertex.position)
  }

  const texturesById = new Map<string, TextureRecord>()
  for (const texture of textures) {
    if (texturesById.has(texture.id)) {
      throw invalid(`Weld bake has duplicate texture id "${texture.id}"`)
    }
    texturesById.set(texture.id, texture)
  }

  const seenFaceIds = new Set<string>()
  const plans: IslandPlan[] = []

  for (let faceIndex = 0; faceIndex < surfaces.mappings.length; faceIndex += 1) {
    checkCancelled()
    const mapping = surfaces.mappings[faceIndex]
    const meshFace = surfaces.mesh.faces[faceIndex]
    if (mapping.faceId !== meshFace.id) {
      throw invalid(
        `Weld bake mesh face ${faceIndex} does not match its surface mapping`,
        meshFace.id,
      )
    }
    if (seenFaceIds.has(meshFace.id)) {
      throw invalid(`Weld bake has duplicate face id "${meshFace.id}"`, meshFace.id)
    }
    seenFaceIds.add(meshFace.id)
    if (mapping.kind !== 'bake') {
      continue
    }
    if (mapping.fragments.length === 0) {
      throw invalid(
        `Weld bake face "${mapping.faceId}" has no surviving source fragments`,
        mapping.faceId,
      )
    }
    const corners: Vec3[] = []
    for (const vertexId of meshFace.vertexIds) {
      const position = verticesById.get(vertexId)
      if (position === undefined) {
        throw invalid(
          `Weld bake face "${mapping.faceId}" references unknown vertex "${vertexId}"`,
          mapping.faceId,
        )
      }
      corners.push(position)
    }
    if (corners.length < 3) {
      throw invalid(
        `Weld bake face "${mapping.faceId}" has fewer than three corners`,
        mapping.faceId,
      )
    }
    const plane = buildPlane(corners, mapping.faceId)

    let densityX = 0
    let densityY = 0
    for (const fragment of mapping.fragments) {
      for (const point of fragment.positions) {
        if (!isFiniteVec3(point)) {
          throw invalid(
            `Weld bake face "${mapping.faceId}" has a non-finite fragment position`,
            mapping.faceId,
          )
        }
      }
      if (!(triangleCrossLength(fragment.positions) > 0)) {
        throw invalid(
          `Weld bake face "${mapping.faceId}" fragment from part "${fragment.partId}" is degenerate`,
          mapping.faceId,
        )
      }
      if (!isValidRgba(fragment.baseColor)) {
        throw invalid(
          `Weld bake face "${mapping.faceId}" fragment from part "${fragment.partId}" has an invalid base colour`,
          mapping.faceId,
        )
      }
      if (fragment.textureId === null) {
        continue
      }
      metrics.counters.texturedFragments += 1
      const texture = texturesById.get(fragment.textureId)
      if (texture === undefined) {
        throw missingTexture(mapping.faceId, fragment.textureId, fragment.partId)
      }
      // 7t3.5: baking reparameterizes fragments from possibly several
      // source pages onto one new island per face — a destructive
      // reprojection tangent vectors cannot survive losslessly (source
      // bases differ per fragment and texels are resampled, not moved
      // 1:1). Refuse preflight, before any sheet is allocated, with
      // the original pages untouched.
      if (texture.normalMap !== undefined) {
        throw invalid(
          `Weld bake face "${mapping.faceId}" fragment from part "${fragment.partId}" uses texture "${texture.id}" with a normal map. Baking would discard its relief through an unsupported reprojection; remove the normal map before welding these surfaces. The original project is intact.`,
          mapping.faceId,
          texture.id,
        )
      }
      if (
        !Number.isSafeInteger(texture.width) ||
        !Number.isSafeInteger(texture.height) ||
        texture.width <= 0 ||
        texture.height <= 0 ||
        texture.pixels.length !== texture.width * texture.height * 4
      ) {
        throw invalid(
          `Weld bake face "${mapping.faceId}" texture "${texture.id}" does not hold its declared pixels`,
          mapping.faceId,
          texture.id,
        )
      }
      const density = fragmentDensity(fragment, plane, texture, mapping.faceId)
      if (density.x > densityX) densityX = density.x
      if (density.y > densityY) densityY = density.y
    }

    // Island size from source texel density along each projected axis. An
    // axis with no measurable density (solid paint, or a constant UV along
    // that axis) falls back to a density that reaches the minimum island
    // size on the longest axis, and the longest axis is then raised to the
    // minimum outright so solid seams stay editable at a useful resolution.
    const fallbackDensity =
      resolved.minimumIslandSize / Math.max(plane.spanX, plane.spanY)
    const effectiveDensityX =
      densityX > 0 ? densityX * resolved.densityScale : fallbackDensity
    const effectiveDensityY =
      densityY > 0 ? densityY * resolved.densityScale : fallbackDensity
    let rawWidth = plane.spanX * effectiveDensityX
    let rawHeight = plane.spanY * effectiveDensityY
    const longest = Math.max(rawWidth, rawHeight)
    if (!(Number.isFinite(longest) && longest > 0)) {
      throw overflow(
        {
          width: resolved.maxAxis * 2,
          height: resolved.maxAxis * 2,
        },
        { maxAxis: resolved.maxAxis, maxPixels: resolved.maxPixels },
      )
    }
    if (longest < resolved.minimumIslandSize) {
      const factor = resolved.minimumIslandSize / longest
      rawWidth *= factor
      rawHeight *= factor
    }
    const width = Math.max(2, ceilForSize(rawWidth))
    const height = Math.max(2, ceilForSize(rawHeight))
    const paddedWidth = width + resolved.gutter * 2
    const paddedHeight = height + resolved.gutter * 2
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      !Number.isSafeInteger(paddedWidth) ||
      !Number.isSafeInteger(paddedHeight)
    ) {
      throw overflow(
        {
          width: Number.isSafeInteger(paddedWidth)
            ? paddedWidth
            : resolved.maxAxis * 2,
          height: Number.isSafeInteger(paddedHeight)
            ? paddedHeight
            : resolved.maxAxis * 2,
        },
        { maxAxis: resolved.maxAxis, maxPixels: resolved.maxPixels },
      )
    }

    plans.push({
      mapping,
      plane,
      width,
      height,
      sourceDensity: { x: densityX, y: densityY },
      effectiveDensity: {
        x: width / plane.spanX,
        y: height / plane.spanY,
      },
      paddedWidth,
      paddedHeight,
      stableIndex: plans.length,
    })
  }

  metrics.counters.bakeFaces = plans.length
  if (plans.length === 0) {
    metrics.phases.planMs = nowMs() - planStarted
    return {
      ok: true,
      mesh: {
        vertices: surfaces.mesh.vertices.map((vertex) => ({
          id: vertex.id,
          position: { ...vertex.position },
        })),
        faces: surfaces.mesh.faces.map(copyFace),
      },
      textureAdditions: [],
      textures: [],
      islands: [],
      bakedCount: 0,
      sheetTextureId: null,
      sheet: null,
    }
  }

  // Layout before allocating any sheet pixels: overflow fails atomically.
  let layout: ShelfPackLayout<IslandPlan> | null = null
  try {
    layout = planShelfPackLayout(plans, {
      maxAxis: resolved.maxAxis,
      maxPixels: resolved.maxPixels,
    })
  } finally {
    metrics.phases.planMs = nowMs() - planStarted
  }
  if (layout === null) {
    throw overflow(requiredShelfPackSize(plans), {
      maxAxis: resolved.maxAxis,
      maxPixels: resolved.maxPixels,
    })
  }

  const sheetTextureId = chooseSheetTextureId(
    resolved.sheetTextureId,
    new Set(texturesById.keys()),
  )
  metrics.counters.sheetWidth = layout.width
  metrics.counters.sheetHeight = layout.height
  metrics.counters.sheetTexels = layout.width * layout.height
  metrics.counters.sheetBytes = layout.width * layout.height * 4

  // ---- Rasterize every island before writing gutters or assembling faces ----
  enterPhase('raster')
  const rasterStarted = nowMs()
  const sheetPixels = new Uint8Array(layout.width * layout.height * 4)
  const placementByPlan = new Map<IslandPlan, { x: number; y: number }>()
  for (const placed of layout.placements) {
    placementByPlan.set(placed.region, { x: placed.x, y: placed.y })
  }
  const islandPixelsByPlan = new Map<IslandPlan, Uint8Array>()
  try {
    for (const plan of plans) {
      checkCancelled()
      const stats = rasterizeIsland(plan, textures, checkCancelled)
      islandPixelsByPlan.set(plan, stats.pixels)
      metrics.counters.rasterizedIslands += 1
      metrics.counters.rasterizedTexels += plan.width * plan.height
      metrics.counters.sampledTexels += stats.sampled
      metrics.counters.nearestFillTexels += stats.nearestFill
      if (stats.sliverFallback) {
        metrics.counters.sliverFallbackIslands += 1
      } else if (stats.pass1Filled < plan.width * plan.height) {
        metrics.counters.partialCoverageIslands += 1
      }
    }
  } finally {
    metrics.phases.rasterMs = nowMs() - rasterStarted
  }

  // ---- Write interiors plus row-major gutter replication ----
  enterPhase('gutter')
  const gutterStarted = nowMs()
  try {
    for (const plan of plans) {
      checkCancelled()
      const placed = placementByPlan.get(plan)!
      const islandPixels = islandPixelsByPlan.get(plan)!
      const interiorX = placed.x + resolved.gutter
      const interiorY = placed.y + resolved.gutter
      for (let localY = -resolved.gutter; localY < plan.height + resolved.gutter; localY += 1) {
        checkCancelled()
        const clampedY = Math.min(plan.height - 1, Math.max(0, localY))
        const sheetY = interiorY + localY
        for (let localX = -resolved.gutter; localX < plan.width + resolved.gutter; localX += 1) {
          const clampedX = Math.min(plan.width - 1, Math.max(0, localX))
          const sourceOffset = (clampedY * plan.width + clampedX) * 4
          const destinationOffset =
            (sheetY * layout.width + interiorX + localX) * 4
          sheetPixels[destinationOffset] = islandPixels[sourceOffset]
          sheetPixels[destinationOffset + 1] = islandPixels[sourceOffset + 1]
          sheetPixels[destinationOffset + 2] = islandPixels[sourceOffset + 2]
          sheetPixels[destinationOffset + 3] = islandPixels[sourceOffset + 3]
        }
      }
      metrics.counters.gutterTexels +=
        (plan.width + resolved.gutter * 2) * (plan.height + resolved.gutter * 2) -
        plan.width * plan.height
    }
  } finally {
    metrics.phases.gutterMs = nowMs() - gutterStarted
  }

  // ---- Assemble editable faces, UVs and island reports ----
  enterPhase('assemble')
  const assembleStarted = nowMs()
  const islands: WeldBakedIslandReport[] = []
  const bakedFaceById = new Map<string, MappedFace>()
  try {
    plans.forEach((plan, slot) => {
      checkCancelled()
      const placed = placementByPlan.get(plan)!
      const interiorX = placed.x + resolved.gutter
      const interiorY = placed.y + resolved.gutter
      const { plane, mapping } = plan
      const meshFace = surfaces.mesh.faces.find(
        (candidate) => candidate.id === mapping.faceId,
      )!
      const uvs: Uv[] = plane.cornerPoints.map((point) => {
        const fractionX = plane.spanX > 0 ? (point.x - plane.minX) / plane.spanX : 0
        const fractionY = plane.spanY > 0 ? (point.y - plane.minY) / plane.spanY : 0
        const pixelX = interiorX + 0.5 + fractionX * (plan.width - 1)
        const pixelY = interiorY + 0.5 + fractionY * (plan.height - 1)
        return { u: pixelX / layout.width, v: pixelY / layout.height }
      })
      bakedFaceById.set(mapping.faceId, {
        id: mapping.faceId,
        vertexIds: [...meshFace.vertexIds],
        baseColor: [...mapping.fragments[0].baseColor] as Rgba,
        textureId: sheetTextureId,
        slot,
        uvs,
      })
      islands.push({
        faceId: mapping.faceId,
        reason: mapping.reason,
        sheetTextureId,
        slot,
        sheetRect: {
          x: interiorX,
          y: interiorY,
          width: plan.width,
          height: plan.height,
        },
        islandSize: { width: plan.width, height: plan.height },
        sourceDensity: plan.sourceDensity,
        effectiveDensity: plan.effectiveDensity,
        fragmentCount: mapping.fragments.length,
      })
    })
  } finally {
    metrics.phases.assembleMs = nowMs() - assembleStarted
  }

  const sheet: TextureRecord = {
    id: sheetTextureId,
    ownerPartId: resolved.ownerPartId,
    width: layout.width,
    height: layout.height,
    pixels: sheetPixels,
    kind: 'imported',
    source: {
      name: WELD_BAKE_SHEET_SOURCE_NAME,
      uri: null,
      mimeType: 'image/png',
      width: layout.width,
      height: layout.height,
      wrap: 'clamp',
    },
  }

  return {
    ok: true,
    mesh: {
      vertices: surfaces.mesh.vertices.map((vertex) => ({
        id: vertex.id,
        position: { ...vertex.position },
      })),
      faces: surfaces.mesh.faces.map((face) => {
        const baked = bakedFaceById.get(face.id)
        return baked ?? copyFace(face)
      }),
    },
    textureAdditions: [sheet],
    textures: [sheet],
    islands,
    bakedCount: plans.length,
    sheetTextureId,
    sheet: { width: layout.width, height: layout.height },
  }
}
