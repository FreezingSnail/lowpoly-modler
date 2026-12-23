// R1 (lowpoly-modler-ncvw.6) measurement probe: visible-Bones cost on identical frames.
// Test-only harness. No production code is changed or imported mutably.
// Run: node --import tsx scripts/benchmark/runway/rig-probe.mjs [--json]
import { readFileSync } from 'node:fs'
import * as THREE from 'three'
import { runwayFixture } from './fixture.mjs'
import { distribution } from './metrics.mjs'
import { buildRigDisplay, rigSegmentIdForJoint } from '../../../src/viewport/rigDisplayModel.ts'
import { createRigDisplayBranchingCharacterDocument } from '../../../src/viewport/rigDisplayFixtures.ts'
import { resolveRigViewportGate, resolveRigViewportMasks } from '../../../src/viewport/rigViewport.ts'
import { RigOverlay } from '../../../src/viewport/rigOverlay.ts'
import { resolveClipTracks, sampleClipPose } from '../../../src/editor/animationPose.ts'
import { evaluateSharedRigCompatibility } from '../../../src/editor/sharedRig.ts'
import { socketOf } from '../../../src/editor/document.ts'
import { analyzeWorldMatrix, createParentWorldMatrix } from '../../../src/scene/sceneMath.ts'

const JSON_OUT = process.argv.includes('--json')
const N = Number(process.env.RIG_PROBE_N ?? 60) // >=30 required; interleaved rounds
const EPS = 1e-9

function frameOverrides(doc, clip, frame) {
  const sampled = sampleClipPose(resolveClipTracks(doc, clip), frame)
  const map = new Map()
  for (const [id, p] of sampled) map.set(id, { position: { ...p.position }, rotation: { ...p.rotation }, ...(p.scale ? { scale: { ...p.scale } } : {}) })
  return map
}
const cloneV = v => ({ x: v.x, y: v.y, z: v.z })
const cloneQ = q => ({ x: q.x, y: q.y, z: q.z, w: q.w })
const SOURCE_ORDER = ['group-pivot', 'shared-rig', 'animation-target', 'ancestor']

// ---- modeled topology traversal count (replicates walks in buildRigDisplay; static per doc) ----
function modeledTraversals(doc, model) {
  const groupsById = new Map(doc.groups.map(g => [g.id, g]))
  const nodesById = new Map()
  for (const g of doc.groups) if (!nodesById.has(g.id)) nodesById.set(g.id, g)
  for (const p of doc.parts) if (!nodesById.has(p.id)) nodesById.set(p.id, p)
  const selected = new Set(model.jointIds)
  let ancestorClosure = 0, nearest = 0, geometry = 0, parentWorld = 0
  const initialSources = new Set()
  for (const g of doc.groups) if (socketOf(g) === null) initialSources.add(g.id)
  for (const c of doc.sharedRig?.controls ?? []) if (groupsById.has(c.groupId)) initialSources.add(c.groupId)
  for (const clip of doc.clips) for (const t of clip.tracks) if (nodesById.has(t.nodeId)) initialSources.add(t.nodeId)
  for (const id of initialSources) {
    let pid = nodesById.get(id)?.parentGroupId ?? null; const seen = new Set([id])
    while (pid !== null && !seen.has(pid)) { seen.add(pid); ancestorClosure++; const p = groupsById.get(pid); if (!p) break; pid = p.parentGroupId }
  }
  for (const id of model.jointIds) {
    let pid = nodesById.get(id)?.parentGroupId ?? null; const seen = new Set([id])
    while (pid !== null && !seen.has(pid)) { seen.add(pid); nearest++; const p = groupsById.get(pid); if (!p) break; pid = p.parentGroupId }
    let qid = nodesById.get(id)?.parentGroupId ?? null; const seen2 = new Set([id])
    while (qid !== null && !seen2.has(qid)) { seen2.add(qid); parentWorld++; const g = groupsById.get(qid); if (!g) break; qid = g.parentGroupId }
  }
  for (const part of doc.parts) {
    if (selected.has(part.id)) continue
    let pid = part.parentGroupId; const seen = new Set([part.id])
    while (pid !== null && !seen.has(pid)) { seen.add(pid); geometry++; if (selected.has(pid)) break; const p = groupsById.get(pid); if (!p) break; pid = p.parentGroupId }
  }
  return { ancestorClosure, nearestAncestor: nearest, geometryOwnership: geometry, parentWorldMatrix: parentWorld, total: ancestorClosure + nearest + geometry + parentWorld }
}

