/**
 * Relief pixel transforms shared by copy / resize / pack preservation
 * (7t3.5). A relief layer is either an imported tangent-space normal PNG
 * (canonical OpenGL, neutral `(128,128,255)`) or an editable grayscale
 * height PNG (neutral `128`); both share the colour page's dimensions.
 *
 * Block moves here are always 1:1 texel copies — never resampled and
 * never edge-replicated. Callers initialise destination fields neutral
 * and copy only in-bounds rectangles, so gutters and unused space stay
 * neutral instead of smearing edge texels.
 *
 * Rotations/flips of square regions reorient PNG normal vectors with
 * the pixels: a clockwise quarter turn (image space, x right / y down)
 * moves texel `(x,y)` to `(size-1-y,x)` and rotates `(nx,ny)` to
 * `(-ny,nx)` (encoded `R'=255-G, G'=R`); a horizontal flip negates X
 * (`R'=255-R`), a vertical flip negates Y (`G'=255-G`). Height values
 * are scalars and only move. Mirroring a part does NOT rotate its
 * pixels (see `copyPart`): corner UVs stay paired and face loops
 * reverse, so the derivative tangent basis mirrors with the geometry
 * and verbatim texels stay aligned — flips here are for operations
 * that physically rearrange texels.
 */

import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  type TextureHeightMap,
  type TextureNormalMap,
  type TexturePngNormalMap,
} from '../editor/document'

export type ReliefKind = 'png' | 'height'

export interface ReliefField {
  kind: ReliefKind
  width: number
  height: number
  /** PNG kind: RGBA quadruples (alpha opaque). Height kind: one byte per texel. */
  pixels: Uint8Array
}

export interface ReliefMeta {
  kind: ReliefKind
  enabled: boolean
  strength: number
}

/** Neutral texel components per kind. */
export const RELIEF_NEUTRAL_PNG: readonly [number, number, number] = [128, 128, 255]
export const RELIEF_NEUTRAL_HEIGHT = 128

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stable conflict signature: kind + enabled + exact strength. */
export function reliefSignature(layer: TextureNormalMap | undefined): string | null {
  if (layer === undefined) return null
  return `${layer.kind}:${layer.enabled === true ? 1 : 0}:${layer.strength}`
}

export function reliefMetaOf(layer: TextureNormalMap): ReliefMeta {
  return { kind: layer.kind, enabled: layer.enabled, strength: layer.strength }
}

function requireFieldDims(kind: ReliefKind, width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1
  ) {
    throw new Error(`Relief field rejected: invalid dimensions ${width}x${height}.`)
  }
  void kind
}

/**
 * Decode one layer into a mutable texel field. Throws (naming the layer
 * kind) on corrupt bytes or dimension mismatch, before any caller has
 * published anything.
 */
export function decodeReliefField(
  layer: TextureNormalMap,
  expected: { width: number; height: number },
): ReliefField {
  requireFieldDims(layer.kind, expected.width, expected.height)
  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(layer.sourceBytes)
  } catch (error) {
    throw new Error(
      `Normal map layer could not be decoded (${describeError(error)}); the original page was kept.`,
    )
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw new Error(
      `Normal map layer is ${decoded.width}x${decoded.height} but its paint page is ${expected.width}x${expected.height}; the original page was kept.`,
    )
  }
  if (decoded.depth !== 8) {
    throw new Error(
      `Normal map layer uses ${decoded.depth}-bit channels; expected 8-bit. The original page was kept.`,
    )
  }
  if (layer.kind === 'png') {
    if (decoded.channels !== 3 && decoded.channels !== 4) {
      throw new Error(
        `Normal map layer uses ${decoded.channels} channels; expected RGB or RGBA. The original page was kept.`,
      )
    }
    if (decoded.channels === 4) {
      const pixels = new Uint8Array(decoded.data)
      for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = 255
      return { kind: 'png', width: decoded.width, height: decoded.height, pixels }
    }
    const pixels = new Uint8Array(decoded.width * decoded.height * 4)
    for (let source = 0, target = 0; target < pixels.length;) {
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = 255
    }
    return { kind: 'png', width: decoded.width, height: decoded.height, pixels }
  }
  if (decoded.channels !== 1) {
    throw new Error(
      `Height map layer uses ${decoded.channels} channels; expected a single grayscale channel. The original page was kept.`,
    )
  }
  return {
    kind: 'height',
    width: decoded.width,
    height: decoded.height,
    pixels: new Uint8Array(decoded.data),
  }
}

