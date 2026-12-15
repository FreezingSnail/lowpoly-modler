/**
 * Supported-normal classification for glTF import (7t3.7).
 *
 * Pure helpers shared by the intake metadata (`gltfImport`) and the
 * material conversion (`gltfMaterials`): resolve the glTF
 * `normalTexture.scale` onto the document strength range [0, 4], decide
 * whether a declared normal binding can be retained on the imported
 * paint page, and build the resulting `TextureNormalMap` record.
 *
 * A binding is retained only when it shares the page UVs importer keeps
 * (TEXCOORD_0), carries no texture transform, and its image is an 8-bit
 * RGB/RGBA PNG matching the page dimensions. Unsupported bindings are
 * skipped with a targeted, material-named warning — never silently
 * attached to misaligned UVs and never partially applied.
 */

import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  hasPngSignature,
  type Rgba,
  type TexturePngNormalMap,
} from '../editor/document'
import { decodeNormalMapPng } from '../paint/normalMap'
/** Colour of a page created for a normal-only material: multiplicative identity. */
export const NEUTRAL_NORMAL_ONLY_COLOR: Rgba = [255, 255, 255, 255]

export interface GltfNormalScaleResolution {
  /** Resolved strength, always finite and inside [0, 4]. */
  strength: number
  /** True when the source declared a scale value. */
  explicit: boolean
  /** True when a finite scale was clamped into [0, 4]. */
  clamped: boolean
  /** True when the declared scale was not a finite number (default applied). */
  invalid: boolean
}

/**
 * Resolve one glTF `normalTexture.scale` onto the document range.
 * Absent → default 1; finite out-of-range → clamped to 0–4; non-finite or
 * non-numeric → default 1 flagged invalid. Callers warn on clamped/invalid.
 */
export function resolveGltfNormalScale(
  raw: unknown,
): GltfNormalScaleResolution {
  if (raw === undefined || raw === null) {
    return {
      strength: TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
      explicit: false,
      clamped: false,
      invalid: false,
    }
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return {
      strength: TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
      explicit: true,
      clamped: false,
      invalid: true,
    }
  }
  if (raw < TEXTURE_NORMAL_MAP_MIN_STRENGTH) {
    return {
      strength: TEXTURE_NORMAL_MAP_MIN_STRENGTH,
      explicit: true,
      clamped: true,
      invalid: false,
    }
  }
  if (raw > TEXTURE_NORMAL_MAP_MAX_STRENGTH) {
    return {
      strength: TEXTURE_NORMAL_MAP_MAX_STRENGTH,
      explicit: true,
      clamped: true,
      invalid: false,
    }
  }
  return { strength: raw, explicit: true, clamped: false, invalid: false }
}

export interface NormalBindingImageLike {
  index: number
  name: string
  mimeType: string
  width: number
  height: number
  bytes?: Uint8Array
}

export interface NormalBindingClassificationInput {
  materialName: string
  unlit: boolean
  hasUvs: boolean
  /** Declared normal image metadata, or null when the binding cannot be resolved. */
  normalImage: NormalBindingImageLike | null
  /** Base-colour image the normal would ride on, or null for a normal-only material. */
  baseImage: { index: number; width: number; height: number } | null
  /** glTF texCoord of the normal binding (0 when omitted; null when present-but-invalid). */
  normalTexCoord: number | null | undefined
  /** glTF texCoord of the base-colour binding (0 when omitted; null when present-but-invalid). */
  baseTexCoord: number | null | undefined
  normalHasTextureTransform: boolean
  baseHasTextureTransform: boolean
  scaleResolution: GltfNormalScaleResolution
  /** Metadata already clamped the scale at intake (warn even though the value is now in range). */
  scaleClampedAtIntake?: boolean
}

export type NormalBindingClassification =
  | {
      supported: true
      image: NormalBindingImageLike
      strength: number
      /** Targeted warning text when the declared scale was adjusted, else null. */
      scaleWarning: string | null
    }
  | { supported: false; reason: string }

function materialLabel(name: string): string {
  return `Material "${name}"`
}

/**
 * Decide whether one declared normal binding survives import. Checks run
 * in a fixed order so each unsupported binding yields exactly one
 * targeted reason naming the material and the mismatch.
 */