// ---- test-only immutable topology plan prototype (dynamic parts stay dynamic) ----
function buildPlan(doc) {
  const groupsById = new Map(), nodesById = new Map(), ambiguous = new Set(), diagnostics = [], dkeys = new Set()
  const addD = d => { const k = [d.kind, d.nodeId ?? '', d.parentJointId ?? '', d.bindingName ?? '', d.clipId ?? '', d.field ?? ''].join('|'); if (dkeys.has(k)) return; dkeys.add(k); diagnostics.push(d) }
  for (const g of doc.groups) { if (!groupsById.has(g.id)) groupsById.set(g.id, g); if (nodesById.has(g.id)) { ambiguous.add(g.id); continue } nodesById.set(g.id, { node: g, kind: 'group' }) }
  for (const p of doc.parts) { if (nodesById.has(p.id)) { ambiguous.add(p.id); continue } nodesById.set(p.id, { node: p, kind: 'part' }) }
  for (const id of ambiguous) addD({ kind: 'ambiguous-node-id', severity: 'error', message: `Node id "${id}" is used by more than one live node`, nodeId: id })
  const sourceKinds = new Map(), binding = new Map(), clipIds = new Map()
  const mark = (id, s) => { if (!sourceKinds.has(id)) sourceKinds.set(id, new Set()); sourceKinds.get(id).add(s) }
  for (const g of doc.groups) if (socketOf(g) === null) mark(g.id, 'group-pivot')
  const compat = evaluateSharedRigCompatibility(doc)
  if (compat !== null) for (const d of compat.diagnostics) {
    if (d.kind === 'missing-control') addD({ kind: 'missing-shared-rig-control', severity: 'error', message: d.message, nodeId: d.groupId, bindingName: d.bindingName })
    else if (d.kind === 'changed-parent') addD({ kind: 'shared-rig-parent-changed', severity: 'warning', message: d.message, nodeId: d.groupId, bindingName: d.bindingName })
    else addD({ kind: 'shared-rig-rest-changed', severity: 'warning', message: d.message, nodeId: d.groupId, bindingName: d.bindingName, ...(d.field === undefined ? {} : { field: d.field }) })
  }
  for (const c of doc.sharedRig?.controls ?? []) { if (!groupsById.has(c.groupId)) continue; mark(c.groupId, 'shared-rig'); if (!binding.has(c.groupId)) binding.set(c.groupId, c.bindingName) }
  for (const clip of doc.clips) for (const t of clip.tracks) {
    if (!nodesById.has(t.nodeId)) { addD({ kind: 'missing-animation-target', severity: 'error', message: `Animation clip "${clip.name}" targets missing node "${t.nodeId}"`, nodeId: t.nodeId, clipId: clip.id }); continue }
    mark(t.nodeId, 'animation-target'); if (!clipIds.has(t.nodeId)) clipIds.set(t.nodeId, new Set()); clipIds.get(t.nodeId).add(clip.id)
  }
  for (const sourceId of [...sourceKinds.keys()]) {
    const sel = nodesById.get(sourceId); if (!sel) continue
    const seen = new Set([sourceId]); let pid = sel.node.parentGroupId
    while (pid !== null) {
      if (seen.has(pid)) { addD({ kind: 'parent-cycle', severity: 'error', message: `Node "${sourceId}" parent chain repeats "${pid}"`, nodeId: sourceId }); break }
      seen.add(pid); const parent = groupsById.get(pid)
      if (!parent) { addD({ kind: 'missing-parent', severity: 'error', message: `Node "${sourceId}" references missing parent group "${pid}"`, nodeId: sourceId }); break }
      if (!sourceKinds.has(pid)) mark(pid, 'ancestor'); pid = parent.parentGroupId
    }
  }
  const orderedIds = [], seenIds = new Set()
  for (const g of doc.groups) if (sourceKinds.has(g.id) && !seenIds.has(g.id)) { seenIds.add(g.id); orderedIds.push(g.id) }
  for (const p of doc.parts) if (sourceKinds.has(p.id) && !seenIds.has(p.id)) { seenIds.add(p.id); orderedIds.push(p.id) }
  const selectedIds = new Set(orderedIds)
  const parentById = new Map()
  for (const id of orderedIds) {
    const sel = nodesById.get(id); if (!sel) { parentById.set(id, null); continue }
    const seen = new Set([id]); let pid = sel.node.parentGroupId, nearest = null
    while (pid !== null) {
      if (seen.has(pid)) { addD({ kind: 'parent-cycle', severity: 'error', message: `Joint "${id}" parent chain repeats "${pid}"`, nodeId: id }); nearest = null; break }
      seen.add(pid); const parent = groupsById.get(pid)
      if (!parent) { addD({ kind: 'missing-parent', severity: 'error', message: `Joint "${id}" references missing parent group "${pid}"`, nodeId: id }); break }
      if (nearest === null && selectedIds.has(pid)) nearest = pid; pid = parent.parentGroupId
    }
    parentById.set(id, nearest)
  }
  const childIdsByParent = new Map()
  for (const id of orderedIds) { const p = parentById.get(id) ?? null; if (p === null) continue; if (!childIdsByParent.has(p)) childIdsByParent.set(p, []); childIdsByParent.get(p).push(id) }
  const geometryIdsByJoint = new Map(orderedIds.map(id => [id, []])); const unassociated = []
  for (const part of doc.parts) {
    const sel = nodesById.get(part.id)
    if (sel?.kind === 'part' && selectedIds.has(part.id)) { geometryIdsByJoint.get(part.id)?.push(part.id); continue }
    const seen = new Set([part.id]); let pid = part.parentGroupId, owner = null
    while (pid !== null) {
      if (seen.has(pid)) { addD({ kind: 'parent-cycle', severity: 'error', message: `Part "${part.id}" parent chain repeats "${pid}"`, nodeId: part.id }); break }
      seen.add(pid); const parent = groupsById.get(pid)
      if (!parent) { addD({ kind: 'missing-parent', severity: 'error', message: `Part "${part.id}" references missing parent group "${pid}"`, nodeId: part.id }); break }
      if (selectedIds.has(pid)) { owner = pid; break } pid = parent.parentGroupId
    }
    if (owner === null) unassociated.push(part.id); else geometryIdsByJoint.get(owner)?.push(part.id)
  }
  return Object.freeze({ groupsById, nodesById, diagnostics: Object.freeze(diagnostics), sourceKinds, binding, clipIds, orderedIds: Object.freeze(orderedIds), parentById, childIdsByParent, geometryIdsByJoint, unassociatedGeometryIds: Object.freeze(unassociated) })
}
function buildFromPlan(doc, plan, poseOverrides) {
  const diagnostics = [...plan.diagnostics]; const dkeys = new Set(diagnostics.map(d => [d.kind, d.nodeId ?? '', d.parentJointId ?? '', d.bindingName ?? '', d.clipId ?? '', d.field ?? ''].join('|')))
  const addD = d => { const k = [d.kind, d.nodeId ?? '', d.parentJointId ?? '', d.bindingName ?? '', d.clipId ?? '', d.field ?? ''].join('|'); if (dkeys.has(k)) return; dkeys.add(k); diagnostics.push(d) }
  const worldPos = new Map(), worldTr = new Map()
  for (const id of plan.orderedIds) {
    const sel = plan.nodesById.get(id); if (!sel) continue
    const node = sel.node, pose = poseOverrides?.get(id)
    const position = pose?.position ?? node.position, rotation = pose?.rotation ?? node.rotation, scale = pose?.scale ?? node.scale
    const handle = createParentWorldMatrix(node, doc, poseOverrides, plan.groupsById).multiply(new THREE.Matrix4().compose(new THREE.Vector3(position.x, position.y, position.z), new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w), new THREE.Vector3(scale.x, scale.y, scale.z)))
    const a = analyzeWorldMatrix(handle)
    worldPos.set(id, { x: handle.elements[12], y: handle.elements[13], z: handle.elements[14] })
    worldTr.set(id, { worldMatrix: Array.from(handle.elements), worldRotation: a.trs === null ? null : cloneQ(a.trs.rotation), worldScale: a.trs === null ? null : cloneV(a.trs.scale) })
  }
  const segments = [], segByChild = new Map(), coincidentIds = [], coincidentSet = new Set()
  for (const id of plan.orderedIds) {
    const pid = plan.parentById.get(id) ?? null; if (pid === null) continue
    const from = worldPos.get(pid), to = worldPos.get(id); if (!from || !to) continue
    const length = Math.hypot(from.x - to.x, from.y - to.y, from.z - to.z)
    if (!(length > EPS)) { coincidentIds.push(id); coincidentSet.add(id); addD({ kind: 'coincident-pivots', severity: 'info', message: `Joint "${id}" shares its parent pivot position; segment omitted`, nodeId: id, parentJointId: pid }); continue }
    const sid = rigSegmentIdForJoint(id); segByChild.set(id, sid)
    segments.push({ id: sid, ownerJointId: id, parentJointId: pid, childJointId: id, from: cloneV(from), to: cloneV(to), length })
  }
  const joints = []
  for (const id of plan.orderedIds) {
    const sel = plan.nodesById.get(id); if (!sel) continue
    const wp = worldPos.get(id), wt = worldTr.get(id); if (!wp || !wt) continue
    const pid = plan.parentById.get(id) ?? null, children = [...(plan.childIdsByParent.get(id) ?? [])]
    const src = plan.sourceKinds.get(id), clips = plan.clipIds.get(id)
    joints.push({ id, nodeId: id, kind: sel.kind, name: sel.node.name, parentJointId: pid, childJointIds: children, isRoot: pid === null, isTerminal: children.length === 0, isBranch: children.length > 1, coincidentWithParent: coincidentSet.has(id), parentSegmentId: segByChild.get(id) ?? null, worldPosition: wp, worldMatrix: wt.worldMatrix, worldRotation: wt.worldRotation, worldScale: wt.worldScale, geometryIds: [...(plan.geometryIdsByJoint.get(id) ?? [])], bindingName: plan.binding.get(id) ?? null, sources: src === undefined ? [] : SOURCE_ORDER.filter(s => src.has(s)), clipIds: clips === undefined ? [] : [...clips] })
  }
  return { rootJointIds: joints.filter(j => j.isRoot).map(j => j.id), jointIds: joints.map(j => j.id), segmentIds: segments.map(s => s.id), terminalJointIds: joints.filter(j => j.isTerminal).map(j => j.id), branchJointIds: joints.filter(j => j.isBranch).map(j => j.id), coincidentJointIds: coincidentIds, joints, segments, diagnostics, unassociatedGeometryIds: [...plan.unassociatedGeometryIds] }
}
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ---- hidden-gate source proof: gate return precedes buildRigDisplay in syncRigOverlayNow ----
const vpSrc = readFileSync(new URL('../../../src/viewport/Viewport.tsx', import.meta.url), 'utf8')
const fnStart = vpSrc.indexOf('const syncRigOverlayNow')
const fnSlice = vpSrc.slice(fnStart, vpSrc.indexOf('const resize', fnStart))
const gateProof = {
  gateReturnBeforeBuild: fnSlice.indexOf('if (!gate.visible)') !== -1 && fnSlice.indexOf('if (!gate.visible)') < fnSlice.indexOf('buildRigDisplay(document'),
  overlaySyncAfterBuild: fnSlice.indexOf('rigOverlay.sync(model') > fnSlice.indexOf('buildRigDisplay(document'),
  generationDisposeBeforeGate: fnSlice.indexOf('disposeRigOverlay()') < fnSlice.indexOf('buildRigDisplay(document'),
}

