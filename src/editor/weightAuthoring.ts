/**
 * W1: deterministic joint-weight authoring (pure, read-only previews).
 *
 * Every operation returns a {@link WeightEditPreview} whose `edit` is ONE
 * `DocumentEdit` (a single undo step through `EditorSession.apply`). Preview
 * functions never mutate the input document; cancellation = discard preview.
 *
 * All proposals go through one finalizer: locked channels are reserved
 * first (locked sum > 1 refuses as an impossible lock budget), the unlocked
 * remainder is scaled to fill `1 - lockedSum`, influences are pruned to
 * `SKIN_MAX_INFLUENCES` keeping weight-desc / binding-name-asc order
 * (deterministic five-way ties), discarded mass is reported (never silently
 * dropped), and unbound rows (zero/insufficient unlocked mass) are refused
 * per-vertex in the report. Every mutation requires explicit provenance
 * (`operationId` + the source vertex ids it may touch); a preview whose
 * provenance does not cover a changed vertex is not applicable.
 *
 * Segments / brush centers live in rig (world-at-bind) space; part vertices
 * are mapped there via the record's `meshToRigAtBind` snapshot. A
 * zero-length segment is a point. Ties resolve by binding name ascending.
 */
import * as THREE from 'three'
import type { ProjectDocument } from './document'
import type { DocumentEdit } from './session'
import {
  SKIN_MAX_INFLUENCES,
  skinPaletteFor,
  type SkinPaletteJoint,
} from './skinDeformation'
import {
  clonePartSkinRecord,
  persistedSkinBind,
  moveSkinBoundVertex,
  skinPlanToken,
  skinRecordFor,
  validatePartSkinRecords,
  type PartSkinRecord,
  type SkinInfluenceRecord,
  type SkinWeightRowRecord,
} from './partSkin'

export { moveSkinBoundVertex }
export type WeightVec3 = { readonly x: number; readonly y: number; readonly z: number }
export type WeightInfluence = SkinInfluenceRecord
export type WeightRow = SkinWeightRowRecord

export interface WeightProvenance {
  /** Nonblank stable id of the stroke/operation being committed. */
  readonly operationId: string
  /** Source vertex ids this operation is authorized to touch (must cover changes). */
  readonly sourceVertexIds: readonly string[]
}

export interface WeightLocks {
  /** Whole vertices whose rows are never changed by this operation. */
  readonly lockedVertexIds?: readonly string[]
  /** Channels reserved before the remainder is filled. */
  readonly lockedChannels?: readonly { readonly vertexId: string; readonly joint: string; readonly weight: number }[]
}

export interface WeightAuthoringOptions {
  readonly provenance: WeightProvenance
  readonly locks?: WeightLocks
  /** Per-vertex discarded-mass ceiling; exceeding it makes the preview inapplicable. */
  readonly maxLossPerVertex?: number
  /** Max ids per report list (bounded reports); counts always carry the total. */
  readonly reportLimit?: number
  /** Influences below this mass are dropped and counted as loss. Default 0 (only <=0 dropped). */
  readonly pruneBelow?: number
}

export interface BoundedIdReport {
  readonly vertexIds: readonly string[]
  readonly total: number
  readonly truncated: boolean
}

export interface WeightEditReport {
  readonly partId: string
  readonly changedVertexIds: readonly string[]
  readonly unbound: BoundedIdReport
  readonly ambiguous: BoundedIdReport
  readonly excessiveLoss: BoundedIdReport
  readonly disconnected: BoundedIdReport
  readonly lockedSkipped: BoundedIdReport
  readonly discardedMass: number
  readonly worstLossPerVertex: number
  readonly rowsTouched: number
}

export interface WeightEditPreview {
  readonly ok: boolean
  readonly partId: string
  readonly operation: string
  /** Full replacement rows (document order of the part's vertices). */
  readonly rows: readonly WeightRow[]
  /** Prior rows exactly as read (for exact restore / staleness checks). */
  readonly priorRows: readonly WeightRow[]
  readonly report: WeightEditReport
  readonly errors: readonly string[]
  readonly planToken: string
  readonly provenance: WeightProvenance | null
  /** One undoable edit; null when `ok` is false. */
  readonly edit: DocumentEdit | null
}

export interface JointSegment {
  readonly bindingName: string
  readonly from: WeightVec3
  readonly to: WeightVec3
}

const EPS = 1e-12
const cloneRows = (rows: readonly WeightRow[]): WeightRow[] =>
  rows.map((r) => ({ vertexId: r.vertexId, influences: r.influences.map((i) => ({ ...i })) }))
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const sortedIds = (ids: Iterable<string>) => [...new Set(ids)].sort(byName)

function bounded(ids: readonly string[], limit: number): BoundedIdReport {
  const lim = Math.max(0, Math.floor(limit))
  return { vertexIds: ids.slice(0, lim), total: ids.length, truncated: ids.length > lim }
}

