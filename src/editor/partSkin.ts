/**
 * S3: persistent native skin records, bind transactions, and edit protection.
 *
 * A `PartSkinRecord` is stored-by-value on the document (`skins`, absent on
 * legacy docs) keyed by part + source vertex id. Binding is a planned,
 * revision-pinned transaction: `planSkinBind` validates against the live rig
 * and captures a stale-plan token; `applySkinBindPlan` rechecks the token and
 * either applies atomically (new document) or throws with no mutation.
 * Persisted skins evaluate through the S2 evaluator (`skinBindFromRecord`).
 *
 * Edit safety: vertex moves that preserve ids keep rows; topology changes
 * need explicit old→new provenance (`remapSkinRowsWithProvenance`) or are
 * refused with a reason naming what would be lost
 * (`skinEditBlockReason`). Duplication rekeys every row. A bound part's rest
 * placement is fixed until rebind — the recorded `meshToRigAtBind` snapshot
 * is validated against current placement on bind/save.
 */
import * as THREE from 'three'
import type { ProjectDocument, ValidationIssue } from './document'
import type { DocumentEdit } from './session'
import type { SharedRigDefinition } from './sharedRig'
import { canonicalizeRigFamily, layoutDigestOf } from './sharedRigCompare'
import {
  SKIN_MAX_INFLUENCES,
  SKIN_WEIGHT_SUM_TOLERANCE,
  createSkinBind,
  skinPaletteFor,
  type SkinBindResult,
  type SkinVertexWeightRowInput,
} from './skinDeformation'
import { analyzeWorldMatrix, buildGroupLookup, createNodeWorldMatrix } from '../scene/sceneMath'

export type SkinFamilyProfile = 'rigid-v1' | 'skin-v1'

export interface SkinFamilyRef {
  namespace: string
  revision: number
  profile: string
  layoutDigest: string
}

export interface SkinInfluenceRecord {
  joint: string
  weight: number
}

export interface SkinWeightRowRecord {
  vertexId: string
  influences: SkinInfluenceRecord[]
}

export interface PartSkinRecord {
  partId: string
  family: SkinFamilyRef
  /** Rest snapshot: part world matrix at bind time, column-major 16 numbers. */
  meshToRigAtBind: number[]
  rows: SkinWeightRowRecord[]
  /** Authoring mode the rows were committed in; only bind-space exists in v1. */
  editSpace?: 'bind-space'
}

export const SKIN_REST_MATRIX_TOLERANCE = 1e-6
export const SKIN_MAX_PRUNE_LOSS_DEFAULT = 0.01

export function clonePartSkinRecord(record: PartSkinRecord): PartSkinRecord {
  return {
    partId: record.partId,
    family: { ...record.family },
    meshToRigAtBind: [...record.meshToRigAtBind],
    rows: record.rows.map((r) => ({
      vertexId: r.vertexId,
      influences: r.influences.map((i) => ({ ...i })),
    })),
    ...(record.editSpace === undefined ? {} : { editSpace: record.editSpace }),
  }
}

export function clonePartSkins(skins: readonly PartSkinRecord[]): PartSkinRecord[] {
  return skins.map(clonePartSkinRecord)
}

export function partSkinsEqual(
  a: readonly PartSkinRecord[] | undefined,
  b: readonly PartSkinRecord[] | undefined,
): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
}

export function skinRecordFor(
  document: ProjectDocument,
  partId: string,
): PartSkinRecord | undefined {
  return document.skins?.find((s) => s.partId === partId)
}

/** Family identity stamped on new binds from the live rig declaration. */
export function skinFamilyRefForRig(
  definition: SharedRigDefinition | undefined,
): SkinFamilyRef | null {
  if (definition === undefined) return null
  let layoutDigest = definition.family?.layoutDigest ?? ''
  if (layoutDigest === '') {
    try {
      layoutDigest = layoutDigestOf(canonicalizeRigFamily({ rig: definition }))
    } catch {
      layoutDigest = ''
    }
  }
  return {
    namespace: definition.exportNamespace,
    revision: definition.family?.revision ?? 1,
    profile: definition.profile ?? definition.family?.profile ?? 'rigid-v1',
    layoutDigest,
  }
}

function issue(issues: ValidationIssue[], path: string, message: string): void {
  issues.push({ path, message })
}

/** Live part rest world matrix (column-major), or null without a part. */
export function livePartRestMatrix(
  document: ProjectDocument,
  partId: string,
): number[] | null {
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) return null
  try {
    return Array.from(createNodeWorldMatrix(part, document, undefined, buildGroupLookup(document)).elements)
  } catch {
    return null
  }
}

function matrixMaxDelta(a: readonly number[], b: readonly number[]): number {
  let m = 0
  for (let i = 0; i < 16; i += 1) m = Math.max(m, Math.abs((a[i] ?? NaN) - (b[i] ?? NaN)))
  return m
}

/**
 * Structural + referential validation of every persisted skin record.
 * Names the affected part/vertex/joint in every issue. Also checks the
 * rest snapshot against the part's current placement (rest edits need a
 * rebind) and the family stamp against the live rig when one exists.
 */
