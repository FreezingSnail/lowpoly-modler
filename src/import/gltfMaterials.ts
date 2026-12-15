/**
 * Material conversion for imported glTF scenes.
 *
 * `convertGltfScene` keeps source material indices, base-colour factors, and
 * per-corner UVs on fallback faces. This module turns those descriptors into
 * editable document data:
 *
 * - A primitive without a base-colour image becomes a solid face whose colour
 *   is the glTF linear base-colour factor converted to the editor's sRGB
 *   representation.
 * - A primitive with a base-colour image becomes a mapped face that keeps its
 *   original upper-left per-corner UVs. The source image is stored at its
 *   original dimensions as an `imported` texture with clamp sampling.
 * - When the source material also carries a non-white base-colour factor, the
 *   linear RGB tint is retained separately as `mapTint` (record for named
 *   materials, per-face for anonymous ones, M3) and the image bytes stay
 *   pristine and shared across tints. Factor alpha rides the mapped face's
 *   base-colour alpha, as before.
 * - A supported normal binding (see `gltfNormals`) rides the same page as a
 *   `png` normal layer with the glTF scale as strength; base+normal+strength
 *   form the joint page identity, so shared colour with divergent normals
 *   splits into distinct pages. Normal-only materials get a neutral white
 *   page at the normal image's dimensions. Unsupported bindings warn once
 *   per material and are skipped without blocking the colour page.
 *
 * Images are reused within one import when the same joint binding is referenced
 * again. Generated texture ids derive from the caller's fresh
 * import id prefix, so separate imports never share texture identities.
 */

