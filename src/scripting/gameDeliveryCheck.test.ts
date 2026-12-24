import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { captureSharedRig } from '../editor/sharedRig'
import { createBoxMesh } from '../editor/primitives'
import { createPart } from '../editor/document'
import { planGameDeliveryCheck, classifyClipDisplacement, gameDeliveryContextHash } from './gameDeliveryCheck'
import { analyzeAsset } from './assetCheck'
import { createLiveEditorApi } from './liveEditorApi'
import { validateInspectionQuery } from './editDsl'
import {
  buildGlbDeliveryCheck,
  buildGlbExportPlan,
  gameDeliveryIssueTarget,
  parseGlbDeliveryLimits,
} from '../ui/glbExportDialogModel'
import { resolveExportSummary } from '../ui/exportSummary'
import GlbExportDialog from '../ui/GlbExportDialog'

const tf = (position: Vec3 = { x: 0, y: 0, z: 0 }, o: Partial<Transform> = {}): Transform => ({
  ...createIdentityTransform(), position: { ...position }, ...o,
})
const key = (frame: number, position: Vec3) => ({ frame, position: { ...position }, rotation: { x: 0, y: 0, z: 0, w: 1 } })

function docWith(clips: ProjectDocument['clips'] = [], extra: Partial<ProjectDocument> = {}): ProjectDocument {
  return createProject({
    groups: [createGroup({ id: 'root-a', name: 'RootA', transform: tf() }), createGroup({ id: 'root-b', name: 'RootB', transform: tf({ x: 5, y: 0, z: 0 }) })],
    parts: [
      createPrimitivePart({ id: 'part-a', name: 'A', kind: 'box', parentGroupId: 'root-a' }),
      createPrimitivePart({ id: 'part-b', name: 'B', kind: 'box', parentGroupId: 'root-b' }),
    ],
    clips,
    ...extra,
  })
}

function carDoc(clips: ProjectDocument['clips']): ProjectDocument {
  const document = createProject({
    id: 'car', name: 'Car',
    groups: [
      createGroup({ id: 'g-car', name: 'Car', transform: tf({ x: 1, y: 0, z: 0 }) }),
      createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-car', transform: tf({ x: 0.8, y: 0, z: 0 }) }),
    ],
    parts: [createPart({ id: 'part-wheel', name: 'WheelMesh', parentGroupId: 'g-wheel', mesh: createBoxMesh({ idPrefix: 'part-wheel' }) })],
    clips,
  })
  return captureSharedRig(document, 'g-car', 'car')
}

const driveClip = (loop: boolean, end = { x: 1, y: 0, z: 0 }) => ({
  id: 'clip-drive', name: 'Drive', endFrame: 24, loop,
  tracks: [{ nodeId: 'g-car', keys: [key(0, { x: 1, y: 0, z: 0 }), key(24, end)] }],
})

