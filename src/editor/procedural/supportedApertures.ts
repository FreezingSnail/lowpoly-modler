/**
 * G5 (lowpoly-modler-5pss.5.5): cut supported apertures and recess
 * components with beveled lips on bounded planar/faceted patches.
 *
 * This module composes the existing inset / cut / bevel kernels'
 * contracts for the one patch shapes they support, instead of widening
 * those kernels:
 *
 * - `inset` is a first-class single-patch inset and delegates to
 *   `insetFaceWithPaint` (centre keeps its slot with cropped UVs, border
 *   quads get freshly allocated slots sampled from the source — the
 *   established paint contract).
 * - `recess` replaces one planar convex face with a frame (the inset
 *   border), an optional beveled lip (profile rings between the frame
 *   landing and the wall, the bevel-edge strip pattern), straight walls
 *   and a floor that keeps the source face id, texture/slot and affine
 *   UV ownership. The floor is the "recessed instrument" seat.
 * - `passage` builds matched inner and outer loops: front and rear
 *   frames + lips joined by tunnel walls, with NO cap face. On a closed
 *   mesh it requires the explicit parallel opposite face (matched,
 *   bijective corner correspondence checked by projection); on a
 *   two-sided single-face panel it synthesizes the rear loop at the
 *   declared thickness. The result is the "open passage".
 *
 * Supported patches are deliberately narrow and every refusal is a
 * named {@link SupportedApertureError} raised BEFORE any replacement
 * document is built (the input snapshot is never mutated):
 * one strictly convex planar face on a closed, consistently wound
 * component, or a single-face effectively-two-sided panel. Multi-face
 * patches, open/non-manifold components, nonplanar/concave/degenerate
 * faces, crossing UV seams (UVs leaving their atlas slot) and
 * non-affine mapped loops are refused with explicit codes.
 * Locked/hidden parts (view state or `extras.locked`), skinned parts,
 * locked paint layouts, unsafe bevel widths, an inset margin that
 * reaches the patch boundary seam, insufficient recess clearance and a
 * blocked rear sightline all reject before mutation.
 *
 * The candidate is revalidated before publication: manifold edge
 * incidence (every component edge walked once at a panel boundary or
 * twice oppositely), wall/frame/floor winding, triangulation boundary
 * coverage, and a clear centre sightline (for a passage: no hit between
 * the front and rear aperture centres in either direction, i.e. no
 * hidden cap). Bevel/wall strips start solid with the source base
 * colour and receive fresh atlas slots through the shared `allocateUv`
 * allocator atomically, exactly like bevel-edge strips; an allocation
 * failure discards the candidate. {@link supportedApertureEdit} is a
 * single `DocumentEdit`, so a session apply is exactly one undo step.
 *
 * Wiring (reported, not done here — see evidence/5.5.md): the G4
 * support anchors in `conformPart.ts`/`curvedArmorBinding.ts` are
 * consumed read-only by callers that bind recessed instruments to a
 * support; persisting aperture records beside the document, a DSL
 * command (`create-supported-aperture`) and MCP advertisement live in
 * `document.ts` / `editDsl.ts` / `editBatchDeclarations.ts`, which are
 * outside this bead's file ownership.
 */

import {
  PAINT_SLOT_SIZE,
  allocateUv,
  paintSlotLocation,
  projectAtlasPageIndex,
  type PaintRegionAllocation,
} from '../../paint/allocateUv'
import {
  assertValidProjectDocument,
  isEffectivelyTwoSided,
  type Face,
  type MeshVertex,
  type PartRecord,
  type ProjectDocument,
  type Uv,
  type Vec3,
} from '../document'
import {
  isPartHidden,
  isPartLocked,
  type PartViewState,
} from '../editability'
import { faceNormal, triangulateFace } from '../faceGeometry'
import { insetFace } from '../insetFace'
import { insetFaceWithPaint } from '../insetFacePaint'
import { buildMeshAdjacency, type MeshAdjacency } from '../meshAdjacency'
import type { BevelSegments } from '../bevelEdge'
import type { DocumentEdit, EditorSession } from '../session'

/** Aperture modes: paint-preserving inset, capped recess, open passage. */
export type SupportedApertureMode = 'inset' | 'recess' | 'passage'

/** Widest affine UV deviation (texels) a retained loop may carry in. */
export const SUPPORTED_APERTURE_AFFINE_TOLERANCE_TEXELS = 1e-4

export type SupportedApertureErrorCode =
  | 'unknown-part'
  | 'unknown-face'
  | 'locked-part'
  | 'hidden-part'
  | 'skinned-part'
  | 'locked-paint-layout'
  | 'invalid-spec'
  | 'invalid-margin'
  | 'invalid-depth'
  | 'invalid-thickness'
  | 'invalid-bevel-width'
  | 'invalid-bevel-segments'
  | 'crossing-seam'
  | 'nonplanar-face'
  | 'concave-face'
  | 'degenerate-face'
  | 'non-affine-uv'
  | 'unknown-texture'
  | 'unsupported-patch'
  | 'unsupported-topology'
  | 'unsupported-passage-support'
  | 'missing-opposite-face'
  | 'opposite-not-parallel'
  | 'unmatched-loops'
  | 'insufficient-clearance'
  | 'sightline-blocked'
  | 'unsafe-bevel-width'
  | 'hidden-cap'
  | 'invalid-candidate'
  | 'paint-allocation-failed'

/** Typed failure carrying a stable code/path, like `ConformPartError`. */
export class SupportedApertureError extends Error {
  readonly code: SupportedApertureErrorCode
  readonly path: string

  constructor(code: SupportedApertureErrorCode, path: string, message: string) {
    super(message)
    this.name = 'SupportedApertureError'
    this.code = code
    this.path = path
  }
}

function fail(code: SupportedApertureErrorCode, path: string, message: string): never {
  throw new SupportedApertureError(code, path, message)
}

export interface SupportedApertureSpec {
  partId: string
  faceId: string
  mode: SupportedApertureMode
  /**
   * Inset margin in part-local units: the perpendicular distance from
   * the patch boundary to the aperture lip ring. Defaults to a quarter
   * of the patch inradius. Must stay below the inradius (the ring would
   * otherwise cross the patch boundary seam). Recess/passage only.
   */
  margin?: number
  /** Recess depth along the inward normal (part-local units, > 0). */
  depth?: number
  /**
   * Passage on a closed mesh: the explicit parallel opposite face whose
   * loop must match the front loop by projection. Required unless
   * `thickness` is set (panel passage).
   */
  oppositeFaceId?: string
  /**
   * Passage on a two-sided panel: synthesized rear-loop thickness along
   * the inward normal (part-local units, > 0). Mutually exclusive with
   * `oppositeFaceId`.
   */
  thickness?: number
  /**
   * Beveled-lip width in part-local units (in-plane and along-normal
   * chamfer extent). Default 0 (sharp lip). Must be strictly below the
   * margin and below the recess depth / half the passage thickness.
   */
  bevelWidth?: number
  /** Lip profile segments (1, 2 or 3); only used when bevelWidth > 0. */
  bevelSegments?: BevelSegments
}

export interface SupportedApertureOptions {
  /** Session view state carrying hidden/locked part ids. */
  viewState?: PartViewState
  /** Extra locked part ids (union with viewState). */
  lockedPartIds?: Iterable<string>
  /** Extra hidden part ids (union with viewState). */
  hiddenPartIds?: Iterable<string>
}

export interface SupportedApertureRingPreview {
  key: string
  /** Front corner index this ring vertex corresponds to (front order). */
  cornerIndex: number
  vertexId: string
  position: Vec3
}

export interface SupportedApertureSightlineEvidence {
  clear: boolean
  hitFaceId: string | null
  /** Distance to the nearest blocking hit, or null when clear. */
  distance: number | null
}

export interface SupportedAperturePlan {
  mode: SupportedApertureMode
  partId: string
  faceId: string
  /**
   * Component classification ('closed' manifold or single-face 'panel').
   * 'inset' records the paint-preserving inset delegate, which does not
   * call `classifyComponent` (recess/passage-scoped classification only).
   */
  componentKind: 'closed' | 'panel' | 'inset'
  margin: number | null
  depth: number | null
  thickness: number | null
  bevelWidth: number
  bevelSegments: BevelSegments
  /** Recess: distance from floor to nearest opposing hit (null = none). */
  remainingClearance: number | null
  /** Passage centre-to-centre plane/thickness distance (null otherwise). */
  passageLength: number | null
  sightline: SupportedApertureSightlineEvidence
  frameFaceIds: string[]
  bevelFaceIds: string[]
  wallFaceIds: string[]
  /** Recess floor face id (the source face id); null for passage/inset. */
  floorFaceId: string | null
  tunnelFaceIds: string[]
  rearFrameFaceIds: string[]
  rearBevelFaceIds: string[]
  /** Lip ring vertices (front order) — the aperture mouth. */
  lipVertexIds: string[]
  lipPositions: Vec3[]
  /** Recess floor ring / passage rear lip ring vertices. */
  innerVertexIds: string[]
  innerPositions: Vec3[]
  /** All derived face ids in construction order (floor keeps source id). */
  derivedFaceIds: string[]
  /**
   * Faces receiving fresh paint allocation (bevel/wall/tunnel strips).
   * Empty for `inset` mode: its paint allocation is owned internally by
   * `insetFaceWithPaint`, which does not expose `PaintRegionAllocation[]`,
   * so inset results report `allocations: []` matching this list.
   */
  allocatedFaceIds: string[]
  /** New vertex ids created by the aperture (rings, rear outer). */
  newVertexIds: string[]
}

export type SupportedApertureProbe =
  | { readonly ok: true; readonly plan: SupportedAperturePlan }
  | { readonly ok: false; readonly code: string; readonly path: string; readonly reason: string }

export interface SupportedApertureTransaction {
  kind: 'supported-aperture'
  undoLabel: string
  affectedPartId: string
  affectedFaceIds: string[]
  /** The whole aperture is one document edit: exactly one undo step. */
  undoSteps: 1
}

export interface SupportedApertureResult {
  document: ProjectDocument
  plan: SupportedAperturePlan
  allocations: PaintRegionAllocation[]
  transaction: SupportedApertureTransaction
}

