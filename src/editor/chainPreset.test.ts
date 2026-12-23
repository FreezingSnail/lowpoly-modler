import { describe, expect, it } from 'vitest'
import { createPart, createProject, type ProjectDocument } from './document'
import { createBoxMesh } from './primitives'
import { bodyFit, bonePlan, curvedChain, rigBody, straightChain } from './autoBone'
import { EditorSession } from './session'
import { computeNodesBounds } from './groupNodes'
import {
  HUMANOID_LANDMARK_TEMPLATE, applyChainPreset, applyMirroredChain,
  applySourceAndMirror, captureChainPreset, loadChainPresets, mirrorChainDraft,
  presetFromUserLandmarks, reassignMirroredDraft, saveChainPreset,
  type ChainPresetStorage,
} from './chainPreset'

function partAt(id: string, x: number, y = 0, z = 0) {
  const p = createPart({ id, name: id, mesh: createBoxMesh({ idPrefix: id }) })
  p.position = { x, y, z }
  return p
}
const docOf = (...parts: ReturnType<typeof partAt>[]) => createProject({ parts })

/** Symmetric character: left limb l1,l2 at x=-3,-4; right limb r1,r2 at x=3,4. */
const character = () => docOf(partAt('l1', -3), partAt('l2', -4), partAt('r1', 3), partAt('r2', 4))

function confirmedLeftChain(doc: ProjectDocument) {
  const fit = bodyFit(doc, ['l1', 'l2'])
  const points = straightChain(fit, 2, false, 'x')
  return { fit, points, chain: bonePlan(fit, points) }
}

const mirrorInput = (doc: ProjectDocument, extra: Partial<Parameters<typeof mirrorChainDraft>[0]> = {}) => {
  const { chain, points } = confirmedLeftChain(doc)
  return mirrorChainDraft({
    doc, sourceChain: chain, sourcePoints: points,
    plane: { axis: 'x', at: 0 }, candidateIds: ['r1', 'r2'], ...extra,
  })
}
/** Mirror against a doc where the source chain is already committed (source fit captured beforehand). */
const mirrorFromCommitted = (doc: ProjectDocument, source: ReturnType<typeof confirmedLeftChain>, extra: Partial<Parameters<typeof mirrorChainDraft>[0]> = {}) =>
  mirrorChainDraft({
    doc, sourceChain: source.chain, sourcePoints: source.points,
    plane: { axis: 'x', at: 0 }, candidateIds: ['r1', 'r2'], ...extra,
  })

