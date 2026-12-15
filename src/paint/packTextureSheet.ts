/**
 * Pack a model scope into one editable arbitrary-UV texture sheet.
 *
 * Simplify Model first merges coplanar seams, then every in-scope face must
 * reference one texture so Paint and GLB export see a single editable image.
 * This module is the renderer-free planner/applier for that pack:
 *
 * - imported or slot-mapped faces keep their raw UV loops. Each source
 *   texture's needed pixel footprints are grouped transitively when they
 *   intersect or touch, copied once at 1:1 into the sheet, and translated UVs
 *   keep shared source pixels shared on the sheet;
 * - pixels outside a source image are filled by clamp-to-edge replication so
 *   the existing `wrap: "clamp"` appearance survives without resampling;
 * - every solid face gets an independent solid-colour island using the same
 *   projection/fit and texel-centre inset discipline as the shared atlas;
 * - every region is padded by a one-pixel gutter and laid out deterministically
 *   with power-of-two dimensions;
 * - textures still referenced outside scope keep their exact bytes, and
 *   unreferenced old records are removed with valid owners reassigned.
 *
 * Planning is pure. A failure returns before any pixel buffer is allocated or
 * any document record is replaced, so action wiring can commit a successful
 * plan as exactly one `EditorSession.apply` undo step. Hidden and locked parts
 * are the caller's responsibility: pass only the explicit scope part ids.
 */

