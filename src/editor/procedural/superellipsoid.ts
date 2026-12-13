/**
 * D03: superellipsoid builder for the strict `create-shape` command.
 *
 * Pure, dependency-light geometry beside `primitives.ts`: counts and the
 * indexed mesh consume the same normalized spec, and the part is built
 * through the shared `generatedMesh` validation gate so the result is an
 * ordinary editable native part (deterministic element ids, topology
 * checks, one undo in the planner).
 *
 * Surface (design section D03): latitude phi runs from -PI/2 to PI/2 in
 * `rings` intervals and longitude theta wraps in `segments` intervals.
 * With half-dimensions a = width/2, b = depth/2, c = height/2:
 *
 *   x = a * sp(cos phi, latitudeExponent) * sp(sin theta, longitudeExponent)
 *   z = b * sp(cos phi, latitudeExponent) * sp(cos theta, longitudeExponent)
 *   y = c * sp(sin phi, latitudeExponent)
 *
 * where sp(v, e) = sign(v) * |v|^e is the signed power (near-axis trig
 * values snap to zero first so small exponents cannot amplify rounding).
 * Theta 0 sits at +Z (the stock sphere convention: x = sin, z = cos).
 * Both exponents at 1 yield a plain ellipsoid; exponents below 1 square
 * the silhouette off, above 1 pinch it.
 *
 * Topology: one shared vertex at each pole (+Y / -Y), `rings - 1`
 * intermediate latitude rings of `segments` vertices each, and a modular
 * (wrapped) seam — there is never a duplicated seam ring. Pole ends are
 * triangle fans; bands between intermediate rings are quads. Winding
 * follows the stock sphere, so face normals point outward.
 *
 * Counts (exact, arithmetic only — safe to preflight before allocation):
 * vertices = 2 + (rings - 1) * segments; faces = rings * segments;
 * corners = segments * (4 * rings - 2).
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Quaternion, Rgba, Vec3 } from '../document'

/** The only `create-shape` variant in v1 (design D03). */
export const SUPERELLIPSOID_SHAPE = 'superellipsoid' as const
export type SuperellipsoidShape = typeof SUPERELLIPSOID_SHAPE

/** Inclusive exponent range for both superellipsoid exponents (design D03). */
export const MIN_SUPERELLIPSOID_EXPONENT = 0.25
export const MAX_SUPERELLIPSOID_EXPONENT = 4

/** Longitude intervals (vertices per intermediate ring), inclusive. */
export const MIN_SUPERELLIPSOID_SEGMENTS = 3
export const MAX_SUPERELLIPSOID_SEGMENTS = 32

/** Latitude intervals pole-to-pole, inclusive. */
export const MIN_SUPERELLIPSOID_RINGS = 2
export const MAX_SUPERELLIPSOID_RINGS = 64

/** Caller-facing superellipsoid dimensions; exponents default to 1. */
export interface SuperellipsoidInput {
  /** Full X extent: finite and > 0. */
  width: number
  /** Full Y (pole-to-pole) extent: finite and > 0. */
  height: number
  /** Full Z extent: finite and > 0. */
  depth: number
  /** Latitude (vertical) roundness in [0.25, 4]; defaults to 1 (ellipsoid). */
  latitudeExponent?: number
  /** Longitude (horizontal) roundness in [0.25, 4]; defaults to 1. */
  longitudeExponent?: number
  /** Longitude intervals around +Y: integer 3..32. */
  segments: number
  /** Latitude intervals pole-to-pole: integer 2..64. */
  rings: number
}

/** Superellipsoid dimensions with exponent defaults resolved. */
export interface NormalizedSuperellipsoidSpec {
  width: number
  height: number
  depth: number
  latitudeExponent: number
  longitudeExponent: number
  segments: number
  rings: number
}

function failSpec(field: string, message: string): never {
  throw new Error(`invalid superellipsoid ${field}: ${message}`)
}

/**
 * Resolve exponent defaults and validate every dimension. Throws an
 * `Error` naming the offending field; the edit planner only calls this
 * after DSL validation, so a throw there is unreachable, while TypeScript
 * callers get the same contract the DSL enforces.
 */
