/**
 * S2: transient continuous-mesh skin bind + CPU palette evaluation.
 *
 * Pure/read-only: no document fields, no archive changes, no mutation.
 * Convention (detailed-design "Deformation and playback"):
 *   joint world J = G·T(c)            (G = group world, c = group pivot)
 *   mesh rest   M0 = part world at rest (same model coordinates as J0)
 *   inverseBind[j] = inverse(J0[j]) · M0          (baked ONCE)
 *   position(t) = Σ_j w_j · J[j,t] · inverseBind[j] · vertexLocal
 *   rest check  = M0 · vertexLocal
 * Evaluated positions are WORLD/model coordinates: a consumer must NOT
 * apply the part's own world matrix again (that would double-transform).
 * The outer entity/game transform applies once, outside this evaluator.
 *
 * Faceting: authored corner normals from meshGeometry derivation are
 * carried through the weighted palette (inverse-transpose per influence,
 * summed, renormalized), so flat faces stay flat under a rigid joint
 * transform and smooth faces stay smooth. A per-corner geometric face
 * normal is also emitted (recomputed from evaluated triangle positions,
 * identical for the three corners of a triangle) for diagnostics.
 *
 * Persistence/commit safety is S3: this module only validates a
 * caller-supplied transient weight table and evaluates it.
 *
 * Palette/caching contract (preview):
 *   - ONE palette (joint worlds + skin matrices) is resolved per
 *     rig/pose/time frame and reused across every vertex/corner of that
 *     frame — never rebuilt per vertex. `onPaletteComputed` hooks and
 *     `SkinFrameBufferCache.stats` instrument this (see tests).
 *   - `SkinFrameBufferCache` memoizes evaluated corner buffers keyed by
 *     document id (+ optional project generation) + partId + revision +
 *     arbitrary (incl. fractional) frame + clip-id/track signature +
 *     resolved pose-override signature + bind fingerprint (palette,
 *     rest joints, inverse binds, mesh rest) + topology signature
 *     (vertex ids/positions, face ids/vertex order/UV presence) +
 *     weights signature (bind rows). One shared cache across two clips,
 *     two explicit override poses, or two project generations therefore
 *     never reuses stale buffers (the pose signature is the *sampled*
 *     pose, so identical poses may safely share). Scrubbing back to the
 *     same frame hits the cache; a new revision/topology/weights/pose
 *     key misses, and `invalidate()` drops all entries. Derived
 *     geometry is recomputed only on a miss.
 *   - Arbitrary frames are continuous: clip sampling
 *     (`clipPoseOverrides`) interpolates fractional frames, so any
 *     scrub value recomputes a true pose — never a nearest/last frame.
 */
import * as THREE from 'three'
import type { PartRecord, ProjectDocument, Vec3 } from './document'
import { clipPoseOverrides } from './animationPose'
import { frameToSeconds, resolveClipFps } from './clipClock'
import { worldJointMatrix } from './skeletalRig'
import { isSkeletalSharedRig } from './sharedRig'
import {
  axisAlignedBounds,
  buildGroupLookup,
  createNodeWorldMatrix,
  type AxisAlignedBounds,
  type NodePoseOverride,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  derivePartGeometry,
  type DerivedFaceSpan,
  type DerivedMaterialInfo,
  type DerivedPartGeometry,
  type DerivedTriangle,
} from '../viewport/meshGeometry'

export const SKIN_MAX_INFLUENCES = 4
export const SKIN_WEIGHT_SUM_TOLERANCE = 1e-5
const SINGULAR_DET_EPS = 1e-12
const UNIT_SCALE_TOL = 1e-6

export interface SkinInfluenceInput {
  /** Registered rig binding name. Provide bindingName and/or jointIndex. */
  readonly bindingName?: string
  /** Palette index into the resolved joint order. */
  readonly jointIndex?: number
  readonly weight: number
}

export interface SkinVertexWeightRowInput {
  readonly vertexId: string
  readonly influences: readonly SkinInfluenceInput[]
}

export type SkinValidationCode =
  | 'missing-part' | 'missing-rig' | 'missing-joint-group'
  | 'duplicate-binding' | 'unsupported-joint-scale' | 'unsupported-part-scale'
  | 'singular-bind-matrix' | 'missing-row' | 'duplicate-row' | 'unknown-vertex'
  | 'empty-row' | 'too-many-influences' | 'duplicate-influence'
  | 'unknown-binding' | 'joint-index-out-of-range' | 'binding-index-mismatch'
  | 'non-finite-weight' | 'non-positive-weight' | 'weight-sum'

export interface SkinValidationError {
  readonly code: SkinValidationCode
  readonly partId: string
  readonly vertexId?: string
  readonly bindingName?: string
  readonly jointIndex?: number
  readonly message: string
}

export interface SkinInfluence {
  readonly jointIndex: number
  readonly bindingName: string
  readonly weight: number
}

export interface SkinPaletteJoint {
  readonly jointIndex: number
  readonly bindingName: string
  readonly groupId: string
  readonly parentBinding: string | null
}

export interface SkinBind {
  readonly partId: string
  readonly palette: readonly SkinPaletteJoint[]
  /** inverseBind[j] elements, column-major (THREE Matrix4 order). */
  readonly inverseBindMatrices: readonly (readonly number[])[]
  /** Rest joint world matrices J0, column-major, palette order. */
  readonly restJointMatrices: readonly (readonly number[])[]
  /** Mesh rest matrix M0, column-major. */
  readonly meshRestMatrix: readonly number[]
  /** Rows keyed by source vertex id, influences sorted by jointIndex. */
  readonly rowsByVertexId: ReadonlyMap<string, readonly SkinInfluence[]>
  readonly sourceVertexIds: readonly string[]
}

