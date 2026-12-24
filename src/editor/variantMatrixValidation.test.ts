import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument, type Transform } from './document'
import { createBoxMesh, createCylinderMesh } from './primitives'
import { boundArmDocument } from './partSkin.fixture'
import { applySkinBindPlan, persistedSkinBind, planSkinBind, skinRecordFor } from './partSkin'
import { reviewAnimatedClearance } from './animatedClearanceReview'
import { extractWeightedModule } from './weightedModule'
import type { SharedRigSlot } from './sharedRig'
import { PROCEDURAL_HOSE_INPUT, bindProceduralChain, buildProceduralChainFixture, planProceduralChainForPart } from './proceduralChainBinding'
import { planGameDeliveryCheck } from '../scripting/gameDeliveryCheck'
import {
  VariantMatrixCache, affectedCaseIdsFromReport, generateVariantConfigurations, reopenVariantCase,
  recheckAffectedCases, runVariantMatrix, swapOffenderModule, validateVariantSelection, variantCaseCacheKey, variantCaseId,
  variantConfigurationKey, variantDenominator,
  type VariantCatalog, type VariantClipSampling, type VariantMatrixRequest, type VariantSelection,
} from './variantMatrixValidation'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const tr = (x: number, scale = { x: 1, y: 1, z: 1 }): Transform => ({ position: { x, y: 0, z: 0 }, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 } })
const key = (frame: number, x: number) => ({ frame, position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } })
function boxPart(id: string, t: Transform) { return createPart({ id, name: id, transform: t, mesh: createBoxMesh({ idPrefix: id }) }) }

const clips4: VariantClipSampling[] = ['rest', 'reach', 'bend', 'overhead'].map((clipId) => ({ clipId, start: 0, end: 10, step: 5 }))

function mixedCatalog(over: Partial<VariantCatalog> = {}): VariantCatalog {
  const mod = (id: string, slotId: string, extra: Partial<VariantCatalog['modules'][number]> = {}) => ({
    id, slotId, kind: 'skin' as const, familyId: 'mixed-character', rigId: 'rig-a', layoutDigest: 'layout-a', revision: 'r1',
    bindings: [`bind-${slotId}`], partIds: [({ cover: 'cover-part', sleeve: 'sleeve-part', tool: 'tool-part', charm: 'charm-part' } as Record<string, string>)[slotId] ?? `part-${id}`], ...extra,
  })
  return {
    familyId: 'mixed-character', rigId: 'rig-a', layoutDigest: 'layout-a', sourceRevision: 'src-1',
    slots: [
      { id: 'cover', allowedKinds: ['skin'], required: true, anchorBinding: 'bind-cover' },
      { id: 'sleeve', allowedKinds: ['skin'], required: true, anchorBinding: 'bind-sleeve' },
      { id: 'tool', allowedKinds: ['rigid'], required: true },
      { id: 'charm', allowedKinds: ['rigid', 'skin'], required: true },
    ],
    modules: [
      mod('cover-a-small', 'cover'), mod('cover-z-large', 'cover'),
      mod('sleeve-a-thin', 'sleeve'), mod('sleeve-z-thick', 'sleeve'),
      mod('tool-a-short', 'tool', { kind: 'rigid' }), mod('tool-z-long', 'tool', { kind: 'rigid' }),
      mod('charm-a', 'charm', { kind: 'rigid' }), mod('charm-b', 'charm', { kind: 'rigid' }),
    ],
    jointConflicts: [{ id: 'joint-3way', moduleIds: ['cover-z-large', 'sleeve-z-thick', 'tool-z-long'], message: 'large cover + thick sleeve + long tool foul the shoulder' }],
    ...over,
  }
}
function vehicleCatalog(): VariantCatalog {
  const m = (id: string, slotId: string) => ({ id, slotId, kind: 'rigid' as const, familyId: 'vehicle', rigId: 'rig-car', revision: 1 })
  return { familyId: 'vehicle', rigId: 'rig-car', slots: [
    { id: 'chassis', allowedKinds: ['rigid'], required: true }, { id: 'power', allowedKinds: ['rigid'], required: true }, { id: 'wheels', allowedKinds: ['rigid'], required: true },
  ], modules: [m('chassis-a', 'chassis'), m('chassis-b', 'chassis'), m('power-ev', 'power'), m('power-ice', 'power'), m('wheels-road', 'wheels'), m('wheels-offroad', 'wheels')] }
}
function chainCatalog(): VariantCatalog {
  const m = (id: string, section: string) => ({ id, slotId: 'hose', kind: 'skin' as const, familyId: 'chain', rigId: 'rig-chain', revision: 1, bindings: [section] })
  return { familyId: 'chain', rigId: 'rig-chain', slots: [{ id: 'hose', allowedKinds: ['skin'], required: true }], modules: [m('hose-round', 'bind-hose'), m('hose-flat', 'bind-hose')] }
}

const Q = identity
const rotKey = (frame: number, degZ: number) => { const a = (degZ * Math.PI) / 360; return { frame, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: Math.sin(a), w: Math.cos(a) } } }

/** Production assembly: real skinned arm (boundArmDocument via skeletal conversion + skin bind),
 *  production box primitives for cover/sleeve/tool/charm, animated elbow + tool tracks.
 *  Large cover (x=4 ±1) overlaps thick sleeve (x=5.6, ±0.75); small/thin clear of it and of the arm. */
function assembleMixed(sel: VariantSelection): ProjectDocument {
  const base = boundArmDocument()
  const parts = [
    ...base.parts,
    boxPart('cover-part', tr(4, sel.cover === 'cover-z-large' ? { x: 2, y: 1, z: 1 } : { x: 1, y: 1, z: 1 })),
    boxPart('sleeve-part', tr(5.6, sel.sleeve === 'sleeve-z-thick' ? { x: 1.5, y: 1, z: 1 } : { x: 0.4, y: 1, z: 1 })),
    boxPart('tool-part', tr(9)),
    boxPart('charm-part', tr(sel.charm === 'charm-b' ? -4.5 : -4)),
  ]
  const clip = (id: string, elbowDeg: number, loop = false) => ({
    id, name: id, endFrame: 10, loop,
    tracks: [
      { nodeId: 'g-elbow', keys: [rotKey(0, 0), rotKey(10, elbowDeg)] },
      { nodeId: 'tool-part', keys: [key(0, 9), key(10, elbowDeg > 60 ? 8.4 : 9)] },
    ],
  })
  return createProject({
    id: 'mixed', name: 'Mixed', groups: base.groups, parts, skins: base.skins, sharedRig: base.sharedRig,
    clips: [clip('rest', 0), clip('reach', 30), clip('bend', 45), clip('overhead', 80)],
  })
}