describe('chain presets (X18 trial)', () => {
  it('captures a fit and reapplies it to a shifted selection in fewer test-level steps', () => {
    const doc = docOf(partAt('a', 0), partAt('b', 1), partAt('c', 2), partAt('d', 3))
    const fit = bodyFit(doc, ['a', 'b', 'c', 'd'])
    const points = straightChain(fit, 4, false, 'x')
    const preset = captureChainPreset({
      name: 'tail-4', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: false,
    })
    const shifted = docOf(partAt('w', 10), partAt('x', 11), partAt('y', 12), partAt('z', 13))
    const applied = applyChainPreset(shifted, ['w', 'x', 'y', 'z'], preset)
    expect(applied.status).toBe('ready')
    expect(applied.points).toHaveLength(5)
    expect(applied.points![0].x).toBeCloseTo(9.5)
    expect(applied.points!.at(-1)!.x).toBeCloseTo(13.5)
    expect(applied.chain!.flatMap(b => b.members)).toEqual(['w', 'x', 'y', 'z'])
    // NOTE: no step-count inequality is asserted as evidence. The counts in
    // CHAIN_FIT_STEP_COMPARISON are analyst counts from the UI flows, not
    // measured timing/error data (no live session has been run).
    expect(applyChainPreset(shifted, ['w', 'x', 'y', 'z'], { ...preset, count: 9 }).status).toBe('rejected')
  })

  it('refits validly when the span count changes, and resets assignment roles', () => {
    const doc = docOf(partAt('a', 0), partAt('b', 1), partAt('c', 2), partAt('d', 3))
    const fit = bodyFit(doc, ['a', 'b', 'c', 'd'])
    const points = straightChain(fit, 4, false, 'x')
    const preset = captureChainPreset({
      name: 'tail-4', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: false,
    })
    const wider = docOf(partAt('a', 0), partAt('b', 2), partAt('c', 4))
    const applied = applyChainPreset(wider, ['a', 'b', 'c'], preset, { count: 2 })
    // Refit is valid; assignment roles reset is surfaced for review, not hidden.
    expect(applied.status).toBe('needs-review')
    expect(applied.reasons.join(' ')).toContain('assignment-pattern-reset')
    expect(applied.points).toHaveLength(3)
    expect(applied.chain!.flatMap(b => b.members)).toEqual(['a', 'b', 'c'])
  })

  it('preserves a bent tail through a curved preset refit', () => {
    const bent = docOf(partAt('a', 0), partAt('b', 1, 1), partAt('c', 2, 1), partAt('d', 3))
    const fit = bodyFit(bent, ['a', 'b', 'c', 'd'])
    const points = curvedChain(fit, 4, 'x').points
    const preset = captureChainPreset({
      name: 'bent-tail', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: true,
    })
    const shifted = docOf(partAt('a', 10), partAt('b', 11, 1), partAt('c', 12, 1), partAt('d', 13))
    const applied = applyChainPreset(shifted, ['a', 'b', 'c', 'd'], preset)
    expect(applied.points![2].y).toBeGreaterThan(0.5)
    expect(applied.points![2].x).toBeCloseTo(11.5)
  })

  it('persists named presets through the versioned storage adapter', () => {
    const store = new Map<string, string>()
    const storage: ChainPresetStorage = {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v) },
      removeItem: k => { store.delete(k) },
    }
    const doc = docOf(partAt('a', 0), partAt('b', 1))
    const fit = bodyFit(doc, ['a', 'b'])
    const points = straightChain(fit, 2, false, 'x')
    const preset = captureChainPreset({
      name: 'limb-2', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: false,
    })
    expect(saveChainPreset(storage, preset).error).toBeUndefined()
    expect(loadChainPresets(storage).map(p => p.name)).toEqual(['limb-2'])
    expect(saveChainPreset(null, preset).error).toContain('preset-storage-unavailable')
  })

  it('treats the humanoid template as user-placed landmarks only', () => {
    expect(HUMANOID_LANDMARK_TEMPLATE.segments.map(s => s.name)).toContain('left-arm')
    const doc = character()
    const fit = bodyFit(doc, ['r1', 'r2'])
    expect(() => presetFromUserLandmarks({
      name: 'arm', fit, start: { x: NaN, y: 0, z: 0 }, tip: { x: 5, y: 0, z: 0 },
    })).toThrow(/landmarks-required/)
    const preset = presetFromUserLandmarks({
      name: 'arm', fit, start: { x: 2.5, y: 0, z: 0 }, tip: { x: 4.5, y: 0, z: 0 },
    })
    expect(preset.count).toBe(2)
  })

  it('rejects a preset applied to an empty/missing selection with the existing diagnostic', () => {
    const doc = docOf(partAt('a', 0))
    const fit = bodyFit(doc, ['a'])
    const preset = captureChainPreset({
      name: 'one', fit, points: straightChain(fit, 1, false, 'x'),
      chain: bonePlan(fit, straightChain(fit, 1, false, 'x')), axis: 'x', curve: false,
    })
    const applied = applyChainPreset(doc, [], preset)
    expect(applied.status).toBe('rejected')
    expect(applied.reasons[0]).toContain('missing-fit-target')
  })
})