export type SkinBindResult =
  | { readonly ok: true; readonly bind: SkinBind; readonly errors: readonly [] }
  | { readonly ok: false; readonly bind: null; readonly errors: readonly SkinValidationError[] }

/** All source vertices rigidly bound (weight 1) to one joint: the preview's rigid assignment. */
export function makeRigidWeightRows(
  part: Pick<PartRecord, 'mesh'>,
  bindingName: string,
): SkinVertexWeightRowInput[] {
  return part.mesh.vertices.map((v) => ({
    vertexId: v.id,
    influences: [{ bindingName, weight: 1 }],
  }))
}

/**
 * Complete rows (one per source vertex, in part vertex order —
 * deterministic) giving `weightA` to `bindingA` and the remainder to
 * `bindingB`. When `vertexIds` restricts the blend, every OTHER vertex
 * gets a rigid row (weight 1) to `fallbackBindingName` (default
 * `bindingA`), so the result always validates as a complete table on
 * its own — no caller-supplied complement rows needed.
 */
export function makeTwoJointBlendRows(
  part: Pick<PartRecord, 'mesh'>,
  spec: {
    readonly bindingA: string
    readonly bindingB: string
    readonly weightA: number
    readonly vertexIds?: readonly string[]
    readonly fallbackBindingName?: string
  },
): SkinVertexWeightRowInput[] {
  if (!Number.isFinite(spec.weightA) || !(spec.weightA > 0) || !(spec.weightA < 1)) {
    throw new RangeError(`makeTwoJointBlendRows weightA must be in (0, 1), got ${spec.weightA}`)
  }
  const only = spec.vertexIds === undefined ? null : new Set(spec.vertexIds)
  const fallback = spec.fallbackBindingName ?? spec.bindingA
  return part.mesh.vertices.map((v) => (
    only !== null && !only.has(v.id)
      ? { vertexId: v.id, influences: [{ bindingName: fallback, weight: 1 }] }
      : {
          vertexId: v.id,
          influences: [
            { bindingName: spec.bindingA, weight: spec.weightA },
            { bindingName: spec.bindingB, weight: 1 - spec.weightA },
          ],
        }
  ))
}

function paletteFor(document: ProjectDocument): SkinPaletteJoint[] | null {
  const def = document.sharedRig
  if (def === undefined || def.controls.length === 0) return null
  const byBinding = new Map(def.controls.map((c) => [c.bindingName, c] as const))
  const names = isSkeletalSharedRig(def)
    ? def.skeletal!.joints.map((j) => j.bindingName)
    : def.controls.map((c) => c.bindingName)
  const parentByBinding = new Map<string, string | null>()
  if (isSkeletalSharedRig(def)) {
    for (const j of def.skeletal!.joints) parentByBinding.set(j.bindingName, j.parentBinding)
  }
  const bindingByGroup = new Map(def.controls.map((c) => [c.groupId, c.bindingName] as const))
  const palette: SkinPaletteJoint[] = []
  for (const name of names) {
    const control = byBinding.get(name)
    if (control === undefined) return null
    const parentBinding = parentByBinding.has(name)
      ? (parentByBinding.get(name) ?? null)
      : control.parentGroupId === null
        ? null
        : (bindingByGroup.get(control.parentGroupId) ?? null)
    palette.push({ jointIndex: palette.length, bindingName: name, groupId: control.groupId, parentBinding })
  }
  return palette
}

/** Resolved palette order (binding names → group ids) for a document, or null without a rig. */
export function skinPaletteFor(document: ProjectDocument): readonly SkinPaletteJoint[] | null {
  return paletteFor(document)
}

function err(
  errors: SkinValidationError[], code: SkinValidationCode, partId: string,
  message: string, extra?: Partial<SkinValidationError>,
): void {
  errors.push({ code, partId, message, ...extra })
}

/**
 * Validate a transient weight table atomically: one row per source vertex,
 * 1..4 distinct registered bindings per row, finite positive weights
 * summing to 1 within 1e-5. Every error names part/vertex/joint.
 */