/* ------------------------------------------------------------------ */
/* Small vector helpers.                                               */
/* ------------------------------------------------------------------ */

type V2 = { x: number; y: number }

const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const scale = (a: Vec3, f: number): Vec3 => ({ x: a.x * f, y: a.y * f, z: a.z * f })
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const length = (a: Vec3): number => Math.hypot(a.x, a.y, a.z)
const normalizeOrNull = (a: Vec3): Vec3 | null => {
  const len = length(a)
  return len > 0 && Number.isFinite(len)
    ? { x: a.x / len, y: a.y / len, z: a.z / len }
    : null
}
const cross2 = (a: V2, b: V2, c: V2): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function patchExtent(points: readonly Vec3[]): number {
  let extent = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      extent = Math.max(extent, length(sub(points[i], points[j])))
    }
  }
  return extent
}

function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) suffix += 1
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

function collectIds(document: ProjectDocument, kind: 'vertex' | 'face'): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    if (kind === 'vertex') {
      for (const vertex of part.mesh.vertices) ids.add(vertex.id)
    } else {
      for (const face of part.mesh.faces) ids.add(face.id)
    }
  }
  return ids
}

/* ------------------------------------------------------------------ */
/* Patch geometry: one strictly convex planar face in an orthonormal   */
/* (centroid, u, v, normal) frame.                                     */
/* ------------------------------------------------------------------ */

interface PatchGeometry {
  face: Face
  corners: Vec3[]
  normal: Vec3
  centroid: Vec3
  u: Vec3
  v: Vec3
  /** Corner coordinates in (u, v), relative to the centroid. */
  points2: V2[]
  /** Smallest centroid-to-edge-line distance (offset budget). */
  inradius: number
  extent: number
}

function buildPatchFrame(face: Face, corners: readonly Vec3[], extent: number): PatchGeometry {
  const normal = faceNormal(corners, extent * extent * 1e-12)
  if (normal === null) {
    fail('degenerate-face', 'faceId', `face "${face.id}" has no usable normal`)
  }
  const centroid: Vec3 = { x: 0, y: 0, z: 0 }
  for (const corner of corners) {
    centroid.x += corner.x / corners.length
    centroid.y += corner.y / corners.length
    centroid.z += corner.z / corners.length
  }
  const edge0 = sub(corners[1], corners[0])
  const edge0InPlane = sub(edge0, scale(normal!, dot(edge0, normal!)))
  const u = normalizeOrNull(edge0InPlane)
  if (u === null) {
    fail('degenerate-face', 'faceId', `face "${face.id}" has a degenerate first edge`)
  }
  const v = cross(normal!, u!)
  const points2: V2[] = corners.map((corner) => {
    const relative = sub(corner, centroid)
    return { x: dot(relative, u!), y: dot(relative, v) }
  })
  let inradius = Number.POSITIVE_INFINITY
  for (let i = 0; i < points2.length; i += 1) {
    const a = points2[i]
    const b = points2[(i + 1) % points2.length]
    const edgeLength = Math.hypot(b.x - a.x, b.y - a.y)
    if (edgeLength > 0) {
      // Centroid is the 2D origin.
      inradius = Math.min(inradius, Math.abs((b.x - a.x) * -a.y - (b.y - a.y) * -a.x) / edgeLength)
    }
  }
  return { face, corners: [...corners], normal: normal!, centroid, u: u!, v, points2, inradius, extent }
}

function patchGeometry(face: Face, corners: readonly Vec3[]): PatchGeometry {
  if (face.vertexIds.length < 3) {
    fail('degenerate-face', 'faceId', `face "${face.id}" needs at least three corners`)
  }
  if (new Set(face.vertexIds).size !== face.vertexIds.length) {
    fail('degenerate-face', 'faceId', `face "${face.id}" repeats a corner vertex`)
  }
  const extent = patchExtent(corners)
  if (!(extent > 0) || !Number.isFinite(extent)) {
    fail('degenerate-face', 'faceId', `face "${face.id}" is degenerate`)
  }
  const areaTolerance = extent * extent * 1e-12
  const normal = faceNormal(corners, areaTolerance)
  if (normal === null) {
    fail('degenerate-face', 'faceId', `face "${face.id}" has no usable normal`)
  }
  const lengthTolerance = extent * 1e-9
  for (let i = 0; i < corners.length; i += 1) {
    if (length(sub(corners[(i + 1) % corners.length], corners[i])) <= lengthTolerance) {
      fail('degenerate-face', 'faceId', `face "${face.id}" has a zero-length edge`)
    }
  }
  const planeTolerance = extent * 1e-6
  for (const corner of corners) {
    if (Math.abs(dot(sub(corner, corners[0]), normal!)) > planeTolerance) {
      fail('nonplanar-face', 'faceId', `face "${face.id}" is not planar; supported apertures need a planar patch`)
    }
  }
  const geom = buildPatchFrame(face, corners, extent)
  let areaTwice = 0
  for (let i = 0; i < geom.points2.length; i += 1) {
    const a = geom.points2[i]
    const b = geom.points2[(i + 1) % geom.points2.length]
    areaTwice += a.x * b.y - b.x * a.y
  }
  if (Math.abs(areaTwice) <= areaTolerance) {
    fail('degenerate-face', 'faceId', `face "${face.id}" has zero area`)
  }
  const winding = Math.sign(areaTwice)
  for (let i = 0; i < geom.points2.length; i += 1) {
    const cornerTurn = cross2(
      geom.points2[i],
      geom.points2[(i + 1) % geom.points2.length],
      geom.points2[(i + 2) % geom.points2.length],
    )
    if (winding * cornerTurn < -areaTolerance) {
      fail('concave-face', 'faceId', `face "${face.id}" is concave; supported apertures need a strictly convex patch`)
    }
    if (!(winding * cornerTurn > areaTolerance)) {
      fail('degenerate-face', 'faceId', `face "${face.id}" has a collinear corner; supported apertures need strictly convex patches`)
    }
  }
  return geom
}

function to2(geom: PatchGeometry, point: Vec3): V2 {
  const relative = sub(point, geom.centroid)
  return { x: dot(relative, geom.u), y: dot(relative, geom.v) }
}

/** Inward-offset polygon corners (2D) at perpendicular distance `d`. */
function offsetPoints2(geom: PatchGeometry, d: number): V2[] {
  const points = geom.points2
  const count = points.length
  const lines: { nx: number; ny: number; c: number }[] = []
  for (let i = 0; i < count; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % count]
    let nx = -(b.y - a.y)
    let ny = b.x - a.x
    const len = Math.hypot(nx, ny)
    nx /= len
    ny /= len
    // Inward = toward the centroid (the 2D origin).
    if (nx * -a.x + ny * -a.y < 0) {
      nx = -nx
      ny = -ny
    }
    lines.push({ nx, ny, c: nx * a.x + ny * a.y + d })
  }
  const out: V2[] = []
  for (let i = 0; i < count; i += 1) {
    const prev = lines[(i - 1 + count) % count]
    const next = lines[i]
    const det = prev.nx * next.ny - prev.ny * next.nx
    if (!(Math.abs(det) > 1e-12)) {
      fail('degenerate-face', 'faceId', `face "${geom.face.id}" cannot be inset: offset edges at corner ${i} are parallel`)
    }
    out.push({
      x: (prev.c * next.ny - next.c * prev.ny) / det,
      y: (prev.nx * next.c - next.nx * prev.c) / det,
    })
  }
  return out
}

function lift(geom: PatchGeometry, point2: V2, alongNormal: number): Vec3 {
  return {
    x: geom.centroid.x + geom.u.x * point2.x + geom.v.x * point2.y + geom.normal.x * alongNormal,
    y: geom.centroid.y + geom.u.y * point2.x + geom.v.y * point2.y + geom.normal.y * alongNormal,
    z: geom.centroid.z + geom.u.z * point2.x + geom.v.z * point2.y + geom.normal.z * alongNormal,
  }
}

/* ------------------------------------------------------------------ */
/* Raycast (segment vs fan triangles, sceneIntersections conventions). */
/* ------------------------------------------------------------------ */

export interface ApertureSightlineHit {
  distance: number
  faceId: string
  point: Vec3
}

const TRIANGLE_EPSILON = 1e-9

function segmentTriangleDistance(
  origin: Vec3,
  direction: Vec3,
  a: Vec3,
  b: Vec3,
  c: Vec3,
): number | null {
  const edge1 = sub(b, a)
  const edge2 = sub(c, a)
  const p = cross(direction, edge2)
  const determinant = dot(edge1, p)
  if (Math.abs(determinant) <= TRIANGLE_EPSILON) return null
  const inverse = 1 / determinant
  const offset = sub(origin, a)
  const u = dot(offset, p) * inverse
  if (u < -TRIANGLE_EPSILON || u > 1 + TRIANGLE_EPSILON) return null
  const q = cross(offset, edge1)
  const v = dot(direction, q) * inverse
  if (v < -TRIANGLE_EPSILON || u + v > 1 + TRIANGLE_EPSILON) return null
  const t = dot(edge2, q) * inverse
  if (t < -TRIANGLE_EPSILON) return null
  return t < 0 ? 0 : t
}

/**
 * Nearest hit of the segment `origin + t*direction` (t in
 * `[0, maxDistance]`) against the part's fan triangles. `direction`
 * need not be unit length; the returned distance is measured along it.
 */
export function raycastApertureSightline(
  document: ProjectDocument,
  partId: string,
  origin: Vec3,
  direction: Vec3,
  maxDistance: number,
  excludeFaceIds?: ReadonlySet<string>,
): ApertureSightlineHit | null {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    fail('unknown-part', 'partId', `unknown part "${partId}"`)
  }
  if (!isFiniteNumber(maxDistance) || maxDistance <= 0 || length(direction) <= 0) {
    fail('invalid-spec', 'maxDistance', 'sightline distance must be finite and > 0 with a non-zero direction')
  }
  const positions = new Map(part!.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
  let best: ApertureSightlineHit | null = null
  for (const face of part!.mesh.faces) {
    if (excludeFaceIds?.has(face.id)) continue
    const corners = face.vertexIds.map((vertexId) => positions.get(vertexId))
    if (corners.some((corner) => corner === undefined)) continue
    for (let i = 1; i + 1 < corners.length; i += 1) {
      const t = segmentTriangleDistance(origin, direction, corners[0]!, corners[i]!, corners[i + 1]!)
      if (t === null || t > maxDistance) continue
      if (best === null || t < best.distance) {
        best = {
          distance: t,
          faceId: face.id,
          point: {
            x: origin.x + direction.x * t,
            y: origin.y + direction.y * t,
            z: origin.z + direction.z * t,
          },
        }
      }
    }
  }
  return best
}