/** Production vehicle assembly: box chassis/power + cylinder wheel set, drive clip moves power unit. */
function assembleVehicle(sel: VariantSelection): ProjectDocument {
  const parts = [
    boxPart('chassis-part', tr(0, sel.chassis === 'chassis-b' ? { x: 3, y: 1, z: 1.4 } : { x: 2, y: 1, z: 1.2 })),
    boxPart('power-part', tr(5)),
    createPart({ id: 'wheels-part', name: 'wheels-part', transform: tr(-5, { x: sel.wheels === 'wheels-offroad' ? 1.6 : 1, y: 1, z: 1 }), mesh: createCylinderMesh({ idPrefix: 'wheels-part' }) }),
  ]
  return createProject({
    id: 'vehicle', name: 'Vehicle', parts,
    clips: [{ id: 'drive', name: 'Drive', endFrame: 24, loop: false, tracks: [{ nodeId: 'power-part', keys: [key(0, 5), key(24, 5.8)] }] }],
  })
}

/** Production continuous-chain hose: W2 procedural loft fixture, skinned to chain joints, cycle clip. */
function hoseFixture() {
  const built = buildProceduralChainFixture(PROCEDURAL_HOSE_INPUT, { clipBendDegrees: 60, withRigidFin: false })
  const partPlan = planProceduralChainForPart(built.document, built.partId, PROCEDURAL_HOSE_INPUT)
  return { ...built, partPlan }
}
function assembleHose(sel: VariantSelection): ProjectDocument {
  const { document, partId } = hoseFixture()
  const pre = structuredClone(document) as ProjectDocument
  // Variant geometry is applied BEFORE binding: scaling a bound part would
  // stale its meshToRigAtBind snapshot (invalid bind -> A2 skipped).
  if (sel.hose === 'hose-flat') for (const p of pre.parts) if (p.id === 'part-body') p.scale = { x: 1, y: 0.35, z: 1 }
  const partPlan = planProceduralChainForPart(pre, partId, PROCEDURAL_HOSE_INPUT)
  const bound = bindProceduralChain(pre, partPlan)
  if (!bound.ok) throw new Error(`hose bind failed: ${bound.errors.join('; ')}`)
  expect(bound.record?.partId).toBe(partId)
  const doc = structuredClone(bound.document) as ProjectDocument
  doc.clips = doc.clips.map((c) => ({ ...c, id: 'cycle', name: 'Cycle', loop: true }))
  // Rigid obstacle near the hose path so A2 forms a pair row whose
  // skinnedPartIds prove the deformed (skinned) hose was tested, not rest loft.
  const obstacle = boxPart('hose-obstacle', { ...tr(2.2, { x: 0.5, y: 0.5, z: 0.5 }), position: { x: 2.2, y: 0.9, z: 0 } })
  doc.parts = [...doc.parts, obstacle]
  return doc
}
function hoseCatalog(): VariantCatalog {
  const { document, partId, partPlan } = hoseFixture()
  const bindings = [...new Set(partPlan.rows.flatMap((r) => r.influences.map((i) => i.bindingName).filter((b): b is string => typeof b === 'string')))]
  // Real rig metadata from the persisted skin record bindProceduralChain writes
  // (family namespace/layoutDigest) — never sharedRig profile/placeholder.
  const bound = bindProceduralChain(document, partPlan)
  if (!bound.ok) throw new Error(`hose catalog bind failed: ${bound.errors.join('; ')}`)
  const rec = skinRecordFor(bound.document, partId)!
  const rigId = rec.family.namespace
  const mod = (id: string) => ({ id, slotId: 'hose', kind: 'skin' as const, familyId: 'chain', rigId, layoutDigest: rec.family.layoutDigest, revision: 1, bindings, partIds: [partId] })
  // Anchor is the first chain joint binding the hose actually binds to (production planner output).
  return { familyId: 'chain', rigId, layoutDigest: rec.family.layoutDigest, slots: [{ id: 'hose', allowedKinds: ['skin'], required: true, anchorBinding: bindings[0] }], modules: [mod('hose-round'), mod('hose-flat')] }
}

/** M1 production extraction: sleeve donors skinned against the real arm rig, extracted via extractWeightedModule. */
const sleeveSlot: SharedRigSlot = {
  id: 'sleeve', anchorBinding: 'shoulder', kinds: ['skin'], required: true,
  mountInJoint: { position: { x: 0, y: 0, z: 0 }, rotation: Q, scale: { x: 1, y: 1, z: 1 } },
  allowedBindings: ['shoulder', 'elbow'],
}
function extractedSleeve(id: string, scaleX: number) {
  const doc = boundArmDocument()
  doc.groups = [...doc.groups, createGroup({ id: 'g-sleeve-src', name: 'SleeveSrc' })]
  const part = createPart({ id: 'p-sleeve-src', name: 'SleeveSrcPart', parentGroupId: 'g-sleeve-src', transform: tr(0, { x: scaleX, y: 1, z: 1 }), mesh: createBoxMesh({ idPrefix: 'p-sleeve-src' }) })
  doc.parts = [...doc.parts, part]
  const rows = part.mesh.vertices.map((v, i) => ({ vertexId: v.id, influences: i % 3 === 2 ? [{ bindingName: 'elbow', weight: 0.5 }, { bindingName: 'shoulder', weight: 0.5 }] : [{ bindingName: i % 3 === 1 ? 'elbow' : 'shoulder', weight: 1 }] }))
  const bound = applySkinBindPlan(doc, planSkinBind(doc, 'p-sleeve-src', rows))
  const res = extractWeightedModule(bound, { slotId: 'sleeve', slot: sleeveSlot, sourceRootId: 'g-sleeve-src', componentId: id, sourceRevision: 5 })
  if (!res.ok || !res.module) throw new Error(`sleeve extraction failed: ${JSON.stringify(res.diagnostics)}`)
  return res.module
}