export function validateSkinBindTable(
  document: ProjectDocument,
  partId: string,
  rows: readonly SkinVertexWeightRowInput[],
  palette: readonly SkinPaletteJoint[],
): SkinValidationError[] {
  const errors: SkinValidationError[] = []
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) {
    err(errors, 'missing-part', partId, `Skin bind references unknown part "${partId}"`)
    return errors
  }
  const vertexIds = new Set(part.mesh.vertices.map((v) => v.id))
  const byBinding = new Map(palette.map((j) => [j.bindingName, j.jointIndex] as const))
  const seenRows = new Set<string>()
  for (const row of rows) {
    if (seenRows.has(row.vertexId)) {
      err(errors, 'duplicate-row', partId, `Part "${partId}" vertex "${row.vertexId}" has duplicate weight rows`, { vertexId: row.vertexId })
    }
    seenRows.add(row.vertexId)
    if (!vertexIds.has(row.vertexId)) {
      err(errors, 'unknown-vertex', partId, `Part "${partId}" weight row references unknown source vertex "${row.vertexId}"`, { vertexId: row.vertexId })
      continue
    }
    if (row.influences.length === 0) {
      err(errors, 'empty-row', partId, `Part "${partId}" vertex "${row.vertexId}" has no influences (never auto-bind to root)`, { vertexId: row.vertexId })
      continue
    }
    if (row.influences.length > SKIN_MAX_INFLUENCES) {
      err(errors, 'too-many-influences', partId, `Part "${partId}" vertex "${row.vertexId}" has ${row.influences.length} influences; max is ${SKIN_MAX_INFLUENCES}`, { vertexId: row.vertexId })
    }
    const seenJoints = new Set<number>()
    let sum = 0
    let sumValid = true
    for (const influence of row.influences) {
      let jointIndex: number | undefined
      if (influence.jointIndex !== undefined) {
        if (!Number.isSafeInteger(influence.jointIndex) || influence.jointIndex < 0 || influence.jointIndex >= palette.length) {
          err(errors, 'joint-index-out-of-range', partId,
            `Part "${partId}" vertex "${row.vertexId}" references joint index ${influence.jointIndex} outside palette 0-${palette.length - 1}`,
            { vertexId: row.vertexId, jointIndex: influence.jointIndex })
          sumValid = false
        } else jointIndex = influence.jointIndex
      }
      if (influence.bindingName !== undefined) {
        const byName = byBinding.get(influence.bindingName)
        if (byName === undefined) {
          err(errors, 'unknown-binding', partId,
            `Part "${partId}" vertex "${row.vertexId}" references unregistered binding "${influence.bindingName}"`,
            { vertexId: row.vertexId, bindingName: influence.bindingName })
          sumValid = false
        } else if (jointIndex !== undefined && jointIndex !== byName) {
          err(errors, 'binding-index-mismatch', partId,
            `Part "${partId}" vertex "${row.vertexId}" binding "${influence.bindingName}" is palette ${byName} but jointIndex says ${jointIndex}`,
            { vertexId: row.vertexId, bindingName: influence.bindingName, jointIndex })
          sumValid = false
        } else jointIndex = byName
      }
      if (influence.bindingName === undefined && influence.jointIndex === undefined) {
        err(errors, 'unknown-binding', partId, `Part "${partId}" vertex "${row.vertexId}" influence names neither binding nor jointIndex`, { vertexId: row.vertexId })
        sumValid = false
      }
      if (jointIndex !== undefined) {
        if (seenJoints.has(jointIndex)) {
          err(errors, 'duplicate-influence', partId,
            `Part "${partId}" vertex "${row.vertexId}" duplicates joint "${palette[jointIndex]?.bindingName}" (#${jointIndex})`,
            { vertexId: row.vertexId, bindingName: palette[jointIndex]?.bindingName, jointIndex })
        }
        seenJoints.add(jointIndex)
      }
      const w = influence.weight
      if (!Number.isFinite(w)) {
        err(errors, 'non-finite-weight', partId, `Part "${partId}" vertex "${row.vertexId}" joint "${influence.bindingName ?? jointIndex}" has non-finite weight ${w}`,
          { vertexId: row.vertexId, bindingName: influence.bindingName, jointIndex })
        sumValid = false
      } else if (!(w > 0)) {
        err(errors, 'non-positive-weight', partId, `Part "${partId}" vertex "${row.vertexId}" joint "${influence.bindingName ?? jointIndex}" has non-positive weight ${w}`,
          { vertexId: row.vertexId, bindingName: influence.bindingName, jointIndex })
        sumValid = false
      } else sum += w
    }
    if (sumValid && Math.abs(sum - 1) > SKIN_WEIGHT_SUM_TOLERANCE) {
      err(errors, 'weight-sum', partId, `Part "${partId}" vertex "${row.vertexId}" weights sum to ${sum}, not 1 within ${SKIN_WEIGHT_SUM_TOLERANCE}`, { vertexId: row.vertexId })
    }
  }
  for (const vertex of part.mesh.vertices) {
    if (!seenRows.has(vertex.id)) {
      err(errors, 'missing-row', partId, `Part "${partId}" source vertex "${vertex.id}" has no weight row`, { vertexId: vertex.id })
    }
  }
  return errors
}

/**
 * Bake inverse binds for one part. Rejects atomically (bind=null) on any
 * table/rig/scale/singularity error — never returns a partial bind.
 */
export function createSkinBind(
  document: ProjectDocument,
  partId: string,
  rows: readonly SkinVertexWeightRowInput[],
): SkinBindResult {
  const errors: SkinValidationError[] = []
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) {
    err(errors, 'missing-part', partId, `Skin bind references unknown part "${partId}"`)
    return { ok: false, bind: null, errors }
  }
  const palette = paletteFor(document)
  if (palette === null || palette.length === 0) {
    err(errors, 'missing-rig', partId, `Part "${partId}" cannot bind: document declares no shared rig with joints`)
    return { ok: false, bind: null, errors }
  }
  const groupsById = buildGroupLookup(document)
  const bindingSeen = new Set<string>()
  for (const joint of palette) {
    if (bindingSeen.has(joint.bindingName)) {
      err(errors, 'duplicate-binding', partId, `Rig binding "${joint.bindingName}" appears more than once in palette`, { bindingName: joint.bindingName, jointIndex: joint.jointIndex })
    }
    bindingSeen.add(joint.bindingName)
    const group = groupsById.get(joint.groupId)
    if (group === undefined) {
      err(errors, 'missing-joint-group', partId, `Joint "${joint.bindingName}" group "${joint.groupId}" is missing from the document`, { bindingName: joint.bindingName, jointIndex: joint.jointIndex })
      continue
    }
    const s = group.scale
    if (![s.x, s.y, s.z].every((v) => Number.isFinite(v) && Math.abs(v - 1) <= UNIT_SCALE_TOL)) {
      err(errors, 'unsupported-joint-scale', partId, `Joint "${joint.bindingName}" (${group.id}) rest scale (${s.x}, ${s.y}, ${s.z}) is not unit; skeletal joints require unit scale`,
        { bindingName: joint.bindingName, jointIndex: joint.jointIndex })
    }
  }
  const ps = part.scale
  if (![ps.x, ps.y, ps.z].every((v) => Number.isFinite(v) && v > 0)) {
    err(errors, 'unsupported-part-scale', partId, `Part "${partId}" scale (${ps.x}, ${ps.y}, ${ps.z}) must be finite and positive through the bind transform`)
  }
  errors.push(...validateSkinBindTable(document, partId, rows, palette))
  if (errors.length > 0) return { ok: false, bind: null, errors }

  const restJointMatrices: number[][] = []
  const inverseBindMatrices: number[][] = []
  const meshRest = createNodeWorldMatrix(part, document, undefined, groupsById)
  if (Math.abs(meshRest.determinant()) <= SINGULAR_DET_EPS) {
    err(errors, 'singular-bind-matrix', partId, `Part "${partId}" mesh rest matrix is singular`)
  }
  for (const joint of palette) {
    const j0 = worldJointMatrix(document, joint.groupId, undefined, groupsById)
    if (j0 === null) {
      err(errors, 'missing-joint-group', partId, `Joint "${joint.bindingName}" group "${joint.groupId}" is missing`, { bindingName: joint.bindingName, jointIndex: joint.jointIndex })
      continue
    }
    if (Math.abs(j0.determinant()) <= SINGULAR_DET_EPS) {
      err(errors, 'singular-bind-matrix', partId, `Joint "${joint.bindingName}" rest joint matrix is singular`, { bindingName: joint.bindingName, jointIndex: joint.jointIndex })
    }
    restJointMatrices.push(Array.from(j0.elements))
    inverseBindMatrices.push(Array.from(j0.clone().invert().multiply(meshRest).elements))
  }
  if (errors.length > 0) return { ok: false, bind: null, errors }

  const byBinding = new Map(palette.map((j) => [j.bindingName, j.jointIndex] as const))
  const rowsByVertexId = new Map<string, SkinInfluence[]>()
  for (const row of rows) {
    const influences: SkinInfluence[] = row.influences.map((inf) => {
      const jointIndex = inf.jointIndex ?? byBinding.get(inf.bindingName!)!
      return { jointIndex, bindingName: palette[jointIndex]!.bindingName, weight: inf.weight }
    }).sort((a, b) => a.jointIndex - b.jointIndex)
    rowsByVertexId.set(row.vertexId, influences)
  }
  return {
    ok: true, errors: [],
    bind: {
      partId, palette, inverseBindMatrices, restJointMatrices,
      meshRestMatrix: Array.from(meshRest.elements),
      rowsByVertexId,
      sourceVertexIds: part.mesh.vertices.map((v) => v.id),
    },
  }
}