interface FinalizeResult {
  rows: WeightRow[]
  unbound: string[]
  excessive: string[]
  lockedSkipped: string[]
  impossibleLocks: string[]
  discardedMass: number
  worstLoss: number
  changed: string[]
}

/**
 * One finalizer for every tool. `proposals`: vertexId → raw unlocked
 * influences. Locked channels are reserved; unlocked mass (minus pruned
 * excess) is scaled to the remaining budget.
 */
function finalize(
  record: PartSkinRecord,
  partOrder: readonly string[],
  proposals: ReadonlyMap<string, ReadonlyMap<string, number>>,
  opts: WeightAuthoringOptions,
): FinalizeResult {
  const prior = new Map(record.rows.map((r) => [r.vertexId, r]))
  const lockedVerts = new Set(opts.locks?.lockedVertexIds ?? [])
  const lockedByVertex = new Map<string, Map<string, number>>()
  for (const ch of opts.locks?.lockedChannels ?? []) {
    const m = lockedByVertex.get(ch.vertexId) ?? new Map<string, number>()
    m.set(ch.joint, (m.get(ch.joint) ?? 0) + ch.weight)
    lockedByVertex.set(ch.vertexId, m)
  }
  const pruneBelow = opts.pruneBelow ?? 0
  const maxLoss = opts.maxLossPerVertex
  const unbound: string[] = [], excessive: string[] = [], lockedSkipped: string[] = [], impossible: string[] = []
  let discardedMass = 0, worstLoss = 0
  const changed: string[] = []
  const rows: WeightRow[] = []
  for (const vertexId of partOrder) {
    const before = prior.get(vertexId)
    if (before === undefined) continue
    const proposal = proposals.get(vertexId)
    if (proposal === undefined) { rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) }); continue }
    if (lockedVerts.has(vertexId)) { lockedSkipped.push(vertexId); rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) }); continue }
    const locks = lockedByVertex.get(vertexId) ?? new Map<string, number>()
    const lockedSum = [...locks.values()].reduce((s, w) => s + w, 0)
    if (lockedSum > 1 + 1e-9) {
      impossible.push(vertexId)
      rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) })
      continue
    }
    // Unlocked candidates: proposal minus locked bindings (locks win).
    let entries = [...proposal.entries()]
      .filter(([joint, w]) => Number.isFinite(w) && w > EPS && !locks.has(joint))
      .map(([joint, weight]) => ({ joint, weight }))
    let loss = 0
    // pruneBelow is applied to scaled weights below, where loss is accounted.
    const rawSum = entries.reduce((s, e) => s + e.weight, 0)
    const budget = 1 - lockedSum
    if (budget <= EPS) {
      // Locked channels saturate the row (sum ≈ 1; >1+tol already refused
      // above). Unlocked proposal mass has no budget: emit a finite
      // lock-only row normalized to locked proportions, report the
      // normalized unlocked mass (entries/rawSum = 1) as discarded loss,
      // and track the rewrite so provenance coverage must authorize it.
      const lockEntries = [...locks.entries()]
        .filter(([, weight]) => Number.isFinite(weight) && weight > EPS)
        .map(([joint, weight]) => ({ joint, weight }))
        .sort((a, b) => byName(a.joint, b.joint))
      if (lockEntries.length === 0) {
        unbound.push(vertexId)
        rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) })
        continue
      }
      const lockTotal = lockEntries.reduce((s, e) => s + e.weight, 0)
      const finalInfluences: WeightInfluence[] = lockEntries.map((e) => ({ joint: e.joint, weight: e.weight / lockTotal }))
      let loss = 0
      if (rawSum > EPS) {
        loss = entries.reduce((s, e) => s + e.weight, 0) / rawSum // normalized unlocked mass discarded
        discardedMass += loss
        worstLoss = Math.max(worstLoss, loss)
        if (maxLoss !== undefined && loss > maxLoss) excessive.push(vertexId)
      }
      if (JSON.stringify(finalInfluences) !== JSON.stringify(before.influences)) changed.push(vertexId)
      rows.push({ vertexId, influences: finalInfluences })
      continue
    }
    if (rawSum <= EPS) {
      unbound.push(vertexId)
      rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) })
      continue
    }
    // Scale unlocked mass to budget, then prune to max influences
    // (weight desc, binding asc — deterministic on ties incl. five-way).
    let scaled = entries.map((e) => ({ joint: e.joint, weight: (e.weight / rawSum) * budget }))
    if (pruneBelow > 0) {
      const dropped = scaled.filter((e) => e.weight < pruneBelow)
      loss += dropped.reduce((s, e) => s + e.weight, 0)
      scaled = scaled.filter((e) => e.weight >= pruneBelow)
    }
    if (scaled.length > SKIN_MAX_INFLUENCES) {
      const ranked = [...scaled].sort((a, b) => (b.weight - a.weight) || byName(a.joint, b.joint))
      loss += ranked.slice(SKIN_MAX_INFLUENCES).reduce((s, e) => s + e.weight, 0)
      scaled = ranked.slice(0, SKIN_MAX_INFLUENCES)
    }
    if (scaled.length === 0) { unbound.push(vertexId); rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) }); continue }
    // Renormalize after pruning so the row sums to 1 with locks reserved.
    const keptSum = scaled.reduce((s, e) => s + e.weight, 0)
    if (!(keptSum > EPS) || !Number.isFinite(keptSum)) { unbound.push(vertexId); rows.push({ vertexId, influences: before.influences.map((i) => ({ ...i })) }); continue }
    const finalInfluences: WeightInfluence[] = [
      ...[...locks.entries()].map(([joint, weight]) => ({ joint, weight })),
      ...scaled.map((e) => ({ joint: e.joint, weight: (e.weight / keptSum) * budget })),
    ].sort((a, b) => byName(a.joint, b.joint))
    discardedMass += loss
    worstLoss = Math.max(worstLoss, loss)
    if (maxLoss !== undefined && loss > maxLoss) excessive.push(vertexId)
    if (JSON.stringify(finalInfluences) !== JSON.stringify(before.influences)) changed.push(vertexId)
    rows.push({ vertexId, influences: finalInfluences })
  }
  return { rows, unbound, excessive, lockedSkipped, impossibleLocks: impossible, discardedMass, worstLoss, changed: sortedIds(changed) }
}