describe('symmetric mirror draft (X18 trial)', () => {
  it('previews one correct counterpart chain with new ids and commits it in one undo step', () => {
    const doc = character()
    const draft = mirrorInput(doc)
    expect(draft.status).toBe('ready')
    expect(draft.chain!.map(b => b.id)).toEqual(['mirror-1', 'mirror-2'])
    expect(draft.chain!.map(b => b.members)).toEqual([['r2'], ['r1']]) // mirrored order: tip bone first
    expect(doc).toEqual(character()) // draft is pure; original untouched

    const session = new EditorSession(doc)
    const source = confirmedLeftChain(doc)
    session.apply(current => rigBody(current, 'left-root', source.chain))
    const committedLeft = structuredClone(session.committedDocument)
    session.apply(current => applyMirroredChain(current, mirrorFromCommitted(current, source), 'right-root'))
    const rig = session.committedDocument
    expect(rig.groups.map(g => g.id)).toContain('right-root')
    // Left chain groups/parts unchanged by the mirror commit.
    for (const g of committedLeft.groups) expect(rig.groups).toContainEqual(g)
    for (const id of ['l1', 'l2']) {
      const before = committedLeft.parts.find(p => p.id === id)!
      expect(rig.parts.find(p => p.id === id)).toEqual(before)
      expect(rig.parts.find(p => p.id === id)!.parentGroupId).not.toBeNull()
    }
    expect(rig.parts.find(p => p.id === 'r1')!.parentGroupId).toContain('right-root')
    session.undo() // one undo removes only the mirrored commit
    expect(session.committedDocument.groups).toEqual(committedLeft.groups)
    session.undo()
    expect(session.committedDocument.groups).toEqual([])
  })

  it('lets the author reject the mirror side while the committed original stays intact', () => {
    const doc = character()
    const session = new EditorSession(doc)
    const source = confirmedLeftChain(doc)
    session.apply(current => rigBody(current, 'left-root', source.chain))
    const before = structuredClone(session.committedDocument)
    const draft = mirrorFromCommitted(session.committedDocument, source) // previewed, then rejected by simply not applying
    expect(draft.status).toBe('ready')
    expect(session.committedDocument).toEqual(before)
  })

  it('corrects one counterpart assignment on a branched draft before commit', () => {
    // r2 sits near bone 1 as well, leaving bone 2 empty.
    const doc = docOf(partAt('l1', -3), partAt('l2', -4), partAt('r1', 3), partAt('r2', 3.2))
    const draft = mirrorInput(doc)
    expect(draft.status).toBe('rejected')
    expect(draft.reasons.join(' ')).toContain('branched-ambiguous')
    expect(() => applyMirroredChain(doc, draft, 'right-root')).toThrow(/mirrored chain rejected/)
    const corrected = reassignMirroredDraft(draft, 'r2', 0)
    expect(corrected.status).toBe('ready')
    expect(corrected.chain!.map(b => b.members)).toEqual([['r2'], ['r1']])
    const committed = applyMirroredChain(doc, corrected, 'right-root')
    expect(committed.groups.length).toBeGreaterThan(0)
    expect(doc.groups).toEqual([]) // source doc never mutated
  })

  it('fails explicitly (no commit) when the counterpart limb is missing', () => {
    const doc = docOf(partAt('l1', -3), partAt('l2', -4), partAt('r1', 3))
    const draft = mirrorInput(doc)
    expect(draft.status).toBe('rejected')
    expect(draft.reasons.join(' ')).toContain('missing-counterpart')
    expect(() => applyMirroredChain(doc, draft, 'right-root')).toThrow()
    const empty = mirrorInput(doc, { candidateIds: [] })
    expect(empty.status).toBe('rejected')
    expect(empty.reasons.join(' ')).toContain('missing-counterpart')
  })

  it('flags swapped L/R landmarks and never assigns cross-body parts without confirmation', () => {
    // Candidates actually sit on the source side but are declared as the target side.
    const doc = docOf(
      partAt('l1', -3), partAt('l2', -4), partAt('s1', -5), partAt('s2', -6),
      partAt('r1', 3), partAt('r2', 4),
    )
    const swapped = mirrorInput(doc, { candidateIds: ['s1', 's2'], declaredTargetSide: 1 })
    expect(swapped.status).toBe('rejected')
    expect(swapped.reasons.join(' ')).toMatch(/swapped-sides/)
    expect(() => applyMirroredChain(doc, swapped, 'right-root')).toThrow()

    const crossBody = mirrorInput(doc, { candidateIds: ['l1', 'r1', 'r2'] })
    expect(crossBody.status).toBe('rejected')
    expect(crossBody.reasons.join(' ')).toContain('cross-body-assignment')
    expect(crossBody.chain!.flatMap(b => b.members)).not.toContain('l1')

    const confirmed = mirrorInput(doc, { candidateIds: ['l1', 'r1', 'r2'], confirmCrossBodyUnit: true })
    expect(confirmed.status).toBe('needs-review')
    expect(confirmed.reasons.join(' ')).toContain('cross-body-confirmed')
    expect(confirmed.reasons.join(' ')).toContain('l1')
    // Assign-on-confirm: the confirmed unit IS placed in the draft (flagged).
    expect(confirmed.chain!.flatMap(b => b.members)).toContain('l1')
    expect(confirmed.chain!.flatMap(b => b.members)).toEqual(expect.arrayContaining(['r1', 'r2']))
    const confirmedOne = mirrorInput(doc, { candidateIds: ['l1', 'r1', 'r2'], confirmCrossBodyUnit: ['l1'] })
    expect(confirmedOne.status).toBe('needs-review')
    expect(confirmedOne.chain!.flatMap(b => b.members)).toContain('l1')
  })

  it('rejects a plane through the source chain and an invalid plane', () => {
    const doc = character()
    const through = mirrorInput(doc, { plane: { axis: 'x', at: -3.5 } })
    expect(through.status).toBe('rejected')
    const bad = mirrorInput(doc, { plane: { axis: 'x', at: NaN } })
    expect(bad.status).toBe('rejected')
    expect(doc.groups).toEqual([])
    expect(computeNodesBounds(doc, ['l1', 'l2', 'r1', 'r2'])).toBeTruthy()
  })
})