/** Encode a field back into an immutable layer with the given metadata. */
export function encodeReliefField(field: ReliefField, meta: ReliefMeta): TextureNormalMap {
  requireFieldDims(field.kind, field.width, field.height)
  if (field.kind !== meta.kind) {
    throw new Error(
      `Relief encode rejected: field kind "${field.kind}" does not match layer kind "${meta.kind}".`,
    )
  }
  if (field.kind === 'png') {
    const expected = field.width * field.height * 4
    if (field.pixels.length !== expected) {
      throw new Error(
        `Relief encode rejected: expected ${expected} RGBA bytes for ${field.width}x${field.height}, received ${field.pixels.length}.`,
      )
    }
    const data = new Uint8Array(field.width * field.height * 3)
    for (let source = 0, target = 0; target < data.length;) {
      data[target++] = field.pixels[source++]!
      data[target++] = field.pixels[source++]!
      data[target++] = field.pixels[source++]!
      source += 1
    }
    const layer: TexturePngNormalMap = {
      kind: 'png',
      enabled: meta.enabled,
      strength: meta.strength,
      sourceBytes: encodePng({ width: field.width, height: field.height, data, channels: 3, depth: 8 }),
      width: field.width,
      height: field.height,
    }
    return layer
  }
  const expected = field.width * field.height
  if (field.pixels.length !== expected) {
    throw new Error(
      `Relief encode rejected: expected ${expected} grayscale bytes for ${field.width}x${field.height}, received ${field.pixels.length}.`,
    )
  }
  const layer: TextureHeightMap = {
    kind: 'height',
    enabled: meta.enabled,
    strength: meta.strength,
    sourceBytes: encodePng({ width: field.width, height: field.height, data: field.pixels, channels: 1, depth: 8 }),
    width: field.width,
    height: field.height,
  }
  return layer
}

/** Fresh all-neutral field (PNG `(128,128,255)`, height `128`). */
export function createNeutralReliefField(
  kind: ReliefKind,
  width: number,
  height: number,
): ReliefField {
  requireFieldDims(kind, width, height)
  if (kind === 'height') {
    return { kind, width, height, pixels: new Uint8Array(width * height).fill(RELIEF_NEUTRAL_HEIGHT) }
  }
  const pixels = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = RELIEF_NEUTRAL_PNG[0]
    pixels[offset + 1] = RELIEF_NEUTRAL_PNG[1]
    pixels[offset + 2] = RELIEF_NEUTRAL_PNG[2]
    pixels[offset + 3] = 255
  }
  return { kind, width, height, pixels }
}

function channelsPerTexel(kind: ReliefKind): number {
  return kind === 'png' ? 4 : 1
}

/**
 * Copy one in-bounds rectangle 1:1 between fields of the same kind.
 * Out-of-bounds requests throw — edge texels are never smeared into
 * space the caller did not ask to fill.
 */
export function copyReliefRect(
  source: ReliefField,
  sourceX: number,
  sourceY: number,
  destination: ReliefField,
  destinationX: number,
  destinationY: number,
  width: number,
  height: number,
): void {
  if (source.kind !== destination.kind) {
    throw new Error(
      `Relief copy rejected: source kind "${source.kind}" does not match destination kind "${destination.kind}".`,
    )
  }
  if (
    sourceX < 0 || sourceY < 0 || destinationX < 0 || destinationY < 0 ||
    width < 1 || height < 1 ||
    sourceX + width > source.width || sourceY + height > source.height ||
    destinationX + width > destination.width || destinationY + height > destination.height
  ) {
    throw new Error(
      `Relief copy rejected: rectangle ${width}x${height} at (${sourceX},${sourceY})->(${destinationX},${destinationY}) leaves its field.`,
    )
  }
  const bpp = channelsPerTexel(source.kind)
  const rowBytes = width * bpp
  for (let row = 0; row < height; row += 1) {
    const sourceOffset = ((sourceY + row) * source.width + sourceX) * bpp
    const destinationOffset = ((destinationY + row) * destination.width + destinationX) * bpp
    destination.pixels.set(
      source.pixels.subarray(sourceOffset, sourceOffset + rowBytes),
      destinationOffset,
    )
  }
}