function baseContext(document: ProjectDocument, partId: string, operation: string, opts: WeightAuthoringOptions) {
  const errors: string[] = []
  const part = document.parts.find((p) => p.id === partId)
  const record = skinRecordFor(document, partId)
  const palette = skinPaletteFor(document)
  if (part === undefined) errors.push(`unknown part "${partId}"`)
  if (record === undefined) errors.push(`part "${partId}" has no skin record; bind it before weight authoring`)
  if (palette === null) errors.push(`part "${partId}" weight authoring needs a live rig palette`)
  const partOrder = part?.mesh.vertices.map((v) => v.id) ?? []
  const priorRows = record ? cloneRows(record.rows) : []
  const report = (fin: FinalizeResult | null, ambiguous: readonly string[] = [], disconnected: readonly string[] = []): WeightEditReport => ({
    partId,
    changedVertexIds: fin?.changed ?? [],
    unbound: bounded(sortedIds(fin?.unbound ?? []), opts.reportLimit ?? 32),
    ambiguous: bounded(sortedIds(ambiguous), opts.reportLimit ?? 32),
    excessiveLoss: bounded(sortedIds(fin?.excessive ?? []), opts.reportLimit ?? 32),
    disconnected: bounded(sortedIds(disconnected), opts.reportLimit ?? 32),
    lockedSkipped: bounded(sortedIds(fin?.lockedSkipped ?? []), opts.reportLimit ?? 32),
    discardedMass: fin?.discardedMass ?? 0,
    worstLossPerVertex: fin?.worstLoss ?? 0,
    rowsTouched: proposalsSize,
  })
  let proposalsSize = 0
  const finish = (
    proposals: ReadonlyMap<string, ReadonlyMap<string, number>>,
    extraErrors: readonly string[] = [],
    ambiguous: readonly string[] = [],
    disconnected: readonly string[] = [],
  ): WeightEditPreview => {
    proposalsSize = proposals.size
    const token = record && part ? skinPlanToken(document, partId) : ''
    const allErrors = [...errors, ...extraErrors]
    const prov = opts.provenance
    if (!prov || typeof prov.operationId !== 'string' || prov.operationId.trim() === '') {
      allErrors.push(`weight edit on part "${partId}" requires provenance with a nonblank operationId`)
    }
    if (record === undefined || part === undefined) {
      return { ok: false, partId, operation, rows: priorRows, priorRows, report: report(null, ambiguous, disconnected), errors: allErrors, planToken: token, provenance: prov ?? null, edit: null }
    }
    const fin = finalize(record, partOrder, proposals, opts)
    if (fin.impossibleLocks.length > 0) {
      allErrors.push(`impossible lock budget on part "${partId}": locked channels exceed weight 1 on vertices ${sortedIds(fin.impossibleLocks).join(', ')}`)
    }
    if (fin.unbound.length > 0) allErrors.push(`${fin.unbound.length} vertex(es) unbound (zero/insufficient weight) on part "${partId}": ${sortedIds(fin.unbound).join(', ')}`)
    if (fin.excessive.length > 0) allErrors.push(`excessive discarded weight on part "${partId}" vertices ${sortedIds(fin.excessive).join(', ')} (maxLossPerVertex ${opts.maxLossPerVertex})`)
    // Provenance must cover every changed vertex.
    const covered = new Set(prov?.sourceVertexIds ?? [])
    const uncovered = fin.changed.filter((id) => !covered.has(id))
    if (uncovered.length > 0) {
      allErrors.push(`weight edit on part "${partId}" lacks provenance for changed vertices ${uncovered.join(', ')}; list them in provenance.sourceVertexIds`)
    }
    // Candidate-document validation (existing skin validation is authoritative).
    const candidateRows = fin.rows
    if (allErrors.length === 0) {
      const candidate: ProjectDocument = {
        ...document,
        skins: (document.skins ?? []).map((s) => s.partId === partId
          ? { ...clonePartSkinRecord(s), rows: cloneRows(candidateRows) } : s),
      }
      const issues = validatePartSkinRecords(candidate).filter((i) => i.message.includes(`"${partId}"`))
      allErrors.push(...issues.map((i) => i.message))
    }
    const ok = allErrors.length === 0
    const preview: WeightEditPreview = {
      ok, partId, operation, rows: candidateRows, priorRows,
      report: { ...report(fin, ambiguous, disconnected), rowsTouched: proposals.size },
      errors: allErrors, planToken: token, provenance: prov ?? null, edit: null,
    }
    return ok ? { ...preview, edit: weightPreviewEdit(preview) } : preview
  }
  return { part, record, palette, partOrder, priorRows, errors, finish }
}

