/**
 * G01/G03/G04: build editable native parts from indexed triangles and simple
 * planar polygon loops (3-32 corners per face, stored as one native face),
 * optionally bound to existing named materials and mapped into existing
 * texture slots with one upper-left UV pair per corner (G04).
 *
 * Pure `MeshInput -> PartRecord` builder beside `primitives.ts`, using the
 * existing native shapes (transform, RGBA, solid faces, `createPart`). It is
 * the shared core for the two later adapters: the `add-mesh` edit-batch
 * planner (G02) and the script `model.mesh` host decoding (R04). Both pass a
 * typed input plus a caller-chosen part id `prefix`; this module owns
 * validation, topology checks and deterministic element ids, and returns
 * issues instead of throwing so adapters can map the first issue onto their
 * own envelope (pass `options.path`, e.g. `commands[0].outputs[1]`, and issue
 * paths come back as `commands[0].outputs[1].faces[2].indices`).
 *
 * Validation order is deterministic and stops at the first problem:
 *
 * 1. B-count preflight (vertices/faces/corners) before any element work, so
 *    an over-budget input is rejected before validation or allocation.
 * 2. Structural checks: name/transform/colours, finite local triples bounded
 *    by {@link MAX_GENERATED_MESH_COORDINATE}, safe in-range indices,
 *    3-32 distinct corners per face (ordered native loop corners preserved
 *    verbatim; no automatic welding or orientation reversal).
 * 3. Geometry per loop, with the design tolerances (length `1e-7 * d`,
 *    double-area `1e-10 * d^2`, `d = max(1, face bounding-box diagonal)`):
 *    zero-length edges, Newell-plane planarity, dominant-axis projection,
 *    folded (backtracking) corners, inclusive non-adjacent segment
 *    intersections, and triangulation coverage through the shared editor
 *    triangulator (exactly `n-2` non-degenerate triangles, every loop
 *    corner and directed boundary edge covered, area/winding sane).
 *    Crossing or folded loops therefore fail before triangulation.
 * 4. Topology over indexed maps: no unreferenced vertices, no duplicate
 *    faces (even rotated or reversed), no edge with more than two incident
 *    faces, no shared edge walked twice in the same direction, and a single
 *    connected fan at every vertex. Boundary edges and disconnected
 *    components with disjoint indices are allowed (design section G/B);
 *    there is no automatic welding and no orientation reversal.
 *
 * Element ids are `${prefix}-v${index}` / `${prefix}-f${index}`. When any
 * candidate collides with the caller-supplied `occupiedIds`, the whole
 * prefix is suffixed deterministically (`-1`, `-2`, ...) until every
 * candidate is free; the part id itself is never rewritten (an occupied part
 * id is an error, since adapters generate it with collision suffixing of
 * their own). Inputs are deep-copied into the part: mutating a `MeshInput`
 * after the call cannot change the built record.
 */

import {
  createIdentityTransform,
  createPart,
  type Face,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type Quaternion,
  type Rgba,
  type Uv,
  type Vec3,
} from './document'
import { faceProjection, triangulateFace } from './faceGeometry'
import { DEFAULT_PRIMITIVE_BASE_COLOR } from './primitives'

/** One local-space vertex position as an `[x, y, z]` triple. */
export type Triple = [number, number, number]

/**
 * One face's mapping into an existing texture slot (G04): the texture id,
 * the slot number recorded on the native face, and one finite upper-left
 * `{u, v}` pair per corner in corner order. UVs are stored verbatim — they
 * may leave the 0-1 range when the face tiles the texture, and adjacent
 * faces sharing a vertex may carry distinct UVs for that vertex (seams).
 * The builder never allocates a texture; `textureId` must already exist.
 */
export interface MeshFaceMappingInput {
  textureId: string
  slot: number
  uvs: Uv[]
}

/** One face loop: 3-32 distinct vertex indices in winding order (G03). */
export interface MeshFaceInput {
  indices: number[]
  baseColor?: Rgba
  /** Stored only when true; omission/false means flat shading. */
  smoothShading?: boolean
  /**
   * Existing named-material id bound to this face (G04). Resolved against
   * the working document by the caller (see the `materialIds` build
   * option); stored verbatim. Solid-vs-mapped precedence is the shared
   * resolver's: a mapped face shows its texture, a solid face resolves
   * the material colour over its `baseColor`.
   */
  materialId?: string
  /** Existing texture slot mapping for this face; omit for a solid face. */
  mapping?: MeshFaceMappingInput
}

/** Indexed-mesh input for one generated part (design `MeshInput`). */
export interface MeshInput {
  name?: string
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  vertices: Triple[]
  faces: MeshFaceInput[]
}

/** B-budget: vertices in one generated mesh input. */
export const MAX_GENERATED_MESH_VERTICES = 8192
/** B-budget: faces in one generated mesh input. */
export const MAX_GENERATED_MESH_FACES = 4096
/** B-budget: total face corners in one generated mesh input. */
export const MAX_GENERATED_MESH_CORNERS = 16384
/** Largest accepted absolute local vertex component. */
export const MAX_GENERATED_MESH_COORDINATE = 1_000_000
/** Fewest corners in one face loop (a triangle). */
export const MIN_GENERATED_MESH_FACE_CORNERS = 3
/** Most corners in one face loop (design section B: 3-32 per face). */
export const MAX_GENERATED_MESH_FACE_CORNERS = 32

const DEFAULT_MESH_NAME = 'Mesh'
const MIN_GENERATED_MESH_VERTICES = 3

export type GeneratedMeshIssueReason =
  | 'invalid-mesh'
  | 'invalid-topology'
  | 'expansion-budget-exceeded'

