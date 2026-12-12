/**
 * Read-only UV-layout analysis shared by the `uv-layout` inspection
 * query and the Paint-mode sheet panel warnings: per-face
 * out-of-range / degenerate flags, texel density from world triangle
 * areas, and positive-area UV overlap pairs. Never mutates the
 * document and never reads texture pixels (only dimensions, face
 * references and UV loops of faces mapped into the target texture).
 *
 * Overlap search is bounded: at most {@link MAX_UV_OVERLAP_PAIR_CHECKS}
 * face pairs are examined in deterministic document order. When the
 * budget is exhausted the analysis reports `truncated: true` with
 * `pairsChecked` exact and `overlapPairCount` a lower bound; the
 * listed overlaps are capped at {@link MAX_UV_OVERLAP_LISTED} entries
 * (the cap alone does not set `truncated`).
 */

import * as THREE from 'three'
import {
  sheetLayoutDigest,
  type ProjectDocument,
  type TextureLayout,
  type Vec3,
} from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { createPartWorldMatrix } from '../scene/sceneMath'

/** Maximum face pairs examined by the overlap search. */
export const MAX_UV_OVERLAP_PAIR_CHECKS = 200_000

/** Maximum overlap pairs listed in one result. */
export const MAX_UV_OVERLAP_LISTED = 64

/** UV-area threshold (UV units²) above which a pair counts as overlapping. */
const OVERLAP_AREA_EPSILON = 1e-12

export interface UvLayoutFaceRow {
  partId: string
  faceId: string
  outOfRange: boolean
  degenerate: boolean
  /** sqrt(uvAreaPx / worldArea), or null when world area is zero. */
  texelsPerWorldUnit: number | null
}

export interface UvOverlapPair {
  faceA: { partId: string; faceId: string }
  faceB: { partId: string; faceId: string }
  /** Intersection area in texel² (UV area × width × height). */
  areaPx: number
}

export interface UvLayoutTotals {
  faceCount: number
  outOfRangeCount: number
  degenerateCount: number
  /** Pairs found within the checked budget (lower bound when truncated). */
  overlapPairCount: number
  /** Exact number of candidate pairs examined. */
  pairsChecked: number
  /** True only when the pair budget was exhausted before all pairs. */
  truncated: boolean
}

export interface UvLayoutAnalysis {
  textureId: string
  width: number
  height: number
  layout: TextureLayout | null
  digest: string | null
  faces: UvLayoutFaceRow[]
  overlaps: UvOverlapPair[]
  totals: UvLayoutTotals
}

interface CandidateFace {
  partId: string
  faceId: string
  rowIndex: number
  /** UV triangles as [u,v] point triples. */
  triangles: Array<[[number, number], [number, number], [number, number]]>
  minU: number
  maxU: number
  minV: number
  maxV: number
}

function polygonArea2(points: ReadonlyArray<{ u: number; v: number }>): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    sum += a.u * b.v - b.u * a.v
  }
  return Math.abs(sum) / 2
}

function cross2(
  a: { u: number; v: number },
  b: { u: number; v: number },
  c: { u: number; v: number },
): number {
  return (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u)
}

/** Clip a subject triangle by a CCW clip triangle; returns clipped polygon area. */
function triangleIntersectionArea(
  subject: CandidateFace['triangles'][number],
  clipInput: CandidateFace['triangles'][number],
): number {
  let clip: Array<{ u: number; v: number }> = clipInput.map(([u, v]) => ({ u, v }))
  if (cross2(clip[0], clip[1], clip[2]) < 0) {
    clip = [clip[0], clip[2], clip[1]]
  }
  let polygon: Array<{ u: number; v: number }> = subject.map(([u, v]) => ({ u, v }))
  for (let edge = 0; edge < 3; edge += 1) {
    const a = clip[edge]
    const b = clip[(edge + 1) % 3]
    const next: Array<{ u: number; v: number }> = []
    for (let i = 0; i < polygon.length; i += 1) {
      const current = polygon[i]
      const previous = polygon[(i + polygon.length - 1) % polygon.length]
      const currentSide = cross2(a, b, current)
      const previousSide = cross2(a, b, previous)
      const currentIn = currentSide >= -1e-15
      const previousIn = previousSide >= -1e-15
      if (currentIn !== previousIn) {
        const t = previousSide / (previousSide - currentSide)
        next.push({
          u: previous.u + (current.u - previous.u) * t,
          v: previous.v + (current.v - previous.v) * t,
        })
      }
      if (currentIn) {
        next.push(current)
      }
    }
    polygon = next
    if (polygon.length === 0) {
      return 0
    }
  }
  return polygonArea2(polygon)
}

/**
 * Analyze one texture's UV layout. Returns null when the texture does
 * not exist. Only faces referencing the texture are read (their UV
 * loops and geometry); unrelated faces are never inspected beyond
 * their texture reference.
 */