export function normalizeSuperellipsoidSpec(
  input: SuperellipsoidInput,
): NormalizedSuperellipsoidSpec {
  for (const field of ['width', 'height', 'depth'] as const) {
    const value = input[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
    }
  }
  const latitudeExponent = input.latitudeExponent ?? 1
  const longitudeExponent = input.longitudeExponent ?? 1
  for (const [field, value] of [
    ['latitudeExponent', latitudeExponent],
    ['longitudeExponent', longitudeExponent],
  ] as const) {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < MIN_SUPERELLIPSOID_EXPONENT ||
      value > MAX_SUPERELLIPSOID_EXPONENT
    ) {
      failSpec(
        field,
        `expected a finite number in the ${MIN_SUPERELLIPSOID_EXPONENT}-${MAX_SUPERELLIPSOID_EXPONENT} range; got ${String(value)}`,
      )
    }
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_SUPERELLIPSOID_SEGMENTS ||
    input.segments > MAX_SUPERELLIPSOID_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_SUPERELLIPSOID_SEGMENTS}-${MAX_SUPERELLIPSOID_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  if (
    !Number.isSafeInteger(input.rings) ||
    input.rings < MIN_SUPERELLIPSOID_RINGS ||
    input.rings > MAX_SUPERELLIPSOID_RINGS
  ) {
    failSpec(
      'rings',
      `expected a safe integer in the ${MIN_SUPERELLIPSOID_RINGS}-${MAX_SUPERELLIPSOID_RINGS} range; got ${String(input.rings)}`,
    )
  }
  return {
    width: input.width,
    height: input.height,
    depth: input.depth,
    latitudeExponent,
    longitudeExponent,
    segments: input.segments,
    rings: input.rings,
  }
}

/**
 * Exact topology counts for a normalized spec. Pure arithmetic on the
 * resolution fields — callers preflight budgets with this before any
 * vertex or face array is allocated.
 */
export function countSuperellipsoidGeometry(spec: {
  segments: number
  rings: number
}): { vertices: number; faces: number; corners: number } {
  const { segments, rings } = spec
  return {
    vertices: 2 + (rings - 1) * segments,
    faces: rings * segments,
    corners: segments * (4 * rings - 2),
  }
}

/** Snap near-axis trig values to zero before the signed power (design S02). */
function snapTrig(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value
}

/** Signed power `sign(v) * |v|^e` over a snapped trig value. */
export function signedPower(value: number, exponent: number): number {
  const snapped = snapTrig(value)
  if (snapped === 0) return 0
  return Math.sign(snapped) * Math.abs(snapped) ** exponent
}

/**
 * Build the indexed superellipsoid surface: vertex 0 is the +Y pole, the
 * last vertex is the -Y pole, intermediate rings ascend in latitude, and
 * faces wrap by index modulo `segments` (no duplicated seam vertices).
 * `smoothShading` tags every face when true (the stock sphere convention
 * for a closed smooth surface); omission means flat.
 */
export function buildSuperellipsoidIndexedMesh(
  spec: NormalizedSuperellipsoidSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const { segments, rings } = spec
  const halfWidth = spec.width / 2
  const halfDepth = spec.depth / 2
  const halfHeight = spec.height / 2
  const smooth = options.smoothShading === true

  const vertices: Triple[] = [[0, halfHeight, 0]]
  const ringStart: number[] = []
  for (let ring = 1; ring < rings; ring += 1) {
    const phi = -Math.PI / 2 + (ring * Math.PI) / rings
    const cosPhi = signedPower(Math.cos(phi), spec.latitudeExponent)
    const y = halfHeight * signedPower(Math.sin(phi), spec.latitudeExponent)
    ringStart.push(vertices.length)
    for (let index = 0; index < segments; index += 1) {
      const theta = (index / segments) * Math.PI * 2
      const x = halfWidth * cosPhi * signedPower(Math.sin(theta), spec.longitudeExponent)
      const z = halfDepth * cosPhi * signedPower(Math.cos(theta), spec.longitudeExponent)
      vertices.push([x, y, z])
    }
  }
  const bottomPole = vertices.length
  vertices.push([0, -halfHeight, 0])

  const face = (indices: number[]): MeshFaceInput =>
    smooth ? { indices, smoothShading: true } : { indices }
  const faces: MeshFaceInput[] = []
  const lowerRing = ringStart[0]
  const upperRing = ringStart[ringStart.length - 1]
  // Pole fans first (stock-sphere order), then quad bands between rings.
  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments
    faces.push(face([0, upperRing + index, upperRing + next]))
    faces.push(face([bottomPole, lowerRing + next, lowerRing + index]))
  }
  for (let band = 0; band < ringStart.length - 1; band += 1) {
    const lower = ringStart[band]
    const upper = ringStart[band + 1]
    for (let index = 0; index < segments; index += 1) {
      const next = (index + 1) % segments
      faces.push(face([lower + index, lower + next, upper + next, upper + index]))
    }
  }
  return { vertices, faces }
}

/** Placement + appearance for a built superellipsoid part. */
export interface CreateSuperellipsoidPartOptions extends SuperellipsoidInput {
  /** Owning part id (caller-chosen or planner-generated). */
  id: string
  /** Display name; defaults to "Superellipsoid". */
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
 * Validate a superellipsoid spec and build the complete native part via
 * the shared generatedMesh gate. Returns the first issue and no part on
 * any rejection (for example a half-dimension beyond the generated-mesh
 * coordinate cap).
 */
export function createSuperellipsoidPart(
  options: CreateSuperellipsoidPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeSuperellipsoidSpec(options)
  const indexed = buildSuperellipsoidIndexedMesh(spec, {
    smoothShading: options.smoothShading,
  })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Superellipsoid',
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
