/**
 * Editable grayscale height surface + tangent-space normal derivation
 * (7t3.3). One optional layer per paint page (`kind: 'height'`), stored as
 * lossless single-channel 8-bit PNG bytes (neutral 128) alongside — never
 * inside — the RGBA colour page, so colour repainting leaves height fixed
 * and height painting leaves colour bytes untouched.
 *
 * Derivation (frozen golden convention): normalized height `byte/255`,
 * centered differences over one texel. In image coordinates (x right,
 * y increasing DOWN) the tangent-space vector is proportional to
 * `(-horizontalSlope, +downwardSlope, 1)` — positive Z, canonical
 * Y-up/OpenGL — normalized and encoded `round((c*0.5+0.5)*255)`, hence
 * neutral `(128,128,255)`. Samples clamp to the texel's own mapped island:
 * a neighbour outside the page or in a different island (or a gap)
 * contributes the center height. Strength never enters derivation; it stays
 * a separate uniform applied once in the lighting shader.
 */

import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  hasPngSignature,
  isImportedTexture,
  type MappedFace,
  type ProjectDocument,
  type TextureHeightMap,
  type TextureRecord,
} from '../editor/document'
import { isFacePaintable, type PartViewState } from '../editor/editability'
import type { EditorSession } from '../editor/session'
import {
  facePaintCoverage,
  findMappedFace,
  pointInPolygon,
} from './fillFace'
import {
  commitPinnedNormalMapEdit,
  type NormalMapCommitPin,
  type NormalMapSessionLike,
} from './normalMap'
import {
  brushPixelRect,
  containsPixel,
  imagePixelRect,
  intersectPixelRects,
  rasterLine,
  slotPixelRect,
  toPixelPoint,
  type PixelPoint,
  type PixelRect,
} from './pixelCoordinates'
import {
  pointInFilledShape,
  shapeOutlinePixels,
  filledShapeRect,
  type ShapeKind,
} from './shapes'
import type { StrokeSample } from './stroke'

/** Neutral height value (flat): equal heights derive a neutral normal. */
export const HEIGHT_NEUTRAL_VALUE = 128

/** Paint surface a gesture targets: colour bytes or the height layer. */
export type PaintSurfaceChannel = 'color' | 'height'

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function validateHeightValue(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error(
      `Height value must be an integer in [0, 255], received ${value}.`,
    )
  }
  return value
}

function validateStrength(strength: number): number {
  if (
    typeof strength !== 'number' ||
    !Number.isFinite(strength) ||
    strength < TEXTURE_NORMAL_MAP_MIN_STRENGTH ||
    strength > TEXTURE_NORMAL_MAP_MAX_STRENGTH
  ) {
    throw new Error(
      `Normal map strength must be a finite number in [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}], received ${strength}.`,
    )
  }
  return strength
}

/** Fresh neutral (all-128) single-channel height pixels. */
export function createNeutralHeightPixels(
  width: number,
  height: number,
): Uint8Array {
  return new Uint8Array(width * height).fill(HEIGHT_NEUTRAL_VALUE)
}

/** Encode single-channel height pixels as a canonical 8-bit grayscale PNG. */
export function encodeHeightMapPng(
  pixels: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (pixels.length !== width * height) {
    throw new Error(
      `Height map encode rejected: expected ${width * height} bytes for ${width}x${height}, received ${pixels.length}.`,
    )
  }
  return encodePng({ width, height, data: pixels, channels: 1, depth: 8 })
}

export interface DecodedHeightMapPng {
  width: number
  height: number
  /** Fresh single-channel byte copy (row-major, top row first). */
  pixels: Uint8Array
}

/**
 * Decode and validate one grayscale height PNG against a page size:
 * 8-bit, exactly one channel, dimensions equal to the page.
 */
