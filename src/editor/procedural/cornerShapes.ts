/**
 * D05: variable-radius rounded-box panels and corner-height wedges for the
 * strict `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: counts and the indexed meshes
 * consume the same normalized specs, and both parts are built through the
 * shared `generatedMesh` validation gate so the results are ordinary
 * editable native parts (deterministic element ids, topology checks, one
 * undo in the planner). Existing primitive presets (legacy `wedge`,
 * `chamfered-box`) are untouched.
 *
 * Rounded box (design D05): a width x height outline in the XY plane whose
 * four corners carry independent radii (`cornerRadii`, CCW from the
 * bottom-left corner: BL, BR, TR, TL), extruded along Z by `depth` and
 * centred on the origin. Each rounded corner is an arc of `cornerSteps`
 * intervals (1..6) between its two tangent points; a zero radius emits the
 * single sharp corner. Tangent endpoints shared by neighbouring corners
 * (adjacent radii summing exactly to an edge length) are emitted once, so
 * the contour never duplicates a point. Adjacent radii summing beyond
 * their shared edge overlap and reject. The extrusion uses the same
 * two-ring capped topology as the native `createExtrudeMesh` (side quads
 * plus one ngon cap per end, wound outward for a CCW outline), built
 * directly here so the contour winding and the arithmetic loop count are
 * explicit; counts are preflightable before allocation.
 *
 * Corner wedge (design D05): a width x depth footprint centred on the
 * origin whose four corners rise `cornerHeights` (same CCW order in the
 * XZ plane from (-w/2, -d/2)) above a base plane at local y = 0. Sides are
 * planar trapezoid quads. The top is one quad when all four heights are
 * equal (planar); otherwise it splits deterministically along the
 * first-to-third diagonal (corners 0-2) into two triangles, matching the
 * shared split convention for warped quads.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Quaternion, Rgba, Vec3 } from '../document'

/** The `create-shape` variant names added by D05. */
export const ROUNDED_BOX_SHAPE = 'rounded-box' as const
export const CORNER_WEDGE_SHAPE = 'corner-wedge' as const
export type RoundedBoxShape = typeof ROUNDED_BOX_SHAPE
export type CornerWedgeShape = typeof CORNER_WEDGE_SHAPE

/** Arc intervals per rounded corner, inclusive (design D05: 1-6). */
export const MIN_CORNER_STEPS = 1
export const MAX_CORNER_STEPS = 6

/** Native face loop cap a rounded contour must fit (one ngon cap per end). */
export const MAX_ROUNDED_LOOP_POINTS = 32

/** Number of corners on both shapes. */
export const CORNER_COUNT = 4

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

function requireQuad(
  field: string,
  value: readonly number[],
  accept: (entry: number) => boolean,
  expectation: string,
): readonly number[] {
  if (!Array.isArray(value) || value.length !== CORNER_COUNT) {
    failSpec(
      field,
      `expected exactly ${CORNER_COUNT} numbers (${expectation}); got ${Array.isArray(value) ? `length ${value.length}` : String(value)}`,
    )
  }
  for (let i = 0; i < CORNER_COUNT; i += 1) {
    const entry = value[i]
    if (typeof entry !== 'number' || !Number.isFinite(entry) || !accept(entry)) {
      failSpec(`${field}[${i}]`, `expected ${expectation}; got ${String(entry)}`)
    }
  }
  return value
}

/** Shared merge tolerance for coincident tangent points, relative to size. */
function tangentTolerance(width: number, height: number): number {
  return 1e-12 * Math.max(1, width, height)
}

/* ------------------------------ Rounded box ------------------------------ */

/** Caller-facing rounded-box dimensions. */
export interface RoundedBoxInput {
  /** Full X extent: finite and > 0. */
  width: number
  /** Full Y extent: finite and > 0. */
  height: number
  /** Z extrusion length: finite and > 0. */
  depth: number
  /** Four corner radii >= 0, CCW from the bottom-left corner (BL, BR, TR, TL). */
  cornerRadii: readonly number[]
  /** Arc intervals per rounded corner: integer 1..6. */
  cornerSteps: number
}

/** Rounded-box dimensions with the radius quad validated. */
export interface NormalizedRoundedBoxSpec {
  width: number
  height: number
  depth: number
  cornerRadii: readonly [number, number, number, number]
  cornerSteps: number
}

/**
 * Resolve and validate a rounded-box spec. Throws an `Error` naming the
 * offending field; overlapping adjacent radii (sum beyond their shared
 * edge) reject on `cornerRadii`.
 */