import {
  authoredFaceFlags,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import { projectFace, type FaceProjection } from './allocateUv'
import {
  copyReliefRect,
  createNeutralReliefField,
  decodeReliefField,
  encodeReliefField,
  reliefMetaOf,
  reliefSignature,
  type ReliefField,
  type ReliefMeta,
} from './reliefTransform'

/** Source name recorded on the packed sheet texture. */
export const PACK_SHEET_SOURCE_NAME = 'Packed simplify sheet'

/** Default square side for one solid face island. */
export const DEFAULT_SOLID_ISLAND_SIZE = 32

/** Default one-pixel gutter around every packed region. */
export const DEFAULT_SHEET_GUTTER = 1

/** Default largest accepted sheet axis. */
export const DEFAULT_MAX_SHEET_AXIS = 4096

/** Default largest accepted sheet area in pixels. */
export const DEFAULT_MAX_SHEET_PIXELS = 8_388_608

/** Packing knobs. Omitted fields use the documented defaults. */
export interface PackTextureSheetOptions {
  /** Square side for each solid face island; retry at 16 or 8 when tight. */
  solidIslandSize?: number
  /** Padding around every copied region and island. */
  gutter?: number
  /** Largest accepted sheet width or height. */
  maxAxis?: number
  /** Largest accepted sheet pixel count, `width * height`. */
  maxPixels?: number
}

/** Integer pixel rectangle in upper-left image space. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** One packed region as reported to the caller. */
export interface PackedRegionReport {
  kind: 'source' | 'solid'
  /** Source texture id for a copied region, or null for a solid island. */
  textureId: string | null
  /** Faces remapped onto this region. */
  faceIds: string[]
  /** Copied source rectangle in source pixels, or null for a solid island. */
  sourceRect: PixelRect | null
  /** Paintable interior rectangle in sheet pixels, excluding the gutter. */
  sheetRect: PixelRect
}

/** Successful pack details. */
export interface PackedTextureSheetReport {
  sheetTextureId: string
  width: number
  height: number
  /** Copied source textures/groups. */
  sourceRegions: number
  /** Independent solid-colour islands. */
  solidIslands: number
  /** Faces on in-scope parts that were remapped. */
  inScopeFaces: number
  mappedFaces: number
  solidFaces: number
  removedTextureIds: string[]
  retainedTextureIds: string[]
  regions: PackedRegionReport[]
}

/**
 * Read-only projection of one pack before any pixel buffer is allocated.
 * `width`/`height` are the projected power-of-two sheet dimensions,
 * `usedWidth`/`usedHeight` the farthest painted content extent including the
 * one-pixel gutter, `usedArea` the sum of unpadded region areas and
 * `sheetArea` the full sheet area. `affectedFaceIds` covers every in-scope
 * face (all of them are remapped) and `affectedTextureIds` the created sheet
 * plus removed and re-owned records.
 */
export interface PackTextureSheetPlan {
  sheetTextureId: string
  width: number
  height: number
  gutter: number
  solidIslandSize: number
  maxAxis: number
  maxPixels: number
  usedWidth: number
  usedHeight: number
  usedArea: number
  sheetArea: number
  sourceRegions: number
  solidIslands: number
  inScopeFaces: number
  mappedFaces: number
  solidFaces: number
  regions: PackedRegionReport[]
  removedTextureIds: string[]
  retainedTextureIds: string[]
  affectedPartIds: string[]
  affectedFaceIds: string[]
  affectedTextureIds: string[]
}

export type PackTextureSheetPlanResult =
  | { ok: true; plan: PackTextureSheetPlan }
  | PackTextureSheetFailure

/** Replacement document plus the actionable pack report. */
export interface PackTextureSheetSuccess {
  ok: true
  document: ProjectDocument
  report: PackedTextureSheetReport
}

/** No usable faces were supplied. */
export interface PackTextureSheetNoScopeFailure {
  ok: false
  code: 'no-scope'
  message: string
}

/** A raw UV loop or solid projection cannot be packed safely. */
export interface PackTextureSheetUnsupportedUvFailure {
  ok: false
  code: 'unsupported-uv'
  message: string
  partId: string
  faceId: string
  retry: string[]
}

/** The smallest deterministic layout still exceeds the configured limits. */
export interface PackTextureSheetOverflowFailure {
  ok: false
  code: 'overflow'
  message: string
  required: { width: number; height: number }
  limits: { maxAxis: number; maxPixels: number }
  retry: string[]
}

export type PackTextureSheetFailure =
  | PackTextureSheetNoScopeFailure
  | PackTextureSheetUnsupportedUvFailure
  | PackTextureSheetOverflowFailure

export type PackTextureSheetResult =
  | PackTextureSheetSuccess
  | PackTextureSheetFailure

interface ResolvedOptions {
  solidIslandSize: number
  gutter: number
  maxAxis: number
  maxPixels: number
}

interface SourceFaceRef {
  partId: string
  partIndex: number
  face: MappedFace
  faceIndex: number
}

interface RegionBase {
  /** Deterministic generation order, used as the final layout tie-break. */
  stableIndex: number
  contentWidth: number
  contentHeight: number
  paddedWidth: number
  paddedHeight: number
}

interface SourceRegion extends RegionBase {
  kind: 'source'
  texture: TextureRecord
  sourceX: number
  sourceY: number
  faces: SourceFaceRef[]
}

interface SolidRegion extends RegionBase {
  kind: 'solid'
  part: PartRecord
  partId: string
  face: SolidFace
  projection: FaceProjection
}

type Region = SourceRegion | SolidRegion

interface PlacedRegion {
  region: Region
  cellX: number
  cellY: number
}

interface Layout {
  width: number
  height: number
  placements: PlacedRegion[]
}

class PackError extends Error {
  readonly failure: PackTextureSheetFailure

  constructor(failure: PackTextureSheetFailure) {
    super(failure.message)
    this.name = 'PackError'
    this.failure = failure
  }
}

function unsupportedUv(
  partId: string,
  faceId: string,
  detail: string,
): PackError {
  return new PackError({
    ok: false,
    code: 'unsupported-uv',
    message: `Cannot pack face "${faceId}" on part "${partId}": ${detail}`,
    partId,
    faceId,
    retry: [
      'Fix or reimport that face UV mapping',
      'Hide or lock the part so it stays out of scope',
    ],
  })
}

function resolveOptions(
  options: PackTextureSheetOptions,
): ResolvedOptions {
  const solidIslandSize =
    options.solidIslandSize ?? DEFAULT_SOLID_ISLAND_SIZE
  const gutter = options.gutter ?? DEFAULT_SHEET_GUTTER
  const maxAxis = options.maxAxis ?? DEFAULT_MAX_SHEET_AXIS
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_SHEET_PIXELS

  if (!Number.isSafeInteger(solidIslandSize) || solidIslandSize < 2) {
    throw new Error('solidIslandSize must be an integer of at least 2')
  }
  if (!Number.isSafeInteger(gutter) || gutter < 0) {
    throw new Error('gutter must be a non-negative integer')
  }
  if (!Number.isSafeInteger(maxAxis) || maxAxis < 1) {
    throw new Error('maxAxis must be a positive integer')
  }
  if (!Number.isSafeInteger(maxPixels) || maxPixels < 1) {
    throw new Error('maxPixels must be a positive integer')
  }

  return { solidIslandSize, gutter, maxAxis, maxPixels }
}

/**
 * Integer footprint of a face's raw UV loop in source pixel space. Values are
 * not clamped: raw UVs outside 0-1 are part of the current clamp appearance.
 */
function faceFootprint(
  texture: TextureRecord,
  ref: SourceFaceRef,
): PixelRect {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const uv of ref.face.uvs) {
    const x = uv.u * texture.width
    const y = uv.v * texture.height
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw unsupportedUv(
        ref.partId,
        ref.face.id,
        'a UV coordinate does not resolve to a finite source pixel position',
      )
    }
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }

  const x0 = Math.floor(minX)
  const y0 = Math.floor(minY)
  let x1 = Math.ceil(maxX)
  let y1 = Math.ceil(maxY)
  if (x1 <= x0) x1 = x0 + 1
  if (y1 <= y0) y1 = y0 + 1

  if (
    !Number.isSafeInteger(x0) ||
    !Number.isSafeInteger(y0) ||
    !Number.isSafeInteger(x1) ||
    !Number.isSafeInteger(y1) ||
    !Number.isSafeInteger(x1 - x0) ||
    !Number.isSafeInteger(y1 - y0)
  ) {
    throw unsupportedUv(
      ref.partId,
      ref.face.id,
      'the UV footprint is too large to represent as safe pixel bounds',
    )
  }

  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

function rectsTouch(a: PixelRect, b: PixelRect): boolean {
  return (
    a.x <= b.x + b.width &&
    b.x <= a.x + a.width &&
    a.y <= b.y + b.height &&
    b.y <= a.y + a.height
  )
}

interface SourceGroup {
  faces: SourceFaceRef[]
  rect: PixelRect
}