export function decodeHeightMapPng(
  bytes: Uint8Array,
  expected: { width: number; height: number },
): DecodedHeightMapPng {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(
      'Height map import rejected: no PNG data was provided. Choose an 8-bit single-channel grayscale PNG.',
    )
  }
  if (!hasPngSignature(bytes)) {
    throw new Error(
      'Height map import rejected: the selected file is not a PNG image. Choose an 8-bit single-channel grayscale PNG.',
    )
  }
  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(bytes)
  } catch (error) {
    throw new Error(
      `Height map import rejected: the PNG could not be decoded (${describeError(error)}). The previous surface layer was kept.`,
    )
  }
  if (decoded.depth !== 8) {
    throw new Error(
      `Height map import rejected: the PNG uses ${decoded.depth}-bit channels; expected an 8-bit single-channel grayscale height map.`,
    )
  }
  if (decoded.channels !== 1) {
    throw new Error(
      `Height map import rejected: the PNG uses ${decoded.channels} channels; expected a single-channel (grayscale) 8-bit height map.`,
    )
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw new Error(
      `Height map import rejected: the PNG is ${decoded.width}x${decoded.height} but the paint page is ${expected.width}x${expected.height}. Height maps must match the page dimensions exactly.`,
    )
  }
  if (decoded.data.length !== expected.width * expected.height) {
    throw new Error(
      `Height map import rejected: the PNG decoded to ${decoded.data.length} bytes; expected ${expected.width * expected.height}.`,
    )
  }
  return {
    width: decoded.width,
    height: decoded.height,
    pixels: new Uint8Array(decoded.data),
  }
}

/** Non-throwing decode for resolvers: null on corrupt/mismatched bytes. */
export function decodeHeightMapPixels(
  bytes: Uint8Array,
  width: number,
  height: number,
): Uint8Array | null {
  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(bytes)
  } catch {
    return null
  }
  if (
    decoded.depth !== 8 ||
    decoded.channels !== 1 ||
    decoded.width !== width ||
    decoded.height !== height ||
    decoded.data.length !== width * height
  ) {
    return null
  }
  return new Uint8Array(decoded.data)
}

/** This texture's height-layer pixels, or null when absent/not height/corrupt. */
export function heightPixelsOf(texture: TextureRecord): Uint8Array | null {
  const layer = texture.normalMap
  if (layer === undefined || layer.kind !== 'height') {
    return null
  }
  return decodeHeightMapPixels(layer.sourceBytes, texture.width, texture.height)
}

function replaceTextureLayer(
  document: ProjectDocument,
  textureId: string,
  layer: TextureHeightMap,
): ProjectDocument {
  const index = document.textures.findIndex(
    (candidate) => candidate.id === textureId,
  )
  if (index === -1) {
    throw new Error(`Height map edit rejected: unknown paint page "${textureId}".`)
  }
  const textures = document.textures.slice()
  textures[index] = { ...textures[index]!, normalMap: layer }
  return { ...document, textures }
}

/**
 * Create the height layer of one page with neutral (128) height, replacing
 * any existing surface source (explicit switch — the caller asks for this
 * action). An existing layer's enabled/strength carry over the switch;
 * colour pixels keep their exact buffer.
 */
export function createHeightMap(
  document: ProjectDocument,
  textureId: string,
  options?: { strength?: number; enabled?: boolean },
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`Height map edit rejected: unknown paint page "${textureId}".`)
  }
  const previous = texture.normalMap
  const layer: TextureHeightMap = {
    kind: 'height',
    enabled: options?.enabled ?? previous?.enabled ?? true,
    strength: validateStrength(
      options?.strength ??
        previous?.strength ??
        TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
    ),
    sourceBytes: encodeHeightMapPng(
      createNeutralHeightPixels(texture.width, texture.height),
      texture.width,
      texture.height,
    ),
    width: texture.width,
    height: texture.height,
  }
  return replaceTextureLayer(document, textureId, layer)
}

/** Assign (or replace) the height layer from grayscale PNG bytes, verbatim. */
export function assignHeightMap(
  document: ProjectDocument,
  textureId: string,
  bytes: Uint8Array,
  options?: { strength?: number; enabled?: boolean },
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`Height map import rejected: unknown paint page "${textureId}".`)
  }
  const decoded = decodeHeightMapPng(bytes, texture)
  const previous = texture.normalMap
  const layer: TextureHeightMap = {
    kind: 'height',
    enabled: options?.enabled ?? previous?.enabled ?? true,
    strength: validateStrength(
      options?.strength ??
        previous?.strength ??
        TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
    ),
    sourceBytes: new Uint8Array(bytes),
    width: decoded.width,
    height: decoded.height,
  }
  return replaceTextureLayer(document, textureId, layer)
}

