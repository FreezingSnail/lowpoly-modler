/**
 * S01: control-net surface builder for the strict `create-surface` command.
 *
 * Pure geometry beside `superellipsoid.ts`: counts and the indexed mesh
 * consume the same normalized spec, and the part is built through the
 * shared `generatedMesh` validation gate so the result is an ordinary
 * editable native part (deterministic element ids, topology checks, one
 * undo in the planner).
 *
 * Sampling (design section S01): the rectangular control net `points[u][v]`
 * (2-32 controls per axis, finite triples in part-local space) is sampled
 * rows then columns with the D02 profile helpers (`evaluateVectorProfile`
 *): each row (fixed u control, varying v) is interpolated at `vSegments`
 * intervals, then each resulting column at `uSegments` intervals, with
 * piecewise-linear (`linear`) or tensor-product cubic Hermite
 * (`catmull-rom`) intervals. Open axes include both endpoints (samples =
 * segments + 1); wrapped axes require at least 3 controls and 3 samples,
 * omit the repeated endpoint (samples = segments) and join cell indices
 * modulo the sample counts, so a wrapped sleeve has exactly one seam and
 * no duplicated seam ring. Within a wrapped axis, sample positions are
 * uniform in control-index space and Catmull-Rom tangents are the D02
 * centered secants of the periodic neighbours (evaluated through a
 * four-knot window so the interior segment carries the periodic
 * tangents). Cells wind in increasing U then V order.
 *
 * Cells: a planar quad stays one native quad; a nonplanar quad splits
 * deterministically along the first-to-third diagonal (corners 0-2) into
 * two triangles. {@link buildSurfaceCellFaces} is that joiner, exported
 * for S02 (parametric loft) reuse. Collapsed cells (zero-length edge or
 * near-zero Newell area, using the generatedMesh tolerances
 * `1e-7 * d` / `1e-10 * d^2` with `d = max(1, cell bbox diagonal)`) and
 * reversed cells (opposite edges crossing in the cell plane — a bow-tie)
 * reject before publication with a coded {@link ControlSurfaceError}.
 *
 * Counts are exact arithmetic and preflighted BEFORE any interpolation:
 * samples = (wrapU ? uSegments : uSegments + 1) *
 * (wrapV ? vSegments : vSegments + 1); cells = uSegments * vSegments;
 * faces and corners are charged at the worst case (every cell split:
 * 2 faces, 6 corners per cell). The builder also refuses grids whose
 * worst-case counts exceed the generated-mesh caps
 * (8,192 vertices / 4,096 faces / 16,384 corners) before sampling; the
 * edit planner preflights the shared expansion ledger first.
 */

import {
  buildGeneratedPart,
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Quaternion, Rgba, Vec3 } from '../document'
import {
  evaluateVectorProfile,
  validateVectorKnots,
  type InterpolationMode,
  type VectorKnot,
} from './profileMath'

export type { Triple }

/** Interpolation modes accepted by `create-surface` (design S01). */
export type SurfaceInterpolationMode = Extract<InterpolationMode, 'linear' | 'catmull-rom'>

/** The `interpolation` enum values, in declaration order. */
export const SURFACE_INTERPOLATION_VALUES = ['linear', 'catmull-rom'] as const

/** Controls per axis (rows and columns), inclusive (design S01). */
export const MIN_SURFACE_CONTROL_AXIS = 2
export const MAX_SURFACE_CONTROL_AXIS = 32

/** Sample intervals per axis, inclusive (design B axial bound). */
export const MIN_SURFACE_SEGMENTS = 1
export const MAX_SURFACE_SEGMENTS = 256

/** Minimum controls/samples on a wrapped axis (design S01). */
export const MIN_WRAPPED_SURFACE_AXIS = 3

