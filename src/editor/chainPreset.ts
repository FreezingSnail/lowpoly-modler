/**
 * X18 trial: reusable Auto Bone chain presets + symmetric (mirrored) chain
 * draft planning. Built only on the landed B1–B5 fit machinery in
 * `./autoBone` (`bodyFit`, `straightChain`, `curvedChain`, `bonePlan`,
 * `rigBody`). No new fitting engine, no full-body recognition, no skinning.
 *
 * A preset captures one confirmed fit (count, axis, curve flag, landmark
 * points normalized to their source bounds, and per-unit assignment roles)
 * and reapplies it to a new selection by mapping the landmarks onto that
 * selection's bounds, then re-running the existing fit planner. A mirror
 * draft reflects a confirmed chain's points across an explicit plane,
 * assigns existing parts on the other side to the mirrored bones, and
 * reports blockers instead of committing anything. Applying either result
 * goes through `rigBody` in one edit, so rejection/failure leaves the
 * original rig untouched.
 */
import {
  axes, bodyFit, bonePlan, curvedChain, rigBody, type BoneAxis,
} from './autoBone'
import { findNode } from './groupNodes'
import { computeWorldVertexBounds as computeNodesBounds } from '../viewport/dropToGround'
import type { CatalogJointDefinition } from './propCatalogRigs'
import type { ProjectDocument, Vec3 } from './document'

export type FitStatus = 'ready' | 'needs-review' | 'rejected'

type Fit = ReturnType<typeof bodyFit>

/**
 * Illustrative analyst step counts counted from the actual UI flows
 * (manual second-side fit vs preset/mirror apply). NOT measured timing
 * and NOT measured error rates: no live session has been run for this
 * trial, so these counts are documentation, not evidence.
 */
export const CHAIN_FIT_STEP_COMPARISON = {
  manualSecondSide: [
    'select branch parts', 'open Auto Bone', 'set axis/count/direction',
    'place endpoints or pins', 'review assignments', 'test bend', 'apply',
  ],
  presetApply: ['apply named preset', 'review one preview', 'apply'],
  mirrorApply: ['preview mirrored draft', 'correct counterpart if flagged', 'apply'],
} as const

export const manualFitSteps = CHAIN_FIT_STEP_COMPARISON.manualSecondSide.length
export const presetFitSteps = CHAIN_FIT_STEP_COMPARISON.presetApply.length

const finite = (v: number) => Number.isFinite(v)
const dist2 = (a: Vec3, b: Vec3) => axes.reduce((d, ax) => d + (a[ax] - b[ax]) ** 2, 0)

/* ------------------------------------------------------------------ */
/* Preset capture / apply                                              */
/* ------------------------------------------------------------------ */

export interface ChainPreset {
  version: 1
  name: string
  count: number
  axis: BoneAxis
  curve: boolean
  /** Informational: landmarks are already stored in chain order. */
  reverse: boolean
  /** count+1 landmark points, each axis normalized 0..1 over source bounds. */
  landmarks: readonly Vec3[]
  /** Per unit (sorted by center along `axis`): bone index or null if left out. */
  assignmentRoles: readonly (number | null)[]
}

export interface ChainPresetApplication {
  status: FitStatus
  reasons: string[]
  fit?: Fit
  points?: Vec3[]
  chain?: CatalogJointDefinition[]
  axis?: BoneAxis
  count?: number
}

export function captureChainPreset(input: {
  name: string
  fit: Fit
  points: readonly Vec3[]
  chain: readonly CatalogJointDefinition[]
  axis: BoneAxis
  curve: boolean
  reverse?: boolean
}): ChainPreset {
  const name = input.name.trim()
  if (!name) throw new Error('chain-preset-name-required: give the preset a name.')
  if (input.points.length < 2 || input.points.length > 33)
    throw new Error('chain-preset-landmarks-invalid: a preset needs 2–33 landmark points.')
  for (const p of input.points)
    if (!axes.every(a => finite(p[a]))) throw new Error('chain-preset-landmarks-invalid: non-finite landmark.')
  const { bounds } = input.fit
  const landmarks = input.points.map(p => {
    const out = {} as Vec3
    for (const a of axes) out[a] = bounds.size[a] > 1e-9 ? (p[a] - bounds.min[a]) / bounds.size[a] : 0.5
    return out
  })
  const sorted = [...input.fit.units].sort((a, b) => a.center[input.axis] - b.center[input.axis])
  const assignmentRoles = sorted.map(unit => {
    const i = input.chain.findIndex(b => b.members.includes(unit.id))
    return i >= 0 ? i : null
  })
  return {
    version: 1, name, count: input.points.length - 1, axis: input.axis,
    curve: input.curve, reverse: input.reverse ?? false, landmarks, assignmentRoles,
  }
}

