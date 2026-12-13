/**
 * D06: editable airfoil sections with a tapered span for the strict
 * `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: the section is sampled once into
 * two corresponding loft rings and built through the shared capped loft
 * core (`createLoftMesh` / `countLoftGeometry`, two stations, one ngon cap
 * per end), then passed through the `generatedMesh` gate so the result is
 * an ordinary editable native part (deterministic element ids, topology
 * checks, one undo in the planner). Legacy `loft-profile` is untouched.
 *
 * Section (design D06): `segments` intervals (4..15) at `t = i/segments`,
 * `x = t * chord`, camber centre `4 * camber * t * (1 - t)` and half
 * thickness `0.5 * thickness * sin(pi * t)`. The upper and lower runs
 * share the leading-edge `(0, 0)` and trailing-edge `(chord, 0)` vertices:
 * each endpoint is emitted exactly once (endpoints are snapped to the
 * chord line, so `sin(pi)` never leaves a residue), giving a loop of
 * `2 * segments` points. The loop runs counter-clockwise — lower surface
 * leading-to-trailing edge, then the upper surface back — so its signed
 * area is positive and the shared loft winds outward.
 *
 * Span: the root ring sits at `z = -span/2` and the tip ring at
 * `z = +span/2` (span centred on the origin, loft along +Z). The tip ring
 * is the root section scaled by `tipScale` (finite, > 0) about the local
 * chord midpoint `(chord/2, 0)` — the midpoint of the leading-to-trailing
 * edge line — in both x and y, so tip chord, thickness and camber all
 * scale by `tipScale` while the midpoint itself stays fixed.
 *
 * Counts (exact, arithmetic over the loop length `L = 2 * segments`):
 * vertices `2L`, faces `L + 2` (one quad band per loop edge plus two cap
 * ngons), corners `6L`. At the maximum `segments = 15` the loop has 30
 * points, inside the 32-corner native face cap the two caps must fit.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Mesh, Quaternion, Rgba, Vec3 } from '../document'
import {
  countLoftGeometry,
  createLoftMesh,
  validateLoftStations,
  type LoftStation,
  type SweepSectionPoint,
} from '../primitives'

/** The `create-shape` variant name added by D06. */
export const AIRFOIL_SHAPE = 'airfoil' as const
export type AirfoilShape = typeof AIRFOIL_SHAPE

/** Chord sampling intervals per surface, inclusive (design D06: 4-15). */
export const MIN_AIRFOIL_SEGMENTS = 4
export const MAX_AIRFOIL_SEGMENTS = 15

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

function requireFinite(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failSpec(field, `expected a finite number; got ${String(value)}`)
  }
}

/** Caller-facing airfoil dimensions. */
export interface AirfoilInput {
  /** Chord length along +X from the leading edge: finite and > 0. */
  chord: number
  /** Maximum (centre) thickness: finite and > 0. */
  thickness: number
  /** Signed camber: finite, any sign (0 is symmetric, + bows toward +Y). */
  camber: number
  /** Span along Z, centred on the origin: finite and > 0. */
  span: number
  /** Tip section scale about the chord midpoint: finite and > 0. */
  tipScale: number
  /** Chord sampling intervals per surface: integer 4..15. */
  segments: number
}

/** Airfoil dimensions with every check applied. */
export interface NormalizedAirfoilSpec extends AirfoilInput {
  shape: typeof AIRFOIL_SHAPE
}

/** Resolve and validate an airfoil spec. */
export function normalizeAirfoilSpec(input: AirfoilInput): NormalizedAirfoilSpec {
  requirePositive('chord', input.chord)
  requirePositive('thickness', input.thickness)
  requireFinite('camber', input.camber)
  requirePositive('span', input.span)
  requirePositive('tipScale', input.tipScale)
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_AIRFOIL_SEGMENTS ||
    input.segments > MAX_AIRFOIL_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_AIRFOIL_SEGMENTS}-${MAX_AIRFOIL_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  return { shape: AIRFOIL_SHAPE, ...input }
}

/**
 * One sampled section point at parameter `t` on the lower (`sign = -1`) or
 * upper (`sign = +1`) surface. The endpoints snap exactly onto the chord
 * line — both surfaces share `(0, 0)` at `t = 0` and `(chord, 0)` at
 * `t = 1` — so no surface run ever emits a coincident duplicate endpoint.
 */
function surfacePoint(
  spec: NormalizedAirfoilSpec,
  t: number,
  sign: 1 | -1,
): SweepSectionPoint {
  if (t === 0) return { x: 0, y: 0 }
  if (t === 1) return { x: spec.chord, y: 0 }
  const centre = 4 * spec.camber * t * (1 - t)
  const halfThickness = 0.5 * spec.thickness * Math.sin(Math.PI * t)
  return { x: t * spec.chord, y: centre + sign * halfThickness }
}