/**
 * Replace one page's height pixels (re-encoded canonically), keeping its
 * enabled/strength and its colour buffer identity. Throws when the page is
 * unknown or carries no height layer.
 */
export function withHeightPixels(
  document: ProjectDocument,
  textureId: string,
  pixels: Uint8Array,
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`Height map edit rejected: unknown paint page "${textureId}".`)
  }
  if (texture.normalMap?.kind !== 'height') {
    throw new Error(
      `Height map edit rejected: paint page "${textureId}" has no height layer. Create a height layer first.`,
    )
  }
  const layer: TextureHeightMap = {
    ...texture.normalMap,
    sourceBytes: encodeHeightMapPng(pixels, texture.width, texture.height),
  }
  return replaceTextureLayer(document, textureId, layer)
}

/** Reset one page's whole height layer to neutral (preserve enabled/strength). */
export function resetHeightMap(
  document: ProjectDocument,
  textureId: string,
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`Height map reset rejected: unknown paint page "${textureId}".`)
  }
  return withHeightPixels(
    document,
    textureId,
    createNeutralHeightPixels(texture.width, texture.height),
  )
}

// ---------------------------------------------------------------------------
// Island-aware derivation

/**
 * Per-texel island ids for one page: `-1` for unmapped texels, otherwise the
 * ordinal of the first face (document order) whose UV polygon covers the
 * texel centre inside its paint window. Mirrored (reversed-winding) UV loops
 * cover the same texels — coverage is winding-independent — and disconnected
 * islands keep distinct ids even when their texels touch.
 */
export function buildTextureIslandIds(
  document: ProjectDocument,
  textureId: string,
): Int32Array | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    return null
  }
  const islands = new Int32Array(texture.width * texture.height).fill(-1)
  let ordinal = 0
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId) {
        continue
      }
      const coverage = facePaintCoverage(texture, face)
      if (coverage !== null) {
        const { bounds, polygon } = coverage
        for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
          for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
            const index = y * texture.width + x
            if (islands[index] !== -1) {
              continue
            }
            if (pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon)) {
              islands[index] = ordinal
            }
          }
        }
      }
      ordinal += 1
    }
  }
  return islands
}