import { decode as decodePng, hasPngSignature } from 'fast-png'
import type { Texture } from 'three'
import {
  type ImportedImageMetadata,
  type MaterialRecord,
  type PartRecord,
  type Rgba,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import type {
  GltfImportIssue,
  GltfImportWarning,
  GltfSourceImageMetadata,
} from './gltfImport'
import type {
  ConvertedGltfScene,
  GltfFaceAppearance,
} from './gltfScene'
import {
  buildImportedNormalMap,
  classifyImportedNormalBinding,
  jointTextureBindingKey,
  neutralNormalOnlyColorPixels,
  resolveGltfNormalScale,
  type NormalBindingClassification,
} from './gltfNormals'

const WHITE_FACTOR: readonly [number, number, number, number] = [1, 1, 1, 1]
/** Float32 drift accepted at the image edge before clamping to 0 or 1. */
const UV_EDGE_TOLERANCE = 1e-4

export interface GltfMaterialImportOptions {
  /**
   * Prefix used for generated texture ids. Pass the same fresh prefix used for
   * the scene conversion so every import owns its texture ids.
   */
  idPrefix: string
  /**
   * Optional image pixel source. Primarily useful for tests and non-browser
   * hosts; the default decodes retained PNG bytes or the loaded texture.
   */
  readImage?: (
    image: GltfSourceImageMetadata,
    texture: Texture | null,
  ) => Uint8Array | Promise<Uint8Array>
}

export interface GltfMaterialImportStats {
  solidFaceCount: number
  mappedFaceCount: number
  /** Number of distinct texture records created by this import. */
  textureCount: number
  /** Images whose base-colour tint was baked into their pixels. */
  tintBakedTextureCount: number
  /** Face references that reused an existing texture in this import. */
  reusedImageFaceCount: number
  /** Texture records carrying a retained normal layer. */
  normalTextureCount: number
  /** Normal-only records whose colour page is the neutral page. */
  normalOnlyTextureCount: number
}

export interface GltfMaterialImportSuccess {
  ok: true
  parts: readonly PartRecord[]
  textures: readonly TextureRecord[]
  /**
   * Named-material records (B2): one per used source material index with
   * a nonblank name, in first-appearance order. Anonymous materials
   * produce no record and their faces stay unbound.
   */
  materials: readonly MaterialRecord[]
  warnings: readonly GltfImportWarning[]
  stats: GltfMaterialImportStats
}

export interface GltfMaterialImportFailure {
  ok: false
  errors: GltfImportIssue[]
}

export type GltfMaterialImportResult =
  | GltfMaterialImportSuccess
  | GltfMaterialImportFailure

interface DecodedImagePixels {
  width: number
  height: number
  pixels: Uint8Array
}

interface ImageRequest {
  key: string
  /** Base-colour image, or null for a normal-only (neutral-page) binding. */
  baseImage: GltfSourceImageMetadata | null
  /** Retained normal binding riding this page, when supported. */
  normal: { image: GltfSourceImageMetadata; strength: number } | null
  texture: Texture | null
  tint: readonly [number, number, number, number]
  materialName: string
  ownerPartId: string
  tintBaked: boolean
}

interface ResolvedNormalBinding {
  declared: boolean
  classification: NormalBindingClassification
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function issue(
  code: GltfImportIssue['code'],
  message: string,
  resource?: string,
): GltfImportIssue {
  return resource === undefined
    ? { code, message }
    : { code, message, resource }
}

function addWarning(
  warnings: GltfImportWarning[],
  warning: GltfImportWarning,
): void {
  if (
    warnings.some(
      (existing) =>
        existing.code === warning.code &&
        existing.message === warning.message &&
        existing.path === warning.path,
    )
  ) {
    return
  }
  warnings.push(warning)
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(255, Math.max(0, Math.round(value)))
}

function linearToSrgb(channel: number): number {
  const value = Math.min(1, Math.max(0, channel))
  return value <= 0.0031308
    ? value * 12.92
    : 1.055 * Math.pow(value, 1 / 2.4) - 0.055
}

function linearFactorToRgba(
  factor: readonly [number, number, number, number],
): Rgba {
  return [
    clampByte(linearToSrgb(factor[0]) * 255),
    clampByte(linearToSrgb(factor[1]) * 255),
    clampByte(linearToSrgb(factor[2]) * 255),
    clampByte(factor[3] * 255),
  ]
}

function normalizeEdge(value: number): number {
  if (value < 0 && value >= -UV_EDGE_TOLERANCE) {
    return 0
  }
  if (value > 1 && value <= 1 + UV_EDGE_TOLERANCE) {
    return 1
  }
  return value
}

function copyUvs(uvs: readonly [Uv, Uv, Uv]): [Uv, Uv, Uv] {
  return [
    { u: normalizeEdge(uvs[0].u), v: normalizeEdge(uvs[0].v) },
    { u: normalizeEdge(uvs[1].u), v: normalizeEdge(uvs[1].v) },
    { u: normalizeEdge(uvs[2].u), v: normalizeEdge(uvs[2].v) },
  ]
}

function typedBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value
  }
  if (value instanceof Uint8ClampedArray) {
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    )
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    )
  }
  return null
}

function sampleDecodedChannel(
  data: Uint8Array | Uint16Array,
  index: number,
  depth: number,
): number {
  if (depth === 16) {
    return Math.round((data as Uint16Array)[index] / 257)
  }
  return (data as Uint8Array)[index]
}

function normalizeDecodedPng(
  decoded: ReturnType<typeof decodePng>,
): DecodedImagePixels {
  const { width, height, channels, depth, data } = decoded
  if (width <= 0 || height <= 0) {
    throw new Error('decoded image has zero dimensions')
  }
  if (channels < 1 || channels > 4) {
    throw new Error(`decoded image has unsupported ${channels} channels`)
  }

  const pixels = new Uint8Array(width * height * 4)
  const source = data as Uint8Array | Uint16Array

  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const target = pixel * 4
    const offset = pixel * channels

    if (channels === 1) {
      const grey = sampleDecodedChannel(source, offset, depth)
      pixels[target] = grey
      pixels[target + 1] = grey
      pixels[target + 2] = grey
      pixels[target + 3] = 255
    } else if (channels === 2) {
      const grey = sampleDecodedChannel(source, offset, depth)
      pixels[target] = grey
      pixels[target + 1] = grey
      pixels[target + 2] = grey
      pixels[target + 3] = sampleDecodedChannel(source, offset + 1, depth)
    } else {
      pixels[target] = sampleDecodedChannel(source, offset, depth)
      pixels[target + 1] = sampleDecodedChannel(source, offset + 1, depth)
      pixels[target + 2] = sampleDecodedChannel(source, offset + 2, depth)
      pixels[target + 3] =
        channels === 4
          ? sampleDecodedChannel(source, offset + 3, depth)
          : 255
    }
  }

  return { width, height, pixels }
}

