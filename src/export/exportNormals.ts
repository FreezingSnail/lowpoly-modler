/**
 * Export-side normal resolution + tangent basis (7t3.6).
 *
 * Resolves one paint page's optional relief layer exactly once per export
 * build: imported PNG bytes pass through verbatim (alpha disregarded,
 * canonical OpenGL tangent space), height sources derive through the
 * island-aware {@link resolveHeightNormalsForDocument} field. Strength is
 * never baked into pixels here — it rides the glTF
 * `normalTextureInfo.scale` (THREE `normalScale`) exactly once.
 *
 * Tangents are the per-triangle UV-gradient basis over the exported
 * (document image-space) UVs: the same derivative basis the viewport
 * shader reconstructs per pixel, materialized as an explicit glTF
 * `TANGENT` attribute with handedness in `w` (sign of the raw bitangent
 * against `cross(normal, tangent)`), so mirrored UV islands keep their
 * orientation in external renderers. Degenerate UV triangles fall back to
 * an arbitrary unit tangent perpendicular to the corner normal.
 */

import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  effectiveTextureNormalMap,
  type ProjectDocument,
  type TextureNormalMap,
  type TextureRecord,
} from '../editor/document'
import type { DerivedMaterialInfo } from '../viewport/meshGeometry'
import { decodeNormalMapPng } from '../paint/normalMap'
import {
  heightPixelsOf,
  resolveHeightNormalsForDocument,
} from '../paint/heightMap'

/** Lightweight binding descriptor for one page's exportable normal layer. */
export interface ExportNormalDescriptor {
  textureId: string
  kind: TextureNormalMap['kind']
  /** Finite strength in (0, 4]; emitted once as glTF scale. */
  strength: number
  width: number
  height: number
}

/** Fully resolved tangent-space RGBA field for one page (top row first). */
export interface ResolvedExportNormal extends ExportNormalDescriptor {
  /** RGBA bytes; alpha is forced opaque (glTF alpha does not contribute). */
  pixels: Uint8Array
}

/**
 * Descriptor for one texture record, or null when the layer is absent,
 * disabled, zero-strength, or its source bytes no longer decode/validate
 * (corrupt data falls back to the flat path instead of failing export).
 */
export function exportNormalDescriptorForTexture(
  texture: TextureRecord | undefined,
): ExportNormalDescriptor | null {
  if (texture === undefined) {
    return null
  }
  const layer = effectiveTextureNormalMap(texture)
  if (layer === null) {
    return null
  }
  if (layer.kind === 'png') {
    try {
      decodeNormalMapPng(layer.sourceBytes, texture)
    } catch {
      return null
    }
  } else if (heightPixelsOf(texture) === null) {
    return null
  }
  return {
    textureId: texture.id,
    kind: layer.kind,
    strength: layer.strength,
    width: layer.width,
    height: layer.height,
  }
}

/** Material-key segment for a normal binding (`normal:none` when flat). */
export function exportNormalBindingKey(
  descriptor: ExportNormalDescriptor | null,
): string {
  return descriptor === null
    ? 'normal:none'
    : `normal:${descriptor.textureId}@${descriptor.strength}`
}

/**
 * Resolve the tangent-space RGBA field of one page: PNG pixels verbatim for
 * imported sources, the island-aware derived field for height sources.
 * Null exactly when {@link exportNormalDescriptorForTexture} is null.
 */
export function resolveExportNormal(
  document: ProjectDocument,
  texture: TextureRecord,
): ResolvedExportNormal | null {
  const descriptor = exportNormalDescriptorForTexture(texture)
  if (descriptor === null) {
    return null
  }
  const layer = effectiveTextureNormalMap(texture)!
  let pixels: Uint8Array | null
  if (layer.kind === 'png') {
    pixels = decodeNormalMapPng(layer.sourceBytes, texture).pixels
  } else {
    pixels = resolveHeightNormalsForDocument(document, texture.id)
  }
  return pixels === null ? null : { ...descriptor, pixels }
}