export function normalizeRoundedBoxSpec(
  input: RoundedBoxInput,
): NormalizedRoundedBoxSpec {
  requirePositive('width', input.width)
  requirePositive('height', input.height)
  requirePositive('depth', input.depth)
  const radii = requireQuad(
    'cornerRadii',
    input.cornerRadii,
    (entry) => entry >= 0,
    'a finite number >= 0',
  ) as readonly [number, number, number, number]
  if (
    !Number.isSafeInteger(input.cornerSteps) ||
    input.cornerSteps < MIN_CORNER_STEPS ||
    input.cornerSteps > MAX_CORNER_STEPS
  ) {
    failSpec(
      'cornerSteps',
      `expected a safe integer in the ${MIN_CORNER_STEPS}-${MAX_CORNER_STEPS} range; got ${String(input.cornerSteps)}`,
    )
  }
  const edges: ReadonlyArray<readonly [number, number, number, string]> = [
    [0, 1, input.width, 'bottom edge (width)'],
    [1, 2, input.height, 'right edge (height)'],
    [2, 3, input.width, 'top edge (width)'],
    [3, 0, input.height, 'left edge (height)'],
  ]
  for (const [a, b, length, edgeName] of edges) {
    if (radii[a] + radii[b] > length) {
      failSpec(
        'cornerRadii',
        `radii ${a} and ${b} overlap on the ${edgeName}: ${radii[a]} + ${radii[b]} exceeds ${length}`,
      )
    }
  }
  const spec: NormalizedRoundedBoxSpec = {
    width: input.width,
    height: input.height,
    depth: input.depth,
    cornerRadii: radii,
    cornerSteps: input.cornerSteps,
  }
  const loopPoints = countRoundedBoxGeometry(spec).loopPoints
  if (loopPoints < 3 || loopPoints > MAX_ROUNDED_LOOP_POINTS) {
    failSpec(
      'cornerRadii',
      `rounded contour has ${loopPoints} points, outside the 3-${MAX_ROUNDED_LOOP_POINTS} loop range for cornerSteps ${input.cornerSteps}`,
    )
  }
  return spec
}

/**
 * Exact contour point count (arithmetic only): each rounded corner emits
 * `cornerSteps + 1` arc points (both tangent endpoints), each sharp corner
 * one point; a shared tangent point on an edge whose end radii sum to the
 * edge length is subtracted once per such edge.
 */
export function countRoundedContourPoints(spec: {
  width: number
  height: number
  cornerRadii: readonly number[]
  cornerSteps: number
}): number {
  const { cornerSteps } = spec
  let points = 0
  for (let i = 0; i < CORNER_COUNT; i += 1) {
    points += spec.cornerRadii[i] > 0 ? cornerSteps + 1 : 1
  }
  const tol = tangentTolerance(spec.width, spec.height)
  const edges: ReadonlyArray<readonly [number, number, number]> = [
    [0, 1, spec.width],
    [1, 2, spec.height],
    [2, 3, spec.width],
    [3, 0, spec.height],
  ]
  for (const [a, b, length] of edges) {
    if (Math.abs(spec.cornerRadii[a] + spec.cornerRadii[b] - length) <= tol) {
      points -= 1
    }
  }
  return points
}

/**
 * Exact topology counts for a normalized spec: two contour rings, one quad
 * per contour edge and one ngon cap per end.
 * corners = 4 * loopPoints (sides) + 2 * loopPoints (caps).
 */
export function countRoundedBoxGeometry(spec: {
  width: number
  height: number
  depth?: number
  cornerRadii: readonly number[]
  cornerSteps: number
}): { vertices: number; faces: number; corners: number; loopPoints: number } {
  const loopPoints = countRoundedContourPoints(spec)
  return {
    vertices: 2 * loopPoints,
    faces: loopPoints + 2,
    corners: 6 * loopPoints,
    loopPoints,
  }
}

/** One 2D contour point in the XY outline plane. */
export interface ContourPoint {
  x: number
  y: number
}

/**
 * The rounded-rectangle contour, CCW from the bottom-left corner's first
 * tangent point. Arc points run from tangent-in to tangent-out around each
 * corner centre; zero radii emit the corner once. A point within the
 * shared tangent tolerance of the previously emitted point (or, for the
 * closing edge, of the first point) is emitted only once, so neighbouring
 * corners never duplicate a tangent endpoint.
 */