interface CanvasContextLike {
  drawImage(
    image: unknown,
    dx: number,
    dy: number,
    width: number,
    height: number,
  ): void
  getImageData(
    sx: number,
    sy: number,
    width: number,
    height: number,
  ): { data: Uint8ClampedArray }
}

interface CanvasLike {
  width: number
  height: number
  getContext(type: '2d'): CanvasContextLike | null
}

function createCanvas(width: number, height: number): CanvasLike | null {
  const global = globalThis as {
    OffscreenCanvas?: new (width: number, height: number) => CanvasLike
  }
  if (typeof global.OffscreenCanvas === 'function') {
    return new global.OffscreenCanvas(width, height)
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    return canvas as unknown as CanvasLike
  }
  return null
}

function drawPixels(
  image: unknown,
  width: number,
  height: number,
): DecodedImagePixels | null {
  const canvas = createCanvas(width, height)
  if (canvas === null) {
    return null
  }
  const context = canvas.getContext('2d')
  if (context === null) {
    return null
  }
  context.drawImage(image, 0, 0, width, height)
  const data = context.getImageData(0, 0, width, height).data
  return {
    width,
    height,
    pixels: new Uint8Array(
      data.buffer,
      data.byteOffset,
      data.byteLength,
    ).slice(),
  }
}

function pixelsFromTexture(
  texture: Texture | null,
  width: number,
  height: number,
): DecodedImagePixels | null {
  const image = texture?.image as
    | { data?: unknown; width?: number; height?: number }
    | null
    | undefined
  if (image === null || image === undefined) {
    return null
  }

  const bytes = typedBytes(image.data)
  if (bytes === null) {
    return null
  }

  const imageWidth =
    typeof image.width === 'number' ? image.width : width
  const imageHeight =
    typeof image.height === 'number' ? image.height : height
  if (bytes.length !== imageWidth * imageHeight * 4) {
    return null
  }

  return {
    width: imageWidth,
    height: imageHeight,
    pixels: bytes.slice(),
  }
}

async function pixelsFromEncodedImage(
  bytes: Uint8Array,
  mimeType: string,
  width: number,
  height: number,
): Promise<DecodedImagePixels | null> {
  const global = globalThis as {
    createImageBitmap?: (source: Blob) => Promise<{
      close?: () => void
    }>
  }
  if (typeof global.createImageBitmap !== 'function') {
    return null
  }

  try {
    const bitmap = await global.createImageBitmap(
      new Blob([bytes.slice()], { type: mimeType }),
    )
    const result = drawPixels(bitmap, width, height)
    bitmap.close?.()
    return result
  } catch {
    return null
  }
}

async function defaultPixelsFor(
  image: GltfSourceImageMetadata,
  texture: Texture | null,
): Promise<DecodedImagePixels> {
  if (image.bytes !== undefined && hasPngSignature(image.bytes)) {
    return normalizeDecodedPng(decodePng(image.bytes))
  }

  const fromTexture = pixelsFromTexture(texture, image.width, image.height)
  if (fromTexture !== null) {
    return fromTexture
  }

  if (image.bytes !== undefined) {
    const decoded = await pixelsFromEncodedImage(
      image.bytes,
      image.mimeType,
      image.width,
      image.height,
    )
    if (decoded !== null) {
      return decoded
    }
  }

  throw new Error(
    `image "${image.name}" could not be decoded without a browser canvas`,
  )
}

function importedSource(
  image: GltfSourceImageMetadata,
): ImportedImageMetadata {
  return {
    name: image.name,
    uri: image.uri,
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    wrap: 'clamp',
  }
}

function materialFactor(
  appearance: GltfFaceAppearance,
): readonly [number, number, number, number] {
  return appearance.sourceMaterial?.baseColorFactor ?? WHITE_FACTOR
}

function textureIdFor(index: number): string {
  return `texture-${index}`
}