/** Stable digest of an island-id field (cache invalidation on UV edits). */
export function islandIdsDigest(
  islands: Int32Array,
  width: number,
  height: number,
): string {
  let hash = 0x811c9dc5
  const mix = (value: number): void => {
    hash ^= value & 0xff
    hash = Math.imul(hash, 0x01000193)
    hash ^= (value >> 8) & 0xff
    hash = Math.imul(hash, 0x01000193)
  }
  mix(width)
  mix(height)
  for (let index = 0; index < islands.length; index += 1) {
    mix(islands[index]! + 1)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function encodeComponent(component: number): number {
  const clamped = Math.max(-1, Math.min(1, component))
  return Math.round((clamped * 0.5 + 0.5) * 255)
}

function deriveTexel(
  heightPixels: Uint8Array,
  width: number,
  height: number,
  islands: Int32Array,
  x: number,
  y: number,
  target: Uint8Array,
): void {
  const centerIndex = y * width + x
  const island = islands[centerIndex]!
  const out = centerIndex * 4
  if (island < 0) {
    target[out] = 128
    target[out + 1] = 128
    target[out + 2] = 255
    target[out + 3] = 255
    return
  }
  const center = heightPixels[centerIndex]!
  const sample = (nx: number, ny: number): number => {
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
      return center
    }
    const neighbor = ny * width + nx
    return islands[neighbor] === island ? heightPixels[neighbor]! : center
  }
  // Centered differences of normalized height, one texel apart. The /2 of
  // the centered difference and the relief scale fold into one: a full-range
  // step across the sample pair tilts 45 degrees at strength 1.
  const slopeX = (sample(x + 1, y) - sample(x - 1, y)) / 255
  const slopeDown = (sample(x, y + 1) - sample(x, y - 1)) / 255
  const vx = -slopeX
  const vy = slopeDown
  const vz = 1
  const length = Math.hypot(vx, vy, vz)
  target[out] = encodeComponent(vx / length)
  target[out + 1] = encodeComponent(vy / length)
  target[out + 2] = encodeComponent(vz / length)
  target[out + 3] = 255
}

/**
 * Derive the full top-row-first RGBA tangent-space normal field from
 * single-channel height pixels and per-texel islands. Unmapped texels are
 * neutral. Strength is NOT applied here (uniform-only downstream).
 */
export function deriveHeightNormals(
  heightPixels: Uint8Array,
  width: number,
  height: number,
  islands: Int32Array,
): Uint8Array {
  const target = new Uint8Array(width * height * 4)
  deriveHeightNormalsRegion(heightPixels, width, height, islands, target, {
    x: 0,
    y: 0,
    width,
    height,
  })
  return target
}

/**
 * Recompute normals inside `rect` (clipped to the page) from the full height
 * field. Neighbour samples may read outside `rect`. Byte-identical to the
 * same region of a full recomputation.
 */
export function deriveHeightNormalsRegion(
  heightPixels: Uint8Array,
  width: number,
  height: number,
  islands: Int32Array,
  target: Uint8Array,
  rect: PixelRect,
): void {
  const clipped = intersectPixelRects(
    rect,
    imagePixelRect(width, height),
  )
  if (clipped === null) {
    return
  }
  for (let y = clipped.y; y < clipped.y + clipped.height; y += 1) {
    for (let x = clipped.x; x < clipped.x + clipped.width; x += 1) {
      deriveTexel(heightPixels, width, height, islands, x, y, target)
    }
  }
}

/** Expand a changed-height rect by the one-texel halo normals depend on. */
export function dirtyHeightNormalRect(
  rect: PixelRect,
  width: number,
  height: number,
): PixelRect | null {
  return intersectPixelRects(
    {
      x: rect.x - 1,
      y: rect.y - 1,
      width: rect.width + 2,
      height: rect.height + 2,
    },
    imagePixelRect(width, height),
  )
}

/** Bounding rect of texels differing between two height fields, or null. */
export function heightChangeRect(
  before: Uint8Array,
  after: Uint8Array,
  width: number,
  height: number,
): PixelRect | null {
  if (before.length !== width * height || after.length !== width * height) {
    return null
  }
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      if (before[row + x] !== after[row + x]) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX === -1) {
    return null
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}

/** Resolve one page's derived normals from the document (null when no height). */
export function resolveHeightNormalsForDocument(
  document: ProjectDocument,
  textureId: string,
): Uint8Array | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    return null
  }
  const pixels = heightPixelsOf(texture)
  if (pixels === null) {
    return null
  }
  const islands = buildTextureIslandIds(document, textureId)
  if (islands === null) {
    return null
  }
  return deriveHeightNormals(pixels, texture.width, texture.height, islands)
}

// ---------------------------------------------------------------------------
// Height painting (stroke / shapes / fill), mirroring colour gestures

export type HeightStrokeTool = 'pencil' | 'eraser'

export interface HeightStrokeOptions {
  tool: HeightStrokeTool
  /** Grayscale value in [0, 255] for the pencil; the eraser writes neutral. */
  value: number
  /** Square brush edge in whole pixels. Defaults to one texel. */
  brushSize?: number
  /**
   * History label scoped to this stroke's transaction (X13). Applied via
   * `session.begin(label)` only after option validation succeeds, so a
   * construction failure before `begin` never arms a one-shot label that
   * could leak onto the next unrelated edit. Cancel discards it with the
   * transaction; commit records it as the single undo entry's label.
   */
  historyLabel?: string
}

interface PreparedHeightSample {
  texture: TextureRecord
  face: MappedFace
  point: PixelPoint
  imported: boolean
  uvPolygon: PixelPoint[] | null
  clipToUv: boolean
}