function toV(v: Vec3): THREE.Vector3 { return new THREE.Vector3(v.x, v.y, v.z) }
function toVec3(v: THREE.Vector3): Vec3 { return { x: v.x, y: v.y, z: v.z } }

/** Skin matrices S[j] = J[j] · inverseBind[j] for explicit world joint matrices. */
export function skinMatricesFromJointWorlds(
  bind: SkinBind,
  jointWorlds: readonly THREE.Matrix4[],
): THREE.Matrix4[] {
  return bind.inverseBindMatrices.map((ib, j) => {
    const world = jointWorlds[j]
    if (world === undefined) throw new Error(`Missing joint world matrix for palette joint ${j} ("${bind.palette[j]?.bindingName}")`)
    return world.clone().multiply(new THREE.Matrix4().fromArray([...ib]))
  })
}

/** Joint world matrices J[j] at a pose (rest when overrides omitted). */
export function jointWorldMatrices(
  bind: SkinBind,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4[] {
  const groupsById = buildGroupLookup(document)
  return bind.palette.map((joint) => {
    const m = worldJointMatrix(document, joint.groupId, poseOverrides, groupsById)
    if (m === null) throw new Error(`Joint "${joint.bindingName}" group "${joint.groupId}" is missing`)
    return m
  })
}

/** Evaluate one source vertex (local) under explicit skin matrices → world. */
export function evaluateSkinPointWithMatrices(
  influences: readonly SkinInfluence[],
  local: Vec3,
  skinMatrices: readonly THREE.Matrix4[],
): Vec3 {
  const v = toV(local)
  const out = new THREE.Vector3()
  const tmp = new THREE.Vector3()
  for (const inf of influences) {
    const m = skinMatrices[inf.jointIndex]
    if (m === undefined) throw new Error(`Missing skin matrix for joint ${inf.jointIndex}`)
    tmp.copy(v).applyMatrix4(m)
    out.addScaledVector(tmp, inf.weight)
  }
  return toVec3(out)
}

/** Evaluate one source vertex by id at a pose; rest when overrides omitted. */
export function evaluateSkinVertex(
  bind: SkinBind,
  document: ProjectDocument,
  vertexId: string,
  poseOverrides?: PoseOverrideMap,
): Vec3 {
  const part = document.parts.find((p) => p.id === bind.partId)
  const vertex = part?.mesh.vertices.find((v) => v.id === vertexId)
  const row = bind.rowsByVertexId.get(vertexId)
  if (part === undefined || vertex === undefined || row === undefined) {
    throw new Error(`Cannot evaluate unknown bound vertex "${vertexId}" on part "${bind.partId}"`)
  }
  return evaluateSkinPointWithMatrices(row, vertex.position, skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, document, poseOverrides)))
}

/** Evaluate an explicit local point with an explicit row (test points/samples). */
export function evaluateSkinPoint(
  bind: SkinBind,
  document: ProjectDocument,
  local: Vec3,
  influences: readonly SkinInfluence[],
  poseOverrides?: PoseOverrideMap,
): Vec3 {
  return evaluateSkinPointWithMatrices(influences, local, skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, document, poseOverrides)))
}

/** Rest world position of a local point: M0 · local (the rest check). */
export function restWorldPoint(bind: SkinBind, local: Vec3): Vec3 {
  return toVec3(toV(local).applyMatrix4(new THREE.Matrix4().fromArray([...bind.meshRestMatrix])))
}

function transformNormal(localNormal: Vec3, influences: readonly SkinInfluence[], skinMatrices: readonly THREE.Matrix4[]): Vec3 {
  const n = toV(localNormal)
  const out = new THREE.Vector3()
  const tmp = new THREE.Vector3()
  for (const inf of influences) {
    const m = skinMatrices[inf.jointIndex]
    if (m === undefined) continue
    tmp.copy(n).applyMatrix3(new THREE.Matrix3().getNormalMatrix(m))
    out.addScaledVector(tmp, inf.weight)
  }
  const len = out.length()
  if (!(len > 1e-12) || !Number.isFinite(len)) return toVec3(n)
  out.divideScalar(len)
  return toVec3(out)
}