/* ------------------------------------------------------------------ */
/* Guards: locked/hidden/skinned, component classification, UV seams.  */
/* ------------------------------------------------------------------ */

function requirePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    fail('unknown-part', 'partId', `unknown part "${partId}"`)
  }
  return part!
}

function requireFace(part: PartRecord, faceId: string): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    fail('unknown-face', 'faceId', `unknown face "${faceId}" on part "${part.id}"`)
  }
  return face!
}

function vertexPositionMap(part: PartRecord): Map<string, Vec3> {
  return new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
}

function cornersOf(part: PartRecord, face: Face): Vec3[] {
  const positions = vertexPositionMap(part)
  return face.vertexIds.map((vertexId) => {
    const position = positions.get(vertexId)
    if (position === undefined) {
      fail('degenerate-face', 'faceId', `face "${face.id}" references unknown vertex "${vertexId}"`)
    }
    return position!
  })
}

function assertPartEditable(
  document: ProjectDocument,
  part: PartRecord,
  options: SupportedApertureOptions,
): void {
  const locked = new Set<string>(options.lockedPartIds ?? [])
  const hidden = new Set<string>(options.hiddenPartIds ?? [])
  if (options.viewState !== undefined) {
    for (const id of options.viewState.lockedPartIds) locked.add(id)
    for (const id of options.viewState.hiddenPartIds) hidden.add(id)
  }
  const extrasLocked = (part.extras as { locked?: unknown } | undefined)?.locked === true
  if (extrasLocked || locked.has(part.id) || (options.viewState !== undefined && isPartLocked(part.id, options.viewState))) {
    fail('locked-part', 'partId', `part "${part.id}" is locked; supported apertures reject locked parts before mutation`)
  }
  if (hidden.has(part.id) || (options.viewState !== undefined && isPartHidden(part.id, options.viewState))) {
    fail('hidden-part', 'partId', `part "${part.id}" is hidden; show it before cutting a supported aperture`)
  }
  if ((document.skins ?? []).some((skin) => skin.partId === part.id)) {
    fail('skinned-part', 'partId', `part "${part.id}" is skinned; an aperture would lose skin rows, so it rejects before mutation`)
  }
}

function componentFaceIds(sourceFaceId: string, adjacency: MeshAdjacency): Set<string> {
  const component = new Set<string>([sourceFaceId])
  const queue = [sourceFaceId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const edge of adjacency.edges) {
      if (!edge.faceIds.includes(current)) continue
      for (const faceId of edge.faceIds) {
        if (!component.has(faceId)) {
          component.add(faceId)
          queue.push(faceId)
        }
      }
    }
  }
  return component
}

type ComponentKind = 'closed' | 'panel'

/**
 * Recess/passage-scoped component classification: inset mode delegates to
 * `insetFaceWithPaint` and never calls this function.
 */
function classifyComponent(part: PartRecord, face: Face, adjacency: MeshAdjacency): ComponentKind {
  const component = componentFaceIds(face.id, adjacency)
  const incident = adjacency.edges.filter((edge) => edge.faceIds.some((id) => component.has(id)))
  const isManifoldPair = (edge: (typeof incident)[number]): boolean =>
    edge.occurrences.length === 2 &&
    edge.occurrences[0].faceId !== edge.occurrences[1].faceId &&
    edge.occurrences[0].fromVertexId === edge.occurrences[1].toVertexId &&
    edge.occurrences[0].toVertexId === edge.occurrences[1].fromVertexId
  for (const edge of incident) {
    if (edge.occurrences.length > 2 || new Set(edge.occurrences.map((o) => o.faceId)).size !== edge.faceIds.length) {
      fail('unsupported-topology', 'faceId', `face "${face.id}" sits on a non-manifold edge; supported apertures reject it before mutation`)
    }
  }
  if (incident.length > 0 && incident.every(isManifoldPair)) {
    return 'closed'
  }
  if (component.size === 1 && isEffectivelyTwoSided(face, part.mesh)) {
    return 'panel'
  }
  fail(
    'unsupported-patch',
    'faceId',
    `face "${face.id}": supported apertures cover a single planar patch on a closed mesh or a single-face two-sided panel; multi-face patches and open components are unsupported`,
  )
}

type UvEvaluator = (point2: V2) => Uv

/**
 * Validate UV ownership for one retained face: slot-bounded (no
 * crossing UV seam), textured, and affine within the shared texel
 * tolerance. Returns the evaluator over patch-plane 2D coordinates, or
 * null for solid faces.
 */
function fitRetainedUv(
  document: ProjectDocument,
  geom: PatchGeometry,
): { evaluator: UvEvaluator } | null {
  const face = geom.face
  if (face.textureId === null) return null
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (texture === undefined) {
    fail('unknown-texture', 'faceId', `face "${face.id}" references unknown texture "${face.textureId}"`)
  }
  if (texture!.layout?.locked === true) {
    fail('locked-paint-layout', 'faceId', `face "${face.id}" sits on locked paint layout "${texture!.id}"; an aperture would change its UV layout`)
  }
  if (face.uvs === null || face.uvs.length !== geom.corners.length) {
    fail('crossing-seam', 'faceId', `face "${face.id}" UV mapping does not match its corners (crossing seam)`)
  }
  const uvs = face.uvs
  // Seam check: UVs must stay inside their atlas slot (or the page).
  const pageIndex = projectAtlasPageIndex(texture!)
  if (pageIndex !== null) {
    let location: ReturnType<typeof paintSlotLocation>
    try {
      location = paintSlotLocation(face.slot, texture!.width, texture!.height)
    } catch {
      fail('crossing-seam', 'faceId', `face "${face.id}" slot ${face.slot} cannot be located; its UVs cross a seam`)
    }
    if (location!.pageIndex !== pageIndex) {
      fail('crossing-seam', 'faceId', `face "${face.id}" slot ${face.slot} does not belong to atlas page "${texture!.id}" (crossing seam)`)
    }
    const left = location!.x
    const top = location!.y
    const eps = 1e-6
    for (const uv of uvs) {
      const x = uv.u * texture!.width
      const y = uv.v * texture!.height
      if (
        !Number.isFinite(x) || !Number.isFinite(y) ||
        x < left - eps || x > left + PAINT_SLOT_SIZE + eps || y < top - eps || y > top + PAINT_SLOT_SIZE + eps
      ) {
        fail('crossing-seam', 'faceId', `face "${face.id}" UVs leave atlas slot ${face.slot}; supported apertures reject patches crossing a UV seam`)
      }
    }
  } else {
    for (const uv of uvs) {
      if (!Number.isFinite(uv.u) || !Number.isFinite(uv.v) || uv.u < -1e-9 || uv.u > 1 + 1e-9 || uv.v < -1e-9 || uv.v > 1 + 1e-9) {
        fail('crossing-seam', 'faceId', `face "${face.id}" UVs leave its texture page; supported apertures reject patches crossing a UV seam`)
      }
    }
  }
  // Affine fit on the best-conditioned corner triple.
  const points = geom.points2
  let best: readonly [number, number, number] | null = null
  let bestCross = 0
  let extentSquared = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const dx = points[i].x - points[j].x
      const dy = points[i].y - points[j].y
      extentSquared = Math.max(extentSquared, dx * dx + dy * dy)
    }
  }
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      for (let k = j + 1; k < points.length; k += 1) {
        const crossValue = Math.abs(cross2(points[i], points[j], points[k]))
        if (crossValue > bestCross) {
          bestCross = crossValue
          best = [i, j, k]
        }
      }
    }
  }
  if (best === null || bestCross <= extentSquared * 1e-12) {
    fail('non-affine-uv', 'faceId', `face "${face.id}" UV mapping is singular and cannot be preserved`)
  }
  const [i0, i1, i2] = best!
  const origin = points[i0]
  const e1 = { x: points[i1].x - origin.x, y: points[i1].y - origin.y }
  const e2 = { x: points[i2].x - origin.x, y: points[i2].y - origin.y }
  const determinant = e1.x * e2.y - e1.y * e2.x
  const o0 = uvs[i0]
  const du1 = { u: uvs[i1].u - o0.u, v: uvs[i1].v - o0.v }
  const du2 = { u: uvs[i2].u - o0.u, v: uvs[i2].v - o0.v }
  const evaluator: UvEvaluator = (point2) => {
    const dx = point2.x - origin.x
    const dy = point2.y - origin.y
    const alpha = (dx * e2.y - dy * e2.x) / determinant
    const beta = (-dx * e1.y + dy * e1.x) / determinant
    return { u: o0.u + alpha * du1.u + beta * du2.u, v: o0.v + alpha * du1.v + beta * du2.v }
  }
  for (let corner = 0; corner < points.length; corner += 1) {
    const predicted = evaluator(points[corner])
    const actual = uvs[corner]
    const deviation = Math.hypot(
      (predicted.u - actual.u) * texture!.width,
      (predicted.v - actual.v) * texture!.height,
    )
    if (!(deviation <= SUPPORTED_APERTURE_AFFINE_TOLERANCE_TEXELS)) {
      fail('non-affine-uv', 'faceId', `face "${face.id}" UV mapping is not affine, so its paint ownership cannot be preserved across the aperture`)
    }
  }
  return { evaluator }
}

/* ------------------------------------------------------------------ */
/* Spec validation.                                                    */
/* ------------------------------------------------------------------ */

interface ResolvedSpec {
  mode: SupportedApertureMode
  margin: number | null
  depth: number | null
  thickness: number | null
  oppositeFaceId: string | null
  bevelWidth: number
  bevelSegments: BevelSegments
}

