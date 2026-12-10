/**
 * Transfer compatible paint through a reconstructed Weld exterior.
 *
 * Consumes the committed exterior reconstruction (`WeldExteriorSuccess` from
 * `weldExterior.ts`: editable polygons, each carrying its constituent kernel
 * fragments with source part/face/colours/texture/slot and, when source
 * geometry was supplied, fragment-corner UVs interpolated in upper-left image
 * coordinates). Every reconstructed polygon is classified exactly once:
 *
 * - `solid` - every visible fragment is untextured with one identical base
 *   colour, so the polygon stays a solid face of that colour;
 * - `texture` - every visible fragment references the same texture and slot
 *   and one of the direct conditions below holds, so the polygon reuses the
 *   existing texture with UVs evaluated per output corner;
 * - `bake` - the paint is incompatible with a single direct mapping, so the
 *   polygon is reported as a bake request carrying an ordered copy of every
 *   visible fragment (fragment positions, source-triangle positions and UVs,
 *   fragment UVs, colour, texture and slot) for the baking stage to rasterize.
 *   The mesh face emitted for a bake request is a placeholder solid using the
 *   precedence-first fragment's colour; it is not final paint.
 *
 * Direct texture reuse requires the output to follow the source triangle
 * interpolation exactly, in upper-left UV coordinates:
 *
 * - one affine plane-to-UV map agrees (within `uvTolerance`) with every
 *   visible fragment corner, so each source triangle's interpolation equals
 *   that single map over its fragment; or
 * - the editor triangulation of the output polygon (`triangulateFace`, the
 *   same triangulation the renderer uses) places every emitted triangle
 *   inside one visible fragment, and every fragment covering an output
 *   corner evaluates to the same UV there. This keeps a fragment of an
 *   original non-affine polygon direct when the output still follows the
 *   source triangles, and sends the same paint to a bake request when the
 *   output triangulation would cut across a source triangle boundary.
 *
 * Coincident exterior overlap uses destination-first precedence: fragments
 * from `destinationPartId` win first, then fragments keep their stable input
 * order. A fragment fully covered by higher-precedence fragments has no
 * visible area, provides no paint, and is excluded before classification, so
 * a hidden competitor never forces a bake. Visible fragments are exposed in
 * precedence order, which is also the order `findVisibleWeldFragment` and the
 * baking stage sample in.
 *
 * Source pixel bytes are never written: this module builds a new candidate
 * mesh and copies colours, UVs and positions instead of mutating the
 * exterior reconstruction. Sampling helpers preserve the renderer's
 * upper-left, nearest-texel, clamp-to-edge convention.
 */

import type {
  Face,
  Mesh,
  MeshVertex,
  MappedFace,
  Rgba,
  SolidFace,
  TextureRecord,
  Uv,
  Vec3,
} from '../editor/document'
import { faceNormal, faceProjection, triangulateFace } from '../editor/faceGeometry'
import type {
  WeldExteriorFace,
  WeldExteriorFragment,
  WeldExteriorSuccess,
} from '../editor/weldExterior'

export type WeldBakeReason =
  | 'mixed-solid-colors'
  | 'mixed-solid-and-textured'
  | 'mixed-textures'
  | 'mixed-slots'
  | 'missing-slot'
  | 'incompatible-uv-mapping'

/**
 * One visible source fragment, copied for downstream (bake) sampling.
 * Fragments are listed in destination-first precedence order.
 */
export interface WeldSurfaceFragment {
  /** Index of the kernel triangle in the union output (per 3). */
  triangleIndex: number
  /** Global index into the weld provenance table. */
  sourceTriangleIndex: number
  partId: string
  faceId: string
  faceTriangleIndex: number
  baseColor: Rgba
  textureId: string | null
  slot: number | null
  /** Fragment corner positions in destination frame, in winding order. */
  positions: readonly [Vec3, Vec3, Vec3]
  /** Source triangle corner positions in destination frame, or null. */
  sourcePositions: readonly [Vec3, Vec3, Vec3] | null
  /** Source triangle corner UVs (upper-left), or null when untextured. */
  sourceUvs: readonly [Uv, Uv, Uv] | null
  /** UVs interpolated at the fragment corners, or null when unavailable. */
  uvs: readonly [Uv, Uv, Uv] | null
  /** Area of this fragment not covered by any higher-precedence fragment. */
  visibleArea: number
}