/** Caller-facing control-surface dimensions; wraps/interpolation default off/linear. */
export interface ControlSurfaceInput {
  /** Rectangular control net indexed `points[u][v]` of finite triples. */
  points: readonly (readonly Triple[])[]
  /** Sample intervals along U: integer 1..256 (>= 3 when wrapU). */
  uSegments: number
  /** Sample intervals along V: integer 1..256 (>= 3 when wrapV). */
  vSegments: number
  /** Join U samples by index modulo the U sample count (no endpoint repeat). */
  wrapU?: boolean
  /** Join V samples by index modulo the V sample count (no endpoint repeat). */
  wrapV?: boolean
  /** `linear` (piecewise bilinear) or `catmull-rom` (tensor-product cubic). */
  interpolation?: SurfaceInterpolationMode
}

/** Control-surface dimensions with defaults resolved and points deep-copied. */
export interface NormalizedControlSurfaceSpec extends Required<
  Omit<ControlSurfaceInput, 'points'>
> {
  points: Triple[][]
}

export type ControlSurfaceIssueCode =
  | 'invalid-surface-points'
  | 'invalid-surface-interpolation'
  | 'invalid-surface-wrap'
  | 'invalid-surface-segments'
  | 'collapsed-surface-cell'
  | 'reversed-surface-cell'
  | 'invalid-surface-sample'
  | 'expansion-budget-exceeded'

/** Coded builder rejection; the planner maps `code` onto its issue union. */
export class ControlSurfaceError extends Error {
  readonly code: ControlSurfaceIssueCode
  /** Field the rejection belongs to (`points`, `uSegments`, ...). */
  readonly field: string

  constructor(code: ControlSurfaceIssueCode, field: string, message: string) {
    super(message)
    this.name = 'ControlSurfaceError'
    this.code = code
    this.field = field
  }
}

function fail(field: string, message: string): never {
  throw new Error(`invalid control surface ${field}: ${message}`)
}

/**
 * Resolve defaults and validate the grid shape, segment counts, wrap
 * minima and interpolation mode. Throws an `Error` naming the offending
 * field (`points[u][v][k]`, `wrapV`, ...); the edit planner only calls
 * this after DSL validation, so a throw there is unreachable, while
 * TypeScript callers get the same contract the DSL enforces.
 */
export function normalizeControlSurfaceSpec(
  input: ControlSurfaceInput,
): NormalizedControlSurfaceSpec {
  const { points } = input
  if (!Array.isArray(points) || points.length < MIN_SURFACE_CONTROL_AXIS || points.length > MAX_SURFACE_CONTROL_AXIS) {
    fail(
      'points',
      `expected ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} rows (u controls); got ${Array.isArray(points) ? points.length : typeof points}`,
    )
  }
  const rows = points.length
  let cols = -1
  const copied: Triple[][] = []
  for (let u = 0; u < rows; u += 1) {
    const row = points[u]
    if (!Array.isArray(row) || row.length < MIN_SURFACE_CONTROL_AXIS || row.length > MAX_SURFACE_CONTROL_AXIS) {
      fail(
        `points[${u}]`,
        `expected ${MIN_SURFACE_CONTROL_AXIS}-${MAX_SURFACE_CONTROL_AXIS} columns (v controls); got ${Array.isArray(row) ? row.length : typeof row}`,
      )
    }
    if (cols === -1) cols = row.length
    if (row.length !== cols) {
      fail(`points[${u}]`, `ragged control net: expected ${cols} columns like the first row; got ${row.length}`)
    }
    const copiedRow: Triple[] = []
    for (let v = 0; v < row.length; v += 1) {
      const point: unknown = row[v]
      if (!Array.isArray(point) || point.length !== 3) {
        fail(`points[${u}][${v}]`, 'expected an [x, y, z] triple')
      }
      for (let k = 0; k < 3; k += 1) {
        const entry: unknown = point[k]
        if (typeof entry !== 'number' || !Number.isFinite(entry)) {
          fail(`points[${u}][${v}][${k}]`, `expected a finite number; got ${String(entry)}`)
        }
      }
      copiedRow.push([point[0], point[1], point[2]])
    }
    copied.push(copiedRow)
  }
  for (const field of ['uSegments', 'vSegments'] as const) {
    const value = input[field]
    if (
      !Number.isSafeInteger(value) ||
      value < MIN_SURFACE_SEGMENTS ||
      value > MAX_SURFACE_SEGMENTS
    ) {
      fail(
        field,
        `expected a safe integer in the ${MIN_SURFACE_SEGMENTS}-${MAX_SURFACE_SEGMENTS} range; got ${String(value)}`,
      )
    }
  }
  const wrapU = input.wrapU ?? false
  const wrapV = input.wrapV ?? false
  if (wrapU && (rows < MIN_WRAPPED_SURFACE_AXIS || input.uSegments < MIN_WRAPPED_SURFACE_AXIS)) {
    fail(
      'wrapU',
      `a wrapped U axis needs at least ${MIN_WRAPPED_SURFACE_AXIS} controls and ${MIN_WRAPPED_SURFACE_AXIS} samples; got ${rows} controls and ${input.uSegments} segments`,
    )
  }
  if (wrapV && (cols < MIN_WRAPPED_SURFACE_AXIS || input.vSegments < MIN_WRAPPED_SURFACE_AXIS)) {
    fail(
      'wrapV',
      `a wrapped V axis needs at least ${MIN_WRAPPED_SURFACE_AXIS} controls and ${MIN_WRAPPED_SURFACE_AXIS} samples; got ${cols} controls and ${input.vSegments} segments`,
    )
  }
  const interpolation = input.interpolation ?? 'linear'
  if (!(SURFACE_INTERPOLATION_VALUES as readonly string[]).includes(interpolation)) {
    fail(
      'interpolation',
      `expected one of ${SURFACE_INTERPOLATION_VALUES.join(', ')}; got ${String(interpolation)}`,
    )
  }
  return {
    points: copied,
    uSegments: input.uSegments,
    vSegments: input.vSegments,
    wrapU,
    wrapV,
    interpolation,
  }
}