function resolveSpec(spec: SupportedApertureSpec): ResolvedSpec {
  if (spec.mode !== 'inset' && spec.mode !== 'recess' && spec.mode !== 'passage') {
    fail('invalid-spec', 'mode', 'mode must be "inset", "recess" or "passage"')
  }
  const has = (key: keyof SupportedApertureSpec): boolean => spec[key] !== undefined
  if (spec.mode === 'inset') {
    if (has('margin') || has('depth') || has('thickness') || has('oppositeFaceId') || has('bevelSegments') || (has('bevelWidth') && spec.bevelWidth !== 0)) {
      fail('invalid-spec', 'mode', 'inset mode takes no margin/depth/thickness/opposite/bevel fields; use recess or passage')
    }
    return { mode: 'inset', margin: null, depth: null, thickness: null, oppositeFaceId: null, bevelWidth: 0, bevelSegments: 1 }
  }
  if (spec.mode === 'recess' && (has('oppositeFaceId') || has('thickness'))) {
    fail('invalid-spec', 'mode', 'recess mode takes no oppositeFaceId/thickness; use passage for a through opening')
  }
  if (spec.mode === 'passage' && has('depth')) {
    fail('invalid-spec', 'depth', 'passage depth is derived from the opposite face or thickness; do not supply depth')
  }
  if (spec.mode === 'passage' && has('oppositeFaceId') && has('thickness')) {
    fail('invalid-spec', 'thickness', 'passage support is ambiguous: supply either oppositeFaceId (closed mesh) or thickness (panel), not both')
  }
  let margin: number | null = null
  if (has('margin')) {
    if (!isFiniteNumber(spec.margin) || spec.margin! <= 0) {
      fail('invalid-margin', 'margin', 'margin must be a finite number > 0 (part-local units)')
    }
    margin = spec.margin!
  }
  let depth: number | null = null
  if (spec.mode === 'recess') {
    if (!isFiniteNumber(spec.depth) || spec.depth! <= 0) {
      fail('invalid-depth', 'depth', 'recess depth must be a finite number > 0 (part-local units)')
    }
    depth = spec.depth!
  }
  let thickness: number | null = null
  if (has('thickness')) {
    if (!isFiniteNumber(spec.thickness) || spec.thickness! <= 0) {
      fail('invalid-thickness', 'thickness', 'passage thickness must be a finite number > 0 (part-local units)')
    }
    thickness = spec.thickness!
  }
  const bevelWidth = spec.bevelWidth ?? 0
  if (!isFiniteNumber(bevelWidth) || bevelWidth < 0) {
    fail('invalid-bevel-width', 'bevelWidth', 'bevelWidth must be a finite number >= 0')
  }
  const bevelSegments = spec.bevelSegments ?? 1
  if (bevelSegments !== 1 && bevelSegments !== 2 && bevelSegments !== 3) {
    fail('invalid-bevel-segments', 'bevelSegments', 'bevelSegments must be 1, 2 or 3')
  }
  return {
    mode: spec.mode,
    margin,
    depth,
    thickness,
    oppositeFaceId: spec.oppositeFaceId ?? null,
    bevelWidth,
    bevelSegments,
  }
}

/* ------------------------------------------------------------------ */
/* Internal plan.                                                      */
/* ------------------------------------------------------------------ */

type DerivedRole = 'frame' | 'bevel' | 'wall' | 'tunnel' | 'floor' | 'rear-frame' | 'rear-bevel'

interface DerivedFacePlan {
  id: string
  role: DerivedRole
  vertexIds: string[]
  positions: Vec3[]
  /** Source face supplying base colour / retained texture ownership. */
  sourceFace: Face
  /** Retained-ownership roles keep the source texture/slot (affine UVs). */
  retained: boolean
  /** Patch geometry whose frame evaluates retained UVs. */
  uvGeom: PatchGeometry
  /** Expected outward direction for winding checks (frame/floor/bevel). */
  expectedNormal: Vec3 | null
  /** Aperture axis point for wall/tunnel winding checks. */
  axisPoint: Vec3 | null
  /** Multi-segment bevel strips opt into smooth shading (bevelEdge parity). */
  smoothStrip?: boolean
}

interface RingPlan {
  key: string
  /** Vertex ids indexed by the owning face's corner order. */
  ids: string[]
  positions: Vec3[]
}

interface InternalPlan {
  resolved: ResolvedSpec
  part: PartRecord
  sourceFace: Face
  frontGeom: PatchGeometry
  kind: ComponentKind
  oppositeFace: Face | null
  backGeom: PatchGeometry | null
  /** Front corner index -> back corner index (closed passage). */
  matchFrontToBack: number[] | null
  /** Panel passage rear order (spatial indices, reversed loop). */
  rearOrder: number[] | null
  rearGeom: PatchGeometry | null
  margin: number
  depth: number | null
  thickness: number | null
  passageLength: number | null
  remainingClearance: number | null
  frontRings: RingPlan[]
  backRings: RingPlan[]
  rearRings: RingPlan[]
  derived: DerivedFacePlan[]
  newVertices: MeshVertex[]
  frontUv: { evaluator: UvEvaluator } | null
  backUv: { evaluator: UvEvaluator } | null
  expectedComponentSize: number
  sightline: SupportedApertureSightlineEvidence
}

function ringSequence(
  geom: PatchGeometry,
  margin: number,
  bevelWidth: number,
  bevelSegments: BevelSegments,
  existingIds: readonly string[],
  idBase: (key: string, corner: number) => string,
  takenVertexIds: Set<string>,
  newVertices: MeshVertex[],
): RingPlan[] {
  const rings: RingPlan[] = []
  const makeRing = (key: string, offset: number, alongNormal: number, existing: boolean): RingPlan => {
    const points2 = offsetPoints2(geom, offset)
    const ids: string[] = []
    const positions: Vec3[] = []
    points2.forEach((point2, corner) => {
      const position = lift(geom, point2, alongNormal)
      positions.push(position)
      if (existing) {
        ids.push(existingIds[corner])
      } else {
        const id = claimId(idBase(key, corner), takenVertexIds)
        ids.push(id)
        newVertices.push({ id, position })
      }
    })
    return { key, ids, positions }
  }
  rings.push(makeRing('outer', 0, 0, true))
  if (bevelWidth > 0) {
    for (let k = 0; k <= bevelSegments; k += 1) {
      const fraction = k / bevelSegments
      const angle = (fraction * Math.PI) / 2
      const offset = margin - bevelWidth * Math.cos(angle)
      const along = -bevelWidth * Math.sin(angle)
      rings.push(makeRing(`bevel-${k}`, offset, along, false))
    }
  } else {
    rings.push(makeRing('lip', margin, 0, false))
  }
  return rings
}

