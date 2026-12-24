/**
 * S4: CPU evaluated skin geometry for interactive surfaces.
 *
 * One palette is resolved per rig + sample (shared across every skinned
 * part of that rig in a frame) and evaluated corner buffers are memoised
 * in a bounded typed cache keyed by part + mesh(record/topology) identity
 * + weights record identity + palette fingerprint + posed part matrix.
 *
 * Evaluated frames are expanded into the canonical non-indexed corner
 * order of `derivePartGeometry` and expressed in PART-LOCAL deformed
 * space (world evaluation premultiplied by the inverse posed part
 * matrix), so consumers keep applying the object's posed world matrix
 * exactly once — identical contract to rigid parts. Winding, triangle
 * order, face provenance, UVs, materials/groups and render index are the
 * rest derivation's, unchanged. GPU evaluation: deferred — measured CPU
 * cost (docs/planning/2026-12-23-game-assets/research/s4-skin-evaluation-measurements.md)
 * fits frame budgets at ~1k vertices but not at 10k+; the CPU path stays
 * authoritative while picking/bounds consume the evaluated surface.
 */
import * as THREE from 'three'
import type { Mesh, PartRecord, ProjectDocument, Vec3 } from '../editor/document'
import {
  persistedSkinBind,
  skinRecordFor,
  type PartSkinRecord,
} from '../editor/partSkin'
import {
  evaluateSkinCornersWithMatrices,
  evaluateSkinPaletteOnce,
  poseOverrideSignature,
  skinMatricesFromJointWorlds,
  type SkinBind,
  type SkinPalette,
} from '../editor/skinDeformation'
import {
  axisAlignedBounds,
  createPartWorldMatrix,
  type AxisAlignedBounds,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  derivePartGeometry,
  type DerivedPartGeometry,
  type DerivedTriangle,
} from './meshGeometry'

export interface SkinEvaluationStats {
  readonly entries: number
  readonly hits: number
  readonly misses: number
  readonly evictions: number
  readonly paletteComputations: number
}

export interface EvaluatedSkinFrame {
  readonly partId: string
  /** Cache key that produced this frame (set by caching callers; '' when direct). */
  readonly cacheKey?: string
  /** Canonical expanded positions (part-local deformed), 3 per triangle corner. */
  readonly positionsLocal: Float32Array
  readonly normalsLocal: Float32Array
  readonly geometricNormalsLocal: Float32Array
  readonly sourceWorld: ReadonlyMap<string, Vec3>
  readonly sourceLocal: ReadonlyMap<string, Vec3>
  readonly boundsWorld: AxisAlignedBounds | null
  readonly jointWorldPositions: readonly Vec3[]
}

/** Bounded LRU cache of evaluated frames; `dispose` drops every entry. */
export class SkinEvaluationCache {
  private readonly map = new Map<string, EvaluatedSkinFrame>()
  private hits = 0
  private misses = 0
  private evictions = 0
  private paletteComputations = 0
  disposed = false

  constructor(readonly maxEntries = 64) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`SkinEvaluationCache maxEntries must be a positive integer, got ${maxEntries}`)
    }
  }

  get size(): number { return this.map.size }
  get stats(): SkinEvaluationStats {
    return {
      entries: this.map.size, hits: this.hits, misses: this.misses,
      evictions: this.evictions, paletteComputations: this.paletteComputations,
    }
  }

  recordPaletteComputed(): void { this.paletteComputations += 1 }

  getOrCompute(key: string, compute: () => EvaluatedSkinFrame): EvaluatedSkinFrame {
    const hit = this.map.get(key)
    if (hit !== undefined) {
      this.hits += 1
      // LRU refresh: reinsert at the tail.
      this.map.delete(key)
      this.map.set(key, hit)
      return hit
    }
    this.misses += 1
    const value = compute()
    this.map.set(key, value)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
      this.evictions += 1
    }
    return value
  }

  /** Drop entries for one part (prefix `partId|`), e.g. after rebind. */
  invalidatePart(partId: string): void {
    const prefix = `${partId}|`
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix)) this.map.delete(key)
    }
  }

  invalidate(): void { this.map.clear() }

  dispose(): void {
    this.map.clear()
    this.disposed = true
  }
}