export function analyzeUvLayout(
  document: ProjectDocument,
  textureId: string,
): UvLayoutAnalysis | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    return null
  }

  const worldMatrixByPart = new Map<string, THREE.Matrix4>()
  const rows: UvLayoutFaceRow[] = []
  const candidates: CandidateFace[] = []
  let outOfRangeCount = 0
  let degenerateCount = 0

  for (const part of document.parts) {
    const referencing = part.mesh.faces.filter(
      (face) => face.textureId === textureId,
    )
    if (referencing.length === 0) {
      continue
    }
    let worldMatrix = worldMatrixByPart.get(part.id)
    if (worldMatrix === undefined) {
      worldMatrix = createPartWorldMatrix(part, document)
      worldMatrixByPart.set(part.id, worldMatrix)
    }
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )

    for (const face of referencing) {
      const mapped = face as typeof face & { uvs: Array<{ u: number; v: number }> }
      const uvs = mapped.uvs
      const outOfRange = uvs.some((uv) => uv.u < 0 || uv.u > 1 || uv.v < 0 || uv.v > 1)
      if (outOfRange) outOfRangeCount += 1

      const corners: Vec3[] = []
      let missingCorner = false
      for (const vertexId of face.vertexIds) {
        const position = positions.get(vertexId)
        if (position === undefined) {
          missingCorner = true
          break
        }
        corners.push(position)
      }

      // World area via the exporter's triangulation of the 3D loop.
      let worldArea = 0
      if (!missingCorner && corners.length >= 3) {
        const normal = faceNormal(corners)
        if (normal !== null) {
          const worldCorners = corners.map((corner) => {
            const p = new THREE.Vector3(corner.x, corner.y, corner.z).applyMatrix4(
              worldMatrix,
            )
            return { x: p.x, y: p.y, z: p.z }
          })
          for (const [ia, ib, ic] of triangulateFace(corners, normal)) {
            const a = worldCorners[ia]
            const b = worldCorners[ib]
            const c = worldCorners[ic]
            const abx = b.x - a.x
            const aby = b.y - a.y
            const abz = b.z - a.z
            const acx = c.x - a.x
            const acy = c.y - a.y
            const acz = c.z - a.z
            const cx = aby * acz - abz * acy
            const cy = abz * acx - abx * acz
            const cz = abx * acy - aby * acx
            worldArea += Math.hypot(cx, cy, cz) / 2
          }
        }
      }

      const uvArea = polygonArea2(uvs) * texture.width * texture.height
      const degenerate = uvArea === 0 || worldArea === 0 || missingCorner
      if (degenerate) degenerateCount += 1
      const texelsPerWorldUnit =
        worldArea === 0 ? null : Math.sqrt(uvArea / worldArea)

      const rowIndex = rows.length
      rows.push({
        partId: part.id,
        faceId: face.id,
        outOfRange,
        degenerate,
        texelsPerWorldUnit,
      })

      if (uvArea > 0 && uvs.length >= 3) {
        const uvCorners3d: Vec3[] = uvs.map((uv) => ({ x: uv.u, y: uv.v, z: 0 }))
        const triangles = triangulateFace(uvCorners3d, { x: 0, y: 0, z: 1 }).map(
          ([ia, ib, ic]) =>
            [
              [uvs[ia].u, uvs[ia].v],
              [uvs[ib].u, uvs[ib].v],
              [uvs[ic].u, uvs[ic].v],
            ] as CandidateFace['triangles'][number],
        )
        let minU = Infinity
        let minV = Infinity
        let maxU = -Infinity
        let maxV = -Infinity
        for (const uv of uvs) {
          if (uv.u < minU) minU = uv.u
          if (uv.u > maxU) maxU = uv.u
          if (uv.v < minV) minV = uv.v
          if (uv.v > maxV) maxV = uv.v
        }
        candidates.push({
          partId: part.id,
          faceId: face.id,
          rowIndex,
          triangles,
          minU,
          maxU,
          minV,
          maxV,
        })
      }
    }
  }

  const overlaps: UvOverlapPair[] = []
  let overlapPairCount = 0
  let pairsChecked = 0
  let truncated = false

  outer: for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      if (pairsChecked >= MAX_UV_OVERLAP_PAIR_CHECKS) {
        truncated = true
        break outer
      }
      pairsChecked += 1
      const a = candidates[i]
      const b = candidates[j]
      if (
        a.maxU <= b.minU ||
        b.maxU <= a.minU ||
        a.maxV <= b.minV ||
        b.maxV <= a.minV
      ) {
        continue
      }
      let area = 0
      for (const triA of a.triangles) {
        for (const triB of b.triangles) {
          area += triangleIntersectionArea(triA, triB)
        }
      }
      if (area > OVERLAP_AREA_EPSILON) {
        overlapPairCount += 1
        if (overlaps.length < MAX_UV_OVERLAP_LISTED) {
          overlaps.push({
            faceA: { partId: a.partId, faceId: a.faceId },
            faceB: { partId: b.partId, faceId: b.faceId },
            areaPx: area * texture.width * texture.height,
          })
        }
      }
    }
  }

  return {
    textureId: texture.id,
    width: texture.width,
    height: texture.height,
    layout:
      texture.layout === undefined
        ? null
        : {
            regions: texture.layout.regions.map((region) => ({ ...region })),
            locked: texture.layout.locked,
          },
    digest: sheetLayoutDigest(document, texture.id),
    faces: rows,
    overlaps,
    totals: {
      faceCount: rows.length,
      outOfRangeCount,
      degenerateCount,
      overlapPairCount,
      pairsChecked,
      truncated,
    },
  }
}