export function roundedRectangleContour(
  spec: NormalizedRoundedBoxSpec,
): ContourPoint[] {
  const halfWidth = spec.width / 2
  const halfHeight = spec.height / 2
  const tol = tangentTolerance(spec.width, spec.height)
  // Corner centres inset from both edges, and the arc start angle (deg,
  // standard math convention in XY) for CCW traversal BL -> BR -> TR -> TL.
  const corners: ReadonlyArray<{
    cx: number
    cy: number
    startDegrees: number
  }> = [
    { cx: -halfWidth + spec.cornerRadii[0], cy: -halfHeight + spec.cornerRadii[0], startDegrees: 180 },
    { cx: halfWidth - spec.cornerRadii[1], cy: -halfHeight + spec.cornerRadii[1], startDegrees: 270 },
    { cx: halfWidth - spec.cornerRadii[2], cy: halfHeight - spec.cornerRadii[2], startDegrees: 0 },
    { cx: -halfWidth + spec.cornerRadii[3], cy: halfHeight - spec.cornerRadii[3], startDegrees: 90 },
  ]

  const contour: ContourPoint[] = []
  const emit = (point: ContourPoint): void => {
    const last = contour[contour.length - 1]
    if (last !== undefined && Math.hypot(point.x - last.x, point.y - last.y) <= tol) {
      return
    }
    contour.push(point)
  }

  for (let i = 0; i < CORNER_COUNT; i += 1) {
    const radius = spec.cornerRadii[i]
    const corner = corners[i]
    if (radius === 0) {
      // Sharp corner: the centre offset is degenerate; emit the corner itself.
      const cornerPoints: ContourPoint[] = [
        { x: -halfWidth, y: -halfHeight },
        { x: halfWidth, y: -halfHeight },
        { x: halfWidth, y: halfHeight },
        { x: -halfWidth, y: halfHeight },
      ]
      emit(cornerPoints[i])
      continue
    }
    for (let step = 0; step <= spec.cornerSteps; step += 1) {
      const angle =
        ((corner.startDegrees + (90 * step) / spec.cornerSteps) * Math.PI) / 180
      emit({
        x: corner.cx + radius * Math.cos(angle),
        y: corner.cy + radius * Math.sin(angle),
      })
    }
  }
  // Closing edge (TL -> BL): drop a final point coincident with the first.
  const first = contour[0]
  const last = contour[contour.length - 1]
  if (
    contour.length > 1 &&
    first !== undefined &&
    last !== undefined &&
    Math.hypot(last.x - first.x, last.y - first.y) <= tol
  ) {
    contour.pop()
  }
  return contour
}

/**
 * Build the indexed rounded-box extrusion: ring 0 at z = -depth/2, ring 1
 * at z = +depth/2 (same contour order), side quads between rings, the
 * z = +depth/2 cap in contour order (normal +Z) and the z = -depth/2 cap
 * reversed (normal -Z). `smoothShading` tags the side faces only (native
 * extrusion convention); caps stay flat.
 */
export function buildRoundedBoxIndexedMesh(
  spec: NormalizedRoundedBoxSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const contour = roundedRectangleContour(spec)
  const loopPoints = contour.length
  const halfDepth = spec.depth / 2
  const smooth = options.smoothShading === true

  const vertices: Triple[] = []
  for (const z of [-halfDepth, halfDepth]) {
    for (const point of contour) {
      vertices.push([point.x, point.y, z])
    }
  }

  const side = (indices: number[]): MeshFaceInput =>
    smooth ? { indices, smoothShading: true } : { indices }
  const faces: MeshFaceInput[] = []
  for (let i = 0; i < loopPoints; i += 1) {
    const next = (i + 1) % loopPoints
    faces.push(side([i, next, loopPoints + next, loopPoints + i]))
  }
  const backCap: number[] = []
  const frontCap: number[] = []
  for (let i = 0; i < loopPoints; i += 1) {
    backCap.push(loopPoints + i)
    frontCap.push(loopPoints - 1 - i)
  }
  faces.push({ indices: backCap }, { indices: frontCap })
  return { vertices, faces }
}