describe('V1 variant matrix generation', () => {
  it('full 2x2x2x2 = 16 configurations x 4 clips = 64 case pairs, genuinely exercised via R6+A2 production assembly', () => {
    const req: VariantMatrixRequest = { catalog: mixedCatalog(), strategies: ['full'], clips: clips4.map((c) => ({ ...c, tolerance: 0.001 })), assembleDocument: assembleMixed }
    // Sanity: the assembled document itself passes production R6 delivery (legacy) — pairs are real evidence.
    const r6 = planGameDeliveryCheck({ document: assembleMixed({ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }), profile: 'legacy' })
    expect(r6.verdict, JSON.stringify(r6.issues)).toBe('pass')
    const report = runVariantMatrix(req)
    expect(report.denominator).toBe(16); expect(report.counts.configurations).toBe(16); expect(report.counts.casePairs).toBe(64)
    expect(report.cases).toHaveLength(64); expect(report.status).toBe('complete')
    expect(report.coverage.exhaustiveCombinatorial).toBe(true); expect(report.coverage.exhaustiveTemporal).toBe(false)
    expect(report.includedConfigurationKeys.length + report.excludedConfigurationKeys.length).toBe(16)
    // Every non-invalid case actually sampled frames through A2 on the skinned arm assembly.
    for (const c of report.cases.filter((x) => x.status !== 'invalid')) {
      expect(c.sampledFrames.length).toBeGreaterThan(0)
      expect(c.testedFrames).toEqual(c.sampledFrames.filter((f) => !c.untestedFrames.includes(f)))
    }
    // Large+thick configs genuinely collide in A2 (failed, with reproduction); joint-conflict configs invalid.
    expect(report.cases.some((c) => c.status === 'failed' && c.reproduction?.partIds.includes('cover-part'))).toBe(true)
    expect(report.cases.filter((c) => c.issues.some((i) => i.code.includes('joint'))).every((c) => c.status === 'invalid')).toBe(true)
  })
  it('pairwise-only misses the known 3-way conflict, explicitly reports it, and full/explicit catch it', () => {
    const pairwise = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['pairwise'], clips: clips4.slice(0, 1) })
    expect(pairwise.issues.some((i) => i.code.includes('joint'))).toBe(false)
    expect(pairwise.coverage.pairwiseOnly).toBe(true)
    expect(pairwise.coverage.limitations.join(' ')).toMatch(/3-way.*missed|may be missed/)
    const full = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['full'], clips: clips4.slice(0, 1) })
    const hits = full.cases.filter((c) => c.issues.some((i) => i.code.includes('joint')))
    expect(hits).toHaveLength(2) // charm a/b variants of the one bad triple
    expect(hits.every((c) => c.status === 'invalid')).toBe(true)
    const explicit = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: [{ cover: 'cover-z-large', sleeve: 'sleeve-z-thick', tool: 'tool-z-long', charm: 'charm-a' }], clips: clips4.slice(0, 1) })
    expect(explicit.issues.some((i) => i.code.includes('joint'))).toBe(true)
  })
  it('nominal+boundary cover each value; vehicle and chain fixtures generate', () => {
    const v = runVariantMatrix({ catalog: vehicleCatalog(), strategies: ['full'], clips: [{ clipId: 'drive', step: 6, start: 0, end: 24, tolerance: 0.001 }], assembleDocument: assembleVehicle })
    expect(v.denominator).toBe(8); expect(v.counts.configurations).toBe(8); expect(v.status).toBe('complete')
    expect(v.cases.every((c) => c.sampledFrames.length > 0 && c.testedFrames.length > 0)).toBe(true)
    const ch = runVariantMatrix({ catalog: chainCatalog(), strategies: ['full'], clips: [{ clipId: 'cycle', step: 6, start: 0, end: 24 }] })
    expect(ch.denominator).toBe(2); expect(ch.counts.configurations).toBe(2)
    // Continuous-chain hose via production W2 fixture/planner: skinned loft actually sampled by A2 on 'cycle'.
    const hose = runVariantMatrix({ catalog: hoseCatalog(), strategies: ['full'], clips: [{ clipId: 'cycle', step: 12, start: 0, end: 24, tolerance: 0.001 }], assembleDocument: assembleHose })
    expect(hose.denominator).toBe(2); expect(hose.cases).toHaveLength(2)
    expect(hose.cases.every((c) => c.sampledFrames.length > 0)).toBe(true)
    expect(hose.status).toBe('complete')
    // Production hose is BINDS via bindProceduralChain: persisted skin rows exist,
    // real rig metadata matches catalog (no placeholder rigId/layoutDigest),
    // and A2 uses the skinned deformation (skinnedPartIds), not rest geometry.
    const hoseDoc = assembleHose({ hose: 'hose-round' })
    const { partId: hosePartId, partPlan: hosePlan } = hoseFixture()
    const rec = skinRecordFor(hoseDoc, hosePartId)!
    expect(rec).toBeTruthy(); expect(rec.rows).toHaveLength(hosePlan.rows.length)
    expect(rec.rows.length).toBeGreaterThan(0)
    expect(persistedSkinBind(hoseDoc, hosePartId)?.ok).toBe(true)
    const hc = hoseCatalog()
    expect(hc.rigId).toBeTruthy(); expect(hc.rigId).toBe(rec.family.namespace)
    expect(hc.layoutDigest).toBe(rec.family.layoutDigest)
    for (const m of hc.modules) { expect(m.rigId).toBe(rec.family.namespace); expect(m.layoutDigest).toBe(rec.family.layoutDigest) }
    const a2Hose = reviewAnimatedClearance(hoseDoc, { clipId: 'cycle', start: 0, end: 24, step: 12, tolerance: 0.001 })
    expect(a2Hose.pairs.some((p) => p.skinnedPartIds.includes(hosePartId))).toBe(true)
    const nb = generateVariantConfigurations({ catalog: mixedCatalog(), strategies: ['nominal', 'boundary'], clips: clips4 })
    expect(nb.configurations.length).toBe(5)
    for (const id of ['cover-z-large', 'sleeve-z-thick', 'tool-z-long', 'charm-b']) expect(nb.configurations.some((c) => Object.values(c.selection).includes(id))).toBe(true)
  })
  it('denominator recalculates when catalog changes (extra optional slot / extra module)', () => {
    const base = mixedCatalog()
    expect(variantDenominator(base)).toBe(16)
    const withOpt = mixedCatalog({ slots: [...base.slots, { id: 'trim', allowedKinds: ['rigid'], required: false }], modules: [...base.modules, { id: 'trim-a', slotId: 'trim', kind: 'rigid', familyId: 'mixed-character', rigId: 'rig-a', revision: 'r1' }] })
    expect(variantDenominator(withOpt)).toBe(16 * 2) // null + trim-a
    const withBadSleeve = mixedCatalog({ modules: [...base.modules, { id: 'sleeve-foreign', slotId: 'sleeve', kind: 'skin', familyId: 'mixed-character', rigId: 'rig-other', layoutDigest: 'layout-a', revision: 'r1', bindings: ['bind-sleeve'] }] })
    expect(variantDenominator(withBadSleeve)).toBe(24)
  })
})