/**
 * Pure height-stroke accumulator over an immutable baseline — the height
 * analogue of `PaintStroke`. Working copies hold single-channel pixels;
 * `document` re-encodes them into a discarded-preview snapshot whose colour
 * buffers keep their exact identity. Cancelling simply never publishes it.
 */
export class HeightPaintStroke {
  private readonly baseline: ProjectDocument
  private readonly tool: HeightStrokeTool
  private readonly value: number
  private readonly brushSize: number
  private readonly working = new Map<string, Uint8Array>()
  private readonly versions = new Map<string, number>()
  private readonly encoded = new Map<string, Uint8Array>()
  private readonly dirtyRects = new Map<string, PixelRect>()
  private last: { key: string; point: PixelPoint } | null = null
  private dirty = false

  constructor(document: ProjectDocument, options: HeightStrokeOptions) {
    if (options.tool !== 'pencil' && options.tool !== 'eraser') {
      throw new Error('height stroke tool must be "pencil" or "eraser"')
    }
    this.value = validateHeightValue(options.value)
    const brushSize = options.brushSize ?? 1
    if (!Number.isSafeInteger(brushSize) || brushSize < 1) {
      throw new Error('brush size must be a positive integer')
    }
    this.baseline = document
    this.tool = options.tool
    this.brushSize = brushSize
  }

  /** Snapshot including every height change; colour buffers untouched. */
  get document(): ProjectDocument {
    if (!this.dirty) {
      return this.baseline
    }
    return {
      ...this.baseline,
      textures: this.baseline.textures.map((texture) => {
        if (!this.working.has(texture.id)) {
          return texture
        }
        return {
          ...texture,
          normalMap: {
            ...(texture.normalMap as TextureHeightMap),
            sourceBytes: this.encodedBytes(texture),
          },
        }
      }),
    }
  }

  get changed(): boolean {
    return this.dirty
  }

  /** Changed texel bounds for one page (before the one-texel halo). */
  dirtyRectFor(textureId: string): PixelRect | null {
    return this.dirtyRects.get(textureId) ?? null
  }

  /** Normals region a preview must refresh: dirty texels + 1-texel halo. */
  dirtyNormalRectFor(textureId: string): PixelRect | null {
    const texture = this.baseline.textures.find(
      (candidate) => candidate.id === textureId,
    )
    const rect = this.dirtyRects.get(textureId)
    if (texture === undefined || rect === undefined) {
      return null
    }
    return dirtyHeightNormalRect(rect, texture.width, texture.height)
  }

  addSample(sample: StrokeSample): boolean {
    const prepared = this.prepare(sample)
    if (prepared === null) {
      return false
    }
    const value = this.tool === 'eraser' ? HEIGHT_NEUTRAL_VALUE : this.value
    const key = `${prepared.texture.id}\u0000${prepared.face.id}`
    const centers =
      this.last !== null && this.last.key === key
        ? rasterLine(this.last.point, prepared.point)
        : [prepared.point]
    let changed = false
    for (const center of centers) {
      if (this.stamp(prepared, value, center)) {
        changed = true
      }
    }
    this.last = { key, point: prepared.point }
    if (changed) {
      this.dirty = true
    }
    return changed
  }

  private encodedBytes(texture: TextureRecord): Uint8Array {
    const version = this.versions.get(texture.id) ?? 0
    const cached = this.encoded.get(texture.id)
    if (cached !== undefined && this.encodedVersions.get(texture.id) === version) {
      return cached
    }
    const bytes = encodeHeightMapPng(
      this.working.get(texture.id)!,
      texture.width,
      texture.height,
    )
    this.encoded.set(texture.id, bytes)
    this.encodedVersions.set(texture.id, version)
    return bytes
  }

  private readonly encodedVersions = new Map<string, number>()

  private workingPixelsFor(texture: TextureRecord): Uint8Array {
    let pixels = this.working.get(texture.id)
    if (pixels === undefined) {
      const decoded = heightPixelsOf(texture)
      if (decoded === null) {
        throw new Error(
          `Height painting rejected: paint page "${texture.id}" has no height layer. Create a height layer first.`,
        )
      }
      pixels = decoded
      this.working.set(texture.id, pixels)
    }
    return pixels
  }