const isVec3 = (v: unknown): v is Vec3 =>
  !!v && typeof v === 'object' && axes.every(a => finite((v as Vec3)[a]))

function validatePreset(p: ChainPreset): string | null {
  if (!p || typeof p !== 'object') return 'preset-invalid: preset is not an object.'
  if (p.version !== 1) return 'preset-invalid: unsupported preset version.'
  if (typeof p.name !== 'string' || !p.name.trim()) return 'preset-invalid: preset has no name.'
  if (!Number.isInteger(p.count) || p.count < 1 || p.count > 32) return 'preset-invalid: count must be 1–32.'
  if (!(axes as readonly string[]).includes(p.axis)) return 'preset-invalid: axis must be x, y or z.'
  if (typeof p.curve !== 'boolean') return 'preset-invalid: curve must be a boolean.'
  if (typeof p.reverse !== 'boolean') return 'preset-invalid: reverse must be a boolean.'
  if (!Array.isArray(p.landmarks) || p.landmarks.length !== p.count + 1) return 'preset-invalid: landmarks must be count+1 points.'
  if (p.landmarks.some(pt => !isVec3(pt))) return 'preset-invalid: landmark points must be finite {x,y,z} vectors.'
  if (!Array.isArray(p.assignmentRoles)) return 'preset-invalid: assignmentRoles must be an array.'
  if (p.assignmentRoles.some(r => r !== null && !(Number.isInteger(r) && r >= 0 && r < p.count)))
    return 'preset-invalid: assignmentRoles entries must be null or a bone index in [0, count).'
  return null
}

/** Resample normalized landmarks to `count` spans by parameter interpolation. */
function resampleLandmarks(landmarks: readonly Vec3[], count: number): Vec3[] {
  const last = landmarks.length - 1
  return Array.from({ length: count + 1 }, (_, i) => {
    const s = last * i / count
    const j = Math.min(last - 1, Math.floor(s))
    const t = s - j
    const out = {} as Vec3
    for (const a of axes) out[a] = landmarks[j][a] + t * (landmarks[j + 1][a] - landmarks[j][a])
    if (i === count) return { ...landmarks[last] }
    return out
  })
}

export function applyChainPreset(
  doc: ProjectDocument, ids: readonly string[], preset: ChainPreset,
  opts?: { count?: number },
): ChainPresetApplication {
  // Never throws on a stored (possibly corrupt) preset: always a rejected draft.
  try {
    return applyChainPresetValidated(doc, ids, preset, opts)
  } catch (e) {
    return { status: 'rejected', reasons: [`preset-invalid: ${e instanceof Error ? e.message : String(e)}`] }
  }
}