/**
 * Exact topology counts for a normalized spec, pure arithmetic on the
 * resolution fields — callers preflight budgets with this before any
 * vertex array is allocated. `faces`/`corners` charge the worst case
 * (every cell split into two triangles).
 */
export function countControlSurfaceGeometry(spec: NormalizedControlSurfaceSpec): {
  vertices: number
  faces: number
  corners: number
  cells: number
  uSamples: number
  vSamples: number
} {
  const uSamples = spec.wrapU ? spec.uSegments : spec.uSegments + 1
  const vSamples = spec.wrapV ? spec.vSegments : spec.vSegments + 1
  const cells = spec.uSegments * spec.vSegments
  return {
    vertices: uSamples * vSamples,
    faces: 2 * cells,
    corners: 6 * cells,
    cells,
    uSamples,
    vSamples,
  }
}

function axisSamples(
  values: readonly Triple[],
  segments: number,
  wrap: boolean,
  mode: SurfaceInterpolationMode,
): Triple[] {
  if (wrap) {
    const n = values.length
    const samples: Triple[] = []
    for (let i = 0; i < segments; i += 1) {
      const s = (i * n) / segments
      const base = Math.floor(s)
      const frac = s - base
      const at = (offset: number) => values[(((base + offset) % n) + n) % n]
      const knots: VectorKnot[] = [
        { t: 0, value: [...at(-1)] },
        { t: 1 / 3, value: [...at(0)] },
        { t: 2 / 3, value: [...at(1)] },
        { t: 1, value: [...at(2)] },
      ]
      const value = evaluateVectorProfile(knots, mode, (1 + frac) / 3)
      samples.push([value[0], value[1], value[2]])
    }
    return samples
  }
  const knots: VectorKnot[] = values.map((value, index) => ({
    t: index / (values.length - 1),
    value: [...value],
  }))
  const found = validateVectorKnots(knots)
  if (found) fail('points', found.message)
  const samples: Triple[] = []
  for (let i = 0; i <= segments; i += 1) {
    const value = evaluateVectorProfile(knots, mode, i / segments)
    samples.push([value[0], value[1], value[2]])
  }
  return samples
}

type Vec = { x: number; y: number; z: number }

const sub = (a: Triple, b: Triple): Vec => ({ x: a[0] - b[0], y: a[1] - b[1], z: a[2] - b[2] })
const cross = (a: Vec, b: Vec): Vec => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y + a.z * b.z
const length = (a: Vec): number => Math.hypot(a.x, a.y, a.z)

