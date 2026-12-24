/**
 * V1: cancellable deterministic validation matrix over interchangeable
 * module assemblies (one family + module catalog).
 *
 * Generates nominal / boundary / pairwise / explicit / full configurations,
 * validates slot contracts (kind, family, rig/layout, bindings, pairwise
 * and joint N-way incompatibilities), then reuses R6 delivery check
 * (`planGameDeliveryCheck`) and A2 animated clearance
 * (`reviewAnimatedClearance`) on caller-assembled documents per clip.
 *
 * Honesty rules: discrete samples never claim exhaustive temporal
 * coverage; a pairwise-only run explicitly does NOT cover 3-way tuples;
 * budget truncation / cancellation leaves an exact named untested
 * remainder and a partial (never complete) status; unavailable engine
 * evidence is `incomplete`, never a pass.
 */
import type { ProjectDocument } from './document'
import { planGameDeliveryCheck, type GameDeliveryCheckResult } from '../scripting/gameDeliveryCheck'
import { reviewAnimatedClearance, AnimatedClearanceError } from './animatedClearanceReview'
import type { WeightedModuleKind } from './weightedModule'
import type { RigSlotKind } from './sharedRig'

export type VariantSelection = Readonly<Record<string, string | null>>

export interface VariantSlotContract {
  id: string
  anchorBinding?: string
  allowedKinds: readonly RigSlotKind[]
  required: boolean
  allowedBindings?: readonly string[]
}

export interface VariantModuleContract {
  id: string
  slotId: string
  kind: WeightedModuleKind
  familyId: string
  /** Rig identity the module was authored against (rig-mismatch check). */
  rigId?: string
  layoutDigest?: string
  revision: string | number
  bindings?: readonly string[]
  partIds?: readonly string[]
  incompatibleWithModuleIds?: readonly string[]
}

export interface VariantJointConflict {
  id: string
  moduleIds: readonly string[]
  message?: string
}

export interface VariantCatalog {
  familyId: string
  rigId?: string
  layoutDigest?: string
  sourceRevision?: string | number
  slots: readonly VariantSlotContract[]
  modules: readonly VariantModuleContract[]
  jointConflicts?: readonly VariantJointConflict[]
}

export interface VariantClipSampling {
  clipId: string
  start?: number
  end?: number
  /** Frame step; keys/markers/seams in range are always sampled (A2). */
  step: number
  clearance?: number
  tolerance?: number
  maxSamples?: number
  maxPairFrames?: number
}

export type VariantStrategy = 'nominal' | 'boundary' | 'pairwise' | 'full' | 'explicit'

export interface VariantMatrixRequest {
  catalog: VariantCatalog
  strategies?: readonly VariantStrategy[]
  explicitTuples?: readonly VariantSelection[]
  clips: readonly VariantClipSampling[]
  /** Assemble the document for a structurally-valid configuration. */
  assembleDocument?: (selection: VariantSelection) => ProjectDocument | null
  /** Extra caller validator (e.g. engine adapter report); issues merged. */
  validateConfiguration?: (selection: VariantSelection, catalog: VariantCatalog) => readonly VariantIssueInput[]
  /** Opaque caller criteria folded into the case cache key (validator/delivery/engine gates). */
  validationCriteria?: string
  delivery?: { profile?: 'legacy' | 'game'; engineVerified?: boolean; engineName?: string; rootGroupId?: string | null }
  clearance?: boolean
  /** Max configuration×clip cases actually executed. Remainder is named untested. */
  maxCases?: number
}

export interface VariantIssueInput {
  code: string
  severity?: VariantIssueSeverity
  message: string
  moduleIds?: readonly string[]
  partIds?: readonly string[]
  clipId?: string
  frame?: number | null
}
export type VariantIssueSeverity = 'error' | 'warning' | 'info'
export interface VariantIssue extends VariantIssueInput {
  severity: VariantIssueSeverity
  caseId: string | null
  configurationKey: string
}
export type VariantCaseStatus = 'passed' | 'failed' | 'invalid' | 'incomplete' | 'untested' | 'cancelled'
export type VariantMatrixScope = 'full' | 'subset' | 'recheck'
export interface VariantStoppedSearch {
  reason: string
  afterCaseIndex: number
  caseId?: string
  configurationKey?: string
  clipId?: string
  /** Human/machine-readable budget limit that stopped the search, when known. */
  limit?: string
  /** Work actually visited (e.g. exact pair-frames tested) before stopping. */
  visited?: number
  /** Frames named untested because of this stop. */
  untestedFrames?: number[]
  /** Case ids named untested because of this stop. */
  untestedCaseIds?: string[]
}
export interface VariantReproduction {
  clipId: string
  frame: number | null
  partIds: string[]
  offenderModuleId: string | null
  replayLink: string
}
export interface VariantCase {
  caseId: string
  configurationKey: string
  selection: VariantSelection
  strategies: VariantStrategy[]
  clipId: string
  status: VariantCaseStatus
  /** Frames actually sampled AND fully tested by A2 (sampled minus untested). */
  testedFrames: number[]
  /** Frames A2 actually sampled (empty when A2 never ran). */
  sampledFrames: number[]
  /** Intended/sampled frames explicitly NOT tested (truncated, skipped, unavailable). */
  untestedFrames: number[]
  issues: VariantIssue[]
  reproduction: VariantReproduction | null
  cacheHit: boolean
  cacheKey: string
}
export interface VariantMatrixReport {
  kind: 'variant-matrix-validation'
  familyId: string
  catalogHash: string
  /** Combinatorial denominator of the whole catalog (0 when a required slot has no modules / no slots). */
  denominator: number
  configurationsConsidered: number
  /** 'full' for a whole-catalog run; 'subset'/'recheck' when only selected cases ran. */
  scope: VariantMatrixScope
  /** Executed case pairs in THIS report (subset reports never claim catalog totals). */
  executedCasePairs: number
  catalogCasePairs: number
  executedConfigurations: number
  catalogConfigurations: number
  status: 'complete' | 'partial' | 'cancelled' | 'incomplete' | 'empty' | 'subset' | 'recheck'
  counts: { configurations: number; casePairs: number; tested: number; passed: number; failed: number; invalid: number; incomplete: number; untested: number; cacheHits: number }
  includedConfigurationKeys: string[]
  /** In-scope configurations excluded (e.g. invalid). Unexecuted out-of-scope configs are NOT here. */
  excludedConfigurationKeys: string[]
  /** Out-of-scope configurations never executed (subset/recheck only; [] for full runs). */
  unexecutedConfigurationKeys: string[]
  untestedCaseIds: string[]
  cases: VariantCase[]
  issues: VariantIssue[]
  coverage: {
    strategies: VariantStrategy[]
    exhaustiveCombinatorial: boolean
    pairwiseOnly: boolean
    exhaustiveTemporal: false
    limitations: string[]
  }
  sampling: VariantClipSampling[]
  stoppedSearches: VariantStoppedSearch[]
  replayLinks: string[]
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
function fnv(s: string): string { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 } return h.toString(16).padStart(8, '0') }