export function classifyImportedNormalBinding(
  input: NormalBindingClassificationInput,
): NormalBindingClassification {
  const label = materialLabel(input.materialName)

  if (input.normalImage === null) {
    return {
      supported: false,
      reason: `${label} declares a normal map whose image could not be resolved; the normal map was skipped.`,
    }
  }
  const image = input.normalImage

  if (input.unlit) {
    return {
      supported: false,
      reason: `${label} is unlit; its normal map was skipped because unlit surfaces do not use tangent-space lighting.`,
    }
  }

  if (!input.hasUvs) {
    return {
      supported: false,
      reason: `${label} uses a normal map without UVs; the normal map was skipped instead of being attached to unmapped faces.`,
    }
  }

  const normalTexCoord = input.normalTexCoord ?? 0
  const baseTexCoord = input.baseTexCoord ?? 0
  if (input.normalTexCoord === null || input.baseTexCoord === null) {
    return {
      supported: false,
      reason: `${label} declares an invalid texCoord for its textures; the normal map was skipped.`,
    }
  }
  if (normalTexCoord !== 0) {
    return {
      supported: false,
      reason: `${label} binds its normal map to TEXCOORD_${normalTexCoord}; only TEXCOORD_0 is retained on import, so the normal map was skipped.`,
    }
  }
  if (input.baseImage !== null && baseTexCoord !== normalTexCoord) {
    return {
      supported: false,
      reason: `${label} binds base colour and its normal map to different UV sets (TEXCOORD_${baseTexCoord} vs TEXCOORD_${normalTexCoord}); the normal map was skipped instead of being attached to misaligned UVs.`,
    }
  }

  if (input.normalHasTextureTransform) {
    return {
      supported: false,
      reason: `${label} applies a texture transform to its normal map; transforms are not applied on import, so the normal map was skipped.`,
    }
  }
  if (input.baseHasTextureTransform && input.baseImage !== null) {
    return {
      supported: false,
      reason: `${label} applies a texture transform to its base colour; the transformed UVs do not match the normal map's UVs, so the normal map was skipped.`,
    }
  }

  if (
    image.mimeType !== 'image/png' ||
    image.bytes === undefined ||
    !hasPngSignature(image.bytes)
  ) {
    return {
      supported: false,
      reason: `${label} uses a ${image.mimeType === 'image/png' ? 'non-PNG' : image.mimeType} normal image ("${image.name}"); only 8-bit RGB/RGBA PNG normal maps are retained, so the normal map was skipped.`,
    }
  }

  if (
    input.baseImage !== null &&
    (image.width !== input.baseImage.width ||
      image.height !== input.baseImage.height)
  ) {
    return {
      supported: false,
      reason: `${label} normal image "${image.name}" is ${image.width}x${image.height} but its base colour page is ${input.baseImage.width}x${input.baseImage.height}; normal maps must match the page dimensions, so the normal map was skipped.`,
    }
  }

  try {
    decodeNormalMapPng(image.bytes, { width: image.width, height: image.height })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      supported: false,
      reason: `${label} normal image "${image.name}" could not be retained (${detail}); the normal map was skipped and no corrupt layer was stored.`,
    }
  }

  const { strength, clamped, invalid } = input.scaleResolution
  const wasClamped = clamped || input.scaleClampedAtIntake === true
  const scaleWarning =
    invalid
      ? `${label} declares a non-finite normalTexture scale; the default strength ${TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH} was applied.`
      : wasClamped
        ? `${label} normalTexture scale is outside the supported range [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}]; the strength was clamped to ${strength}.`
        : null

  return { supported: true, image, strength, scaleWarning }
}

/**
 * Build the document normal layer for one retained binding. Bytes are
 * copied, signature/dimensions re-validated via {@link decodeNormalMapPng}
 * (throws before any record exists on mismatch), strength already resolved.
 */
export function buildImportedNormalMap(
  image: NormalBindingImageLike,
  page: { width: number; height: number },
  strength: number,
): TexturePngNormalMap {
  if (image.bytes === undefined) {
    throw new Error(
      `Normal map import rejected: image "${image.name}" has no retained bytes.`,
    )
  }
  const decoded = decodeNormalMapPng(image.bytes, page)
  return {
    kind: 'png',
    enabled: true,
    strength,
    sourceBytes: new Uint8Array(image.bytes),
    width: decoded.width,
    height: decoded.height,
  }
}

/** White RGBA pixels for a normal-only page (tint rides the factor/`mapTint`). */
export function neutralNormalOnlyColorPixels(
  width: number,
  height: number,
): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = NEUTRAL_NORMAL_ONLY_COLOR[0]
    pixels[offset + 1] = NEUTRAL_NORMAL_ONLY_COLOR[1]
    pixels[offset + 2] = NEUTRAL_NORMAL_ONLY_COLOR[2]
    pixels[offset + 3] = NEUTRAL_NORMAL_ONLY_COLOR[3]
  }
  return pixels
}

/**
 * Joint page identity for one (base image, normal image, strength)
 * binding. Materials sharing a base image but diverging on normal image
 * or strength map to distinct keys — and therefore distinct pages.
 */
export function jointTextureBindingKey(binding: {
  baseImageIndex: number | null
  normalImageIndex: number | null
  strength: number | null
}): string {
  return [
    `base:${binding.baseImageIndex ?? 'none'}`,
    `normal:${binding.normalImageIndex ?? 'none'}`,
    `strength:${binding.strength ?? 'none'}`,
  ].join('|')
}