export interface WeldSolidMapping {
  kind: 'solid'
  faceId: string
  baseColor: Rgba
  fragments: readonly WeldSurfaceFragment[]
}

export interface WeldTextureMapping {
  kind: 'texture'
  faceId: string
  textureId: string
  slot: number
  baseColor: Rgba
  /** One UV per output corner, parallel to the mesh face's `vertexIds`. */
  uvs: readonly Uv[]
  fragments: readonly WeldSurfaceFragment[]
}

export interface WeldBakeMapping {
  kind: 'bake'
  faceId: string
  reason: WeldBakeReason
  fragments: readonly WeldSurfaceFragment[]
}

export type WeldFaceMapping = WeldSolidMapping | WeldTextureMapping | WeldBakeMapping

export interface WeldSurfaceMappingSuccess {
  ok: true
  /** Candidate mesh: direct faces carry their paint; bake faces are placeholders. */
  mesh: Mesh
  /** Per-face classification, parallel to `mesh.faces`. */
  mappings: readonly WeldFaceMapping[]
  solidCount: number
  textureCount: number
  bakeCount: number
}

export interface WeldSurfaceMappingFailure {
  ok: false
  kind: 'invalid-input' | 'missing-source-mapping'
  message: string
}

export type WeldSurfaceMappingResult =
  | WeldSurfaceMappingSuccess
  | WeldSurfaceMappingFailure

export interface WeldSurfaceMappingOptions {
  /** Part whose fragments win coincident overlap; then stable input order. */
  destinationPartId?: string
  /** Geometric tolerance; defaults to the exterior reconstruction tolerance. */
  tolerance?: number
  /** Max UV disagreement for one shared affine map; defaults to 1e-6. */
  uvTolerance?: number
}

/** Default UV agreement tolerance, matching the paint-preserving join. */
const DEFAULT_UV_TOLERANCE = 1e-6
/** Barycentric slack for treating a point as inside a fragment. */
const BARYCENTRIC_EPSILON = 1e-6
/** Relative visible-area slack for dropping a fully covered fragment. */
const VISIBLE_AREA_RELATIVE_EPSILON = 1e-9