/** Encode a resolved field as a canonical 8-bit RGB PNG (alpha dropped). */
export function encodeExportNormalPng(resolved: ResolvedExportNormal): Uint8Array {
  const expected = resolved.width * resolved.height * 4
  if (resolved.pixels.length !== expected) {
    throw new Error(
      `Normal PNG encode rejected: expected ${expected} RGBA bytes for ${resolved.width}x${resolved.height}, received ${resolved.pixels.length}.`,
    )
  }
  const data = new Uint8Array(resolved.width * resolved.height * 3)
  for (let s = 0, t = 0; t < data.length; ) {
    data[t++] = resolved.pixels[s++]!
    data[t++] = resolved.pixels[s++]!
    data[t++] = resolved.pixels[s++]!
    s += 1 // skip alpha
  }
  return encodePng({
    width: resolved.width,
    height: resolved.height,
    data,
    channels: 3,
    depth: 8,
  })
}

/** Linear (never sRGB) DataTexture for one resolved normal field. */
export function createExportNormalTexture(
  resolved: ResolvedExportNormal,
): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    resolved.pixels,
    resolved.width,
    resolved.height,
    THREE.RGBAFormat,
  )
  texture.name = `${resolved.textureId}:normal`
  texture.colorSpace = THREE.NoColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  // Pixels are top-row-first and exported UVs are image-space: no flip.
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

/**
 * Per-build normal resolver: descriptors and resolved fields are memoized
 * per paint page (one derivation per page per build, shared by every part
 * and material referencing it), and THREE textures are created lazily once
 * per page so the exporter emits one image/texture per resolved source.
 */
export interface ExportNormalResolver {
  descriptorForTexture(textureId: string): ExportNormalDescriptor | null
  descriptorForInfo(info: DerivedMaterialInfo): ExportNormalDescriptor | null
  bindingKeyForInfo(info: DerivedMaterialInfo): string
  resolve(textureId: string): ResolvedExportNormal | null
  textureFor(textureId: string): THREE.Texture | null
  readonly textures: readonly THREE.DataTexture[]
  dispose(): void
}

export function createExportNormalResolver(
  document: ProjectDocument,
): ExportNormalResolver {
  const texturesById = new Map(document.textures.map((t) => [t.id, t]))
  const descriptors = new Map<string, ExportNormalDescriptor | null>()
  const resolved = new Map<string, ResolvedExportNormal | null>()
  const threeTextures = new Map<string, THREE.DataTexture>()
  let disposed = false

  const descriptorForTexture = (
    textureId: string,
  ): ExportNormalDescriptor | null => {
    let descriptor = descriptors.get(textureId)
    if (descriptor === undefined && !descriptors.has(textureId)) {
      descriptor = exportNormalDescriptorForTexture(texturesById.get(textureId))
      descriptors.set(textureId, descriptor)
    }
    return descriptor ?? null
  }
  const descriptorForInfo = (
    info: DerivedMaterialInfo,
  ): ExportNormalDescriptor | null => {
    // Unlit and untextured surfaces never bind a normal map.
    if (info.unlit || info.textureId === null) {
      return null
    }
    return descriptorForTexture(info.textureId)
  }
  const resolve = (textureId: string): ResolvedExportNormal | null => {
    if (!resolved.has(textureId)) {
      const texture = texturesById.get(textureId)
      resolved.set(
        textureId,
        texture === undefined ? null : resolveExportNormal(document, texture),
      )
    }
    return resolved.get(textureId) ?? null
  }

  return {
    descriptorForTexture,
    descriptorForInfo,
    bindingKeyForInfo: (info) =>
      exportNormalBindingKey(descriptorForInfo(info)),
    resolve,
    textureFor: (textureId) => {
      const existing = threeTextures.get(textureId)
      if (existing !== undefined) {
        return existing
      }
      const field = resolve(textureId)
      if (field === null) {
        return null
      }
      const texture = createExportNormalTexture(field)
      threeTextures.set(textureId, texture)
      return texture
    },
    get textures(): readonly THREE.DataTexture[] {
      return [...threeTextures.values()]
    },
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      for (const texture of threeTextures.values()) {
        texture.dispose()
      }
      threeTextures.clear()
    },
  }
}

function fallbackTangent(
  nx: number,
  ny: number,
  nz: number,
  out: Float32Array,
  offset: number,
): void {
  // Axis least aligned with N, crossed into a perpendicular unit tangent.
  const ax = Math.abs(nx)
  const ay = Math.abs(ny)
  const az = Math.abs(nz)
  let ux = 0
  let uy = 0
  let uz = 0
  if (ax <= ay && ax <= az) ux = 1
  else if (ay <= az) uy = 1
  else uz = 1
  let tx = ny * uz - nz * uy
  let ty = nz * ux - nx * uz
  let tz = nx * uy - ny * ux
  const length = Math.hypot(tx, ty, tz)
  if (!(length > 1e-12)) {
    tx = 1
    ty = 0
    tz = 0
  } else {
    tx /= length
    ty /= length
    tz /= length
  }
  out[offset] = tx
  out[offset + 1] = ty
  out[offset + 2] = tz
  out[offset + 3] = 1
}