function applyChainPresetValidated(
  doc: ProjectDocument, ids: readonly string[], preset: ChainPreset,
  opts?: { count?: number },
): ChainPresetApplication {
  const invalid = validatePreset(preset)
  if (invalid) return { status: 'rejected', reasons: [invalid] }
  let fit: Fit
  try { fit = bodyFit(doc, ids) } catch (e) {
    return { status: 'rejected', reasons: [`missing-fit-target: ${e instanceof Error ? e.message : String(e)}`] }
  }
  const reasons: string[] = []
  const count = opts?.count ?? preset.count
  if (!Number.isInteger(count) || count < 1 || count > 32)
    return { status: 'rejected', reasons: ['preset-invalid: count must be 1–32.'], fit }
  const axis: BoneAxis = fit.bounds.size[preset.axis] >= 1e-6 ? preset.axis : fit.axis
  if (axis !== preset.axis) reasons.push(`axis-fallback: preset axis ${preset.axis} has no extent here; using ${axis}.`)
  let points: Vec3[]
  if (preset.curve && fit.units.length > 1) {
    const fitted = curvedChain(fit, count, axis)
    points = fitted.points
    reasons.push('landmark-dropped-needs-review: curved preset refits the path from this selection\'s geometry; stored transverse landmarks were not replayed.')
    if (fitted.uncertain) reasons.push('curve-uncertain: check for gaps or separate limbs before applying.')
  } else {
    const normalized = resampleLandmarks(preset.landmarks, count)
    points = normalized.map(n => {
      const out = {} as Vec3
      for (const a of axes) out[a] = fit.bounds.min[a] + n[a] * fit.bounds.size[a]
      return out
    })
  }
  if (points.some((p, i) => i > 0 && dist2(p, points[i - 1]) < 1e-12)) {
    reasons.push('zero-length-span: preset produced overlapping joints on this selection.')
    return { status: 'rejected', reasons, fit, points, axis, count }
  }
  const chain = bonePlan(fit, points)
  if (opts?.count === undefined && preset.assignmentRoles.length === fit.units.length) {
    const sorted = [...fit.units].sort((a, b) => a.center[preset.axis] - b.center[preset.axis])
    for (const b of chain) b.members = b.members.filter(m => !sorted.some(u => u.id === m))
    sorted.forEach((unit, i) => {
      const role = preset.assignmentRoles[i]
      if (role !== null && role < chain.length) chain[role].members = [...chain[role].members, unit.id]
    })
  } else if (opts?.count !== undefined) {
    reasons.push('assignment-pattern-reset: span count was overridden; stored assignment roles were dropped and nearest-span assignment was used.')
  } else if (preset.assignmentRoles.length !== fit.units.length) {
    reasons.push('assignment-pattern-reset: unit count differs from the preset; nearest-span assignment was used.')
  }
  const status: FitStatus = reasons.length ? 'needs-review' : 'ready'
  return { status, reasons, fit, points, chain, axis, count }
}

/* Preset persistence: versioned localStorage, same pattern as gif presets.
   There is no pre-existing saved-fit-parameter store; this is the trial's. */
export const CHAIN_PRESET_STORAGE_KEY = 'lowpoly-modler:auto-bone-chain-presets:v1'
export const MAX_CHAIN_PRESETS = 32

export interface ChainPresetStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export function browserChainPresetStorage(): ChainPresetStorage | null {
  try {
    const storage = globalThis.localStorage
    return storage ? {
      getItem: k => storage.getItem(k), setItem: (k, v) => storage.setItem(k, v), removeItem: k => storage.removeItem(k),
    } : null
  } catch { return null }
}