describe('V1 slot validation', () => {
  it('rejects rig-mismatched sleeve, wrong kind, wrong slot, missing required, unknown module', () => {
    const cat = mixedCatalog({ modules: [...mixedCatalog().modules, { id: 'sleeve-foreign', slotId: 'sleeve', kind: 'skin', familyId: 'mixed-character', rigId: 'rig-other', layoutDigest: 'layout-a', revision: 'r1', bindings: ['bind-sleeve'] }] })
    const sel = { cover: 'cover-a-small', sleeve: 'sleeve-foreign', tool: 'tool-a-short', charm: 'charm-a' }
    expect(validateVariantSelection(cat, sel).some((i) => i.code === 'rig-mismatch')).toBe(true)
    expect(validateVariantSelection(cat, { ...sel, sleeve: 'tool-z-long' }).some((i) => i.code === 'kind-not-allowed' || i.code === 'module-slot-mismatch')).toBe(true)
    expect(validateVariantSelection(cat, { ...sel, sleeve: null }).some((i) => i.code === 'missing-required-slot')).toBe(true)
    expect(validateVariantSelection(cat, { ...sel, sleeve: 'nope' }).some((i) => i.code === 'unknown-module')).toBe(true)
    const report = runVariantMatrix({ catalog: cat, strategies: ['explicit'], explicitTuples: [sel], clips: clips4.slice(0, 1) })
    expect(report.cases[0]!.status).toBe('invalid'); expect(report.excludedConfigurationKeys).toContain(variantConfigurationKey(sel))
  })
  it('deterministic issue ordering and case ids regardless of catalog input order', () => {
    const a = mixedCatalog(); const shuffled = mixedCatalog({ modules: [...a.modules].reverse(), slots: [...a.slots].reverse() })
    const r1 = runVariantMatrix({ catalog: a, strategies: ['full'], clips: clips4.slice(0, 1) })
    const r2 = runVariantMatrix({ catalog: shuffled, strategies: ['full'], clips: clips4.slice(0, 1) })
    expect(r2.cases.map((c) => c.caseId)).toEqual(r1.cases.map((c) => c.caseId))
    expect(r2.issues.map((i) => `${i.code}|${i.caseId}|${i.message}`)).toEqual(r1.issues.map((i) => `${i.code}|${i.caseId}|${i.message}`))
    expect(r1.replayLinks.every((l) => l.startsWith('modler://variant-matrix/case:'))).toBe(true)
  })
})

describe('V1 execution: clearance, budget, cancel, cache', () => {
  it('real animated clearance: large+thick collides with reproduction (frame, parts, offender, replay link)', () => {
    const req: VariantMatrixRequest = { catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['explicit'], explicitTuples: [{ cover: 'cover-z-large', sleeve: 'sleeve-z-thick', tool: 'tool-a-short', charm: 'charm-a' }], clips: [{ clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }], assembleDocument: assembleMixed }
    // partIds on modules point to part-<module>; remap fixture parts via catalog is not needed: offender falls back via issue modules empty -> check reproduction parts
    const report = runVariantMatrix(req)
    const c = report.cases[0]!
    expect(c.reproduction).not.toBeNull(); expect(c.reproduction!.clipId).toBe('reach'); expect(c.reproduction!.frame).toBe(0)
    expect(c.reproduction!.partIds).toEqual(expect.arrayContaining(['cover-part', 'sleeve-part']))
    expect(c.reproduction!.replayLink).toContain(c.caseId)
    expect(c.testedFrames.length).toBeGreaterThan(0)
  })
  it('truncation names exact untested remainder and never claims complete', () => {
    const report = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['full'], clips: clips4, maxCases: 5 })
    expect(report.status).toBe('partial'); expect(report.cases).toHaveLength(5); expect(report.untestedCaseIds).toHaveLength(59)
    expect(report.counts.untested).toBe(59); expect(report.stoppedSearches.some((s) => s.reason.includes('maxCases=5'))).toBe(true)
    expect(new Set(report.untestedCaseIds).size).toBe(59)
    expect(report.untestedCaseIds.some((id) => report.cases.some((c) => c.caseId === id))).toBe(false)
  })
  it('cancelled run is partial/cancelled with named remainder, no false complete', () => {
    const ctl = new AbortController()
    const report = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['full'], clips: clips4 }, { signal: ctl.signal, onCase: (_c, i) => { if (i === 2) ctl.abort() } })
    expect(report.status).toBe('cancelled'); expect(report.cases.length).toBeLessThan(64); expect(report.untestedCaseIds.length).toBe(64 - report.cases.length)
  })
  it('cache: second run all hits; changing one module revision invalidates only its cases', () => {
    const cache = new VariantMatrixCache(); const req: VariantMatrixRequest = { catalog: mixedCatalog(), strategies: ['full'], clips: [{ ...clips4[0]!, tolerance: 0.001 }], assembleDocument: assembleMixed }
    const r1 = runVariantMatrix(req, { cache }); expect(r1.counts.cacheHits).toBe(0); expect(cache.size).toBe(16)
    const r2 = runVariantMatrix(req, { cache }); expect(r2.counts.cacheHits).toBe(16)
    const bumped = mixedCatalog({ modules: mixedCatalog().modules.map((m) => m.id === 'sleeve-z-thick' ? { ...m, revision: 'r2' } : m) })
    const r3 = runVariantMatrix({ ...req, catalog: bumped }, { cache })
    expect(r3.counts.cacheHits).toBe(8) // only the 8 sleeve-z-thick cases miss
    expect(r3.catalogHash).not.toBe(r1.catalogHash)
    expect(affectedCaseIdsFromReport(r1, 'sleeve-z-thick')).toHaveLength(8)
  })
})