/** One validation problem, addressed from the mesh-input root (or `options.path`). */
export interface GeneratedMeshIssue {
  reason: GeneratedMeshIssueReason
  /** Location such as `faces[1].indices[2]`, or prefixed `commands[0].faces[1].indices[2]`. */
  path: string
  message: string
}

export type BuildGeneratedMeshResult =
  | { ok: true; mesh: Mesh }
  | { ok: false; issues: GeneratedMeshIssue[] }

export type BuildGeneratedPartResult =
  | { ok: true; part: PartRecord }
  | { ok: false; issues: GeneratedMeshIssue[] }

/**
 * Existing-document references a generated face may bind to (G04). The
 * builder creates no materials or textures implicitly: when a set is
 * supplied, every face `materialId` / `mapping.textureId` must be in it
 * (resolved by the planner against its working document, so same-batch
 * creations count and forward references reject). When a set is omitted,
 * existence is not checked here and binding validation is the caller's
 * responsibility. `validateTextureSlot` additionally guards the slot
 * convention for the referenced texture (for example, that an atlas slot
 * belongs to that atlas page); returning false rejects the slot.
 */
export interface GeneratedMeshReferenceContext {
  /** Existing named-material ids a face may reference. */
  materialIds?: Iterable<string>
  /** Existing texture ids a face may map into. */
  textureIds?: Iterable<string>
  /** Slot-convention guard for a referenced texture; false rejects. */
  validateTextureSlot?: (textureId: string, slot: number) => boolean
}

export interface BuildGeneratedMeshOptions extends GeneratedMeshReferenceContext {
  /** Unique id prefix; use the owning part id (as primitives do). */
  idPrefix: string
  /** Ids already used document-wide; copied, never mutated. */
  occupiedIds?: Iterable<string>
  /** Issue-path root, for example `commands[0]` or `commands[0].outputs[1]`. */
  path?: string
}

export interface BuildGeneratedPartOptions extends GeneratedMeshReferenceContext {
  /** Caller-generated part id; rejected (not rewritten) when occupied. */
  id: string
  parentGroupId?: string | null
  /** Ids already used document-wide; copied, never mutated. */
  occupiedIds?: Iterable<string>
  /** Issue-path root, for example `commands[0]` or `commands[0].outputs[1]`. */
  path?: string
}

interface NormalizedFace {
  indices: readonly number[]
  baseColor: Rgba
  smoothShading: boolean
  materialId: string | null
  mapping: { textureId: string; slot: number; uvs: Uv[] } | null
}

interface NormalizedMeshInput {
  name: string
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  vertices: readonly Vec3[]
  faces: readonly NormalizedFace[]
}