/** Apply a preview atomically: stale token/prior rows refuse with no mutation. */
export function applyWeightPreview(document: ProjectDocument, preview: WeightEditPreview): ProjectDocument {
  if (!preview.ok) throw new Error(`cannot apply weight edit for part "${preview.partId}": ${preview.errors.join('; ') || 'preview not applicable'}`)
  const record = skinRecordFor(document, preview.partId)
  if (record === undefined) throw new Error(`part "${preview.partId}" has no skin record; re-plan weight edit`)
  if (skinPlanToken(document, preview.partId) !== preview.planToken) {
    throw new Error(`stale weight edit for part "${preview.partId}": document changed since preview; re-plan before applying`)
  }
  if (JSON.stringify(cloneRows(record.rows)) !== JSON.stringify(preview.priorRows)) {
    throw new Error(`stale weight edit for part "${preview.partId}": prior rows changed since preview; re-plan before applying`)
  }
  const next: ProjectDocument = {
    ...document,
    skins: (document.skins ?? []).map((s) => s.partId === preview.partId
      ? { ...clonePartSkinRecord(s), rows: cloneRows(preview.rows) } : clonePartSkinRecord(s)),
  }
  const issues = validatePartSkinRecords(next).filter((i) => i.path.startsWith('skins') && i.message.includes(`"${preview.partId}"`))
  if (issues.length > 0) throw new Error(`weight edit for part "${preview.partId}" failed validation: ${issues.map((i) => i.message).join('; ')}`)
  return next
}

export function weightPreviewEdit(preview: WeightEditPreview): DocumentEdit {
  return (document) => applyWeightPreview(document, preview)
}

// ── Geometry helpers (rig space) ───────────────────────────────────────────

const sub = (a: WeightVec3, b: WeightVec3) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const dot = (a: WeightVec3, b: WeightVec3) => a.x * b.x + a.y * b.y + a.z * b.z
const len = (a: WeightVec3) => Math.hypot(a.x, a.y, a.z)

/** Distance to the closest clamped point on segment ab (zero-length = point). */
export function distanceToSegment(point: WeightVec3, from: WeightVec3, to: WeightVec3): number {
  const ab = sub(to, from)
  const len2 = dot(ab, ab)
  if (len2 <= EPS) return len(sub(point, from))
  const t = Math.min(1, Math.max(0, dot(sub(point, from), ab) / len2))
  const closest = { x: from.x + ab.x * t, y: from.y + ab.y * t, z: from.z + ab.z * t }
  return len(sub(point, closest))
}

/** Rig-space vertex positions via the record's bind snapshot. */
export function rigSpaceVertexPositions(document: ProjectDocument, partId: string): Map<string, WeightVec3> {
  const part = document.parts.find((p) => p.id === partId)
  const record = skinRecordFor(document, partId)
  const out = new Map<string, WeightVec3>()
  if (part === undefined) return out
  const m = record ? new THREE.Matrix4().fromArray([...record.meshToRigAtBind]) : new THREE.Matrix4()
  for (const v of part.mesh.vertices) {
    const p = new THREE.Vector3(v.position.x, v.position.y, v.position.z).applyMatrix4(m)
    out.set(v.id, { x: p.x, y: p.y, z: p.z })
  }
  return out
}