export function validatePartSkinRecords(
  document: Pick<ProjectDocument, 'parts' | 'groups' | 'sharedRig' | 'skins'>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const skins = document.skins
  if (skins === undefined) return issues
  if (!Array.isArray(skins)) {
    issue(issues, 'skins', 'skin records must be an array')
    return issues
  }
  const palette = skinPaletteFor(document as ProjectDocument)
  const bindingNames = new Set((palette ?? []).map((j) => j.bindingName))
  const liveFamily = skinFamilyRefForRig(document.sharedRig)
  const seenParts = new Set<string>()
  skins.forEach((record, si) => {
    const path = `skins[${si}]`
    if (record === null || typeof record !== 'object') {
      issue(issues, path, 'skin record must be an object')
      return
    }
    const partId = typeof record.partId === 'string' ? record.partId : ''
    if (partId === '') issue(issues, `${path}.partId`, 'skin record partId must be a nonblank string')
    if (seenParts.has(partId)) {
      issue(issues, `${path}.partId`, `part "${partId}" has duplicate skin records`)
    }
    seenParts.add(partId)
    const part = document.parts.find((p) => p.id === partId)
    if (partId !== '' && part === undefined) {
      issue(issues, path, `skin record references unknown part "${partId}"`)
    }
    // Family stamp.
    const fam = record.family as SkinFamilyRef | undefined
    if (fam === undefined || typeof fam !== 'object') {
      issue(issues, `${path}.family`, `part "${partId}" skin record is missing its family reference`)
    } else {
      if (typeof fam.namespace !== 'string' || fam.namespace === '') {
        issue(issues, `${path}.family.namespace`, `part "${partId}" skin family namespace must be a nonblank string`)
      }
      if (!Number.isSafeInteger(fam.revision) || (fam.revision as number) < 1) {
        issue(issues, `${path}.family.revision`, `part "${partId}" skin family revision must be a positive integer`)
      }
      if (typeof fam.profile !== 'string' || fam.profile === '') {
        issue(issues, `${path}.family.profile`, `part "${partId}" skin family profile must be a nonblank string`)
      }
      if (typeof fam.layoutDigest !== 'string' || !/^[0-9a-f]{64}$/.test(fam.layoutDigest)) {
        issue(issues, `${path}.family.layoutDigest`, `part "${partId}" skin family layoutDigest must be a lowercase-hex SHA-256 digest`)
      }
      if (liveFamily !== null) {
        if (fam.namespace !== liveFamily.namespace) {
          issue(issues, `${path}.family.namespace`,
            `part "${partId}" skin family namespace "${fam.namespace}" does not match live rig namespace "${liveFamily.namespace}"; rebind explicitly`)
        }
        if (fam.profile !== liveFamily.profile) {
          issue(issues, `${path}.family.profile`,
            `part "${partId}" skin family profile "${fam.profile}" does not match live rig profile "${liveFamily.profile}"; rebind explicitly`)
        }
        if (fam.revision !== liveFamily.revision) {
          issue(issues, `${path}.family.revision`,
            `part "${partId}" skin was bound against family revision ${fam.revision} but the live rig is revision ${liveFamily.revision}; rebind explicitly`)
        }
        if (fam.layoutDigest !== '' && liveFamily.layoutDigest !== '' && fam.layoutDigest !== liveFamily.layoutDigest) {
          issue(issues, `${path}.family.layoutDigest`,
            `part "${partId}" skin family layoutDigest does not match the live rig in namespace "${fam.namespace}"; rebind explicitly`)
        }
      }
    }
    // Rest snapshot matrix.
    const m = record.meshToRigAtBind as number[] | undefined
    if (!Array.isArray(m) || m.length !== 16 || !m.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      issue(issues, `${path}.meshToRigAtBind`,
        `part "${partId}" skin meshToRigAtBind must be 16 finite numbers`)
    } else {
      const mat4 = new THREE.Matrix4().fromArray([...m])
      const det = mat4.determinant()
      // Bind matrices must be a proper finite TRS (the design allows the
      // part's fixed positive scale only): a negative determinant is a
      // reflection, a non-orthogonal basis is shear, and a decomposed
      // non-positive scale is not a representable bind.
      const analysis = analyzeWorldMatrix(mat4)
      if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
        issue(issues, `${path}.meshToRigAtBind`, `part "${partId}" skin meshToRigAtBind is singular`)
      } else if (det < 0) {
        issue(issues, `${path}.meshToRigAtBind`,
          `part "${partId}" skin meshToRigAtBind has negative determinant ${det}: reflected bind matrices are not a proper TRS and are rejected`)
      } else if (analysis.trs === null) {
        issue(issues, `${path}.meshToRigAtBind`,
          `part "${partId}" skin meshToRigAtBind is not a proper TRS (${analysis.diagnostic ?? 'shear'}); sheared bind matrices are rejected`)
      } else if (analysis.trs.scale.x <= 0 || analysis.trs.scale.y <= 0 || analysis.trs.scale.z <= 0) {
        issue(issues, `${path}.meshToRigAtBind`,
          `part "${partId}" skin meshToRigAtBind decomposes to non-positive scale (${analysis.trs.scale.x}, ${analysis.trs.scale.y}, ${analysis.trs.scale.z}); only fixed positive part scale is allowed`)
      } else if (part !== undefined) {
        const live = livePartRestMatrix(document as ProjectDocument, partId)
        if (live !== null && matrixMaxDelta(m, live) > SKIN_REST_MATRIX_TOLERANCE) {
          issue(issues, `${path}.meshToRigAtBind`,
            `part "${partId}" rest placement changed since bind (max delta ${matrixMaxDelta(m, live)}); bound rest is fixed until an explicit rebind`)
        }
      }
    }
    // Rows.
    const rows = record.rows as SkinWeightRowRecord[] | undefined
    if (!Array.isArray(rows)) {
      issue(issues, `${path}.rows`, `part "${partId}" skin rows must be an array`)
      return
    }
    if (part === undefined) return
    const vertices = Array.isArray(part.mesh?.vertices) ? part.mesh.vertices : []
    const vertexIds = new Set(vertices.map((v) => v.id))
    const seenRows = new Set<string>()
    rows.forEach((row, ri) => {
      const rpath = `${path}.rows[${ri}]`
      if (row === null || typeof row !== 'object' || typeof row.vertexId !== 'string') {
        issue(issues, rpath, `part "${partId}" skin row must name a source vertex`)
        return
      }
      if (seenRows.has(row.vertexId)) {
        issue(issues, rpath, `part "${partId}" vertex "${row.vertexId}" has duplicate skin rows`)
      }
      seenRows.add(row.vertexId)
      if (!vertexIds.has(row.vertexId)) {
        issue(issues, rpath, `part "${partId}" skin row references unknown source vertex "${row.vertexId}"`)
        return
      }
      const influences = row.influences
      if (!Array.isArray(influences) || influences.length === 0) {
        issue(issues, rpath, `part "${partId}" vertex "${row.vertexId}" has no influences (never auto-bind to root)`)
        return
      }
      if (influences.length > SKIN_MAX_INFLUENCES) {
        issue(issues, rpath,
          `part "${partId}" vertex "${row.vertexId}" has ${influences.length} influences; max is ${SKIN_MAX_INFLUENCES}`)
      }
      const seenJoints = new Set<string>()
      let sum = 0
      let sumValid = true
      for (const inf of influences) {
        if (inf === null || typeof inf !== 'object' || typeof inf.joint !== 'string' || inf.joint === '') {
          issue(issues, rpath, `part "${partId}" vertex "${row.vertexId}" influence must name a joint binding`)
          sumValid = false
          continue
        }
        if (seenJoints.has(inf.joint)) {
          issue(issues, rpath, `part "${partId}" vertex "${row.vertexId}" duplicates joint "${inf.joint}"`)
        }
        seenJoints.add(inf.joint)
        if (!bindingNames.has(inf.joint)) {
          issue(issues, rpath,
            `part "${partId}" vertex "${row.vertexId}" references unregistered binding "${inf.joint}" (out of range for the live rig)`)
          sumValid = false
        }
        if (typeof inf.weight !== 'number' || !Number.isFinite(inf.weight)) {
          issue(issues, rpath,
            `part "${partId}" vertex "${row.vertexId}" joint "${inf.joint}" has non-finite weight ${inf.weight}`)
          sumValid = false
        } else if (!(inf.weight > 0)) {
          issue(issues, rpath,
            `part "${partId}" vertex "${row.vertexId}" joint "${inf.joint}" has non-positive weight ${inf.weight}`)
          sumValid = false
        } else sum += inf.weight
      }
      if (sumValid && Math.abs(sum - 1) > SKIN_WEIGHT_SUM_TOLERANCE) {
        issue(issues, rpath,
          `part "${partId}" vertex "${row.vertexId}" weights sum to ${sum}, not 1 within ${SKIN_WEIGHT_SUM_TOLERANCE}`)
      }
    })
    for (const vertex of vertices) {
      if (!seenRows.has(vertex.id)) {
        issue(issues, `${path}.rows`, `part "${partId}" source vertex "${vertex.id}" has no skin row`)
      }
    }
  })
  return issues
}