const objectIds = new WeakMap<object, number>()
let nextObjectId = 1

/** Stable identity id for immutable-snapshot objects (mesh / skin record). */
export function skinObjectId(value: object): number {
  let id = objectIds.get(value)
  if (id === undefined) {
    id = nextObjectId++
    objectIds.set(value, id)
  }
  return id
}

const q = (n: number): string => String(Math.round(n * 1e6))

export function matrixFingerprint(matrix: THREE.Matrix4): string {
  return matrix.elements.map(q).join(',')
}

export function paletteFingerprint(palette: SkinPalette): string {
  return palette.jointWorlds.map((m) => matrixFingerprint(m)).join(';')
}

/** FNV-1a 64-bit value hash (diagnostic/cache fingerprint, not security). */
export function skinValueHash(text: string): string {
  let h = 0xcbf29ce484222325n
  for (let i = 0; i < text.length; i += 1) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0')
}

const vecHashPart = (v: { x: number; y: number; z: number }): string =>
  `${q(v.x)},${q(v.y)},${q(v.z)}`

function matrixArrayFingerprint(elements: readonly number[]): string {
  return elements.map(q).join(',')
}

/**
 * Value fingerprint of a resolved bind: palette order, rest joint
 * matrices, inverse binds, mesh rest matrix and every weight row.
 * Moving a rig joint's REST transform (or re-binding) changes this even
 * when mesh/record object identities are reused in place.
 */
export function skinBindFingerprint(bind: SkinBind): string {
  const parts: string[] = ['bind']
  for (const joint of bind.palette) {
    parts.push(`joint:${joint.jointIndex}:${joint.bindingName}:${joint.groupId}:${joint.parentBinding ?? ''}`)
  }
  for (const m of bind.restJointMatrices) parts.push(`rest:${matrixArrayFingerprint(m)}`)
  for (const m of bind.inverseBindMatrices) parts.push(`inv:${matrixArrayFingerprint(m)}`)
  parts.push(`meshRest:${matrixArrayFingerprint(bind.meshRestMatrix)}`)
  for (const [vertexId, row] of bind.rowsByVertexId) {
    parts.push(`row:${vertexId}:${row.map((i) => `${i.jointIndex}:${q(i.weight)}:${i.bindingName}`).join(',')}`)
  }
  return skinValueHash(parts.join('|'))
}

/**
 * Value fingerprint of everything rig/rest-related a bind is derived
 * from: shared-rig definition, every group transform (position,
 * rotation, scale, pivot, parent) and the part's own rest transform.
 * Computed from VALUES each call, so an in-place rest move on a reused
 * document/group object still changes it (identity-keyed caching does
 * not). Cost is O(groups + rig size), independent of mesh size.
 */
export function skinRigRestFingerprint(
  document: ProjectDocument,
  partId?: string,
): string {
  const parts: string[] = [`doc:${document.id}`]
  parts.push(`rig:${JSON.stringify(document.sharedRig ?? null)}`)
  for (const group of document.groups) {
    parts.push(
      `g:${group.id}:${group.parentGroupId ?? ''}:${vecHashPart(group.position)}:` +
      `${q(group.rotation.x)},${q(group.rotation.y)},${q(group.rotation.z)},${q(group.rotation.w)}:` +
      `${vecHashPart(group.scale)}:${vecHashPart(group.pivot)}`,
    )
  }
  if (partId !== undefined) {
    const part = document.parts.find((p) => p.id === partId)
    if (part !== undefined) {
      parts.push(
        `part:${part.id}:${part.parentGroupId ?? ''}:${vecHashPart(part.position)}:` +
        `${q(part.rotation.x)},${q(part.rotation.y)},${q(part.rotation.z)},${q(part.rotation.w)}:` +
        `${vecHashPart(part.scale)}:${vecHashPart(part.pivot)}`,
      )
    }
  }
  return skinValueHash(parts.join('|'))
}