export interface SkinCornerRecord {
  readonly sourceVertexId: string
  readonly faceId: string
  readonly cornerIndex: number
  readonly triangleIndex: number
  readonly faceTriangleIndex: number
}

export interface SkinCornerBuffers {
  readonly partId: string
  /** Deduped emitted vertices, WORLD positions (do not re-apply part world). */
  readonly positions: Float32Array
  /** Transformed authored corner normals, per emitted vertex, normalized. */
  readonly normals: Float32Array
  /** Three.js lower-left UVs per emitted vertex (copied from derivation). */
  readonly uvs: Float32Array
  /** Palette joint indices per emitted vertex, zero-padded (valid joint 0). */
  readonly jointIndices: Uint16Array
  readonly weights: Float32Array
  /** Triangle indices into emitted vertices; winding preserved. */
  readonly indices: Uint32Array
  /** Per-corner geometric face normals (non-indexed, 3 per triangle). */
  readonly faceNormals: Float32Array
  readonly vertexCount: number
  readonly triangleCount: number
  /** Provenance per emitted vertex (first corner that produced it). */
  readonly vertices: readonly SkinCornerRecord[]
  /** Per-triangle provenance, parallel to `indices` triples. */
  readonly triangles: readonly DerivedTriangle[]
  readonly faceSpans: readonly DerivedFaceSpan[]
  readonly materials: readonly DerivedMaterialInfo[]
  /** Evaluated world position per source vertex id. */
  readonly sourcePositions: ReadonlyMap<string, Vec3>
}

const q = (n: number): string => String(Math.round(n * 1e6))

/**
 * Map derived triangle corners to source-vertex weight rows and evaluate.
 * Corner → face (by faceId) → face.vertexIds[cornerIndex] → row.
 * Dedup key includes source id, joint indices+weights, normal and UV, so
 * UV-seam twins and split-normal corners stay distinct emitted vertices
 * while evaluating to identical positions (same row + same local point).
 */

export interface SkinPaletteHooks {
  /** Called exactly once per palette resolution (i.e. once per frame). */
  readonly onPaletteComputed?: (info: { readonly paletteSize: number }) => void
}

export interface SkinPalette {
  readonly jointWorlds: THREE.Matrix4[]
  readonly skinMatrices: THREE.Matrix4[]
  readonly jointWorldPositions: Vec3[]
  /** Palette binding names in joint order (S4 shared-palette matching). */
  readonly bindingNames?: readonly string[]
}

/**
 * Resolve the palette ONCE for a pose/frame. All vertices/corners of a
 * frame share this result; callers must not rebuild it per vertex.
 */
export function evaluateSkinPaletteOnce(
  bind: SkinBind,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  hooks?: SkinPaletteHooks,
): SkinPalette {
  const jointWorlds = jointWorldMatrices(bind, document, poseOverrides)
  const skinMatrices = skinMatricesFromJointWorlds(bind, jointWorlds)
  hooks?.onPaletteComputed?.({ paletteSize: bind.palette.length })
  return {
    jointWorlds,
    skinMatrices,
    jointWorldPositions: jointWorlds.map((m) => ({ x: m.elements[12]!, y: m.elements[13]!, z: m.elements[14]! })),
    bindingNames: bind.palette.map((j) => j.bindingName),
  }
}

/** Full corner evaluation against a document (uses meshGeometry derivation). */
export function evaluateSkinCorners(
  bind: SkinBind,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
  derivedInput?: DerivedPartGeometry,
): SkinCornerBuffers {
  const palette = evaluateSkinPaletteOnce(bind, document, poseOverrides)
  return evaluateSkinCornersWithMatrices(bind, document, palette.skinMatrices, derivedInput)
}

/**
 * Corner evaluation reusing an already-resolved palette's skin matrices
 * (positions are world coordinates; do not re-apply the part world).
 */
