/**
 * Face inset plus paint preservation as one document edit.
 *
 * `insetFace` shrinks the selected face and adds one border quad per outer
 * edge, but it leaves those new quads solid. This wrapper keeps the painted
 * appearance intact for the auto-mapped affine case produced by the shared
 * atlas allocator:
 *
 * - The centre keeps its original texture, slot and corner order. Its UVs are
 *   cropped around the UV centroid by the same factor as its geometry, so the
 *   smaller centre samples the matching inner region of the original mapping.
 * - Each border quad receives its own freshly allocated slot. The source
 *   region under that quad is sampled from the original mapping with
 *   nearest-neighbour sampling.
 *
 * Existing atlas pixels are never rewritten, and the geometry, UVs and pixel
 * buffers form one immutable document so a single Undo restores all of them.
 * Unmapped source faces are remapped through normal allocation. Legacy
 * per-part pages and a full project atlas are rejected before any replacement
 * document is built.
 */

import {
  PAINT_SLOT_SIZE,
  allocateUv,
  paintSlotLocation,
  projectAtlasPageIndex,
  projectAtlasPages,
  type AllocateUvResult,
  type PaintRegionAllocation,
} from '../paint/allocateUv'
import { paintPageCapacity } from '../paint/textureSize'
import type {
  Face,
  MappedFace,
  PartRecord,
  ProjectDocument,
  TextureRecord,
  Uv,
} from './document'
import { INSET_FACE_SCALE, insetFace, type InsetFaceResult } from './insetFace'
import type { DocumentEdit } from './session'

/** Tolerance for UV corners that sit exactly on a slot edge. */
const SLOT_BOUNDS_EPSILON = 1e-6

/** Tolerance for barycentric coverage at triangle edges. */
const COVERAGE_EPSILON = 1e-9

/** Result of an inset that keeps the face immediately paintable. */
export interface InsetFaceWithPaintResult extends InsetFaceResult {
  /** Stable centre face id, forwarded unchanged to the Shape action. */
  centerFaceId: string
}

interface SupportedMapping {
  texture: TextureRecord
  /** Original UV loop, parallel to the outer face corners. */
  uvs: readonly Uv[]
}

interface PixelPoint {
  x: number
  y: number
}

function findFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
): Face {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot inset a face on unknown part "${partId}"`)
  }

  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`Cannot inset unknown face "${faceId}" on part "${partId}"`)
  }

  return face
}

/**
 * Validate that a mapped face uses the shared atlas auto-mapping the wrapper
 * can crop safely. Legacy per-part pages and slots outside the face's atlas
 * page are rejected with an actionable message.
 */
function resolveSupportedMapping(
  document: ProjectDocument,
  face: MappedFace,
): SupportedMapping {
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    throw new Error(
      `Cannot inset painted face "${face.id}": texture "${face.textureId}" is missing`,
    )
  }

  const pageIndex = projectAtlasPageIndex(texture)
  if (pageIndex === null) {
    throw new Error(
      `Cannot inset painted face "${face.id}": unsupported legacy texture mapping "${texture.id}"; Inset preserves paint only for shared project-atlas faces`,
    )
  }

  const location = paintSlotLocation(
    face.slot,
    texture.width,
    texture.height,
  )
  if (location.pageIndex !== pageIndex) {
    throw new Error(
      `Cannot inset painted face "${face.id}": slot ${face.slot} does not belong to atlas page "${texture.id}"`,
    )
  }

  const left = location.x
  const top = location.y
  const right = left + PAINT_SLOT_SIZE
  const bottom = top + PAINT_SLOT_SIZE

  for (const uv of face.uvs) {
    const x = uv.u * texture.width
    const y = uv.v * texture.height
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < left - SLOT_BOUNDS_EPSILON ||
      x > right + SLOT_BOUNDS_EPSILON ||
      y < top - SLOT_BOUNDS_EPSILON ||
      y > bottom + SLOT_BOUNDS_EPSILON
    ) {
      throw new Error(
        `Cannot inset painted face "${face.id}": its UVs leave atlas slot ${face.slot}; Inset preserves paint only for in-bounds auto-mapped faces`,
      )
    }
  }

  return { texture, uvs: face.uvs }
}

/** Crop the centre UVs by the same factor as the inset geometry. */
function cropAffineUvs(uvs: readonly Uv[]): Uv[] {
  let centerU = 0
  let centerV = 0
  for (const uv of uvs) {
    centerU += uv.u / uvs.length
    centerV += uv.v / uvs.length
  }

  return uvs.map((uv) => ({
    u: centerU + (uv.u - centerU) * INSET_FACE_SCALE,
    v: centerV + (uv.v - centerV) * INSET_FACE_SCALE,
  }))
}

/** Replace the mapped centre face's UV loop while keeping its slot identity. */
function withCenterUvs(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  uvs: readonly Uv[],
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part): PartRecord => {
      if (part.id !== partId) {
        return part
      }

      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => {
            if (face.id !== faceId || face.textureId === null) {
              return face
            }
            return { ...face, uvs: [...uvs] }
          }),
        },
      }
    }),
  }
}

/** Count unoccupied slots across the existing shared atlas pages. */
function freeAtlasSlots(document: ProjectDocument): number {
  let free = 0

  for (const texture of projectAtlasPages(document)) {
    const capacity = paintPageCapacity(texture.width, texture.height)
    const occupied = new Set<number>()
    for (const part of document.parts) {
      for (const face of part.mesh.faces) {
        if (face.textureId === texture.id) {
          occupied.add(face.slot % capacity)
        }
      }
    }
    free += capacity - occupied.size
  }

  return free
}

/**
 * Reject a full atlas instead of silently appending an overflow page. A
 * project with no atlas yet is allowed to create its first page.
 */
function requireAtlasCapacity(
  document: ProjectDocument,
  required: number,
  faceId: string,
): void {
  const pages = projectAtlasPages(document)
  if (pages.length === 0) {
    return
  }

  const free = freeAtlasSlots(document)
  if (free < required) {
    throw new Error(
      `Cannot inset painted face "${faceId}": the project atlas is full (${required} free slot(s) needed, ${free} available)`,
    )
  }
}

function barycentric(
  point: PixelPoint,
  a: PixelPoint,
  b: PixelPoint,
  c: PixelPoint,
): [number, number, number] | null {
  const denominator =
    (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y)
  if (Math.abs(denominator) <= COVERAGE_EPSILON) {
    return null
  }

  const weightA =
    ((b.y - c.y) * (point.x - c.x) + (c.x - b.x) * (point.y - c.y)) /
    denominator
  const weightB =
    ((c.y - a.y) * (point.x - c.x) + (a.x - c.x) * (point.y - c.y)) /
    denominator
  const weightC = 1 - weightA - weightB

  if (
    weightA < -COVERAGE_EPSILON ||
    weightB < -COVERAGE_EPSILON ||
    weightC < -COVERAGE_EPSILON
  ) {
    return null
  }

  return [weightA, weightB, weightC]
}

function toPixelPoints(
  uvs: readonly Uv[],
  width: number,
  height: number,
): PixelPoint[] {
  return uvs.map((uv) => ({ x: uv.u * width, y: uv.v * height }))
}

/**
 * Nearest-neighbour sample the source UV region into one freshly allocated
 * border slot. Pixels outside the destination loop keep the allocator's
 * base-colour fill.
 */
function sampleBorderSlot(
  source: TextureRecord,
  sourceUvs: readonly Uv[],
  target: TextureRecord,
  targetUvs: readonly Uv[],
  allocation: PaintRegionAllocation,
  pixels: Uint8Array,
): void {
  const sourcePoints = toPixelPoints(sourceUvs, source.width, source.height)
  const targetPoints = toPixelPoints(targetUvs, target.width, target.height)
  const cornerCount = targetPoints.length

  for (let offsetY = 0; offsetY < PAINT_SLOT_SIZE; offsetY += 1) {
    for (let offsetX = 0; offsetX < PAINT_SLOT_SIZE; offsetX += 1) {
      const x = allocation.x + offsetX
      const y = allocation.y + offsetY
      const point = { x: x + 0.5, y: y + 0.5 }
      let sourcePixel: PixelPoint | null = null

      // The border loop is convex, so a triangle fan covers it exactly.
      for (let index = 1; index < cornerCount - 1; index += 1) {
        const weights = barycentric(
          point,
          targetPoints[0],
          targetPoints[index],
          targetPoints[index + 1],
        )
        if (weights === null) {
          continue
        }

        sourcePixel = {
          x:
            sourcePoints[0].x * weights[0] +
            sourcePoints[index].x * weights[1] +
            sourcePoints[index + 1].x * weights[2],
          y:
            sourcePoints[0].y * weights[0] +
            sourcePoints[index].y * weights[1] +
            sourcePoints[index + 1].y * weights[2],
        }
        break
      }

      if (sourcePixel === null) {
        continue
      }

      const sourceX = Math.min(
        source.width - 1,
        Math.max(0, Math.floor(sourcePixel.x)),
      )
      const sourceY = Math.min(
        source.height - 1,
        Math.max(0, Math.floor(sourcePixel.y)),
      )
      const sourceOffset = (sourceY * source.width + sourceX) * 4
      const targetOffset = (y * target.width + x) * 4
      pixels[targetOffset] = source.pixels[sourceOffset]
      pixels[targetOffset + 1] = source.pixels[sourceOffset + 1]
      pixels[targetOffset + 2] = source.pixels[sourceOffset + 2]
      pixels[targetOffset + 3] = source.pixels[sourceOffset + 3]
    }
  }
}

/** Sample every allocated border slot from the original face's mapping. */
function withBorderPaint(
  document: ProjectDocument,
  allocated: AllocateUvResult,
  source: TextureRecord,
  sourceUvs: readonly Uv[],
  croppedUvs: readonly Uv[],
  borderFaceIds: readonly string[],
): ProjectDocument {
  const allocationByFace = new Map(
    allocated.allocations.map((allocation) => [allocation.faceId, allocation]),
  )
  const textureById = new Map(
    document.textures.map((texture) => [texture.id, texture]),
  )
  const pixelsByTexture = new Map<string, Uint8Array>()
  const cornerCount = sourceUvs.length

  borderFaceIds.forEach((faceId, index) => {
    const allocation = allocationByFace.get(faceId)
    if (allocation === undefined) {
      throw new Error(
        `Cannot inset painted face: border "${faceId}" received no paint slot`,
      )
    }

    const target = textureById.get(allocation.textureId)
    if (target === undefined) {
      throw new Error(
        `Cannot inset painted face: paint texture "${allocation.textureId}" is missing`,
      )
    }

    const next = (index + 1) % cornerCount
    const borderSourceUvs: Uv[] = [
      sourceUvs[index],
      sourceUvs[next],
      croppedUvs[next],
      croppedUvs[index],
    ]

    let pixels = pixelsByTexture.get(target.id)
    if (pixels === undefined) {
      pixels = target.pixels.slice()
      pixelsByTexture.set(target.id, pixels)
    }

    sampleBorderSlot(
      source,
      borderSourceUvs,
      target,
      allocation.uvs,
      allocation,
      pixels,
    )
  })

  if (pixelsByTexture.size === 0) {
    return document
  }

  return {
    ...document,
    textures: document.textures.map((texture) => {
      const pixels = pixelsByTexture.get(texture.id)
      return pixels === undefined ? texture : { ...texture, pixels }
    }),
  }
}

function isMapped(face: Face): face is MappedFace {
  return face.textureId !== null && face.slot !== null && face.uvs !== null
}

/**
 * Inset one face and keep its paint immediately usable as a single document
 * edit. The returned centre keeps the requested face id for Shape routing.
 */
export function insetFaceWithPaint(
  document: ProjectDocument,
  partId: string,
  faceId: string,
): InsetFaceWithPaintResult {
  const original = findFace(document, partId, faceId)
  const inset = insetFace(document, partId, faceId)

  if (!isMapped(original)) {
    requireAtlasCapacity(
      document,
      1 + inset.borderFaceIds.length,
      faceId,
    )

    let allocated: AllocateUvResult
    try {
      allocated = allocateUv(inset.document, partId, [
        faceId,
        ...inset.borderFaceIds,
      ])
    } catch (error) {
      throw new Error(
        `Cannot inset face "${faceId}": ${error instanceof Error ? error.message : 'paint allocation failed'}`,
      )
    }

    return {
      ...inset,
      document: allocated.document,
      centerFaceId: faceId,
    }
  }

  const mapping = resolveSupportedMapping(document, original)
  const croppedUvs = cropAffineUvs(mapping.uvs)
  const centered = withCenterUvs(inset.document, partId, faceId, croppedUvs)

  requireAtlasCapacity(document, inset.borderFaceIds.length, faceId)

  let allocated: AllocateUvResult
  try {
    allocated = allocateUv(centered, partId, inset.borderFaceIds)
  } catch (error) {
    throw new Error(
      `Cannot inset painted face "${faceId}": ${error instanceof Error ? error.message : 'paint allocation failed'}`,
    )
  }

  return {
    ...inset,
    document: withBorderPaint(
      allocated.document,
      allocated,
      mapping.texture,
      mapping.uvs,
      croppedUvs,
      inset.borderFaceIds,
    ),
    centerFaceId: faceId,
  }
}

/** Session-compatible edit for {@link insetFaceWithPaint}. */
export function insetFaceWithPaintEdit(
  partId: string,
  faceId: string,
): DocumentEdit {
  return (document) => insetFaceWithPaint(document, partId, faceId).document
}