// ── Bind transactions ──────────────────────────────────────────────────────

/** FNV-1a hash of the state a bind plan depends on (stale-plan token). */
export function skinPlanToken(
  document: ProjectDocument,
  partId: string,
): string {
  const part = document.parts.find((p) => p.id === partId)
  const state = JSON.stringify({
    part: part === undefined ? null : {
      parentGroupId: part.parentGroupId,
      position: part.position, rotation: part.rotation, scale: part.scale, pivot: part.pivot,
      vertexIds: part.mesh.vertices.map((v) => v.id),
    },
    rig: document.sharedRig ?? null,
    existing: skinRecordFor(document, partId) ?? null,
  })
  let h = 0xcbf29ce484222325n
  for (let i = 0; i < state.length; i += 1) {
    h ^= BigInt(state.charCodeAt(i))
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0')
}

export interface SkinBindPlan {
  readonly ok: boolean
  readonly partId: string
  readonly record: PartSkinRecord | null
  /** Inverse binds derived at plan time (informational; recomputed on apply). */
  readonly inverseBindMatrices: readonly (readonly number[])[]
  readonly errors: readonly string[]
  readonly planToken: string
  /** Explicit bind-space authoring mode marker for this commit. */
  readonly editSpace: 'bind-space'
  /** True when this plan replaces/removes an existing skin (rebind/unbind). */
  readonly replacesExisting: boolean
}

export interface SkinBindPlanOptions {
  /** Required to replace an existing skin whose family stamp differs from live. */
  adoptFamilyRevision?: boolean
  editSpace?: 'bind-space'
}

export function planSkinBind(
  document: ProjectDocument,
  partId: string,
  rows: readonly SkinVertexWeightRowInput[],
  options: SkinBindPlanOptions = {},
): SkinBindPlan {
  const token = skinPlanToken(document, partId)
  const existing = skinRecordFor(document, partId)
  const errors: string[] = []
  const family = skinFamilyRefForRig(document.sharedRig)
  if (family === null) {
    errors.push(`part "${partId}" cannot bind: document declares no shared rig`)
  }
  if (existing !== undefined && family !== null) {
    const mismatch = existing.family.namespace !== family.namespace
      || existing.family.profile !== family.profile
      || existing.family.revision !== family.revision
      || (existing.family.layoutDigest !== '' && family.layoutDigest !== ''
        && existing.family.layoutDigest !== family.layoutDigest)
    if (mismatch && options.adoptFamilyRevision !== true) {
      errors.push(
        `part "${partId}" is already bound to family "${existing.family.namespace}" rev ${existing.family.revision}; ` +
        'pass adoptFamilyRevision to rebind explicitly against the live rig',
      )
    }
  }
  const result: SkinBindResult = errors.length === 0
    ? createSkinBind(document, partId, rows)
    : { ok: false, bind: null, errors: [] }
  if (!result.ok) errors.push(...result.errors.map((e) => e.message))
  if (!result.ok || family === null) {
    return {
      ok: false, partId, record: null, inverseBindMatrices: [], errors,
      planToken: token, editSpace: options.editSpace ?? 'bind-space',
      replacesExisting: existing !== undefined,
    }
  }
  const record: PartSkinRecord = {
    partId,
    family,
    meshToRigAtBind: [...result.bind.meshRestMatrix],
    rows: [...result.bind.rowsByVertexId.entries()].map(([vertexId, influences]) => ({
      vertexId,
      influences: influences.map((i) => ({ joint: i.bindingName, weight: i.weight })),
    })),
    editSpace: options.editSpace ?? 'bind-space',
  }
  return {
    ok: true, partId, record,
    inverseBindMatrices: result.bind.inverseBindMatrices,
    errors: [], planToken: token, editSpace: record.editSpace ?? 'bind-space',
    replacesExisting: existing !== undefined,
  }
}

/** Apply a bind plan atomically. Throws (no mutation) on a stale plan. */
export function applySkinBindPlan(document: ProjectDocument, plan: SkinBindPlan): ProjectDocument {
  if (!plan.ok || plan.record === null) {
    throw new Error(`cannot apply skin bind plan for part "${plan.partId}": ${plan.errors.join('; ') || 'plan is not applicable'}`)
  }
  const current = skinPlanToken(document, plan.partId)
  if (current !== plan.planToken) {
    throw new Error(
      `stale skin bind plan for part "${plan.partId}": document changed since planning (token ${current} != ${plan.planToken}); re-plan before applying`,
    )
  }
  const skins = clonePartSkins(document.skins ?? []).filter((s) => s.partId !== plan.partId)
  skins.push(clonePartSkinRecord(plan.record))
  const next: ProjectDocument = { ...document, skins }
  const issues = validatePartSkinRecords(next).filter((i) => i.path.startsWith('skins'))
  if (issues.length > 0) {
    throw new Error(`skin bind for part "${plan.partId}" failed validation: ${issues.map((i) => i.message).join('; ')}`)
  }
  return next
}

export function skinBindEdit(plan: SkinBindPlan): DocumentEdit {
  return (document) => applySkinBindPlan(document, plan)
}

export interface SkinUnbindPlan {
  readonly ok: boolean
  readonly partId: string
  readonly planToken: string
  readonly errors: readonly string[]
}

export function planSkinUnbind(document: ProjectDocument, partId: string): SkinUnbindPlan {
  const token = skinPlanToken(document, partId)
  if (document.parts.find((p) => p.id === partId) === undefined) {
    return { ok: false, partId, planToken: token, errors: [`unknown part "${partId}"`] }
  }
  if (skinRecordFor(document, partId) === undefined) {
    return { ok: false, partId, planToken: token, errors: [`part "${partId}" has no skin to remove`] }
  }
  return { ok: true, partId, planToken: token, errors: [] }
}

export function applySkinUnbindPlan(document: ProjectDocument, plan: SkinUnbindPlan): ProjectDocument {
  if (!plan.ok) throw new Error(`cannot unbind part "${plan.partId}": ${plan.errors.join('; ')}`)
  if (skinPlanToken(document, plan.partId) !== plan.planToken) {
    throw new Error(`stale skin unbind plan for part "${plan.partId}"; re-plan before applying`)
  }
  const skins = (document.skins ?? []).filter((s) => s.partId !== plan.partId)
  const next: ProjectDocument = { ...document }
  if (skins.length) next.skins = clonePartSkins(skins)
  else delete next.skins
  return next
}

export function skinUnbindEdit(partId: string): DocumentEdit {
  return (document) => applySkinUnbindPlan(document, planSkinUnbind(document, partId))
}

/** Rebuild an S2 bind from a persisted record (same bend as the transient preview). */
export function skinBindFromRecord(
  document: ProjectDocument,
  record: PartSkinRecord,
): SkinBindResult {
  const liveFamily = skinFamilyRefForRig(document.sharedRig)
  if (liveFamily !== null) {
    const famMismatch: string[] = []
    if (record.family.namespace !== liveFamily.namespace)
      famMismatch.push(`family namespace "${record.family.namespace}" != live rig namespace "${liveFamily.namespace}"`)
    if (record.family.profile !== liveFamily.profile)
      famMismatch.push(`family profile "${record.family.profile}" != live rig profile "${liveFamily.profile}"`)
    if (record.family.revision !== liveFamily.revision)
      famMismatch.push(`family revision ${record.family.revision} != live rig revision ${liveFamily.revision}`)
    if (record.family.layoutDigest !== '' && liveFamily.layoutDigest !== '' && record.family.layoutDigest !== liveFamily.layoutDigest)
      famMismatch.push('family layoutDigest does not match live rig')
    if (famMismatch.length > 0) {
      return {
        ok: false, bind: null,
        errors: famMismatch.map((message) => ({
          code: 'singular-bind-matrix' as const, partId: record.partId,
          message: `part "${record.partId}" persisted skin was bound against a mismatched rig family (${message}); rebind explicitly`,
        })),
      }
    }
  }
  const rows: SkinVertexWeightRowInput[] = record.rows.map((r) => ({
    vertexId: r.vertexId,
    influences: r.influences.map((i) => ({ bindingName: i.joint, weight: i.weight })),
  }))
  const result = createSkinBind(document, record.partId, rows)
  if (result.ok) {
    const live = livePartRestMatrix(document, record.partId)
    if (live === null || matrixMaxDelta(record.meshToRigAtBind, live) > SKIN_REST_MATRIX_TOLERANCE) {
      return {
        ok: false, bind: null,
        errors: [...result.errors, {
          code: 'singular-bind-matrix' as const, partId: record.partId,
          message: `part "${record.partId}" persisted rest snapshot no longer matches its placement; rebind explicitly`,
        }],
      }
    }
  }
  return result
}

export function persistedSkinBind(
  document: ProjectDocument,
  partId: string,
): SkinBindResult | null {
  const record = skinRecordFor(document, partId)
  return record === undefined ? null : skinBindFromRecord(document, record)
}

// ── Edit protection ────────────────────────────────────────────────────────

export type SkinTopologyOperation =
  | 'vertex-move' | 'uv-edit' | 'material-edit'
  | 'weld' | 'generator-refresh' | 'linked-refresh'
  | 'boolean' | 'simplify' | 'face-delete' | 'split-edge'
  | 'cut-face' | 'bevel-edge' | 'face-inset' | 'pull-face' | 'subdivide' | 'shell'
  | 'conform' | 'bridge' | 'detail-preset' | 'mirror'
  | 'rest-move' | 'reparent' | 'delete-part' | 'delete-rig-control'
  | 'clear-rig' | 'duplicate' | 'merge' | 'component-insert'

const TOPOLOGY_BLOCKED: ReadonlySet<SkinTopologyOperation> = new Set([
  'weld', 'generator-refresh', 'linked-refresh', 'boolean', 'simplify', 'face-delete',
  'cut-face', 'bevel-edge', 'face-inset', 'pull-face', 'subdivide', 'shell', 'conform', 'bridge',
  'detail-preset',
])

/**
 * Why an edit must not proceed on a skinned part, or null when it may.
 * Vertex moves (ids preserved), UV and material edits never change weights,
 * so they are always allowed. Topology operations without provenance are
 * refused naming the weight loss; split-edge is allowed only through
 * {@link remapSkinRowsWithProvenance}.
 */
export function skinEditBlockReason(
  document: ProjectDocument,
  partId: string,
  operation: SkinTopologyOperation,
): string | null {
  const record = skinRecordFor(document, partId)
  if (record === undefined) {
    if (operation === 'component-insert') return null
    return null
  }
  const verts = record.rows.length
  switch (operation) {
    case 'vertex-move':
    case 'uv-edit':
    case 'material-edit':
      return null
    case 'split-edge':
      return `splitting edges on skinned part "${partId}" requires vertex provenance interpolation (remapSkinRowsWithProvenance); ` +
        `directly splitting would leave ${verts} weight rows without a mapping`
    case 'rest-move':
      return `part "${partId}" rest placement is fixed while bound; move it only via an explicit rebind ` +
        '(its meshToRigAtBind snapshot would otherwise go stale)'
    case 'reparent':
      return `reparenting bound part "${partId}" changes its rest placement; unbind or rebind explicitly instead`
    case 'delete-part':
      return `deleting bound part "${partId}" would drop its skin (${verts} weight rows); unbind first or delete through a path that removes the record atomically`
    case 'delete-rig-control':
    case 'clear-rig':
      return `removing rig controls would leave part "${partId}" skin referencing unregistered bindings; unbind first`
    case 'duplicate':
      return `duplicating bound part "${partId}" must rekey every skin row to the copy's vertex ids (duplicateSkinRecordForPart)`
    case 'merge':
      return `merging bound part "${partId}" into another part has no vertex provenance; unbind first or supply an explicit provenance remap`
    case 'mirror':
      return `mirroring bound part "${partId}" would reflect its bound geometry and invalidate its meshToRigAtBind snapshot (${verts} weight rows); unbind first`
    case 'component-insert':
      return `inserting a component over bound part "${partId}" would replace weighted geometry; unbind or bind the replacement explicitly`
    default:
      if (TOPOLOGY_BLOCKED.has(operation)) {
        return `${operation} on skinned part "${partId}" is blocked: no tested old-to-new vertex provenance exists, ` +
          `so ${verts} weight rows would be lost or misattached; supply provenance via remapSkinRowsWithProvenance or unbind first`
      }
      return null
  }
}

/** All part ids carrying a persisted skin, in document order. */
export function skinnedPartIds(document: ProjectDocument): string[] {
  if ((document.skins?.length ?? 0) === 0) return []
  const skinned = new Set(document.skins!.map((s) => s.partId))
  return document.parts.filter((p) => skinned.has(p.id)).map((p) => p.id)
}

/** Skinned parts inside (or under) `groupId`, including its whole subtree. */
export function skinnedPartIdsUnderGroup(document: ProjectDocument, groupId: string): string[] {
  const subtree = new Set<string>([groupId])
  let expanded = true
  while (expanded) {
    expanded = false
    for (const group of document.groups) {
      if (group.parentGroupId !== null && subtree.has(group.parentGroupId) && !subtree.has(group.id)) {
        subtree.add(group.id)
        expanded = true
      }
    }
  }
  const skinned = new Set(skinnedPartIds(document))
  return document.parts
    .filter((p) => p.parentGroupId !== null && subtree.has(p.parentGroupId) && skinned.has(p.id))
    .map((p) => p.id)
}

/**
 * Refuse an edit atomically when any named part is skinned and the
 * operation would lose or misattach its weights. No-op (identical result)
 * for unskinned parts/documents, so existing no-skin behavior is unchanged.
 * Vertex moves, UV and material edits never trigger this.
 */
export function assertSkinEditAllowed(
  document: ProjectDocument,
  partIds: readonly string[],
  operation: SkinTopologyOperation,
): void {
  if ((document.skins?.length ?? 0) === 0) return
  for (const partId of partIds) {
    const reason = skinEditBlockReason(document, partId, operation)
    if (reason !== null) throw new Error(reason)
  }
}

/** First block reason for `operation` across `partIds`, or null (UI guard helper). */
export function skinBlockReasonForIds(
  document: ProjectDocument,
  partIds: readonly string[],
  operation: SkinTopologyOperation,
): string | null {
  if ((document.skins?.length ?? 0) === 0) return null
  for (const partId of partIds) {
    const reason = skinEditBlockReason(document, partId, operation)
    if (reason !== null) return reason
  }
  return null
}

/** Expand node ids (parts, or groups incl. subtree) to their skinned part ids. */
export function skinnedPartIdsForNodeIds(
  document: ProjectDocument,
  nodeIds: readonly string[],
): string[] {
  if ((document.skins?.length ?? 0) === 0) return []
  const out: string[] = []
  for (const id of nodeIds) {
    if (document.parts.some((p) => p.id === id)) {
      if (skinRecordFor(document, id) !== undefined) out.push(id)
    } else if (document.groups.some((g) => g.id === id)) {
      out.push(...skinnedPartIdsUnderGroup(document, id))
    }
  }
  return out
}

/** Throw the static-export block reason when the document carries skins. */
export function assertStaticSkinExportAllowed(document: ProjectDocument): void {
  const reason = skinnedExportBlockReason(document)
  if (reason !== null) throw new Error(reason)
}

/**
 * Skin records carrying well-formed native skin data: a SHA-256 family
 * digest stamp and rows naming live vertices of their part. Legacy
 * protection markers that merely borrow the `skins` field (no valid
 * digest, dangling rows) are not native skin data — the rigid
 * consolidation path uses such markers only to protect parts from merges,
 * and its export contract is preserved.
 */
export function nativeSkinRecords(document: ProjectDocument): PartSkinRecord[] {
  return (document.skins ?? []).filter((record) => {
    if (!/^[0-9a-f]{64}$/.test(record.family?.layoutDigest ?? '')) return false
    const part = document.parts.find((p) => p.id === record.partId)
    if (part === undefined) return false
    const vertexIds = new Set(part.mesh.vertices.map((v) => v.id))
    return record.rows.length > 0 && record.rows.every((r) => vertexIds.has(r.vertexId))
  })
}

/** Static/legacy export must never silently drop a skin. Returns a block reason. */
export function skinnedExportBlockReason(document: ProjectDocument): string | null {
  const skins = document.skins ?? []
  if (skins.length === 0) return null
  const names = skins.map((s) => `"${s.partId}"`).join(', ')
  return `project contains native skin data (${names}); the static/rigid export path cannot represent weights and would silently drop them — ` +
    'use the bundled skin-aware export or unbind explicitly'
}

/** Move one vertex (bind-space local position) keeping its id and weight row. */
export function moveSkinBoundVertex(
  document: ProjectDocument,
  partId: string,
  vertexId: string,
  position: { x: number; y: number; z: number },
): ProjectDocument {
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) throw new Error(`unknown part "${partId}"`)
  if (![position.x, position.y, position.z].every(Number.isFinite)) {
    throw new Error(`vertex "${vertexId}" on part "${partId}" needs a finite position`)
  }
  if (!part.mesh.vertices.some((v) => v.id === vertexId)) {
    throw new Error(`part "${partId}" has no vertex "${vertexId}"`)
  }
  const parts = document.parts.map((p) => p.id !== partId ? p : {
    ...p,
    mesh: {
      ...p.mesh,
      vertices: p.mesh.vertices.map((v) => v.id === vertexId ? { ...v, position: { ...position } } : v),
    },
  })
  // Skin record copied untouched: the row follows the preserved vertex id.
  return { ...document, parts, ...(document.skins === undefined ? {} : { skins: clonePartSkins(document.skins) }) }
}