export function evaluateSkinCornersWithMatrices(
  bind: SkinBind,
  document: ProjectDocument,
  skinMatrices: readonly THREE.Matrix4[],
  derivedInput?: DerivedPartGeometry,
): SkinCornerBuffers {
  const part = document.parts.find((p) => p.id === bind.partId)
  if (part === undefined) throw new Error(`Unknown part "${bind.partId}"`)
  const derived = derivedInput ?? derivePartGeometry(part, document.materials)
  const faceById = new Map(part.mesh.faces.map((f) => [f.id, f] as const))
  const localById = new Map(part.mesh.vertices.map((v) => [v.id, v.position] as const))
  const uvAttr = derived.geometry.getAttribute('uv') as THREE.BufferAttribute | undefined

  const sourcePositions = new Map<string, Vec3>()
  for (const [vertexId, row] of bind.rowsByVertexId) {
    const local = localById.get(vertexId)
    if (local !== undefined) sourcePositions.set(vertexId, evaluateSkinPointWithMatrices(row, local, skinMatrices))
  }

  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  const jointIndices: number[] = []
  const weights: number[] = []
  const indices: number[] = []
  const faceNormals: number[] = []
  const vertices: SkinCornerRecord[] = []
  const dedup = new Map<string, number>()

  const emit = (key: string, record: SkinCornerRecord, world: Vec3, normal: Vec3, uv: readonly [number, number], row: readonly SkinInfluence[]): number => {
    const hit = dedup.get(key)
    if (hit !== undefined) return hit
    const index = vertices.length
    dedup.set(key, index)
    vertices.push(record)
    positions.push(world.x, world.y, world.z)
    normals.push(normal.x, normal.y, normal.z)
    uvs.push(uv[0], uv[1])
    for (let slot = 0; slot < SKIN_MAX_INFLUENCES; slot += 1) {
      const inf = row[slot]
      jointIndices.push(inf === undefined ? 0 : inf.jointIndex)
      weights.push(inf === undefined ? 0 : inf.weight)
    }
    return index
  }

  let cornerOrdinal = 0
  for (const triangle of derived.triangles) {
    const face = faceById.get(triangle.faceId)
    if (face === undefined) throw new Error(`Derived triangle references unknown face "${triangle.faceId}" on part "${bind.partId}"`)
    const worldCorners: Vec3[] = []
    const emitted: number[] = []
    for (let c = 0; c < 3; c += 1) {
      const cornerIndex = triangle.cornerIndices[c]!
      const sourceVertexId = face.vertexIds[cornerIndex]
      if (sourceVertexId === undefined) throw new Error(`Face "${face.id}" corner ${cornerIndex} has no source vertex on part "${bind.partId}"`)
      const row = bind.rowsByVertexId.get(sourceVertexId)
      const local = localById.get(sourceVertexId)
      if (row === undefined || local === undefined) throw new Error(`Part "${bind.partId}" vertex "${sourceVertexId}" has no skin row`)
      const world = evaluateSkinPointWithMatrices(row, local, skinMatrices)
      worldCorners.push(world)
      const cornerNormal = triangle.cornerNormals[c]!
      const normal = transformNormal(cornerNormal, row, skinMatrices)
      const uv: readonly [number, number] = uvAttr === undefined
        ? [0, 0]
        : [uvAttr.getX(cornerOrdinal), uvAttr.getY(cornerOrdinal)]
      cornerOrdinal += 1
      const key = [
        sourceVertexId, q(uv[0]), q(uv[1]), q(normal.x), q(normal.y), q(normal.z),
        row.map((r) => `${r.jointIndex}:${q(r.weight)}`).join(','),
      ].join('|')
      emitted.push(emit(key, {
        sourceVertexId, faceId: face.id, cornerIndex,
        triangleIndex: triangle.triangleIndex, faceTriangleIndex: triangle.faceTriangleIndex,
      }, world, normal, uv, row))
    }
    indices.push(emitted[0]!, emitted[1]!, emitted[2]!)
    const fn = polygonNormalOf(worldCorners)
    for (let c = 0; c < 3; c += 1) faceNormals.push(fn.x, fn.y, fn.z)
  }

  return {
    partId: bind.partId,
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    jointIndices: new Uint16Array(jointIndices),
    weights: new Float32Array(weights),
    indices: new Uint32Array(indices),
    faceNormals: new Float32Array(faceNormals),
    vertexCount: vertices.length,
    triangleCount: derived.triangles.length,
    vertices,
    triangles: derived.triangles,
    faceSpans: derived.faceSpans,
    materials: derived.materials,
    sourcePositions,
  }
}

function polygonNormalOf(points: readonly Vec3[]): Vec3 {
  const a = toV(points[0]!), b = toV(points[1]!), c = toV(points[2]!)
  const ab = b.clone().sub(a)
  const ac = c.clone().sub(a)
  const n = new THREE.Vector3().crossVectors(ab, ac)
  const len = n.length()
  if (!(len > 1e-12)) return { x: 0, y: 1, z: 0 }
  n.divideScalar(len)
  return toVec3(n)
}

export interface SkinSamplePoint {
  readonly vertexId: string
  readonly local: Vec3
  readonly world: Vec3
}

export interface SkinPreviewFrame {
  readonly frame: number | null
  readonly seconds: number | null
  readonly label: string
  readonly bounds: AxisAlignedBounds | null
  readonly samples: readonly SkinSamplePoint[]
  readonly jointWorldPositions: readonly Vec3[]
  /** Continuous evaluated mesh buffers at this frame (when available). */
  readonly buffers?: SkinCornerBuffers
}

export interface SkinFrameCacheStats {
  readonly entries: number
  readonly hits: number
  readonly misses: number
  readonly paletteComputations: number
}

/**
 * Memoizes evaluated corner buffers per (part, revision, frame,
 * topology, weights). Palette is resolved once per miss/frame and
 * reused for all vertices/corners. `invalidate()` drops everything;
 * a changed revision/topology/weights simply keys differently.
 */
export class SkinFrameBufferCache {
  private readonly map = new Map<string, SkinCornerBuffers>()
  private hits = 0
  private misses = 0
  private paletteComputations = 0

  get size(): number { return this.map.size }
  get stats(): SkinFrameCacheStats {
    return { entries: this.map.size, hits: this.hits, misses: this.misses, paletteComputations: this.paletteComputations }
  }

  recordPaletteComputed(): void { this.paletteComputations += 1 }

  getOrCompute(key: string, compute: () => SkinCornerBuffers): SkinCornerBuffers {
    const hit = this.map.get(key)
    if (hit !== undefined) { this.hits += 1; return hit }
    this.misses += 1
    const value = compute()
    this.map.set(key, value)
    return value
  }

  invalidate(): void { this.map.clear() }
}

/**
 * Pose/document context for `skinFrameCacheKey`. `poseOverrides` is the
 * RESOLVED override map for the frame being evaluated (clip-sampled or
 * explicit), so two clips/poses sampling differently key differently
 * even at identical frame+revision, while identical sampled poses may
 * safely share. `projectGeneration` distinguishes a replaced project
 * whose document id/revision collide; `documentId` defaults to
 * `document.id`.
 */
export interface SkinFrameCacheContext {
  readonly clipId?: string | null
  readonly poseOverrides?: PoseOverrideMap
  readonly documentId?: string
  readonly projectGeneration?: number | string
}

const vecSig = (v: Vec3): string => `${q(v.x)},${q(v.y)},${q(v.z)}`