export function variantConfigurationKey(sel: VariantSelection): string {
  return Object.keys(sel).sort(cmp).map((k) => `${k}=${sel[k] ?? '∅'}`).join(';')
}
export function variantCaseId(configurationKey: string, clipId: string, sampling: VariantClipSampling): string {
  const s = `${clipId}|${sampling.start ?? ''}|${sampling.end ?? ''}|${sampling.step}|${sampling.clearance ?? ''}|${sampling.tolerance ?? ''}`
  return `case:${fnv(`${configurationKey}#${s}`)}:${fnv(s)}`
}
export function variantReplayLink(caseId: string, frame?: number | null): string {
  return `modler://variant-matrix/${caseId}${frame != null ? `?frame=${frame}` : ''}`
}
export function variantCatalogHash(c: VariantCatalog): string {
  return fnv(JSON.stringify({ f: c.familyId, r: c.rigId ?? '', l: c.layoutDigest ?? '', s: String(c.sourceRevision ?? ''),
    slots: [...c.slots].sort((a, b) => cmp(a.id, b.id)), modules: [...c.modules].sort((a, b) => cmp(a.id, b.id)), j: c.jointConflicts ?? [] }))
}
export function variantCaseCacheKey(catalog: VariantCatalog, sel: VariantSelection, clip: VariantClipSampling, criteria = ''): string {
  const byId = new Map(catalog.modules.map((m) => [m.id, m]))
  const parts = Object.keys(sel).sort(cmp).map((slot) => { const id = sel[slot]; const m = id ? byId.get(id) : undefined; return `${slot}=${id ?? '∅'}@${m ? `${String(m.revision)}:${m.slotId}:${m.kind}:${m.familyId}:${m.rigId ?? ''}:${m.layoutDigest ?? ''}:${[...(m.bindings ?? [])].sort(cmp).join(',')}:${[...(m.incompatibleWithModuleIds ?? [])].sort(cmp).join(',')}:${[...(m.partIds ?? [])].sort(cmp).join(',')}` : ''}` })
  // ALL criteria that affect a verdict fold in: slot contracts (anchor/bindings/kinds),
  // joint conflicts, modules' structural fields, clip sampling incl. budgets, and the
  // caller `criteria` string (delivery profile, clearance on/off, custom validator…).
  const slots = [...catalog.slots].sort((a, b) => cmp(a.id, b.id)).map((s) => `${s.id}:${s.required ? 1 : 0}:${[...s.allowedKinds].sort(cmp).join(',')}:${s.anchorBinding ?? ''}:${[...(s.allowedBindings ?? [])].sort(cmp).join(',')}`)
  const joints = [...(catalog.jointConflicts ?? [])].sort((a, b) => cmp(a.id, b.id)).map((j) => `${j.id}:${[...j.moduleIds].sort(cmp).join(',')}`)
  return fnv([String(catalog.sourceRevision ?? ''), catalog.rigId ?? '', catalog.layoutDigest ?? '', catalog.familyId, ...parts, ...slots, ...joints, criteria, `${clip.clipId}|${clip.start ?? ''}|${clip.end ?? ''}|${clip.step}|${clip.clearance ?? ''}|${clip.tolerance ?? ''}|${clip.maxSamples ?? ''}|${clip.maxPairFrames ?? ''}`].join('#'))
}

