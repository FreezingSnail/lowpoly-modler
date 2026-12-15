/**
 * Optional tangent-space normal PNG layer for one paint page (7t3.1).
 *
 * Pure document operations behind the minimal Paint import/remove actions:
 * {@link assignNormalMap} validates an 8-bit RGB/RGBA PNG against the target
 * page dimensions (alpha disregarded) and returns a new snapshot carrying
 * the immutable source bytes; {@link removeNormalMap} strips the layer.
 * Every rejection throws before any snapshot exists, so a failed import
 * leaves the document, history and the previous layer untouched (atomic).
 *
 * Operations that would silently discard or misalign the layer until their
 * preservation work lands (7t3.5) refuse here instead: see the guards in
 * `copyPart`, `resizeTexture`, `packTextureSheet`, `sheetOps` and
 * `weldSurfaceBake`.
 */

import { decode as decodePng } from 'fast-png'
import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  hasPngSignature,
  type ProjectDocument,
  type TextureNormalMap,
  type TextureRecord,
} from '../editor/document'

export interface DecodedNormalMapPng {
  width: number
  height: number
  /** Source channels: 3 (RGB) or 4 (RGBA, alpha disregarded). */
  channels: 3 | 4
  /** Fresh RGBA bytes (alpha forced opaque; RGB verbatim). */
  pixels: Uint8Array
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Decode and validate one normal-map PNG against a page size. Accepts 8-bit
 * RGB and RGBA (alpha ignored); rejects corrupt bytes, other depths/channel
 * counts and dimension mismatches with an actionable message.
 */
export function decodeNormalMapPng(
  bytes: Uint8Array,
  expected: { width: number; height: number },
): DecodedNormalMapPng {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error(
      'Normal map import rejected: no PNG data was provided. Choose an 8-bit RGB or RGBA PNG normal map.',
    )
  }
  if (!hasPngSignature(bytes)) {
    throw new Error(
      'Normal map import rejected: the selected file is not a PNG image. Choose an 8-bit RGB or RGBA PNG normal map.',
    )
  }
  let decoded: ReturnType<typeof decodePng>
  try {
    decoded = decodePng(bytes)
  } catch (error) {
    throw new Error(
      `Normal map import rejected: the PNG could not be decoded (${describeError(error)}). The previous normal map was kept.`,
    )
  }
  if (decoded.depth !== 8) {
    throw new Error(
      `Normal map import rejected: the PNG uses ${decoded.depth}-bit channels; expected an 8-bit RGB or RGBA normal map.`,
    )
  }
  if (decoded.channels !== 3 && decoded.channels !== 4) {
    throw new Error(
      `Normal map import rejected: the PNG uses ${decoded.channels} channels; expected RGB or RGBA (alpha is ignored).`,
    )
  }
  if (decoded.width !== expected.width || decoded.height !== expected.height) {
    throw new Error(
      `Normal map import rejected: the PNG is ${decoded.width}x${decoded.height} but the paint page is ${expected.width}x${expected.height}. Normal maps must match the page dimensions exactly.`,
    )
  }
  const expectedLength = decoded.width * decoded.height * decoded.channels
  if (decoded.data.length !== expectedLength) {
    throw new Error(
      `Normal map import rejected: the PNG decoded to ${decoded.data.length} bytes; expected ${expectedLength}.`,
    )
  }
  let pixels: Uint8Array
  if (decoded.channels === 4) {
    pixels = new Uint8Array(decoded.data)
    for (let offset = 3; offset < pixels.length; offset += 4) {
      pixels[offset] = 255
    }
  } else {
    pixels = new Uint8Array(decoded.width * decoded.height * 4)
    for (let source = 0, target = 0; target < pixels.length; ) {
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = decoded.data[source++]!
      pixels[target++] = 255
    }
  }
  return {
    width: decoded.width,
    height: decoded.height,
    channels: decoded.channels as 3 | 4,
    pixels,
  }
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

function replaceTexture(
  document: ProjectDocument,
  textureId: string,
  replace: (texture: TextureRecord) => TextureRecord,
): ProjectDocument {
  const index = document.textures.findIndex(
    (candidate) => candidate.id === textureId,
  )
  if (index === -1) {
    throw new Error(
      `Normal map edit rejected: unknown paint page "${textureId}".`,
    )
  }
  const textures = document.textures.slice()
  textures[index] = replace(textures[index]!)
  return { ...document, textures }
}

/**
 * Assign (or replace) the normal layer of one page from PNG bytes.
 * Dimensions must match the page; the stored bytes are a private copy.
 * Strength defaults to 1 and must be finite in [0, 4].
 */
export function assignNormalMap(
  document: ProjectDocument,
  textureId: string,
  bytes: Uint8Array,
  options?: { strength?: number; enabled?: boolean },
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map import rejected: unknown paint page "${textureId}".`,
    )
  }
  const decoded = decodeNormalMapPng(bytes, texture)
  const strength = validateStrength(
    options?.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  )
  const normalMap: TextureNormalMap = {
    kind: 'png',
    enabled: options?.enabled ?? true,
    strength,
    sourceBytes: new Uint8Array(bytes),
    width: decoded.width,
    height: decoded.height,
  }
  return replaceTexture(document, textureId, (candidate) => ({
    ...candidate,
    normalMap,
  }))
}

/** Remove the normal layer of one page (no-op snapshot when absent). */
export function removeNormalMap(
  document: ProjectDocument,
  textureId: string,
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Normal map removal rejected: unknown paint page "${textureId}".`,
    )
  }
  if (texture.normalMap === undefined) {
    return document
  }
  return replaceTexture(document, textureId, (candidate) => {
    const { normalMap: _removed, ...rest } = candidate
    return rest
  })
}

/** Enable/disable one page's normal layer without touching its bytes. */
export function setNormalMapEnabled(
  document: ProjectDocument,
  textureId: string,
  enabled: boolean,
): ProjectDocument {
  return replaceTexture(document, textureId, (candidate) => {
    if (candidate.normalMap === undefined) {
      throw new Error(
        `Normal map edit rejected: paint page "${textureId}" has no normal map to ${
          enabled ? 'enable' : 'disable'
        }.`,
      )
    }
    return {
      ...candidate,
      normalMap: { ...candidate.normalMap, enabled },
    }
  })
}

/** Set one page's normal strength (finite, [0, 4]) without touching bytes. */
export function setNormalMapStrength(
  document: ProjectDocument,
  textureId: string,
  strength: number,
): ProjectDocument {
  const valid = validateStrength(strength)
  return replaceTexture(document, textureId, (candidate) => {
    if (candidate.normalMap === undefined) {
      throw new Error(
        `Normal map edit rejected: paint page "${textureId}" has no normal map to restyle.`,
      )
    }
    return {
      ...candidate,
      normalMap: { ...candidate.normalMap, strength: valid },
    }
  })
}