type NormalizeResult =
  | { ok: true; value: NormalizedMeshInput }
  | { ok: false; issues: GeneratedMeshIssue[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function joinPath(prefix: string, suffix: string): string {
  return prefix === '' ? suffix : `${prefix}.${suffix}`
}

function fail(
  prefix: string,
  suffix: string,
  reason: GeneratedMeshIssueReason,
  message: string,
): { ok: false; issues: GeneratedMeshIssue[] } {
  return {
    ok: false,
    issues: [{ reason, path: joinPath(prefix, suffix), message }],
  }
}

function validateRgbaValue(
  value: unknown,
  path: string,
): { ok: true; color: Rgba } | { ok: false; issue: GeneratedMeshIssue } {
  const issue = (issuePath: string, message: string) => ({
    ok: false as const,
    issue: { reason: 'invalid-mesh' as const, path: issuePath, message },
  })
  if (!Array.isArray(value) || value.length !== 4) {
    return issue(path, 'expected an [r, g, b, a] tuple of four integers in the 0-255 range')
  }
  for (let channel = 0; channel < 4; channel += 1) {
    const entry: unknown = value[channel]
    if (
      typeof entry !== 'number' ||
      !Number.isInteger(entry) ||
      entry < 0 ||
      entry > 255
    ) {
      return issue(
        `${path}[${channel}]`,
        `expected an integer in the 0-255 range; got ${JSON.stringify(entry)}`,
      )
    }
  }
  const [r, g, b, a] = value as [number, number, number, number]
  return { ok: true, color: [r, g, b, a] }
}

function readVec3Field(
  value: unknown,
  path: string,
  field: string,
): { ok: true; vec: Vec3 } | { ok: false; issue: GeneratedMeshIssue } {
  if (!isRecord(value)) {
    return {
      ok: false,
      issue: {
        reason: 'invalid-mesh',
        path,
        message: `expected ${field} to be an { x, y, z } object of finite numbers`,
      },
    }
  }
  const vec = { x: 0, y: 0, z: 0 }
  for (const axis of ['x', 'y', 'z'] as const) {
    const entry: unknown = value[axis]
    if (!isFiniteNumber(entry)) {
      return {
        ok: false,
        issue: {
          reason: 'invalid-mesh',
          path: `${path}.${axis}`,
          message: `expected ${field}.${axis} to be a finite number; got ${JSON.stringify(entry)}`,
        },
      }
    }
    vec[axis] = entry
  }
  return { ok: true, vec }
}

/**
 * Raw vertex/face/corner counts of a mesh input, or null when `vertices` or
 * `faces` is not an array. Corners are charged from the raw index lists
 * (a non-array `indices` counts as one minimum 3-corner loop), matching the
 * builder's count-first preflight so adapters can budget before building.
 */
export function countGeneratedMeshInput(
  input: unknown,
): { vertices: number; faces: number; corners: number } | null {
  if (!isRecord(input)) return null
  const { vertices, faces } = input
  if (!Array.isArray(vertices) || !Array.isArray(faces)) return null
  let corners = 0
  for (const face of faces) {
    if (isRecord(face) && Array.isArray(face.indices)) {
      corners += face.indices.length
    } else {
      corners += MIN_GENERATED_MESH_FACE_CORNERS
    }
    if (corners > MAX_GENERATED_MESH_CORNERS) {
      // Counts above the cap are only used for rejection; stop charging.
      corners = MAX_GENERATED_MESH_CORNERS + 1
      break
    }
  }
  return { vertices: vertices.length, faces: faces.length, corners }
}

interface ProjectedPoint {
  x: number
  y: number
}

function cross2Point(a: ProjectedPoint, b: ProjectedPoint, c: ProjectedPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/** Inclusive on-segment test (q on segment pr), expanded by `coordinateEps`. */
function onSegmentInclusive(
  p: ProjectedPoint,
  q: ProjectedPoint,
  r: ProjectedPoint,
  coordinateEps: number,
): boolean {
  return (
    q.x >= Math.min(p.x, r.x) - coordinateEps &&
    q.x <= Math.max(p.x, r.x) + coordinateEps &&
    q.y >= Math.min(p.y, r.y) - coordinateEps &&
    q.y <= Math.max(p.y, r.y) + coordinateEps
  )
}

/** Inclusive segment intersection: strict crossings plus endpoint touches. */
function segmentsIntersectInclusive(
  a: ProjectedPoint,
  b: ProjectedPoint,
  c: ProjectedPoint,
  d: ProjectedPoint,
  crossEps: number,
  coordinateEps: number,
): boolean {
  const orient = (p: ProjectedPoint, q: ProjectedPoint, r: ProjectedPoint): number => {
    const value = cross2Point(p, q, r)
    return value > crossEps ? 1 : value < -crossEps ? -1 : 0
  }
  const o1 = orient(a, b, c)
  const o2 = orient(a, b, d)
  const o3 = orient(c, d, a)
  const o4 = orient(c, d, b)
  if (o1 * o2 < 0 && o3 * o4 < 0) return true
  if (o1 === 0 && onSegmentInclusive(a, c, b, coordinateEps)) return true
  if (o2 === 0 && onSegmentInclusive(a, d, b, coordinateEps)) return true
  if (o3 === 0 && onSegmentInclusive(c, a, d, coordinateEps)) return true
  if (o4 === 0 && onSegmentInclusive(c, b, d, coordinateEps)) return true
  return false
}

/** Canonical duplicate key: smallest rotation in either traversal direction. */
function canonicalCycleKey(loop: readonly number[]): string {
  const n = loop.length
  let best: string | null = null
  for (const direction of [1, -1] as const) {
    for (let start = 0; start < n; start += 1) {
      const rotated: number[] = []
      for (let step = 0; step < n; step += 1) {
        rotated.push(loop[(((start + direction * step) % n) + n) % n])
      }
      const key = rotated.join(',')
      if (best === null || key < best) best = key
    }
  }
  return best ?? ''
}

interface LoopValidationIssue {
  reason: GeneratedMeshIssueReason
  message: string
}

/**
 * Validate one ordered face loop is a simple planar polygon (design G):
 * zero-length edges, Newell area/plane, dominant projection, folded
 * backtracking corners, inclusive non-adjacent segment intersections, then
 * shared-triangulator coverage (n-2 non-degenerate triangles covering every
 * corner, every directed boundary edge once, with sane area/winding).
 * Returns the first problem, or null when the loop is acceptable.
 */
function validateSimplePolygonLoop(
  points: readonly Vec3[],
  indices: readonly number[],
  faceIndex: number,
): LoopValidationIssue | null {
  const n = points.length
  const fail = (message: string): LoopValidationIssue => ({
    reason: 'invalid-topology',
    message,
  })

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    minZ = Math.min(minZ, point.z)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
    maxZ = Math.max(maxZ, point.z)
  }
  const diagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)
  const d = Math.max(1, diagonal)
  const lengthTolerance = 1e-7 * d
  const doubleAreaTolerance = 1e-10 * d * d

  for (let e = 0; e < n; e += 1) {
    const p = points[e]
    const q = points[(e + 1) % n]
    const length = Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)
    if (length < lengthTolerance) {
      return fail(
        `faces[${faceIndex}] has a zero-length edge between vertices ${indices[e]} and ${indices[(e + 1) % n]} (length ${length} below tolerance ${lengthTolerance})`,
      )
    }
  }

  // Newell normal (its length is the polygon double area when planar).
  let nx = 0
  let ny = 0
  let nz = 0
  for (let i = 0; i < n; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    nx += (a.y - b.y) * (a.z + b.z)
    ny += (a.z - b.z) * (a.x + b.x)
    nz += (a.x - b.x) * (a.y + b.y)
  }
  const newellLength = Math.hypot(nx, ny, nz)
  if (newellLength < doubleAreaTolerance) {
    return fail(
      `faces[${faceIndex}] is degenerate: double area ${newellLength} is below tolerance ${doubleAreaTolerance}`,
    )
  }
  const normal: Vec3 = { x: nx / newellLength, y: ny / newellLength, z: nz / newellLength }

  const origin = points[0]
  for (let i = 1; i < n; i += 1) {
    const deviation =
      (points[i].x - origin.x) * normal.x +
      (points[i].y - origin.y) * normal.y +
      (points[i].z - origin.z) * normal.z
    if (Math.abs(deviation) > lengthTolerance) {
      return fail(
        `faces[${faceIndex}] is nonplanar: corner ${indices[i]} deviates ${Math.abs(deviation)} from the Newell plane (tolerance ${lengthTolerance})`,
      )
    }
  }

  const projected = points.map(faceProjection(normal))
  const crossEps = 1e-12 * d * d
  const coordinateEps = 1e-9 * d

  let projectedDoubleArea = 0
  for (let i = 0; i < n; i += 1) {
    const a = projected[i]
    const b = projected[(i + 1) % n]
    projectedDoubleArea += a.x * b.y - b.x * a.y
  }
  if (Math.abs(projectedDoubleArea) < doubleAreaTolerance) {
    return fail(
      `faces[${faceIndex}] is degenerate: projected double area ${Math.abs(projectedDoubleArea)} is below tolerance ${doubleAreaTolerance}`,
    )
  }
  const winding = Math.sign(projectedDoubleArea)

  // Adjacent collinear corners may continue forward (preserved chains) but
  // must not fold back over the previous edge.
  for (let i = 0; i < n; i += 1) {
    const prev = projected[(i - 1 + n) % n]
    const current = projected[i]
    const next = projected[(i + 1) % n]
    if (Math.abs(cross2Point(prev, current, next)) <= crossEps) {
      const dot =
        (current.x - prev.x) * (next.x - current.x) +
        (current.y - prev.y) * (next.y - current.y)
      if (dot < -crossEps) {
        return fail(
          `faces[${faceIndex}] is folded at vertex ${indices[i]}: the loop backtracks over its previous edge`,
        )
      }
    }
  }

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const adjacent = j === i + 1 || (i === 0 && j === n - 1)
      if (adjacent) continue
      const intersects = segmentsIntersectInclusive(
        projected[i],
        projected[(i + 1) % n],
        projected[j],
        projected[(j + 1) % n],
        crossEps,
        coordinateEps,
      )
      if (intersects) {
        return fail(
          `faces[${faceIndex}] is self-intersecting: edges ${i} (${indices[i]}->${indices[(i + 1) % n]}) and ${j} (${indices[j]}->${indices[(j + 1) % n]}) intersect`,
        )
      }
    }
  }

  let triangles: Array<readonly [number, number, number]>
  try {
    triangles = triangulateFace(points, normal)
  } catch {
    return fail(`faces[${faceIndex}] could not be triangulated`)
  }
  if (triangles.length !== n - 2) {
    return fail(
      `faces[${faceIndex}] triangulation produced ${triangles.length} triangles, expected ${n - 2}; every loop corner must be preserved`,
    )
  }

  const directedEdges = new Map<string, number>()
  const cornerUsed = new Array<boolean>(n).fill(false)
  let triangulatedDoubleArea = 0
  for (let t = 0; t < triangles.length; t += 1) {
    const [ia, ib, ic] = triangles[t]
    if (
      ia === ib || ib === ic || ia === ic ||
      ia < 0 || ib < 0 || ic < 0 || ia >= n || ib >= n || ic >= n
    ) {
      return fail(`faces[${faceIndex}] triangulation produced a degenerate triangle ${t}`)
    }
    cornerUsed[ia] = true
    cornerUsed[ib] = true
    cornerUsed[ic] = true
    const projectedCross = cross2Point(projected[ia], projected[ib], projected[ic])
    if (winding * projectedCross <= 0) {
      return fail(
        `faces[${faceIndex}] triangle ${t} winds against the loop winding`,
      )
    }
    triangulatedDoubleArea += winding * projectedCross
    const a = points[ia]
    const b = points[ib]
    const c = points[ic]
    const ux = b.x - a.x
    const uy = b.y - a.y
    const uz = b.z - a.z
    const vx = c.x - a.x
    const vy = c.y - a.y
    const vz = c.z - a.z
    const triangleDoubleArea = Math.hypot(
      uy * vz - uz * vy,
      uz * vx - ux * vz,
      ux * vy - uy * vx,
    )
    if (triangleDoubleArea < doubleAreaTolerance) {
      return fail(
        `faces[${faceIndex}] triangle ${t} is degenerate: double area ${triangleDoubleArea} is below tolerance ${doubleAreaTolerance}`,
      )
    }
    for (const [from, to] of [[ia, ib], [ib, ic], [ic, ia]] as const) {
      const key = `${from}->${to}`
      directedEdges.set(key, (directedEdges.get(key) ?? 0) + 1)
    }
  }

  for (let i = 0; i < n; i += 1) {
    const next = (i + 1) % n
    if (directedEdges.get(`${i}->${next}`) !== 1) {
      return fail(
        `faces[${faceIndex}] triangulation does not cover boundary edge ${indices[i]}->${indices[next]} exactly once`,
      )
    }
    if (!cornerUsed[i]) {
      return fail(
        `faces[${faceIndex}] triangulation drops loop corner ${indices[i]}`,
      )
    }
  }

  const targetArea = Math.abs(projectedDoubleArea)
  const areaSlack = Math.max(4 * doubleAreaTolerance, 1e-7 * targetArea)
  if (Math.abs(triangulatedDoubleArea - targetArea) > areaSlack) {
    return fail(
      `faces[${faceIndex}] triangulation covers double area ${triangulatedDoubleArea}, expected ${targetArea} for the loop`,
    )
  }

  return null
}