describe('V1 demo: reopen failing combo, swap offender, recheck only affected', () => {
  it('reopen at problem frame -> swap -> recheck subset passes', () => {
    const catalog = mixedCatalog({ jointConflicts: [] })
    // align module partIds with assembled fixture part ids
    const cat2: VariantCatalog = { ...catalog, modules: catalog.modules.map((m) => ({ ...m, partIds: m.slotId === 'cover' ? ['cover-part'] : m.slotId === 'sleeve' ? ['sleeve-part'] : [`part-${m.id}`] })) }
    const sampling: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
    const req: VariantMatrixRequest = { catalog: cat2, strategies: ['explicit'], explicitTuples: [{ cover: 'cover-z-large', sleeve: 'sleeve-z-thick', tool: 'tool-a-short', charm: 'charm-a' }], clips: [sampling], assembleDocument: assembleMixed }
    const report = runVariantMatrix(req)
    const failing = report.cases.find((c) => c.reproduction)!; expect(failing).toBeTruthy()
    const reopened = reopenVariantCase(report, failing.reproduction!.replayLink)!
    expect(reopened.frame).toBe(0); expect(reopened.partIds).toContain('sleeve-part')
    expect(reopened.offenderModuleId).toBe('cover-z-large')
    const swapped = swapOffenderModule(cat2, failing.selection, reopened.offenderModuleId!, 'cover-a-small')
    expect(swapped.cover).toBe('cover-a-small')
    const swappedCaseId = variantCaseId(variantConfigurationKey(swapped), 'reach', sampling)
    const cache = new VariantMatrixCache()
    const recheck = runVariantMatrix({ ...req, strategies: ['explicit'], explicitTuples: [swapped] }, { cache, onlyCaseIds: new Set([swappedCaseId]) })
    expect(recheck.cases).toHaveLength(1); expect(recheck.cases[0]!.caseId).toBe(swappedCaseId); expect(recheck.cases[0]!.status).toBe('passed')
    expect(recheck.scope).toBe('subset'); expect(recheck.status).toBe('subset')
    expect(recheck.executedCasePairs).toBe(1); expect(recheck.catalogCasePairs).toBe(1)
    // recheckAffectedCases over a full prior report touches only offender-referencing cases
    const fullReport = runVariantMatrix({ catalog: cat2, strategies: ['full'], clips: [sampling], assembleDocument: assembleMixed })
    const affected = recheckAffectedCases({ catalog: cat2, strategies: ['full'], clips: [sampling], assembleDocument: assembleMixed }, fullReport, 'sleeve-z-thick')
    expect(affected.cases.length).toBe(affectedCaseIdsFromReport(fullReport, 'sleeve-z-thick').length)
    expect(affected.cases.every((c) => Object.values(c.selection).includes('sleeve-z-thick'))).toBe(true)
  })
  it('no fabricated coverage: report records selections, intervals, frequency, frames, stopped searches, per-case status', () => {
    const report = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['pairwise'], clips: [{ clipId: 'reach', start: 2, end: 8, step: 3 }], maxCases: 3 })
    expect(report.sampling[0]).toMatchObject({ clipId: 'reach', start: 2, end: 8, step: 3 })
    expect(report.cases.every((c) => typeof c.status === 'string' && c.configurationKey.length > 0)).toBe(true)
    expect(report.coverage.exhaustiveTemporal).toBe(false)
    expect(report.stoppedSearches.length).toBeGreaterThan(0)
    expect(report.untestedCaseIds.length).toBeGreaterThan(0)
  })
})

describe('V1 review drift: unavailable assembly is never a pass', () => {
  const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
  const tuple = [{ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }]
  it('missing assembleDocument: cases incomplete, report incomplete (not complete), no tested frames claimed', () => {
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: tuple, clips: [clip] })
    expect(r.cases[0]!.status).toBe('incomplete')
    expect(r.status).toBe('incomplete')
    expect(r.cases[0]!.testedFrames).toEqual([]); expect(r.cases[0]!.sampledFrames).toEqual([])
    expect(r.cases[0]!.untestedFrames.length).toBeGreaterThan(0)
    expect(r.issues.some((i) => i.code === 'assembly-unavailable')).toBe(true)
    expect(r.counts.passed).toBe(0)
  })
  it('assembleDocument returning null: incomplete, never passed', () => {
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: tuple, clips: [clip], assembleDocument: () => null })
    expect(r.cases[0]!.status).toBe('incomplete'); expect(r.status).toBe('incomplete')
    expect(r.cases[0]!.testedFrames).toEqual([])
  })
  it('assembleDocument throwing: incomplete with the error named, never passed/failed-by-default', () => {
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: tuple, clips: [clip], assembleDocument: () => { throw new Error('boom-assembly') } })
    expect(r.cases[0]!.status).toBe('incomplete'); expect(r.status).toBe('incomplete')
    expect(r.issues.some((i) => i.code === 'assembly-unavailable' && i.message.includes('boom-assembly'))).toBe(true)
  })
  it('no configurations / no clips: explicit empty result, never complete', () => {
    const emptySlot = runVariantMatrix({ catalog: { familyId: 'x', slots: [{ id: 's', allowedKinds: ['rigid'], required: true }], modules: [] }, strategies: ['full'], clips: [clip], assembleDocument: assembleMixed })
    expect(emptySlot.denominator).toBe(0); expect(emptySlot.cases).toHaveLength(0); expect(emptySlot.status).toBe('empty')
    expect(emptySlot.issues.some((i) => i.code === 'no-configurations')).toBe(true)
    const noClips = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['nominal'], clips: [], assembleDocument: assembleMixed })
    expect(noClips.status).toBe('empty'); expect(noClips.issues.some((i) => i.code === 'no-clips')).toBe(true)
    const noSlots = runVariantMatrix({ catalog: { familyId: 'x', slots: [], modules: [] }, clips: [clip], assembleDocument: assembleMixed })
    expect(noSlots.denominator).toBe(0); expect(noSlots.status).toBe('empty')
  })
})