/** Group one texture's faces transitively when their footprints touch. */
function groupSourceFaces(
  texture: TextureRecord,
  refs: readonly SourceFaceRef[],
): SourceGroup[] {
  const rects = refs.map((ref) => faceFootprint(texture, ref))
  const parent = rects.map((_, index) => index)

  const find = (index: number): number => {
    let current = index
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]]
      current = parent[current]
    }
    return current
  }

  const union = (left: number, right: number): void => {
    const a = find(left)
    const b = find(right)
    if (a !== b) {
      parent[b] = a
    }
  }

  for (let a = 0; a < rects.length; a += 1) {
    for (let b = a + 1; b < rects.length; b += 1) {
      if (rectsTouch(rects[a], rects[b])) {
        union(a, b)
      }
    }
  }

  const members = new Map<number, number[]>()
  rects.forEach((_, index) => {
    const root = find(index)
    const list = members.get(root) ?? []
    list.push(index)
    members.set(root, list)
  })

  const groups: Array<SourceGroup & { order: number }> = []
  for (const indices of members.values()) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let order = Number.POSITIVE_INFINITY
    for (const index of indices) {
      const rect = rects[index]
      if (rect.x < minX) minX = rect.x
      if (rect.y < minY) minY = rect.y
      if (rect.x + rect.width > maxX) maxX = rect.x + rect.width
      if (rect.y + rect.height > maxY) maxY = rect.y + rect.height
      if (index < order) order = index
    }
    groups.push({
      faces: indices.map((index) => refs[index]),
      rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
      order,
    })
  }

  groups.sort(
    (a, b) =>
      a.rect.x - b.rect.x || a.rect.y - b.rect.y || a.order - b.order,
  )

  return groups.map(({ faces, rect }) => ({ faces, rect }))
}

function buildRegions(
  document: ProjectDocument,
  scopeParts: readonly PartRecord[],
  options: ResolvedOptions,
): Region[] {
  const textureById = new Map(
    document.textures.map((texture) => [texture.id, texture]),
  )
  const byTexture = new Map<string, SourceFaceRef[]>()

  scopeParts.forEach((part, partIndex) => {
    part.mesh.faces.forEach((face, faceIndex) => {
      if (face.textureId === null) {
        return
      }
      if (!textureById.has(face.textureId)) {
        throw unsupportedUv(
          part.id,
          face.id,
          `it references unknown texture "${face.textureId}"`,
        )
      }
      const ref: SourceFaceRef = {
        partId: part.id,
        partIndex,
        face,
        faceIndex,
      }
      const list = byTexture.get(face.textureId) ?? []
      list.push(ref)
      byTexture.set(face.textureId, list)
    })
  })

  const regions: Region[] = []
  let stableIndex = 0
  const padded = (content: number): number => content + options.gutter * 2

  // Source textures follow document order; within one texture, groups keep
  // their min-X/min-Y ordering. This is the deterministic region order.
  for (const texture of document.textures) {
    const refs = byTexture.get(texture.id)
    if (refs === undefined) {
      continue
    }
    for (const group of groupSourceFaces(texture, refs)) {
      regions.push({
        kind: 'source',
        stableIndex,
        texture,
        sourceX: group.rect.x,
        sourceY: group.rect.y,
        contentWidth: group.rect.width,
        contentHeight: group.rect.height,
        paddedWidth: padded(group.rect.width),
        paddedHeight: padded(group.rect.height),
        faces: group.faces,
      })
      stableIndex += 1
    }
  }

  // Solid islands follow part order then face order, after every source group.
  for (const part of scopeParts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) {
        continue
      }
      let projection: FaceProjection
      try {
        projection = projectFace(part, face, options.solidIslandSize)
      } catch (error) {
        throw unsupportedUv(
          part.id,
          face.id,
          error instanceof Error
            ? error.message
            : 'its geometry cannot be projected into a solid island',
        )
      }
      regions.push({
        kind: 'solid',
        stableIndex,
        part,
        partId: part.id,
        face,
        projection,
        contentWidth: options.solidIslandSize,
        contentHeight: options.solidIslandSize,
        paddedWidth: padded(options.solidIslandSize),
        paddedHeight: padded(options.solidIslandSize),
      })
      stableIndex += 1
    }
  }

  return regions
}

export function nextPowerOfTwo(value: number): number {
  let power = 1
  while (power < value) {
    power *= 2
  }
  return power
}

/** Structural minimum a region must carry for the shared shelf layout. */
export interface PackableRect {
  paddedWidth: number
  paddedHeight: number
  stableIndex: number
}

/** One region placed by the shelf layout, in padded-cell pixels. */
export interface ShelfPackPlacement<T> {
  region: T
  x: number
  y: number
}

/** Smallest-area power-of-two shelf layout within the configured limits. */
export interface ShelfPackLayout<T> {
  width: number
  height: number
  placements: Array<ShelfPackPlacement<T>>
}

interface ShelfPackResult<T> {
  placements: Array<ShelfPackPlacement<T>>
  usedHeight: number
}

function sortPackableRects<T extends PackableRect>(
  regions: readonly T[],
): T[] {
  return [...regions].sort(
    (a, b) =>
      b.paddedHeight - a.paddedHeight ||
      b.paddedWidth - a.paddedWidth ||
      a.stableIndex - b.stableIndex,
  )
}

/**
 * Smallest deterministic power-of-two sheet size that can hold `regions` at
 * the narrowest feasible width, for overflow reporting. Callers that impose
 * larger limits may find a smaller-area layout than this size.
 */