interface NormalizedReferenceContext {
  materialIds: ReadonlySet<string> | null
  textureIds: ReadonlySet<string> | null
  validateTextureSlot: ((textureId: string, slot: number) => boolean) | null
}

function normalizeMeshInput(
  input: unknown,
  prefix: string,
  references: NormalizedReferenceContext,
): NormalizeResult {
  const rootPath = prefix === '' ? 'mesh' : prefix
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [
        {
          reason: 'invalid-mesh',
          path: rootPath,
          message: 'expected a mesh input object with position, vertices and faces',
        },
      ],
    }
  }
  const { vertices: rawVertices, faces: rawFaces } = input
  if (!Array.isArray(rawVertices)) {
    return fail(prefix, 'vertices', 'invalid-mesh', 'expected vertices to be an array of [x, y, z] triples')
  }
  if (!Array.isArray(rawFaces)) {
    return fail(prefix, 'faces', 'invalid-mesh', 'expected faces to be an array of { indices } records')
  }

  // B-count preflight: lengths only, before any element validation/allocation.
  if (rawVertices.length > MAX_GENERATED_MESH_VERTICES) {
    return fail(
      prefix,
      'vertices',
      'expansion-budget-exceeded',
      `generated mesh has ${rawVertices.length} vertices, exceeding the cap of ${MAX_GENERATED_MESH_VERTICES}`,
    )
  }
  if (rawFaces.length > MAX_GENERATED_MESH_FACES) {
    return fail(
      prefix,
      'faces',
      'expansion-budget-exceeded',
      `generated mesh has ${rawFaces.length} faces, exceeding the cap of ${MAX_GENERATED_MESH_FACES}`,
    )
  }
  const counts = countGeneratedMeshInput(input) as {
    vertices: number
    faces: number
    corners: number
  }
  if (counts.corners > MAX_GENERATED_MESH_CORNERS) {
    return fail(
      prefix,
      'faces',
      'expansion-budget-exceeded',
      `generated mesh has more than ${MAX_GENERATED_MESH_CORNERS} corners, exceeding the cap`,
    )
  }
  if (rawVertices.length < MIN_GENERATED_MESH_VERTICES) {
    return fail(
      prefix,
      'vertices',
      'invalid-mesh',
      `expected at least ${MIN_GENERATED_MESH_VERTICES} vertices to form a face loop; got ${rawVertices.length}`,
    )
  }
  if (rawFaces.length < 1) {
    return fail(prefix, 'faces', 'invalid-mesh', 'expected at least one face')
  }

  // Name.
  let name = DEFAULT_MESH_NAME
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      return fail(prefix, 'name', 'invalid-mesh', 'expected name to be a non-empty string when present')
    }
    name = input.name
  }

  // Transform: position required; rotation/scale default to identity/unit.
  const positionResult = readVec3Field(input.position, joinPath(prefix, 'position'), 'position')
  if (!positionResult.ok) return { ok: false, issues: [positionResult.issue] }
  const position = positionResult.vec

  let rotation: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
  if (input.rotation !== undefined) {
    if (!isRecord(input.rotation)) {
      return fail(prefix, 'rotation', 'invalid-mesh', 'expected rotation to be an { x, y, z, w } object of finite numbers')
    }
    const quat = { x: 0, y: 0, z: 0, w: 0 }
    for (const axis of ['x', 'y', 'z', 'w'] as const) {
      const entry: unknown = input.rotation[axis]
      if (!isFiniteNumber(entry)) {
        return fail(
          prefix,
          `rotation.${axis}`,
          'invalid-mesh',
          `expected rotation.${axis} to be a finite number; got ${JSON.stringify(entry)}`,
        )
      }
      quat[axis] = entry
    }
    const norm = Math.hypot(quat.x, quat.y, quat.z, quat.w)
    if (!Number.isFinite(norm) || norm <= 1e-8) {
      return fail(prefix, 'rotation', 'invalid-mesh', 'expected rotation quaternion to have a finite norm greater than 1e-8')
    }
    rotation = quat
  }

  let scale: Vec3 = { x: 1, y: 1, z: 1 }
  if (input.scale !== undefined) {
    const scaleResult = readVec3Field(input.scale, joinPath(prefix, 'scale'), 'scale')
    if (!scaleResult.ok) return { ok: false, issues: [scaleResult.issue] }
    for (const axis of ['x', 'y', 'z'] as const) {
      if (scaleResult.vec[axis] <= 0) {
        return fail(
          prefix,
          `scale.${axis}`,
          'invalid-mesh',
          `expected scale.${axis} to be positive; got ${scaleResult.vec[axis]}`,
        )
      }
    }
    scale = scaleResult.vec
  }

  // Mesh-level fallback colour (validated before any face uses it).
  let meshColor: Rgba | undefined
  if (input.baseColor !== undefined) {
    const colorResult = validateRgbaValue(input.baseColor, joinPath(prefix, 'baseColor'))
    if (!colorResult.ok) return { ok: false, issues: [colorResult.issue] }
    meshColor = colorResult.color
  }

  // Vertices: finite triples within the local coordinate bound.
  const vertices: Vec3[] = []
  for (let i = 0; i < rawVertices.length; i += 1) {
    const triple: unknown = rawVertices[i]
    if (!Array.isArray(triple) || triple.length !== 3) {
      return fail(prefix, `vertices[${i}]`, 'invalid-mesh', `expected vertices[${i}] to be an [x, y, z] triple`)
    }
    const vec = { x: 0, y: 0, z: 0 }
    const axes = ['x', 'y', 'z'] as const
    for (let axisIndex = 0; axisIndex < 3; axisIndex += 1) {
      const entry: unknown = triple[axisIndex]
      const axis = axes[axisIndex]
      if (!isFiniteNumber(entry)) {
        return fail(
          prefix,
          `vertices[${i}][${axisIndex}]`,
          'invalid-mesh',
          `expected vertices[${i}][${axisIndex}] (${axis}) to be a finite number; got ${JSON.stringify(entry)}`,
        )
      }
      if (Math.abs(entry) > MAX_GENERATED_MESH_COORDINATE) {
        return fail(
          prefix,
          `vertices[${i}][${axisIndex}]`,
          'invalid-mesh',
          `expected vertices[${i}][${axisIndex}] (${axis}) to have absolute value at most ${MAX_GENERATED_MESH_COORDINATE}; got ${entry}`,
        )
      }
      vec[axis] = entry
    }
    vertices.push(vec)
  }

  // Faces: shape, indices, distinct corners, colour, smooth flag, geometry.
  const faces: NormalizedFace[] = []
  for (let f = 0; f < rawFaces.length; f += 1) {
    const rawFace: unknown = rawFaces[f]
    if (!isRecord(rawFace)) {
      return fail(prefix, `faces[${f}]`, 'invalid-mesh', `expected faces[${f}] to be an { indices } object`)
    }
    const rawIndices: unknown = rawFace.indices
    if (
      !Array.isArray(rawIndices) ||
      rawIndices.length < MIN_GENERATED_MESH_FACE_CORNERS ||
      rawIndices.length > MAX_GENERATED_MESH_FACE_CORNERS
    ) {
      return fail(
        prefix,
        `faces[${f}].indices`,
        'invalid-mesh',
        `expected faces[${f}].indices to hold between ${MIN_GENERATED_MESH_FACE_CORNERS} and ${MAX_GENERATED_MESH_FACE_CORNERS} indices; got ${
          Array.isArray(rawIndices) ? rawIndices.length : 'a non-array'
        }`,
      )
    }
    const indices: number[] = []
    for (let c = 0; c < rawIndices.length; c += 1) {
      const entry: unknown = rawIndices[c]
      if (
        typeof entry !== 'number' ||
        !Number.isSafeInteger(entry) ||
        entry < 0 ||
        entry >= vertices.length
      ) {
        return fail(
          prefix,
          `faces[${f}].indices[${c}]`,
          'invalid-mesh',
          `expected faces[${f}].indices[${c}] to be a zero-based index into ${vertices.length} vertices; got ${JSON.stringify(entry)}`,
        )
      }
      if (indices.includes(entry)) {
        return fail(
          prefix,
          `faces[${f}].indices[${c}]`,
          'invalid-topology',
          `faces[${f}] repeats vertex ${entry} at corner ${c}; face corners must be distinct`,
        )
      }
      indices.push(entry)
    }

    let faceColor: Rgba = meshColor ?? DEFAULT_PRIMITIVE_BASE_COLOR
    if (rawFace.baseColor !== undefined) {
      const colorResult = validateRgbaValue(
        rawFace.baseColor,
        joinPath(prefix, `faces[${f}].baseColor`),
      )
      if (!colorResult.ok) return { ok: false, issues: [colorResult.issue] }
      faceColor = colorResult.color
    }

    let smoothShading = false
    if (rawFace.smoothShading !== undefined) {
      if (typeof rawFace.smoothShading !== 'boolean') {
        return fail(
          prefix,
          `faces[${f}].smoothShading`,
          'invalid-mesh',
          `expected faces[${f}].smoothShading to be a boolean when present; got ${JSON.stringify(rawFace.smoothShading)}`,
        )
      }
      smoothShading = rawFace.smoothShading
    }

    // Material binding (G04): a nonblank existing material id, stored
    // verbatim. Existence is enforced when the caller supplied the
    // working-document material set; the shared resolver owns precedence.
    let materialId: string | null = null
    if (rawFace.materialId !== undefined) {
      if (
        typeof rawFace.materialId !== 'string' ||
        rawFace.materialId.trim().length === 0
      ) {
        return fail(
          prefix,
          `faces[${f}].materialId`,
          'invalid-mesh',
          `expected faces[${f}].materialId to be a non-empty material id string when present; got ${JSON.stringify(rawFace.materialId)}`,
        )
      }
      materialId = rawFace.materialId
      if (references.materialIds !== null && !references.materialIds.has(materialId)) {
        return fail(
          prefix,
          `faces[${f}].materialId`,
          'invalid-mesh',
          `faces[${f}].materialId references unknown material "${materialId}"`,
        )
      }
    }

    // Texture mapping (G04): an existing texture, a valid slot for it,
    // and one finite upper-left UV pair per corner, copied verbatim
    // (tiling values outside 0-1 are preserved; no texture is created).
    let mapping: NormalizedFace['mapping'] = null
    if (rawFace.mapping !== undefined) {
      const mappingPath = `faces[${f}].mapping`
      const rawMapping: unknown = rawFace.mapping
      if (!isRecord(rawMapping)) {
        return fail(
          prefix,
          mappingPath,
          'invalid-mesh',
          `expected ${mappingPath} to be a { textureId, slot, uvs } object when present`,
        )
      }
      const rawTextureId: unknown = rawMapping.textureId
      if (typeof rawTextureId !== 'string' || rawTextureId.trim().length === 0) {
        return fail(
          prefix,
          `${mappingPath}.textureId`,
          'invalid-mesh',
          `expected ${mappingPath}.textureId to be a non-empty texture id string; got ${JSON.stringify(rawTextureId)}`,
        )
      }
      if (references.textureIds !== null && !references.textureIds.has(rawTextureId)) {
        return fail(
          prefix,
          `${mappingPath}.textureId`,
          'invalid-mesh',
          `${mappingPath}.textureId references unknown texture "${rawTextureId}"`,
        )
      }
      const rawSlot: unknown = rawMapping.slot
      if (typeof rawSlot !== 'number' || !Number.isSafeInteger(rawSlot) || rawSlot < 0) {
        return fail(
          prefix,
          `${mappingPath}.slot`,
          'invalid-mesh',
          `expected ${mappingPath}.slot to be a non-negative safe-integer texture slot; got ${JSON.stringify(rawSlot)}`,
        )
      }
      if (
        references.validateTextureSlot !== null &&
        !references.validateTextureSlot(rawTextureId, rawSlot)
      ) {
        return fail(
          prefix,
          `${mappingPath}.slot`,
          'invalid-mesh',
          `${mappingPath}.slot ${rawSlot} is not a valid slot for texture "${rawTextureId}"`,
        )
      }
      const rawUvs: unknown = rawMapping.uvs
      if (!Array.isArray(rawUvs)) {
        return fail(
          prefix,
          `${mappingPath}.uvs`,
          'invalid-mesh',
          `expected ${mappingPath}.uvs to hold one { u, v } pair per corner (${indices.length})`,
        )
      }
      if (rawUvs.length !== indices.length) {
        return fail(
          prefix,
          `${mappingPath}.uvs`,
          'invalid-mesh',
          `expected ${indices.length} UV pairs for ${indices.length} corners, received ${rawUvs.length}`,
        )
      }
      const uvs: Uv[] = []
      for (let c = 0; c < rawUvs.length; c += 1) {
        const rawUv: unknown = rawUvs[c]
        if (!isRecord(rawUv)) {
          return fail(
            prefix,
            `${mappingPath}.uvs[${c}]`,
            'invalid-mesh',
            `expected ${mappingPath}.uvs[${c}] to be a { u, v } object`,
          )
        }
        for (const axis of ['u', 'v'] as const) {
          const entry: unknown = rawUv[axis]
          if (!isFiniteNumber(entry)) {
            return fail(
              prefix,
              `${mappingPath}.uvs[${c}].${axis}`,
              'invalid-mesh',
              `expected ${mappingPath}.uvs[${c}].${axis} to be a finite number; got ${JSON.stringify(entry)}`,
            )
          }
        }
        uvs.push({ u: rawUv.u as number, v: rawUv.v as number })
      }
      mapping = { textureId: rawTextureId, slot: rawSlot, uvs }
    }

    // Geometry: simple planar loop checks (before any triangulation use).
    const loopIssue = validateSimplePolygonLoop(
      indices.map((index) => vertices[index]),
      indices,
      f,
    )
    if (loopIssue) {
      return fail(prefix, `faces[${f}].indices`, loopIssue.reason, loopIssue.message)
    }

    faces.push({
      indices: [...indices],
      baseColor: [...faceColor] as Rgba,
      smoothShading,
      materialId,
      mapping:
        mapping === null
          ? null
          : {
              textureId: mapping.textureId,
              slot: mapping.slot,
              uvs: mapping.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
            },
    })
  }

  // Every vertex must be referenced by at least one face.
  const referenced = new Array<boolean>(vertices.length).fill(false)
  for (const face of faces) {
    for (const index of face.indices) referenced[index] = true
  }
  for (let i = 0; i < vertices.length; i += 1) {
    if (!referenced[i]) {
      return fail(
        prefix,
        `vertices[${i}]`,
        'invalid-topology',
        `vertices[${i}] is not referenced by any face (unused vertices are rejected)`,
      )
    }
  }

  // Duplicate loops, canonicalised so rotation/reversal compare equal.
  const faceByKey = new Map<string, number>()
  for (let f = 0; f < faces.length; f += 1) {
    const key = canonicalCycleKey(faces[f].indices)
    const first = faceByKey.get(key)
    if (first !== undefined) {
      return fail(
        prefix,
        `faces[${f}].indices`,
        'invalid-topology',
        `faces[${f}] duplicates faces[${first}] (same corners, even when rotated or reversed)`,
      )
    }
    faceByKey.set(key, f)
  }

  // Indexed edge map: incidence (at most two faces) and directed conflicts.
  interface EdgeOccurrence {
    face: number
    corner: number
    from: number
    to: number
  }
  const edgeMap = new Map<string, EdgeOccurrence[]>()
  const edgeKey = (p: number, q: number): string =>
    p < q ? `${p},${q}` : `${q},${p}`
  for (let f = 0; f < faces.length; f += 1) {
    const loop = faces[f].indices
    for (let corner = 0; corner < loop.length; corner += 1) {
      const from = loop[corner]
      const to = loop[(corner + 1) % loop.length]
      const key = edgeKey(from, to)
      const occurrences = edgeMap.get(key) ?? []
      if (occurrences.length >= 2) {
        return fail(
          prefix,
          `faces[${f}].indices[${corner}]`,
          'invalid-topology',
          `edge ${Math.min(from, to)}-${Math.max(from, to)} has more than 2 incident faces; at most 2 allowed`,
        )
      }
      const clash = occurrences.find(
        (occurrence) => occurrence.from === from && occurrence.to === to,
      )
      if (clash) {
        return fail(
          prefix,
          `faces[${f}].indices[${corner}]`,
          'invalid-topology',
          `faces[${f}] walks edge ${from}->${to} in the same direction as faces[${clash.face}]; a shared edge must be walked once in each direction`,
        )
      }
      occurrences.push({ face: f, corner, from, to })
      edgeMap.set(key, occurrences)
    }
  }

  // Connected fans: faces at one vertex must link through edges at that vertex.
  const facesByVertex = new Map<number, number[]>()
  for (let f = 0; f < faces.length; f += 1) {
    for (const index of faces[f].indices) {
      const list = facesByVertex.get(index) ?? []
      list.push(f)
      facesByVertex.set(index, list)
    }
  }
  for (let v = 0; v < vertices.length; v += 1) {
    const incident = facesByVertex.get(v) ?? []
    if (incident.length < 2) continue
    const incidentSet = new Set(incident)
    const neighbours = new Map<number, Set<number>>(
      incident.map((f) => [f, new Set<number>()]),
    )
    for (const f of incident) {
      for (const w of faces[f].indices) {
        if (w === v) continue
        for (const occurrence of edgeMap.get(edgeKey(v, w)) ?? []) {
          if (occurrence.face !== f && incidentSet.has(occurrence.face)) {
            neighbours.get(f)?.add(occurrence.face)
            neighbours.get(occurrence.face)?.add(f)
          }
        }
      }
    }
    const seen = new Set<number>([incident[0]])
    const stack = [incident[0]]
    while (stack.length > 0) {
      const current = stack.pop() as number
      for (const next of neighbours.get(current) ?? []) {
        if (!seen.has(next)) {
          seen.add(next)
          stack.push(next)
        }
      }
    }
    if (seen.size !== incident.length) {
      return fail(
        prefix,
        `vertices[${v}]`,
        'invalid-topology',
        `vertex ${v} has disconnected incident fans (faces ${incident.join(', ')} do not connect through edges at this vertex)`,
      )
    }
  }

  return { ok: true, value: { name, position, rotation, scale, vertices, faces } }
}