// ---- simulated syncRigOverlayNow gate path (counter proof) ----
function simulatedSync(doc, overrides, display, counters) {
  const gate = resolveRigViewportGate({ mode: 'animate', display })
  counters.gateCalls++
  if (!gate.visible) { counters.hiddenReturns++; return null }
  counters.builds++; const model = buildRigDisplay(doc, { poseOverrides: overrides }); counters.overlaySyncs++; return model
}

function benchDoc(label, doc, clip) {
  const frames = Array.from({ length: N }, (_, i) => i % 97)
  const overrides = frames.map(f => frameOverrides(doc, clip, f))
  const rest = buildRigDisplay(doc)
  const plan = buildPlan(doc)
  const trav = modeledTraversals(doc, rest)
  const terminal = rest.terminalJointIds[0] ?? null
  // parity: prototype vs uncached on every sampled frame + rest
  let parityFrames = 0, parityMismatch = 0
  for (let i = 0; i < N; i++) { parityFrames++; if (!deepEqual(buildFromPlan(doc, plan, overrides[i]), buildRigDisplay(doc, { poseOverrides: overrides[i] }))) parityMismatch++ }
  if (!deepEqual(buildFromPlan(doc, plan, undefined), rest)) parityMismatch++
  // coincident-separating parity: move every joint +0.25 x (separates coincident pivots)
  const separated = new Map([...(rest.joints.map(j => [j.id, j]))].map(([id, j]) => [id, { position: { x: j.worldPosition.x + 0.25, y: j.worldPosition.y, z: j.worldPosition.z }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }]))
  const sepParity = deepEqual(buildFromPlan(doc, plan, separated), buildRigDisplay(doc, { poseOverrides: separated }))

  countersSetup: { // warmup
    for (let i = 0; i < 10; i++) { buildRigDisplay(doc, { poseOverrides: overrides[i] }); buildFromPlan(doc, plan, overrides[i]) }
  }
  const samples = { controlEmpty: [], bonesOffGate: [], fullBuild: [], masksOnly: [], pinnedTerminalMasksOnly: [], prototypeBuild: [] }
  const counters = { gateCalls: 0, builds: 0, overlaySyncs: 0, hiddenReturns: 0 }
  const offCounters = { gateCalls: 0, builds: 0, overlaySyncs: 0, hiddenReturns: 0 }
  const offDisplay = { bones: false, overlays: { rig: true }, cleanView: false }
  const onDisplay = { bones: true, overlays: { rig: true }, cleanView: false }
  for (let i = 0; i < N; i++) {
    let t0 = performance.now(); t1: {} // control: timer pair only
    samples.controlEmpty.push(performance.now() - t0)
    t0 = performance.now(); simulatedSync(doc, overrides[i], offDisplay, offCounters); samples.bonesOffGate.push(performance.now() - t0)
    t0 = performance.now(); const m = buildRigDisplay(doc, { poseOverrides: overrides[i] }); counters.builds++; samples.fullBuild.push(performance.now() - t0)
    t0 = performance.now(); resolveRigViewportMasks({ document: doc, model: m }); samples.masksOnly.push(performance.now() - t0)
    if (terminal) { t0 = performance.now(); resolveRigViewportMasks({ document: doc, model: m, visibleJointIds: [terminal] }); samples.pinnedTerminalMasksOnly.push(performance.now() - t0) }
    t0 = performance.now(); buildFromPlan(doc, plan, overrides[i]); samples.prototypeBuild.push(performance.now() - t0)
  }
  // overlay sync timing (prebuilt models, reused overlay like Viewport)
  let overlay = null, overlayError = null
  const overlaySamples = { full: [], pinnedTerminal: [] }; let fullHit = null, pinnedHit = null, fullJoints = null, pinnedJoints = null
  try {
    overlay = new RigOverlay({ width: 800, height: 600, pixelRatio: 1 })
    const models = overrides.map(o => buildRigDisplay(doc, { poseOverrides: o }))
    for (let i = 0; i < N; i++) {
      let t0 = performance.now(); overlay.sync(models[i], {}); overlaySamples.full.push(performance.now() - t0)
      if (i === 0) { fullHit = overlay.hitTargetCount; fullJoints = overlay.jointCount }
      if (terminal) { t0 = performance.now(); overlay.sync(models[i], { visibleJointIds: [terminal] }); overlaySamples.pinnedTerminal.push(performance.now() - t0); if (i === 0) { pinnedHit = overlay.hitTargetCount; pinnedJoints = overlay.jointCount } }
    }
  } catch (e) { overlayError = String(e?.message ?? e) }
  const dist = o => { const d = distribution(o); return { n: d.n, medianMs: d.medianMs, p95Ms: d.p95Ms } }
  // simulated gate counter sanity on visible path
  const onCounters = { gateCalls: 0, builds: 0, overlaySyncs: 0, hiddenReturns: 0 }
  simulatedSync(doc, overrides[0], onDisplay, onCounters)
  return {
    label, groups: doc.groups.length, parts: doc.parts.length, clips: doc.clips.length,
    sharedRig: doc.sharedRig !== undefined, joints: rest.jointIds.length, segments: rest.segmentIds.length,
    roots: rest.rootJointIds.length, terminals: rest.terminalJointIds.length, branches: rest.branchJointIds.length,
    coincidentAtRest: rest.coincidentJointIds, diagnosticsAtRest: rest.diagnostics.length,
    unassociated: rest.unassociatedGeometryIds.length, terminalPinned: terminal,
    modeledTraversalsPerBuild: trav,
    gateProof, bonesOffCounters: offCounters, bonesOnCounters: onCounters,
    parity: { framesChecked: parityFrames + 1, mismatches: parityMismatch, coincidentSeparatingParity: sepParity },
    timing: Object.fromEntries(Object.entries(samples).filter(([, v]) => v.length).map(([k, v]) => [k, dist(v)])),
    overlay: overlayError ? { error: overlayError } : { syncFull: dist(overlaySamples.full), syncPinnedTerminal: overlaySamples.pinnedTerminal.length ? dist(overlaySamples.pinnedTerminal) : null, fullHitTargets: fullHit, pinnedHitTargets: pinnedHit, fullVisibleJoints: fullJoints, pinnedVisibleJoints: pinnedJoints, updates: N },
  }
}