export function loadChainPresets(storage: ChainPresetStorage | null): ChainPreset[] {
  if (!storage) return []
  try {
    const raw = JSON.parse(storage.getItem(CHAIN_PRESET_STORAGE_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw.filter((p): p is ChainPreset => !validatePreset(p as ChainPreset))
  } catch { return [] }
}

export function saveChainPreset(
  storage: ChainPresetStorage | null, preset: ChainPreset,
): { presets: ChainPreset[]; error?: string; evicted?: number } {
  const invalid = validatePreset(preset)
  if (invalid) return { presets: [], error: invalid }
  if (!storage) return { presets: [], error: 'preset-storage-unavailable: presets cannot be saved in this environment.' }
  const kept = loadChainPresets(storage).filter(p => p.name !== preset.name)
  const presets = [...kept, preset]
  const evicted = Math.max(0, presets.length - MAX_CHAIN_PRESETS)
  const trimmed = presets.slice(-MAX_CHAIN_PRESETS)
  try { storage.setItem(CHAIN_PRESET_STORAGE_KEY, JSON.stringify(trimmed)) }
  catch { return { presets: [], error: 'preset-storage-unavailable: presets cannot be saved in this environment.' } }
  return { presets: trimmed, ...(evicted ? { evicted } : {}) }
}

/* ------------------------------------------------------------------ */
/* Humanoid template: user-placed landmarks only (no auto-detection)   */
/* ------------------------------------------------------------------ */

export interface LandmarkSegmentTemplate {
  name: string
  /** Normalized start offset (0..1 per axis over the selection bounds). */
  start: Vec3
  /** Normalized tip offset. */
  tip: Vec3
  spans: number
}

/** Landmark *offsets* a user may place explicitly; nothing detects a body.
 * Trial-API-only: the panel does not expose a template picker; users place
 * landmarks through the existing Auto Bone pins and save them as presets. */
export const HUMANOID_LANDMARK_TEMPLATE = {
  version: 1,
  segments: [
    { name: 'spine', start: { x: 0.5, y: 0, z: 0.5 }, tip: { x: 0.5, y: 0.55, z: 0.5 }, spans: 3 },
    { name: 'neck', start: { x: 0.5, y: 0.55, z: 0.5 }, tip: { x: 0.5, y: 0.75, z: 0.5 }, spans: 1 },
    { name: 'left-arm', start: { x: 0.05, y: 0.5, z: 0.5 }, tip: { x: 0.95, y: 0.5, z: 0.5 }, spans: 2 },
    { name: 'right-arm', start: { x: 0.95, y: 0.5, z: 0.5 }, tip: { x: 0.05, y: 0.5, z: 0.5 }, spans: 2 },
  ] as readonly LandmarkSegmentTemplate[],
} as const

/**
 * Build a preset from one user-placed landmark segment. The caller must
 * supply the actual start/tip the user placed; the template only supplies
 * default normalized offsets to start from. No body is auto-detected.
 */
export function presetFromUserLandmarks(input: {
  name: string
  fit: Fit
  start: Vec3
  tip: Vec3
  count?: number
  axis?: BoneAxis
  curve?: boolean
}): ChainPreset {
  if (!axes.every(a => finite(input.start[a]) && finite(input.tip[a])))
    throw new Error('landmarks-required: place a start and tip landmark first.')
  const count = input.count ?? 2
  const axis = input.axis ?? input.fit.axis
  const points = Array.from({ length: count + 1 }, (_, i) => {
    const t = i / count
    const out = {} as Vec3
    for (const a of axes) out[a] = input.start[a] + t * (input.tip[a] - input.start[a])
    return out
  })
  const chain = bonePlan(input.fit, points)
  return captureChainPreset({
    name: input.name, fit: input.fit, points, chain, axis, curve: input.curve ?? false,
  })
}

/* ------------------------------------------------------------------ */
/* Symmetric placement: mirror a confirmed chain as a draft            */
/* ------------------------------------------------------------------ */

export interface MirrorPlane { axis: BoneAxis; at: number }

export interface MirrorChainDraft {
  status: FitStatus
  /** Machine-readable failure/warning codes with prose, e.g. `missing-counterpart: …`. */
  reasons: string[]
  plane: MirrorPlane
  /** Mirrored points (source start/tip/midpoints reflected). */
  points: Vec3[]
  /** Draft chain with fresh joint ids, or null when rejected (never commit). */
  chain: CatalogJointDefinition[] | null
  sourceMemberIds: string[]
  targetUnitIds: string[]
  excludedUnitIds: string[]
  /** World centers of target units, for recomputing ambiguity after a correction. */
  targetCenters: Readonly<Record<string, Vec3>>
}

const reflect = (p: Vec3, plane: MirrorPlane): Vec3 => ({ ...p, [plane.axis]: 2 * plane.at - p[plane.axis] })
const sideOf = (v: number, plane: MirrorPlane) => Math.sign(v - plane.at)

export function mirrorChainDraft(input: {
  doc: ProjectDocument
  sourceChain: readonly CatalogJointDefinition[]
  /** Full source points incl. tip; derived by extrapolation when omitted. */
  sourcePoints?: readonly Vec3[]
  plane: MirrorPlane
  candidateIds: readonly string[]
  mirrorIdPrefix?: string
  /**
   * Explicitly confirm cross-body candidate units (all of them with `true`,
   * or the named ids). A confirmed unit IS assignable in the draft, flagged
   * `needs-review` with a `cross-body-confirmed` reason naming it.
   */
  confirmCrossBodyUnit?: boolean | readonly string[]
  /** User-declared sides (-1/+1 along plane axis); checked against geometry. */
  declaredSourceSide?: number
  declaredTargetSide?: number
  /** Relative tie tolerance for ambiguous assignments. Default 1e-6. */
  tieTolerance?: number
}): MirrorChainDraft {
  const { doc, plane } = input
  const reasons: string[] = []
  const blockers: string[] = []
  const sourceMemberIds = input.sourceChain.flatMap(b => [...b.members])
  const points: Vec3[] = []
  if (!axes.includes(plane.axis) || !finite(plane.at)) {
    return {
      status: 'rejected', reasons: ['plane-invalid: choose a finite plane (axis + coordinate).'],
      plane, points, chain: null, sourceMemberIds, targetUnitIds: [], excludedUnitIds: [], targetCenters: {},
    }
  }
  // Source points: explicit points when usable; otherwise derive from the
  // source chain's joint pivots plus an extrapolated tip, so omitting
  // sourcePoints still mirrors the full chain (bones+1 points).
  const jointPivots = input.sourceChain.map(b => b.pivot)
  let pivots: Vec3[]
  if (input.sourcePoints?.length && input.sourcePoints.length >= 2) {
    if (!input.sourcePoints.every(isVec3)) {
      return {
        status: 'rejected', reasons: ['source-points-invalid: source points must be finite {x,y,z} vectors.'],
        plane, points, chain: null, sourceMemberIds, targetUnitIds: [], excludedUnitIds: [], targetCenters: {},
      }
    }
    pivots = [...input.sourcePoints].map(pt => ({ ...pt }))
  } else if (jointPivots.length >= 2 && jointPivots.every(isVec3)) {
    const last = jointPivots.at(-1)!, prev = jointPivots.at(-2)!
    pivots = [...jointPivots.map(pt => ({ ...pt })),
      { x: 2 * last.x - prev.x, y: 2 * last.y - prev.y, z: 2 * last.z - prev.z }]
  } else {
    return {
      status: 'rejected',
      reasons: ['source-chain-too-short: mirror needs at least two source points (give sourcePoints or a chain with 2+ joints).'],
      plane, points, chain: null, sourceMemberIds, targetUnitIds: [], excludedUnitIds: [], targetCenters: {},
    }
  }
  const mirrored = pivots.map(p => reflect(p, plane))
  points.push(...mirrored)

  const sourceSide = sideOf(pivots.reduce((s, p) => s + p[plane.axis], 0) / pivots.length, plane)
  if (sourceSide === 0) blockers.push('source-on-plane: the source chain lies on the mirror plane.')
  if (pivots.some(p => sideOf(p[plane.axis], plane) === -sourceSide && sourceSide !== 0))
    blockers.push('source-straddles-plane: the source chain crosses the plane; choose a plane beside it.')
  if (input.declaredSourceSide !== undefined && Math.sign(input.declaredSourceSide) !== sourceSide)
    blockers.push('swapped-sides: declared source side does not match the source geometry side of the plane.')
  if (input.declaredTargetSide !== undefined && sourceSide !== 0
    && Math.sign(input.declaredTargetSide) !== -sourceSide)
    blockers.push('swapped-sides: declared target side is not opposite the source side.')

  const crossBody = input.candidateIds.filter(id => sourceMemberIds.includes(id))
  const confirmedCrossBody = crossBody.filter(id =>
    input.confirmCrossBodyUnit === true || (Array.isArray(input.confirmCrossBodyUnit) && input.confirmCrossBodyUnit.includes(id)))
  const unconfirmedCrossBody = crossBody.filter(id => !confirmedCrossBody.includes(id))
  if (confirmedCrossBody.length)
    reasons.push(`cross-body-confirmed: ${confirmedCrossBody.join(', ')} belong to the source chain and were made assignable by explicit user confirmation; review before applying.`)
  if (unconfirmedCrossBody.length)
    blockers.push(`cross-body-assignment: ${unconfirmedCrossBody.join(', ')} already belong to the source chain; confirm the unit explicitly to make it assignable.`)
  // Confirmed cross-body units bypass fit eligibility (they are usually inside
  // the committed source rig, which bodyFit rightly rejects) and are added
  // as synthetic units from their world bounds. They skip side/near filters.
  const confirmedUnits: Fit['units'] = []
  for (const id of confirmedCrossBody) {
    const bounds = computeNodesBounds(doc, [id])
    const node = findNode(doc, id)
    if (!bounds || !node) blockers.push(`cross-body-no-geometry: confirmed unit ${id} has no usable bounds.`)
    else confirmedUnits.push({ id, name: node.name, ...bounds })
  }
  const candidateIds = input.candidateIds.filter(id => !sourceMemberIds.includes(id))
  // Geometry-less siblings must not poison the whole fit: skip + note them.
  const fittableIds = candidateIds.filter(id => {
    try { return !!computeNodesBounds(doc, [id]) } catch { return false }
  })
  const skippedGeometry = candidateIds.filter(id => !fittableIds.includes(id))
  if (skippedGeometry.length)
    reasons.push(`skipped-no-geometry: ${skippedGeometry.join(', ')} have no geometry/bounds and were excluded from fitting.`)
  let targetFit: Fit | null = null
  try { targetFit = fittableIds.length ? bodyFit(doc, fittableIds) : null }
  catch (e) { blockers.push(`missing-counterpart: ${e instanceof Error ? e.message : String(e)}`) }
  if (!fittableIds.length && !confirmedUnits.length && !blockers.some(r => r.startsWith('missing-counterpart')))
    blockers.push('missing-counterpart: no candidate parts on the target side.')
  if (confirmedUnits.length && !targetFit) {
    const bounds = computeNodesBounds(doc, confirmedUnits.map(u => u.id))
    if (bounds) targetFit = { units: [], bounds, axis: 'x' }
  }

  const excludedUnitIds: string[] = []
  let targetUnits: Fit['units'] = [...confirmedUnits]
  const wrongSideIds: string[] = []
  const farIds: string[] = []
  if (targetFit) {
    // Keep only units on the opposite side, near the mirrored chain's bounds.
    const lo: Vec3 = { x: Infinity, y: Infinity, z: Infinity }
    const hi: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity }
    for (const p of mirrored) for (const a of axes) { lo[a] = Math.min(lo[a], p[a]); hi[a] = Math.max(hi[a], p[a]) }
    const segMax = Math.max(1e-9, ...mirrored.slice(1).map((p, i) => Math.sqrt(dist2(p, mirrored[i]))))
    for (const unit of targetFit.units) {
      const near = axes.every(a => unit.center[a] >= lo[a] - segMax && unit.center[a] <= hi[a] + segMax)
      const opposite = sourceSide === 0 || sideOf(unit.center[plane.axis], plane) === -sourceSide
      if (!opposite) { excludedUnitIds.push(unit.id); wrongSideIds.push(unit.id); continue }
      if (!near) { excludedUnitIds.push(unit.id); farIds.push(unit.id); continue }
      targetUnits.push(unit)
    }
    if (targetFit.units.length && !targetUnits.length && !confirmedUnits.length) {
      if (farIds.length && !wrongSideIds.length)
        blockers.push(`missing-counterpart-near: ${farIds.join(', ')} lie on the target side but none is near the mirrored chain.`)
      else
        blockers.push('swapped-sides: no candidate part lies on the target side of the plane (landmarks may be L/R swapped).')
    } else if (excludedUnitIds.length)
      reasons.push(`excluded-non-counterparts: ${excludedUnitIds.join(', ')} are not near the mirrored chain.`)
    // Single plain parent for the target units (confirmed cross-body units
    // excluded: their parents belong to the source rig by definition).
    const parents = new Set(targetUnits
      .filter(u => !confirmedCrossBody.includes(u.id))
      .map(u => findNode(doc, u.id)?.parentGroupId ?? null))
    if (parents.size > 1)
      blockers.push(`mixed-parents: candidate parts span ${parents.size} parents (${[...parents].map(p => p ?? '<root>').join(', ')}); rigBody requires one assembly — narrow the candidates.`)
    if (targetUnits.some(u => sideOf(u.center[plane.axis], plane) === 0))
      blockers.push('target-straddles-plane: a candidate part lies on the plane; narrow the selection.')
  }

  let chain: CatalogJointDefinition[] | null = null
  if (targetFit && targetUnits.length && !blockers.some(r => r.startsWith('swapped-sides'))) {
    const subFit = { ...targetFit, units: targetUnits }
    chain = bonePlan(subFit, mirrored)
    const curve = (() => { try { return curvedChain(subFit, mirrored.length - 1, plane.axis === 'x' ? 'x' : subFit.axis) } catch { return null } })()
    if (curve?.uncertain) reasons.push('curve-uncertain: target side may be branched or gapped; review assignments.')
    // Tie / branch ambiguity: a unit near-equidistant to two span midpoints,
    // or two units sharing one center contesting a bone while a bone is empty.
    const mids = mirrored.slice(0, -1).map((p, i) => ({
      x: (p.x + mirrored[i + 1].x) / 2, y: (p.y + mirrored[i + 1].y) / 2, z: (p.z + mirrored[i + 1].z) / 2,
    }))
    const tie = input.tieTolerance ?? 1e-6
    for (const unit of targetUnits) {
      const ds = mids.map(m => dist2(unit.center, m)).sort((a, b) => a - b)
      if (ds.length > 1 && ds[1] - ds[0] <= tie * Math.max(1, ds[0]))
        reasons.push(`ambiguous-assignment: ${unit.id} is equidistant to two mirrored bones.`)
    }
    const emptyBones = chain.filter(b => !b.members.length)
    const crowded = chain.filter(b => b.members.length > 1)
    if (emptyBones.length && crowded.length)
      blockers.push(`branched-ambiguous: ${crowded.flatMap(b => [...b.members]).join(', ')} crowd one bone while ${emptyBones.map(b => b.name).join(', ')} has no counterpart; correct one counterpart or narrow the branch.`)
    else if (emptyBones.length)
      blockers.push(`missing-counterpart: mirrored bone(s) ${emptyBones.map(b => b.name).join(', ')} have no target part (asymmetric or missing limb).`)
    if (targetUnits.length < sourceMemberIds.length)
      reasons.push(`asymmetric-counts: source has ${sourceMemberIds.length} member(s), target side ${targetUnits.length}.`)
    // Fresh joint ids + names; never reuse source joint ids.
    const prefix = (input.mirrorIdPrefix ?? 'mirror').replace(/[^A-Za-z0-9._-]/g, '') || 'mirror'
    chain = chain.map((b, i) => ({
      id: `${prefix}-${i + 1}`, name: `${b.name} mirror`, pivot: b.pivot,
      members: [...b.members], ...(i ? { parent: `${prefix}-${i}` } : {}),
    }))
  }
  const allReasons = [...blockers, ...reasons]
  if (blockers.length || !chain) {
    // Keep a built chain on rejected drafts so one counterpart can be
    // corrected (and re-evaluated); `applyMirroredChain` still refuses it.
    return {
      status: 'rejected', reasons: allReasons.length ? allReasons : ['missing-counterpart: no valid mirrored assignment.'],
      plane, points, chain, sourceMemberIds,
      targetUnitIds: targetUnits.map(u => u.id), excludedUnitIds,
      targetCenters: Object.fromEntries(targetUnits.map(u => [u.id, { ...u.center }])),
    }
  }
  return {
    status: reasons.length ? 'needs-review' : 'ready', reasons: allReasons,
    plane, points, chain, sourceMemberIds,
    targetUnitIds: targetUnits.map(u => u.id), excludedUnitIds,
    targetCenters: Object.fromEntries(targetUnits.map(u => [u.id, { ...u.center }])),
  }
}

/** Move one target unit to another mirrored bone (the "correct one counterpart" step). */
export function reassignMirroredDraft(
  draft: MirrorChainDraft, unitId: string, boneIndex: number,
): MirrorChainDraft {
  if (!draft.chain) return draft
  if (!draft.targetUnitIds.includes(unitId)) return {
    ...draft, status: 'rejected',
    reasons: [...draft.reasons, `unknown-counterpart: ${unitId} is not a target unit of this draft.`],
  }
  if (boneIndex < 0 || boneIndex >= draft.chain.length) return {
    ...draft, status: 'rejected',
    reasons: [...draft.reasons, 'assignment-invalid: bone index out of range.'],
  }
  const chain = draft.chain.map((b, i) => ({
    ...b,
    members: [...b.members.filter(m => m !== unitId), ...(i === boneIndex ? [unitId] : [])],
  }))
  // Recompute assignment-derived reasons from the moved chain, so a no-op or
  // wrong correction keeps naming the still-empty bone(s).
  const derived = (r: string) =>
    /^(missing-counterpart|missing-counterpart-near|branched-ambiguous|ambiguous-assignment|asymmetric-counts|curve-uncertain)/.test(r)
  const reasons = draft.reasons.filter(r => !derived(r))
  const emptyBones = chain.filter(b => !b.members.length)
  const crowded = chain.filter(b => b.members.length > 1)
  if (emptyBones.length && crowded.length)
    reasons.push(`branched-ambiguous: ${crowded.flatMap(b => [...b.members]).join(', ')} crowd one bone while ${emptyBones.map(b => b.name).join(', ')} has no counterpart; correct one counterpart or narrow the branch.`)
  else if (emptyBones.length)
    reasons.push(`missing-counterpart: mirrored bone(s) ${emptyBones.map(b => b.name).join(', ')} have no target part (asymmetric or missing limb).`)
  // Recompute tie ambiguity from stored centers vs mirrored segment midpoints.
  const pts = draft.points
  if (pts.length >= 3 && draft.targetCenters) {
    const mids = pts.slice(0, -1).map((pt, i) => ({
      x: (pt.x + pts[i + 1].x) / 2, y: (pt.y + pts[i + 1].y) / 2, z: (pt.z + pts[i + 1].z) / 2,
    }))
    for (const [id, center] of Object.entries(draft.targetCenters)) {
      const ds = mids.map(m => dist2(center, m)).sort((a, b) => a - b)
      if (ds.length > 1 && ds[1] - ds[0] <= 1e-6 * Math.max(1, ds[0]))
        reasons.push(`ambiguous-assignment: ${id} is equidistant to two mirrored bones.`)
    }
  }
  const otherBlockers = reasons.filter(r =>
    /^(swapped-sides|source-|target-straddles-plane|cross-body-assignment|plane-invalid|missing-counterpart|branched-ambiguous|mixed-parents)/.test(r))
  return {
    ...draft, chain, reasons,
    status: emptyBones.length || otherBlockers.length ? 'rejected'
      : reasons.length ? 'needs-review' : 'ready',
  }
}

/** Single-commit apply of a non-rejected mirrored draft through the existing planner. */
export function applyMirroredChain(doc: ProjectDocument, draft: MirrorChainDraft, rootId: string): ProjectDocument {
  if (draft.status === 'rejected' || !draft.chain)
    throw new Error(`mirrored chain rejected: ${draft.reasons.join(' ')}`)
  return rigBody(doc, rootId, draft.chain)
}

/**
 * Commit a source chain and its mirrored draft as ONE edit: the two
 * `rigBody` results are composed inside a single reducer, so one
 * `EditorSession.apply` records one undo step for both sides. `rigBody`
 * is pure, so a rejected draft throws before anything is committed and
 * the original document is untouched.
 */
export function applySourceAndMirror(
  doc: ProjectDocument,
  sourceChain: readonly CatalogJointDefinition[],
  draft: MirrorChainDraft,
  sourceRootId: string,
  mirrorRootId: string,
): ProjectDocument {
  if (draft.status === 'rejected' || !draft.chain)
    throw new Error(`mirrored chain rejected: ${draft.reasons.join(' ')}`)
  return applyChainPair(doc, sourceChain, draft.chain, sourceRootId, mirrorRootId)
}

/** Compose source + mirror `rigBody` edits; the caller wraps this in one session edit. */
export function applyChainPair(
  doc: ProjectDocument,
  sourceChain: readonly CatalogJointDefinition[],
  mirrorChain: readonly CatalogJointDefinition[],
  sourceRootId: string,
  mirrorRootId: string,
): ProjectDocument {
  return rigBody(rigBody(doc, sourceRootId, [...sourceChain]), mirrorRootId, [...mirrorChain])
}