/** Joint segments (parent origin → joint origin, rig space) from rest matrices. */
export function jointSegmentsForPart(document: ProjectDocument, partId: string): JointSegment[] {
  const bind = persistedSkinBind(document, partId)
  if (bind === null || !bind.ok) return []
  const origin = (mat: readonly number[]): WeightVec3 => ({ x: mat[12] ?? 0, y: mat[13] ?? 0, z: mat[14] ?? 0 })
  const byBinding = new Map(bind.bind.palette.map((j) => [j.bindingName, j] as const))
  const segments: JointSegment[] = []
  for (const joint of bind.bind.palette) {
    const to = origin(bind.bind.restJointMatrices[joint.jointIndex] ?? [])
    const parent = joint.parentBinding ? byBinding.get(joint.parentBinding) : undefined
    const from = parent ? origin(bind.bind.restJointMatrices[parent.jointIndex] ?? []) : to
    segments.push({ bindingName: joint.bindingName, from, to })
  }
  return segments.sort((a, b) => byName(a.bindingName, b.bindingName))
}

function vertexTargets(ctx: ReturnType<typeof baseContext>, ids: readonly string[] | undefined, errors: string[]): string[] {
  if (ids === undefined) return [...ctx.partOrder]
  const known = new Set(ctx.partOrder)
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length) errors.push(`unknown vertex ids: ${sortedIds(unknown).join(', ')}`)
  return sortedIds(ids.filter((id) => known.has(id)))
}

type ProposalMap = Map<string, Map<string, number>>
const setProposal = (m: ProposalMap, vertexId: string, entries: Iterable<readonly [string, number]>) => {
  const inner = new Map<string, number>()
  for (const [j, w] of entries) inner.set(j, (inner.get(j) ?? 0) + w)
  m.set(vertexId, inner)
}

// ── Tools ──────────────────────────────────────────────────────────────────

export function previewRigidAssignment(
  document: ProjectDocument, partId: string,
  spec: { readonly bindingName: string; readonly vertexIds?: readonly string[] },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'rigid', opts)
  const errors: string[] = []
  if (!ctx.palette?.some((j) => j.bindingName === spec.bindingName)) errors.push(`unknown binding "${spec.bindingName}"`)
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const proposals: ProposalMap = new Map()
  for (const id of targets) setProposal(proposals, id, [[spec.bindingName, 1]])
  return ctx.finish(proposals, errors)
}

export function previewTwoJointBlend(
  document: ProjectDocument, partId: string,
  spec: { readonly bindingA: string; readonly bindingB: string; readonly weightA: number; readonly vertexIds?: readonly string[] },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'two-joint-blend', opts)
  const errors: string[] = []
  if (!Number.isFinite(spec.weightA) || !(spec.weightA > 0) || !(spec.weightA < 1)) errors.push(`two-joint weightA must be in (0,1), got ${spec.weightA}`)
  for (const b of [spec.bindingA, spec.bindingB]) {
    if (!ctx.palette?.some((j) => j.bindingName === b)) errors.push(`unknown binding "${b}"`)
  }
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const proposals: ProposalMap = new Map()
  for (const id of targets) setProposal(proposals, id, [[spec.bindingA, spec.weightA], [spec.bindingB, 1 - spec.weightA]])
  return ctx.finish(proposals, errors)
}

export interface SegmentScore { readonly bindingName: string; readonly distance: number }

export function scoreSegments(point: WeightVec3, segments: readonly JointSegment[]): SegmentScore[] {
  return segments
    .map((s) => ({ bindingName: s.bindingName, distance: distanceToSegment(point, s.from, s.to) }))
    .sort((a, b) => (a.distance - b.distance) || byName(a.bindingName, b.bindingName))
}

export type Falloff = 'linear' | 'smooth' | 'inverse-square'
export function falloffValue(distance: number, radius: number, falloff: Falloff): number {
  if (!(radius > 0) || distance > radius) return 0
  const t = Math.min(1, Math.max(0, distance / radius))
  if (falloff === 'smooth') return 1 - (3 * t * t - 2 * t * t * t)
  if (falloff === 'inverse-square') return (1 - t) / (1 + (distance / radius) ** 2)
  return 1 - t
}