/**
 * Resolve the normal binding declared by one appearance's source material
 * (7t3.7). Metadata-driven: the intake embeds the resolved normal image
 * on the material record, so no scene-level image list is needed here.
 */
function resolveNormalBinding(
  appearance: GltfFaceAppearance,
  hasUvs: boolean,
): ResolvedNormalBinding {
  const material = appearance.sourceMaterial
  const declared =
    material !== null &&
    (material.normalTextureIndex != null ||
      material.normalImageIndex != null ||
      material.normalImage != null ||
      material.textureSlots.includes('normal'))
  if (!declared || material === null) {
    return {
      declared: false,
      classification: { supported: false, reason: '' },
    }
  }
  const classification = classifyImportedNormalBinding({
    materialName:
      material.name ??
      `Material ${appearance.sourceMaterialIndex ?? ''}`.trim(),
    unlit: material.unlit === true,
    hasUvs,
    normalImage: material.normalImage ?? null,
    baseImage: appearance.sourceImage,
    normalTexCoord: material.normalTexCoord,
    baseTexCoord: material.baseColorTexCoord,
    normalHasTextureTransform: material.normalHasTextureTransform === true,
    baseHasTextureTransform:
      material.baseColorHasTextureTransform === true,
    scaleResolution:
      material.normalScaleInvalid === true
        ? { ...resolveGltfNormalScale(material.normalScale), invalid: true }
        : resolveGltfNormalScale(material.normalScale),
    scaleClampedAtIntake: material.normalScaleClamped === true,
  })
  return { declared: true, classification }
}

function jointKeyFor(
  appearance: GltfFaceAppearance,
  binding: ResolvedNormalBinding,
): string {
  const supported =
    binding.declared && binding.classification.supported
      ? binding.classification
      : null
  return jointTextureBindingKey({
    baseImageIndex: appearance.sourceImage?.index ?? null,
    normalImageIndex: supported?.image.index ?? null,
    strength: supported?.strength ?? null,
  })
}

/**
 * Turn the appearance descriptors from `convertGltfScene` into editable faces
 * and texture records. Returns a failure result rather than throwing so the
 * caller can report the complete set of import problems.
 */