describe('X18 repair round', () => {
  const validPreset = () => {
    const doc = docOf(partAt('a', 0), partAt('b', 1))
    const fit = bodyFit(doc, ['a', 'b'])
    const points = straightChain(fit, 2, false, 'x')
    return captureChainPreset({ name: 'limb-2', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: false })
  }

  it('rejects corrupt stored presets field-by-field and never throws', () => {
    const doc = docOf(partAt('a', 0), partAt('b', 1))
    const base = validPreset()
    const corrupt: unknown[] = [
      { ...base, assignmentRoles: [-1, 0] },
      { ...base, assignmentRoles: [0.5, 1] },
      { ...base, assignmentRoles: undefined },
      { ...base, assignmentRoles: null },
      { ...base, assignmentRoles: ['0', 1] },
      { ...base, curve: 'yes' },
      { ...base, reverse: 1 },
      { ...base, count: 99 },
      { ...base, landmarks: [{ x: 0, y: 0, z: 0 }, { x: NaN, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] },
      null, 'nope', 42,
    ]
    for (const bad of corrupt) {
      const applied = applyChainPreset(doc, ['a', 'b'], bad as never)
      expect(applied.status).toBe('rejected')
      expect(applied.reasons[0]).toContain('preset-invalid')
    }
    // Untouched valid preset still applies.
    expect(applyChainPreset(doc, ['a', 'b'], base).status).toBe('ready')
  })

  it('drops only invalid entries from storage; corrupt JSON yields []', () => {
    const store = new Map<string, string>()
    const storage: ChainPresetStorage = {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v) },
      removeItem: k => { store.delete(k) },
    }
    const base = validPreset()
    store.set('lowpoly-modler:auto-bone-chain-presets:v1', JSON.stringify([
      base, { ...base, name: 'bad', assignmentRoles: [7, 0] }, null,
    ]))
    expect(loadChainPresets(storage).map(p => p.name)).toEqual(['limb-2'])
    store.set('lowpoly-modler:auto-bone-chain-presets:v1', '{not json')
    expect(loadChainPresets(storage)).toEqual([])
    store.set('lowpoly-modler:auto-bone-chain-presets:v1', '"just a string"')
    expect(loadChainPresets(storage)).toEqual([])
  })

  it('derives the full mirrored chain when sourcePoints is omitted; 1-point input rejects cleanly', () => {
    const doc = character()
    const { chain } = confirmedLeftChain(doc)
    const draft = mirrorChainDraft({ doc, sourceChain: chain, plane: { axis: 'x', at: 0 }, candidateIds: ['r1', 'r2'] })
    expect(draft.status).toBe('ready')
    expect(draft.points).toHaveLength(chain.length + 1)
    expect(draft.chain).toHaveLength(chain.length)
    expect(draft.chain!.flatMap(b => b.members)).toEqual(['r2', 'r1'])

    const onePoint = mirrorChainDraft({
      doc, sourceChain: chain.slice(0, 1), sourcePoints: [chain[0].pivot],
      plane: { axis: 'x', at: 0 }, candidateIds: ['r1', 'r2'],
    })
    expect(onePoint.status).toBe('rejected')
    expect(onePoint.reasons.join(' ')).toContain('source-chain-too-short')
    const noChain = mirrorChainDraft({
      doc, sourceChain: [], plane: { axis: 'x', at: 0 }, candidateIds: ['r1', 'r2'],
    })
    expect(noChain.status).toBe('rejected')
  })

  it('blocks candidates spanning multiple plain parents at draft stage', () => {
    const doc = character()
    const g = { id: 'grp-r', name: 'grp-r', parentGroupId: null, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } }
    doc.groups.push(g as never)
    doc.parts.find(p => p.id === 'r2')!.parentGroupId = 'grp-r'
    const draft = mirrorInput(doc)
    expect(draft.status).toBe('rejected')
    expect(draft.reasons.join(' ')).toContain('mixed-parents')
  })

  it('distinguishes far-on-target-side candidates from swapped sides', () => {
    const doc = docOf(partAt('l1', -3), partAt('l2', -4), partAt('far1', 30), partAt('far2', 31))
    const draft = mirrorInput(doc, { candidateIds: ['far1', 'far2'] })
    expect(draft.status).toBe('rejected')
    expect(draft.reasons.join(' ')).toContain('missing-counterpart-near')
    expect(draft.reasons.join(' ')).not.toContain('swapped-sides')
  })

  it('keeps naming the empty bone after a no-op/wrong correction', () => {
    const doc = docOf(partAt('l1', -3), partAt('l2', -4), partAt('r1', 3), partAt('r2', 3.2))
    const draft = mirrorInput(doc)
    expect(draft.status).toBe('rejected')
    // No-op: r2 is already in bone index 1 (Bone 2 mirror), bone 1 stays empty.
    const noop = reassignMirroredDraft(draft, 'r2', 1)
    expect(noop.status).toBe('rejected')
    expect(noop.reasons.length).toBeGreaterThan(0)
    expect(noop.reasons.join(' ')).toMatch(/Bone 1 mirror/)
    expect(noop.reasons.join(' ')).toMatch(/missing-counterpart|branched-ambiguous/)
    const fixed = reassignMirroredDraft(draft, 'r2', 0)
    expect(fixed.status).toBe('ready')
  })

  it('commits source + mirror in ONE session step (one undo)', () => {
    const doc = character()
    const { chain } = confirmedLeftChain(doc)
    const draft = mirrorInput(doc)
    const session = new EditorSession(doc)
    session.apply(current => applySourceAndMirror(current, chain, draft, 'left-root', 'right-root'))
    const rig = session.committedDocument
    expect(rig.groups.map(g => g.id)).toEqual(expect.arrayContaining(['left-root', 'right-root']))
    expect(rig.parts.find(p => p.id === 'l1')!.parentGroupId).toContain('left-root')
    expect(rig.parts.find(p => p.id === 'r1')!.parentGroupId).toContain('right-root')
    session.undo()
    expect(session.committedDocument.groups).toEqual([])
    expect(session.canUndo).toBe(false)
  })

  it('surfaces landmark-dropped and role-reset reasons instead of dropping silently', () => {
    const bent = docOf(partAt('a', 0), partAt('b', 1, 1), partAt('c', 2, 1), partAt('d', 3))
    const fit = bodyFit(bent, ['a', 'b', 'c', 'd'])
    const points = curvedChain(fit, 4, 'x').points
    const preset = captureChainPreset({
      name: 'bent', fit, points, chain: bonePlan(fit, points), axis: 'x', curve: true,
    })
    const applied = applyChainPreset(bent, ['a', 'b', 'c', 'd'], preset)
    expect(applied.reasons.join(' ')).toContain('landmark-dropped-needs-review')
    const overridden = applyChainPreset(bent, ['a', 'b', 'c', 'd'], { ...preset, curve: false }, { count: 2 })
    expect(overridden.reasons.join(' ')).toContain('assignment-pattern-reset')
  })

  it('reports eviction beyond the preset cap', () => {
    const store = new Map<string, string>()
    const storage: ChainPresetStorage = {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v) },
      removeItem: k => { store.delete(k) },
    }
    const base = validPreset()
    let result = saveChainPreset(storage, base)
    for (let i = 0; i < 33; i++) result = saveChainPreset(storage, { ...base, name: `p${i}` })
    expect(result.evicted).toBeGreaterThan(0)
    expect(loadChainPresets(storage)).toHaveLength(32)
  })
})