export function previewNearestSegment(
  document: ProjectDocument, partId: string,
  spec: { readonly segments: readonly JointSegment[]; readonly vertexIds?: readonly string[]; readonly tieEpsilon?: number; readonly ambiguousPolicy?: 'deterministic' | 'refuse' },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'nearest-segment', opts)
  const errors: string[] = []
  const ambiguous: string[] = []
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const positions = rigSpaceVertexPositions(document, partId)
  const tieEps = spec.tieEpsilon ?? 1e-9
  const proposals: ProposalMap = new Map()
  for (const id of targets) {
    const scored = scoreSegments(positions.get(id) ?? { x: 0, y: 0, z: 0 }, spec.segments)
    const top = scored[0]
    if (top === undefined) continue
    const tied = scored.filter((s) => Math.abs(s.distance - top.distance) <= tieEps)
    if (tied.length > 1) {
      ambiguous.push(id)
      if (spec.ambiguousPolicy === 'refuse') continue
    }
    setProposal(proposals, id, [[top.bindingName, 1]]) // scoreSegments tie-breaks by binding name
  }
  if (ambiguous.length && spec.ambiguousPolicy === 'refuse') {
    errors.push(`ambiguous nearest segment on vertices ${sortedIds(ambiguous).join(', ')} (tie within ${tieEps}); resolved deterministically by binding name unless refused`)
  }
  return ctx.finish(proposals, errors, ambiguous)
}

export function previewEnvelope(
  document: ProjectDocument, partId: string,
  spec: {
    readonly segments: readonly JointSegment[]; readonly radius: number; readonly falloff?: Falloff
    readonly vertexIds?: readonly string[]
  },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'envelope', opts)
  const errors: string[] = []
  if (!Number.isFinite(spec.radius) || !(spec.radius > 0)) errors.push(`envelope radius must be > 0, got ${spec.radius}`)
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const positions = rigSpaceVertexPositions(document, partId)
  const falloff = spec.falloff ?? 'linear'
  const proposals: ProposalMap = new Map()
  for (const id of targets) {
    const point = positions.get(id) ?? { x: 0, y: 0, z: 0 }
    const entries: [string, number][] = []
    for (const seg of spec.segments) {
      const d = distanceToSegment(point, seg.from, seg.to)
      const w = falloffValue(d, spec.radius, falloff)
      if (w > EPS) entries.push([seg.bindingName, w])
    }
    // No segment in range: leave unproposed → finalize reports only
    // proposed rows; mark explicitly with a zero proposal so it is unbound.
    if (entries.length === 0) setProposal(proposals, id, [])
    else setProposal(proposals, id, entries)
  }
  return ctx.finish(proposals, errors)
}

export function previewNumericAssignment(
  document: ProjectDocument, partId: string,
  spec: { readonly assignments: readonly { readonly vertexId: string; readonly influences: readonly WeightInfluence[] }[] },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'numeric', opts)
  const errors: string[] = []
  const known = new Set(ctx.partOrder)
  const paletteNames = new Set((ctx.palette ?? []).map((j) => j.bindingName))
  const seen = new Set<string>()
  const proposals: ProposalMap = new Map()
  for (const a of spec.assignments) {
    if (!known.has(a.vertexId)) { errors.push(`numeric assignment references unknown vertex "${a.vertexId}"`); continue }
    if (seen.has(a.vertexId)) { errors.push(`numeric assignment lists vertex "${a.vertexId}" twice`); continue }
    seen.add(a.vertexId)
    if (a.influences.length === 0) { setProposal(proposals, a.vertexId, []); continue }
    const entries: [string, number][] = []
    for (const inf of a.influences) {
      if (!paletteNames.has(inf.joint)) errors.push(`numeric assignment on "${a.vertexId}" references unregistered binding "${inf.joint}"`)
      if (!Number.isFinite(inf.weight) || inf.weight < 0) errors.push(`numeric assignment on "${a.vertexId}" joint "${inf.joint}" has invalid weight ${inf.weight}`)
      else if (inf.weight > EPS) entries.push([inf.joint, inf.weight])
    }
    setProposal(proposals, a.vertexId, entries)
  }
  return ctx.finish(proposals, errors)
}

/** Brush over selection / sphere region / stamps. Each vertex touched once (max falloff across stamps). */
export function previewBrushStroke(
  document: ProjectDocument, partId: string,
  spec: {
    readonly stamps: readonly WeightVec3[]
    readonly radius: number
    readonly falloff?: Falloff
    readonly strength: number
    readonly target: readonly WeightInfluence[]
    /** Restrict to a selection (vertex ids); stamps then only set falloff. */
    readonly vertexIds?: readonly string[]
  },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'brush', opts)
  const errors: string[] = []
  if (!Number.isFinite(spec.radius) || !(spec.radius > 0)) errors.push(`brush radius must be > 0, got ${spec.radius}`)
  if (!Number.isFinite(spec.strength) || spec.strength < 0 || spec.strength > 1) errors.push(`brush strength must be in [0,1], got ${spec.strength}`)
  const targetSum = spec.target.reduce((s, i) => s + Math.max(0, i.weight), 0)
  if (!(targetSum > EPS)) errors.push('brush target weights sum to zero (would unbind)')
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const positions = rigSpaceVertexPositions(document, partId)
  const priorById = new Map((ctx.record?.rows ?? []).map((r) => [r.vertexId, r]))
  const falloff = spec.falloff ?? 'smooth'
  const proposals: ProposalMap = new Map()
  for (const id of targets) {
    const point = positions.get(id) ?? { x: 0, y: 0, z: 0 }
    let best = 0
    for (const stamp of spec.stamps) best = Math.max(best, falloffValue(len(sub(point, stamp)), spec.radius, falloff))
    if (best <= EPS || targetSum <= EPS) continue
    const alpha = spec.strength * best
    const combined = new Map<string, number>()
    for (const inf of priorById.get(id)?.influences ?? []) combined.set(inf.joint, (1 - alpha) * inf.weight)
    for (const inf of spec.target) combined.set(inf.joint, (combined.get(inf.joint) ?? 0) + alpha * (inf.weight / targetSum))
    setProposal(proposals, id, [...combined.entries()])
  }
  return ctx.finish(proposals, errors)
}