/** Newell normal of an ordered quad (its length is the double area when planar). */
function newell(corners: readonly Triple[]): Vec {
  let nx = 0
  let ny = 0
  let nz = 0
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i]
    const b = corners[(i + 1) % corners.length]
    nx += (a[1] - b[1]) * (a[2] + b[2])
    ny += (a[2] - b[2]) * (a[0] + b[0])
    nz += (a[0] - b[0]) * (a[1] + b[1])
  }
  return { x: nx, y: ny, z: nz }
}

interface Projected {
  x: number
  y: number
}

function cross2(a: Projected, b: Projected, c: Projected): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function onSegmentInclusive(p: Projected, q: Projected, r: Projected, eps: number): boolean {
  return (
    q.x >= Math.min(p.x, r.x) - eps &&
    q.x <= Math.max(p.x, r.x) + eps &&
    q.y >= Math.min(p.y, r.y) - eps &&
    q.y <= Math.max(p.y, r.y) + eps
  )
}

function segmentsIntersectInclusive(
  a: Projected,
  b: Projected,
  c: Projected,
  d: Projected,
  crossEps: number,
  coordinateEps: number,
): boolean {
  const orient = (p: Projected, q: Projected, r: Projected): number => {
    const value = cross2(p, q, r)
    return value > crossEps ? 1 : value < -crossEps ? -1 : 0
  }
  const o1 = orient(a, b, c)
  const o2 = orient(a, b, d)
  const o3 = orient(c, d, a)
  const o4 = orient(c, d, b)
  if (o1 * o2 < 0 && o3 * o4 < 0) return true
  if (o1 === 0 && onSegmentInclusive(a, c, b, coordinateEps)) return true
  if (o2 === 0 && onSegmentInclusive(c, a, d, coordinateEps)) return true
  if (o3 === 0 && onSegmentInclusive(c, b, d, coordinateEps)) return true
  if (o4 === 0 && onSegmentInclusive(c, b, d, coordinateEps)) return true
  return false
}

/** Dominant-axis projection used by the generatedMesh loop checks. */
function project(corners: readonly Triple[], normal: Vec): Projected[] {
  const ax = Math.abs(normal.x)
  const ay = Math.abs(normal.y)
  const az = Math.abs(normal.z)
  return corners.map((p) =>
    ax >= ay && ax >= az
      ? { x: p[2], y: p[1] }
      : ay >= az
        ? { x: p[0], y: p[2] }
        : { x: p[0], y: p[1] },
  )
}

/**
 * Validate one sampled cell and return its face loops: one quad when the
 * corners are planar (Newell-plane deviation within the generatedMesh
 * length tolerance), otherwise two triangles split along the
 * first-to-third diagonal (corners 0-2). Throws a coded
 * {@link ControlSurfaceError} on a collapsed cell (zero-length edge,
 * near-zero area) or a reversed planar cell (opposite edges crossing —
 * the loop is a bow-tie in its own plane). Exported for S02 loft cells.
 */