function planAperture(
  document: ProjectDocument,
  spec: SupportedApertureSpec,
  options: SupportedApertureOptions,
): InternalPlan {
  const resolved = resolveSpec(spec)
  const part = requirePart(document, spec.partId)
  const sourceFace = requireFace(part, spec.faceId)
  assertPartEditable(document, part, options)
  const adjacency = buildMeshAdjacency(part.mesh)
  const kind = classifyComponent(part, sourceFace, adjacency)
  const originalComponentSize = componentFaceIds(sourceFace.id, adjacency).size

  const frontGeom = patchGeometry(sourceFace, cornersOf(part, sourceFace))
  const margin = resolved.margin ?? frontGeom.inradius * 0.25
  if (!(margin > 0) || margin >= frontGeom.inradius - frontGeom.extent * 1e-12) {
    fail(
      'crossing-seam',
      'margin',
      `margin ${margin} reaches the patch boundary seam of face "${sourceFace.id}" (inradius ${frontGeom.inradius}); the aperture ring would cross into neighbouring faces`,
    )
  }
  const bevelWidth = resolved.bevelWidth
  if (bevelWidth > 0 && bevelWidth >= margin) {
    fail('unsafe-bevel-width', 'bevelWidth', `bevelWidth ${bevelWidth} must stay below the aperture margin ${margin} so a frame landing remains`)
  }
  if (resolved.mode === 'recess' && bevelWidth >= resolved.depth!) {
    fail('unsafe-bevel-width', 'bevelWidth', `bevelWidth ${bevelWidth} must stay below the recess depth ${resolved.depth} so a straight wall remains`)
  }

  const frontUv = fitRetainedUv(document, frontGeom)

  // Passage support resolution.
  let oppositeFace: Face | null = null
  let backGeom: PatchGeometry | null = null
  let backUv: { evaluator: UvEvaluator } | null = null
  let matchFrontToBack: number[] | null = null
  let rearOrder: number[] | null = null
  let rearGeom: PatchGeometry | null = null
  let passageLength: number | null = null

  if (resolved.mode === 'passage') {
    if (kind === 'closed') {
      if (resolved.thickness !== null) {
        fail('unsupported-passage-support', 'thickness', 'a closed-mesh passage needs its opposite face, not a synthesized thickness')
      }
      if (resolved.oppositeFaceId === null) {
        fail('missing-opposite-face', 'oppositeFaceId', `passage on closed part "${part.id}" needs the explicit opposite face id`)
      }
      oppositeFace = requireFace(part, resolved.oppositeFaceId)
      if (oppositeFace.id === sourceFace.id) {
        fail('unmatched-loops', 'oppositeFaceId', 'passage opposite face must differ from the front face')
      }
      backGeom = patchGeometry(oppositeFace, cornersOf(part, oppositeFace))
      const parallelDot = dot(backGeom.normal, frontGeom.normal)
      if (!(parallelDot <= -1 + 1e-6)) {
        fail('opposite-not-parallel', 'oppositeFaceId', `opposite face "${oppositeFace.id}" is not parallel to face "${sourceFace.id}"; matched loops need parallel planes`)
      }
      const distance = dot(sub(frontGeom.centroid, backGeom.centroid), frontGeom.normal)
      if (!(distance > 0)) {
        fail('opposite-not-parallel', 'oppositeFaceId', `opposite face "${oppositeFace.id}" does not lie behind face "${sourceFace.id}" along its inward normal`)
      }
      passageLength = distance
      if (margin >= backGeom.inradius - backGeom.extent * 1e-12) {
        fail('crossing-seam', 'margin', `margin ${margin} reaches the patch boundary seam of opposite face "${oppositeFace.id}"`)
      }
      if (bevelWidth > 0 && bevelWidth * 2 >= passageLength) {
        fail('unsafe-bevel-width', 'bevelWidth', `bevelWidth ${bevelWidth} from both lips would consume the passage length ${passageLength}`)
      }
      // Matched loops: each back corner projects onto a front corner.
      const tolerance = frontGeom.extent * 1e-6 + 1e-12
      const backCorners = backGeom.corners
      matchFrontToBack = frontGeom.corners.map((frontCorner) => {
        for (let j = 0; j < backCorners.length; j += 1) {
          const projected = sub(backCorners[j], scale(frontGeom.normal, dot(sub(backCorners[j], frontGeom.centroid), frontGeom.normal)))
          if (length(sub(projected, frontCorner)) <= tolerance) return j
        }
        return -1
      })
      const count = frontGeom.corners.length
      const matched = matchFrontToBack.every((j) => j >= 0) && new Set(matchFrontToBack).size === count && backCorners.length === count
      const neighboursMatch = matched && matchFrontToBack!.every((j, i) => {
        const backNeighbours = new Set([(j - 1 + count) % count, (j + 1) % count])
        return backNeighbours.has(matchFrontToBack![(i - 1 + count) % count]) && backNeighbours.has(matchFrontToBack![(i + 1) % count])
      })
      if (!neighboursMatch) {
        fail('unmatched-loops', 'oppositeFaceId', `opposite face "${oppositeFace.id}" loop does not match face "${sourceFace.id}" by projection; matched inner/outer loops need congruent corners`)
      }
      backUv = fitRetainedUv(document, backGeom)
    } else {
      // Panel passage: synthesize the rear loop at the declared thickness.
      if (resolved.oppositeFaceId !== null) {
        fail('unsupported-passage-support', 'oppositeFaceId', 'a panel passage synthesizes its rear loop from thickness; an opposite face id is unsupported')
      }
      if (resolved.thickness === null) {
        fail('unsupported-passage-support', 'thickness', 'a panel passage needs a declared thickness (> 0)')
      }
      passageLength = resolved.thickness
      if (bevelWidth > 0 && bevelWidth * 2 >= passageLength) {
        fail('unsafe-bevel-width', 'bevelWidth', `bevelWidth ${bevelWidth} from both lips would consume the passage thickness ${passageLength}`)
      }
      const count = frontGeom.corners.length
      rearOrder = [0, ...Array.from({ length: count - 1 }, (_, k) => count - 1 - k)]
    }
  }

  // Clearance / sightline prechecks against the ORIGINAL mesh.
  const partExtent = patchExtent(part.mesh.vertices.map((vertex) => vertex.position))
  const rayLimit = Math.max(partExtent * 4, passageLength ?? 0, resolved.depth ?? 0, 1)
  const excludeSupport = new Set<string>([sourceFace.id, ...(oppositeFace !== null ? [oppositeFace.id] : [])])
  let remainingClearance: number | null = null
  let sightline: SupportedApertureSightlineEvidence = { clear: true, hitFaceId: null, distance: null }

  const frontLipPointsForRays = (): Vec3[] => {
    const lip = offsetPoints2(frontGeom, margin).map((point2) => lift(frontGeom, point2, 0))
    return [frontGeom.centroid, ...lip]
  }

  if (resolved.mode === 'recess') {
    const depth = resolved.depth!
    const origins = frontLipPointsForRays()
    let nearestCentre: number | null = null
    for (let index = 0; index < origins.length; index += 1) {
      const hit = raycastApertureSightline(document, part.id, origins[index], scale(frontGeom.normal, -1), rayLimit, excludeSupport)
      if (index === 0 && hit !== null) {
        nearestCentre = hit.distance
        if (kind === 'closed' && !(depth < hit.distance)) {
          fail('insufficient-clearance', 'depth', `recess depth ${depth} reaches the opposing surface at ${hit.distance}; remaining thickness must stay positive`)
        }
      }
      if (hit !== null && hit.distance < depth - frontGeom.extent * 1e-9) {
        fail('sightline-blocked', 'depth', `recess sightline from the aperture hits face "${hit.faceId}" at ${hit.distance} before the floor depth ${depth}`)
      }
    }
    if (kind === 'closed' && nearestCentre !== null) {
      if (!(depth < nearestCentre)) {
        fail('insufficient-clearance', 'depth', `recess depth ${depth} reaches the opposing surface at ${nearestCentre}; remaining thickness must stay positive`)
      }
      remainingClearance = nearestCentre - depth
    }
    sightline = { clear: true, hitFaceId: null, distance: nearestCentre }
  }

  if (resolved.mode === 'passage') {
    const origins = frontLipPointsForRays()
    for (const origin of origins) {
      const hit = raycastApertureSightline(document, part.id, origin, scale(frontGeom.normal, -1), passageLength!, excludeSupport)
      if (hit !== null && hit.distance < passageLength! - passageLength! * 1e-9) {
        fail('sightline-blocked', 'oppositeFaceId', `passage sightline hits face "${hit.faceId}" at ${hit.distance} before the rear opening at ${passageLength}; the opening would be capped`)
      }
    }
    sightline = { clear: true, hitFaceId: null, distance: passageLength }
  }

  // Rings.
  const takenVertexIds = collectIds(document, 'vertex')
  const takenFaceIds = collectIds(document, 'face')
  const newVertices: MeshVertex[] = []

  const frontRings = ringSequence(
    frontGeom,
    margin,
    bevelWidth,
    resolved.bevelSegments,
    sourceFace.vertexIds,
    (key, corner) => `${sourceFace.id}-aperture-${key}-${corner}`,
    takenVertexIds,
    newVertices,
  )

  let backRings: RingPlan[] = []
  if (backGeom !== null && oppositeFace !== null) {
    backRings = ringSequence(
      backGeom,
      margin,
      bevelWidth,
      resolved.bevelSegments,
      oppositeFace.vertexIds,
      (key, corner) => `${oppositeFace!.id}-aperture-${key}-${corner}`,
      takenVertexIds,
      newVertices,
    )
  }

  // Panel rear geometry (synthesized outer loop at -thickness).
  let rearRings: RingPlan[] = []
  if (resolved.mode === 'passage' && kind === 'panel') {
    const thickness = resolved.thickness!
    const count = frontGeom.corners.length
    const rearCornersBySpatial = frontGeom.corners.map((corner) => sub(corner, scale(frontGeom.normal, thickness)))
    const rearCornersOrdered = rearOrder!.map((spatial) => rearCornersBySpatial[spatial])
    rearGeom = buildPatchFrame(sourceFace, rearCornersOrdered, frontGeom.extent)
    // Rear outer vertices (spatial indexing), then bevel/lip rings in
    // rear corner order mapped back to spatial indexing.
    const rearOuterIds: string[] = new Array(count).fill('')
    rearCornersBySpatial.forEach((position, spatial) => {
      const id = claimId(`${sourceFace.id}-aperture-rear-outer-${spatial}`, takenVertexIds)
      rearOuterIds[spatial] = id
      newVertices.push({ id, position })
    })
    const makeRearRing = (key: string, offset: number, alongRearNormal: number): RingPlan => {
      const points2 = offsetPoints2(rearGeom!, offset)
      const ids: string[] = new Array(count).fill('')
      const positions: Vec3[] = new Array(count).fill(null as unknown as Vec3)
      points2.forEach((point2, orderedIndex) => {
        const spatial = rearOrder![orderedIndex]
        const position = lift(rearGeom!, point2, alongRearNormal)
        positions[spatial] = position
        const id = claimId(`${sourceFace.id}-aperture-rear-${key}-${spatial}`, takenVertexIds)
        ids[spatial] = id
        newVertices.push({ id, position })
      })
      return { key, ids, positions }
    }
    const outerRing: RingPlan = {
      key: 'outer',
      ids: [...rearOuterIds],
      positions: rearCornersBySpatial.map((position) => ({ ...position })),
    }
    rearRings = [outerRing]
    if (bevelWidth > 0) {
      for (let k = 0; k <= resolved.bevelSegments; k += 1) {
        const fraction = k / resolved.bevelSegments
        const angle = (fraction * Math.PI) / 2
        const offset = margin - bevelWidth * Math.cos(angle)
        const along = -bevelWidth * Math.sin(angle)
        rearRings.push(makeRearRing(`bevel-${k}`, offset, along))
      }
    } else {
      rearRings.push(makeRearRing('lip', margin, 0))
    }
  }

  // Floor ring for recess shares the wall-bottom vertices.
  let floorRing: RingPlan | null = null
  if (resolved.mode === 'recess') {
    const points2 = offsetPoints2(frontGeom, margin)
    const ids: string[] = []
    const positions: Vec3[] = []
    points2.forEach((point2, corner) => {
      const position = lift(frontGeom, point2, -resolved.depth!)
      positions.push(position)
      const id = claimId(`${sourceFace.id}-aperture-floor-${corner}`, takenVertexIds)
      ids.push(id)
      newVertices.push({ id, position })
    })
    floorRing = { key: 'floor', ids, positions }
  }

  // Derived faces.
  const derived: DerivedFacePlan[] = []
  const axisPointAt = (mid: Vec3): Vec3 => {
    const along = dot(sub(mid, frontGeom.centroid), frontGeom.normal)
    return add(frontGeom.centroid, scale(frontGeom.normal, along))
  }
  const addStrip = (input: {
    faceIdBase: string
    role: DerivedRole
    sourceFace: Face
    retained: boolean
    uvGeom: PatchGeometry
    expectedNormal: Vec3 | null
    smoothStrip?: boolean
    ringAIds: readonly string[]
    ringAPositions: readonly Vec3[]
    ringBIds: readonly string[]
    ringBPositions: readonly Vec3[]
  }): void => {
    const count = input.ringAIds.length
    for (let edge = 0; edge < count; edge += 1) {
      const next = (edge + 1) % count
      const vertexIds = [input.ringAIds[edge], input.ringAIds[next], input.ringBIds[next], input.ringBIds[edge]]
      const positions = [input.ringAPositions[edge], input.ringAPositions[next], input.ringBPositions[next], input.ringBPositions[edge]]
      const midpoint = positions.reduce<Vec3>(
        (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4, z: sum.z + point.z / 4 }),
        { x: 0, y: 0, z: 0 },
      )
      derived.push({
        id: claimId(`${input.faceIdBase}-${edge}`, takenFaceIds),
        role: input.role,
        vertexIds,
        positions,
        sourceFace: input.sourceFace,
        retained: input.retained,
        uvGeom: input.uvGeom,
        expectedNormal: input.expectedNormal,
        axisPoint: input.role === 'wall' || input.role === 'tunnel' ? axisPointAt(midpoint) : null,
        ...(input.smoothStrip === true ? { smoothStrip: true } : {}),
      })
    }
  }

  const frontLastRing = frontRings[frontRings.length - 1]
  // Front frame + bevel.
  addStrip({
    faceIdBase: `${sourceFace.id}-aperture-frame`,
    role: 'frame',
    sourceFace,
    retained: true,
    uvGeom: frontGeom,
    expectedNormal: frontGeom.normal,
    ringAIds: frontRings[0].ids,
    ringAPositions: frontRings[0].positions,
    ringBIds: frontRings[1].ids,
    ringBPositions: frontRings[1].positions,
  })
  if (bevelWidth > 0) {
    for (let s = 0; s < resolved.bevelSegments; s += 1) {
      addStrip({
        faceIdBase: `${sourceFace.id}-aperture-bevel-${s}`,
        role: 'bevel',
        sourceFace,
        retained: false,
        uvGeom: frontGeom,
        expectedNormal: frontGeom.normal,
        smoothStrip: resolved.bevelSegments > 1,
        ringAIds: frontRings[1 + s].ids,
        ringAPositions: frontRings[1 + s].positions,
        ringBIds: frontRings[2 + s].ids,
        ringBPositions: frontRings[2 + s].positions,
      })
    }
  }

  if (resolved.mode === 'recess') {
    addStrip({
      faceIdBase: `${sourceFace.id}-aperture-wall`,
      role: 'wall',
      sourceFace,
      retained: false,
      uvGeom: frontGeom,
      expectedNormal: null,
      ringAIds: frontLastRing.ids,
      ringAPositions: frontLastRing.positions,
      ringBIds: floorRing!.ids,
      ringBPositions: floorRing!.positions,
    })
    derived.push({
      id: sourceFace.id,
      role: 'floor',
      vertexIds: [...floorRing!.ids],
      positions: floorRing!.positions.map((position) => ({ ...position })),
      sourceFace,
      retained: true,
      uvGeom: frontGeom,
      expectedNormal: frontGeom.normal,
      axisPoint: null,
    })
  }

  if (resolved.mode === 'passage' && backGeom !== null && oppositeFace !== null) {
    const backLastRing = backRings[backRings.length - 1]
    addStrip({
      faceIdBase: `${oppositeFace.id}-aperture-frame`,
      role: 'rear-frame',
      sourceFace: oppositeFace,
      retained: true,
      uvGeom: backGeom,
      expectedNormal: backGeom.normal,
      ringAIds: backRings[0].ids,
      ringAPositions: backRings[0].positions,
      ringBIds: backRings[1].ids,
      ringBPositions: backRings[1].positions,
    })
    if (bevelWidth > 0) {
      for (let s = 0; s < resolved.bevelSegments; s += 1) {
        addStrip({
          faceIdBase: `${oppositeFace.id}-aperture-bevel-${s}`,
          role: 'rear-bevel',
          sourceFace: oppositeFace,
          retained: false,
          uvGeom: backGeom,
          expectedNormal: backGeom.normal,
          smoothStrip: resolved.bevelSegments > 1,
          ringAIds: backRings[1 + s].ids,
          ringAPositions: backRings[1 + s].positions,
          ringBIds: backRings[2 + s].ids,
          ringBPositions: backRings[2 + s].positions,
        })
      }
    }
    // Tunnel walls: front edge i -> matched back corners.
    const count = frontGeom.corners.length
    for (let i = 0; i < count; i += 1) {
      const next = (i + 1) % count
      const backAtNext = matchFrontToBack![next]
      const backAtI = matchFrontToBack![i]
      const vertexIds = [frontLastRing.ids[i], frontLastRing.ids[next], backLastRing.ids[backAtNext], backLastRing.ids[backAtI]]
      const positions = [frontLastRing.positions[i], frontLastRing.positions[next], backLastRing.positions[backAtNext], backLastRing.positions[backAtI]]
      const midpoint = positions.reduce<Vec3>(
        (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4, z: sum.z + point.z / 4 }),
        { x: 0, y: 0, z: 0 },
      )
      derived.push({
        id: claimId(`${sourceFace.id}-aperture-tunnel-${i}`, takenFaceIds),
        role: 'tunnel',
        vertexIds,
        positions,
        sourceFace,
        retained: false,
        uvGeom: frontGeom,
        expectedNormal: null,
        axisPoint: axisPointAt(midpoint),
      })
    }
  }

  if (resolved.mode === 'passage' && kind === 'panel' && rearGeom !== null) {
    const rearLastRing = rearRings[rearRings.length - 1]
    const ordered = (ring: RingPlan): { ids: string[]; positions: Vec3[] } => ({
      ids: rearOrder!.map((spatial) => ring.ids[spatial]),
      positions: rearOrder!.map((spatial) => ring.positions[spatial]),
    })
    const rearOuterOrdered = ordered(rearRings[0])
    const rearSecondOrdered = ordered(rearRings[1])
    addStrip({
      faceIdBase: `${sourceFace.id}-aperture-rear-frame`,
      role: 'rear-frame',
      sourceFace,
      retained: true,
      uvGeom: frontGeom,
      expectedNormal: rearGeom.normal,
      ringAIds: rearOuterOrdered.ids,
      ringAPositions: rearOuterOrdered.positions,
      ringBIds: rearSecondOrdered.ids,
      ringBPositions: rearSecondOrdered.positions,
    })
    if (bevelWidth > 0) {
      for (let s = 0; s < resolved.bevelSegments; s += 1) {
        const a = ordered(rearRings[1 + s])
        const b = ordered(rearRings[2 + s])
        addStrip({
          faceIdBase: `${sourceFace.id}-aperture-rear-bevel-${s}`,
          role: 'rear-bevel',
          sourceFace,
          retained: false,
          uvGeom: rearGeom,
          expectedNormal: rearGeom.normal,
          smoothStrip: resolved.bevelSegments > 1,
          ringAIds: a.ids,
          ringAPositions: a.positions,
          ringBIds: b.ids,
          ringBPositions: b.positions,
        })
      }
    }
    const count = frontGeom.corners.length
    for (let i = 0; i < count; i += 1) {
      const next = (i + 1) % count
      const vertexIds = [frontLastRing.ids[i], frontLastRing.ids[next], rearLastRing.ids[next], rearLastRing.ids[i]]
      const positions = [frontLastRing.positions[i], frontLastRing.positions[next], rearLastRing.positions[next], rearLastRing.positions[i]]
      const midpoint = positions.reduce<Vec3>(
        (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4, z: sum.z + point.z / 4 }),
        { x: 0, y: 0, z: 0 },
      )
      derived.push({
        id: claimId(`${sourceFace.id}-aperture-tunnel-${i}`, takenFaceIds),
        role: 'tunnel',
        vertexIds,
        positions,
        sourceFace,
        retained: false,
        uvGeom: frontGeom,
        expectedNormal: null,
        axisPoint: axisPointAt(midpoint),
      })
    }
  }

  const derivedCount = derived.length
  let expectedComponentSize: number
  if (kind === 'closed') {
    const replaced = resolved.mode === 'passage' ? 2 : 1
    expectedComponentSize = originalComponentSize + derivedCount - replaced
  } else {
    expectedComponentSize = derivedCount
  }

  return {
    resolved,
    part,
    sourceFace,
    frontGeom,
    kind,
    oppositeFace,
    backGeom,
    matchFrontToBack,
    rearOrder,
    rearGeom,
    margin,
    depth: resolved.depth,
    thickness: resolved.thickness,
    passageLength,
    remainingClearance,
    frontRings,
    backRings,
    rearRings,
    derived,
    newVertices,
    frontUv,
    backUv,
    expectedComponentSize,
    sightline,
  }
}