export function previewNormalize(
  document: ProjectDocument, partId: string,
  spec: { readonly vertexIds?: readonly string[] },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'normalize', opts)
  const errors: string[] = []
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const proposals: ProposalMap = new Map()
  for (const id of targets) {
    const row = ctx.record?.rows.find((r) => r.vertexId === id)
    if (row) setProposal(proposals, id, row.influences.map((i) => [i.joint, i.weight] as const))
  }
  return ctx.finish(proposals, errors)
}

/** Face-adjacency map (sorted neighbor ids per vertex). */
export function vertexAdjacency(document: ProjectDocument, partId: string): Map<string, string[]> {
  const part = document.parts.find((p) => p.id === partId)
  const adj = new Map<string, Set<string>>()
  const link = (a: string, b: string) => {
    if (a === b) return
    if (!adj.has(a)) adj.set(a, new Set())
    if (!adj.has(b)) adj.set(b, new Set())
    adj.get(a)!.add(b); adj.get(b)!.add(a)
  }
  for (const face of part?.mesh.faces ?? []) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) link(ids[i]!, ids[(i + 1) % ids.length]!)
  }
  return new Map([...adj.entries()].map(([k, v]) => [k, [...v].sort(byName)]))
}

export function previewSmooth(
  document: ProjectDocument, partId: string,
  spec: { readonly vertexIds?: readonly string[]; readonly factor?: number },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'smooth', opts)
  const errors: string[] = []
  const factor = spec.factor ?? 0.5
  if (!Number.isFinite(factor) || factor < 0 || factor > 1) errors.push(`smooth factor must be in [0,1], got ${factor}`)
  const targets = vertexTargets(ctx, spec.vertexIds, errors)
  const adjacency = vertexAdjacency(document, partId)
  const priorById = new Map((ctx.record?.rows ?? []).map((r) => [r.vertexId, r]))
  const disconnected: string[] = []
  const proposals: ProposalMap = new Map()
  for (const id of targets) {
    const neighbors = adjacency.get(id) ?? []
    const self = priorById.get(id)
    if (!self || neighbors.length === 0) { disconnected.push(id); continue }
    const avg = new Map<string, number>()
    let count = 0
    for (const nId of neighbors) {
      const row = priorById.get(nId)
      if (!row) continue
      count += 1
      for (const inf of row.influences) avg.set(inf.joint, (avg.get(inf.joint) ?? 0) + inf.weight / neighbors.length)
    }
    if (count === 0) { disconnected.push(id); continue }
    const combined = new Map<string, number>()
    for (const inf of self.influences) combined.set(inf.joint, (combined.get(inf.joint) ?? 0) + (1 - factor) * inf.weight)
    for (const [j, w] of avg) combined.set(j, (combined.get(j) ?? 0) + factor * w)
    setProposal(proposals, id, [...combined.entries()])
  }
  return ctx.finish(proposals, errors, [], disconnected)
}

// ── Mirror (explicit maps only) ────────────────────────────────────────────

export interface MirrorPair {
  readonly sourceVertexId: string
  readonly targetVertexId: string
}

/** Validate an explicit mirror map; returns refusal reasons (ambiguity included). */
export function validateMirrorMap(
  pairs: readonly MirrorPair[],
  bindingMap: Readonly<Record<string, string>>,
  palette: readonly SkinPaletteJoint[],
  sourceVertexIds?: readonly string[],
): string[] {
  const errors: string[] = []
  const paletteNames = new Set(palette.map((j) => j.bindingName))
  const seenSource = new Map<string, number>(), seenTarget = new Map<string, number>()
  for (const p of pairs) {
    seenSource.set(p.sourceVertexId, (seenSource.get(p.sourceVertexId) ?? 0) + 1)
    seenTarget.set(p.targetVertexId, (seenTarget.get(p.targetVertexId) ?? 0) + 1)
    void paletteNames
  }
  for (const [id, n] of seenSource) if (n > 1) errors.push(`ambiguous mirror: source vertex "${id}" maps ${n} times`)
  for (const [id, n] of seenTarget) if (n > 1) errors.push(`ambiguous mirror: target vertex "${id}" is claimed ${n} times`)
  for (const [from, to] of Object.entries(bindingMap)) {
    if (!paletteNames.has(from)) errors.push(`mirror binding map source "${from}" is not a registered binding`)
    if (!paletteNames.has(to)) errors.push(`mirror binding map target "${to}" is not a registered binding`)
  }
  if (sourceVertexIds !== undefined) {
    const mapped = new Set(pairs.map((p) => p.sourceVertexId))
    for (const id of sourceVertexIds) if (!mapped.has(id)) errors.push(`ambiguous mirror: selected vertex "${id}" has no explicit counterpart pair`)
  }
  return errors
}