export function buildSurfaceCellFaces(
  quadIndices: readonly [number, number, number, number],
  corners: readonly [Triple, Triple, Triple, Triple],
): number[][] {
  const [a, b, c, d] = corners
  const minX = Math.min(a[0], b[0], c[0], d[0])
  const maxX = Math.max(a[0], b[0], c[0], d[0])
  const minY = Math.min(a[1], b[1], c[1], d[1])
  const maxY = Math.max(a[1], b[1], c[1], d[1])
  const minZ = Math.min(a[2], b[2], c[2], d[2])
  const maxZ = Math.max(a[2], b[2], c[2], d[2])
  const diag = Math.max(1, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ))
  const lengthTolerance = 1e-7 * diag
  const doubleAreaTolerance = 1e-10 * diag * diag

  const edges: Array<[Triple, Triple]> = [
    [a, b],
    [b, c],
    [c, d],
    [d, a],
  ]
  for (const [p, q] of edges) {
    if (length(sub(q, p)) < lengthTolerance) {
      throw new ControlSurfaceError(
        'collapsed-surface-cell',
        'points',
        'collapsed surface cell: a cell edge has zero length',
      )
    }
  }

  // Reversal: opposite edges crossing in the cell plane. The reference
  // normal comes from the (b-a) x (d-a) fan, which stays meaningful for a
  // bow-tie whose Newell normal cancels to zero. The crossing test only
  // applies when the corners are coplanar with that fan plane: for a
  // warped cell the split below emits two triangles, and opposite edges
  // crossing in projection alone does not mean they cross in 3D.
  const fan = cross(sub(b, a), sub(d, a))
  const fanLength = length(fan)
  const reference = fanLength > doubleAreaTolerance ? fan : newell(corners)
  const referenceLength = length(reference)
  const fanPlanar =
    referenceLength > 0 &&
    corners.every(
      (corner) =>
        Math.abs(dot(sub(corner, a), reference)) / referenceLength <= lengthTolerance,
    )
  if (fanPlanar) {
    const projected = project(corners, reference)
    const crossEps = 1e-12 * diag * diag
    const coordinateEps = 1e-9 * diag
    const oppositeCross =
      segmentsIntersectInclusive(projected[0], projected[1], projected[2], projected[3], crossEps, coordinateEps) ||
      segmentsIntersectInclusive(projected[1], projected[2], projected[3], projected[0], crossEps, coordinateEps)
    if (oppositeCross) {
      throw new ControlSurfaceError(
        'reversed-surface-cell',
        'points',
        'reversed surface cell: opposite cell edges cross (bow-tie loop)',
      )
    }
  }

  const normal = newell(corners)
  const normalLength = length(normal)
  if (normalLength < doubleAreaTolerance) {
    throw new ControlSurfaceError(
      'collapsed-surface-cell',
      'points',
      'collapsed surface cell: near-zero double area',
    )
  }
  const unit: Vec = {
    x: normal.x / normalLength,
    y: normal.y / normalLength,
    z: normal.z / normalLength,
  }
  for (const corner of corners) {
    if (Math.abs(dot(sub(corner, a), unit)) > lengthTolerance) {
      return [
        [quadIndices[0], quadIndices[1], quadIndices[2]],
        [quadIndices[0], quadIndices[2], quadIndices[3]],
      ]
    }
  }
  return [[...quadIndices]]
}

/**
 * Sample a normalized spec into an indexed mesh: vertices in U-major
 * order (`index = uSample * vSamples + vSample`), cells wound in
 * increasing U then V with modular indices on wrapped axes. Throws
 * {@link ControlSurfaceError} for over-budget worst-case counts,
 * nonfinite samples, collapsed cells and reversed cells — all checked
 * before the mesh is returned.
 */
export function sampleControlSurface(spec: NormalizedControlSurfaceSpec): {
  vertices: Triple[]
  cells: Array<readonly [number, number, number, number]>
} {
  const counts = countControlSurfaceGeometry(spec)
  if (
    counts.vertices > MAX_GENERATED_MESH_VERTICES ||
    counts.faces > MAX_GENERATED_MESH_FACES ||
    counts.corners > MAX_GENERATED_MESH_CORNERS
  ) {
    throw new ControlSurfaceError(
      'expansion-budget-exceeded',
      'uSegments',
      `control surface would generate ${counts.vertices} vertices and up to ${counts.faces} faces (worst-case splits), exceeding the generated-mesh caps (${MAX_GENERATED_MESH_VERTICES} vertices, ${MAX_GENERATED_MESH_FACES} faces, ${MAX_GENERATED_MESH_CORNERS} corners)`,
    )
  }
  // Rows first: sample along V for each U control row.
  const rowSampled: Triple[][] = spec.points.map((row) =>
    axisSamples(row, spec.vSegments, spec.wrapV, spec.interpolation),
  )
  // Then columns: sample along U for each V sample.
  const columns: Triple[][] = []
  for (let v = 0; v < counts.vSamples; v += 1) {
    columns.push(
      axisSamples(
        rowSampled.map((row) => row[v]),
        spec.uSegments,
        spec.wrapU,
        spec.interpolation,
      ),
    )
  }
  const vertices: Triple[] = []
  for (let u = 0; u < counts.uSamples; u += 1) {
    for (let v = 0; v < counts.vSamples; v += 1) {
      const point = columns[v][u]
      for (let k = 0; k < 3; k += 1) {
        if (!Number.isFinite(point[k])) {
          throw new ControlSurfaceError(
            'invalid-surface-sample',
            'points',
            'control surface sample is nonfinite',
          )
        }
      }
      vertices.push([point[0], point[1], point[2]])
    }
  }
  const index = (u: number, v: number): number =>
    ((u % counts.uSamples) + counts.uSamples) % counts.uSamples * counts.vSamples +
    (((v % counts.vSamples) + counts.vSamples) % counts.vSamples)
  const cells: Array<readonly [number, number, number, number]> = []
  for (let u = 0; u < spec.uSegments; u += 1) {
    for (let v = 0; v < spec.vSegments; v += 1) {
      cells.push([index(u, v), index(u, v + 1), index(u + 1, v + 1), index(u + 1, v)])
    }
  }
  for (const cell of cells) {
    const corners = cell.map((idx) => vertices[idx]) as [Triple, Triple, Triple, Triple]
    buildSurfaceCellFaces(cell, corners)
  }
  return { vertices, cells }
}

