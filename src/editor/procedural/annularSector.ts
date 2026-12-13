/**
 * D08: solid annular sectors for the strict `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: a concentric-loop builder
 * around +Y. Each angular station carries four shared corners —
 * bottom-inner, bottom-outer, top-inner, top-outer — reused by the
 * top, bottom, inner-wall and outer-wall quads of both neighbouring
 * intervals, so corners are never duplicated per face. Height is
 * centred on the origin (`y` in `[-height/2, height/2]`), angle 0 is
 * +X increasing toward +Z, station `i` sits at
 * `spanDegrees * i / segments`.
 *
 * Topology is counted separately for partial and full spans:
 *
 * - partial (`spanDegrees < 360`): `segments + 1` stations and both
 *   radial ends closed by one quad each;
 * - full (`spanDegrees = 360`): `segments` stations welded by index
 *   (the last interval wraps to station 0), no duplicated seam ring
 *   and no coincident end caps.
 *
 * Winding faces outward everywhere: top `+Y`, bottom `-Y`, outer wall
 * radially out, inner wall toward the axis (into the cavity), and
 * each radial end cap along its outward tangential direction.
 *
 * Counts (exact): stations `S = segments + 1` (partial) or `segments`
 * (full); vertices `4S`; faces `4 * segments + 2` (partial) or
 * `4 * segments` (full); corners `16 * segments + 8` (partial) or
 * `16 * segments` (full). Every face is a planar quad.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Quaternion, Rgba, Vec3 } from '../document'

/** The `create-shape` variant name added by D08. */
export const ANNULAR_SECTOR_SHAPE = 'annular-sector' as const
export type AnnularSectorShape = typeof ANNULAR_SECTOR_SHAPE

/** Angular intervals around +Y, inclusive (design D08: 1-256). */
export const MIN_ANNULAR_SEGMENTS = 1
export const MAX_ANNULAR_SEGMENTS = 256

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

/** Snap trig residue at the axes so seam/endpoints are exact. */
function snapTrig(value: number): number {
  return Math.abs(value) < 1e-15 ? 0 : value
}

/** Caller-facing annular-sector dimensions. */
export interface AnnularSectorInput {
  /** Inner (bore) radius from the +Y axis: finite, > 0, < outerRadius. */
  innerRadius: number
  /** Outer radius from the +Y axis: finite, > 0, > innerRadius. */
  outerRadius: number
  /** Full height along +Y, centred on the origin: finite, > 0. */
  height: number
  /** Angular span in degrees: finite, 0 < span <= 360. */
  spanDegrees: number
  /** Angular intervals: integer 1..256, each strictly below 180 degrees. */
  segments: number
}

/** Annular-sector dimensions with every check applied. */
export interface NormalizedAnnularSectorSpec extends AnnularSectorInput {
  shape: typeof ANNULAR_SECTOR_SHAPE
}