export function previewMirrorWeights(
  document: ProjectDocument, partId: string,
  spec: {
    readonly pairs: readonly MirrorPair[]
    readonly bindingMap: Readonly<Record<string, string>>
    /** Source vertices to mirror (repair region); targets are written. */
    readonly sourceVertexIds: readonly string[]
  },
  opts: WeightAuthoringOptions,
): WeightEditPreview {
  const ctx = baseContext(document, partId, 'mirror', opts)
  const errors: string[] = []
  const palette = ctx.palette ?? []
  errors.push(...validateMirrorMap(spec.pairs, spec.bindingMap, palette, spec.sourceVertexIds))
  const known = new Set(ctx.partOrder)
  for (const p of spec.pairs) {
    if (!known.has(p.sourceVertexId)) errors.push(`mirror pair source "${p.sourceVertexId}" is not a vertex of part "${partId}"`)
    if (!known.has(p.targetVertexId)) errors.push(`mirror pair target "${p.targetVertexId}" is not a vertex of part "${partId}"`)
  }
  const priorById = new Map((ctx.record?.rows ?? []).map((r) => [r.vertexId, r]))
  const bySource = new Map(spec.pairs.map((p) => [p.sourceVertexId, p.targetVertexId] as const))
  const proposals: ProposalMap = new Map()
  const ambiguous: string[] = []
  for (const sourceId of spec.sourceVertexIds) {
    const targetId = bySource.get(sourceId)
    const sourceRow = priorById.get(sourceId)
    if (targetId === undefined || sourceRow === undefined) { ambiguous.push(sourceId); continue }
    const entries: [string, number][] = []
    let missing: string | null = null
    for (const inf of sourceRow.influences) {
      const mapped = spec.bindingMap[inf.joint]
      if (mapped === undefined) { missing = inf.joint; break }
      entries.push([mapped, inf.weight])
    }
    if (missing !== null) {
      ambiguous.push(sourceId)
      errors.push(`mirror of "${sourceId}" needs binding "${missing}" in the explicit bindingMap`)
      continue
    }
    setProposal(proposals, targetId, entries)
  }
  // Targets are the changed vertices: provenance must authorize them too
  // (callers list both sides), enforced by the finalizer coverage check.
  return ctx.finish(proposals, errors, ambiguous)
}

// ── Heatmap ────────────────────────────────────────────────────────────────

export interface WeightHeatmapEntry {
  readonly vertexId: string
  readonly joint: string
  /** Scalar influence 0..1 for the focus joint. */
  readonly value: number
  readonly color: readonly [number, number, number]
}

/** Deterministic blue→cyan→green→yellow→red ramp. */
export function heatRampColor(t: number): readonly [number, number, number] {
  const x = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0))
  const stops: readonly (readonly [number, number, number])[] = [
    [30, 60, 200], [30, 180, 220], [60, 200, 90], [240, 210, 40], [220, 40, 30],
  ]
  const pos = x * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(pos))
  const f = pos - i
  const a = stops[i]!, b = stops[i + 1]!
  return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)]
}

export function weightHeatmap(
  document: ProjectDocument, partId: string, focusJoint: string,
): WeightHeatmapEntry[] {
  const record = skinRecordFor(document, partId)
  if (record === undefined) return []
  const part = document.parts.find((p) => p.id === partId)
  const byId = new Map(record.rows.map((r) => [r.vertexId, r]))
  const ids: readonly string[] = part?.mesh.vertices.map((v) => v.id) ?? record.rows.map((r) => r.vertexId)
  return ids.map((vertexId) => {
    const value = byId.get(vertexId)?.influences.find((i) => i.joint === focusJoint)?.weight ?? 0
    return { vertexId, joint: focusJoint, value, color: heatRampColor(value) }
  })
}

/** Rows for one vertex (heatmap/numeric display), or undefined when unbound. */
export function weightRowFor(document: ProjectDocument, partId: string, vertexId: string): WeightRow | undefined {
  return skinRecordFor(document, partId)?.rows.find((r) => r.vertexId === vertexId)
}