/**
 * Build the indexed surface mesh for a normalized spec: sampled vertices
 * plus per-cell faces (planar quads preserved, nonplanar cells split
 * along corners 0-2). `smoothShading` tags every face when true.
 */
export function buildControlSurfaceIndexedMesh(
  spec: NormalizedControlSurfaceSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const sampled = sampleControlSurface(spec)
  const smooth = options.smoothShading === true
  const faces: MeshFaceInput[] = []
  for (const cell of sampled.cells) {
    const corners = cell.map((idx) => sampled.vertices[idx]) as [
      Triple,
      Triple,
      Triple,
      Triple,
    ]
    for (const loop of buildSurfaceCellFaces(cell, corners)) {
      faces.push(smooth ? { indices: loop, smoothShading: true } : { indices: loop })
    }
  }
  return { vertices: sampled.vertices, faces }
}

/** Placement + appearance for a built control-surface part. */
export interface CreateControlSurfacePartOptions extends ControlSurfaceInput {
  /** Owning part id (caller-chosen or planner-generated). */
  id: string
  /** Display name; defaults to "Surface". */
  name?: string
  parentGroupId?: string | null
  /** Parent-local pivot position (required, as add-part). */
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags every face smooth when true; defaults to flat. */
  smoothShading?: boolean
  /** Document-wide occupied ids so element-id prefixes stay unique. */
  occupiedIds?: Iterable<string>
  /** Issue-path root for generatedMesh failures (planner command path). */
  path?: string
}

/**
 * Validate a control-surface spec and build the complete native part via
 * the shared generatedMesh gate. Geometry rejections (collapsed or
 * reversed cells, over-budget worst-case counts, nonfinite samples)
 * return the first issue and no part, addressed at `${path}.points`
 * (or `.uSegments` for the budget preflight).
 */
export function createControlSurfacePart(
  options: CreateControlSurfacePartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeControlSurfaceSpec(options)
  let indexed: { vertices: Triple[]; faces: MeshFaceInput[] }
  try {
    indexed = buildControlSurfaceIndexedMesh(spec, { smoothShading: options.smoothShading })
  } catch (error) {
    if (error instanceof ControlSurfaceError) {
      const prefix = options.path ?? ''
      const suffix =
        error.code === 'expansion-budget-exceeded' ? 'uSegments' : error.field
      return {
        ok: false,
        issues: [
          {
            reason:
              error.code === 'expansion-budget-exceeded'
                ? 'expansion-budget-exceeded'
                : 'invalid-topology',
            path: prefix === '' ? suffix : `${prefix}.${suffix}`,
            message: error.message,
          },
        ],
      }
    }
    throw error
  }
  return buildGeneratedPart(
    {
      name: options.name ?? 'Surface',
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
      baseColor: options.baseColor,
      vertices: indexed.vertices,
      faces: indexed.faces,
    },
    {
      id: options.id,
      parentGroupId: options.parentGroupId ?? null,
      occupiedIds: options.occupiedIds,
      path: options.path,
    },
  )
}