describe('planGameDeliveryCheck verdicts', () => {
  it('valid legacy export passes legacy profile; game profile without engine evidence is unavailable, never pass', () => {
    const doc = carDoc([driveClip(false)])
    const legacy = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car', limits: { maxMeshes: 10, maxSurfaces: 10 } })
    expect(legacy.legacyPass).toBe(true)
    expect(legacy.verdict).toBe('pass')
    expect(legacy.counts.meshes).toBe(1)
    expect(legacy.counts.triangles).toBeGreaterThan(0)
    expect(legacy.counts.joints).toBeGreaterThan(0)

    const game = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', limits: { maxMeshes: 10 } })
    expect(game.verdict).toBe('unavailable')
    expect(game.checks.find((c) => c.id === 'engine-verification')?.status).toBe('unavailable')
    expect(game.issues.some((i) => i.code === 'missing-engine-verification')).toBe(true)

    const verified = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', engineVerified: true, engineName: 'Godot' })
    expect(verified.verdict).toBe('pass')
  })

  it('stale revision/context is reported, never a pass', () => {
    const doc = carDoc([driveClip(false)])
    const stale = planGameDeliveryCheck({ document: doc, profile: 'legacy', revision: 9, checkedRevision: 3, engineVerified: true })
    expect(stale.stale).toBe(true)
    expect(stale.verdict).toBe('stale')
    expect(stale.issues.some((i) => i.code === 'stale-check')).toBe(true)

    const hashStale = planGameDeliveryCheck({ document: doc, profile: 'legacy', checkedContextHash: 'deadbeef', engineVerified: true })
    expect(hashStale.verdict).toBe('stale')
    expect(gameDeliveryContextHash(doc)).toMatch(/^[0-9a-f]{8}$/)
    expect(gameDeliveryContextHash(doc)).toBe(gameDeliveryContextHash(doc))
  })

  it('invalid numeric limits fail and are not treated as unlimited', () => {
    const doc = carDoc([driveClip(false)])
    const r = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car', limits: { maxMeshes: -1, maxTriangles: Number.NaN, maxSpanM: 0 } })
    expect(r.invalidLimitFields).toEqual(expect.arrayContaining(['maxMeshes', 'maxTriangles', 'maxSpanM']))
    expect(r.verdict).toBe('fail')
    expect(r.checks.find((c) => c.id === 'limits-valid')?.status).toBe('fail')
    expect(r.issues.some((i) => i.code === 'invalid-numeric-limit')).toBe(true)
  })

  it('empty project fails; multiple roots with selected root is partial coverage', () => {
    const empty = planGameDeliveryCheck({ document: createProject({ groups: [createGroup({ id: 'g-empty', name: 'Empty' })], parts: [] }), profile: 'legacy' })
    expect(empty.verdict).toBe('fail')
    expect(empty.checks.find((c) => c.id === 'project-nonempty')?.status).toBe('fail')

    const multi = planGameDeliveryCheck({ document: docWith(), profile: 'legacy', rootGroupId: 'root-a' })
    expect(multi.coverage).toBe('partial')
    expect(multi.scope).toBe('selected-root')
    expect(multi.counts.parts).toBe(2)
    expect(multi.deliveredCounts?.meshes).toBeGreaterThan(multi.counts.meshes ?? 99)
    expect(multi.issues.some((i) => i.code === 'partial-coverage' && i.nodeIds.includes('part-b'))).toBe(true)
    expect(gameDeliveryIssueTarget(multi.issues.find((i) => i.code === 'partial-coverage')!)).toBe('part-b')
  })

  it('incomplete contact pages block a game-profile pass', () => {
    const doc = carDoc([driveClip(false)])
    const r = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', engineVerified: true, contact: { expectedPages: 4, receivedPages: 2 } })
    expect(r.checks.find((c) => c.id === 'contact-pages')?.status).toBe('incomplete')
    expect(r.verdict).toBe('incomplete')
    expect(r.issues.some((i) => i.code === 'incomplete-contact-pages')).toBe(true)
    const ok = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', engineVerified: true, contact: { expectedPages: 4, receivedPages: 4 } })
    expect(ok.checks.find((c) => c.id === 'contact-pages')?.status).toBe('pass')
  })

  it('contact {} and received-only are incomplete, never pass', () => {
    const doc = carDoc([driveClip(false)])
    for (const contact of [{}, { receivedPages: 4 }, { expectedPages: 0, receivedPages: 0 }, { complete: false }] as const) {
      const r = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', engineVerified: true, contact })
      expect(r.checks.find((c) => c.id === 'contact-pages')?.status).toBe('incomplete')
      expect(r.verdict).toBe('incomplete')
      expect(r.issues.some((i) => i.code === 'incomplete-contact-pages')).toBe(true)
    }
    const explicit = planGameDeliveryCheck({ document: doc, profile: 'game', rootGroupId: 'g-car', engineVerified: true, contact: { complete: true } })
    expect(explicit.checks.find((c) => c.id === 'contact-pages')?.status).toBe('pass')
  })

  it('scale keys are supported GLB lanes, not unsupported', () => {
    const doc = carDoc([{ id: 'clip-scale', name: 'Scale', endFrame: 24, loop: false, tracks: [{ nodeId: 'g-car', keys: [{ ...key(0, { x: 1, y: 0, z: 0 }), scale: { x: 1, y: 1, z: 1 } }, { ...key(24, { x: 1, y: 0, z: 0 }), scale: { x: 2, y: 2, z: 2 } }] }] }])
    const r = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car' })
    expect(r.clips[0].unsupportedLanes).toEqual([])
    expect(r.issues.some((i) => i.code === 'unsupported-lane')).toBe(false)
    expect(r.checks.find((c) => c.id === 'unsupported-lanes')?.status).toBe('pass')
  })

  it('multi-root selected root emits unique issue ids', () => {
    const r = planGameDeliveryCheck({ document: docWith(), profile: 'legacy', rootGroupId: 'root-a' })
    const ids = r.issues.map((i) => i.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter((id) => id.startsWith('partial-coverage'))).toHaveLength(1)
  })

  it('selection-sensitive library delivery: only selected clips count; unknown ids fail', () => {
    // drive clip targets g-car (registered); panel clip targets part (unregistered -> ineligible)
    const doc = carDoc([
      driveClip(false),
      { id: 'clip-panel', name: 'Panel', endFrame: 24, loop: false, tracks: [{ nodeId: 'part-wheel', keys: [key(0, { x: 0, y: 0, z: 0 })] }] },
    ])
    const onlyGood = planGameDeliveryCheck({ document: doc, profile: 'legacy', mode: 'animation-library', rootGroupId: 'g-car', selectedClipIds: ['clip-drive'] })
    expect(onlyGood.checks.find((c) => c.id === 'clip-selection')?.status).toBe('pass')
    expect(onlyGood.checks.find((c) => c.id === 'rig-compatibility')).toBeUndefined()
    expect(onlyGood.selectedClipIds).toEqual(['clip-drive'])
    expect(onlyGood.clips.find((c) => c.clipId === 'clip-panel')?.selected).toBe(false)

    const withBad = planGameDeliveryCheck({ document: doc, profile: 'legacy', mode: 'animation-library', rootGroupId: 'g-car', selectedClipIds: ['clip-drive', 'clip-panel'] })
    expect(withBad.checks.find((c) => c.id === 'rig-compatibility')?.status).toBe('fail')

    const unknown = planGameDeliveryCheck({ document: doc, profile: 'legacy', mode: 'animation-library', rootGroupId: 'g-car', selectedClipIds: ['clip-ghost'] })
    expect(unknown.checks.find((c) => c.id === 'clip-selection')?.status).toBe('fail')
    expect(unknown.unknownSelectedClipIds).toEqual(['clip-ghost'])
    expect(unknown.issues.some((i) => i.code === 'unknown-selected-clip')).toBe(true)

    const viaModel = buildGlbDeliveryCheck(doc, { profile: 'legacy', mode: 'animation-library', rootGroupId: 'g-car', selectedClipIds: ['clip-drive'] })
    expect(viaModel.selectedClipIds).toEqual(['clip-drive'])
    expect(viaModel.checks.find((c) => c.id === 'rig-compatibility')).toBeUndefined()
  })

  it('extended limits exposed via model raw limits, exportSummary and live API', () => {
    const doc = carDoc([driveClip(false)])
    const viaModel = buildGlbDeliveryCheck(doc, { profile: 'legacy', rootGroupId: 'g-car', rawLimits: { maxTriangles: '1', maxMaterials: '999', maxTextures: '999' } })
    expect(viaModel.limits.maxTriangles).toBe(1)
    expect(viaModel.checks.find((c) => c.id === 'export-limit-maxTriangles')?.status).toBe('fail')
    expect(viaModel.checks.find((c) => c.id === 'export-limit-maxMaterials')?.status).toBe('pass')

    const summary = resolveExportSummary({ document: doc, format: 'glb-model-only', deliveryLimits: { maxTextures: 0 } })
    expect(summary.gameDelivery?.limits.maxTextures).toBe(0)
    expect(summary.gameDelivery?.checks.find((c) => c.id === 'export-limit-maxTextures')?.status === 'pass' || summary.gameDelivery?.verdict === 'fail').toBe(true)

    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session })
    expect(validateInspectionQuery({ kind: 'asset-check', rootGroupId: 'g-car', limits: { maxTriangles: 1 }, selectedClipIds: ['clip-drive'], mode: 'animation-library' })).toEqual([])
    const result = api.inspectDetails({ kind: 'asset-check', rootGroupId: 'g-car', limits: { maxTriangles: 1 }, selectedClipIds: ['clip-drive'], mode: 'animation-library' }) as unknown as { delivery: { verdict: string; checks: Array<{ id: string; status: string }>; limits: Record<string, unknown> } }
    expect(result.delivery.limits).toMatchObject({ maxTriangles: 1 })
    expect(result.delivery.checks.find((c) => c.id === 'export-limit-maxTriangles')?.status).toBe('fail')
    expect(result.delivery.verdict).toBe('fail')
  })

  it('extended triangle/material/texture limits are measured, not guessed', () => {
    const doc = docWith()
    const over = planGameDeliveryCheck({ document: doc, profile: 'legacy', limits: { maxTriangles: 1 } })
    expect(over.verdict).toBe('fail')
    expect(over.checks.find((c) => c.id === 'export-limit-maxTriangles')?.status).toBe('fail')
    expect(over.counts.triangles).toBeGreaterThan(1)
  })
})

