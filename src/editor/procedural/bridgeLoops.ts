/**
 * M08: bridge two open boundary loops within one part for
 * `bridge-loops`.
 *
 * Pure geometry: the caller supplies ordered `loopA` and `loopB`
 * vertex-id cycles of equal length 3..32. Correspondence is explicit
 * and index-wise (`loopA[i]` stitches to `loopB[i]`). Each loop must
 * be a genuine open boundary cycle of the part — every cyclic edge
 * incident to exactly one existing face, every loop vertex incident
 * to exactly two boundary edges — traversed consistently: all of a
 * loop's edges either follow or oppose the directed walk of their
 * sole incident face. The two loops must traverse in opposite senses
 * (`wrong-direction` otherwise), which is what lets the bridge strips
 * walk each boundary edge opposite its existing face without flipping
 * any adjacent winding. Existing faces and vertices are retained by
 * reference; one solid strip per index pair is appended. Strips use
 * the S01 cell rule (`buildSurfaceCellFaces`): a planar quad stays one
 * quad, a warped quad splits along its first-to-third diagonal.
 * Bridge face ids are deterministic `${loopA[i]}-bridge-${loopB[i]}`
 * claims (split second triangles `${base}-b`), collision-safe against
 * the occupied set. Full replacement counts are preflighted against
 * the generated-mesh caps before anything is built, and the output is
 * re-checked for directed/undirected edge incidence. Inputs are
 * never mutated.
 */

import { meshEdgeKey } from '../meshAdjacency'
import type { ProfileIssue } from './profileTaper'
import { buildSurfaceCellFaces, ControlSurfaceError, type Triple } from './controlSurface'

export type { ProfileIssue }

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export interface BridgeVec3 {
  x: number
  y: number
  z: number
}

/** Minimal structural vertex (satisfied by MeshVertex). */
export interface BridgeVertexLike {
  id: string
  position: BridgeVec3
}

/**
 * Minimal structural face (satisfied by the stored Face shapes).
 * Existing faces pass through by reference; generated bridge faces
 * are solid (`textureId`/`slot`/`uvs` null).
 */
export interface BridgeFaceLike {
  id: string
  vertexIds: readonly string[]
  baseColor: readonly [number, number, number, number]
  textureId: string | null
  slot: number | null
  uvs: readonly { u: number; v: number }[] | null
}

/** Fewest vertices per loop (design M08). */
export const MIN_BRIDGE_LOOP = 3
/** Most vertices per loop (design M08). */
export const MAX_BRIDGE_LOOP = 32

/**
 * Replacement-mesh caps mirroring the generated-mesh budgets; the
 * scripting tests pin the two sets equal. The full replacement mesh
 * must fit inside them.
 */
export const MAX_BRIDGED_VERTICES = 8192
export const MAX_BRIDGED_FACES = 4096
export const MAX_BRIDGED_CORNERS = 16384

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class BridgeLoopsError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'BridgeLoopsError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new BridgeLoopsError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export interface BridgeSpec {
  /** Ordered vertex ids of the first open boundary cycle. */
  loopA: readonly string[]
  /** Ordered vertex ids of the second cycle; index-wise correspondence with loopA. */
  loopB: readonly string[]
  /** Solid colour for the bridge faces; defaults to the first loopA edge owner's colour. */
  baseColor?: readonly [number, number, number, number]
}

/**
 * Validate the loop shape without a mesh; null means usable. Loops
 * must hold 3..32 distinct nonblank ids each, be equal in length, and
 * be disjoint (an id shared by both loops is invalid on `loopB`).
 */