// ── Provenance remap (topology changes) ────────────────────────────────────

export interface SkinProvenanceSource {
  readonly vertexId: string
  readonly coefficient: number
}

export interface SkinProvenanceEntry {
  /** New vertex id produced by the topology operation. */
  readonly newVertexId: string
  readonly sources: readonly SkinProvenanceSource[]
}

export interface SkinRemapReport {
  readonly partId: string
  /** Sum of pruned weight mass discarded before renormalization. */
  readonly prunedLoss: number
  readonly prunedInfluences: number
  readonly rowsWritten: number
}

export interface SkinRemapResult {
  readonly document: ProjectDocument
  readonly report: SkinRemapReport
}

export interface RemapSkinRowsOptions {
  /** Influences below this mass are pruned (reported), then rows renormalized. */
  pruneBelow?: number
  /** Refuse instead of applying when total pruned loss exceeds this. */
  maxPruneLoss?: number
}

/**
 * Apply an explicit old→new vertex provenance mapping to a skin: interpolate
 * endpoint weights, combine equal joints, prune tiny influences with a
 * reported loss, and renormalize. Any new vertex without sources, unknown
 * source, or excessive prune loss refuses atomically (throws, no partial
 * document).
 */
export function remapSkinRowsWithProvenance(
  document: ProjectDocument,
  partId: string,
  provenance: readonly SkinProvenanceEntry[],
  options: RemapSkinRowsOptions = {},
): SkinRemapResult {
  const record = skinRecordFor(document, partId)
  if (record === undefined) throw new Error(`part "${partId}" has no skin to remap`)
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) throw new Error(`unknown part "${partId}"`)
  const oldRows = new Map(record.rows.map((r) => [r.vertexId, r] as const))
  const liveVertexIds = new Set(part.mesh.vertices.map((v) => v.id))
  const pruneBelow = options.pruneBelow ?? 0
  const maxPruneLoss = options.maxPruneLoss ?? Number.POSITIVE_INFINITY
  const seenNew = new Set<string>()
  let prunedLoss = 0
  let prunedInfluences = 0
  const newRows: SkinWeightRowRecord[] = []
  for (const entry of provenance) {
    if (seenNew.has(entry.newVertexId)) {
      throw new Error(`provenance for part "${partId}" lists new vertex "${entry.newVertexId}" twice`)
    }
    seenNew.add(entry.newVertexId)
    if (!liveVertexIds.has(entry.newVertexId)) {
      throw new Error(`provenance new vertex "${entry.newVertexId}" is not a vertex of part "${partId}"`)
    }
    if (entry.sources.length === 0) {
      throw new Error(
        `provenance for new vertex "${entry.newVertexId}" on part "${partId}" has no sources; ` +
        'refusing to guess weights (would need an explicit bind)',
      )
    }
    const combined = new Map<string, number>()
    for (const src of entry.sources) {
      const row = oldRows.get(src.vertexId)
      if (row === undefined) {
        throw new Error(`provenance source vertex "${src.vertexId}" has no weight row on part "${partId}"`)
      }
      if (!Number.isFinite(src.coefficient) || src.coefficient < 0) {
        throw new Error(`provenance coefficient for vertex "${src.vertexId}" on part "${partId}" must be finite and >= 0`)
      }
      for (const inf of row.influences) {
        combined.set(inf.joint, (combined.get(inf.joint) ?? 0) + inf.weight * src.coefficient)
      }
    }
    let entries = [...combined.entries()].map(([joint, weight]) => ({ joint, weight }))
    if (pruneBelow > 0) {
      const kept = entries.filter((e) => e.weight >= pruneBelow)
      prunedLoss += entries.reduce((s, e) => s + (kept.includes(e) ? 0 : e.weight), 0)
      prunedInfluences += entries.length - kept.length
      entries = kept
    }
    if (entries.length === 0) {
      throw new Error(`provenance for new vertex "${entry.newVertexId}" on part "${partId}" produced no influences after pruning`)
    }
    if (entries.length > SKIN_MAX_INFLUENCES) {
      throw new Error(
        `provenance for new vertex "${entry.newVertexId}" on part "${partId}" produced ${entries.length} influences; ` +
        `max is ${SKIN_MAX_INFLUENCES} — prune explicitly with pruneBelow or refuse the topology change`,
      )
    }
    const sum = entries.reduce((s, e) => s + e.weight, 0)
    if (!(sum > 0) || !Number.isFinite(sum)) {
      throw new Error(`provenance for new vertex "${entry.newVertexId}" on part "${partId}" sums to ${sum}`)
    }
    entries.sort((a, b) => a.joint.localeCompare(b.joint))
    newRows.push({
      vertexId: entry.newVertexId,
      influences: entries.map((e) => ({ joint: e.joint, weight: e.weight / sum })),
    })
  }
  for (const vertexId of liveVertexIds) {
    if (!seenNew.has(vertexId)) {
      throw new Error(
        `provenance does not cover vertex "${vertexId}" of part "${partId}"; refusing topology change without a weight mapping for it`,
      )
    }
  }
  if (prunedLoss > maxPruneLoss) {
    throw new Error(
      `provenance remap for part "${partId}" would prune ${prunedLoss} weight mass (limit ${maxPruneLoss}); refusing`,
    )
  }
  const nextRecord = clonePartSkinRecord(record)
  nextRecord.rows = newRows
  const skins = clonePartSkins(document.skins ?? []).map((s) => s.partId === partId ? nextRecord : s)
  const next: ProjectDocument = { ...document, skins }
  const issues = validatePartSkinRecords(next).filter((i) => i.path.startsWith('skins'))
  if (issues.length > 0) {
    throw new Error(`provenance remap for part "${partId}" failed validation: ${issues.map((i) => i.message).join('; ')}`)
  }
  return { document: next, report: { partId, prunedLoss, prunedInfluences, rowsWritten: newRows.length } }
}