/** Resolve and validate an annular-sector spec. */
export function normalizeAnnularSectorSpec(
  input: AnnularSectorInput,
): NormalizedAnnularSectorSpec {
  requirePositive('innerRadius', input.innerRadius)
  requirePositive('outerRadius', input.outerRadius)
  if (!(input.outerRadius > input.innerRadius)) {
    failSpec(
      'outerRadius',
      `expected outerRadius greater than innerRadius (${input.innerRadius}); got ${String(input.outerRadius)}`,
    )
  }
  requirePositive('height', input.height)
  if (
    typeof input.spanDegrees !== 'number' ||
    !Number.isFinite(input.spanDegrees) ||
    input.spanDegrees <= 0 ||
    input.spanDegrees > 360
  ) {
    failSpec(
      'spanDegrees',
      `expected a finite number in the (0, 360] range; got ${String(input.spanDegrees)}`,
    )
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_ANNULAR_SEGMENTS ||
    input.segments > MAX_ANNULAR_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_ANNULAR_SEGMENTS}-${MAX_ANNULAR_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  const interval = input.spanDegrees / input.segments
  if (!(interval < 180)) {
    failSpec(
      'segments',
      `expected each angular interval strictly below 180 degrees (spanDegrees/segments = ${interval}); increase segments`,
    )
  }
  return { shape: ANNULAR_SECTOR_SHAPE, ...input }
}

/** True when the span closes a complete ring (seam welded, no caps). */
export function isFullAnnularSector(spec: NormalizedAnnularSectorSpec): boolean {
  return spec.spanDegrees === 360
}

/** Angular station count: partial spans keep both end stations. */
export function annularSectorStationCount(spec: NormalizedAnnularSectorSpec): number {
  return isFullAnnularSector(spec) ? spec.segments : spec.segments + 1
}

/**
 * Exact topology counts for a normalized spec, counting partial and
 * full topology separately (see the module header).
 */
export function countAnnularSectorGeometry(spec: NormalizedAnnularSectorSpec): {
  vertices: number
  faces: number
  corners: number
} {
  const full = isFullAnnularSector(spec)
  const stations = annularSectorStationCount(spec)
  const faces = 4 * spec.segments + (full ? 0 : 2)
  return {
    vertices: 4 * stations,
    faces,
    corners: 4 * faces,
  }
}

/**
 * Build the indexed annular-sector mesh for a normalized spec.
 * Vertex order per station: bottom-inner, bottom-outer, top-inner,
 * top-outer. Face order per interval: top, bottom, outer wall, inner
 * wall; the two radial end caps (partial spans only) come last.
 * Band faces take the smooth flag when requested; radial caps stay
 * flat.
 */
export function buildAnnularSectorIndexedMesh(
  spec: NormalizedAnnularSectorSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const halfHeight = spec.height / 2
  const stations = annularSectorStationCount(spec)
  const full = isFullAnnularSector(spec)
  const vertices: Triple[] = []
  for (let i = 0; i < stations; i += 1) {
    const angle = ((spec.spanDegrees * i) / spec.segments) * (Math.PI / 180)
    const cos = snapTrig(Math.cos(angle))
    const sin = snapTrig(Math.sin(angle))
    vertices.push(
      [spec.innerRadius * cos, -halfHeight, spec.innerRadius * sin],
      [spec.outerRadius * cos, -halfHeight, spec.outerRadius * sin],
      [spec.innerRadius * cos, halfHeight, spec.innerRadius * sin],
      [spec.outerRadius * cos, halfHeight, spec.outerRadius * sin],
    )
  }
  // Corner offsets within a station.
  const BI = 0
  const BO = 1
  const TI = 2
  const TO = 3
  const at = (station: number, corner: number) => station * 4 + corner
  const smooth = options.smoothShading === true ? { smoothShading: true } : {}
  const faces: MeshFaceInput[] = []
  const intervals = spec.segments
  for (let i = 0; i < intervals; i += 1) {
    const a = i
    const b = full ? (i + 1) % stations : i + 1
    // Top (+Y): outer -> inner -> inner -> outer around the band.
    faces.push({ indices: [at(a, TO), at(a, TI), at(b, TI), at(b, TO)], ...smooth })
    // Bottom (-Y): reverse of the top loop.
    faces.push({ indices: [at(a, BO), at(b, BO), at(b, BI), at(a, BI)], ...smooth })
    // Outer wall: radially outward.
    faces.push({ indices: [at(a, BO), at(a, TO), at(b, TO), at(b, BO)], ...smooth })
    // Inner wall: toward the axis, into the cavity.
    faces.push({ indices: [at(a, BI), at(b, BI), at(b, TI), at(a, TI)], ...smooth })
  }
  if (!full) {
    const last = stations - 1
    // Start radial cap: outward is -tangent at angle 0.
    faces.push({ indices: [at(0, BO), at(0, BI), at(0, TI), at(0, TO)] })
    // End radial cap: outward is +tangent at the span end.
    faces.push({ indices: [at(last, BO), at(last, TO), at(last, TI), at(last, BI)] })
  }
  return { vertices, faces }
}

/** Placement + appearance shared by the annular-sector part builder. */
export interface AnnularSectorPartPlacement {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags top/bottom/wall band faces smooth; radial caps stay flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Placement + annular-sector dimensions for {@link createAnnularSectorPart}. */
export interface CreateAnnularSectorPartOptions
  extends AnnularSectorInput, AnnularSectorPartPlacement {}

/** Validate an annular-sector spec and build the complete native part. */
export function createAnnularSectorPart(
  options: CreateAnnularSectorPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeAnnularSectorSpec(options)
  const indexed = buildAnnularSectorIndexedMesh(spec, {
    smoothShading: options.smoothShading,
  })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Annular Sector',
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