  private prepare(sample: StrokeSample): PreparedHeightSample | null {
    const texture = this.baseline.textures.find(
      (candidate) => candidate.id === sample.textureId,
    )
    if (texture === undefined) {
      throw new Error(`Cannot paint unknown texture "${sample.textureId}"`)
    }
    if (texture.normalMap?.kind !== 'height') {
      throw new Error(
        `Height painting rejected: paint page "${texture.id}" has no height layer. Create a height layer first.`,
      )
    }
    const face = findMappedFace(this.baseline, sample.faceId)
    if (face === null) {
      throw new Error(`Cannot paint unmapped face "${sample.faceId}"`)
    }
    if (face.textureId !== sample.textureId || face.slot !== sample.slot) {
      throw new Error(
        `Paint target for face "${sample.faceId}" does not match texture "${sample.textureId}" slot ${sample.slot}`,
      )
    }
    const point = toPixelPoint(sample.x, sample.y)
    const imported = isImportedTexture(texture)
    if (!containsPixel(imagePixelRect(texture.width, texture.height), point)) {
      return null
    }
    if (
      !imported &&
      !containsPixel(slotPixelRect(face.slot, texture.width, texture.height), point)
    ) {
      return null
    }
    return {
      texture,
      face,
      point,
      imported,
      uvPolygon: imported
        ? face.uvs.map((uv) => ({
            x: uv.u * texture.width,
            y: uv.v * texture.height,
          }))
        : null,
      clipToUv: imported && (sample.origin ?? '3d') === '3d',
    }
  }

  private stamp(
    prepared: PreparedHeightSample,
    value: number,
    center: PixelPoint,
  ): boolean {
    const { texture, face, imported } = prepared
    let bounds = intersectPixelRects(
      brushPixelRect(center, this.brushSize),
      imagePixelRect(texture.width, texture.height),
    )
    if (bounds === null) {
      return false
    }
    if (!imported) {
      bounds = intersectPixelRects(
        bounds,
        slotPixelRect(face.slot, texture.width, texture.height),
      )
      if (bounds === null) {
        return false
      }
    }
    const pixels = this.workingPixelsFor(texture)
    const polygon = prepared.clipToUv ? prepared.uvPolygon : null
    let changed = false
    for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
      for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
        if (
          polygon !== null &&
          !pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon)
        ) {
          continue
        }
        const offset = y * texture.width + x
        if (pixels[offset] === value) {
          continue
        }
        pixels[offset] = value
        changed = true
        this.extendDirty(texture.id, x, y)
      }
    }
    if (changed) {
      this.versions.set(texture.id, (this.versions.get(texture.id) ?? 0) + 1)
    }
    return changed
  }

  private extendDirty(textureId: string, x: number, y: number): void {
    const rect = this.dirtyRects.get(textureId)
    if (rect === undefined) {
      this.dirtyRects.set(textureId, { x, y, width: 1, height: 1 })
      return
    }
    const right = Math.max(rect.x + rect.width, x + 1)
    const bottom = Math.max(rect.y + rect.height, y + 1)
    rect.x = Math.min(rect.x, x)
    rect.y = Math.min(rect.y, y)
    rect.width = right - rect.x
    rect.height = bottom - rect.y
  }
}

/** Session-bound height stroke: one undo per gesture, cancel restores. */
export class HeightStrokeTransaction {
  private readonly session: EditorSession
  private readonly stroke: HeightPaintStroke
  private state: 'active' | 'committed' | 'cancelled' = 'active'

  constructor(session: EditorSession, options: HeightStrokeOptions) {
    this.stroke = new HeightPaintStroke(session.document, options)
    this.session = session
    session.begin(options.historyLabel)
  }

  get isActive(): boolean {
    return this.state === 'active'
  }

  get changed(): boolean {
    return this.stroke.changed
  }

