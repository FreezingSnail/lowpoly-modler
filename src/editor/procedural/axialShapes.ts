/**
 * D04: capsule, dome, ogive and frustum builders for the strict
 * `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: each variant compiles its
 * dimensions to a bounded `(radius, height)` lathe profile centred on the
 * origin (y in [-height/2, height/2]) and reuses the lathe core —
 * `countLatheGeometry` for arithmetic preflight counts and
 * `createLatheMesh` for the indexed surface (bands smooth when requested,
 * closure caps flat). The lathe mesh is then converted to indexed triples
 * and built through the shared `generatedMesh` gate, so results are
 * ordinary editable native parts (deterministic element ids, topology
 * checks, one undo in the planner). Legacy `lathe-profile` is untouched.
 *
 * Profiles (bottom to top, y ascending):
 *
 * - capsule: two hemispherical ends of independent positive radii
 *   `bottomRadius` / `topRadius` joined by a straight section between the
 *   two tangency (equator) points; the residual straight body
 *   `height - bottomRadius - topRadius` must be > 0. Each end is sampled
 *   in `steps` arc intervals; the tangency sample shared with the straight
 *   section is emitted once. Two poles, no caps.
 * - dome: half ellipse, `r = radius*cos(a)`, `y = yBase + height*sin(a)`
 *   for a in [0, pi/2] over `steps` intervals. One top pole, flat bottom
 *   cap (centre fan). The pole is a single vertex — never a zero-area
 *   closing ring.
 * - ogive: `r(t) = radius*(1 - t^2)` at `y = yBase + t*height` over
 *   `steps` intervals. One top pole, flat bottom cap.
 * - frustum: the two-point straight profile
 *   `(bottomRadius, -height/2) -> (topRadius, height/2)`. No poles; flat
 *   caps at both ends with distinct (-Y / +Y) normals.
 *
 * Consecutive duplicate samples (notably the capsule tangency points,
 * computed both as sphere equators and as straight-section ends) are
 * emitted once.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Mesh, Quaternion, Rgba, Vec3 } from '../document'
import {
  countLatheGeometry,
  createLatheMesh,
  validateLatheProfilePoints,
  type LatheProfilePoint,
} from '../primitives'

/** The `create-shape` variant names added by D04. */
export const CAPSULE_SHAPE = 'capsule' as const
export const DOME_SHAPE = 'dome' as const
export const OGIVE_SHAPE = 'ogive' as const
export const FRUSTUM_SHAPE = 'frustum' as const
export type CapsuleShape = typeof CAPSULE_SHAPE
export type DomeShape = typeof DOME_SHAPE
export type OgiveShape = typeof OGIVE_SHAPE
export type FrustumShape = typeof FRUSTUM_SHAPE

/** Angular intervals around +Y for every axial variant, inclusive. */
export const MIN_AXIAL_SEGMENTS = 3
export const MAX_AXIAL_SEGMENTS = 32

/** Arc intervals per curved profile (capsule ends, dome, ogive), inclusive. */
export const MIN_AXIAL_STEPS = 2
export const MAX_AXIAL_STEPS = 24

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