/** Per-case cache: changing one module revision only misses its own keys. */
export class VariantMatrixCache {
  private map = new Map<string, Omit<VariantCase, 'cacheHit'>>()
  get(key: string) { return this.map.get(key) }
  set(key: string, v: Omit<VariantCase, 'cacheHit'>) { this.map.set(key, structuredClone(v)) }
  invalidateModule(moduleId: string): number { let n = 0; for (const [k, v] of this.map) if (Object.values(v.selection).includes(moduleId)) { this.map.delete(k); n++ } return n }
  get size() { return this.map.size }
}

interface ConfigEntry { key: string; selection: Record<string, string | null>; strategies: VariantStrategy[] }

function sortedSlots(c: VariantCatalog) { return [...c.slots].sort((a, b) => cmp(a.id, b.id)) }
function modulesFor(c: VariantCatalog, slotId: string) { return c.modules.filter((m) => m.slotId === slotId).sort((x, y) => cmp(x.id, y.id)) }
function optionsFor(c: VariantCatalog, s: VariantSlotContract): (string | null)[] {
  const ids = modulesFor(c, s.id).map((m) => m.id)
  return s.required ? ids : [null, ...ids]
}
function nominalValue(c: VariantCatalog, s: VariantSlotContract): string | null {
  return s.required ? (modulesFor(c, s.id)[0]?.id ?? null) : null
}
export function variantDenominator(catalog: VariantCatalog): number {
  const slots = sortedSlots(catalog)
  if (slots.length === 0) return 0
  // A required slot with zero modules has zero combinations — never fabricate 1.
  return slots.reduce((acc, s) => acc * optionsFor(catalog, s).length, 1)
}

export function generateVariantConfigurations(req: VariantMatrixRequest): { configurations: ConfigEntry[]; denominator: number } {
  const cat = req.catalog, slots = sortedSlots(cat)
  const map = new Map<string, ConfigEntry>()
  const add = (sel: Record<string, string | null>, strat: VariantStrategy) => {
    const full: Record<string, string | null> = {}
    for (const s of slots) full[s.id] = sel[s.id] ?? null
    // Preserve unknown slots from explicit tuples so validation names them.
    for (const k of Object.keys(sel)) if (!(k in full)) full[k] = sel[k]
    const key = variantConfigurationKey(full)
    const e = map.get(key)
    if (e) { if (!e.strategies.includes(strat)) e.strategies.push(strat) } else map.set(key, { key, selection: full, strategies: [strat] })
  }
  const strategies = req.strategies && req.strategies.length ? req.strategies : (['nominal', 'boundary', 'pairwise'] as VariantStrategy[])
  if (slots.length === 0) return { configurations: [], denominator: 0 }
  // Required slot with no modules: zero valid configurations (denominator 0).
  // Never fabricate {slot:null} via nominal/boundary/pairwise/full seeds.
  if (slots.some((s) => s.required && optionsFor(cat, s).length === 0)) return { configurations: [], denominator: 0 }
  const nominal: Record<string, string | null> = Object.fromEntries(slots.map((s) => [s.id, nominalValue(cat, s)]))
  for (const strat of strategies) {
    if (strat === 'nominal') add({ ...nominal }, strat)
    else if (strat === 'boundary') { add({ ...nominal }, strat); for (const s of slots) for (const v of optionsFor(cat, s)) add({ ...nominal, [s.id]: v }, strat) }
    else if (strat === 'pairwise') {
      add({ ...nominal }, strat)
      for (let i = 0; i < slots.length; i++) for (let j = i + 1; j < slots.length; j++)
        for (const vi of optionsFor(cat, slots[i]!)) for (const vj of optionsFor(cat, slots[j]!))
          add({ ...nominal, [slots[i]!.id]: vi, [slots[j]!.id]: vj }, strat)
      if (slots.length === 1) for (const v of optionsFor(cat, slots[0]!)) add({ ...nominal, [slots[0]!.id]: v }, strat)
    } else if (strat === 'full') {
      let combos: Record<string, string | null>[] = [{ ...nominal }]
      // rebuild properly (nominal seed above overwritten below)
      combos = [{}]
      for (const s of slots) { const next: Record<string, string | null>[] = []; for (const base of combos) for (const v of optionsFor(cat, s)) next.push({ ...base, [s.id]: v }); combos = next }
      for (const c of combos) add(c, strat)
    } else if (strat === 'explicit') for (const t of req.explicitTuples ?? []) add({ ...nominal, ...t }, strat)
  }
  // explicitTuples are ALWAYS honored, even when 'explicit' is not listed in strategies.
  if (!strategies.includes('explicit') && req.explicitTuples) for (const t of req.explicitTuples) add({ ...nominal, ...t }, 'explicit')
  const configurations = [...map.values()].sort((a, b) => cmp(a.key, b.key))
  return { configurations, denominator: variantDenominator(cat) }
}