/** Deterministic signature of a resolved pose-override map ('' when none). */
export function poseOverrideSignature(overrides: PoseOverrideMap | undefined | null): string {
  if (overrides === undefined || overrides === null) return ''
  // `forEach` rather than iterator spread: robust for Map-like override
  // maps whose iterator is not iterable in this realm (observed in tests).
  const list: [string, NodePoseOverride][] = []
  const maybeMap = overrides as PoseOverrideMap & { forEach?: unknown }
  if (typeof maybeMap.forEach === 'function') {
    maybeMap.forEach((value, key) => { list.push([key, value]) })
  } else {
    for (const [k, v] of Object.entries(overrides as unknown as Record<string, NodePoseOverride>)) list.push([k, v])
  }
  if (list.length === 0) return ''
  return list
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([nodeId, o]) =>
      `${nodeId}@${vecSig(o.position)}|${q(o.rotation.x)},${q(o.rotation.y)},${q(o.rotation.z)},${q(o.rotation.w)}|${o.scale === undefined ? '-' : vecSig(o.scale)}`)
    .join(';')
}

function clipContentSignature(document: ProjectDocument, clipId: string): string {
  const clip = [...document.clips, ...(document.sharedRig?.libraryClips ?? [])].find((c) => c.id === clipId)
  if (clip === undefined) return `missing:${clipId}`
  const tracks = clip.tracks.map((t) =>
    `${t.nodeId}=[${t.keys.map((k) =>
      `${k.frame}:${vecSig(k.position)}|${q(k.rotation.x)},${q(k.rotation.y)},${q(k.rotation.z)},${q(k.rotation.w)}|${k.scale === undefined ? '-' : vecSig(k.scale)}`).join(',')}]`).join(';')
  return `${clip.id}@${clip.endFrame}:${tracks}`
}

/**
 * Deterministic cache key: document/generation + part + revision +
 * frame + clip content + resolved-pose signature + bind fingerprint
 * (palette, rest joints, inverse binds, mesh rest) + topology +
 * weights. A bare 4-arg call (no context) keys the pose as
 * `pose:unspecified`; plan evaluation always passes resolved context.
 */
export function skinFrameCacheKey(
  bind: SkinBind,
  document: ProjectDocument,
  revision: number | string | undefined,
  frame: number | null,
  context: SkinFrameCacheContext = {},
): string {
  const part = document.parts.find((p) => p.id === bind.partId)
  const topology = part === undefined ? bind.partId : [
    part.mesh.vertices.map((v) => `${v.id}@${q(v.position.x)},${q(v.position.y)},${q(v.position.z)}`).join(';'),
    part.mesh.faces.map((f) => `${f.id}:${f.vertexIds.join(',')}:${f.uvs === null ? '-' : f.uvs.length}`).join(';'),
  ].join('|')
  const weights = bind.sourceVertexIds
    .map((id) => `${id}=${(bind.rowsByVertexId.get(id) ?? []).map((r) => `${r.jointIndex}:${q(r.weight)}`).join(',')}`)
    .join(';')
  const bindFingerprint = [
    bind.palette.map((j) => `${j.jointIndex}:${j.bindingName}:${j.groupId}:${j.parentBinding ?? '-'}`).join(','),
    bind.restJointMatrices.map((m) => m.map(q).join(',')).join(';'),
    bind.inverseBindMatrices.map((m) => m.map(q).join(',')).join(';'),
    bind.meshRestMatrix.map(q).join(','),
  ].join('|')
  const clipPart = context.clipId === undefined || context.clipId === null
    ? 'clip:none'
    : `clip:${clipContentSignature(document, context.clipId)}`
  const posePart = context.poseOverrides !== undefined
    ? `pose:${poseOverrideSignature(context.poseOverrides)}`
    : 'pose:unspecified'
  return [
    context.documentId ?? document.id,
    context.projectGeneration ?? '',
    bind.partId,
    revision ?? 'rest-bind',
    frame ?? 'rest',
    clipPart,
    posePart,
    bindFingerprint,
    topology,
    weights,
  ].join('::')
}

export interface SkinPreviewPlan {
  readonly ok: boolean
  readonly partId: string
  readonly bindingNames: readonly string[]
  readonly errors: readonly SkinValidationError[]
  readonly warnings: readonly string[]
  readonly clipId: string | null
  readonly frames: readonly SkinPreviewFrame[]
  readonly bind: SkinBind | null
  /** Always false: this plan never mutates the document (S3 owns commit). */
  readonly mutatesDocument: false
  /** Clip end frame for a continuous scrub range, when a clip is bound. */
  readonly endFrame: number | null
  /**
   * Continuous evaluation at ANY frame (incl. fractional): recomputes
   * the true clip pose at that time (palette once, buffers cached).
   * Null = rest pose. Absent on failed plans.
   */
  readonly evaluateAtFrame?: (frame: number | null, poseOverrides?: PoseOverrideMap) => SkinPreviewFrame
  readonly cache?: SkinFrameBufferCache
}

export interface SkinPreviewOptions {
  readonly clipId?: string
  /** Frames to sample eagerly; defaults to [0, clip.endFrame], or [rest] without a clip. */
  readonly frames?: readonly (number | null)[]
  readonly sampleVertexIds?: readonly string[]
  readonly poseOverrides?: PoseOverrideMap
  /** Cache key component; bump/invalidate when the document revision changes. */
  readonly revision?: number | string
  /**
   * Project/document generation for the shared-cache key: pass the host
   * project generation so a replaced project (same revision counter)
   * never reuses the previous project's buffers. Defaults to
   * `document.id` (see `SkinFrameCacheContext.documentId`).
   */
  readonly projectGeneration?: number | string
  /** Override document identity component of the cache key (default `document.id`). */
  readonly documentId?: string
  readonly cache?: SkinFrameBufferCache
  readonly onPaletteComputed?: SkinPaletteHooks['onPaletteComputed']
}