function toPublicPlan(plan: InternalPlan): SupportedAperturePlan {
  const byRole = (roles: DerivedRole[]): string[] =>
    plan.derived.filter((face) => roles.includes(face.role)).map((face) => face.id)
  const frontLastRing = plan.frontRings[plan.frontRings.length - 1]
  const innerRing =
    plan.resolved.mode === 'recess'
      ? plan.derived.find((face) => face.role === 'floor')
      : plan.resolved.mode === 'passage'
        ? plan.backRings.length > 0
          ? plan.backRings[plan.backRings.length - 1]
          : plan.rearRings[plan.rearRings.length - 1]
        : null
  const innerVertexIds =
    plan.resolved.mode === 'recess'
      ? (innerRing as DerivedFacePlan).vertexIds
      : innerRing !== null && innerRing !== undefined
        ? (innerRing as RingPlan).ids
        : []
  const innerPositions =
    plan.resolved.mode === 'recess'
      ? (innerRing as DerivedFacePlan).positions
      : innerRing !== null && innerRing !== undefined
        ? (innerRing as RingPlan).positions
        : []
  return {
    mode: plan.resolved.mode,
    partId: plan.part.id,
    faceId: plan.sourceFace.id,
    componentKind: plan.kind,
    margin: plan.margin,
    depth: plan.depth,
    thickness: plan.thickness,
    bevelWidth: plan.resolved.bevelWidth,
    bevelSegments: plan.resolved.bevelSegments,
    remainingClearance: plan.remainingClearance,
    passageLength: plan.passageLength,
    sightline: plan.sightline,
    frameFaceIds: byRole(['frame']),
    bevelFaceIds: byRole(['bevel']),
    wallFaceIds: byRole(['wall']),
    floorFaceId: plan.derived.find((face) => face.role === 'floor')?.id ?? null,
    tunnelFaceIds: byRole(['tunnel']),
    rearFrameFaceIds: byRole(['rear-frame']),
    rearBevelFaceIds: byRole(['rear-bevel']),
    lipVertexIds: [...frontLastRing.ids],
    lipPositions: frontLastRing.positions.map((position) => ({ ...position })),
    innerVertexIds: [...innerVertexIds],
    innerPositions: innerPositions.map((position) => ({ ...position })),
    derivedFaceIds: plan.derived.map((face) => face.id),
    allocatedFaceIds: plan.derived.filter((face) => !face.retained).map((face) => face.id),
    newVertexIds: plan.newVertices.map((vertex) => vertex.id),
  }
}