describe('V1 review drift: tested frames come from A2 execution only', () => {
  it('A2 truncation (maxSamples): untested frames subtracted, stopped search recorded per case + report, status incomplete', () => {
    const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 1, tolerance: 0.001, maxSamples: 2 }
    const r = runVariantMatrix({ catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['explicit'], explicitTuples: [{ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }], clips: [clip], assembleDocument: assembleMixed })
    const c = r.cases[0]!
    expect(c.status).toBe('incomplete'); expect(r.status).toBe('incomplete')
    expect(c.sampledFrames.length).toBeLessThanOrEqual(2)
    expect(c.untestedFrames.length).toBeGreaterThan(0)
    expect(c.testedFrames).toEqual(c.sampledFrames.filter((f) => !c.untestedFrames.includes(f)))
    for (const f of c.untestedFrames) if (c.sampledFrames.includes(f)) expect(c.testedFrames).not.toContain(f)
    const stop = r.stoppedSearches.find((s) => s.caseId === c.caseId)!
    expect(stop).toBeTruthy(); expect(stop.reason).toContain('clearance-incomplete')
    expect(stop.limit).toContain('maxSamples=2'); expect(stop.untestedFrames!.length).toBeGreaterThan(0)
    expect(stop.configurationKey).toBe(c.configurationKey); expect(stop.clipId).toBe('reach')
  })
  it('A2 pair-frame truncation (maxPairFrames=1 on colliding pair): tested frames exclude untested remainder', () => {
    const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001, maxPairFrames: 1 }
    const r = runVariantMatrix({ catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['explicit'], explicitTuples: [{ cover: 'cover-z-large', sleeve: 'sleeve-z-thick', tool: 'tool-a-short', charm: 'charm-a' }], clips: [clip], assembleDocument: assembleMixed })
    const c = r.cases[0]!
    expect(c.untestedFrames.length).toBeGreaterThan(0)
    expect(c.testedFrames).toEqual(c.sampledFrames.filter((f) => !c.untestedFrames.includes(f)))
    expect(r.stoppedSearches.some((s) => s.caseId === c.caseId && s.reason.includes('clearance-incomplete'))).toBe(true)
  })
  it('clearance disabled: no frames claimed tested; clip missing from assembly: incomplete with untested intended frames', () => {
    const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
    const tuple = [{ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }]
    const off = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: tuple, clips: [clip], assembleDocument: assembleMixed, clearance: false })
    expect(off.cases[0]!.testedFrames).toEqual([]); expect(off.cases[0]!.sampledFrames).toEqual([])
    expect(off.coverage.limitations.join(' ')).toMatch(/Clearance disabled/)
    const missing = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['explicit'], explicitTuples: tuple, clips: [{ ...clip, clipId: 'nope' }], assembleDocument: assembleMixed })
    // R6 names the unknown selected clip as an error and A2 cannot run: never passed, no tested frames.
    expect(missing.cases[0]!.status).toBe('failed'); expect(missing.cases[0]!.testedFrames).toEqual([])
    expect(missing.issues.some((i) => i.code === 'clip-unavailable')).toBe(true)
    expect(missing.cases[0]!.status).not.toBe('passed')
    expect(missing.cases[0]!.untestedFrames.length).toBeGreaterThan(0)
  })
  it('invalid cases claim no tested/sampled frames', () => {
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['full'], clips: [{ clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }], assembleDocument: assembleMixed })
    for (const c of r.cases.filter((x) => x.status === 'invalid')) { expect(c.testedFrames).toEqual([]); expect(c.sampledFrames).toEqual([]) }
  })
})

describe('V1 review drift: subset/recheck report semantics', () => {
  const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
  const req: VariantMatrixRequest = { catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['full'], clips: [clip], assembleDocument: assembleMixed }
  it('recheckAffectedCases: scoped status, executed vs catalog totals, unexecuted noted untested (not excluded)', () => {
    const full = runVariantMatrix(req)
    expect(full.scope).toBe('full'); expect(full.executedCasePairs).toBe(16); expect(full.catalogCasePairs).toBe(16)
    const re = recheckAffectedCases(req, full, 'sleeve-z-thick')
    expect(re.scope).toBe('recheck'); expect(re.status).toBe('recheck')
    expect(re.executedCasePairs).toBe(8); expect(re.catalogCasePairs).toBe(16)
    expect(re.catalogConfigurations).toBe(16); expect(re.executedConfigurations).toBe(8)
    expect(re.counts.casePairs).toBe(8); expect(re.counts.configurations).toBe(8)
    expect(re.unexecutedConfigurationKeys).toHaveLength(8)
    for (const k of re.unexecutedConfigurationKeys) expect(re.excludedConfigurationKeys).not.toContain(k)
    expect(re.coverage.limitations.join(' ')).toMatch(/Scoped recheck/)
  })
  it('zero affected modules: explicit empty recheck, never complete, no excluded configs', () => {
    const full = runVariantMatrix(req)
    const re = recheckAffectedCases(req, full, 'no-such-module')
    expect(re.status).toBe('empty'); expect(re.scope).toBe('recheck')
    expect(re.cases).toHaveLength(0); expect(re.executedCasePairs).toBe(0); expect(re.catalogCasePairs).toBe(16)
    expect(re.excludedConfigurationKeys).toEqual([]); expect(re.unexecutedConfigurationKeys).toHaveLength(16)
    expect(re.counts.passed).toBe(0)
  })
})