/** First free element prefix: tries `seed`, then `seed-1`, `seed-2`, ... */
function resolveElementPrefix(seed: string, occupied: ReadonlySet<string>, normalized: NormalizedMeshInput): string {
  let prefix = seed
  let suffix = 0
  for (;;) {
    let free = true
    for (let i = 0; i < normalized.vertices.length && free; i += 1) {
      if (occupied.has(`${prefix}-v${i}`)) free = false
    }
    for (let f = 0; f < normalized.faces.length && free; f += 1) {
      if (occupied.has(`${prefix}-f${f}`)) free = false
    }
    if (free) return prefix
    suffix += 1
    prefix = `${seed}-${suffix}`
  }
}

function buildMeshFromNormalized(
  normalized: NormalizedMeshInput,
  prefixSeed: string,
  occupied: ReadonlySet<string>,
): Mesh {
  const prefix = resolveElementPrefix(prefixSeed, occupied, normalized)
  const vertexIds = normalized.vertices.map((_, i) => `${prefix}-v${i}`)
  const vertices: MeshVertex[] = normalized.vertices.map((position, i) => ({
    id: vertexIds[i],
    position: { x: position.x, y: position.y, z: position.z },
  }))
  const faces: Face[] = normalized.faces.map((face, f) => ({
    id: `${prefix}-f${f}`,
    vertexIds: face.indices.map((index) => vertexIds[index]),
    baseColor: [...face.baseColor] as Rgba,
    ...(face.materialId !== null ? { materialId: face.materialId } : {}),
    ...(face.mapping !== null
      ? {
          textureId: face.mapping.textureId,
          slot: face.mapping.slot,
          uvs: face.mapping.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
        }
      : { textureId: null, slot: null, uvs: null }),
    ...(face.smoothShading ? { smoothShading: true as const } : {}),
  }))
  return { vertices, faces }
}