/* ------------------------------------------------------------------ */
/* Candidate validation (manifold / winding / sightline / no cap).     */
/* ------------------------------------------------------------------ */

function validateCandidateFaceTriangulation(face: Face, positions: ReadonlyMap<string, Vec3>): void {
  const corners = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
  const extent = patchExtent(corners)
  const normal = faceNormal(corners, extent * extent * 1e-12)
  if (normal === null) {
    fail('invalid-candidate', 'faceId', `candidate face "${face.id}" is degenerate`)
  }
  const triangles = triangulateFace(corners, normal!)
  if (triangles.length === 0) {
    fail('invalid-candidate', 'faceId', `candidate face "${face.id}" does not triangulate`)
  }
  const areaTolerance = extent * extent * 1e-12
  const spans = new Set<string>()
  for (const [a, b, c] of triangles) {
    const crossValue = cross(sub(corners[b], corners[a]), sub(corners[c], corners[a]))
    if (length(crossValue) <= areaTolerance) {
      fail('invalid-candidate', 'faceId', `candidate face "${face.id}" would collapse`)
    }
    if (dot(crossValue, normal!) <= 0) {
      fail('invalid-candidate', 'faceId', `candidate face "${face.id}" would flip`)
    }
    spans.add(`${a}->${b}`)
    spans.add(`${b}->${c}`)
    spans.add(`${c}->${a}`)
  }
  for (let i = 0; i < face.vertexIds.length; i += 1) {
    const next = (i + 1) % face.vertexIds.length
    if (!spans.has(`${i}->${next}`)) {
      fail('invalid-candidate', 'faceId', `candidate triangulation does not cover the boundary of face "${face.id}"`)
    }
  }
}

function validateCandidate(
  document: ProjectDocument,
  candidatePart: PartRecord,
  plan: InternalPlan,
): void {
  const positions = vertexPositionMap(candidatePart)
  for (const facePlan of plan.derived) {
    const face = candidatePart.mesh.faces.find((candidate) => candidate.id === facePlan.id)
    if (face === undefined) {
      fail('invalid-candidate', 'faceId', `candidate is missing derived face "${facePlan.id}"`)
    }
    validateCandidateFaceTriangulation(face!, positions)
    const corners = face!.vertexIds.map((vertexId) => positions.get(vertexId)!)
    const normal = faceNormal(corners, patchExtent(corners) ** 2 * 1e-12)
    if (normal === null) {
      fail('invalid-candidate', 'faceId', `candidate face "${face.id}" is degenerate`)
    }
    if (facePlan.expectedNormal !== null && dot(normal!, facePlan.expectedNormal) <= 0) {
      fail('invalid-candidate', 'faceId', `candidate face "${face.id}" winding disagrees with its support normal`)
    }
    if (facePlan.axisPoint !== null) {
      const midpoint = corners.reduce<Vec3>(
        (sum, point) => ({ x: sum.x + point.x / corners.length, y: sum.y + point.y / corners.length, z: sum.z + point.z / corners.length }),
        { x: 0, y: 0, z: 0 },
      )
      if (dot(normal!, sub(facePlan.axisPoint, midpoint)) <= 0) {
        fail('invalid-candidate', 'faceId', `candidate wall face "${face.id}" winds away from the aperture axis`)
      }
    }
  }

  // Manifold edge incidence over the aperture component.
  const adjacency = buildMeshAdjacency(candidatePart.mesh)
  const firstDerivedId = plan.derived[0].id
  const component = componentFaceIds(firstDerivedId, adjacency)
  if (component.size !== plan.expectedComponentSize) {
    fail('invalid-candidate', 'faceId', `candidate component has ${component.size} faces, expected ${plan.expectedComponentSize}`)
  }
  let boundaryEdges = 0
  for (const edge of adjacency.edges) {
    if (!edge.faceIds.some((faceId) => component.has(faceId))) continue
    if (edge.occurrences.length === 1) {
      boundaryEdges += 1
      if (plan.kind === 'closed') {
        fail('invalid-candidate', 'faceId', `candidate closed component gained a boundary edge ${edge.vertexIds.join('-')}`)
      }
      continue
    }
    const [a, b] = edge.occurrences
    if (
      edge.occurrences.length !== 2 || a === undefined || b === undefined ||
      a.faceId === b.faceId || a.fromVertexId !== b.toVertexId || a.toVertexId !== b.fromVertexId
    ) {
      fail('invalid-candidate', 'faceId', `candidate edge ${edge.vertexIds.join('-')} is not walked twice oppositely`)
    }
  }
  if (plan.kind === 'panel') {
    const cornerCount = plan.frontGeom.corners.length
    const expectedBoundary = plan.resolved.mode === 'passage' ? cornerCount * 2 : cornerCount
    if (boundaryEdges !== expectedBoundary) {
      fail('invalid-candidate', 'faceId', `candidate panel boundary has ${boundaryEdges} edges, expected ${expectedBoundary} outer-loop edges`)
    }
  }

  // Sightline / no hidden cap on the candidate itself.
  const candidateDocument: ProjectDocument = {
    ...document,
    parts: document.parts.map((candidate) => (candidate.id === candidatePart.id ? candidatePart : candidate)),
  }
  if (plan.resolved.mode === 'passage') {
    const rearCentre =
      plan.backGeom !== null
        ? plan.backGeom.centroid
        : add(plan.frontGeom.centroid, scale(plan.frontGeom.normal, -plan.passageLength!))
    const forward = raycastApertureSightline(candidateDocument, candidatePart.id, plan.frontGeom.centroid, scale(plan.frontGeom.normal, -1), plan.passageLength!)
    if (forward !== null && forward.distance < plan.passageLength! - plan.passageLength! * 1e-9) {
      fail('hidden-cap', 'faceId', `passage candidate is capped by face "${forward.faceId}" at ${forward.distance}; matched loops must stay open`)
    }
    const backward = raycastApertureSightline(candidateDocument, candidatePart.id, rearCentre, plan.frontGeom.normal, plan.passageLength!)
    if (backward !== null && backward.distance < plan.passageLength! - plan.passageLength! * 1e-9) {
      fail('hidden-cap', 'faceId', `passage candidate is capped from the rear by face "${backward.faceId}" at ${backward.distance}`)
    }
  } else if (plan.resolved.mode === 'recess') {
    const floorId = plan.derived.find((face) => face.role === 'floor')!.id
    const hit = raycastApertureSightline(
      candidateDocument,
      candidatePart.id,
      plan.frontGeom.centroid,
      scale(plan.frontGeom.normal, -1),
      plan.depth! * 2 + plan.frontGeom.extent,
      new Set([floorId]),
    )
    if (hit !== null && hit.distance < plan.depth! - plan.frontGeom.extent * 1e-9) {
      fail('sightline-blocked', 'depth', `recess candidate sightline hits face "${hit.faceId}" at ${hit.distance} before its floor`)
    }
    const floorHit = raycastApertureSightline(candidateDocument, candidatePart.id, plan.frontGeom.centroid, scale(plan.frontGeom.normal, -1), plan.depth! + plan.frontGeom.extent)
    if (floorHit === null || floorHit.faceId !== floorId || Math.abs(floorHit.distance - plan.depth!) > plan.frontGeom.extent * 1e-6) {
      fail('invalid-candidate', 'depth', 'recess candidate floor is not the first hit at the declared depth along the aperture axis')
    }
  }
}

function buildCandidateFace(facePlan: DerivedFacePlan, kind: ComponentKind, evaluator: { evaluator: UvEvaluator } | null): Face {
  const panel = kind === 'panel'
  if (facePlan.retained && facePlan.sourceFace.textureId !== null && evaluator === null) {
    fail('non-affine-uv', 'faceId', `retained face "${facePlan.id}" lost its paint evaluator; refusing to drop paint ownership`)
  }
  if (facePlan.retained && evaluator !== null && facePlan.sourceFace.textureId !== null) {
    const geom = facePlan.uvGeom
    const uvs = facePlan.positions.map((position) => evaluator.evaluator(to2(geom, position)))
    const mapped = {
      ...facePlan.sourceFace,
      id: facePlan.id,
      vertexIds: [...facePlan.vertexIds],
      uvs,
      ...(panel ? { twoSided: true as const } : {}),
    }
    return mapped as Face
  }
  if (facePlan.retained) {
    const solid = {
      ...facePlan.sourceFace,
      id: facePlan.id,
      vertexIds: [...facePlan.vertexIds],
      textureId: null as null,
      slot: null as null,
      uvs: null as null,
      ...(panel ? { twoSided: true as const } : {}),
    }
    return solid as Face
  }
  const smooth = facePlan.smoothStrip === true
  return {
    id: facePlan.id,
    vertexIds: [...facePlan.vertexIds],
    baseColor: facePlan.sourceFace.baseColor,
    textureId: null,
    slot: null,
    uvs: null,
    ...(panel ? { twoSided: true as const } : {}),
    ...(smooth ? { smoothShading: true as const } : {}),
  } as Face
}