function requireSegments(value: number): void {
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_AXIAL_SEGMENTS ||
    value > MAX_AXIAL_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_AXIAL_SEGMENTS}-${MAX_AXIAL_SEGMENTS} range; got ${String(value)}`,
    )
  }
}

function requireSteps(value: number): void {
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_AXIAL_STEPS ||
    value > MAX_AXIAL_STEPS
  ) {
    failSpec(
      'steps',
      `expected a safe integer in the ${MIN_AXIAL_STEPS}-${MAX_AXIAL_STEPS} range; got ${String(value)}`,
    )
  }
}

/* ------------------------------- Capsule ------------------------------- */

/** Caller-facing capsule dimensions. */
export interface CapsuleInput {
  /** Bottom hemispherical end radius: finite and > 0 (checked independently). */
  bottomRadius: number
  /** Top hemispherical end radius: finite and > 0 (checked independently). */
  topRadius: number
  /** Full pole-to-pole height; must exceed bottomRadius + topRadius. */
  height: number
  /** Angular intervals around +Y: integer 3..32. */
  segments: number
  /** Arc intervals per hemispherical end: integer 2..24. */
  steps: number
}

/** Capsule dimensions with every check applied. */
export interface NormalizedCapsuleSpec extends CapsuleInput {
  shape: typeof CAPSULE_SHAPE
}

/** Resolve and validate a capsule spec, including the residual body. */
export function normalizeCapsuleSpec(input: CapsuleInput): NormalizedCapsuleSpec {
  requirePositive('bottomRadius', input.bottomRadius)
  requirePositive('topRadius', input.topRadius)
  requirePositive('height', input.height)
  const residual = input.height - input.bottomRadius - input.topRadius
  if (!(residual > 0)) {
    failSpec(
      'height',
      `height ${input.height} must exceed bottomRadius + topRadius (${input.bottomRadius} + ${input.topRadius} = ${input.bottomRadius + input.topRadius}); residual straight body ${residual} must be greater than 0`,
    )
  }
  requireSegments(input.segments)
  requireSteps(input.steps)
  return { shape: CAPSULE_SHAPE, ...input }
}

/* -------------------------------- Dome --------------------------------- */

/** Caller-facing dome dimensions. */
export interface DomeInput {
  /** Base (maximum) radius: finite and > 0. */
  radius: number
  /** Dome height (ellipse semi-axis along Y): finite and > 0. */
  height: number
  /** Angular intervals around +Y: integer 3..32. */
  segments: number
  /** Ellipse arc intervals base-to-pole: integer 2..24. */
  steps: number
}

/** Dome dimensions with every check applied. */
export interface NormalizedDomeSpec extends DomeInput {
  shape: typeof DOME_SHAPE
}

/** Resolve and validate a dome spec. */
export function normalizeDomeSpec(input: DomeInput): NormalizedDomeSpec {
  requirePositive('radius', input.radius)
  requirePositive('height', input.height)
  requireSegments(input.segments)
  requireSteps(input.steps)
  return { shape: DOME_SHAPE, ...input }
}

/* -------------------------------- Ogive -------------------------------- */

/** Caller-facing ogive dimensions. */
export interface OgiveInput {
  /** Base (maximum) radius: finite and > 0. */
  radius: number
  /** Ogive height base-to-pole: finite and > 0. */
  height: number
  /** Angular intervals around +Y: integer 3..32. */
  segments: number
  /** Profile intervals base-to-pole: integer 2..24. */
  steps: number
}

/** Ogive dimensions with every check applied. */
export interface NormalizedOgiveSpec extends OgiveInput {
  shape: typeof OGIVE_SHAPE
}

/** Resolve and validate an ogive spec. */
export function normalizeOgiveSpec(input: OgiveInput): NormalizedOgiveSpec {
  requirePositive('radius', input.radius)
  requirePositive('height', input.height)
  requireSegments(input.segments)
  requireSteps(input.steps)
  return { shape: OGIVE_SHAPE, ...input }
}

/* ------------------------------- Frustum ------------------------------- */

/** Caller-facing frustum dimensions. */
export interface FrustumInput {
  /** Bottom end radius: finite and > 0. */
  bottomRadius: number
  /** Top end radius: finite and > 0. */
  topRadius: number
  /** Full height between the two flat caps: finite and > 0. */
  height: number
  /** Angular intervals around +Y: integer 3..32. */
  segments: number
}

/** Frustum dimensions with every check applied. */
export interface NormalizedFrustumSpec extends FrustumInput {
  shape: typeof FRUSTUM_SHAPE
}

/** Resolve and validate a frustum spec. */
export function normalizeFrustumSpec(input: FrustumInput): NormalizedFrustumSpec {
  requirePositive('bottomRadius', input.bottomRadius)
  requirePositive('topRadius', input.topRadius)
  requirePositive('height', input.height)
  requireSegments(input.segments)
  return { shape: FRUSTUM_SHAPE, ...input }
}

/** Any normalized D04 axial spec. */
export type NormalizedAxialShapeSpec =
  | NormalizedCapsuleSpec
  | NormalizedDomeSpec
  | NormalizedOgiveSpec
  | NormalizedFrustumSpec

/** Append a profile point unless it duplicates the previous sample exactly. */
function pushPoint(profile: LatheProfilePoint[], point: LatheProfilePoint): void {
  const last = profile[profile.length - 1]
  if (last !== undefined && last.radius === point.radius && last.height === point.height) {
    return
  }
  profile.push(point)
}

/**
 * Compile a normalized axial spec to its `(radius, height)` lathe profile,
 * bottom to top, centred on the origin (y in [-height/2, height/2]).
 * Poles are exact `radius === 0` endpoints; consecutive duplicates
 * (capsule tangency samples) are emitted once.
 */
export function axialShapeProfile(spec: NormalizedAxialShapeSpec): LatheProfilePoint[] {
  const halfHeight = spec.height / 2
  const yBase = -halfHeight
  const yTop = halfHeight
  const profile: LatheProfilePoint[] = []
  if (spec.shape === FRUSTUM_SHAPE) {
    profile.push({ radius: spec.bottomRadius, height: yBase })
    profile.push({ radius: spec.topRadius, height: yTop })
    return profile
  }
  if (spec.shape === DOME_SHAPE) {
    for (let k = 0; k <= spec.steps; k += 1) {
      if (k === spec.steps) {
        pushPoint(profile, { radius: 0, height: yTop })
      } else {
        const a = (Math.PI / 2) * (k / spec.steps)
        pushPoint(profile, {
          radius: spec.radius * Math.cos(a),
          height: yBase + spec.height * Math.sin(a),
        })
      }
    }
    return profile
  }
  if (spec.shape === OGIVE_SHAPE) {
    for (let k = 0; k <= spec.steps; k += 1) {
      if (k === spec.steps) {
        pushPoint(profile, { radius: 0, height: yTop })
      } else {
        const t = k / spec.steps
        pushPoint(profile, {
          radius: spec.radius * (1 - t * t),
          height: yBase + spec.height * t,
        })
      }
    }
    return profile
  }
  // Capsule: bottom hemisphere pole -> tangency, straight section,
  // top tangency -> pole. Tangency points are appended by both the
  // hemisphere samples and the straight section; pushPoint dedupes them.
  const bottomCentre = yBase + spec.bottomRadius
  const topCentre = yTop - spec.topRadius
  for (let k = 0; k <= spec.steps; k += 1) {
    if (k === 0) {
      pushPoint(profile, { radius: 0, height: yBase })
    } else {
      const a = -Math.PI / 2 + (Math.PI / 2) * (k / spec.steps)
      pushPoint(profile, {
        radius: spec.bottomRadius * Math.cos(a),
        height: bottomCentre + spec.bottomRadius * Math.sin(a),
      })
    }
  }
  pushPoint(profile, { radius: spec.bottomRadius, height: bottomCentre })
  pushPoint(profile, { radius: spec.topRadius, height: topCentre })
  for (let k = 0; k <= spec.steps; k += 1) {
    if (k === spec.steps) {
      pushPoint(profile, { radius: 0, height: yTop })
    } else {
      const a = (Math.PI / 2) * (k / spec.steps)
      pushPoint(profile, {
        radius: spec.topRadius * Math.cos(a),
        height: topCentre + spec.topRadius * Math.sin(a),
      })
    }
  }
  return profile
}

/**
 * Exact topology counts for a normalized spec, via the shared lathe
 * counter (vertices/faces) plus the exact per-band corner sum (pole-fan
 * triangles 3, quad bands 4, closure-cap fans 3 per segment). Pure
 * arithmetic over the compiled profile (at most 50 points) — safe to
 * preflight budgets before building any mesh.
 */
export function countAxialShapeGeometry(spec: NormalizedAxialShapeSpec): {
  vertices: number
  faces: number
  corners: number
} {
  const profile = axialShapeProfile(spec)
  const lathe = countLatheGeometry({ profile, segments: spec.segments, closed: true })
  let corners = 0
  for (let i = 0; i < profile.length - 1; i += 1) {
    const poleBand = profile[i].radius === 0 || profile[i + 1].radius === 0
    corners += spec.segments * (poleBand ? 3 : 4)
  }
  if (profile[0].radius > 0) corners += spec.segments * 3
  if (profile[profile.length - 1].radius > 0) corners += spec.segments * 3
  return { vertices: lathe.vertices, faces: lathe.faces, corners }
}

type MeshLike = {
  vertices: ReadonlyArray<{ id: string; position: Vec3 }>
  faces: ReadonlyArray<{ vertexIds: readonly string[]; baseColor?: Rgba; smoothShading?: boolean }>
}

/** Convert a lathe-core mesh to generatedMesh indexed input, preserving order, colour and smooth flags. */
function latheMeshToIndexed(mesh: MeshLike): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const indexById = new Map<string, number>()
  const vertices: Triple[] = mesh.vertices.map((vertex, index) => {
    indexById.set(vertex.id, index)
    return [vertex.position.x, vertex.position.y, vertex.position.z]
  })
  const faces: MeshFaceInput[] = mesh.faces.map((face) => {
    const indices = face.vertexIds.map((id) => {
      const index = indexById.get(id)
      if (index === undefined) throw new Error(`lathe mesh references unknown vertex ${id}`)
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
 * Build an axial part from a normalized spec through the lathe core and
 * the generatedMesh gate. `closed: true` gives frustum/dome/ogive their
 * flat bottom (and frustum top) caps; pole ends stay pole-closed with no
 * zero-area closing ring. Band faces (including pole fans) take the
 * smooth flag; caps stay flat.
 */
function buildAxialPart(
  spec: NormalizedAxialShapeSpec,
  options: {
    id: string
    name: string
    parentGroupId?: string | null
    position: Vec3
    rotation?: Quaternion
    scale?: Vec3
    baseColor?: Rgba
    smoothShading?: boolean
    occupiedIds?: Iterable<string>
    path?: string
  },
): BuildGeneratedPartResult {
  const profile = axialShapeProfile(spec)
  const profileIssue = validateLatheProfilePoints(profile)
  if (profileIssue !== null) {
    throw new Error(`invalid axial ${spec.shape} profile: ${profileIssue.message}`)
  }
  const mesh: Mesh = createLatheMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    profile,
    segments: spec.segments,
    closed: true,
    smoothShading: options.smoothShading,
  })
  const indexed = latheMeshToIndexed(mesh)
  return buildGeneratedPart(
    {
      name: options.name,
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

/** Placement + appearance shared by the axial part builders. */
export interface AxialPartPlacement {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags lathe band faces (incl. pole fans) smooth; caps stay flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Placement + capsule dimensions for {@link createCapsulePart}. */
export interface CreateCapsulePartOptions extends CapsuleInput, AxialPartPlacement {}

/** Validate a capsule spec and build the complete native part. */
export function createCapsulePart(options: CreateCapsulePartOptions): BuildGeneratedPartResult {
  const spec = normalizeCapsuleSpec(options)
  return buildAxialPart(spec, { ...options, name: options.name ?? 'Capsule' })
}

/** Placement + dome dimensions for {@link createDomePart}. */
export interface CreateDomePartOptions extends DomeInput, AxialPartPlacement {}

/** Validate a dome spec and build the complete native part. */
export function createDomePart(options: CreateDomePartOptions): BuildGeneratedPartResult {
  const spec = normalizeDomeSpec(options)
  return buildAxialPart(spec, { ...options, name: options.name ?? 'Dome' })
}

/** Placement + ogive dimensions for {@link createOgivePart}. */
export interface CreateOgivePartOptions extends OgiveInput, AxialPartPlacement {}

/** Validate an ogive spec and build the complete native part. */
export function createOgivePart(options: CreateOgivePartOptions): BuildGeneratedPartResult {
  const spec = normalizeOgiveSpec(options)
  return buildAxialPart(spec, { ...options, name: options.name ?? 'Ogive' })
}

/** Placement + frustum dimensions for {@link createFrustumPart}. */
export interface CreateFrustumPartOptions extends FrustumInput, AxialPartPlacement {}

/** Validate a frustum spec and build the complete native part. */
export function createFrustumPart(options: CreateFrustumPartOptions): BuildGeneratedPartResult {
  const spec = normalizeFrustumSpec(options)
  return buildAxialPart(spec, { ...options, name: options.name ?? 'Frustum' })
}