interface InternalBuild {
  normalized: NormalizedMeshInput
  mesh: Mesh
}

function buildInternal(
  input: unknown,
  options: {
    prefixSeed: string
    partId?: string
    occupiedIds?: Iterable<string>
    path?: string
    references?: GeneratedMeshReferenceContext
  },
): InternalBuild | { ok: false; issues: GeneratedMeshIssue[] } {
  const prefix = options.path ?? ''
  if (typeof options.prefixSeed !== 'string' || options.prefixSeed.trim().length === 0) {
    return fail(prefix, 'idPrefix', 'invalid-mesh', 'expected a non-empty id prefix')
  }
  const occupied = new Set<string>(options.occupiedIds ?? [])
  if (options.partId !== undefined && occupied.has(options.partId)) {
    return fail(
      prefix,
      'id',
      'invalid-mesh',
      `part id "${options.partId}" is already in use`,
    )
  }
  const normalized = normalizeMeshInput(input, prefix, {
    materialIds:
      options.references?.materialIds === undefined
        ? null
        : new Set(options.references.materialIds),
    textureIds:
      options.references?.textureIds === undefined
        ? null
        : new Set(options.references.textureIds),
    validateTextureSlot: options.references?.validateTextureSlot ?? null,
  })
  if (!normalized.ok) return normalized
  return {
    normalized: normalized.value,
    mesh: buildMeshFromNormalized(normalized.value, options.prefixSeed, occupied),
  }
}