describe('clip findings', () => {
  it('translating looping clip is mislabelled; in-place loop passes; unclassified loop is incomplete', () => {
    const translating = carDoc([driveClip(true, { x: 3, y: 0, z: 0 })])
    const r = planGameDeliveryCheck({ document: translating, profile: 'legacy', rootGroupId: 'g-car' })
    expect(classifyClipDisplacement(translating.clips[0])).toBe('translating')
    expect(r.clips[0].displacement).toBe('translating')
    expect(r.issues.some((i) => i.code === 'translating-loop-mislabel' && i.clipId === 'clip-drive')).toBe(true)
    expect(r.verdict).toBe('fail')

    const inPlace = carDoc([driveClip(true)])
    const ok = planGameDeliveryCheck({ document: inPlace, profile: 'legacy', rootGroupId: 'g-car' })
    expect(ok.clips[0].displacement).toBe('in-place')
    expect(ok.checks.find((c) => c.id === 'loop-displacement')?.status).toBe('pass')

    const unclassified = carDoc([{ id: 'c2', name: 'Partial', endFrame: 24, loop: true, tracks: [{ nodeId: 'g-car', keys: [key(0, { x: 1, y: 0, z: 0 }), key(12, { x: 2, y: 0, z: 0 })] }] }])
    const u = planGameDeliveryCheck({ document: unclassified, profile: 'legacy', rootGroupId: 'g-car' })
    expect(u.clips[0].displacement).toBe('unclassified')
    expect(u.issues.some((i) => i.code === 'loop-displacement-unclassified')).toBe(true)
  })

  it('marker-only clips, texture changes, camera lanes and missing targets link to clip/node ids', () => {
    const doc = carDoc([
      { id: 'clip-marker', name: 'Markers', endFrame: 24, loop: false, tracks: [], markers: [{ id: 'm1', name: 'hit', frame: 6 }] },
      { id: 'clip-tex', name: 'Tex', endFrame: 24, loop: false, tracks: [{ nodeId: 'g-car', keys: [key(0, { x: 1, y: 0, z: 0 }), key(24, { x: 1, y: 0, z: 0 })] }], textureKeys: [{ frame: 12, textureId: 'tex-1', variantId: null }] },
      { id: 'clip-cam', name: 'Cam', endFrame: 24, loop: false, tracks: [{ nodeId: 'g-car', keys: [key(0, { x: 1, y: 0, z: 0 })] }], cameraTracks: [{ cameraId: 'cam-1', keys: [{ frame: 0, eye: { x: 0, y: 0, z: 5 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, focus: 5 }] }] },
      { id: 'clip-bad', name: 'Bad', endFrame: 24, loop: false, tracks: [{ nodeId: 'ghost-node', keys: [key(0, { x: 0, y: 0, z: 0 })] }] },
    ])
    const r = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car' })
    expect(r.clips.find((c) => c.clipId === 'clip-marker')?.markerOnly).toBe(true)
    expect(r.issues.some((i) => i.code === 'marker-only-clip' && i.clipId === 'clip-marker')).toBe(true)
    expect(r.issues.some((i) => i.code === 'texture-changes-not-exported' && i.clipId === 'clip-tex')).toBe(true)
    expect(r.clips.find((c) => c.clipId === 'clip-cam')?.unsupportedLanes).toContain('cameraTracks')
    expect(r.issues.some((i) => i.code === 'missing-clip-target' && i.trackNodeId === 'ghost-node' && i.nodeIds[0] === 'ghost-node')).toBe(true)
    expect(r.checks.find((c) => c.id === 'clip-targets')?.status).toBe('fail')
  })
})

describe('UI / exportSummary / live API parity (same planner)', () => {
  it('dialog model, export summary and asset-check inspection agree with the planner', () => {
    const doc = carDoc([driveClip(true, { x: 3, y: 0, z: 0 })])
    const direct = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car' })
    const viaModel = buildGlbDeliveryCheck(doc, { profile: 'legacy', rootGroupId: 'g-car' })
    expect(viaModel.verdict).toBe(direct.verdict)
    expect(viaModel.contextHash).toBe(direct.contextHash)
    expect(viaModel.issues.map((i) => i.code)).toEqual(direct.issues.map((i) => i.code))

    const summary = resolveExportSummary({ document: doc, format: 'glb-model-with-animations' })
    expect(summary.gameDelivery?.verdict).toBe('fail')
  })

  it('exportSummary game delivery uses game profile (engine unavailable unless verified)', () => {
    const doc = carDoc([driveClip(false)])
    const summary = resolveExportSummary({ document: doc, format: 'glb-model-only' })
    expect(summary.gameDelivery?.profile).toBe('game')
    expect(summary.gameDelivery?.verdict).toBe('unavailable')
  })

  it('live asset-check inspection carries the delivery result and validates the query', () => {
    const doc = carDoc([driveClip(true, { x: 3, y: 0, z: 0 })])
    expect(validateInspectionQuery({ kind: 'asset-check', rootGroupId: 'g-car' })).toEqual([])
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session })
    const result = api.inspectDetails({ kind: 'asset-check', rootGroupId: 'g-car' }) as unknown as { pass: boolean; delivery: { verdict: string; issues: Array<{ code: string }> } }
    expect(result.pass).toBe(analyzeAsset(doc, 'g-car').pass)
    expect(result.delivery.verdict).toBe('fail')
    expect(result.delivery.issues.some((i) => i.code === 'translating-loop-mislabel')).toBe(true)
    // invalid numeric limits are rejected at the API boundary (planner/dialog flag them too)
    expect(validateInspectionQuery({ kind: 'asset-check', rootGroupId: 'g-car', limits: { maxMeshes: -5 } })[0]?.code).toBe('invalid-arguments')
  })

  it('parseGlbDeliveryLimits reports invalid fields instead of dropping them silently', () => {
    const parsed = parseGlbDeliveryLimits({ maxMeshes: '-3', maxTriangles: 'abc', maxSpan: '2', maxSurfaces: '4' })
    expect(parsed.invalidFields).toEqual(expect.arrayContaining(['maxMeshes', 'maxTriangles']))
    expect(parsed.limits.maxSpanM).toBe(2)
    expect(parsed.limits.maxSurfaces).toBe(4)
    const viaDialog = buildGlbDeliveryCheck(carDoc([]), { profile: 'legacy', rawLimits: { maxMeshes: '-3' } })
    expect(viaDialog.verdict).toBe('fail')
    expect(viaDialog.issues.some((i) => i.code === 'invalid-numeric-limit')).toBe(true)
  })

  it('invalid maxSpan/maxSurfaces name real field and preserve valid maxMeshes', () => {
    const doc = carDoc([driveClip(false)])
    const badSpan = buildGlbDeliveryCheck(doc, { profile: 'legacy', rootGroupId: 'g-car', rawLimits: { maxSpan: 'abc', maxMeshes: '5' } })
    expect(badSpan.invalidLimitFields).toEqual(['maxSpanM'])
    expect(badSpan.limits.maxMeshes).toBe(5)
    expect(badSpan.verdict).toBe('fail')
    const spanIssue = badSpan.issues.find((i) => i.code === 'invalid-numeric-limit')!
    expect(spanIssue.message).toContain('maxSpanM')
    expect(spanIssue.message).not.toContain('maxMeshes')
    expect(badSpan.assetCheck?.pass).toBe(true) // valid maxMeshes still evaluated

    const badSurfaces = buildGlbDeliveryCheck(doc, { profile: 'legacy', rootGroupId: 'g-car', rawLimits: { maxSurfaces: '-2', maxMeshes: '5' } })
    expect(badSurfaces.invalidLimitFields).toEqual(['maxSurfaces'])
    expect(badSurfaces.limits.maxMeshes).toBe(5)
    const surfIssue = badSurfaces.issues.find((i) => i.code === 'invalid-numeric-limit')!
    expect(surfIssue.message).toContain('maxSurfaces')
    expect(surfIssue.message).not.toContain('maxMeshes')

    // planner-level: explicit invalid list merges, valid sibling preserved
    const direct = planGameDeliveryCheck({ document: doc, profile: 'legacy', rootGroupId: 'g-car', limits: { maxMeshes: 10 }, invalidLimitFields: ['maxSurfaces', 'bogusField'] })
    expect(direct.invalidLimitFields).toEqual(['maxSurfaces'])
    expect(direct.limits.maxMeshes).toBe(10)
    expect(direct.assetCheck?.pass).toBe(true)

    const parsed = parseGlbDeliveryLimits({ maxSpan: 'x', maxSurfaces: 'y', maxMeshes: '7' })
    expect(parsed.invalidFields).toEqual(['maxSpanM', 'maxSurfaces'])
    expect(parsed.limits.maxMeshes).toBe(7)
  })

  it('empty/no-root project surfaces delivery failure in model and dialog', () => {
    const emptyDoc = createProject({ groups: [], parts: [] })
    const viaModel = buildGlbDeliveryCheck(emptyDoc, { profile: 'legacy' })
    expect(viaModel.rootGroupId).toBeNull()
    expect(viaModel.scope).toBe('none')
    expect(viaModel.verdict).toBe('fail')
    expect(viaModel.invalidLimitFields).toEqual([])

    const markup = renderToStaticMarkup(createElement(GlbExportDialog, {
      snapshot: { document: emptyDoc, generation: 0 },
      onClose: vi.fn(), onStatus: vi.fn(),
      onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
    }))
    expect(markup).toContain('data-asset-check=""')
    expect(markup).toContain('data-asset-check-no-root=""')
    expect(markup).toContain('data-game-delivery=""')
    expect(markup).toContain('data-game-delivery-verdict="fail"')
    expect(markup).toContain('data-game-delivery-check="project-nonempty"')
  })

  it('GlbExportDialog renders verdict, counts, selectable findings (keyboard buttons) and stale banner hooks', () => {
    const onFocusNode = vi.fn()
    const doc = carDoc([driveClip(true, { x: 3, y: 0, z: 0 })])
    const markup = renderToStaticMarkup(createElement(GlbExportDialog, {
      snapshot: { document: doc, generation: 0 },
      onClose: vi.fn(), onStatus: vi.fn(), onFocusNode,
      onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
    }))
    expect(markup).toContain('data-game-delivery=""')
    expect(markup).toContain('data-game-delivery-verdict="fail"')
    expect(markup).toContain('meshes')
    expect(markup).toContain('data-game-delivery-issue="translating-loop-mislabel"')
    expect(markup).toContain('data-game-delivery-issue-button=')
    expect(markup).toContain('type="button"')
    // findings are native buttons => keyboard operable; list markup works at small widths via dialog scroll
    expect(buildGlbExportPlan(doc).delivery.verdict).toBe('fail')
  })
})