/** Structural (slot/kind/family/rig/bindings/conflict) validation. Pure. */
export function validateVariantSelection(catalog: VariantCatalog, sel: VariantSelection): VariantIssueInput[] {
  const issues: VariantIssueInput[] = []
  const bySlot = new Map(catalog.slots.map((s) => [s.id, s]))
  const byModule = new Map(catalog.modules.map((m) => [m.id, m]))
  const selectedIds = Object.values(sel).filter(Boolean) as string[]
  for (const slotId of Object.keys(sel).sort(cmp)) {
    const slot = bySlot.get(slotId)
    if (!slot) { issues.push({ code: 'unknown-slot', severity: 'error', message: `unknown slot "${slotId}"`, moduleIds: sel[slotId] ? [sel[slotId]!] : [] }); continue }
    const mid = sel[slotId]
    if (mid == null) { if (slot.required) issues.push({ code: 'missing-required-slot', severity: 'error', message: `required slot "${slotId}" has no module`, moduleIds: [] }); continue }
    const mod = byModule.get(mid)
    if (!mod) { issues.push({ code: 'unknown-module', severity: 'error', message: `unknown module "${mid}" for slot "${slotId}"`, moduleIds: [mid] }); continue }
    if (mod.slotId !== slotId) issues.push({ code: 'module-slot-mismatch', severity: 'error', message: `module "${mid}" belongs to slot "${mod.slotId}", not "${slotId}"`, moduleIds: [mid] })
    if (!slot.allowedKinds.includes(mod.kind as RigSlotKind)) issues.push({ code: 'kind-not-allowed', severity: 'error', message: `module "${mid}" kind "${mod.kind}" not allowed in slot "${slotId}" (${slot.allowedKinds.join(',')})`, moduleIds: [mid] })
    if (mod.familyId !== catalog.familyId) issues.push({ code: 'family-mismatch', severity: 'error', message: `module "${mid}" family "${mod.familyId}" != catalog family "${catalog.familyId}"`, moduleIds: [mid] })
    if (catalog.rigId && mod.rigId && mod.rigId !== catalog.rigId) issues.push({ code: 'rig-mismatch', severity: 'error', message: `module "${mid}" rig "${mod.rigId}" != catalog rig "${catalog.rigId}"`, moduleIds: [mid] })
    if (catalog.layoutDigest && mod.layoutDigest && mod.layoutDigest !== catalog.layoutDigest) issues.push({ code: 'rig-mismatch', severity: 'error', message: `module "${mid}" layout "${mod.layoutDigest}" != catalog layout "${catalog.layoutDigest}"`, moduleIds: [mid] })
    if (slot.allowedBindings && mod.bindings) { const bad = mod.bindings.filter((b) => !slot.allowedBindings!.includes(b)); if (bad.length) issues.push({ code: 'binding-not-allowed', severity: 'error', message: `module "${mid}" bindings not allowed in slot "${slotId}": ${bad.join(',')}`, moduleIds: [mid] }) }
    // Anchor presence is checked independently of allowedBindings: a slot with an
    // anchorBinding and no allowedBindings still requires the module to bind it.
    if (slot.anchorBinding && !(mod.bindings ?? []).includes(slot.anchorBinding))
      issues.push({ code: 'anchor-binding-missing', severity: 'error', message: `module "${mid}" does not bind anchor "${slot.anchorBinding}"`, moduleIds: [mid] })
  }
  for (const s of catalog.slots) if (!(s.id in sel) && s.required) issues.push({ code: 'missing-required-slot', severity: 'error', message: `required slot "${s.id}" has no module`, moduleIds: [] })
  const seen = new Set<string>(); const dup = new Set<string>()
  for (const id of selectedIds) { if (seen.has(id)) dup.add(id); seen.add(id) }
  for (const id of [...dup].sort(cmp)) issues.push({ code: 'duplicate-module', severity: 'error', message: `module "${id}" selected more than once`, moduleIds: [id] })
  for (const mid of [...selectedIds].sort(cmp)) { const m = byModule.get(mid); for (const other of [...(m?.incompatibleWithModuleIds ?? [])].sort(cmp))
    if (seen.has(other)) issues.push({ code: 'incompatible-pair', severity: 'error', message: `modules "${mid}" and "${other}" are incompatible`, moduleIds: [mid, other].sort(cmp) }) }
  for (const jc of [...(catalog.jointConflicts ?? [])].sort((a, b) => cmp(a.id, b.id)))
    if (jc.moduleIds.every((id) => seen.has(id))) issues.push({ code: jc.id.startsWith('joint-') ? jc.id : `joint-conflict:${jc.id}`, severity: 'error', message: jc.message ?? `joint conflict ${jc.id}: ${[...jc.moduleIds].sort(cmp).join(' + ')}`, moduleIds: [...jc.moduleIds].sort(cmp) })
  // dedupe + sort deterministically
  const out = new Map<string, VariantIssueInput>()
  for (const i of issues) out.set(`${i.code}|${i.message}|${(i.moduleIds ?? []).join(',')}`, i)
  return [...out.values()].sort((a, b) => cmp(a.code, b.code) || cmp(a.message, b.message))
}

/** Intended (planned) frames for a clip sampling — the untested remainder when A2 never runs. Never claimed as tested. */
function intendedFrames(doc: ProjectDocument | null, clip: VariantClipSampling): number[] {
  const frames = new Set<number>()
  const found = doc?.clips.find((c) => c.id === clip.clipId)
  const start = clip.start ?? 0, end = clip.end ?? found?.endFrame ?? 0
  if (!(clip.step > 0) || end < start) return []
  for (let f = start; f <= end + 1e-9; f += clip.step) frames.add(Math.round(f * 1000) / 1000)
  if (found) for (const t of found.tracks) for (const k of t.keys) if (k.frame >= start && k.frame <= end) frames.add(k.frame)
  return [...frames].sort((a, b) => a - b)
}
function criteriaKey(req: VariantMatrixRequest): string {
  return fnv(JSON.stringify({
    v: req.validationCriteria ?? '', fn: req.validateConfiguration ? fnv(req.validateConfiguration.toString()) : '',
    delivery: req.delivery ?? null, clearance: req.clearance !== false,
  }))
}