function failure(
  kind: WeldSurfaceMappingFailure['kind'],
  message: string,
): WeldSurfaceMappingFailure {
  return { ok: false, kind, message }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function triangleArea3D(
  points: readonly [Vec3, Vec3, Vec3],
): number {
  const value = cross(sub(points[1], points[0]), sub(points[2], points[0]))
  return Math.hypot(value.x, value.y, value.z) / 2
}

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

function isFiniteUv(value: Uv): boolean {
  return Number.isFinite(value.u) && Number.isFinite(value.v)
}

/**
 * Barycentric weights of `point` in the 3D triangle, or null when the
 * triangle is degenerate. Works for points on the triangle plane.
 */
function barycentricWeights(
  point: Vec3,
  triangle: readonly [Vec3, Vec3, Vec3],
): [number, number, number] | null {
  const [a, b, c] = triangle
  const v0 = sub(b, a)
  const v1 = sub(c, a)
  const v2 = sub(point, a)
  const d00 = dot(v0, v0)
  const d01 = dot(v0, v1)
  const d11 = dot(v1, v1)
  const d20 = dot(v2, v0)
  const d21 = dot(v2, v1)
  const denominator = d00 * d11 - d01 * d01
  if (!(Math.abs(denominator) > 0) || !Number.isFinite(denominator)) return null
  const w1 = (d11 * d20 - d01 * d21) / denominator
  const w2 = (d00 * d21 - d01 * d20) / denominator
  return [1 - w1 - w2, w1, w2]
}

function weightsInside(
  weights: readonly [number, number, number],
  epsilon: number,
): boolean {
  return weights.every((weight) => weight >= -epsilon && weight <= 1 + epsilon)
}

/** Interpolate UVs at `point`; null when outside or the mapping is unusable. */
function interpolatedUv(
  point: Vec3,
  positions: readonly [Vec3, Vec3, Vec3],
  uvs: readonly [Uv, Uv, Uv],
  epsilon: number,
): Uv | null {
  const weights = barycentricWeights(point, positions)
  if (weights === null || !weightsInside(weights, epsilon)) return null
  const clamped = weights.map((weight) => Math.min(1, Math.max(0, weight)))
  const sum = clamped[0] + clamped[1] + clamped[2]
  if (!(sum > 0)) return null
  return {
    u:
      (clamped[0] * uvs[0].u + clamped[1] * uvs[1].u + clamped[2] * uvs[2].u) /
      sum,
    v:
      (clamped[0] * uvs[0].v + clamped[1] * uvs[1].v + clamped[2] * uvs[2].v) /
      sum,
  }
}

/**
 * Evaluate one visible fragment's upper-left UV at a point on its plane, via
 * its fragment-corner UVs, or via source-triangle barycentric interpolation
 * when fragment UVs are unavailable. Returns null outside the fragment.
 */
export function evaluateWeldFragmentUv(
  fragment: WeldSurfaceFragment,
  point: Vec3,
): Uv | null {
  if (fragment.uvs !== null) {
    return interpolatedUv(point, fragment.positions, fragment.uvs, BARYCENTRIC_EPSILON)
  }
  if (fragment.sourcePositions !== null && fragment.sourceUvs !== null) {
    return interpolatedUv(
      point,
      fragment.sourcePositions,
      fragment.sourceUvs,
      BARYCENTRIC_EPSILON,
    )
  }
  return null
}

/**
 * First fragment (in the given precedence order) covering `point`, or null.
 * Bake sampling uses this so coincident fragments resolve destination-first.
 */
export function findVisibleWeldFragment(
  fragments: readonly WeldSurfaceFragment[],
  point: Vec3,
): WeldSurfaceFragment | null {
  for (const fragment of fragments) {
    const weights = barycentricWeights(point, fragment.positions)
    if (weights !== null && weightsInside(weights, BARYCENTRIC_EPSILON)) {
      return fragment
    }
  }
  return null
}

/**
 * Sample a visible fragment's unlit colour at a point: the solid base colour,
 * or the texture texel at the evaluated UV with nearest-texel lookup clamped
 * to the image edges (upper-left coordinates). Read-only; returns null when
 * the point is outside the fragment or the texture is absent.
 */
export function sampleWeldFragmentColor(
  fragment: WeldSurfaceFragment,
  point: Vec3,
  textures: readonly TextureRecord[],
): Rgba | null {
  const weights = barycentricWeights(point, fragment.positions)
  if (weights === null || !weightsInside(weights, BARYCENTRIC_EPSILON)) {
    return null
  }
  if (fragment.textureId === null) {
    return [...fragment.baseColor] as [number, number, number, number]
  }
  const uv = evaluateWeldFragmentUv(fragment, point)
  if (uv === null) return null
  const texture = textures.find((candidate) => candidate.id === fragment.textureId)
  if (texture === undefined || texture.width <= 0 || texture.height <= 0) {
    return null
  }
  const x = Math.min(texture.width - 1, Math.max(0, Math.floor(uv.u * texture.width)))
  const y = Math.min(
    texture.height - 1,
    Math.max(0, Math.floor(uv.v * texture.height)),
  )
  const offset = (y * texture.width + x) * 4
  if (offset + 3 >= texture.pixels.length) return null
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

// ---- Planar visibility (projected onto the output face plane) -------------

interface Point2 {
  x: number
  y: number
}

function signedArea2D(points: readonly Point2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    area += a.x * b.y - b.x * a.y
  }
  return area / 2
}

/** Remove consecutive near-duplicate points and a repeated closing point. */
function cleanPolygon(points: readonly Point2[]): Point2[] {
  const cleaned: Point2[] = []
  for (const point of points) {
    const last = cleaned[cleaned.length - 1]
    if (
      last !== undefined &&
      Math.abs(point.x - last.x) <= 1e-12 &&
      Math.abs(point.y - last.y) <= 1e-12
    ) {
      continue
    }
    cleaned.push(point)
  }
  if (cleaned.length > 1) {
    const first = cleaned[0]
    const last = cleaned[cleaned.length - 1]
    if (
      Math.abs(first.x - last.x) <= 1e-12 &&
      Math.abs(first.y - last.y) <= 1e-12
    ) {
      cleaned.pop()
    }
  }
  return cleaned
}

/**
 * Clip a (possibly concave) polygon to one side of the directed edge a->b.
 * `keepLeft` keeps the cross-product-positive side.
 */
function clipHalfPlane(
  polygon: readonly Point2[],
  a: Point2,
  b: Point2,
  keepLeft: boolean,
): Point2[] {
  if (polygon.length === 0) return []
  const edgeX = b.x - a.x
  const edgeY = b.y - a.y
  const crossOf = (point: Point2): number =>
    edgeX * (point.y - a.y) - edgeY * (point.x - a.x)
  const inside = (point: Point2): boolean => {
    const value = crossOf(point)
    return keepLeft ? value >= -1e-12 : value <= 1e-12
  }
  const intersection = (from: Point2, to: Point2): Point2 => {
    const fromValue = crossOf(from)
    const toValue = crossOf(to)
    const denominator = fromValue - toValue
    if (Math.abs(denominator) <= Number.MIN_VALUE) return to
    const t = fromValue / denominator
    return {
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
    }
  }
  const output: Point2[] = []
  let previous = polygon[polygon.length - 1]
  let previousInside = inside(previous)
  for (const current of polygon) {
    const currentInside = inside(current)
    if (currentInside) {
      if (!previousInside) output.push(intersection(previous, current))
      output.push(current)
    } else if (previousInside) {
      output.push(intersection(previous, current))
    }
    previous = current
    previousInside = currentInside
  }
  return cleanPolygon(output)
}

/**
 * Subtract convex polygon `cutter` (counter-clockwise) from `subject`:
 * returns the pieces outside the cutter. The final remainder is the
 * intersection with the cutter and is discarded.
 */
function subtractConvex(
  subject: readonly Point2[],
  cutter: readonly Point2[],
): Point2[][] {
  const pieces: Point2[][] = []
  let remaining: Point2[] = cleanPolygon(subject)
  for (let edge = 0; edge < cutter.length; edge += 1) {
    const a = cutter[edge]
    const b = cutter[(edge + 1) % cutter.length]
    const outside = clipHalfPlane(remaining, a, b, false)
    if (outside.length >= 3 && Math.abs(signedArea2D(outside)) > 0) {
      pieces.push(outside)
    }
    remaining = clipHalfPlane(remaining, a, b, true)
    if (remaining.length < 3) {
      remaining = []
      break
    }
  }
  return pieces
}

// ---- Normalized fragments ---------------------------------------------------

interface NormalizedFragment extends WeldSurfaceFragment {
  /** Stable input order inside the source face's fragment list. */
  inputOrder: number
}

function copyVec3(point: Vec3): Vec3 {
  return { x: point.x, y: point.y, z: point.z }
}

function copyUv(uv: Uv): Uv {
  return { u: uv.u, v: uv.v }
}

function normalizeFragment(
  fragment: WeldExteriorFragment,
  inputOrder: number,
): NormalizedFragment {
  const { source } = fragment
  return {
    inputOrder,
    triangleIndex: fragment.triangleIndex,
    sourceTriangleIndex: fragment.sourceTriangleIndex,
    partId: source.partId,
    faceId: source.faceId,
    faceTriangleIndex: source.faceTriangleIndex,
    baseColor: [...source.baseColor] as Rgba,
    textureId: source.textureId,
    slot: source.slot,
    positions: fragment.positions.map(copyVec3) as [Vec3, Vec3, Vec3],
    sourcePositions:
      fragment.sourcePositions === null
        ? null
        : (fragment.sourcePositions.map(copyVec3) as [Vec3, Vec3, Vec3]),
    sourceUvs:
      source.uvs === null
        ? null
        : (source.uvs.map(copyUv) as [Uv, Uv, Uv]),
    uvs:
      fragment.uvs === null
        ? null
        : (fragment.uvs.map(copyUv) as [Uv, Uv, Uv]),
    visibleArea: 0,
  }
}

/** Copy a normalized fragment for public output (drops the input order). */
function toSurfaceFragment(fragment: NormalizedFragment): WeldSurfaceFragment {
  return {
    triangleIndex: fragment.triangleIndex,
    sourceTriangleIndex: fragment.sourceTriangleIndex,
    partId: fragment.partId,
    faceId: fragment.faceId,
    faceTriangleIndex: fragment.faceTriangleIndex,
    baseColor: [...fragment.baseColor] as Rgba,
    textureId: fragment.textureId,
    slot: fragment.slot,
    positions: fragment.positions.map(copyVec3) as [Vec3, Vec3, Vec3],
    sourcePositions:
      fragment.sourcePositions === null
        ? null
        : (fragment.sourcePositions.map(copyVec3) as [Vec3, Vec3, Vec3]),
    sourceUvs:
      fragment.sourceUvs === null
        ? null
        : (fragment.sourceUvs.map(copyUv) as [Uv, Uv, Uv]),
    uvs:
      fragment.uvs === null
        ? null
        : (fragment.uvs.map(copyUv) as [Uv, Uv, Uv]),
    visibleArea: fragment.visibleArea,
  }
}

function hasUsableUvMapping(fragment: NormalizedFragment): boolean {
  if (fragment.uvs !== null) return fragment.uvs.every(isFiniteUv)
  return (
    fragment.sourcePositions !== null &&
    fragment.sourceUvs !== null &&
    fragment.sourceUvs.every(isFiniteUv)
  )
}

/** UV of a fragment corner, via fragment UVs or source-triangle interpolation. */
function fragmentCornerUv(
  fragment: NormalizedFragment,
  corner: number,
): Uv | null {
  if (fragment.uvs !== null) return copyUv(fragment.uvs[corner])
  if (fragment.sourcePositions === null || fragment.sourceUvs === null) {
    return null
  }
  return interpolatedUv(
    fragment.positions[corner],
    fragment.sourcePositions,
    fragment.sourceUvs,
    BARYCENTRIC_EPSILON,
  )
}

// ---- Affine fit ---------------------------------------------------------------

type AffineEvaluator = (point: Point2) => Uv

function fitAffine(
  basis: readonly [Point2, Point2, Point2],
  basisUvs: readonly [Uv, Uv, Uv],
): AffineEvaluator | null {
  const [p0, p1, p2] = basis
  const det = (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y)
  if (!(Math.abs(det) > 0) || !Number.isFinite(det)) return null
  const solve = (values: readonly [number, number, number]): [number, number, number] => {
    const d0 = values[0]
    const d1 = values[1] - d0
    const d2 = values[2] - d0
    const slopeX = (d1 * (p2.y - p0.y) - d2 * (p1.y - p0.y)) / det
    const slopeY = (d2 * (p1.x - p0.x) - d1 * (p2.x - p0.x)) / det
    return [slopeX, slopeY, d0 - slopeX * p0.x - slopeY * p0.y]
  }
  const cu = solve([basisUvs[0].u, basisUvs[1].u, basisUvs[2].u])
  const cv = solve([basisUvs[0].v, basisUvs[1].v, basisUvs[2].v])
  return (point) => ({
    u: cu[0] * point.x + cu[1] * point.y + cu[2],
    v: cv[0] * point.x + cv[1] * point.y + cv[2],
  })
}

function uvWithin(a: Uv, b: Uv, tolerance: number): boolean {
  return Math.abs(a.u - b.u) <= tolerance && Math.abs(a.v - b.v) <= tolerance
}

// ---- Main entry point ---------------------------------------------------------

function sameColor(a: Rgba, b: Rgba): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
}