function applyRecessOrPassage(
  document: ProjectDocument,
  plan: InternalPlan,
): { document: ProjectDocument; allocations: PaintRegionAllocation[] } {
  const evaluatorFor = (facePlan: DerivedFacePlan): { evaluator: UvEvaluator } | null => {
    if (facePlan.sourceFace.id === plan.sourceFace.id) return plan.frontUv
    if (plan.oppositeFace !== null && facePlan.sourceFace.id === plan.oppositeFace.id) return plan.backUv
    return plan.frontUv
  }
  const derivedFaces = plan.derived.map((facePlan) => buildCandidateFace(facePlan, plan.kind, evaluatorFor(facePlan)))
  const derivedById = new Map(derivedFaces.map((face) => [face.id, face]))
  const frontDerivedIds = new Set(
    plan.derived
      .filter((face) => face.sourceFace.id === plan.sourceFace.id && face.role !== 'tunnel')
      .map((face) => face.id),
  )
  const oppositeFaceId = plan.oppositeFace?.id ?? null
  const backDerivedIds = new Set(
    oppositeFaceId !== null
      ? plan.derived.filter((face) => face.sourceFace.id === oppositeFaceId).map((face) => face.id)
      : [],
  )

  const faces: Face[] = []
  for (const face of plan.part.mesh.faces) {
    if (face.id === plan.sourceFace.id) {
      for (const derivedFace of derivedFaces) {
        if (frontDerivedIds.has(derivedFace.id)) faces.push(derivedFace)
      }
    } else if (plan.oppositeFace !== null && face.id === plan.oppositeFace.id) {
      for (const derivedFace of derivedFaces) {
        if (backDerivedIds.has(derivedFace.id)) faces.push(derivedFace)
      }
    } else {
      faces.push(face)
    }
  }
  for (const facePlan of plan.derived) {
    if (facePlan.role === 'tunnel') faces.push(derivedById.get(facePlan.id)!)
  }

  const candidatePart: PartRecord = {
    ...plan.part,
    mesh: {
      vertices: [...plan.part.mesh.vertices, ...plan.newVertices],
      faces,
    },
  }
  validateCandidate(document, candidatePart, plan)

  const allocatedFaceIds = plan.derived.filter((face) => !face.retained).map((face) => face.id)
  let finalDocument: ProjectDocument = {
    ...document,
    parts: document.parts.map((candidate) => (candidate.id === plan.part.id ? candidatePart : candidate)),
  }
  let allocations: PaintRegionAllocation[] = []
  if (allocatedFaceIds.length > 0) {
    try {
      const allocated = allocateUv(finalDocument, plan.part.id, allocatedFaceIds)
      finalDocument = allocated.document
      allocations = allocated.allocations
    } catch (error) {
      fail(
        'paint-allocation-failed',
        'partId',
        `aperture paint allocation failed: ${error instanceof Error ? error.message : 'unknown allocation error'}`,
      )
    }
  }
  try {
    assertValidProjectDocument(finalDocument)
  } catch (error) {
    fail('invalid-candidate', 'partId', `aperture candidate is invalid: ${error instanceof Error ? error.message : 'validation failed'}`)
  }
  return { document: finalDocument, allocations }
}

/* ------------------------------------------------------------------ */
/* Public API.                                                         */
/* ------------------------------------------------------------------ */

/**
 * Plan a supported aperture without mutating the document. Throws
 * {@link SupportedApertureError} with a named code before any candidate
 * is built; {@link probeSupportedAperture} is the non-throwing twin.
 */
export function planSupportedAperture(
  document: ProjectDocument,
  spec: SupportedApertureSpec,
  options: SupportedApertureOptions = {},
): SupportedAperturePlan {
  const resolved = resolveSpec(spec)
  if (resolved.mode === 'inset') {
    const part = requirePart(document, spec.partId)
    const face = requireFace(part, spec.faceId)
    assertPartEditable(document, part, options)
    // Validate the patch with the aperture rules, then delegate ids to
    // the inset kernel (which revalidates convex/planar itself).
    const geom = patchGeometry(face, cornersOf(part, face))
    fitRetainedUv(document, geom)
    if (face.textureId !== null) {
      const texture = document.textures.find((candidate) => candidate.id === face.textureId)
      if (texture !== undefined && projectAtlasPageIndex(texture) === null) {
        fail('unsupported-patch', 'faceId', `face "${face.id}" uses unsupported legacy texture mapping "${texture.id}"; inset preserves paint only for shared project-atlas faces`)
      }
    }
    const inset = insetFace(document, spec.partId, spec.faceId)
    const insetPart = inset.document.parts.find((candidate) => candidate.id === spec.partId)!
    const afterPositions = vertexPositionMap(insetPart)
    return {
      mode: 'inset',
      partId: spec.partId,
      faceId: spec.faceId,
      componentKind: 'inset',
      margin: null,
      depth: null,
      thickness: null,
      bevelWidth: 0,
      bevelSegments: 1,
      remainingClearance: null,
      passageLength: null,
      sightline: { clear: true, hitFaceId: null, distance: null },
      frameFaceIds: inset.borderFaceIds,
      bevelFaceIds: [],
      wallFaceIds: [],
      floorFaceId: spec.faceId,
      tunnelFaceIds: [],
      rearFrameFaceIds: [],
      rearBevelFaceIds: [],
      lipVertexIds: [...inset.centerVertexIds],
      lipPositions: inset.centerVertexIds.map((id) => ({ ...afterPositions.get(id)! })),
      innerVertexIds: [...inset.centerVertexIds],
      innerPositions: inset.centerVertexIds.map((id) => ({ ...afterPositions.get(id)! })),
      derivedFaceIds: [spec.faceId, ...inset.borderFaceIds],
      // Inset delegates allocation to insetFaceWithPaint (no PaintRegionAllocation[]
      // is returned), so report no exposed allocations in either plan or result.
      allocatedFaceIds: [],
      newVertexIds: [...inset.centerVertexIds],
    }
  }
  return toPublicPlan(planAperture(document, spec, options))
}

/** Non-throwing preflight twin of {@link planSupportedAperture}. */
export function probeSupportedAperture(
  document: ProjectDocument,
  spec: SupportedApertureSpec,
  options: SupportedApertureOptions = {},
): SupportedApertureProbe {
  try {
    return { ok: true, plan: planSupportedAperture(document, spec, options) }
  } catch (error) {
    if (error instanceof SupportedApertureError) {
      return { ok: false, code: error.code, path: error.path, reason: error.message }
    }
    return {
      ok: false,
      code: 'invalid-candidate',
      path: 'spec',
      reason: error instanceof Error ? error.message : 'supported aperture is not available for this patch',
    }
  }
}

/**
 * Apply a supported aperture as one immutable document edit. All
 * validation (locks, seams, bevel safety, clearance, sightlines,
 * candidate manifold/winding) and paint allocation complete before
 * the result is returned, so a rejection leaves the input document
 * untouched and a success is exactly one undo step via a session.
 */
export function applySupportedAperture(
  document: ProjectDocument,
  spec: SupportedApertureSpec,
  options: SupportedApertureOptions = {},
): SupportedApertureResult {
  const resolved = resolveSpec(spec)
  if (resolved.mode === 'inset') {
    const plan = planSupportedAperture(document, spec, options)
    try {
      const inset = insetFaceWithPaint(document, spec.partId, spec.faceId)
      return {
        document: inset.document,
        plan,
        allocations: [],
        transaction: {
          kind: 'supported-aperture',
          undoLabel: `Inset ${spec.faceId}`,
          affectedPartId: spec.partId,
          affectedFaceIds: [spec.faceId, ...inset.borderFaceIds],
          undoSteps: 1,
        },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'inset failed'
      if (/legacy|unsupported/i.test(message)) {
        fail('unsupported-patch', 'faceId', message)
      }
      fail('paint-allocation-failed', 'faceId', `inset paint allocation failed: ${message}`)
    }
  }
  const plan = planAperture(document, spec, options)
  const applied = applyRecessOrPassage(document, plan)
  const publicPlan = toPublicPlan(plan)
  return {
    document: applied.document,
    plan: publicPlan,
    allocations: applied.allocations,
    transaction: {
      kind: 'supported-aperture',
      undoLabel: `Cut ${resolved.mode} aperture in ${spec.faceId}`,
      affectedPartId: spec.partId,
      affectedFaceIds: publicPlan.derivedFaceIds,
      undoSteps: 1,
    },
  }
}

/** Session-compatible edit for {@link applySupportedAperture}. */
export function supportedApertureEdit(
  spec: SupportedApertureSpec,
  options: SupportedApertureOptions = {},
): DocumentEdit {
  return (document) => applySupportedAperture(document, spec, options).document
}

export interface SupportedApertureActionInput {
  session: EditorSession
  spec: SupportedApertureSpec
  viewState?: PartViewState
  /** Session revision captured at preview time; stale previews refuse. */
  expectedRevision?: number
}

export interface SupportedApertureActionResult {
  applied: boolean
  code: string | null
  status: string
  result: SupportedApertureResult | null
}

/**
 * App-level action twin: refuses an active gesture, a stale preview
 * revision and locked/hidden/skinned parts, then commits the aperture
 * through the session as exactly one undo step. Rejections never
 * advance revision or history.
 */
export function runSupportedApertureAction(
  input: SupportedApertureActionInput,
): SupportedApertureActionResult {
  const { session, spec } = input
  if (session.isEditing) {
    return { applied: false, code: 'invalid-spec', status: 'Finish the current edit before cutting an aperture', result: null }
  }
  if (input.expectedRevision !== undefined && expectedRevisionMismatch(input.expectedRevision, session)) {
    return { applied: false, code: 'stale-revision', status: 'Aperture preview cancelled · the project changed · reselect the face to cut again', result: null }
  }
  const options: SupportedApertureOptions = input.viewState !== undefined ? { viewState: input.viewState } : {}
  let result: SupportedApertureResult
  try {
    result = applySupportedAperture(session.document, spec, options)
  } catch (error) {
    if (error instanceof SupportedApertureError) {
      return { applied: false, code: error.code, status: error.message, result: null }
    }
    return {
      applied: false,
      code: 'invalid-candidate',
      status: error instanceof Error ? error.message : 'supported aperture failed',
      result: null,
    }
  }
  const applied = session.apply(() => result.document)
  if (!applied) {
    return { applied: false, code: 'invalid-candidate', status: 'Supported aperture unchanged', result: null }
  }
  return {
    applied: true,
    code: null,
    status: `Cut ${spec.mode} aperture · Cmd/Ctrl+Z to undo`,
    result,
  }
}

function expectedRevisionMismatch(expected: number, session: EditorSession): boolean {
  return expected !== session.revision
}