/**
 * Validate `input` and build its native mesh (no part record). Deterministic
 * ids come from `options.idPrefix`, suffixed on collision with
 * `options.occupiedIds`. Returns the first issue found, with a path rooted
 * at `options.path` when supplied.
 */
export function buildGeneratedMesh(
  input: MeshInput,
  options: BuildGeneratedMeshOptions,
): BuildGeneratedMeshResult {
  const built = buildInternal(input, {
    prefixSeed: options.idPrefix,
    occupiedIds: options.occupiedIds,
    path: options.path,
    references: options,
  })
  if ('issues' in built) return built
  return { ok: true, mesh: built.mesh }
}

/**
 * Validate `input` and build a complete native part: placement from the
 * input (identity rotation / unit scale / zero pivot by default), name
 * defaulting to `Mesh`, faces coloured per face -> mesh -> default and
 * optionally material-bound / texture-mapped per face (G04). Returns the
 * first issue found and no part on any rejection.
 */
export function buildGeneratedPart(
  input: MeshInput,
  options: BuildGeneratedPartOptions,
): BuildGeneratedPartResult {
  const prefix = options.path ?? ''
  if (typeof options.id !== 'string' || options.id.trim().length === 0) {
    return fail(prefix, 'id', 'invalid-mesh', 'expected a non-empty part id')
  }
  if (
    options.parentGroupId !== undefined &&
    options.parentGroupId !== null &&
    (typeof options.parentGroupId !== 'string' ||
      options.parentGroupId.trim().length === 0)
  ) {
    return fail(
      prefix,
      'parentGroupId',
      'invalid-mesh',
      'expected parentGroupId to be a group id or null when present',
    )
  }
  const built = buildInternal(input, {
    prefixSeed: options.id,
    partId: options.id,
    occupiedIds: options.occupiedIds,
    path: prefix,
    references: options,
  })
  if ('issues' in built) return built
  const { normalized } = built
  const transform = {
    ...createIdentityTransform(),
    position: { ...normalized.position },
    rotation: { ...normalized.rotation },
    scale: { ...normalized.scale },
  }
  return {
    ok: true,
    part: createPart({
      id: options.id,
      name: normalized.name,
      parentGroupId: options.parentGroupId ?? null,
      transform,
      mesh: built.mesh,
    }),
  }
}