/**
 * Classify every reconstructed Weld polygon and build the candidate mesh.
 * The input exterior reconstruction is not mutated. Returns a typed failure
 * (and no partial mesh) for malformed input or for a visible textured
 * fragment that carries no usable UV mapping.
 */
export function mapWeldExteriorSurfaces(
  exterior: WeldExteriorSuccess,
  options: WeldSurfaceMappingOptions = {},
): WeldSurfaceMappingResult {
  const uvTolerance = options.uvTolerance ?? DEFAULT_UV_TOLERANCE
  if (!Number.isFinite(uvTolerance) || uvTolerance < 0) {
    return failure('invalid-input', 'Weld surface UV tolerance must be finite and non-negative')
  }
  const tolerance = options.tolerance ?? exterior.tolerance
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    return failure('invalid-input', 'Weld surface tolerance must be positive and finite')
  }
  if (exterior.mesh.faces.length !== exterior.faces.length) {
    return failure(
      'invalid-input',
      'Weld exterior faces do not match its mesh faces',
    )
  }

  const verticesById = new Map<string, Vec3>()
  for (const vertex of exterior.mesh.vertices) {
    if (!isFiniteVec3(vertex.position)) {
      return failure('invalid-input', `Weld exterior vertex "${vertex.id}" is not finite`)
    }
    verticesById.set(vertex.id, vertex.position)
  }
  const areaEpsilon = tolerance * tolerance

  const meshFaces: Face[] = []
  const mappings: WeldFaceMapping[] = []
  let solidCount = 0
  let textureCount = 0
  let bakeCount = 0

  for (let faceIndex = 0; faceIndex < exterior.faces.length; faceIndex += 1) {
    const detail: WeldExteriorFace = exterior.faces[faceIndex]
    const meshFace: Face = exterior.mesh.faces[faceIndex]
    if (detail.id !== meshFace.id) {
      return failure(
        'invalid-input',
        `Weld exterior mesh face ${faceIndex} does not match its detail face`,
      )
    }
    if (
      detail.vertexIds.length !== meshFace.vertexIds.length ||
      detail.vertexIds.some((id, index) => id !== meshFace.vertexIds[index])
    ) {
      return failure(
        'invalid-input',
        `Weld exterior face "${detail.id}" vertex loop does not match its mesh face`,
      )
    }
    if (detail.fragments.length === 0) {
      return failure(
        'invalid-input',
        `Weld exterior face "${detail.id}" has no source fragments`,
      )
    }
    const cornerPositions: Vec3[] = []
    for (const vertexId of detail.vertexIds) {
      const position = verticesById.get(vertexId)
      if (position === undefined) {
        return failure(
          'invalid-input',
          `Weld exterior face "${detail.id}" references unknown vertex "${vertexId}"`,
        )
      }
      cornerPositions.push(position)
    }
    const normal = faceNormal(cornerPositions, 0)
    if (normal === null) {
      return failure(
        'invalid-input',
        `Weld exterior face "${detail.id}" has no well-defined normal`,
      )
    }
    for (const fragment of detail.fragments) {
      for (const point of fragment.positions) {
        if (!isFiniteVec3(point)) {
          return failure(
            'invalid-input',
            `Weld exterior face "${detail.id}" has a non-finite fragment position`,
          )
        }
      }
    }

    // Destination-first precedence, then stable input order.
    const destinationPartId = options.destinationPartId
    const ordered = detail.fragments
      .map((fragment, inputOrder) => normalizeFragment(fragment, inputOrder))
      .sort((a, b) => {
        const rankA =
          destinationPartId !== undefined && a.partId === destinationPartId ? 0 : 1
        const rankB =
          destinationPartId !== undefined && b.partId === destinationPartId ? 0 : 1
        return rankA - rankB || a.inputOrder - b.inputOrder
      })

    // Keep only fragments with visible area after higher-precedence cover.
    const project = faceProjection(normal)
    const visible: NormalizedFragment[] = []
    const keptProjected: Point2[][] = []
    for (const fragment of ordered) {
      const projected = fragment.positions.map((point) => {
        const value = project(point)
        return { x: value.x, y: value.y }
      })
      const fullProjectedArea = Math.abs(signedArea2D(projected))
      if (!(fullProjectedArea > 0)) continue
      let pieces: Point2[][] = [projected]
      for (const cutterRaw of keptProjected) {
        const cutter =
          signedArea2D(cutterRaw) < 0 ? [...cutterRaw].reverse() : cutterRaw
        const next: Point2[][] = []
        for (const piece of pieces) {
          next.push(...subtractConvex(piece, cutter))
        }
        pieces = next
        if (pieces.length === 0) break
      }
      const visibleProjectedArea = pieces.reduce(
        (sum, piece) => sum + Math.abs(signedArea2D(piece)),
        0,
      )
      const fragmentArea = triangleArea3D(fragment.positions)
      const visibleArea =
        (visibleProjectedArea / fullProjectedArea) * fragmentArea
      if (
        visibleArea >
        Math.max(areaEpsilon, fragmentArea * VISIBLE_AREA_RELATIVE_EPSILON)
      ) {
        fragment.visibleArea = visibleArea
        visible.push(fragment)
        keptProjected.push(projected)
      }
    }
    if (visible.length === 0) {
      return failure(
        'invalid-input',
        `Weld exterior face "${detail.id}" has no visible source fragments`,
      )
    }
    const surfaceFragments = visible.map(toSurfaceFragment)
    const first = visible[0]

    const bake = (reason: WeldBakeReason): WeldFaceMapping => {
      bakeCount += 1
      meshFaces.push({
        id: detail.id,
        vertexIds: [...detail.vertexIds],
        baseColor: [...first.baseColor] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      } satisfies SolidFace)
      const mapping: WeldBakeMapping = {
        kind: 'bake',
        faceId: detail.id,
        reason,
        fragments: surfaceFragments,
      }
      mappings.push(mapping)
      return mapping
    }

    const textured = visible.filter((fragment) => fragment.textureId !== null)

    if (textured.length === 0) {
      // Solid region: direct only when every visible colour agrees exactly.
      if (visible.every((fragment) => sameColor(fragment.baseColor, first.baseColor))) {
        solidCount += 1
        meshFaces.push({
          id: detail.id,
          vertexIds: [...detail.vertexIds],
          baseColor: [...first.baseColor] as Rgba,
          textureId: null,
          slot: null,
          uvs: null,
        } satisfies SolidFace)
        mappings.push({
          kind: 'solid',
          faceId: detail.id,
          baseColor: [...first.baseColor] as Rgba,
          fragments: surfaceFragments,
        })
      } else {
        bake('mixed-solid-colors')
      }
      continue
    }

    // A visible textured fragment without any usable mapping cannot be
    // sampled by the baking stage either, so fail before any partial mesh.
    for (const fragment of textured) {
      if (!hasUsableUvMapping(fragment)) {
        return failure(
          'missing-source-mapping',
          `Weld exterior face "${detail.id}" fragment from part "${fragment.partId}" face "${fragment.faceId}" has no usable UV mapping`,
        )
      }
    }

    if (textured.length !== visible.length) {
      bake('mixed-solid-and-textured')
      continue
    }
    const textureId = first.textureId!
    if (visible.some((fragment) => fragment.textureId !== textureId)) {
      bake('mixed-textures')
      continue
    }
    if (visible.some((fragment) => fragment.slot === null)) {
      bake('missing-slot')
      continue
    }
    const slot = first.slot!
    if (visible.some((fragment) => fragment.slot !== slot)) {
      bake('mixed-slots')
      continue
    }

    // Sample points for the shared-affine check: every fragment corner.
    interface UvSample {
      point: Point2
      uv: Uv
    }
    const samples: UvSample[] = []
    let basisIndex = -1
    let basisArea = -1
    visible.forEach((fragment, fragmentIndex) => {
      const projected = fragment.positions.map((point) => {
        const value = project(point)
        return { x: value.x, y: value.y }
      })
      const area = Math.abs(signedArea2D(projected))
      if (area > basisArea) {
        basisArea = area
        basisIndex = fragmentIndex
      }
      fragment.positions.forEach((position, corner) => {
        const uv = fragmentCornerUv(fragment, corner)
        if (uv === null) return
        const value = project(position)
        samples.push({ point: { x: value.x, y: value.y }, uv })
      })
    })
    const basisFragment = visible[basisIndex]
    const basisPoints = basisFragment.positions.map((point) => {
      const value = project(point)
      return { x: value.x, y: value.y }
    }) as [Point2, Point2, Point2]
    const basisUvs = basisFragment.positions.map(
      (_, corner) => fragmentCornerUv(basisFragment, corner)!,
    ) as [Uv, Uv, Uv]
    const affine = fitAffine(basisPoints, basisUvs)
    const affineAgrees =
      affine !== null &&
      samples.every((sample) => uvWithin(affine(sample.point), sample.uv, uvTolerance))

    // One UV per output corner: every covering fragment must agree there.
    const cornerProjected = cornerPositions.map((point) => {
      const value = project(point)
      return { x: value.x, y: value.y }
    })
    const cornerUvs: (Uv | null)[] = cornerPositions.map((position) => {
      let agreed: Uv | null = null
      for (const fragment of visible) {
        const uv = evaluateWeldFragmentUv(fragment, position)
        if (uv === null) continue
        if (agreed === null) {
          agreed = uv
        } else if (!uvWithin(agreed, uv, uvTolerance)) {
          return null
        }
      }
      return agreed
    })
    const cornerConflict = cornerPositions.some(
      (position, corner) =>
        cornerUvs[corner] === null &&
        visible.some(
          (fragment) => evaluateWeldFragmentUv(fragment, position) !== null,
        ),
    )
    // Direct reuse needs more than a UV at every corner: either the shared
    // affine map holds (then renderer interpolation matches every source
    // triangle), or the editor triangulation of the output keeps every
    // emitted triangle inside a single visible fragment (then each emitted
    // triangle interpolates inside its source fragment).
    let directUvs: Uv[] | null = null
    if (!cornerConflict && affineAgrees && affine !== null) {
      directUvs = cornerPositions.map((_, corner) =>
        cornerUvs[corner] ?? affine(cornerProjected[corner]),
      )
    }
    if (directUvs === null && !cornerConflict) {
      const triangulated = triangulateFace(cornerPositions, normal)
      const followsSourceTriangles =
        triangulated.length > 0 &&
        triangulated.every((triangle) =>
          visible.some((fragment) =>
            triangle.every((corner) => {
              const weights = barycentricWeights(
                cornerPositions[corner],
                fragment.positions,
              )
              return weights !== null && weightsInside(weights, BARYCENTRIC_EPSILON)
            }),
          ),
        )
      if (
        followsSourceTriangles &&
        cornerUvs.every((uv) => uv !== null)
      ) {
        directUvs = cornerUvs as Uv[]
      }
    }

    if (directUvs === null) {
      bake('incompatible-uv-mapping')
      continue
    }
    // When the shared affine holds, corner UVs from fragments already agree
    // with it; when only the piecewise path holds, each output triangle
    // still interpolates inside its single source fragment.
    textureCount += 1
    meshFaces.push({
      id: detail.id,
      vertexIds: [...detail.vertexIds],
      baseColor: [...first.baseColor] as Rgba,
      textureId,
      slot,
      uvs: directUvs.map(copyUv),
    } satisfies MappedFace)
    mappings.push({
      kind: 'texture',
      faceId: detail.id,
      textureId,
      slot,
      baseColor: [...first.baseColor] as Rgba,
      uvs: directUvs.map(copyUv),
      fragments: surfaceFragments,
    })
  }

  const meshVertices: MeshVertex[] = exterior.mesh.vertices.map((vertex) => ({
    id: vertex.id,
    position: copyVec3(vertex.position),
  }))
  return {
    ok: true,
    mesh: { vertices: meshVertices, faces: meshFaces },
    mappings,
    solidCount,
    textureCount,
    bakeCount,
  }
}