/**
 * Topology fingerprint of a mesh by VALUE, cached by mesh-object
 * identity (documents are immutable snapshots — a vertex/face edit
 * presents a new mesh object). Includes vertex ids/positions in order,
 * face ids/loops and smooth flags, so a topology change with a reused
 * array identity still keys differently on first sight of the new mesh.
 */
const topologyFingerprintByMesh = new WeakMap<Mesh, string>()
export function skinMeshTopologyFingerprint(mesh: Mesh): string {
  const cached = topologyFingerprintByMesh.get(mesh)
  if (cached !== undefined) return cached
  const parts: string[] = [`v${mesh.vertices.length}f${mesh.faces.length}`]
  for (const v of mesh.vertices) parts.push(`v:${v.id}@${vecHashPart(v.position)}`)
  for (const f of mesh.faces) {
    parts.push(`f:${f.id}[${f.vertexIds.join(',')}]sm:${f.smoothShading === true ? 1 : 0}`)
  }
  const fingerprint = skinValueHash(parts.join('|'))
  topologyFingerprintByMesh.set(mesh, fingerprint)
  return fingerprint
}

/** Value fingerprint of a persisted record (family, rest snapshot, rows). */
export function skinRecordFingerprint(record: PartSkinRecord): string {
  const parts: string[] = [
    `part:${record.partId}`,
    `family:${record.family.namespace}:${record.family.revision}:${record.family.layoutDigest}`,
    `edit:${record.editSpace ?? ''}`,
    `rest:${matrixArrayFingerprint(record.meshToRigAtBind)}`,
  ]
  for (const row of record.rows) {
    parts.push(`row:${row.vertexId}:${row.influences.map((i) => `${i.joint}:${q(i.weight)}`).join(',')}`)
  }
  return skinValueHash(parts.join('|'))
}

/**
 * Bind-state key for `DocumentScene` runtimes: decides when the cached
 * resolved bind must be re-resolved. Covers record + mesh identity AND
 * rig/rest/record VALUES, so changing `g-elbow` rest position after a
 * sync (same objects) re-resolves instead of serving the stale bind.
 */
export function skinPartBindStateKey(
  document: ProjectDocument,
  partId: string,
  mesh: Mesh,
  record: PartSkinRecord,
): string {
  return [
    `record:${skinObjectId(record)}:${skinRecordFingerprint(record)}`,
    `mesh:${skinObjectId(mesh)}:${skinMeshTopologyFingerprint(mesh)}`,
    `rig:${skinRigRestFingerprint(document, partId)}`,
  ].join('|')
}

/** Document-object generation component: a presented new document object keys differently. */
export function skinDocumentKey(document: ProjectDocument): string {
  return `doc:${skinObjectId(document)}`
}

/**
 * Cache key: source part + topology (mesh identity + value fingerprint)
 * + weights (record identity + value fingerprint) + bind/rest
 * fingerprint + rig-rest fingerprint + document generation + skin
 * matrices actually used + posed part matrix. `bindFingerprint`/
 * `rigFingerprint`/`documentKey` are part of the key by default (empty
 * only for legacy direct callers that pass none — `DocumentScene` and
 * `SkinEvaluationProvider` always pass them). A rig REST move changes
 * the bind/rig components even at an identical posed sample, so a stale
 * frame from the old rest can never be served.
 */