export function requiredShelfPackSize<T extends PackableRect>(
  regions: readonly T[],
): { width: number; height: number } {
  const sorted = sortPackableRects(regions)
  const widest = sorted.reduce(
    (widestSoFar, region) => Math.max(widestSoFar, region.paddedWidth),
    1,
  )
  let requiredWidth = nextPowerOfTwo(widest)
  if (!Number.isSafeInteger(requiredWidth)) {
    requiredWidth = widest
  }
  const packed = shelfPack(sorted, requiredWidth)
  const requiredHeight = nextPowerOfTwo(
    packed?.usedHeight ??
      sorted.reduce(
        (heightSoFar, region) => Math.max(heightSoFar, region.paddedHeight),
        1,
      ),
  )
  return { width: requiredWidth, height: requiredHeight }
}

/**
 * Choose the smallest-area deterministic power-of-two shelf layout that fits
 * `regions` within `limits`, or null when no such layout exists.
 */
export function planShelfPackLayout<T extends PackableRect>(
  regions: readonly T[],
  limits: { maxAxis: number; maxPixels: number },
): ShelfPackLayout<T> | null {
  const sorted = sortPackableRects(regions)
  const widest = sorted.reduce(
    (widestSoFar, region) => Math.max(widestSoFar, region.paddedWidth),
    1,
  )
  const startWidth = nextPowerOfTwo(widest)

  let best:
    | {
        width: number
        height: number
        area: number
        maxAxis: number
        placements: Array<ShelfPackPlacement<T>>
      }
    | null = null

  for (let width = startWidth; width <= limits.maxAxis; width *= 2) {
    const packed = shelfPack(sorted, width)
    if (packed === null) {
      continue
    }
    const height = nextPowerOfTwo(packed.usedHeight)
    if (height > limits.maxAxis) {
      continue
    }
    const area = width * height
    if (!Number.isSafeInteger(area) || area > limits.maxPixels) {
      continue
    }
    const candidate = {
      width,
      height,
      area,
      maxAxis: Math.max(width, height),
      placements: packed.placements,
    }
    if (
      best === null ||
      candidate.area < best.area ||
      (candidate.area === best.area && candidate.maxAxis < best.maxAxis) ||
      (candidate.area === best.area &&
        candidate.maxAxis === best.maxAxis &&
        candidate.width < best.width)
    ) {
      best = candidate
    }
  }

  if (best === null) {
    return null
  }
  return {
    width: best.width,
    height: best.height,
    placements: best.placements,
  }
}

/**
 * Deterministic shelf pack at one fixed width. Regions are ordered by height
 * descending, width descending, then stable generation order.
 */
function shelfPack<T extends PackableRect>(
  sorted: readonly T[],
  width: number,
): ShelfPackResult<T> | null {
  let x = 0
  let y = 0
  let shelfHeight = 0
  const placements: Array<ShelfPackPlacement<T>> = []

  for (const region of sorted) {
    if (region.paddedWidth > width) {
      return null
    }
    if (x > 0 && x + region.paddedWidth > width) {
      y += shelfHeight
      x = 0
      shelfHeight = 0
    }
    placements.push({ region, x, y })
    x += region.paddedWidth
    if (region.paddedHeight > shelfHeight) {
      shelfHeight = region.paddedHeight
    }
  }

  return { placements, usedHeight: y + shelfHeight }
}

function overflowFailure(
  sorted: readonly Region[],
  options: ResolvedOptions,
): PackError {
  const { width: requiredWidth, height: requiredHeight } =
    requiredShelfPackSize(sorted)

  return new PackError({
    ok: false,
    code: 'overflow',
    message:
      `Texture sheet needs at least ${requiredWidth} x ${requiredHeight} px, ` +
      `but the limits are ${options.maxAxis} px per axis and ` +
      `${options.maxPixels} px total. Retry with 16 or 8 px solid islands, ` +
      'reduce scope by hiding or locking parts, or import without Simplify on Import.',
    required: { width: requiredWidth, height: requiredHeight },
    limits: { maxAxis: options.maxAxis, maxPixels: options.maxPixels },
    retry: [
      'Retry with solidIslandSize 16',
      'Retry with solidIslandSize 8',
      'Reduce scope by hiding or locking parts',
      'Import without Simplify on Import',
    ],
  })
}