export function validateBridgeLoops(spec: BridgeSpec): ProfileIssue | null {
  const loops: Array<{ field: 'loopA' | 'loopB'; ids: readonly string[] }> = [
    { field: 'loopA', ids: spec.loopA },
    { field: 'loopB', ids: spec.loopB },
  ]
  for (const { field, ids } of loops) {
    if (!Array.isArray(ids) || ids.length < MIN_BRIDGE_LOOP || ids.length > MAX_BRIDGE_LOOP) {
      return issue(
        'invalid-bridge-loops',
        field,
        `expected ${field} to hold ${MIN_BRIDGE_LOOP}..${MAX_BRIDGE_LOOP} vertex ids`,
      )
    }
    const seen = new Set<string>()
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]
      if (typeof id !== 'string' || id.trim() === '') {
        return issue('invalid-bridge-loops', field, `${field}[${i}] must be a nonblank vertex id`)
      }
      if (seen.has(id)) {
        return issue('invalid-bridge-loops', field, `${field} repeats vertex id "${id}"`)
      }
      seen.add(id)
    }
  }
  if (spec.loopA.length !== spec.loopB.length) {
    return issue(
      'invalid-bridge-loops',
      'loopB',
      `loopA and loopB must have equal length (${spec.loopA.length} vs ${spec.loopB.length})`,
    )
  }
  const inA = new Set(spec.loopA)
  for (const id of spec.loopB) {
    if (inA.has(id)) {
      return issue('invalid-bridge-loops', 'loopB', `vertex id "${id}" appears in both loops`)
    }
  }
  if (spec.baseColor !== undefined) {
    const color = spec.baseColor
    if (
      !Array.isArray(color) ||
      color.length !== 4 ||
      color.some((channel) => !Number.isSafeInteger(channel) || channel < 0 || channel > 255)
    ) {
      return issue('invalid-bridge-loops', 'baseColor', 'baseColor must be four integer channels in 0..255')
    }
  }
  return null
}

/** Full replacement counts, computed before anything is built. */
export interface BridgeCounts {
  /** Replacement vertex count (unchanged: bridging inserts none). */
  vertices: number
  /** Replacement face count (originals + bridge strip faces). */
  faces: number
  /** Replacement corner count. */
  corners: number
  /** Inserted vertices: always 0. */
  insertedVertices: number
  /** New bridge faces (strips, counting S01 triangle splits). */
  newFaces: number
  /** Index-pair strips between the loops (one per loop vertex). */
  strips: number
  /** Source face count. */
  sourceFaces: number
  /** Source corner count. */
  sourceCorners: number
}

export interface BridgePlan<
  V extends BridgeVertexLike = BridgeVertexLike,
  F extends BridgeFaceLike = BridgeFaceLike,
> {
  /** Original vertex objects, unchanged. */
  vertices: V[]
  /** Existing faces (exact objects) followed by solid bridge faces. */
  faces: F[]
  /** Always empty: bridging inserts no vertices. */
  insertedVertexIds: string[]
  /** Bridge face ids in strip order. */
  changedFaceIds: string[]
  /** Preflighted full replacement counts. */
  counts: BridgeCounts
}

interface Occurrence {
  faceIndex: number
  fromId: string
  toId: string
}

interface StripFace {
  /** Strip index i (correspondence pair i). */
  strip: number
  /** True for the first face of a strip (quad, or first split triangle). */
  first: boolean
  vertexIds: string[]
}

interface Classification<V extends BridgeVertexLike, F extends BridgeFaceLike> {
  vertices: readonly V[]
  faces: readonly F[]
  byId: Map<string, V>
  strips: StripFace[]
  bridgeColor: readonly [number, number, number, number]
  sourceCorners: number
}