/** Read one texel (RGBA quadruple for PNG, single byte for height). */
export function reliefTexel(field: ReliefField, x: number, y: number): number[] {
  const bpp = channelsPerTexel(field.kind)
  const offset = (y * field.width + x) * bpp
  const texel: number[] = []
  for (let channel = 0; channel < bpp; channel += 1) texel.push(field.pixels[offset + channel]!)
  return texel
}

function rotateRegionOnceCW(field: ReliefField, x: number, y: number, size: number): void {
  const bpp = channelsPerTexel(field.kind)
  const region = new Uint8Array(size * size * bpp)
  for (let row = 0; row < size; row += 1) {
    const offset = ((y + row) * field.width + x) * bpp
    region.set(field.pixels.subarray(offset, offset + size * bpp), row * size * bpp)
  }
  for (let dy = 0; dy < size; dy += 1) {
    for (let dx = 0; dx < size; dx += 1) {
      // Destination (dx,dy) takes source (dy, size-1-dx): texels move CW.
      const sourceOffset = ((size - 1 - dx) * size + dy) * bpp
      const destinationOffset = ((y + dy) * field.width + x + dx) * bpp
      if (field.kind === 'png') {
        const r = region[sourceOffset]!
        const g = region[sourceOffset + 1]!
        field.pixels[destinationOffset] = 255 - g
        field.pixels[destinationOffset + 1] = r
        field.pixels[destinationOffset + 2] = region[sourceOffset + 2]!
        field.pixels[destinationOffset + 3] = 255
      } else {
        field.pixels[destinationOffset] = region[sourceOffset]!
      }
    }
  }
}

/**
 * Rotate a square region in place by clockwise quarter turns (image
 * space). PNG vectors rotate with their texels; height scalars only
 * move. Four turns restore the field byte-for-byte.
 */
export function rotateReliefRegion(
  field: ReliefField,
  x: number,
  y: number,
  size: number,
  quarterTurnsCW: number,
): void {
  if (!Number.isSafeInteger(size) || size < 1 || x < 0 || y < 0 || x + size > field.width || y + size > field.height) {
    throw new Error(
      `Relief rotation rejected: ${size}x${size} region at (${x},${y}) leaves its ${field.width}x${field.height} field.`,
    )
  }
  const turns = ((Math.trunc(quarterTurnsCW) % 4) + 4) % 4
  for (let turn = 0; turn < turns; turn += 1) rotateRegionOnceCW(field, x, y, size)
}

/** Flip a rectangle in place; PNG flips negate the matching component. */
export function flipReliefRegion(
  field: ReliefField,
  x: number,
  y: number,
  width: number,
  height: number,
  flips: { flipU?: boolean; flipV?: boolean },
): void {
  if (x < 0 || y < 0 || width < 1 || height < 1 || x + width > field.width || y + height > field.height) {
    throw new Error(
      `Relief flip rejected: ${width}x${height} region at (${x},${y}) leaves its ${field.width}x${field.height} field.`,
    )
  }
  if (flips.flipU !== true && flips.flipV !== true) return
  const bpp = channelsPerTexel(field.kind)
  const region = new Uint8Array(width * height * bpp)
  for (let row = 0; row < height; row += 1) {
    const offset = ((y + row) * field.width + x) * bpp
    region.set(field.pixels.subarray(offset, offset + width * bpp), row * width * bpp)
  }
  for (let dy = 0; dy < height; dy += 1) {
    for (let dx = 0; dx < width; dx += 1) {
      const sx = flips.flipU === true ? width - 1 - dx : dx
      const sy = flips.flipV === true ? height - 1 - dy : dy
      const sourceOffset = (sy * width + sx) * bpp
      const destinationOffset = ((y + dy) * field.width + x + dx) * bpp
      if (field.kind === 'png') {
        const r = region[sourceOffset]!
        const g = region[sourceOffset + 1]!
        field.pixels[destinationOffset] = flips.flipU === true ? 255 - r : r
        field.pixels[destinationOffset + 1] = flips.flipV === true ? 255 - g : g
        field.pixels[destinationOffset + 2] = region[sourceOffset + 2]!
        field.pixels[destinationOffset + 3] = 255
      } else {
        field.pixels[destinationOffset] = region[sourceOffset]!
      }
    }
  }
}