describe('V1 review drift: anchor, denominator, explicit tuples, cache criteria', () => {
  it('anchor-binding-missing fires with only anchorBinding (no allowedBindings) for wrong-side module', () => {
    const cat: VariantCatalog = {
      familyId: 'f', slots: [{ id: 'sleeve', allowedKinds: ['skin'], required: true, anchorBinding: 'shoulder_l' }],
      modules: [
        { id: 'sleeve-r', slotId: 'sleeve', kind: 'skin', familyId: 'f', revision: 1, bindings: ['shoulder_r', 'elbow_r'] },
        { id: 'sleeve-none', slotId: 'sleeve', kind: 'skin', familyId: 'f', revision: 1 },
      ],
    }
    expect(validateVariantSelection(cat, { sleeve: 'sleeve-r' }).some((i) => i.code === 'anchor-binding-missing')).toBe(true)
    expect(validateVariantSelection(cat, { sleeve: 'sleeve-none' }).some((i) => i.code === 'anchor-binding-missing')).toBe(true)
    const ok: VariantCatalog = { ...cat, modules: [{ id: 'sleeve-l', slotId: 'sleeve', kind: 'skin', familyId: 'f', revision: 1, bindings: ['shoulder_l'] }] }
    expect(validateVariantSelection(ok, { sleeve: 'sleeve-l' }).some((i) => i.code === 'anchor-binding-missing')).toBe(false)
  })
  it('denominator 0 for required slot with no modules; explicitTuples honored without explicit strategy', () => {
    expect(variantDenominator({ familyId: 'x', slots: [{ id: 's', allowedKinds: ['rigid'], required: true }], modules: [] })).toBe(0)
    expect(variantDenominator({ familyId: 'x', slots: [], modules: [] })).toBe(0)
    const tuple = { cover: 'cover-z-large', sleeve: 'sleeve-z-thick', tool: 'tool-z-long', charm: 'charm-b' }
    const gen = generateVariantConfigurations({ catalog: mixedCatalog(), strategies: ['nominal'], explicitTuples: [tuple], clips: [{ clipId: 'reach', step: 5 }] })
    expect(gen.configurations.some((c) => c.key === variantConfigurationKey(tuple) && c.strategies.includes('explicit'))).toBe(true)
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['nominal'], explicitTuples: [tuple], clips: [{ clipId: 'reach', step: 5 }] })
    expect(r.issues.some((i) => i.code.includes('joint'))).toBe(true)
    expect(r.coverage.strategies).toContain('explicit')
  })
  it('cache key includes clearance/delivery/validator/joint criteria — stale hits rejected', () => {
    const cat = mixedCatalog(); const sel = { cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }
    const clip: VariantClipSampling = { clipId: 'reach', step: 5 }
    const base = variantCaseCacheKey(cat, sel, clip, 'criteria-a')
    expect(variantCaseCacheKey(cat, sel, clip, 'criteria-b')).not.toBe(base)
    expect(variantCaseCacheKey({ ...cat, jointConflicts: [] }, sel, clip, 'criteria-a')).not.toBe(base)
    expect(variantCaseCacheKey(cat, sel, { ...clip, clearance: 0.5 }, 'criteria-a')).not.toBe(base)
    expect(variantCaseCacheKey({ ...cat, slots: cat.slots.map((s) => s.id === 'cover' ? { ...s, anchorBinding: 'other' } : s) }, sel, clip, 'criteria-a')).not.toBe(base)
    // End-to-end: changing validationCriteria misses cache; same criteria hits.
    const cache = new VariantMatrixCache()
    const clipT: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
    const rq: VariantMatrixRequest = { catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['explicit'], explicitTuples: [sel], clips: [clipT], assembleDocument: assembleMixed }
    const r1 = runVariantMatrix({ ...rq, validationCriteria: 'v1' }, { cache }); expect(r1.counts.cacheHits).toBe(0)
    const r2 = runVariantMatrix({ ...rq, validationCriteria: 'v1' }, { cache }); expect(r2.counts.cacheHits).toBe(1)
    const r3 = runVariantMatrix({ ...rq, validationCriteria: 'v2' }, { cache }); expect(r3.counts.cacheHits).toBe(0)
    const r4 = runVariantMatrix({ ...rq, validationCriteria: 'v2', clearance: false }, { cache }); expect(r4.counts.cacheHits).toBe(0); expect(r4.cases[0]!.testedFrames).toEqual([])
  })
})

describe('V1 review drift 2: exhaustiveCombinatorial derived from actual execution', () => {
  const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
  it('maxCases-truncated full run: exhaustive false, complete never claimed', () => {
    const r = runVariantMatrix({ catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['full'], clips: [clip], maxCases: 3, assembleDocument: assembleMixed })
    expect(r.coverage.exhaustiveCombinatorial).toBe(false); expect(r.status).toBe('partial')
    expect(r.coverage.limitations.join(' ')).toMatch(/did not execute completely/)
  })
  it('scoped recheck and zero-case empty recheck: exhaustive false even with full strategy', () => {
    const req: VariantMatrixRequest = { catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['full'], clips: [clip], assembleDocument: assembleMixed }
    const full = runVariantMatrix(req); expect(full.coverage.exhaustiveCombinatorial).toBe(true)
    const re = recheckAffectedCases(req, full, 'sleeve-z-thick')
    expect(re.coverage.exhaustiveCombinatorial).toBe(false); expect(re.scope).toBe('recheck')
    const zero = recheckAffectedCases(req, full, 'no-such-module')
    expect(zero.coverage.exhaustiveCombinatorial).toBe(false); expect(zero.status).toBe('empty'); expect(zero.cases).toHaveLength(0)
    const sub = runVariantMatrix(req, { onlyCaseIds: new Set([full.cases[0]!.caseId]) })
    expect(sub.coverage.exhaustiveCombinatorial).toBe(false)
  })
  it('cancelled full run: exhaustive false', () => {
    const ctl = new AbortController()
    const r = runVariantMatrix({ catalog: mixedCatalog(), strategies: ['full'], clips: [clip] }, { signal: ctl.signal, onCase: (_c, i) => { if (i === 0) ctl.abort() } })
    expect(r.coverage.exhaustiveCombinatorial).toBe(false)
  })
})