function sub(a: BridgeVec3, b: BridgeVec3): BridgeVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function length(a: BridgeVec3): number {
  return Math.hypot(a.x, a.y, a.z)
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

/** Traversal sign of one loop against its sole incident faces (+1 follow, -1 oppose). */
function loopSign(
  field: 'loopA' | 'loopB',
  loop: readonly string[],
  undirected: ReadonlyMap<string, Occurrence[]>,
): 1 | -1 {
  let sign: number | null = null
  for (let i = 0; i < loop.length; i += 1) {
    const a = loop[i]
    const b = loop[(i + 1) % loop.length]
    const occurrences = undirected.get(meshEdgeKey(a, b))
    if (occurrences === undefined || occurrences.length !== 1) {
      fail(
        issue(
          'not-open-boundary',
          field,
          `${field} edge "${a}"-"${b}" is not an open boundary edge (missing or already shared by two faces)`,
        ),
      )
    }
    const edgeSign = occurrences[0].fromId === a && occurrences[0].toId === b ? 1 : -1
    if (sign === null) sign = edgeSign
    else if (edgeSign !== sign) {
      fail(
        issue(
          'wrong-direction',
          field,
          `${field} traverses its boundary inconsistently (mixed direction against the adjacent faces)`,
        ),
      )
    }
  }
  return sign as 1 | -1
}

/**
 * Classify a mesh + loop pair or reject it. Shared by the count
 * preflight and the planner so both agree exactly on eligibility,
 * including the S01 strip splits.
 */
function classify<V extends BridgeVertexLike, F extends BridgeFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: BridgeSpec,
): Classification<V, F> {
  const found = validateBridgeLoops(spec)
  if (found) fail(found)
  const { vertices, faces } = mesh
  if (vertices.length === 0 || faces.length === 0) {
    fail(issue('nonmanifold-input', 'faces', 'part has no mesh to bridge'))
  }

  const byId = new Map<string, V>()
  for (const vertex of vertices) {
    if (typeof vertex.id !== 'string' || vertex.id === '') {
      fail(issue('nonmanifold-input', 'vertices', 'every vertex needs a nonblank id'))
    }
    if (byId.has(vertex.id)) {
      fail(issue('nonmanifold-input', 'vertices', `duplicate vertex id "${vertex.id}"`))
    }
    const p = vertex.position
    if (!p || !isFiniteNumber(p.x) || !isFiniteNumber(p.y) || !isFiniteNumber(p.z)) {
      fail(issue('nonmanifold-input', 'vertices', `vertex "${vertex.id}" has a non-finite position`))
    }
    byId.set(vertex.id, vertex)
  }

  const referenced = new Set<string>()
  const faceIds = new Set<string>()
  const directed = new Map<string, number>()
  const undirected = new Map<string, Occurrence[]>()
  let sourceCorners = 0

  faces.forEach((face, faceIndex) => {
    const facePath = `faces[${faceIndex}]`
    if (typeof face.id !== 'string' || face.id === '') {
      fail(issue('nonmanifold-input', facePath, 'every face needs a nonblank id'))
    }
    if (faceIds.has(face.id)) {
      fail(issue('nonmanifold-input', facePath, `duplicate face id "${face.id}"`))
    }
    faceIds.add(face.id)
    const ids = face.vertexIds
    if (!Array.isArray(ids) || ids.length < 3) {
      fail(issue('nonmanifold-input', facePath, `face "${face.id}" needs at least three corners`))
    }
    if (new Set(ids).size !== ids.length) {
      fail(issue('nonmanifold-input', facePath, `face "${face.id}" repeats a corner vertex`))
    }
    for (const id of ids) {
      if (!byId.has(id)) {
        fail(issue('nonmanifold-input', facePath, `face "${face.id}" references unknown vertex "${id}"`))
      }
      referenced.add(id)
    }
    // Appearance consistency (mapped faces carry one UV per corner).
    if (face.textureId === null) {
      if (face.uvs !== null || face.slot !== null) {
        fail(issue('nonmanifold-input', facePath, `face "${face.id}" is solid but carries mapping data`))
      }
    } else {
      if (face.uvs === null || face.uvs.length !== ids.length) {
        fail(issue('nonmanifold-input', facePath, `mapped face "${face.id}" needs one UV per corner`))
      }
      if (!Number.isSafeInteger(face.slot) || (face.slot as number) < 0) {
        fail(issue('nonmanifold-input', facePath, `mapped face "${face.id}" needs a nonnegative integer slot`))
      }
      for (const uv of face.uvs) {
        if (!uv || !isFiniteNumber(uv.u) || !isFiniteNumber(uv.v)) {
          fail(issue('nonmanifold-input', facePath, `mapped face "${face.id}" has a non-finite UV`))
        }
      }
    }
    sourceCorners += ids.length

    // Indexed incidence: never walked twice in one direction, never on
    // more than two faces.
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const directedKey = `${a}->${b}`
      if ((directed.get(directedKey) ?? 0) > 0) {
        fail(
          issue(
            'nonmanifold-input',
            facePath,
            `edge "${a}"-"${b}" is walked twice in the same direction (nonmanifold input)`,
          ),
        )
      }
      directed.set(directedKey, (directed.get(directedKey) ?? 0) + 1)
      const key = meshEdgeKey(a, b)
      const occurrences = undirected.get(key) ?? []
      occurrences.push({ faceIndex, fromId: a, toId: b })
      if (occurrences.length > 2) {
        fail(
          issue(
            'nonmanifold-input',
            facePath,
            `edge "${a}"-"${b}" has more than two incident faces (nonmanifold input)`,
          ),
        )
      }
      undirected.set(key, occurrences)
    }
  })

  for (const vertex of vertices) {
    if (!referenced.has(vertex.id)) {
      fail(issue('nonmanifold-input', 'vertices', `vertex "${vertex.id}" is not referenced by any face`))
    }
  }
  for (const id of [...spec.loopA, ...spec.loopB]) {
    if (!byId.has(id)) {
      const field = spec.loopA.includes(id) ? 'loopA' : 'loopB'
      fail(issue('invalid-bridge-loops', field, `${field} references unknown vertex "${id}"`))
    }
  }

  // Boundary degree per vertex (edges incident to exactly one face).
  const boundaryDegree = new Map<string, number>()
  for (const occurrences of undirected.values()) {
    if (occurrences.length !== 1) continue
    const { fromId, toId } = occurrences[0]
    boundaryDegree.set(fromId, (boundaryDegree.get(fromId) ?? 0) + 1)
    boundaryDegree.set(toId, (boundaryDegree.get(toId) ?? 0) + 1)
  }

  const signA = loopSign('loopA', spec.loopA, undirected)
  const signB = loopSign('loopB', spec.loopB, undirected)
  if (signA === signB) {
    fail(
      issue(
        'wrong-direction',
        'loopB',
        'loopA and loopB must traverse their boundaries in opposite senses; reverse one loop',
      ),
    )
  }

  // Stitch edges must be new: an existing loopA[i]-loopB[i] edge would
  // gain two bridge incidents and go nonmanifold.
  for (let i = 0; i < spec.loopA.length; i += 1) {
    if (undirected.has(meshEdgeKey(spec.loopA[i], spec.loopB[i]))) {
      fail(
        issue(
          'occupied-edge',
          'loopB',
          `stitch edge "${spec.loopA[i]}"-"${spec.loopB[i]}" already exists in the part (occupied)`,
        ),
      )
    }
  }

  // Each loop vertex must touch exactly two boundary edges, or the
  // supplied cycle splices two boundary cycles at a pinch vertex.
  for (const field of ['loopA', 'loopB'] as const) {
    for (const id of spec[field]) {
      if (boundaryDegree.get(id) !== 2) {
        fail(
          issue(
            'not-open-boundary',
            field,
            `vertex "${id}" is ambiguous: it touches ${boundaryDegree.get(id) ?? 0} boundary edges, not exactly 2 (not a simple boundary cycle)`,
          ),
        )
      }
    }
  }

  // Coincident loop positions collapse a strip (distinct ids, same place).
  const loopPositions = [...spec.loopA, ...spec.loopB].map((id) => byId.get(id)!.position)
  let diagonal = 0
  for (let i = 0; i < loopPositions.length; i += 1) {
    for (let j = i + 1; j < loopPositions.length; j += 1) {
      diagonal = Math.max(diagonal, length(sub(loopPositions[i], loopPositions[j])))
    }
  }
  const lengthTol = 1e-7 * Math.max(1, diagonal)
  const allLoopIds = [...spec.loopA, ...spec.loopB]
  for (let i = 0; i < allLoopIds.length; i += 1) {
    for (let j = i + 1; j < allLoopIds.length; j += 1) {
      if (length(sub(loopPositions[i], loopPositions[j])) <= lengthTol) {
        const field = j < spec.loopA.length ? 'loopA' : 'loopB'
        fail(
          issue(
            'collapsed-bridge',
            field,
            `loop vertices "${allLoopIds[i]}" and "${allLoopIds[j]}" coincide (collapsed bridge)`,
          ),
        )
      }
    }
  }

  // Build strips through the S01 joiner (planar quad kept, warped quad
  // split 0-2). loopA forward + loopB reverse walks each boundary edge
  // opposite its existing face; the swapped-sign combo flips the quad.
  const strips: StripFace[] = []
  const n = spec.loopA.length
  for (let i = 0; i < n; i += 1) {
    const next = (i + 1) % n
    const quadIds: string[] =
      signA > 0
        ? [spec.loopA[i], spec.loopB[i], spec.loopB[next], spec.loopA[next]]
        : [spec.loopA[i], spec.loopA[next], spec.loopB[next], spec.loopB[i]]
    const corners = quadIds.map((id) => {
      const p = byId.get(id)!.position
      return [p.x, p.y, p.z] as Triple
    }) as [Triple, Triple, Triple, Triple]
    let loops: number[][]
    try {
      loops = buildSurfaceCellFaces([0, 1, 2, 3], corners)
    } catch (error) {
      if (error instanceof ControlSurfaceError) {
        fail(
          issue(
            'collapsed-bridge',
            'loopB',
            `bridge strip ${i} ("${spec.loopA[i]}"-"${spec.loopB[i]}") would collapse or reverse: ${error.message}`,
          ),
        )
      }
      throw error
    }
    loops.forEach((loop, loopIndex) => {
      strips.push({ strip: i, first: loopIndex === 0, vertexIds: loop.map((corner) => quadIds[corner]) })
    })
  }

  const firstEdgeOwner = faces[undirected.get(meshEdgeKey(spec.loopA[0], spec.loopA[1]))![0].faceIndex]
  const bridgeColor = spec.baseColor !== undefined ? [...spec.baseColor] as [number, number, number, number] : firstEdgeOwner.baseColor

  return { vertices, faces, byId, strips, bridgeColor, sourceCorners }
}

