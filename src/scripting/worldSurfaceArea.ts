/**
 * Shared world-space surface-area accounting for inspection and render
 * baselines (4m0.4).
 *
 * One implementation maps each face loop through the node world matrix at
 * the requested pose and sums fan-triangle areas. Callers accumulate counts
 * and world areas with identical mapped / enabled-normal-map semantics:
 * `paintable` requires the face's texture id to resolve, `mapped` requires a
 * paintable face with UVs, and `normalMapped` requires a mapped face whose
 * texture exposes an effective normal layer (`enabled` and `strength > 0`).
 * Geometry surface-evidence semantics stay in `surfaceEvidence.ts`.
 */
import type {
  Face,
  PartRecord,
  ProjectDocument,
  TextureRecord,
  Vec3,
} from '../editor/document'
import { effectiveTextureNormalMap } from '../editor/document'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import type { PoseOverrideMap } from '../scene/sceneMath'

/** One scoped face's world-space area and texture-state sample. */
export interface WorldSurfaceFaceSample {
  part: PartRecord
  face: Face
  /** Resolvable texture record, or undefined for solid/dangling/missing faces. */
  texture: TextureRecord | undefined
  paintable: boolean
  mapped: boolean
  normalMapped: boolean
  /** True when every vertex resolves and the loop has at least three corners. */
  measured: boolean
  /** True when measured and the world-space polygon area is not positive. */
  degenerate: boolean
  /** World-space polygon area in square meters; 0 when unmeasured/degenerate. */
  area: number
}

/** Raw world-surface totals over one ordered part list. */
export interface WorldSurfaceTotals {
  partCount: number
  vertexCount: number
  faceCount: number
  triangleCount: number
  paintableFaceCount: number
  mappedFaceCount: number
  normalMappedFaceCount: number
  measuredArea: number
  mappedArea: number
  normalMappedArea: number
  measuredFaceCount: number
  unmeasuredFaceCount: number
  degenerateFaceCount: number
}

/**
 * Round a world-surface metric to the shared 1e-9 baseline precision.
 * Negative zero normalizes to zero.
 */
export function roundSurfaceValue(value: number): number {
  const rounded = Math.round(value * 1_000_000_000) / 1_000_000_000
  return rounded === 0 ? 0 : rounded
}

/**
 * Measure world-space face areas and mapped/normal-mapped coverage over
 * `parts` (already scoped in document order) at `poseOverrides` (rest pose
 * when omitted). The optional `onFace` callback receives each face sample
 * in part-then-face document order so inspection can aggregate rankings and
 * per-sheet details without re-transforming any vertex.
 */
export function measureWorldSurface(
  document: ProjectDocument,
  parts: readonly PartRecord[],
  poseOverrides?: PoseOverrideMap,
  onFace?: (sample: WorldSurfaceFaceSample) => void,
): WorldSurfaceTotals {
  const textureById = new Map(
    document.textures.map((texture) => [texture.id, texture] as const),
  )
  const totals: WorldSurfaceTotals = {
    partCount: 0,
    vertexCount: 0,
    faceCount: 0,
    triangleCount: 0,
    paintableFaceCount: 0,
    mappedFaceCount: 0,
    normalMappedFaceCount: 0,
    measuredArea: 0,
    mappedArea: 0,
    normalMappedArea: 0,
    measuredFaceCount: 0,
    unmeasuredFaceCount: 0,
    degenerateFaceCount: 0,
  }
  for (const part of parts) {
    totals.partCount += 1
    totals.vertexCount += part.mesh.vertices.length
    const vertexById = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
    )
    const matrix = createNodeWorldMatrix(part, document, poseOverrides)
    const e = matrix.elements
    const worldOf = (vertexId: string): Vec3 | null => {
      const p = vertexById.get(vertexId)
      if (p === undefined) return null
      return {
        x: e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12],
        y: e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13],
        z: e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14],
      }
    }
    for (const face of part.mesh.faces) {
      totals.faceCount += 1
      totals.triangleCount += Math.max(0, face.vertexIds.length - 2)
      const texture = face.textureId === null
        ? undefined
        : textureById.get(face.textureId)
      const paintable = texture !== undefined
      if (paintable) totals.paintableFaceCount += 1
      const mapped = paintable && face.uvs !== null
      if (mapped) totals.mappedFaceCount += 1
      const normalMapped =
        mapped && texture !== undefined && effectiveTextureNormalMap(texture) !== null
      if (normalMapped) totals.normalMappedFaceCount += 1

      const points: Vec3[] = []
      let complete = true
      for (const vertexId of face.vertexIds) {
        const world = worldOf(vertexId)
        if (world === null) {
          complete = false
          break
        }
        points.push(world)
      }
      let area = 0
      const measured = complete && points.length >= 3
      if (measured) {
        for (let index = 1; index + 1 < points.length; index += 1) {
          const a = points[0]
          const b = points[index]
          const c = points[index + 1]
          const abx = b.x - a.x
          const aby = b.y - a.y
          const abz = b.z - a.z
          const acx = c.x - a.x
          const acy = c.y - a.y
          const acz = c.z - a.z
          const cx = aby * acz - abz * acy
          const cy = abz * acx - abx * acz
          const cz = abx * acy - aby * acx
          area += Math.hypot(cx, cy, cz) / 2
        }
        if (!Number.isFinite(area)) area = 0
      }
      const degenerate = measured && !(area > 0)
      if (measured) {
        totals.measuredFaceCount += 1
        totals.measuredArea += area
      } else {
        totals.unmeasuredFaceCount += 1
      }
      if (degenerate) totals.degenerateFaceCount += 1
      if (mapped) totals.mappedArea += area
      if (normalMapped) totals.normalMappedArea += area

      onFace?.({
        part,
        face,
        texture,
        paintable,
        mapped,
        normalMapped,
        measured,
        degenerate,
        area,
      })
    }
  }
  return totals
}