describe('V1 review drift 2b: empty required slot with default strategies fabricates nothing', () => {
  const emptyCat: VariantCatalog = { familyId: 'x', slots: [{ id: 's', allowedKinds: ['rigid'], required: true }], modules: [] }
  it('default strategies: no configurations, denominator 0, status empty (never complete)', () => {
    const gen = generateVariantConfigurations({ catalog: emptyCat, clips: [{ clipId: 'reach', step: 5 }] })
    expect(gen.denominator).toBe(0); expect(gen.configurations).toEqual([])
    const r = runVariantMatrix({ catalog: emptyCat, clips: [{ clipId: 'reach', step: 5, start: 0, end: 10 }] })
    expect(r.denominator).toBe(0); expect(r.catalogConfigurations).toBe(0); expect(r.cases).toEqual([])
    expect(r.status).not.toBe('complete'); expect(r.status).toBe('empty')
    expect(r.coverage.exhaustiveCombinatorial).toBe(false)
  })
  it('mixed catalog with one empty required slot: zero valid configurations under default strategies', () => {
    const cat = mixedCatalog({ modules: mixedCatalog().modules.filter((m) => m.slotId !== 'sleeve') })
    const gen = generateVariantConfigurations({ catalog: cat, clips: [{ clipId: 'reach', step: 5 }] })
    expect(gen.denominator).toBe(0); expect(gen.configurations).toEqual([])
  })
})

describe('V1 review drift 4: A2 skipped parts subtract frames from testedFrames', () => {
  it('invalid skin bind (A2 skipped part): sampled frames all untested, stopped search names skip, never passed/complete', () => {
    const assembleCorrupt = (_sel: VariantSelection): ProjectDocument => {
      const doc = structuredClone(assembleMixed({ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }))
      const rec = doc.skins!.find((s) => s.rows.length > 0)!
      rec.rows[0]!.influences = [{ joint: 'no-such-joint', weight: 1 }]
      return doc
    }
    const clip: VariantClipSampling = { clipId: 'reach', start: 0, end: 10, step: 5, tolerance: 0.001 }
    const r = runVariantMatrix({ catalog: mixedCatalog({ jointConflicts: [] }), strategies: ['explicit'], explicitTuples: [{ cover: 'cover-a-small', sleeve: 'sleeve-a-thin', tool: 'tool-a-short', charm: 'charm-a' }], clips: [clip], assembleDocument: assembleCorrupt })
    const c = r.cases[0]!
    expect(c.sampledFrames.length).toBeGreaterThan(0)
    // skipped part is untested at every sampled frame
    for (const f of c.sampledFrames) { expect(c.untestedFrames).toContain(f); expect(c.testedFrames).not.toContain(f) }
    expect(c.testedFrames).toEqual([])
    expect(c.status).not.toBe('passed'); expect(r.status).not.toBe('complete')
    expect(c.issues.some((i) => i.code === 'clearance-skipped-part')).toBe(true)
    expect(r.stoppedSearches.some((s) => s.caseId === c.caseId && (s.reason.includes('skipped') || s.reason.includes('clearance-incomplete')) && (s.untestedFrames?.length ?? 0) > 0)).toBe(true)
  })
})

describe('V1 production M1 modules: extracted sleeve metadata drives catalog + rig-mismatch rejection', () => {
  it('extractWeightedModule metadata (bindings/layout) feeds catalog; foreign-layout sleeve rejected', () => {
    const thin = extractedSleeve('sleeve-thin-v1', 0.4)
    const thick = extractedSleeve('sleeve-thick-v1', 1.5)
    expect(thin.metadata.closedBindingSet).toContain('shoulder')
    expect(thin.metadata.layoutDigest).toBe(thick.metadata.layoutDigest)
    const cat: VariantCatalog = {
      familyId: 'arm-family', layoutDigest: thin.metadata.layoutDigest, sourceRevision: 5,
      slots: [{ id: 'sleeve', allowedKinds: ['skin'], required: true, anchorBinding: 'shoulder', allowedBindings: ['shoulder', 'elbow'] }],
      modules: [thin, thick].map((m, i) => ({
        id: i === 0 ? 'sleeve-thin' : 'sleeve-thick', slotId: 'sleeve', kind: m.metadata.kind, familyId: 'arm-family',
        layoutDigest: m.metadata.layoutDigest, revision: 'r1', bindings: m.metadata.closedBindingSet, partIds: m.metadata.skinPartIds,
      })),
    }
    expect(validateVariantSelection(cat, { sleeve: 'sleeve-thin' })).toEqual([])
    const foreign: VariantCatalog = { ...cat, modules: [...cat.modules, { id: 'sleeve-foreign', slotId: 'sleeve', kind: 'skin', familyId: 'arm-family', layoutDigest: 'foreign-layout', revision: 'r1', bindings: ['shoulder'], partIds: [] }] }
    expect(validateVariantSelection(foreign, { sleeve: 'sleeve-foreign' }).some((i) => i.code === 'rig-mismatch')).toBe(true)
    const wrongSide: VariantCatalog = { ...cat, modules: [...cat.modules, { id: 'sleeve-wrongside', slotId: 'sleeve', kind: 'skin', familyId: 'arm-family', layoutDigest: thin.metadata.layoutDigest, revision: 'r1', bindings: ['elbow'], partIds: [] }] }
    expect(validateVariantSelection(wrongSide, { sleeve: 'sleeve-wrongside' }).some((i) => i.code === 'anchor-binding-missing')).toBe(true)
  })
})