/** Transient read-only preview plan: rest + sampled bent frames, bounds, samples. */
export function createSkinPreviewPlan(
  document: ProjectDocument,
  partId: string,
  rows: readonly SkinVertexWeightRowInput[],
  options: SkinPreviewOptions = {},
): SkinPreviewPlan {
  const warnings: string[] = [
    'Transient S2 preview only: evaluated positions are world coordinates; do not re-apply the part world matrix. Commit/persistence is S3.',
  ]
  const clip = options.clipId === undefined
    ? undefined
    : [...document.clips, ...(document.sharedRig?.libraryClips ?? [])].find((c) => c.id === options.clipId)
  if (options.clipId !== undefined && clip === undefined) {
    return {
      ok: false, partId, bindingNames: [], clipId: options.clipId, frames: [], bind: null, mutatesDocument: false, endFrame: null,
      errors: [{ code: 'missing-part', partId, message: `Preview clip "${options.clipId}" not found` }],
      warnings,
    }
  }
  const result = createSkinBind(document, partId, rows)
  if (!result.ok) {
    return { ok: false, partId, bindingNames: skinPaletteFor(document)?.map((j) => j.bindingName) ?? [], errors: result.errors, warnings, clipId: clip?.id ?? null, frames: [], bind: null, mutatesDocument: false, endFrame: clip?.endFrame ?? null }
  }
  const bind = result.bind
  const part = document.parts.find((p) => p.id === partId)!
  const localById = new Map(part.mesh.vertices.map((v) => [v.id, v.position] as const))
  const sampleIds = options.sampleVertexIds ?? bind.sourceVertexIds
  const cache = options.cache ?? new SkinFrameBufferCache()
  // Derived geometry depends only on topology/materials: derive once.
  const derived = derivePartGeometry(part, document.materials)
  const jointByKey = new Map<string, readonly Vec3[]>()

  const evaluateAtFrame = (frame: number | null, callPoseOverrides?: PoseOverrideMap): SkinPreviewFrame => {
    if (frame !== null && !Number.isFinite(frame)) throw new Error(`Preview frame must be finite, got ${frame}`)
    // Guard: `frameList.map(evaluateAtFrame)`-style callers pass a numeric
    // index as arg 2; only a Map-like override map is a real per-call pose.
    const perCall = callPoseOverrides !== undefined && typeof (callPoseOverrides as { get?: unknown }).get === 'function'
      ? callPoseOverrides
      : undefined
    let overrides = perCall ?? options.poseOverrides
    if (overrides === undefined && clip !== undefined && frame !== null) {
      overrides = clipPoseOverrides(document, clip, frame) // fractional-safe
    }
    // Key on the RESOLVED pose (+ clip content, document id/generation,
    // bind fingerprint): a shared cache across clips/override poses/
    // project generations can never serve the previous pose's buffers.
    const key = skinFrameCacheKey(bind, document, options.revision, frame, {
      clipId: clip?.id ?? null,
      poseOverrides: overrides,
      documentId: options.documentId,
      projectGeneration: options.projectGeneration,
    })
    // Palette resolved once per miss; samples/bounds/joints reuse it.
    let framePalette: SkinPalette | undefined
    const buffers = cache.getOrCompute(key, () => {
      framePalette = evaluateSkinPaletteOnce(bind, document, overrides, {
        onPaletteComputed: (info) => { cache.recordPaletteComputed(); options.onPaletteComputed?.(info) },
      })
      jointByKey.set(key, framePalette.jointWorldPositions)
      return evaluateSkinCornersWithMatrices(bind, document, framePalette.skinMatrices, derived)
    })
    let jointWorldPositions = jointByKey.get(key)
    if (jointWorldPositions === undefined) {
      // Buffer came from a shared/external cache: resolve joints once
      // for this plan instance and memoize alongside the buffer key.
      jointWorldPositions = evaluateSkinPaletteOnce(bind, document, overrides).jointWorldPositions
      jointByKey.set(key, jointWorldPositions)
    }
    const samples: SkinSamplePoint[] = []
    for (const vertexId of sampleIds) {
      const local = localById.get(vertexId)
      const world = buffers.sourcePositions.get(vertexId)
      if (local !== undefined && world !== undefined) samples.push({ vertexId, local: { ...local }, world })
    }
    const allWorld = bind.sourceVertexIds
      .map((id) => buffers.sourcePositions.get(id))
      .filter((p): p is Vec3 => p !== undefined)
    return {
      frame, seconds: frame === null ? null : frameToSeconds(frame, resolveClipFps(clip ?? {})),
      label: frame === null ? 'rest' : frame === 0 ? 'rest (clip frame 0)' : `clip frame ${frame}`,
      bounds: axisAlignedBounds(allWorld),
      samples,
      jointWorldPositions,
      buffers,
    }
  }

  const frameList: (number | null)[] = options.frames !== undefined
    ? [...options.frames]
    : clip !== undefined ? [0, clip.endFrame] : [null]
  const frames: SkinPreviewFrame[] = frameList.map((f) => evaluateAtFrame(f))
  return {
    ok: true, partId, bindingNames: bind.palette.map((j) => j.bindingName),
    errors: [], warnings, clipId: clip?.id ?? null, frames, bind, mutatesDocument: false,
    endFrame: clip?.endFrame ?? null, evaluateAtFrame, cache,
  }
}

/**
 * Cancel a preview: pure no-op by construction. The plan holds no document
 * reference and this function touches nothing; revision/archive are
 * unchanged because nothing was ever written.
 */
export function cancelSkinPreview(plan: SkinPreviewPlan): {
  readonly cancelled: true
  readonly partId: string
  readonly documentChanged: false
} {
  void plan
  return { cancelled: true, partId: plan.partId, documentChanged: false }
}