/** Choose the smallest-area deterministic power-of-two layout within limits. */
function planLayout(
  regions: readonly Region[],
  options: ResolvedOptions,
): Layout {
  const best = planShelfPackLayout(regions, options)
  if (best === null) {
    throw overflowFailure(sortPackableRects(regions), options)
  }

  return {
    width: best.width,
    height: best.height,
    placements: best.placements.map(({ region, x, y }) => ({
      region,
      cellX: x,
      cellY: y,
    })),
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return value < minimum ? minimum : value > maximum ? maximum : value
}

function copyPixel(
  destination: Uint8Array,
  destinationOffset: number,
  source: Uint8Array,
  sourceOffset: number,
): void {
  destination[destinationOffset] = source[sourceOffset]
  destination[destinationOffset + 1] = source[sourceOffset + 1]
  destination[destinationOffset + 2] = source[sourceOffset + 2]
  destination[destinationOffset + 3] = source[sourceOffset + 3]
}

/**
 * Copy one source union rectangle at 1:1 and replicate its edge pixels into the
 * gutter. Pixels outside the source image clamp to the nearest source edge.
 */
function fillSourceRegion(
  pixels: Uint8Array,
  sheetWidth: number,
  gutter: number,
  placed: PlacedRegion & { region: SourceRegion },
): void {
  const { region, cellX, cellY } = placed
  const texture = region.texture
  const contentWidth = region.contentWidth
  const contentHeight = region.contentHeight

  for (let localY = -gutter; localY < contentHeight + gutter; localY += 1) {
    const relativeY = clamp(localY, 0, contentHeight - 1)
    const sourceY = clamp(region.sourceY + relativeY, 0, texture.height - 1)
    const sheetY = cellY + gutter + localY
    for (let localX = -gutter; localX < contentWidth + gutter; localX += 1) {
      const relativeX = clamp(localX, 0, contentWidth - 1)
      const sourceX = clamp(region.sourceX + relativeX, 0, texture.width - 1)
      const sourceOffset = (sourceY * texture.width + sourceX) * 4
      const destinationOffset =
        (sheetY * sheetWidth + cellX + gutter + localX) * 4
      copyPixel(pixels, destinationOffset, texture.pixels, sourceOffset)
    }
  }
}

/** Fill a solid island interior and its gutter with the face base colour. */
function fillSolidRegion(
  pixels: Uint8Array,
  sheetWidth: number,
  gutter: number,
  placed: PlacedRegion & { region: SolidRegion },
): void {
  const { region, cellX, cellY } = placed
  const color = region.face.baseColor
  for (let localY = -gutter; localY < region.contentHeight + gutter; localY += 1) {
    const sheetY = cellY + gutter + localY
    for (let localX = -gutter; localX < region.contentWidth + gutter; localX += 1) {
      const offset = (sheetY * sheetWidth + cellX + gutter + localX) * 4
      pixels[offset] = color[0]
      pixels[offset + 1] = color[1]
      pixels[offset + 2] = color[2]
      pixels[offset + 3] = color[3]
    }
  }
}

function chooseSheetTextureId(document: ProjectDocument): string {
  const taken = new Set(document.textures.map((texture) => texture.id))
  if (!taken.has('project-sheet')) {
    return 'project-sheet'
  }
  let suffix = 1
  while (taken.has(`project-sheet-${suffix}`)) {
    suffix += 1
  }
  return `project-sheet-${suffix}`
}

function faceKey(partId: string, faceId: string): string {
  return `${partId}\u0000${faceId}`
}

/**
 * Authored face settings this remap must carry verbatim. `authoredFaceFlags`
 * deliberately omits the named-material binding and emissive carrier, so a
 * pack would otherwise silently drop them; packing one face to one region
 * never merges discoveries, so both stay exact.
 */
function carriedFaceFields(face: Face): Pick<Face, 'materialId' | 'emissive'> {
  return {
    ...(face.materialId != null ? { materialId: face.materialId } : {}),
    ...(face.emissive === undefined
      ? {}
      : { emissive: [...face.emissive] as [number, number, number] }),
  }
}

/** Internal plan shared by the pure preview and the pixel-building apply. */
interface PackPlanInternal {
  resolved: ResolvedOptions
  scopeParts: PartRecord[]
  scopeSet: ReadonlySet<string>
  inScopeFaces: number
  regions: Region[]
  layout: Layout
  sheetTextureId: string
  retainedTextures: TextureRecord[]
  removedTextureIds: string[]
  reownedTextureIds: string[]
  usedWidth: number
  usedHeight: number
  usedArea: number
  regionsReport: PackedRegionReport[]
  mappedFaces: number
  solidFaces: number
  affectedPartIds: string[]
  affectedFaceIds: string[]
  affectedTextureIds: string[]
  /** Single carried relief signature for the sheet, or null when none pack. */
  reliefMeta: ReliefMeta | null
  /** Decoded relief fields of in-scope source pages, by texture id. */
  reliefFields: ReadonlyMap<string, ReliefField>
}

/**
 * Resolve and lay out one pack without allocating sheet pixels. Every failure
 * (no scope, unsupported UV, overflow, locked layout) is reported here, before
 * any buffer or document record exists.
 */
function buildPackPlan(
  document: ProjectDocument,
  scopePartIds: readonly string[],
  options: PackTextureSheetOptions,
): PackPlanInternal {
  const resolved = resolveOptions(options)
  const scopeSet = new Set(scopePartIds)
  const scopeParts = document.parts.filter((part) => scopeSet.has(part.id))

  const inScopeFaces = scopeParts.reduce(
    (total, part) => total + part.mesh.faces.length,
    0,
  )
  if (inScopeFaces === 0) {
    throw new PackError({
      ok: false,
      code: 'no-scope',
      message: 'Simplify Model found no faces in the requested scope to pack',
    })
  }

  // 7t3.5 relief preflight — all before any region or pixel buffer:
  // in-scope relief pages travel onto the sheet (1:1 interior copies
  // over a neutral field in `applyPackPlan`), but the sheet carries
  // ONE layer, so conflicting kinds/strengths/enabled states among
  // in-scope sources refuse. A relief page no face references would
  // be removed by the pack and its relief discarded — also refuse.
  // Relief pages referenced only out of scope are retained verbatim.
  const inScopeTextureIds = new Set<string>()
  for (const part of scopeParts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) inScopeTextureIds.add(face.textureId)
    }
  }
  const outOfScopeTextureIds = new Set<string>()
  for (const part of document.parts) {
    if (scopeSet.has(part.id)) continue
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) outOfScopeTextureIds.add(face.textureId)
    }
  }
  const reliefSources = document.textures.filter(
    (texture) =>
      texture.normalMap !== undefined && inScopeTextureIds.has(texture.id),
  )
  const reliefSignatures = new Set<string>()
  for (const texture of reliefSources) {
    const signature = reliefSignature(texture.normalMap)
    if (signature !== null) reliefSignatures.add(signature)
  }
  const firstScopeFaceId = scopeParts[0]?.mesh.faces[0]?.id ?? ''
  if (reliefSignatures.size > 1) {
    let conflictPartId = scopeParts[0]?.id ?? ''
    let conflictFaceId = firstScopeFaceId
    outer: for (const part of scopeParts) {
      for (const face of part.mesh.faces) {
        if (
          face.textureId !== null &&
          reliefSources.some((texture) => texture.id === face.textureId)
        ) {
          conflictPartId = part.id
          conflictFaceId = face.id
          break outer
        }
      }
    }
    const describe = reliefSources
      .map(
        (texture) =>
          `"${texture.id}" (${texture.normalMap!.kind}, strength ${texture.normalMap!.strength}, ${texture.normalMap!.enabled ? 'enabled' : 'disabled'})`,
      )
      .join(', ')
    throw new PackError({
      ok: false,
      code: 'unsupported-uv',
      message: `Packing face "${conflictFaceId}" on part "${conflictPartId}" would merge conflicting normal map layers onto one sheet: ${describe}. The sheet carries a single relief layer, so unify kind, strength and enabled state (or remove the normal maps) before packing; the original project is intact.`,
      partId: conflictPartId,
      faceId: conflictFaceId,
      retry: [],
    })
  }
  // (Loop, not `.find`: planPackTextureSheet keeps a zero-`.find`
  // placement-lookup invariant exercised by the scaling probes.)
  let discardedRelief: TextureRecord | undefined
  for (const texture of document.textures) {
    if (
      texture.normalMap !== undefined &&
      !inScopeTextureIds.has(texture.id) &&
      !outOfScopeTextureIds.has(texture.id)
    ) {
      discardedRelief = texture
      break
    }
  }
  if (discardedRelief !== undefined) {
    throw new PackError({
      ok: false,
      code: 'unsupported-uv',
      message: `Packing would discard the normal map on page "${discardedRelief.id}" because no retained face references it. Reference the page from a packed or retained part, or remove its normal map before packing; the original project is intact.`,
      partId: scopeParts[0]?.id ?? '',
      faceId: firstScopeFaceId,
      retry: [],
    })
  }
  const reliefFields = new Map<string, ReliefField>()
  for (const texture of reliefSources) {
    try {
      reliefFields.set(
        texture.id,
        decodeReliefField(texture.normalMap!, {
          width: texture.width,
          height: texture.height,
        }),
      )
    } catch (error) {
      throw new PackError({
        ok: false,
        code: 'unsupported-uv',
        message: `Packing cannot carry the normal map on page "${texture.id}": ${error instanceof Error ? error.message : String(error)}`,
        partId: scopeParts[0]?.id ?? '',
        faceId: firstScopeFaceId,
        retry: [],
      })
    }
  }
  const reliefMeta: ReliefMeta | null =
    reliefSources.length === 0
      ? null
      : reliefMetaOf(reliefSources[0]!.normalMap!)

  const regions = buildRegions(document, scopeParts, resolved)
  const layout = planLayout(regions, resolved)

  let usedWidth = 0
  let usedHeight = 0
  let usedArea = 0
  for (const placed of layout.placements) {
    const { region } = placed
    usedArea += region.contentWidth * region.contentHeight
    usedWidth = Math.max(
      usedWidth,
      placed.cellX + resolved.gutter + region.contentWidth,
    )
    usedHeight = Math.max(
      usedHeight,
      placed.cellY + resolved.gutter + region.contentHeight,
    )
  }

  const sheetTextureId = chooseSheetTextureId(document)

  // Textures referenced by faces outside the scope keep their exact bytes and
  // stay external consumers; every other old record is removed. An owner that
  // is repacked hands ownership to the first surviving referencing part.
  const outOfScopeReferenced = new Set<string>()
  const firstReferencingPart = new Map<string, string>()
  for (const part of document.parts) {
    if (scopeSet.has(part.id)) {
      continue
    }
    for (const face of part.mesh.faces) {
      if (face.textureId === null) {
        continue
      }
      outOfScopeReferenced.add(face.textureId)
      if (!firstReferencingPart.has(face.textureId)) {
        firstReferencingPart.set(face.textureId, part.id)
      }
    }
  }

  const partById = new Map(document.parts.map((part) => [part.id, part]))
  const retainedTextures: TextureRecord[] = []
  const removedTextureIds: string[] = []
  const reownedTextureIds: string[] = []
  for (const texture of document.textures) {
    if (!outOfScopeReferenced.has(texture.id)) {
      removedTextureIds.push(texture.id)
      continue
    }
    const owner = partById.get(texture.ownerPartId)
    const ownerStillReferences =
      owner !== undefined &&
      !scopeSet.has(owner.id) &&
      owner.mesh.faces.some((face) => face.textureId === texture.id)
    if (ownerStillReferences) {
      retainedTextures.push(texture)
      continue
    }
    const first = firstReferencingPart.get(texture.id)
    if (first === undefined) {
      retainedTextures.push(texture)
      continue
    }
    retainedTextures.push({ ...texture, ownerPartId: first })
    reownedTextureIds.push(texture.id)
  }

  const placementsByStableIndex = new Map<number, PlacedRegion>()
  for (const placed of layout.placements) {
    placementsByStableIndex.set(placed.region.stableIndex, placed)
  }

  const regionsReport: PackedRegionReport[] = [...regions]
    .sort((a, b) => a.stableIndex - b.stableIndex)
    .map((region) => {
      const placed = placementsByStableIndex.get(region.stableIndex)
      if (placed === undefined) {
        throw new Error('Packed region is missing from the layout')
      }
      const sheetRect: PixelRect = {
        x: placed.cellX + resolved.gutter,
        y: placed.cellY + resolved.gutter,
        width: region.contentWidth,
        height: region.contentHeight,
      }
      return region.kind === 'source'
        ? {
            kind: 'source',
            textureId: region.texture.id,
            faceIds: region.faces.map((ref) => ref.face.id),
            sourceRect: {
              x: region.sourceX,
              y: region.sourceY,
              width: region.contentWidth,
              height: region.contentHeight,
            },
            sheetRect,
          }
        : {
            kind: 'solid',
            textureId: null,
            faceIds: [region.face.id],
            sourceRect: null,
            sheetRect,
          }
    })

  const mappedFaces = regions.reduce(
    (total, region) =>
      region.kind === 'source' ? total + region.faces.length : total,
    0,
  )
  const solidFaces = inScopeFaces - mappedFaces

  const affectedPartIds: string[] = []
  const affectedFaceIds: string[] = []
  for (const part of scopeParts) {
    if (part.mesh.faces.length === 0) {
      continue
    }
    affectedPartIds.push(part.id)
    for (const face of part.mesh.faces) {
      affectedFaceIds.push(face.id)
    }
  }

  const affectedTextureIds = [
    sheetTextureId,
    ...removedTextureIds,
    ...reownedTextureIds.filter((id) => !removedTextureIds.includes(id)),
  ]

  return {
    resolved,
    scopeParts,
    scopeSet,
    inScopeFaces,
    regions,
    layout,
    sheetTextureId,
    retainedTextures,
    removedTextureIds,
    reownedTextureIds,
    usedWidth,
    usedHeight,
    usedArea,
    regionsReport,
    mappedFaces,
    solidFaces,
    affectedPartIds,
    affectedFaceIds,
    affectedTextureIds,
    reliefMeta,
    reliefFields,
  }
}