function countsOf<V extends BridgeVertexLike, F extends BridgeFaceLike>(
  classified: Classification<V, F>,
): BridgeCounts {
  const newFaces = classified.strips.length
  const stripCorners = classified.strips.reduce((sum, strip) => sum + strip.vertexIds.length, 0)
  const counts: BridgeCounts = {
    vertices: classified.vertices.length,
    faces: classified.faces.length + newFaces,
    corners: classified.sourceCorners + stripCorners,
    insertedVertices: 0,
    newFaces,
    strips: newFaces === 0 ? 0 : Math.max(...classified.strips.map((s) => s.strip)) + 1,
    sourceFaces: classified.faces.length,
    sourceCorners: classified.sourceCorners,
  }
  if (
    !Number.isSafeInteger(counts.vertices) ||
    !Number.isSafeInteger(counts.faces) ||
    !Number.isSafeInteger(counts.corners)
  ) {
    fail(issue('expansion-budget-exceeded', 'loopA', 'bridge counts overflow safe integers'))
  }
  if (counts.vertices > MAX_BRIDGED_VERTICES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'loopA',
        `bridging would keep ${counts.vertices} vertices, exceeding the cap of ${MAX_BRIDGED_VERTICES}`,
      ),
    )
  }
  if (counts.faces > MAX_BRIDGED_FACES) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'loopA',
        `bridging would create ${counts.faces} faces, exceeding the cap of ${MAX_BRIDGED_FACES}`,
      ),
    )
  }
  if (counts.corners > MAX_BRIDGED_CORNERS) {
    fail(
      issue(
        'expansion-budget-exceeded',
        'loopA',
        `bridging would create ${counts.corners} corners, exceeding the cap of ${MAX_BRIDGED_CORNERS}`,
      ),
    )
  }
  return counts
}