/**
 * The CCW section loop (`2 * segments` points): the lower surface from the
 * leading edge to the trailing edge, then the upper surface back from the
 * trailing edge to just short of the leading edge. Exactly one vertex
 * sits at each end of the section.
 */
export function airfoilSectionPoints(
  spec: NormalizedAirfoilSpec,
): SweepSectionPoint[] {
  const points: SweepSectionPoint[] = []
  for (let i = 0; i <= spec.segments; i += 1) {
    points.push(surfacePoint(spec, i / spec.segments, -1))
  }
  for (let i = spec.segments - 1; i >= 1; i -= 1) {
    points.push(surfacePoint(spec, i / spec.segments, 1))
  }
  return points
}

/** Scale one section point about the chord midpoint `(chord/2, 0)`. */
function scaleAboutChordMidpoint(
  spec: NormalizedAirfoilSpec,
  point: SweepSectionPoint,
): SweepSectionPoint {
  const midX = spec.chord / 2
  return {
    x: midX + spec.tipScale * (point.x - midX),
    y: spec.tipScale * point.y,
  }
}

/**
 * The two corresponding loft stations: root at `z = -span/2` with the
 * sampled section, tip at `z = +span/2` with the section scaled by
 * `tipScale` about the chord midpoint. Correspondence is by loop index.
 */
export function airfoilStations(spec: NormalizedAirfoilSpec): LoftStation[] {
  const root = airfoilSectionPoints(spec)
  return [
    { z: -spec.span / 2, points: root },
    {
      z: spec.span / 2,
      points: root.map((point) => scaleAboutChordMidpoint(spec, point)),
    },
  ]
}

/**
 * Exact topology counts for a normalized spec, via the shared loft counter
 * (vertices/faces) plus the exact per-face corner sum (quad bands 4, cap
 * ngons loop length each). Pure arithmetic over the compiled stations
 * (at most 30 points) — safe to preflight budgets before building a mesh.
 */
export function countAirfoilGeometry(spec: NormalizedAirfoilSpec): {
  vertices: number
  faces: number
  corners: number
  loopPoints: number
} {
  const stations = airfoilStations(spec)
  const loopPoints = stations[0].points.length
  const loft = countLoftGeometry({ stations, caps: true })
  return {
    vertices: loft.vertices,
    faces: loft.faces,
    corners: 4 * loopPoints + 2 * loopPoints,
    loopPoints,
  }
}

type MeshLike = {
  vertices: ReadonlyArray<{ id: string; position: Vec3 }>
  faces: ReadonlyArray<{ vertexIds: readonly string[]; baseColor?: Rgba; smoothShading?: boolean }>
}

/** Convert a loft-core mesh to generatedMesh indexed input, preserving order, colour and smooth flags. */
function loftMeshToIndexed(mesh: MeshLike): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const indexById = new Map<string, number>()
  const vertices: Triple[] = mesh.vertices.map((vertex, index) => {
    indexById.set(vertex.id, index)
    return [vertex.position.x, vertex.position.y, vertex.position.z]
  })
  const faces: MeshFaceInput[] = mesh.faces.map((face) => {
    const indices = face.vertexIds.map((id) => {
      const index = indexById.get(id)
      if (index === undefined) throw new Error(`loft mesh references unknown vertex ${id}`)
      return index
    })
    return {
      indices,
      ...(face.baseColor !== undefined ? { baseColor: [...face.baseColor] as Rgba } : {}),
      ...(face.smoothShading === true ? { smoothShading: true } : {}),
    }
  })
  return { vertices, faces }
}

/**
 * Build the indexed airfoil mesh for a normalized spec through the shared
 * capped loft core (`caps: true`: start cap reversed, end cap forward).
 * Band faces take the smooth flag when requested; caps stay flat.
 */
export function buildAirfoilIndexedMesh(
  spec: NormalizedAirfoilSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const stations = airfoilStations(spec)
  const issue = validateLoftStations(stations)
  if (issue !== null) {
    throw new Error(`invalid airfoil section: ${issue.message}`)
  }
  const mesh: Mesh = createLoftMesh({
    idPrefix: 'airfoil',
    stations,
    caps: true,
    smoothShading: options.smoothShading,
  })
  return loftMeshToIndexed(mesh)
}

/** Placement + appearance shared by the airfoil part builder. */
export interface AirfoilPartPlacement {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags loft band faces smooth; caps stay flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Placement + airfoil dimensions for {@link createAirfoilPart}. */
export interface CreateAirfoilPartOptions extends AirfoilInput, AirfoilPartPlacement {}

/** Validate an airfoil spec and build the complete native part. */
export function createAirfoilPart(
  options: CreateAirfoilPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeAirfoilSpec(options)
  const indexed = buildAirfoilIndexedMesh(spec, { smoothShading: options.smoothShading })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Airfoil',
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