/** Split-edge convenience: new vertex interpolates its two endpoints. */
export function splitEdgeProvenance(
  vertexA: string,
  vertexB: string,
  newVertexId: string,
  t: number,
): SkinProvenanceEntry {
  if (!Number.isFinite(t) || t < 0 || t > 1) throw new Error(`split parameter ${t} must be in [0,1]`)
  return {
    newVertexId,
    sources: [
      { vertexId: vertexA, coefficient: 1 - t },
      { vertexId: vertexB, coefficient: t },
    ],
  }
}

/** Duplicate a skin onto a copied part, rekeying every row via the id map. */
export function duplicateSkinRecordForPart(
  record: PartSkinRecord,
  newPartId: string,
  vertexIdMap: ReadonlyMap<string, string>,
): PartSkinRecord {
  const rows = record.rows.map((row) => {
    const newId = vertexIdMap.get(row.vertexId)
    if (newId === undefined) {
      throw new Error(
        `cannot duplicate skin for part "${record.partId}" -> "${newPartId}": no new vertex id mapped for "${row.vertexId}"`,
      )
    }
    return { vertexId: newId, influences: row.influences.map((i) => ({ ...i })) }
  })
  return {
    partId: newPartId,
    family: { ...record.family },
    meshToRigAtBind: [...record.meshToRigAtBind],
    rows,
    ...(record.editSpace === undefined ? {} : { editSpace: record.editSpace }),
  }
}

/** Parts whose skins reference a binding whose control group is `groupId`. */
export function skinPartIdsBoundToGroup(document: ProjectDocument, groupId: string): string[] {
  const def = document.sharedRig
  if (def === undefined) return []
  const binding = def.controls.find((c) => c.groupId === groupId)?.bindingName
  if (binding === undefined) return []
  return (document.skins ?? [])
    .filter((s) => s.rows.some((r) => r.influences.some((i) => i.joint === binding)))
    .map((s) => s.partId)
}