/**
 * Full-count preflight for `bridge-loops`: classify the mesh and loops
 * and return the replacement counts without building anything. Throws
 * {@link BridgeLoopsError} before any allocation when the request
 * cannot be honoured.
 */
export function countBridgeLoops<V extends BridgeVertexLike, F extends BridgeFaceLike>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: BridgeSpec,
): BridgeCounts {
  return countsOf(classify(mesh, spec))
}

/**
 * Plan bridging two open boundary loops without mutating the input.
 * Existing vertex and face objects are retained by reference; solid
 * bridge strips are appended in strip order. Throws
 * {@link BridgeLoopsError} on ineligible loops, over-budget counts, or
 * a nonmanifold/collapsed result before anything is published.
 * `occupied` seeds the collision-safe face-id claims.
 */
export function planBridgeLoops<
  V extends BridgeVertexLike,
  F extends BridgeFaceLike,
>(
  mesh: { vertices: readonly V[]; faces: readonly F[] },
  spec: BridgeSpec,
  occupied?: { vertexIds?: Iterable<string>; faceIds?: Iterable<string> },
): BridgePlan<V, F> {
  const classified = classify(mesh, spec)
  const counts = countsOf(classified)

  const takenFaceIds = new Set<string>(occupied?.faceIds ?? [])
  for (const face of classified.faces) takenFaceIds.add(face.id)

  const bridgeFaces: F[] = []
  const changedFaceIds: string[] = []
  for (const strip of classified.strips) {
    const base = `${spec.loopA[strip.strip]}-bridge-${spec.loopB[strip.strip]}`
    const id = claimId(strip.first ? base : `${base}-b`, takenFaceIds)
    changedFaceIds.push(id)
    bridgeFaces.push({
      id,
      vertexIds: strip.vertexIds,
      baseColor: [...classified.bridgeColor] as [number, number, number, number],
      textureId: null,
      slot: null,
      uvs: null,
    } as unknown as F)
  }

  const faces = [...classified.faces, ...bridgeFaces] as F[]
  if (faces.length !== counts.faces) {
    fail(issue('collapsed-bridge', 'loopA', 'bridge recount mismatch'))
  }
  const corners = faces.reduce((sum, face) => sum + face.vertexIds.length, 0)
  if (corners !== counts.corners) {
    fail(issue('collapsed-bridge', 'loopA', 'bridge corner recount mismatch'))
  }

  // Close-out verification: no directed edge walked twice, no
  // undirected edge on more than two faces in the output.
  const directedSeen = new Set<string>()
  const undirectedCounts = new Map<string, number>()
  for (const face of faces) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const directedKey = `${a}->${b}`
      if (directedSeen.has(directedKey)) {
        fail(
          issue(
            'nonmanifold-output',
            'loopB',
            `edge "${a}"-"${b}" would be walked twice in the same direction (nonmanifold output)`,
          ),
        )
      }
      directedSeen.add(directedKey)
      const key = meshEdgeKey(a, b)
      const seen = (undirectedCounts.get(key) ?? 0) + 1
      if (seen > 2) {
        fail(
          issue(
            'nonmanifold-output',
            'loopB',
            `edge "${a}"-"${b}" would lie on ${seen} faces (nonmanifold output)`,
          ),
        )
      }
      undirectedCounts.set(key, seen)
    }
  }

  return {
    vertices: [...classified.vertices] as V[],
    faces,
    insertedVertexIds: [],
    changedFaceIds,
    counts,
  }
}