describe('X18 repair round 2 (moderates)', () => {
  it('skips geometry-less candidates instead of poisoning the whole fit', () => {
    const ghost = createPart({ id: 'ghost', name: 'ghost', mesh: { vertices: [], faces: [] } as never })
    const doc = createProject({
      parts: [partAt('l1', -3), partAt('l2', -4), partAt('r1', 3), partAt('r2', 4), ghost],
    })
    const { chain, points } = confirmedLeftChain(doc)
    const draft = mirrorChainDraft({
      doc, sourceChain: chain, sourcePoints: points, plane: { axis: 'x', at: 0 },
      candidateIds: ['ghost', 'r1', 'r2'],
    })
    expect(draft.status).toBe('needs-review')
    expect(draft.reasons.join(' ')).toContain('skipped-no-geometry')
    expect(draft.reasons.join(' ')).toContain('ghost')
    expect(draft.chain!.flatMap(b => b.members)).toEqual(['r2', 'r1'])
  })

  it('rejects a NaN plane coordinate cleanly (panel empty-string path)', () => {
    const doc = character()
    const { chain, points } = confirmedLeftChain(doc)
    const draft = mirrorChainDraft({
      doc, sourceChain: chain, sourcePoints: points, plane: { axis: 'x', at: NaN },
      candidateIds: ['r1', 'r2'],
    })
    expect(draft.status).toBe('rejected')
    expect(draft.reasons[0]).toContain('plane-invalid')
  })
})