/** Build the caller-facing projection of one internal plan. */
function planSummary(plan: PackPlanInternal): PackTextureSheetPlan {
  return {
    sheetTextureId: plan.sheetTextureId,
    width: plan.layout.width,
    height: plan.layout.height,
    gutter: plan.resolved.gutter,
    solidIslandSize: plan.resolved.solidIslandSize,
    maxAxis: plan.resolved.maxAxis,
    maxPixels: plan.resolved.maxPixels,
    usedWidth: plan.usedWidth,
    usedHeight: plan.usedHeight,
    usedArea: plan.usedArea,
    sheetArea: plan.layout.width * plan.layout.height,
    sourceRegions: plan.regions.filter((region) => region.kind === 'source')
      .length,
    solidIslands: plan.regions.filter((region) => region.kind === 'solid')
      .length,
    inScopeFaces: plan.inScopeFaces,
    mappedFaces: plan.mappedFaces,
    solidFaces: plan.solidFaces,
    regions: plan.regionsReport,
    removedTextureIds: [...plan.removedTextureIds],
    retainedTextureIds: plan.retainedTextures.map((texture) => texture.id),
    affectedPartIds: [...plan.affectedPartIds],
    affectedFaceIds: [...plan.affectedFaceIds],
    affectedTextureIds: [...plan.affectedTextureIds],
  }
}