export async function importGltfMaterials(
  scene: ConvertedGltfScene,
  options: GltfMaterialImportOptions,
): Promise<GltfMaterialImportResult> {
  const prefix = options.idPrefix.trim()
  if (prefix.length === 0) {
    return {
      ok: false,
      errors: [
        issue('invalid-file-name', 'An import id prefix is required.'),
      ],
    }
  }

  const warnings: GltfImportWarning[] = [...scene.warnings]
  const errors: GltfImportIssue[] = []
  const appearanceByFace = new Map<string, GltfFaceAppearance>()
  const bindingByFace = new Map<string, ResolvedNormalBinding>()
  const requests = new Map<string, ImageRequest>()
  const requestOrder: string[] = []

  for (const appearance of scene.appearances) {
    appearanceByFace.set(appearance.faceId, appearance)

    // 7t3.7: resolve base + normal jointly per appearance. Unsupported
    // normal bindings warn once (deduped) and never block the base page.
    const binding = resolveNormalBinding(appearance, appearance.uvs !== null)
    bindingByFace.set(appearance.faceId, binding)
    const materialPath =
      appearance.sourceMaterialIndex === null
        ? undefined
        : `materials[${appearance.sourceMaterialIndex}]`
    if (binding.declared && !binding.classification.supported) {
      addWarning(warnings, {
        code: 'simplified-material',
        message: binding.classification.reason,
        path: materialPath,
      })
    } else if (
      binding.declared &&
      binding.classification.supported &&
      binding.classification.scaleWarning !== null
    ) {
      addWarning(warnings, {
        code: 'simplified-material',
        message: binding.classification.scaleWarning,
        path: materialPath,
      })
    }

    const supportedNormal =
      binding.declared && binding.classification.supported
        ? binding.classification
        : null

    if (appearance.uvs === null) {
      if (appearance.sourceImage !== null) {
        addWarning(warnings, {
          code: 'simplified-material',
          message: `Material "${appearance.sourceMaterial?.name ?? appearance.sourceMaterialIndex ?? appearance.partId}" uses an image without UVs; the face keeps its solid base colour.`,
          path: materialPath,
        })
      }
      continue
    }

    if (appearance.sourceImage === null && supportedNormal === null) {
      continue
    }

    // M3 + 7t3.7: one pristine texture record per joint (base, normal,
    // strength) binding, shared across tints; tints ride records/faces
    // as mapTint instead. Shared colour with divergent normals splits
    // into distinct pages here.
    const key = jointKeyFor(appearance, binding)
    if (!requests.has(key)) {
      requests.set(key, {
        key,
        baseImage: appearance.sourceImage,
        normal:
          supportedNormal === null
            ? null
            : {
                image: supportedNormal.image as GltfSourceImageMetadata,
                strength: supportedNormal.strength,
              },
        texture: appearance.texture,
        tint: materialFactor(appearance),
        materialName:
          appearance.sourceMaterial?.name ??
          `Material ${appearance.sourceMaterialIndex ?? ''}`.trim(),
        ownerPartId: appearance.partId,
        tintBaked: false,
      })
      requestOrder.push(key)
    }
  }

  const textures: TextureRecord[] = []
  const textureByRequest = new Map<string, TextureRecord>()
  let tintBakedTextureCount = 0
  let normalTextureCount = 0
  let normalOnlyTextureCount = 0

  for (const key of requestOrder) {
    const request = requests.get(key)!
    // Page dimensions come from the base image, or from the normal image
    // for a normal-only material (neutral page at the normal's size).
    const pageImage = request.baseImage ?? request.normal?.image
    if (pageImage === undefined) {
      continue
    }
    const expectedLength = pageImage.width * pageImage.height * 4

    let decoded: DecodedImagePixels
    if (request.baseImage !== null) {
      try {
        const supplied =
          options.readImage === undefined
            ? await defaultPixelsFor(request.baseImage, request.texture)
            : await imageResult(
                options.readImage(request.baseImage, request.texture),
                request.baseImage,
              )
        decoded = supplied
      } catch (error) {
        errors.push(
          issue(
            'invalid-resource',
            `Could not read imported image "${request.baseImage.name}": ${describeError(error)}`,
            request.baseImage.uri ?? request.baseImage.name,
          ),
        )
        continue
      }

      if (
        decoded.width !== request.baseImage.width ||
        decoded.height !== request.baseImage.height
      ) {
        errors.push(
          issue(
            'invalid-resource',
            `Imported image "${request.baseImage.name}" decoded to ${decoded.width}x${decoded.height}; the manifest declares ${request.baseImage.width}x${request.baseImage.height}.`,
            request.baseImage.uri ?? request.baseImage.name,
          ),
        )
        continue
      }

      if (decoded.pixels.length !== expectedLength) {
        errors.push(
          issue(
            'invalid-resource',
            `Imported image "${request.baseImage.name}" produced ${decoded.pixels.length} RGBA bytes; expected ${expectedLength} for ${request.baseImage.width}x${request.baseImage.height}.`,
            request.baseImage.uri ?? request.baseImage.name,
          ),
        )
        continue
      }
    } else {
      decoded = {
        width: pageImage.width,
        height: pageImage.height,
        pixels: neutralNormalOnlyColorPixels(pageImage.width, pageImage.height),
      }
    }

    const pixels = decoded.pixels.slice()

    // Retained normal layer: validated again against the page size so a
    // corrupt/mismatched source can never publish a partial record.
    let normalMap: TextureRecord['normalMap']
    if (request.normal !== null) {
      try {
        normalMap = buildImportedNormalMap(request.normal.image, pageImage, request.normal.strength)
      } catch (error) {
        errors.push(
          issue(
            'invalid-resource',
            `Could not retain normal image "${request.normal.image.name}": ${describeError(error)}`,
            request.normal.image.uri ?? request.normal.image.name,
          ),
        )
        continue
      }
      normalTextureCount += 1
      if (request.baseImage === null) {
        normalOnlyTextureCount += 1
      }
    }

    const id = `${prefix}-${textureIdFor(textures.length + 1)}`
    const record: TextureRecord = {
      id,
      ownerPartId: request.ownerPartId,
      width: pageImage.width,
      height: pageImage.height,
      pixels,
      kind: 'imported',
      source: importedSource(pageImage),
      ...(normalMap !== undefined ? { normalMap } : {}),
    }
    textures.push(record)
    textureByRequest.set(key, record)
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const stats: GltfMaterialImportStats = {
    solidFaceCount: 0,
    mappedFaceCount: 0,
    textureCount: textures.length,
    tintBakedTextureCount,
    reusedImageFaceCount: 0,
    normalTextureCount,
    normalOnlyTextureCount,
  }

  const usedRequests = new Set<string>()

  // B2: one editable record per used source material index with a
  // nonblank name (verbatim), coloured with the same linear-factor ->
  // sRGB-bytes conversion anonymous solid faces use.
  const materialRecordByIndex = new Map<number, MaterialRecord>()
  for (const appearance of scene.appearances) {
    const sourceIndex = appearance.sourceMaterialIndex
    const sourceMaterial = appearance.sourceMaterial
    if (
      sourceIndex === null ||
      sourceMaterial === null ||
      sourceMaterial.authoredName === null ||
      sourceMaterial.authoredName.trim() === '' ||
      materialRecordByIndex.has(sourceIndex)
    ) {
      continue
    }
    materialRecordByIndex.set(sourceIndex, {
      id: `${prefix}-material-${sourceIndex}`,
      name: sourceMaterial.authoredName,
      color: linearFactorToRgba(materialFactor(appearance)),
      // M03: physical factors verbatim (clamped), omitted only at the
      // editor's matte defaults (metallic 0 / roughness 1) so legacy
      // records stay lean; glTF defaults (1, 1) store metallic 1.
      ...(() => {
        const metallic = Math.min(1, Math.max(0, sourceMaterial.metallicFactor))
        return metallic !== 0 ? { metallic } : {}
      })(),
      ...(() => {
        const roughness = Math.min(1, Math.max(0, sourceMaterial.roughnessFactor))
        return roughness !== 1 ? { roughness } : {}
      })(),
      ...(sourceMaterial.unlit === true ? { unlit: true } : {}),
      ...(sourceMaterial.emissiveFactor != null &&
      !(sourceMaterial.emissiveFactor[0] === 0 && sourceMaterial.emissiveFactor[1] === 0 && sourceMaterial.emissiveFactor[2] === 0)
        ? { emissive: [...sourceMaterial.emissiveFactor] as [number, number, number] }
        : {}),
      // M06 inverse: extension strength folds back onto the record when
      // non-unit; unlit records never carry it (M05 combo preserved).
      ...(() => {
        const strength = Math.min(
          32,
          Math.max(0, sourceMaterial.emissiveStrength ?? 1),
        )
        return sourceMaterial.unlit !== true && strength !== 1
          ? { emissiveStrength: strength }
          : {}
      })(),
      // M04 inverse: glTF doubleSided true stores on the record; explicit
      // false is indistinguishable from absent in glTF and stays absent
      // (legacy front-only), matching the editor's omission semantics.
      ...(sourceMaterial.doubleSided === true ? { doubleSided: true } : {}),
      // M3: linear factor verbatim (no sRGB conversion), omitted at identity.
      ...(() => {
        const f = materialFactor(appearance)
        return f[0] !== 1 || f[1] !== 1 || f[2] !== 1
          ? { mapTint: [f[0], f[1], f[2]] as [number, number, number] }
          : {}
      })(),
      // M4: explicit mode verbatim; cutoff only stored for MASK.
      ...(sourceMaterial.alphaModeExplicit === true
        ? {
            alphaMode: sourceMaterial.alphaMode,
            ...(sourceMaterial.alphaMode === 'MASK' &&
            sourceMaterial.alphaCutoffExplicit === true
              ? { alphaCutoff: sourceMaterial.alphaCutoff }
              : {}),
          }
        : {}),
    })
  }
  const materialIdFor = (appearance: GltfFaceAppearance): string | undefined =>
    appearance.sourceMaterialIndex === null
      ? undefined
      : materialRecordByIndex.get(appearance.sourceMaterialIndex)?.id

  const parts: PartRecord[] = scene.parts.map((part) => {
    const faces = part.mesh.faces.map((face) => {
      const appearance = appearanceByFace.get(face.id)
      if (appearance === undefined) {
        return face
      }

      const factor = materialFactor(appearance)
      const binding = bindingByFace.get(face.id) ?? {
        declared: false,
        classification: { supported: false as const, reason: '' },
      }
      const key = jointKeyFor(appearance, binding)
      const texture = textureByRequest.get(key)

      const boundMaterialId = materialIdFor(appearance)
      const bindingFields = {
        ...(boundMaterialId !== undefined ? { materialId: boundMaterialId } : {}),
        // M1 dual carrier: anonymous unlit faces carry the flag on the face;
        // bound faces ride the record instead.
        ...(boundMaterialId === undefined && appearance.sourceMaterial?.unlit === true
          ? { unlit: true as const }
          : {}),
        // M4 dual carrier: anonymous explicit alpha rides the face.
        ...(boundMaterialId === undefined &&
        appearance.sourceMaterial?.alphaModeExplicit === true
          ? {
              alphaMode: appearance.sourceMaterial.alphaMode,
              ...(appearance.sourceMaterial.alphaMode === 'MASK' &&
              appearance.sourceMaterial.alphaCutoffExplicit === true
                ? { alphaCutoff: appearance.sourceMaterial.alphaCutoff }
                : {}),
            }
          : {}),
        // M2 dual carrier: anonymous emissive rides the face (non-black only).
        ...(boundMaterialId === undefined &&
        appearance.sourceMaterial?.emissiveFactor != null &&
        !(
          appearance.sourceMaterial.emissiveFactor[0] === 0 &&
          appearance.sourceMaterial.emissiveFactor[1] === 0 &&
          appearance.sourceMaterial.emissiveFactor[2] === 0
        )
          ? {
              emissive: [
                ...appearance.sourceMaterial.emissiveFactor,
              ] as [number, number, number],
            }
          : {}),
        ...(appearance.sourceMaterial?.doubleSided === true || face.twoSided === true
          ? { twoSided: true as const }
          : {}),
        ...(face.smoothShading === true ? { smoothShading: true as const } : {}),
      }

      if (texture === undefined || appearance.uvs === null) {
        stats.solidFaceCount += 1
        return {
          id: face.id,
          vertexIds: [...face.vertexIds],
          baseColor: linearFactorToRgba(factor),
          textureId: null,
          slot: null,
          uvs: null,
          ...bindingFields,
        }
      }

      stats.mappedFaceCount += 1
      if (usedRequests.has(key)) {
        stats.reusedImageFaceCount += 1
      }
      usedRequests.add(key)

      return {
        id: face.id,
        vertexIds: [...face.vertexIds],
        // RGB stays white (tint rides mapTint); alpha carries the factor alpha.
        baseColor: [255, 255, 255, clampByte(factor[3] * 255)] as Rgba,
        textureId: texture.id,
        slot: 0,
        uvs: copyUvs(appearance.uvs),
        ...bindingFields,
        // M3 dual carrier: anonymous tint rides the mapped face.
        ...(boundMaterialId === undefined &&
        (factor[0] !== 1 || factor[1] !== 1 || factor[2] !== 1)
          ? { mapTint: [factor[0], factor[1], factor[2]] as [number, number, number] }
          : {}),
      }
    })

    return {
      ...part,
      mesh: {
        vertices: part.mesh.vertices.map((vertex) => ({
          id: vertex.id,
          position: { ...vertex.position },
        })),
        faces,
      },
    }
  })

  return {
    ok: true,
    parts,
    textures,
    materials: [...materialRecordByIndex.values()],
    warnings,
    stats,
  }
}

async function imageResult(
  value: Uint8Array | Promise<Uint8Array>,
  image: GltfSourceImageMetadata,
): Promise<DecodedImagePixels> {
  const pixels = await value
  return {
    width: image.width,
    height: image.height,
    pixels,
  }
}