  /** The pure accumulator (dirty-rect/preview introspection). */
  get accumulator(): HeightPaintStroke {
    return this.stroke
  }

  addSample(sample: StrokeSample): boolean {
    this.requireActive()
    const changed = this.stroke.addSample(sample)
    if (changed) {
      const document = this.stroke.document
      this.session.preview(() => document)
    }
    return changed
  }

  commit(): boolean {
    this.requireActive()
    this.state = 'committed'
    return this.session.commit()
  }

  cancel(): boolean {
    this.requireActive()
    this.state = 'cancelled'
    return this.session.cancel()
  }

  private requireActive(): void {
    if (this.state !== 'active') {
      throw new Error(`Height stroke is already ${this.state}`)
    }
  }
}

/** Open a session-bound height pencil/eraser stroke. */
export function beginHeightStroke(
  session: EditorSession,
  options: HeightStrokeOptions,
): HeightStrokeTransaction {
  return new HeightStrokeTransaction(session, options)
}

// ---------------------------------------------------------------------------
// Shapes / fill / sample on the height channel

export interface HeightShapeDrawRequest {
  kind: ShapeKind
  faceId: string
  start: PixelPoint
  end: PixelPoint
  value: number
}

/** Rasterize a height shape into decoded pixels. Returns changed flag. */
export function drawHeightShapePixels(
  texture: TextureRecord,
  face: MappedFace,
  request: Pick<HeightShapeDrawRequest, 'kind' | 'start' | 'end' | 'value'>,
): { pixels: Uint8Array | null; changed: boolean } {
  const coverage = facePaintCoverage(texture, face)
  const decoded = heightPixelsOf(texture)
  if (coverage === null || decoded === null) {
    return { pixels: null, changed: false }
  }
  const value = validateHeightValue(request.value)
  const { bounds, polygon } = coverage
  const pixels = decoded
  let changed = false
  const paintPoint = (point: PixelPoint): void => {
    if (!containsPixel(bounds, point)) {
      return
    }
    if (!pointInPolygon({ x: point.x + 0.5, y: point.y + 0.5 }, polygon)) {
      return
    }
    const offset = point.y * texture.width + point.x
    if (pixels[offset] === value) {
      return
    }
    pixels[offset] = value
    changed = true
  }
  if (request.kind === 'line' || request.kind === 'rectangle') {
    for (const point of shapeOutlinePixels(request.kind, request.start, request.end)) {
      paintPoint(point)
    }
  } else {
    const clipped = intersectPixelRects(
      bounds,
      filledShapeRect(request.start, request.end),
    )
    if (clipped === null) {
      return { pixels: null, changed: false }
    }
    for (let y = clipped.y; y < clipped.y + clipped.height; y += 1) {
      for (let x = clipped.x; x < clipped.x + clipped.width; x += 1) {
        if (!pointInFilledShape(request.kind, request.start, request.end, { x, y })) {
          continue
        }
        paintPoint({ x, y })
      }
    }
  }
  return changed ? { pixels, changed: true } : { pixels: null, changed: false }
}

/** Pure height-shape edit; inapplicable targets return the original document. */
export function drawHeightShapeInDocument(
  document: ProjectDocument,
  request: HeightShapeDrawRequest,
): ProjectDocument {
  const face = findMappedFace(document, request.faceId)
  if (face === null) {
    return document
  }
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    return document
  }
  const painted = drawHeightShapePixels(texture, face, request)
  if (!painted.changed || painted.pixels === null) {
    return document
  }
  return withHeightPixels(document, texture.id, painted.pixels)
}

/** Draw one height shape as a single undo step (lock-checked when given). */
export function drawHeightShapeInSession(
  session: EditorSession,
  request: HeightShapeDrawRequest,
  options: { viewState?: PartViewState } = {},
): boolean {
  return session.apply((document) => {
    if (
      options.viewState !== undefined &&
      !isFacePaintable(document, request.faceId, options.viewState)
    ) {
      return document
    }
    return drawHeightShapeInDocument(document, request)
  })
}

