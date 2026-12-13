/**
 * D07: helical tube for the strict `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: the helix centreline is sampled
 * into a validated open sweep path and a circular section, then built
 * through the shared sweep core (`createSweepMesh` parallel-transport
 * frames / `countSweepGeometry`, caps on) and passed through the
 * `generatedMesh` gate, so the result is an ordinary editable native
 * part (deterministic element ids, topology checks, one undo in the
 * planner). Legacy `sweep-profile` and `create-arc` are untouched — a
 * complete or partial torus remains a `create-arc` command, not a new
 * `create-shape` variant.
 *
 * Centreline (design D07): `[r*cos a, pitch*a/(2*pi), r*sin a]` for
 * `a` from 0 to `2*pi*turns` in `steps` equal angular intervals, giving
 * `steps + 1` rings at independent heights. Angular order always
 * increases with `a` (`turns` is positive); the sign of the signed,
 * nonzero `pitch` alone sets the handedness — positive pitch rises
 * toward +Y, negative pitch descends — and never reverses the angular
 * sweep or the winding. The height is computed as
 * `pitch * turns * (i/steps)` (algebraically `pitch*a/(2*pi)`) so the
 * endpoints land exactly. `steps` is capped at 63 so the path stays
 * inside the shared 64-point sweep-path limit, and at least four
 * intervals per turn are required, which also keeps every bend far
 * below the sweep reversal limit; the sampled path and section are
 * still re-validated with the shared sweep rules before building.
 *
 * Section: a counter-clockwise circle of `tubeRadius` in the sweep
 * section plane (`segments` points, index 0 at `(tubeRadius, 0)`), so
 * the shared sweep winding faces outward for either pitch sign.
 *
 * Counts (exact): vertices `(steps + 1) * segments`; faces
 * `2 * steps * segments + 2`; corners `segments * (6 * steps + 2)`.
 * Each sweep band quad is warped on a curved centreline, so the
 * generated-mesh gate cannot keep it as one face: every band splits
 * deterministically along its first-to-third diagonal (corners 0-2)
 * into two triangles, the design-S rule for generated cells. The two
 * cap ngons are planar by construction and stay whole. The path is open
 * — even at integer turns the first and last rings are distinct
 * vertices at the same x/z and heights `0` / `pitch * turns`, never
 * welded, and both ends are capped.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Mesh, Quaternion, Rgba, Vec3 } from '../document'
import {
  countSweepGeometry,
  createSweepMesh,
  validateSweepPathPoints,
  validateSweepSectionPoints,
  type SweepSectionPoint,
} from '../primitives'

/** The `create-shape` variant name added by D07. */
export const HELIX_SHAPE = 'helix' as const
export type HelixShape = typeof HELIX_SHAPE

/** Helix path intervals along the centreline, inclusive (design D07: 3-63). */
export const MIN_HELIX_STEPS = 3
export const MAX_HELIX_STEPS = 63

/** Circular section points (sweep section limits), inclusive (design D07). */
export const MIN_HELIX_SEGMENTS = 3
export const MAX_HELIX_SEGMENTS = 32

/** Minimum centreline intervals per full turn (design D07: four). */
export const MIN_HELIX_STEPS_PER_TURN = 4

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

/** Snap trig residue at the axes so endpoints are exact, never duplicated. */
function snapTrig(value: number): number {
  return Math.abs(value) < 1e-15 ? 0 : value
}

/** Caller-facing helix dimensions. */
export interface HelixInput {
  /** Centreline radius from the +Y axis: finite and > 0. */
  radius: number
  /** Signed height gain per turn: finite and nonzero (sign = handedness). */
  pitch: number
  /** Turns along the centreline: finite and > 0 (fractional turns allowed). */
  turns: number
  /** Circular section radius: finite and > 0. */
  tubeRadius: number
  /** Centreline sampling intervals: integer 3..63, at least four per turn. */
  steps: number
  /** Circular section points: integer 3..32. */
  segments: number
}

/** Helix dimensions with every check applied. */
export interface NormalizedHelixSpec extends HelixInput {
  shape: typeof HELIX_SHAPE
}