/**
 * Per-corner explicit tangents from non-indexed triangle soup: position,
 * (corner) normal and image-space UV arrays, `vertexCount` a multiple of
 * 3. Each triangle's tangent is its UV-u gradient orthogonalized against
 * each corner normal; `w` carries the bitangent handedness so mirrored UV
 * islands reconstruct the +v direction in glTF consumers.
 */
export function computeExportTangents(
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number>,
  vertexCount: number,
): Float32Array {
  const tangents = new Float32Array(vertexCount * 4)
  const triangles = Math.floor(vertexCount / 3)
  for (let triangle = 0; triangle < triangles; triangle += 1) {
    const base = triangle * 3
    const p0 = base * 3
    const e1x = positions[p0 + 3]! - positions[p0]!
    const e1y = positions[p0 + 4]! - positions[p0 + 1]!
    const e1z = positions[p0 + 5]! - positions[p0 + 2]!
    const e2x = positions[p0 + 6]! - positions[p0]!
    const e2y = positions[p0 + 7]! - positions[p0 + 1]!
    const e2z = positions[p0 + 8]! - positions[p0 + 2]!
    const u0 = uvs[base * 2]!
    const v0 = uvs[base * 2 + 1]!
    const du1 = uvs[base * 2 + 2]! - u0
    const dv1 = uvs[base * 2 + 3]! - v0
    const du2 = uvs[base * 2 + 4]! - u0
    const dv2 = uvs[base * 2 + 5]! - v0
    const det = du1 * dv2 - du2 * dv1
    const usable = Number.isFinite(det) && Math.abs(det) > 1e-12
    // Raw u-gradient (T) and v-gradient (B) of position.
    let rawTx = 0
    let rawTy = 0
    let rawTz = 0
    let rawBx = 0
    let rawBy = 0
    let rawBz = 0
    if (usable) {
      const inv = 1 / det
      rawTx = (e1x * dv2 - e2x * dv1) * inv
      rawTy = (e1y * dv2 - e2y * dv1) * inv
      rawTz = (e1z * dv2 - e2z * dv1) * inv
      rawBx = (e2x * du1 - e1x * du2) * inv
      rawBy = (e2y * du1 - e1y * du2) * inv
      rawBz = (e2z * du1 - e1z * du2) * inv
    }
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = base + corner
      const nOff = vertex * 3
      const nx = normals[nOff]!
      const ny = normals[nOff + 1]!
      const nz = normals[nOff + 2]!
      const out = vertex * 4
      if (!usable) {
        fallbackTangent(nx, ny, nz, tangents, out)
        continue
      }
      const dotNT = nx * rawTx + ny * rawTy + nz * rawTz
      let tx = rawTx - nx * dotNT
      let ty = rawTy - ny * dotNT
      let tz = rawTz - nz * dotNT
      const tLength = Math.hypot(tx, ty, tz)
      if (!(tLength > 1e-12)) {
        fallbackTangent(nx, ny, nz, tangents, out)
        continue
      }
      tx /= tLength
      ty /= tLength
      tz /= tLength
      // B = cross(N, T) * w must track the raw +v gradient.
      const cx = ny * tz - nz * ty
      const cy = nz * tx - nx * tz
      const cz = nx * ty - ny * tx
      const handedness = cx * rawBx + cy * rawBy + cz * rawBz
      tangents[out] = tx
      tangents[out + 1] = ty
      tangents[out + 2] = tz
      tangents[out + 3] = handedness < 0 ? -1 : 1
    }
  }
  // Any trailing vertices (defensive; soup counts are multiples of 3).
  for (let vertex = triangles * 3; vertex < vertexCount; vertex += 1) {
    const nOff = vertex * 3
    fallbackTangent(
      normals[nOff]!,
      normals[nOff + 1]!,
      normals[nOff + 2]!,
      tangents,
      vertex * 4,
    )
  }
  return tangents
}