function offenderFor(catalog: VariantCatalog, sel: VariantSelection, partIds: readonly string[], explicit?: readonly string[]): string | null {
  if (explicit?.length) return [...explicit].sort(cmp)[0]!
  const byId = new Map(catalog.modules.map((m) => [m.id, m]))
  const hits = Object.values(sel).filter(Boolean).filter((id) => byId.get(id!)?.partIds?.some((p) => partIds.includes(p)))
  return hits.length ? ([...hits] as string[]).sort(cmp)[0]! : null
}

export interface VariantMatrixRunOptions { signal?: AbortSignal; cache?: VariantMatrixCache; onCase?: (c: VariantCase, index: number) => void; onlyCaseIds?: ReadonlySet<string>; scope?: VariantMatrixScope }

export function runVariantMatrix(req: VariantMatrixRequest, opts: VariantMatrixRunOptions = {}): VariantMatrixReport {
  const { configurations, denominator } = generateVariantConfigurations(req)
  const cases: VariantCase[] = []; const stopped: VariantMatrixReport['stoppedSearches'] = []
  const scoped = opts.onlyCaseIds !== undefined
  const scope: VariantMatrixScope = opts.scope ?? (scoped ? 'subset' : 'full')
  const criteria = criteriaKey(req)
  const strategies: VariantStrategy[] = req.strategies && req.strategies.length ? [...req.strategies] : ['nominal', 'boundary', 'pairwise']
  if (req.explicitTuples?.length && !strategies.includes('explicit')) strategies.push('explicit')
  const exhaustive = strategies.includes('full')
  const limitations: string[] = ['Temporal coverage is discrete samples only — never exhaustive']
  if (!exhaustive) limitations.push('Pairwise/nominal/boundary only: 3-way (joint) conflicts may be missed — request strategy "full" or explicit tuples for those combinations')
  if (scoped) limitations.push(`Scoped ${scope} run: only ${opts.onlyCaseIds!.size} selected case(s) executed; all other catalog cases are unexecuted/untested, not passed and not excluded`)
  if (!req.assembleDocument) limitations.push('No assembleDocument supplied: engine (R6/A2) evidence unavailable — cases are incomplete, never passed')
  if (req.clearance === false) limitations.push('Clearance disabled: no frames are tested by A2 (testedFrames empty)')
  if (configurations.length === 0) limitations.push('No configurations generated (empty catalog, required slot with no modules, or empty explicit tuples)')
  if (req.clips.length === 0) limitations.push('No clips sampled: no cases can be executed')
  let executed = 0, cancelled = false
  const maxCases = req.maxCases
  outer: for (const cfg of configurations) {
    const structural = validateVariantSelection(req.catalog, cfg.selection)
    // assemble once per config lazily
    let doc: ProjectDocument | null | undefined; let docErr: string | null = null
    const getDoc = () => { if (doc === undefined) { try { doc = req.assembleDocument ? req.assembleDocument(cfg.selection) : null } catch (e) { doc = null; docErr = e instanceof Error ? e.message : String(e) } } return doc }
    for (const clip of req.clips) {
      if (opts.signal?.aborted) { cancelled = true; stopped.push({ reason: 'cancelled', afterCaseIndex: executed }); break outer }
      const caseId = variantCaseId(cfg.key, clip.clipId, clip)
      const cacheKey = variantCaseCacheKey(req.catalog, cfg.selection, clip, criteria)
      if (opts.onlyCaseIds && !opts.onlyCaseIds.has(caseId)) continue
      if (maxCases !== undefined && executed >= maxCases) { stopped.push({ reason: `budget:maxCases=${maxCases}`, afterCaseIndex: executed }); break outer }
      const cached = opts.cache?.get(cacheKey)
      if (cached) { const c = { ...structuredClone(cached), cacheHit: true }; cases.push(c); executed++; opts.onCase?.(c, executed - 1); continue }
      executed++
      const issues: VariantIssue[] = structural.map((i) => ({ ...i, severity: i.severity ?? 'error', caseId, configurationKey: cfg.key, clipId: clip.clipId }))
      let reproduction: VariantReproduction | null = null
      let status: VariantCaseStatus = 'incomplete'
      let caseCancelled = false
      // Honest frame accounting: nothing is sampled/tested until A2 actually runs.
      let sampled: number[] = []
      let tested: number[] = []
      let untested: number[] = intendedFrames(null, clip)
      if (structural.length) { status = 'invalid'; untested = intendedFrames(null, clip) }
      else {
        if (req.validateConfiguration) for (const i of req.validateConfiguration(cfg.selection, req.catalog)) issues.push({ ...i, severity: i.severity ?? 'error', caseId, configurationKey: cfg.key, clipId: i.clipId ?? clip.clipId })
        const d = req.assembleDocument ? getDoc() : null; let incomplete = false
        if (!req.assembleDocument) { issues.push({ code: 'assembly-unavailable', severity: 'warning', message: 'assembleDocument is required: no assembled document, R6/A2 evidence unavailable', caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true }
        else if (docErr) { issues.push({ code: 'assembly-unavailable', severity: 'warning', message: docErr, caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true; untested = intendedFrames(null, clip) }
        else if (d) {
          // R6 delivered-document scoped to root if supplied else whole doc
          let r6: GameDeliveryCheckResult | null = null
          try { r6 = planGameDeliveryCheck({ document: d, profile: req.delivery?.profile ?? 'legacy', engineVerified: req.delivery?.engineVerified, engineName: req.delivery?.engineName, rootGroupId: req.delivery?.rootGroupId ?? null, selectedClipIds: [clip.clipId] }) } catch (e) { issues.push({ code: 'delivery-unavailable', severity: 'warning', message: e instanceof Error ? e.message : String(e), caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true }
          if (r6) {
            if (r6.verdict === 'fail' || r6.verdict === 'stale') for (const i of r6.issues.filter((x) => x.severity === 'error')) issues.push({ code: `delivery:${i.code}`, severity: 'error', message: i.message, caseId, configurationKey: cfg.key, clipId: clip.clipId, partIds: i.nodeIds })
            else if (r6.verdict !== 'pass') { incomplete = true; for (const i of r6.issues.filter((x) => x.severity === 'error')) issues.push({ code: `delivery:${i.code}`, severity: 'warning', message: i.message, caseId, configurationKey: cfg.key, clipId: clip.clipId, partIds: i.nodeIds }) }
          }
          const foundClip = d.clips.find((c) => c.id === clip.clipId)
          if (req.clearance !== false) {
            if (!foundClip) { issues.push({ code: 'clip-unavailable', severity: 'warning', message: `clip "${clip.clipId}" not in assembled document`, caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true }
            else {
              try {
                const a2 = reviewAnimatedClearance(d, { clipId: clip.clipId, start: clip.start ?? 0, end: clip.end ?? foundClip.endFrame, step: clip.step, clearance: clip.clearance, tolerance: clip.tolerance, maxSamples: clip.maxSamples, maxPairFrames: clip.maxPairFrames }, { signal: opts.signal })
                // Exact actually-sampled frames from A2 execution; subtract every
                // untested/truncated/skipped frame A2 names. Nothing fabricated.
                sampled = a2.samples.map((s) => s.frame).sort((a, b) => a - b)
                const untestedSet = new Set<number>(a2.untestedFrames)
                for (const u of a2.coverage.untested) for (const f of u.frames) untestedSet.add(f)
                for (const p of a2.pairs) for (const f of p.untestedFrames) untestedSet.add(f)
                for (const sk of a2.skipped) {
                  // Skipped geometry is untested at every affected frame:
                  // part skips affect all sampled frames; pair skips affect
                  // that pair's candidate frames (falling back to all sampled).
                  if (sk.partId) for (const f of sampled) untestedSet.add(f)
                  else if (sk.pair) {
                    const row = a2.pairs.find((p) => p.partIds[0] === sk.pair![0] && p.partIds[1] === sk.pair![1])
                    const frames = row?.boundsCandidateFrames.length ? row.boundsCandidateFrames : sampled
                    for (const f of frames) untestedSet.add(f)
                  } else for (const f of sampled) untestedSet.add(f)
                  issues.push({ code: 'clearance-skipped-part', severity: 'warning', message: `A2 skipped ${sk.partId ?? sk.pair?.join('::') ?? 'geometry'}: ${sk.reason} — affected frames untested`, caseId, configurationKey: cfg.key, clipId: clip.clipId, partIds: [...(sk.partId ? [sk.partId] : sk.pair ?? [])] })
                }
                if (a2.skipped.length) incomplete = true
                untested = [...untestedSet].sort((a, b) => a - b)
                tested = sampled.filter((f) => !untestedSet.has(f))
                if (a2.status !== 'complete') {
                  incomplete = true
                  stopped.push({ reason: `clearance-incomplete:${a2.coverage.incompleteReasons.join('; ') || 'incomplete'}`, afterCaseIndex: executed - 1, caseId, configurationKey: cfg.key, clipId: clip.clipId, limit: `maxSamples=${a2.coverage.budgets.maxSamples} maxPairFrames=${a2.coverage.budgets.maxPairFrames} maxPairs=${a2.coverage.budgets.maxPairs}`, visited: a2.coverage.exactTestedPairFrames, untestedFrames: [...untested] })
                }
                const first = a2.firstCollision ?? (a2.firstContact ? { frame: a2.firstContact.frame, partIds: a2.firstContact.partIds, faceIds: [] as string[] } : null)
                if (first) {
                  const off = offenderFor(req.catalog, cfg.selection, [...first.partIds], issues.filter((i) => i.moduleIds?.length).flatMap((i) => [...(i.moduleIds ?? [])]))
                  issues.push({ code: 'animated-clearance-collision', severity: 'error', message: `collision at frame ${first.frame} between ${first.partIds.join(',')}`, caseId, configurationKey: cfg.key, clipId: clip.clipId, frame: first.frame, partIds: [...first.partIds] })
                  reproduction = { clipId: clip.clipId, frame: first.frame, partIds: [...first.partIds], offenderModuleId: off, replayLink: variantReplayLink(caseId, first.frame) }
                }
                for (const u of a2.coverage.untested) issues.push({ code: 'clearance-untested', severity: 'warning', message: u.reason, caseId, configurationKey: cfg.key, clipId: clip.clipId, partIds: u.partIds ? [...u.partIds] : [] })
              } catch (e) {
                sampled = []; tested = []; untested = intendedFrames(d, clip)
                if (e instanceof AnimatedClearanceError && e.code === 'cancelled') { cancelled = true; caseCancelled = true; issues.push({ code: 'cancelled', severity: 'warning', message: e.message, caseId, configurationKey: cfg.key, clipId: clip.clipId }); stopped.push({ reason: 'cancelled', afterCaseIndex: executed - 1, caseId, configurationKey: cfg.key, clipId: clip.clipId, untestedFrames: [...untested] }) }
                else { issues.push({ code: 'clearance-unavailable', severity: 'warning', message: e instanceof Error ? e.message : String(e), caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true; stopped.push({ reason: `clearance-unavailable:${e instanceof Error ? e.message : String(e)}`, afterCaseIndex: executed - 1, caseId, configurationKey: cfg.key, clipId: clip.clipId, visited: 0, untestedFrames: [...untested] }) }
              }
            }
          }
        } else { issues.push({ code: 'assembly-unavailable', severity: 'warning', message: 'assembleDocument returned null', caseId, configurationKey: cfg.key, clipId: clip.clipId }); incomplete = true; untested = intendedFrames(null, clip) }
        // status precedence: cancelled > failed (error issues) > incomplete > passed.
        // Unavailable assembly/evidence is incomplete — never passed.
        const hasError = issues.some((i) => i.severity === 'error')
        status = caseCancelled ? 'cancelled' : hasError ? 'failed' : incomplete ? 'incomplete' : 'passed'
        if (!reproduction && hasError) { const i = issues.find((x) => x.severity === 'error'); reproduction = { clipId: clip.clipId, frame: i?.frame ?? null, partIds: [...(i?.partIds ?? [])], offenderModuleId: offenderFor(req.catalog, cfg.selection, i?.partIds ?? [], i?.moduleIds), replayLink: variantReplayLink(caseId, i?.frame ?? null) } }
      }
      const c: VariantCase = { caseId, configurationKey: cfg.key, selection: { ...cfg.selection }, strategies: [...cfg.strategies], clipId: clip.clipId, status, testedFrames: status === 'invalid' || status === 'cancelled' ? [] : tested, sampledFrames: sampled, untestedFrames: untested, issues, reproduction, cacheHit: false, cacheKey }
      cases.push(c)
      // Never cache incomplete/cancelled evidence as a reusable verdict.
      if (status !== 'incomplete' && status !== 'cancelled') opts.cache?.set(cacheKey, c)
      opts.onCase?.(c, executed - 1)
      if (cancelled) break outer
    }
  }
  const catalogCasePairs = configurations.length * req.clips.length
  const allCaseIds: string[] = []
  for (const cfg of configurations) for (const clip of req.clips) allCaseIds.push(variantCaseId(cfg.key, clip.clipId, clip))
  const seen = new Set(cases.map((c) => c.caseId))
  // Untested remainder is scoped: full runs name every unexecuted pair; subset/recheck
  // runs name only in-scope pairs that budget/cancellation prevented.
  const untestedCaseIds = (scoped ? [...opts.onlyCaseIds!] : allCaseIds).filter((id) => !seen.has(id)).sort(cmp)
  const inScopeConfigKeys = scoped
    ? new Set(cases.map((c) => c.configurationKey).concat(configurations.filter((cfg) => req.clips.some((clip) => opts.onlyCaseIds!.has(variantCaseId(cfg.key, clip.clipId, clip)))).map((c) => c.key)))
    : new Set(configurations.map((c) => c.key))
  const included = [...new Set(cases.filter((c) => c.status !== 'invalid').map((c) => c.configurationKey))].sort(cmp)
  const includedSet = new Set(included)
  const excluded = configurations.filter((c) => inScopeConfigKeys.has(c.key) && !includedSet.has(c.key)).map((c) => c.key).sort(cmp)
  const unexecuted = scoped ? configurations.filter((c) => !inScopeConfigKeys.has(c.key)).map((c) => c.key).sort(cmp) : []
  const executedConfigKeys = [...new Set(cases.map((c) => c.configurationKey))]
  const allIssues = cases.flatMap((c) => c.issues).sort((a, b) => cmp(a.code, b.code) || cmp(a.caseId ?? '', b.caseId ?? '') || cmp(a.message, b.message))
  const reportIssues: VariantIssue[] = [...allIssues]
  if (configurations.length === 0) reportIssues.push({ code: 'no-configurations', severity: 'warning', message: denominator === 0 ? 'catalog has zero configurations (empty catalog or required slot with no modules)' : 'no configurations generated', caseId: null, configurationKey: '' })
  if (req.clips.length === 0) reportIssues.push({ code: 'no-clips', severity: 'warning', message: 'no clips sampled: no cases executed', caseId: null, configurationKey: '' })
  const truncated = untestedCaseIds.length > 0
  const anyIncomplete = cases.some((c) => c.status === 'incomplete' || c.status === 'cancelled')
  let reportStatus: VariantMatrixReport['status']
  if (cancelled) reportStatus = 'cancelled'
  else if (cases.length === 0) reportStatus = 'empty'
  else if (truncated) reportStatus = 'partial'
  else if (scoped) reportStatus = anyIncomplete ? 'incomplete' : scope === 'full' ? 'subset' : scope
  else if (anyIncomplete) reportStatus = 'incomplete'
  else reportStatus = 'complete'
  if (truncated && !stopped.some((s) => s.untestedCaseIds?.length)) stopped.push({ reason: cancelled ? 'cancelled' : 'budget-or-cancellation-truncation', afterCaseIndex: executed, limit: maxCases !== undefined ? `maxCases=${maxCases}` : undefined, visited: executed, untestedCaseIds: [...untestedCaseIds] })
  // Derived, never strategy-asserted: exhaustive only when the FULL matrix
  // (every denominator configuration, tagged 'full') executed completely
  // in an unscoped run — never for maxCases-truncated, cancelled, scoped
  // subset/recheck, or zero-case runs.
  const exhaustiveCombinatorial = exhaustive && !scoped && scope === 'full' && denominator > 0
    && configurations.length === denominator && configurations.every((c) => c.strategies.includes('full'))
    && catalogCasePairs > 0 && cases.length === catalogCasePairs && untestedCaseIds.length === 0 && !cancelled
  if (exhaustive && !exhaustiveCombinatorial) limitations.push('"full" requested but the full matrix did not execute completely in scope (truncated/cancelled/scoped/empty) — exhaustiveCombinatorial is false')
  const counts = { configurations: executedConfigKeys.length, casePairs: cases.length, tested: cases.filter((c) => c.status !== 'invalid' && c.status !== 'untested').length, passed: cases.filter((c) => c.status === 'passed').length, failed: cases.filter((c) => c.status === 'failed').length, invalid: cases.filter((c) => c.status === 'invalid').length, incomplete: cases.filter((c) => c.status === 'incomplete').length, untested: untestedCaseIds.length, cacheHits: cases.filter((c) => c.cacheHit).length }
  return { kind: 'variant-matrix-validation', familyId: req.catalog.familyId, catalogHash: variantCatalogHash(req.catalog), denominator,
    configurationsConsidered: executedConfigKeys.length, scope, executedCasePairs: cases.length, catalogCasePairs, executedConfigurations: executedConfigKeys.length, catalogConfigurations: configurations.length,
    status: reportStatus, counts, includedConfigurationKeys: included, excludedConfigurationKeys: excluded, unexecutedConfigurationKeys: unexecuted,
    untestedCaseIds, cases, issues: reportIssues,
    coverage: { strategies, exhaustiveCombinatorial, pairwiseOnly: !exhaustive, exhaustiveTemporal: false, limitations },
    sampling: req.clips.map((c) => ({ ...c })), stoppedSearches: stopped, replayLinks: cases.map((c) => c.reproduction?.replayLink ?? variantReplayLink(c.caseId)).sort(cmp) }
}

/** Cases referencing a given module id (optionally next revision) — selective recheck set. */
export function affectedVariantCaseIds(catalog: VariantCatalog, selectionRecords: readonly VariantSelection[], changedModuleId: string): string[] {
  void catalog
  return selectionRecords.filter((s) => Object.values(s).includes(changedModuleId)).map((s) => variantConfigurationKey(s)).sort(cmp)
}
export function affectedCaseIdsFromReport(report: VariantMatrixReport, changedModuleId: string): string[] {
  return report.cases.filter((c) => Object.values(c.selection).includes(changedModuleId)).map((c) => c.caseId).sort(cmp)
}
/** Recheck only affected cases of a prior report (new catalog/request, shared cache). */
export function recheckAffectedCases(req: VariantMatrixRequest, prior: VariantMatrixReport, changedModuleId: string, opts: VariantMatrixRunOptions = {}): VariantMatrixReport {
  return runVariantMatrix(req, { ...opts, onlyCaseIds: new Set(affectedCaseIdsFromReport(prior, changedModuleId)), scope: opts.scope ?? 'recheck' })
}
export function reopenVariantCase(report: VariantMatrixReport, caseIdOrLink: string): VariantReproduction & { case: VariantCase } | null {
  const id = caseIdOrLink.startsWith('modler://') ? caseIdOrLink.slice('modler://variant-matrix/'.length).split('?')[0]! : caseIdOrLink
  const c = report.cases.find((x) => x.caseId === id); if (!c) return null
  const r = c.reproduction ?? { clipId: c.clipId, frame: c.issues.find((i) => i.frame != null)?.frame ?? null, partIds: c.issues.flatMap((i) => i.partIds ?? []), offenderModuleId: c.issues.flatMap((i) => i.moduleIds ?? [])[0] ?? null, replayLink: variantReplayLink(c.caseId) }
  return { ...r, case: c }
}
/** Swap offender module for an alternative in same slot (sorted first != current, or explicit). */
export function swapOffenderModule(catalog: VariantCatalog, selection: VariantSelection, offenderModuleId: string, replacementId?: string): VariantSelection {
  const slotId = Object.keys(selection).find((k) => selection[k] === offenderModuleId) ?? catalog.modules.find((m) => m.id === offenderModuleId)?.slotId
  if (!slotId) return { ...selection }
  const repl = replacementId ?? modulesFor(catalog, slotId).find((m) => m.id !== offenderModuleId)?.id ?? null
  return { ...selection, [slotId]: repl }
}