/** Resolve and validate a helix spec. */
export function normalizeHelixSpec(input: HelixInput): NormalizedHelixSpec {
  requirePositive('radius', input.radius)
  if (typeof input.pitch !== 'number' || !Number.isFinite(input.pitch) || input.pitch === 0) {
    failSpec('pitch', `expected a finite nonzero number (signed); got ${String(input.pitch)}`)
  }
  requirePositive('turns', input.turns)
  requirePositive('tubeRadius', input.tubeRadius)
  if (
    !Number.isSafeInteger(input.steps) ||
    input.steps < MIN_HELIX_STEPS ||
    input.steps > MAX_HELIX_STEPS
  ) {
    failSpec(
      'steps',
      `expected a safe integer in the ${MIN_HELIX_STEPS}-${MAX_HELIX_STEPS} range; got ${String(input.steps)}`,
    )
  }
  if (input.steps < MIN_HELIX_STEPS_PER_TURN * input.turns) {
    failSpec(
      'steps',
      `expected at least ${MIN_HELIX_STEPS_PER_TURN} intervals per turn for ${input.turns} turns (steps >= ${MIN_HELIX_STEPS_PER_TURN * input.turns}); got ${input.steps}`,
    )
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_HELIX_SEGMENTS ||
    input.segments > MAX_HELIX_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_HELIX_SEGMENTS}-${MAX_HELIX_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  return { shape: HELIX_SHAPE, ...input }
}

/**
 * The sampled centreline: `steps + 1` points at equal angular intervals
 * `a = 2*pi*turns*i/steps`, `i = 0..steps`. The first point is exactly
 * `(radius, 0, 0)`; the last is at height `pitch * turns`. Angular
 * order increases for either pitch sign.
 */
export function helixPathPoints(spec: NormalizedHelixSpec): Vec3[] {
  const points: Vec3[] = []
  for (let i = 0; i <= spec.steps; i += 1) {
    const fraction = i / spec.steps
    const angle = 2 * Math.PI * spec.turns * fraction
    points.push({
      x: spec.radius * snapTrig(Math.cos(angle)),
      y: spec.pitch * spec.turns * fraction,
      z: spec.radius * snapTrig(Math.sin(angle)),
    })
  }
  return points
}

/**
 * The circular section: `segments` counter-clockwise points of radius
 * `tubeRadius` in the section plane, index 0 at `(tubeRadius, 0)`, no
 * duplicated seam point.
 */
export function helixSectionPoints(spec: NormalizedHelixSpec): SweepSectionPoint[] {
  const points: SweepSectionPoint[] = []
  for (let j = 0; j < spec.segments; j += 1) {
    const phi = (2 * Math.PI * j) / spec.segments
    points.push({
      x: spec.tubeRadius * snapTrig(Math.cos(phi)),
      y: spec.tubeRadius * snapTrig(Math.sin(phi)),
    })
  }
  return points
}

/**
 * Exact topology counts for a normalized spec. Vertices come from the
 * shared sweep counter (open path, caps on); each of its
 * `steps * segments` warped band quads splits into two triangles, so
 * faces are `2 * steps * segments + 2` and corners are two triangles
 * (6) per band quad plus `segments` per cap ngon.
 */
export function countHelixGeometry(spec: NormalizedHelixSpec): {
  vertices: number
  faces: number
  corners: number
} {
  const sweep = countSweepGeometry({
    path: helixPathPoints(spec),
    section: helixSectionPoints(spec),
    caps: true,
  })
  const bandQuads = sweep.faces - 2
  return {
    vertices: sweep.vertices,
    faces: 2 * bandQuads + 2,
    corners: 6 * bandQuads + 2 * spec.segments,
  }
}

type MeshLike = {
  vertices: ReadonlyArray<{ id: string; position: Vec3 }>
  faces: ReadonlyArray<{ vertexIds: readonly string[]; baseColor?: Rgba; smoothShading?: boolean }>
}

/** Convert a sweep-core mesh to generatedMesh indexed input, preserving order, colour and smooth flags. */
function sweepMeshToIndexed(mesh: MeshLike): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const indexById = new Map<string, number>()
  const vertices: Triple[] = mesh.vertices.map((vertex, index) => {
    indexById.set(vertex.id, index)
    return [vertex.position.x, vertex.position.y, vertex.position.z]
  })
  const faces: MeshFaceInput[] = mesh.faces.map((face) => {
    const indices = face.vertexIds.map((id) => {
      const index = indexById.get(id)
      if (index === undefined) throw new Error(`sweep mesh references unknown vertex ${id}`)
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
 * Build the indexed helix mesh for a normalized spec through the shared
 * sweep core (open path, deterministic parallel-transport frames, one
 * ngon cap per end). Band faces take the smooth flag when requested;
 * caps stay flat.
 */
export function buildHelixIndexedMesh(
  spec: NormalizedHelixSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const path = helixPathPoints(spec)
  const pathIssue = validateSweepPathPoints(path, false)
  if (pathIssue !== null) {
    throw new Error(`invalid helix path: ${pathIssue.message}`)
  }
  const section = helixSectionPoints(spec)
  const sectionIssue = validateSweepSectionPoints(section)
  if (sectionIssue !== null) {
    throw new Error(`invalid helix section: ${sectionIssue.message}`)
  }
  const mesh: Mesh = createSweepMesh({
    idPrefix: 'helix',
    path,
    section,
    closed: false,
    caps: true,
    smoothShading: options.smoothShading,
  })
  const indexed = sweepMeshToIndexed(mesh)
  // Split every warped band quad along its first-to-third diagonal
  // (corners 0-2); the two planar cap ngons stay whole. Band faces
  // are the first steps*segments faces in sweep order.
  const bandCount = spec.steps * spec.segments
  const faces: MeshFaceInput[] = []
  indexed.faces.forEach((face, index) => {
    if (index >= bandCount) {
      faces.push(face)
      return
    }
    const [a, b, c, d] = face.indices
    faces.push(
      { indices: [a, b, c], ...(face.baseColor !== undefined ? { baseColor: face.baseColor } : {}), ...(face.smoothShading === true ? { smoothShading: true } : {}) },
      { indices: [a, c, d], ...(face.baseColor !== undefined ? { baseColor: face.baseColor } : {}), ...(face.smoothShading === true ? { smoothShading: true } : {}) },
    )
  })
  return { vertices: indexed.vertices, faces }
}

/** Placement + appearance shared by the helix part builder. */
export interface HelixPartPlacement {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags sweep band faces smooth; caps stay flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Placement + helix dimensions for {@link createHelixPart}. */
export interface CreateHelixPartOptions extends HelixInput, HelixPartPlacement {}

/** Validate a helix spec and build the complete native part. */
export function createHelixPart(
  options: CreateHelixPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeHelixSpec(options)
  const indexed = buildHelixIndexedMesh(spec, { smoothShading: options.smoothShading })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Helix',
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