const runway = runwayFixture()
const character = createRigDisplayBranchingCharacterDocument()
const results = [
  benchDoc('runway-fixture', runway, runway.clips[0]),
  benchDoc('character-fixture', character, character.clips[0]),
]
const out = { N, gateSourceProof: gateProof, docs: results }
if (JSON_OUT) console.log(JSON.stringify(out, null, 2))
else {
  console.log(`N=${N} rounds interleaved, frames cycling 0..96, node ${process.version}`)
  console.log('gate source proof:', JSON.stringify(gateProof))
  for (const d of results) {
    console.log(`\n== ${d.label}: groups=${d.groups} parts=${d.parts} clips=${d.clips} sharedRig=${d.sharedRig} joints=${d.joints} segments=${d.segments} roots=${d.roots} terminals=${d.terminals} branches=${d.branches} coincidentRest=${JSON.stringify(d.coincidentAtRest)} diagnostics=${d.diagnosticsAtRest} unassociated=${d.unassociated}`)
    console.log(' modeled traversals/build:', JSON.stringify(d.modeledTraversalsPerBuild))
    console.log(' bonesOff counters:', JSON.stringify(d.bonesOffCounters), ' bonesOn:', JSON.stringify(d.bonesOnCounters))
    console.log(' parity:', JSON.stringify(d.parity), ' pinnedTerminal=', d.terminalPinned)
    for (const [k, v] of Object.entries(d.timing)) console.log(`  ${k}: median=${v.medianMs.toFixed(4)}ms p95=${v.p95Ms.toFixed(4)}ms n=${v.n}`)
    console.log(' overlay:', JSON.stringify(d.overlay))
  }
}
export { buildPlan, buildFromPlan }