/** Paint every texel of one face's height coverage with `value`. */
export function paintHeightFacePixels(
  texture: TextureRecord,
  face: MappedFace,
  value: number,
): { pixels: Uint8Array | null; changed: boolean } {
  const coverage = facePaintCoverage(texture, face)
  const decoded = heightPixelsOf(texture)
  if (coverage === null || decoded === null) {
    return { pixels: null, changed: false }
  }
  const checked = validateHeightValue(value)
  const { bounds, polygon } = coverage
  let changed = false
  for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
      if (!pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon)) {
        continue
      }
      const offset = y * texture.width + x
      if (decoded[offset] === checked) {
        continue
      }
      decoded[offset] = checked
      changed = true
    }
  }
  return changed
    ? { pixels: decoded, changed: true }
    : { pixels: null, changed: false }
}

/** Pure one-face height fill; inapplicable targets return the original. */
export function fillHeightFaceInDocument(
  document: ProjectDocument,
  faceId: string,
  value: number,
): ProjectDocument {
  const face = findMappedFace(document, faceId)
  if (face === null) {
    return document
  }
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    return document
  }
  const painted = paintHeightFacePixels(texture, face, value)
  if (!painted.changed || painted.pixels === null) {
    return document
  }
  return withHeightPixels(document, texture.id, painted.pixels)
}

/** Fill one face's height as a single undo step (lock-checked when given). */
export function fillHeightFaceInSession(
  session: EditorSession,
  faceId: string,
  value: number,
  options: { viewState?: PartViewState } = {},
): boolean {
  return session.apply((document) => {
    if (
      options.viewState !== undefined &&
      !isFacePaintable(document, faceId, options.viewState)
    ) {
      return document
    }
    return fillHeightFaceInDocument(document, faceId, value)
  })
}

/** Sample one raw height texel, or null outside the image / without a layer. */
export function sampleHeightValue(
  texture: TextureRecord,
  x: number,
  y: number,
): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }
  const pixels = heightPixelsOf(texture)
  if (pixels === null) {
    return null
  }
  const point = toPixelPoint(x, y)
  if (!containsPixel(imagePixelRect(texture.width, texture.height), point)) {
    return null
  }
  return pixels[point.y * texture.width + point.x]!
}

/** Sample the height of the named page, or null when inapplicable. */
export function sampleDocumentHeight(
  document: ProjectDocument,
  sample: { textureId: string; x: number; y: number },
): number | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === sample.textureId,
  )
  if (texture === undefined) {
    return null
  }
  return sampleHeightValue(texture, sample.x, sample.y)
}

// ---------------------------------------------------------------------------
// Pinned session handlers (create / assign / reset)

export interface HeightSessionHandlers {
  onCreateHeightMap: (pin: NormalMapCommitPin) => string | null
  onAssignHeightMap: (
    pin: NormalMapCommitPin,
    bytes: Uint8Array,
    options?: { strength?: number; enabled?: boolean },
  ) => string | null
  onResetHeightMap: (pin: NormalMapCommitPin) => string | null
}

/**
 * Pinned, lock-checked height handlers sharing the normal-map commit pin:
 * create/replace/reset re-verify revision, generation, page and shared
 * locks inside the session edit; failures return the message untouched.
 */
export function createHeightSessionHandlers(
  session: NormalMapSessionLike,
  getViewState: () => PartViewState | undefined,
): HeightSessionHandlers {
  const run = (
    pin: NormalMapCommitPin,
    operation: (document: ProjectDocument) => ProjectDocument,
  ): string | null => {
    try {
      session.apply((current) =>
        commitPinnedNormalMapEdit(
          pin,
          {
            document: current,
            revision: session.revision,
            generation: session.generation,
            viewState: getViewState(),
          },
          operation,
        ),
      )
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  return {
    onCreateHeightMap: (pin) =>
      run(pin, (document) => createHeightMap(document, pin.textureId)),
    onAssignHeightMap: (pin, bytes, options) =>
      run(pin, (document) =>
        assignHeightMap(document, pin.textureId, bytes, options),
      ),
    onResetHeightMap: (pin) =>
      run(pin, (document) => resetHeightMap(document, pin.textureId)),
  }
}