/**
 * Project one pack before anything is allocated: dimensions, used area,
 * gutters, per-region rectangles and affected ids, or the same actionable
 * failure `packTextureSheet` would return. Pure and side-effect free.
 */
export function planPackTextureSheet(
  document: ProjectDocument,
  scopePartIds: readonly string[],
  options: PackTextureSheetOptions = {},
): PackTextureSheetPlanResult {
  try {
    return { ok: true, plan: planSummary(buildPackPlan(document, scopePartIds, options)) }
  } catch (error) {
    if (error instanceof PackError) {
      return error.failure
    }
    throw error
  }
}

/** Fill sheet pixels from a layout and remap every in-scope face. */
function applyPackPlan(
  document: ProjectDocument,
  plan: PackPlanInternal,
): PackTextureSheetSuccess {
  const { layout, resolved, scopeSet, scopeParts, sheetTextureId } = plan
  const pixels = new Uint8Array(layout.width * layout.height * 4)
  // 7t3.5 sheet relief: neutral everywhere (gutters and solid islands
  // stay neutral — never smeared), with each source region's interior
  // copied 1:1. Colour keeps its clamp-to-edge gutter fill above; the
  // relief interior is clipped to the source image, not replicated.
  const reliefField =
    plan.reliefMeta === null
      ? null
      : createNeutralReliefField(plan.reliefMeta.kind, layout.width, layout.height)
  const placedByFace = new Map<string, PlacedRegion>()
  for (const placed of layout.placements) {
    if (placed.region.kind === 'source') {
      fillSourceRegion(
        pixels,
        layout.width,
        resolved.gutter,
        placed as PlacedRegion & { region: SourceRegion },
      )
      if (reliefField !== null && placed.region.texture.normalMap !== undefined) {
        const sourceField = plan.reliefFields.get(placed.region.texture.id)
        if (sourceField !== undefined) {
          const region = placed.region
          const clipX = Math.max(region.sourceX, 0)
          const clipY = Math.max(region.sourceY, 0)
          const clipRight = Math.min(
            region.sourceX + region.contentWidth,
            region.texture.width,
          )
          const clipBottom = Math.min(
            region.sourceY + region.contentHeight,
            region.texture.height,
          )
          if (clipRight > clipX && clipBottom > clipY) {
            copyReliefRect(
              sourceField,
              clipX,
              clipY,
              reliefField,
              placed.cellX + resolved.gutter + (clipX - region.sourceX),
              placed.cellY + resolved.gutter + (clipY - region.sourceY),
              clipRight - clipX,
              clipBottom - clipY,
            )
          }
        }
      }
      for (const ref of placed.region.faces) {
        placedByFace.set(faceKey(ref.partId, ref.face.id), placed)
      }
    } else {
      fillSolidRegion(
        pixels,
        layout.width,
        resolved.gutter,
        placed as PlacedRegion & { region: SolidRegion },
      )
      placedByFace.set(
        faceKey(placed.region.partId, placed.region.face.id),
        placed,
      )
    }
  }

  let slot = 0

  const parts = document.parts.map((part) => {
    if (!scopeSet.has(part.id)) {
      return part
    }

    return {
      ...part,
      mesh: {
        ...part.mesh,
        faces: part.mesh.faces.map((face): Face => {
          const placed = placedByFace.get(faceKey(part.id, face.id))
          if (placed === undefined) {
            throw new Error(
              `Packing skipped in-scope face "${face.id}" on part "${part.id}"`,
            )
          }

          const faceSlot = slot
          slot += 1

          if (placed.region.kind === 'solid') {
            const span = resolved.solidIslandSize - 1
            const uvs: Uv[] = placed.region.projection.localUvs.map(
              (local) => ({
                u:
                  (placed.cellX +
                    resolved.gutter +
                    0.5 +
                    local.x * span) /
                  layout.width,
                v:
                  (placed.cellY +
                    resolved.gutter +
                    0.5 +
                    local.y * span) /
                  layout.height,
              }),
            )
            const mapped: MappedFace = {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              ...authoredFaceFlags(face),
              ...carriedFaceFields(face),
              textureId: sheetTextureId,
              slot: faceSlot,
              uvs,
            }
            return mapped
          }

          const region = placed.region
          const mappedFace = face as MappedFace
          const uvs: Uv[] = mappedFace.uvs.map((uv) => ({
            u:
              (placed.cellX +
                resolved.gutter +
                (uv.u * region.texture.width - region.sourceX)) /
              layout.width,
            v:
              (placed.cellY +
                resolved.gutter +
                (uv.v * region.texture.height - region.sourceY)) /
              layout.height,
          }))
          const mapped: MappedFace = {
            id: face.id,
            vertexIds: [...face.vertexIds],
            baseColor: face.baseColor,
            ...authoredFaceFlags(face),
            ...carriedFaceFields(face),
            textureId: sheetTextureId,
            slot: faceSlot,
            uvs,
          }
          return mapped
        }),
      },
    }
  })

  const owner =
    scopeParts.find((part) => part.mesh.faces.length > 0) ?? scopeParts[0]
  const sheet: TextureRecord = {
    id: sheetTextureId,
    ownerPartId: owner.id,
    width: layout.width,
    height: layout.height,
    pixels,
    kind: 'imported',
    source: {
      name: PACK_SHEET_SOURCE_NAME,
      uri: null,
      mimeType: 'image/png',
      width: layout.width,
      height: layout.height,
      wrap: 'clamp',
    },
    ...(reliefField !== null && plan.reliefMeta !== null
      ? { normalMap: encodeReliefField(reliefField, plan.reliefMeta) }
      : {}),
  }

  return {
    ok: true,
    document: {
      ...document,
      parts,
      textures: [...plan.retainedTextures, sheet],
    },
    report: {
      sheetTextureId,
      width: layout.width,
      height: layout.height,
      sourceRegions: plan.regions.filter((region) => region.kind === 'source')
        .length,
      solidIslands: plan.regions.filter((region) => region.kind === 'solid')
        .length,
      inScopeFaces: plan.inScopeFaces,
      mappedFaces: plan.mappedFaces,
      solidFaces: plan.solidFaces,
      removedTextureIds: [...plan.removedTextureIds],
      retainedTextureIds: plan.retainedTextures.map((texture) => texture.id),
      regions: plan.regionsReport,
    },
  }
}

/**
 * Plan and build one packed editable texture sheet for the explicit scope.
 *
 * The returned document is a new immutable snapshot on success. Failure
 * results never allocate the sheet pixels or replace any document record.
 */
export function packTextureSheet(
  document: ProjectDocument,
  scopePartIds: readonly string[],
  options: PackTextureSheetOptions = {},
): PackTextureSheetResult {
  let plan: PackPlanInternal
  try {
    plan = buildPackPlan(document, scopePartIds, options)
  } catch (error) {
    if (error instanceof PackError) {
      return error.failure
    }
    throw error
  }
  return applyPackPlan(document, plan)
}