export function skinEvaluationCacheKey(
  partId: string,
  mesh: Mesh,
  record: PartSkinRecord,
  palette: SkinPalette,
  posedWorldMatrix: THREE.Matrix4,
  bindFingerprint = '',
  rigFingerprint = '',
  documentKey = '',
  skinMatrices?: readonly THREE.Matrix4[],
): string {
  const matrices = skinMatrices !== undefined
    ? skinMatrices.map((m) => matrixFingerprint(m)).join(';')
    : paletteFingerprint(palette)
  return [
    partId,
    `mesh:${skinObjectId(mesh)}:${skinMeshTopologyFingerprint(mesh)}`,
    `record:${skinObjectId(record)}:${skinRecordFingerprint(record)}`,
    `bind:${bindFingerprint}`,
    `rig:${rigFingerprint}`,
    documentKey,
    `palette:${paletteFingerprint(palette)}`,
    `matrices:${matrices}`,
    `posed:${matrixFingerprint(posedWorldMatrix)}`,
  ].join('|')
}

export interface ResolvedSkinBind {
  readonly record: PartSkinRecord | undefined
  readonly bind: SkinBind | null
  /** Non-null when a record exists but its bind is invalid (rigid fallback). */
  readonly invalidReason: string | null
}

/** Persisted bind for a part; invalid records resolve to rigid fallback. */
export function resolvePersistedSkinBind(
  document: ProjectDocument,
  partId: string,
): ResolvedSkinBind {
  const record = skinRecordFor(document, partId)
  if (record === undefined) return { record: undefined, bind: null, invalidReason: null }
  try {
    const result = persistedSkinBind(document, partId)
    if (result === null) return { record, bind: null, invalidReason: 'skin record vanished' }
    if (!result.ok) {
      return { record, bind: null, invalidReason: result.errors.map((e) => e.message).join('; ') || 'invalid skin bind' }
    }
    return { record, bind: result.bind, invalidReason: null }
  } catch (error) {
    return { record, bind: null, invalidReason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Resolve ONE palette for a rig/sample from the first bind; every other
 * bind of the same palette order reuses its joint worlds. Returns null
 * for no binds. `onPaletteComputed` fires once per palette resolution.
 */
export function resolveSharedSkinPalette(
  binds: readonly SkinBind[],
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  onPaletteComputed?: () => void,
): SkinPalette | null {
  const first = binds[0]
  if (first === undefined) return null
  return evaluateSkinPaletteOnce(first, document, poseOverrides, {
    onPaletteComputed: () => onPaletteComputed?.(),
  })
}

export function paletteMatchesBind(palette: SkinPalette, bind: SkinBind): boolean {
  if (palette.jointWorlds.length !== bind.palette.length) return false
  if (palette.bindingNames !== undefined) {
    return bind.palette.every((joint, i) => palette.bindingNames![i] === joint.bindingName)
  }
  return bind.palette.every((_, i) => palette.jointWorldPositions[i] !== undefined)
}

/** Rest snapshot of a derived geometry, captured before any deformation. */
export interface RestSkinSnapshot {
  readonly triangles: DerivedTriangle[]
  readonly positions: Float32Array
  readonly normals: Float32Array
  readonly geometricNormals: Float32Array
}

function cloneVec(v: Vec3): Vec3 { return { x: v.x, y: v.y, z: v.z } }

export function captureRestSkinSnapshot(derived: DerivedPartGeometry): RestSkinSnapshot {
  const triangles = derived.triangles.map((t) => ({
    ...t,
    positions: [cloneVec(t.positions[0]), cloneVec(t.positions[1]), cloneVec(t.positions[2])] as DerivedTriangle['positions'],
    cornerNormals: [cloneVec(t.cornerNormals[0]), cloneVec(t.cornerNormals[1]), cloneVec(t.cornerNormals[2])] as DerivedTriangle['cornerNormals'],
    geometricNormal: cloneVec(t.geometricNormal),
    imageUvs: t.imageUvs === null ? null : ([{ ...t.imageUvs[0] }, { ...t.imageUvs[1] }, { ...t.imageUvs[2] }] as DerivedTriangle['imageUvs']),
  }))
  const attr = (name: string): Float32Array => {
    const a = derived.geometry.getAttribute(name) as THREE.BufferAttribute | undefined
    return a === undefined ? new Float32Array(0) : new Float32Array(a.array as Float32Array)
  }
  return {
    triangles,
    positions: attr('position'),
    normals: attr('normal'),
    geometricNormals: attr('geometricNormal'),
  }
}

/** Per-part runtime held on `PartObject.skin` (sceneObjects). */
export interface SkinnedPartRuntime {
  readonly snapshot: RestSkinSnapshot
  record: PartSkinRecord | undefined
  bind: SkinBind | null
  invalidReason: string | null
  bindKey: string | null
  frame: EvaluatedSkinFrame | null
  lastKey: string | null
  applied: boolean
}

export function createSkinnedPartRuntime(derived: DerivedPartGeometry): SkinnedPartRuntime {
  return {
    snapshot: captureRestSkinSnapshot(derived),
    record: undefined, bind: null, invalidReason: null, bindKey: null,
    frame: null, lastKey: null, applied: false,
  }
}

const toVec3 = (v: THREE.Vector3): Vec3 => ({ x: v.x, y: v.y, z: v.z })

/**
 * Evaluate one part against an already-resolved palette (or its own when
 * the shared palette order does not match this bind) and expand into
 * canonical part-local arrays. `restDerived` must carry REST triangles
 * (see `SkinnedPartRuntime.snapshot`).
 */
export function evaluateSkinnedPartFrame(
  document: ProjectDocument,
  part: PartRecord,
  restDerived: DerivedPartGeometry,
  bind: SkinBind,
  skinMatrices: readonly THREE.Matrix4[],
  posedWorldMatrix: THREE.Matrix4,
  jointWorldPositions: readonly Vec3[],
): EvaluatedSkinFrame {
  const buffers = evaluateSkinCornersWithMatrices(bind, document, skinMatrices, restDerived)
  const triangleCount = restDerived.triangles.length
  const vertexCount = triangleCount * 3
  const positionsLocal = new Float32Array(vertexCount * 3)
  const normalsLocal = new Float32Array(vertexCount * 3)
  const geometricNormalsLocal = new Float32Array(vertexCount * 3)

  const inversePosed = posedWorldMatrix.clone().invert()
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(inversePosed)
  const v = new THREE.Vector3()
  const geo = new THREE.Vector3()
  // Flat handling: non-smooth faces take the evaluated GEOMETRIC face
  // normal at every corner. The weighted corner-normal blend diverges
  // across mixed-weight corners of one flat face (each corner blends
  // different joint transforms), which would shade a flat face as if
  // bent. Smooth faces keep the weighted corner normals.
  const smoothByFaceId = new Map<string, boolean>()
  for (const span of restDerived.faceSpans) smoothByFaceId.set(span.faceId, span.smoothShading)

  for (let t = 0; t < triangleCount; t += 1) {
    const triangle = restDerived.triangles[t]!
    const smooth = smoothByFaceId.get(triangle.faceId) === true
    // Geometric face normal (world, per triangle) -> part-local, once.
    geo.set(
      buffers.faceNormals[t * 3]!,
      buffers.faceNormals[t * 3 + 1]!,
      buffers.faceNormals[t * 3 + 2]!,
    ).applyMatrix3(normalMatrix)
    const glen = geo.length()
    if (glen > 1e-12) geo.divideScalar(glen)
    for (let c = 0; c < 3; c += 1) {
      const corner = t * 3 + c
      const emitted = buffers.indices[t * 3 + c]!
      // Position: world -> part-local deformed.
      v.set(
        buffers.positions[emitted * 3]!,
        buffers.positions[emitted * 3 + 1]!,
        buffers.positions[emitted * 3 + 2]!,
      ).applyMatrix4(inversePosed)
      positionsLocal[corner * 3] = v.x
      positionsLocal[corner * 3 + 1] = v.y
      positionsLocal[corner * 3 + 2] = v.z
      if (smooth) {
        // Normal: world -> part-local (inverse-transpose of inverse posed).
        v.set(
          buffers.normals[emitted * 3]!,
          buffers.normals[emitted * 3 + 1]!,
          buffers.normals[emitted * 3 + 2]!,
        ).applyMatrix3(normalMatrix)
        const len = v.length()
        if (len > 1e-12) v.divideScalar(len)
      } else {
        v.copy(geo)
      }
      normalsLocal[corner * 3] = v.x
      normalsLocal[corner * 3 + 1] = v.y
      normalsLocal[corner * 3 + 2] = v.z
      geometricNormalsLocal[corner * 3] = geo.x
      geometricNormalsLocal[corner * 3 + 1] = geo.y
      geometricNormalsLocal[corner * 3 + 2] = geo.z
    }
  }

  const sourceLocal = new Map<string, Vec3>()
  for (const [vertexId, world] of buffers.sourcePositions) {
    sourceLocal.set(vertexId, toVec3(
      new THREE.Vector3(world.x, world.y, world.z).applyMatrix4(inversePosed),
    ))
  }

  return {
    partId: part.id,
    positionsLocal,
    normalsLocal,
    geometricNormalsLocal,
    sourceWorld: buffers.sourcePositions,
    sourceLocal,
    boundsWorld: axisAlignedBounds([...buffers.sourcePositions.values()]),
    jointWorldPositions,
  }
}

type MutableTriangle = {
  positions: DerivedTriangle['positions']
  cornerNormals: DerivedTriangle['cornerNormals']
  geometricNormal: Vec3
}

function writeAttributes(geometry: THREE.BufferGeometry, frame: EvaluatedSkinFrame): boolean {
  const write = (name: string, values: Float32Array): boolean => {
    const attribute = geometry.getAttribute(name) as THREE.BufferAttribute | undefined
    if (attribute === undefined) return false
    const target = attribute.array as Float32Array
    if (target.length !== values.length) return false
    target.set(values)
    attribute.needsUpdate = true
    return true
  }
  const a = write('position', frame.positionsLocal)
  const b = write('normal', frame.normalsLocal)
  const c = write('geometricNormal', frame.geometricNormalsLocal)
  if (!a || !b || !c) return false
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return true
}

function syncTrianglesFromArrays(derived: DerivedPartGeometry, positions: Float32Array, normals: Float32Array, geometric: Float32Array): void {
  derived.triangles.forEach((triangle, t) => {
    const mutable = triangle as MutableTriangle
    const read = (arr: Float32Array, c: number): Vec3 => {
      const o = (t * 3 + c) * 3
      return { x: arr[o]!, y: arr[o + 1]!, z: arr[o + 2]! }
    }
    mutable.positions = [read(positions, 0), read(positions, 1), read(positions, 2)]
    mutable.cornerNormals = [read(normals, 0), read(normals, 1), read(normals, 2)]
    mutable.geometricNormal = read(geometric, 0)
  })
}

/**
 * Write an evaluated frame into a canonical derived geometry IN PLACE:
 * attribute arrays, bounds and per-triangle records are updated so
 * picking (`readPartHit`), bounds, overlays and rendering all read the
 * same deformed surface through the existing posed object matrix.
 */
export function applyEvaluatedSkinFrame(derived: DerivedPartGeometry, frame: EvaluatedSkinFrame): boolean {
  if (!writeAttributes(derived.geometry, frame)) return false
  syncTrianglesFromArrays(derived, frame.positionsLocal, frame.normalsLocal, frame.geometricNormalsLocal)
  return true
}

/** Restore rest attribute arrays + triangle records (unbind/invalid fallback). */
export function restoreRestSkinGeometry(derived: DerivedPartGeometry, snapshot: RestSkinSnapshot): void {
  const write = (name: string, values: Float32Array): void => {
    const attribute = derived.geometry.getAttribute(name) as THREE.BufferAttribute | undefined
    if (attribute === undefined) return
    const target = attribute.array as Float32Array
    if (target.length !== values.length) return
    target.set(values)
    attribute.needsUpdate = true
  }
  write('position', snapshot.positions)
  write('normal', snapshot.normals)
  write('geometricNormal', snapshot.geometricNormals)
  derived.geometry.computeBoundingBox()
  geometryBoundingSphere(derived.geometry)
  derived.triangles.forEach((triangle, i) => {
    const rest = snapshot.triangles[i]
    if (rest === undefined) return
    const mutable = triangle as MutableTriangle
    mutable.positions = [cloneVec(rest.positions[0]), cloneVec(rest.positions[1]), cloneVec(rest.positions[2])]
    mutable.cornerNormals = [cloneVec(rest.cornerNormals[0]), cloneVec(rest.cornerNormals[1]), cloneVec(rest.cornerNormals[2])]
    mutable.geometricNormal = cloneVec(rest.geometricNormal)
  })
}

function geometryBoundingSphere(geometry: THREE.BufferGeometry): void {
  geometry.computeBoundingSphere()
}

const restDerivedByMesh = new WeakMap<Mesh, DerivedPartGeometry>()

function restDerivedForPart(part: PartRecord, document: ProjectDocument): DerivedPartGeometry {
  let derived = restDerivedByMesh.get(part.mesh)
  if (derived === undefined) {
    derived = derivePartGeometry(part, document.materials)
    restDerivedByMesh.set(part.mesh, derived)
  }
  return derived
}

export interface EvaluatedSkinSourcePositions {
  readonly local: ReadonlyMap<string, Vec3>
  readonly world: ReadonlyMap<string, Vec3>
  readonly boundsWorld: AxisAlignedBounds | null
  /** Sample fingerprint: palette + posed matrix + topology/weights identity. */
  readonly key: string
  readonly jointWorldPositions: readonly Vec3[]
}

/**
 * Standalone (uncached) evaluated source positions for consumers that do
 * not own a `DocumentScene` (outline overlay, edge overlay, spatial
 * helpers). Null for rigid parts and invalid binds. Local positions are
 * part-local deformed; applying the posed part world matrix yields world.
 */
export function evaluatedSkinSourcePositions(
  document: ProjectDocument,
  partId: string,
  poseOverrides?: PoseOverrideMap,
): EvaluatedSkinSourcePositions | null {
  const frame = sharedSkinEvaluationProvider.getFrame(document, partId, poseOverrides)
  if (frame === null) return null
  return {
    local: frame.sourceLocal,
    world: frame.sourceWorld,
    boundsWorld: frame.boundsWorld,
    key: frame.cacheKey ?? `${partId}|uncached`,
    jointWorldPositions: frame.jointWorldPositions,
  }
}

/**
 * Shared evaluated-frame/palette provider for consumers that do not own
 * a `DocumentScene` (edge overlay, outline/spatial helpers) and for
 * `DocumentScene` itself (constructed over the scene's cache). ONE
 * palette is memoised per (rig-rest fingerprint + palette order +
 * resolved pose signature) — never per part or per vertex — and frames
 * come from the bounded `SkinEvaluationCache` under the full
 * `skinEvaluationCacheKey` (bind/rig/document included), so a provider
 * and a scene sharing one cache instance hit each other's frames.
 */
export class SkinEvaluationProvider {
  private paletteMemo: { key: string; palette: SkinPalette } | null = null

  constructor(readonly cache: SkinEvaluationCache = new SkinEvaluationCache()) {}

  get stats(): SkinEvaluationStats { return this.cache.stats }

  private paletteKeyFor(bind: SkinBind, document: ProjectDocument, poseOverrides?: PoseOverrideMap): string {
    // Document-level rig fingerprint (no partId): palette depends on rig
    // pose + palette order only, so all parts/consumers of one rig/sample
    // share the memo entry.
    return [
      skinRigRestFingerprint(document),
      bind.palette.map((j) => j.bindingName).join(','),
      poseOverrideSignature(poseOverrides),
    ].join('|')
  }

  /**
   * Shared palette for a rig/sample: memoised on this provider, so a
   * scene `updateSkinnedParts` and an overlay `getFrame` for the same
   * sample compute the palette ONCE total (counted on the cache).
   */
  getSharedPalette(
    binds: readonly SkinBind[],
    document: ProjectDocument,
    poseOverrides?: PoseOverrideMap,
  ): SkinPalette | null {
    const first = binds[0]
    if (first === undefined) return null
    const paletteKey = this.paletteKeyFor(first, document, poseOverrides)
    if (this.paletteMemo?.key === paletteKey) return this.paletteMemo.palette
    const palette = evaluateSkinPaletteOnce(first, document, poseOverrides, {
      onPaletteComputed: () => this.cache.recordPaletteComputed(),
    })
    this.paletteMemo = { key: paletteKey, palette }
    return palette
  }

  getFrame(
    document: ProjectDocument,
    partId: string,
    poseOverrides?: PoseOverrideMap,
  ): EvaluatedSkinFrame | null {
    const part = document.parts.find((p) => p.id === partId)
    if (part === undefined) return null
    const { record, bind } = resolvePersistedSkinBind(document, partId)
    if (record === undefined || bind === null) return null
    const bindFingerprint = skinBindFingerprint(bind)
    const rigFingerprint = skinRigRestFingerprint(document, partId)
    const palette = this.getSharedPalette([bind], document, poseOverrides)!
    const { skinMatrices, jointWorldPositions } = skinMatricesForBind(
      bind, palette, document, poseOverrides,
      () => this.cache.recordPaletteComputed(),
    )
    const posed = createPartWorldMatrix(part, document, poseOverrides)
    const key = skinEvaluationCacheKey(
      part.id, part.mesh, record, palette, posed,
      bindFingerprint, rigFingerprint, skinDocumentKey(document), skinMatrices,
    )
    const derived = restDerivedForPart(part, document)
    const frame = this.cache.getOrCompute(key, () =>
      evaluateSkinnedPartFrame(document, part, derived, bind, skinMatrices, posed, jointWorldPositions),
    )
    if (frame.cacheKey === undefined) {
      ;(frame as { cacheKey?: string }).cacheKey = key
    }
    return frame
  }

  invalidatePart(partId: string): void { this.cache.invalidatePart(partId) }
  invalidate(): void { this.paletteMemo = null; this.cache.invalidate() }
  dispose(): void { this.paletteMemo = null; this.cache.dispose() }
}

/** Process-wide shared provider (edge overlay / standalone helpers). */
export const sharedSkinEvaluationProvider = new SkinEvaluationProvider()

/** Skin matrices for one bind against a shared palette (own palette on mismatch). */
export function skinMatricesForBind(
  bind: SkinBind,
  palette: SkinPalette,
  document: ProjectDocument,
  poseOverrides: PoseOverrideMap | undefined,
  onPaletteComputed?: () => void,
): { skinMatrices: THREE.Matrix4[]; jointWorldPositions: readonly Vec3[] } {
  if (paletteMatchesBind(palette, bind)) {
    return {
      skinMatrices: skinMatricesFromJointWorlds(bind, palette.jointWorlds),
      jointWorldPositions: palette.jointWorldPositions,
    }
  }
  const own = evaluateSkinPaletteOnce(bind, document, poseOverrides, { onPaletteComputed })
  return {
    skinMatrices: skinMatricesFromJointWorlds(bind, own.jointWorlds),
    jointWorldPositions: own.jointWorldPositions,
  }
}