/** Placement + appearance for a built rounded-box part. */
export interface CreateRoundedBoxPartOptions extends RoundedBoxInput {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags the extrusion side faces smooth (caps flat); defaults to flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Validate a rounded-box spec and build the complete native part. */
export function createRoundedBoxPart(
  options: CreateRoundedBoxPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeRoundedBoxSpec(options)
  const indexed = buildRoundedBoxIndexedMesh(spec, {
    smoothShading: options.smoothShading,
  })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Rounded Box',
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

/* ------------------------------ Corner wedge ----------------------------- */

/** Caller-facing corner-wedge dimensions. */
export interface CornerWedgeInput {
  /** Full X extent: finite and > 0. */
  width: number
  /** Full Z extent: finite and > 0. */
  depth: number
  /** Four positive heights above the y = 0 base, CCW in XZ from (-w/2, -d/2). */
  cornerHeights: readonly number[]
}

/** Corner-wedge dimensions with the height quad validated. */
export interface NormalizedCornerWedgeSpec {
  width: number
  depth: number
  cornerHeights: readonly [number, number, number, number]
  /** True when all four heights are exactly equal (planar top quad). */
  equalHeights: boolean
}

/** Resolve and validate a corner-wedge spec. Throws naming the field. */
export function normalizeCornerWedgeSpec(
  input: CornerWedgeInput,
): NormalizedCornerWedgeSpec {
  requirePositive('width', input.width)
  requirePositive('depth', input.depth)
  const heights = requireQuad(
    'cornerHeights',
    input.cornerHeights,
    (entry) => entry > 0,
    'a finite number greater than 0',
  ) as readonly [number, number, number, number]
  return {
    width: input.width,
    depth: input.depth,
    cornerHeights: heights,
    equalHeights: heights.every((h) => h === heights[0]),
  }
}

/**
 * Exact topology counts: 8 vertices (4 base + 4 top); faces are the bottom
 * quad, 4 side quads and the top (1 quad when heights are equal, else 2
 * triangles along the 0-2 diagonal).
 */
export function countCornerWedgeGeometry(spec: {
  width?: number
  depth?: number
  cornerHeights: readonly number[]
}): { vertices: number; faces: number; corners: number } {
  const heights = spec.cornerHeights
  const equal = heights.every((h) => h === heights[0])
  return equal
    ? { vertices: 8, faces: 6, corners: 24 }
    : { vertices: 8, faces: 7, corners: 26 }
}

/**
 * Build the indexed corner wedge. Vertex order: base corners 0..3 then top
 * corners 4..7, both in the CCW (XZ) order from (-w/2, -d/2). Faces: bottom
 * [0,1,2,3] (normal -Y), sides [B_i, T_i, T_next, B_next] (outward), and
 * the top — [4,7,6,5] quad (normal +Y) when heights are equal, else
 * triangles [4,6,5] and [4,7,6] split along the 0-2 diagonal.
 * `smoothShading` tags every face when true.
 */
export function buildCornerWedgeIndexedMesh(
  spec: NormalizedCornerWedgeSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const halfWidth = spec.width / 2
  const halfDepth = spec.depth / 2
  const footprint: ReadonlyArray<readonly [number, number]> = [
    [-halfWidth, -halfDepth],
    [halfWidth, -halfDepth],
    [halfWidth, halfDepth],
    [-halfWidth, halfDepth],
  ]
  const smooth = options.smoothShading === true
  const face = (indices: number[]): MeshFaceInput =>
    smooth ? { indices, smoothShading: true } : { indices }

  const vertices: Triple[] = [
    ...footprint.map(([x, z]): Triple => [x, 0, z]),
    ...footprint.map(([x, z], i): Triple => [x, spec.cornerHeights[i], z]),
  ]

  const faces: MeshFaceInput[] = [face([0, 1, 2, 3])]
  for (let i = 0; i < CORNER_COUNT; i += 1) {
    const next = (i + 1) % CORNER_COUNT
    faces.push(face([i, CORNER_COUNT + i, CORNER_COUNT + next, next]))
  }
  if (spec.equalHeights) {
    faces.push(face([4, 7, 6, 5]))
  } else {
    faces.push(face([4, 6, 5]), face([4, 7, 6]))
  }
  return { vertices, faces }
}

/** Placement + appearance for a built corner-wedge part. */
export interface CreateCornerWedgePartOptions extends CornerWedgeInput {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags every face smooth when true; defaults to flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Validate a corner-wedge spec and build the complete native part. */
export function createCornerWedgePart(
  options: CreateCornerWedgePartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeCornerWedgeSpec(options)
  const indexed = buildCornerWedgeIndexedMesh(spec, {
    smoothShading: options.smoothShading,
  })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Corner Wedge',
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
