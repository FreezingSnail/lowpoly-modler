import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { boundArmDocument, armDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import { reviewAnimatedClearance } from '../editor/animatedClearanceReview'
import { buildWeightAuthoringViewModel, runWeightAction, weightActionDisabledReason } from './weightAuthoringModel'
import { applyWeightPreview, weightRowFor } from '../editor/weightAuthoring'
import {
  resolveWeightAuthoringTarget,
  weightAuthoringDisabledReason,
  parseLockedVertexIds,
  parseLockedChannelsText,
  parseWeightVertexRange,
  parseWeightVertexSelection,
  selectAllWeightVertices,
  pruneWeightTransientSelection,
  formatLockedChannelsText,
  parseMirrorPairsText,
  parseMirrorBindingMapText,
  commitWeightEdit,
  weightCancelStatus,
  buildClearanceSpec,
  runClearanceReviewForApp,
  clearanceRunStatus,
  planClearanceJump,
  isClearanceGenerationCurrent,
  CLEARANCE_DEFAULT_BUDGET,
} from './appWeightClearanceIntegration'

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const panelSource = readFileSync(new URL('./WeightAuthoringPanel.tsx', import.meta.url), 'utf8')
const identity = { x: 0, y: 0, z: 0, w: 1 }
const tr = (x: number) => ({ position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } })
function crossing() {
  return createProject({
    id: 'p-app', name: 'App',
    parts: [
      createPart({ id: 'wall', name: 'Wall', transform: tr(0), mesh: createBoxMesh({ idPrefix: 'wall' }) }),
      createPart({ id: 'mover', name: 'Mover', transform: tr(2), mesh: createBoxMesh({ idPrefix: 'mover' }) }),
    ],
    clips: [{
      id: 'cross', name: 'Cross', endFrame: 10, loop: false,
      markers: [{ id: 'm1', frame: 5, name: 'mid' }],
      tracks: [{ nodeId: 'mover', keys: [
        { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        { frame: 10, position: { x: -2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
      ] }],
    }],
  })
}

describe('App W1/A2 integration wiring', () => {
  it('mounts both panels in the Animate/Rig surface with host handlers', () => {
    expect(appSource).toContain('data-weight-authoring-host')
    expect(appSource).toContain('<WeightAuthoringPanel')
    expect(appSource).toContain('data-animated-clearance-host')
    expect(appSource).toContain('data-run-animated-clearance')
    expect(appSource).toContain('<AnimatedClearanceReviewPanel')
    expect(appSource).toContain('handleWeightApplyEdit')
    expect(appSource).toContain('handleWeightCancel')
    expect(appSource).toContain('handleRunAnimatedClearance')
    expect(appSource).toContain('handleClearanceJumpToFrame')
    expect(appSource).toContain('commitWeightEdit(session, edit, label)')
    expect(appSource).toContain('animationWorkspace.setFrame(plan.frame)')
    expect(appSource).toContain('runClearanceReviewForApp(')
    const bindIdx = appSource.indexOf('data-bind-space-edit-host')
    const weightIdx = appSource.indexOf('data-weight-authoring-host')
    const clearanceIdx = appSource.indexOf('data-animated-clearance-host')
    const poseIdx = appSource.indexOf('<PoseMotionAuthoringPanel')
    expect(weightIdx).toBeGreaterThan(bindIdx)
    expect(clearanceIdx).toBeGreaterThan(weightIdx)
    expect(clearanceIdx).toBeLessThan(poseIdx)
  })

  it('W1 target: selected skinned wins, first-skinned fallback, none honest; corners filtered; segments from rest', () => {
    const doc = boundArmDocument()
    const sel = resolveWeightAuthoringTarget(doc, 'part-arm', {
      selectedPartIds: ['part-arm'], selectedCornerIds: ['v-elbow', 'bogus', 'v-tip'],
    })
    expect(sel).toMatchObject({ partId: 'part-arm', source: 'selected', reason: null })
    expect(sel.selectedVertexIds).toEqual(['v-elbow', 'v-tip'])
    expect(sel.segments.map((s) => s.bindingName)).toEqual(expect.arrayContaining(['shoulder', 'elbow']))
    const fb = resolveWeightAuthoringTarget(doc, null, {})
    expect(fb).toMatchObject({ partId: 'part-arm', source: 'fallback' })
    const none = resolveWeightAuthoringTarget(armDocument(), 'part-arm', {})
    expect(none.partId).toBeNull()
    expect(none.reason).toMatch(/skinned part/)
    expect(none.selectedVertexIds).toEqual([])
  })

  it('W1 disabled reasons: playing / editing / locked / no target', () => {
    const doc = boundArmDocument()
    const target = resolveWeightAuthoringTarget(doc, 'part-arm', {})
    expect(weightAuthoringDisabledReason({ target })).toBeNull()
    expect(weightAuthoringDisabledReason({ target, playing: true })).toMatch(/playback/)
    expect(weightAuthoringDisabledReason({ target, isEditing: true })).toMatch(/current edit/)
    expect(weightAuthoringDisabledReason({ target, lockedPartIds: new Set(['part-arm']) })).toMatch(/locked/)
    const none = resolveWeightAuthoringTarget(armDocument(), null, {})
    expect(weightAuthoringDisabledReason({ target: none })).toMatch(/skinned part/)
  })

  it('W1 explicit transient locks/mirror parsing (junk = error, panel refuses mirror)', () => {
    expect(parseLockedVertexIds('v-a, v-b,,v-a')).toEqual(['v-a', 'v-b'])
    expect(parseMirrorPairsText('v-left>v-right, v-a>v-b')).toEqual({
      pairs: [
        { sourceVertexId: 'v-left', targetVertexId: 'v-right' },
        { sourceVertexId: 'v-a', targetVertexId: 'v-b' },
      ], error: null,
    })
    expect(parseMirrorPairsText('junk').error).toMatch(/source>target/)
    expect(parseMirrorBindingMapText('shoulder:shoulder, elbow:elbow')).toEqual({
      map: { shoulder: 'shoulder', elbow: 'elbow' }, error: null,
    })
    expect(parseMirrorBindingMapText('junk').error).toMatch(/from:to/)
  })

  it('W1 apply = one session.apply / one undo; preview+cancel mutate nothing', () => {
    const doc = boundArmDocument()
    const session = new EditorSession(doc)
    const preview = runWeightAction(doc, 'part-arm', ['v-elbow'], { kind: 'rigid', binding: 'shoulder' })
    expect(preview.ok).toBe(true)
    // preview/cancel: no session call, revision + document identity unchanged
    const rev = session.revision
    expect(weightCancelStatus()).toMatch(/cancelled.*unchanged/)
    expect(session.revision).toBe(rev)
    expect(session.document).toBe(doc)
    const result = commitWeightEdit(session, preview.edit!, 'Weight edit (rigid)')
    expect(result).toMatchObject({ applied: true, error: null })
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('W1 Animate-reachable selection: transient ids enable actions with no Shape corners', () => {
    const doc = boundArmDocument()
    // Animate: selectedCornerIds cleared ([]), transient selection is the source.
    const target = resolveWeightAuthoringTarget(doc, 'part-arm', {
      selectedPartIds: ['part-arm'], selectedCornerIds: [], transientVertexIds: ['v-elbow'],
    })
    expect(target.selectedVertexIds).toEqual(['v-elbow'])
    expect(target.transientVertexIds).toEqual(['v-elbow'])
    expect(target.allVertexIds).toEqual(['v-base', 'v-elbow', 'v-tip', 'v-side'])
    const vm = buildWeightAuthoringViewModel({ document: doc, partId: target.partId, selectedVertexIds: target.selectedVertexIds })
    expect(vm.disabledReason).toBeNull()
    for (const spec of [
      { kind: 'rigid' as const, binding: 'shoulder' },
      { kind: 'numeric' as const, numericText: 'shoulder:0.5, elbow:0.5' },
      { kind: 'brush' as const, binding: 'shoulder', radius: 0.25, strength: 0.5 },
      { kind: 'envelope' as const, radius: 0.5 },
      { kind: 'normalize' as const },
      { kind: 'smooth' as const, factor: 0.5 },
      { kind: 'nearest' as const },
    ]) {
      expect(weightActionDisabledReason(vm, spec), spec.kind).toBeNull()
    }
    // Honoring Shape corners when present (union, deduped, filtered).
    const union = resolveWeightAuthoringTarget(doc, 'part-arm', {
      selectedCornerIds: ['v-tip', 'bogus'], transientVertexIds: ['v-tip', 'v-elbow'],
    })
    expect(union.selectedVertexIds).toEqual(['v-tip', 'v-elbow'])
    // App wiring source assertions: transient state + controls + reset.
    expect(appSource).toContain('weightTransientVertexIds')
    expect(appSource).toContain('data-weight-select-all-vertices')
    expect(appSource).toContain('data-weight-vertex-range')
    expect(appSource).toContain('data-weight-vertex-selection-count')
    expect(appSource).toContain('transientVertexIds: weightTransientVertexIds')
    expect(appSource).toContain('setWeightTransientVertexIds([])')
    expect(appSource).toContain('[weightTargetPartId, projectGeneration]')
  })

  it('W1 select-all / range / listed-ids helpers + stale prune on part change', () => {
    const doc = boundArmDocument()
    const all = selectAllWeightVertices(doc, 'part-arm')
    expect(all).toEqual(['v-base', 'v-elbow', 'v-tip', 'v-side'])
    expect(selectAllWeightVertices(doc, null)).toEqual([])
    expect(parseWeightVertexRange('2-3', all)).toEqual({ vertexIds: ['v-elbow', 'v-tip'], error: null })
    expect(parseWeightVertexRange('2', all).vertexIds).toEqual(['v-elbow'])
    expect(parseWeightVertexRange('0-2', all).error).toMatch(/outside/)
    expect(parseWeightVertexRange('3-9', all).error).toMatch(/outside/)
    expect(parseWeightVertexRange('junk', all).error).toMatch(/start-end/)
    expect(parseWeightVertexSelection('v-tip, bogus, v-tip', all)).toEqual({
      vertexIds: ['v-tip'], unknownIds: ['bogus'],
    })
    // Selection from another part/project prunes to nothing safe.
    expect(pruneWeightTransientSelection(['v-elbow', 'other-part-v'], all)).toEqual(['v-elbow'])
    const stale = resolveWeightAuthoringTarget(doc, 'part-arm', { transientVertexIds: ['other-part-v'] })
    expect(stale.selectedVertexIds).toEqual([])
  })

  it('W1 locks: parse, impossible budget refused, locked channel/vertex preserved in preview+apply (one undo)', () => {
    expect(parseLockedChannelsText('v-elbow:elbow:0.6, v-tip:shoulder:0.25')).toEqual({
      channels: [
        { vertexId: 'v-elbow', joint: 'elbow', weight: 0.6 },
        { vertexId: 'v-tip', joint: 'shoulder', weight: 0.25 },
      ], error: null,
    })
    expect(parseLockedChannelsText('v-elbow:elbow').error).toMatch(/vertex:binding:weight/)
    expect(parseLockedChannelsText('v-elbow:elbow:-1').error).toMatch(/>= 0/)
    expect(parseLockedChannelsText('v-elbow:elbow:NaN').error).toMatch(/>= 0/)
    expect(formatLockedChannelsText([{ vertexId: 'v-elbow', joint: 'elbow', weight: 0.6 }])).toBe('v-elbow:elbow:0.6')
    expect(panelSource).toContain('data-weight-panel-locked-channels')
    expect(panelSource).toContain('data-weight-lock-selected')
    expect(appSource).toContain('parseLockedChannelsText(weightLockedChannelsText)')
    expect(appSource).toContain('lockedChannels: weightLockedChannels.channels')

    const doc = boundArmDocument()
    // Impossible: two locked channels on v-elbow sum 1.2 > 1.
    const impossible = runWeightAction(doc, 'part-arm', ['v-elbow'], { kind: 'rigid', binding: 'shoulder' }, {
      locks: { lockedChannels: [
        { vertexId: 'v-elbow', joint: 'elbow', weight: 0.6 },
        { vertexId: 'v-elbow', joint: 'shoulder', weight: 0.6 },
      ] },
    })
    expect(impossible.ok).toBe(false)
    expect(impossible.edit).toBeNull()
    expect(impossible.errors.join(' ')).toMatch(/impossible lock budget.*v-elbow/)
    expect(weightRowFor(doc, 'part-arm', 'v-elbow')!.influences).toEqual([{ joint: 'elbow', weight: 1 }])

    // Preserved: locked elbow:0.25 stays exact; remainder fills to 1.
    const locked = runWeightAction(doc, 'part-arm', ['v-elbow'], { kind: 'rigid', binding: 'shoulder' }, {
      locks: { lockedChannels: [{ vertexId: 'v-elbow', joint: 'elbow', weight: 0.25 }] },
    })
    expect(locked.ok).toBe(true)
    const next = applyWeightPreview(doc, locked)
    expect(weightRowFor(next, 'part-arm', 'v-elbow')!.influences).toEqual([
      { joint: 'elbow', weight: 0.25 }, { joint: 'shoulder', weight: 0.75 },
    ])
    // Locked vertex skipped entirely.
    const skipped = runWeightAction(doc, 'part-arm', ['v-elbow'], { kind: 'rigid', binding: 'shoulder' }, {
      locks: { lockedVertexIds: ['v-elbow'] },
    })
    expect(skipped.report.lockedSkipped.vertexIds).toEqual(['v-elbow'])
    expect(skipped.report.changedVertexIds).toEqual([])
    // Apply locked preview = one undo; preview/cancel mutated nothing.
    const session = new EditorSession(doc)
    expect(session.document).toBe(doc)
    expect(commitWeightEdit(session, locked.edit!, 'Weight edit (rigid)')).toMatchObject({ applied: true })
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('A2 spec defaults: keys/markers/seams on, bounded budgets, clip range', () => {
    const doc = crossing()
    const clip = doc.clips[0]!
    const built = buildClearanceSpec(doc, clip, 'gen-1')
    expect(built).toHaveProperty('spec')
    const spec = (built as { spec: { maxSamples: number; includeMarkers: boolean; generation?: string; step: number } }).spec
    expect(spec).toMatchObject({
      clipId: 'cross', start: 0, end: 10, generation: 'gen-1',
      maxSamples: CLEARANCE_DEFAULT_BUDGET.maxSamples, includeMarkers: true, includeKeys: true,
    })
    expect(buildClearanceSpec(doc, null)).toHaveProperty('reason')
  })

  it('A2 run for active clip: first collision found; jump plan selects affected parts, clamps frame', () => {
    const doc = crossing()
    const clip = doc.clips[0]!
    const result = runClearanceReviewForApp(doc, clip, 'gen-2')
    expect(result.kind).toBe('review')
    if (result.kind !== 'review') return
    expect(result.review.firstCollision).not.toBeNull()
    expect(result.review.samples.some((s) => s.kinds.includes('marker'))).toBe(true)
    expect(clearanceRunStatus(result)).toContain('First collision')
    const fc = result.review.firstCollision!
    const plan = planClearanceJump(doc, clip, fc.frame, [...fc.partIds, 'ghost'], [...fc.faceIds, 'ghost-face'])
    expect(plan.frame).toBe(fc.frame)
    expect(plan.selectedPartIds).toEqual(expect.arrayContaining(['mover', 'wall']))
    expect(plan.selectedPartIds).not.toContain('ghost')
    expect(plan.selectedFaceIds).not.toContain('ghost-face')
    expect(planClearanceJump(doc, clip, 999, [], []).frame).toBe(10)
    expect(planClearanceJump(doc, clip, NaN, [], []).frame).toBe(0)
    // run mutated nothing
    expect(doc.clips[0]).toBe(clip)
  })

  it('A2 unresolved within-tolerance contact is reported distinctly (not all-clear, not collision)', () => {
    const doc = createProject({
      id: 'p-app-touch', name: 'AppTouch',
      parts: [
        createPart({ id: 'wall', name: 'Wall', transform: tr(0), mesh: createBoxMesh({ idPrefix: 'wall' }) }),
        createPart({ id: 'mover', name: 'Mover', transform: tr(1.005), mesh: createBoxMesh({ idPrefix: 'mover' }) }),
      ],
      clips: [{
        id: 'touch', name: 'Touch', endFrame: 10, loop: false,
        tracks: [{ nodeId: 'mover', keys: [
          { frame: 0, position: { x: 1.005, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
          { frame: 10, position: { x: 1.005, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        ] }],
      }],
    })
    const review = reviewAnimatedClearance(doc, { clipId: 'touch', start: 0, end: 0, step: 1, tolerance: 0.01, clearance: 0.05 })
    expect(review.firstCollision).toBeNull()
    expect(review.firstContact).toMatchObject({ frame: 0, partIds: ['mover', 'wall'] })
    const status = clearanceRunStatus({ kind: 'review', review })
    expect(status).toContain('1 unresolved contact(s)')
    expect(status).toContain('first at frame 0')
    expect(status).toContain('not clear')
    expect(status).not.toContain('First collision')
    const plan = planClearanceJump(doc, doc.clips[0]!, review.firstContact!.frame, review.firstContact!.partIds, review.firstContact!.faceIds)
    expect(plan.selectedPartIds).toEqual(expect.arrayContaining(['mover', 'wall']))
    expect(plan.frame).toBe(0)
  })

  it('A2 incomplete + unavailable + stale states are honest (no all-clear)', () => {
    const doc = crossing()
    const incomplete = reviewAnimatedClearance(doc, {
      clipId: 'cross', start: 0, end: 10, step: 2.5, maxPairFrames: 1,
    })
    expect(incomplete.status).toBe('incomplete')
    const status = clearanceRunStatus({ kind: 'review', review: incomplete })
    expect(status).toMatch(/incomplete.*not an all-clear/)
    const unavailable = runClearanceReviewForApp(doc, null, 'g')
    expect(unavailable.kind).toBe('unavailable')
    expect(clearanceRunStatus(unavailable)).toMatch(/no active clip/)
    const stale = runClearanceReviewForApp(doc, doc.clips[0]!, 'g1', () => false)
    expect(stale.kind).toBe('stale')
    expect(isClearanceGenerationCurrent('g1', 'g1')).toBe(true)
    expect(isClearanceGenerationCurrent('g2', 'g1')).toBe(false)
    expect(clearanceRunStatus(stale)).toMatch(/stale generation/)
  })
})
