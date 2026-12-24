import { describe, expect, it, vi } from 'vitest'
import {
  AnimatedClearanceError,
  reviewAnimatedClearance,
  type AnimatedClearanceSpec,
} from './animatedClearanceReview'
import {
  createPart, createProject, type ProjectDocument, type Transform,
} from './document'
import type { AnimationClip } from './animationTypes'
import { createBoxMesh } from './primitives'
import { boundArmDocument } from './partSkin.fixture'
import { persistedSkinBind } from './partSkin'
import { evaluateSkinVertex } from './skinDeformation'
import { clipPoseOverrides } from './animationPose'
import { MotionReviewWorkerPool, type MotionReviewWorkerLike } from '../scripting/runMotionReview'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const tr = (x: number, y: number, z: number, scale = { x: 1, y: 1, z: 1 }): Transform =>
  ({ position: { x, y, z }, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 } })
const box = (id: string, t: Transform, parentGroupId: string | null = null) =>
  createPart({ id, name: id, parentGroupId, transform: t, mesh: createBoxMesh({ idPrefix: id }) })
const key = (frame: number, x: number) => ({ frame, position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } })

function crossingDoc(markers?: AnimationClip['markers'], loop = false): ProjectDocument {
  const clip: AnimationClip = {
    id: 'cross', name: 'Cross', endFrame: 10, loop, markers,
    tracks: [{ nodeId: 'mover', keys: [key(0, 2), key(10, -2)] }],
  }
  return createProject({
    id: 'p-cross', name: 'Cross',
    parts: [box('wall', tr(0, 0, 0)), box('mover', tr(2, 0, 0))],
    clips: [clip],
  })
}
const crossSpec = (extra: Partial<AnimatedClearanceSpec> = {}): AnimatedClearanceSpec =>
  ({ clipId: 'cross', start: 0, end: 10, step: 2.5, tolerance: 0.01, clearance: 0.05, ...extra })

/** Static pair with exact gap (unit boxes span ±0.5): b centre = 1 + gap. */
function touchingDoc(id: string, gap: number): ProjectDocument {
  return createProject({
    id, name: id,
    parts: [box('wall', tr(0, 0, 0)), box('mover', tr(1 + gap, 0, 0))],
    clips: [{ id: 'touch', name: 'Touch', endFrame: 10, loop: false, tracks: [{ nodeId: 'mover', keys: [key(0, 1 + gap), key(10, 1 + gap)] }] }],
  })
}
const touchSpec = (extra: Partial<AnimatedClearanceSpec> = {}): AnimatedClearanceSpec =>
  ({ clipId: 'touch', start: 0, end: 0, step: 1, tolerance: 0.01, clearance: 0.05, ...extra })

describe('reviewAnimatedClearance (A2)', () => {
  it('catches a between-key collision at fractional samples that keys-only misses', () => {
    const doc = crossingDoc()
    const keyOnly = reviewAnimatedClearance(doc, crossSpec({ step: 10 }))
    expect(keyOnly.firstCollision).toBeNull()
    expect(keyOnly.status).toBe('complete')
    const fractional = reviewAnimatedClearance(doc, crossSpec())
    expect(fractional.firstCollision).not.toBeNull()
    expect(fractional.firstCollision!.frame).toBeGreaterThan(0)
    expect(fractional.firstCollision!.frame).toBeLessThan(10)
    expect(fractional.firstCollision!.partIds).toEqual(['mover', 'wall'])
    const row = fractional.pairs.find((p) => p.partIds.join() === 'mover,wall')!
    expect(row.status).toBe('intersected')
    expect(row.faceIds.length).toBeGreaterThan(0)
    expect(row.minGapM).toBe(0)
  })

  it('catches the same contact from a marker time with coarse step', () => {
    const doc = crossingDoc([{ id: 'hit', name: 'Hit', frame: 5 }])
    const r = reviewAnimatedClearance(doc, crossSpec({ step: 10 }))
    expect(r.samples.some((s) => s.frame === 5 && s.kinds.includes('marker'))).toBe(true)
    expect(r.firstCollision?.frame).toBe(5)
  })

  it('includes key / pose-extreme / seam samples for a looping clip', () => {
    const doc = crossingDoc(undefined, true)
    const r = reviewAnimatedClearance(doc, crossSpec({ step: 4 }))
    const kinds = new Set(r.samples.flatMap((s) => s.kinds))
    expect(kinds.has('key')).toBe(true)
    expect(kinds.has('pose-extreme')).toBe(true)
    expect(kinds.has('seam')).toBe(true)
    expect(kinds.has('step')).toBe(true)
  })

  it('passes a known safe moving pair', () => {
    const doc = createProject({
      id: 'p-safe', name: 'Safe',
      parts: [box('a', tr(0, 0, 0)), box('b', tr(4, 0, 0))],
      clips: [{ id: 'safe', name: 'Safe', endFrame: 10, loop: false, tracks: [{ nodeId: 'b', keys: [key(0, 4), key(10, 5)] }] }],
    })
    const r = reviewAnimatedClearance(doc, { clipId: 'safe', start: 0, end: 10, step: 1, clearance: 0.1 })
    expect(r.status).toBe('complete')
    expect(r.findings).toEqual([])
    expect(r.firstCollision).toBeNull()
    for (const p of r.pairs) expect(p.status).not.toBe('intersected')
  })

  it('reports reduced pair budget as incomplete naming the untested remainder (no false pass)', () => {
    const r = reviewAnimatedClearance(crossingDoc(), crossSpec({ maxPairFrames: 1 }))
    expect(r.status).toBe('incomplete')
    expect(r.partial).toBe(true)
    expect(r.coverage.incompleteReasons.join(' ')).toContain('maxPairFrames=1')
    expect(r.coverage.untested.length).toBeGreaterThan(0)
    const names = r.coverage.untested.flatMap((u) => u.frames)
    expect(names.length).toBeGreaterThan(0)
    expect(r.pairs.some((p) => p.untestedFrames.length > 0 && !p.tested)).toBe(true)
  })

  it('reports triangle-budget exhaustion as untested, never clear', () => {
    const r = reviewAnimatedClearance(crossingDoc(), crossSpec({ triangleBudget: 0 }))
    expect(r.status).toBe('incomplete')
    const row = r.pairs.find((p) => p.partIds.join() === 'mover,wall')!
    expect(row.tested).toBe(false)
    expect(row.untestedFrames.length).toBeGreaterThan(0)
    expect(r.coverage.candidatePairFrames).toBeGreaterThanOrEqual(0)
  })

  it('detects an oversized rigid shell colliding with the DEFORMED limb only', () => {
    const doc = boundArmDocument()
    const bindResult = persistedSkinBind(doc, 'part-arm')
    if (!bindResult?.ok) throw new Error('bind failed')
    const bind = bindResult.bind
    const clip = doc.clips.find((c) => c.id === 'bend')!
    const overrides = clipPoseOverrides(doc, clip, 24)
    const tip = evaluateSkinVertex(bind, doc, 'v-tip', overrides)
    const shell = box('shell', tr(tip.x, tip.y, tip.z, { x: 0.6, y: 0.6, z: 0.6 }))
    doc.parts = [...doc.parts, shell]
    const spec: AnimatedClearanceSpec = { clipId: 'bend', partIds: ['part-arm', 'shell'], start: 24, end: 24, step: 1, tolerance: 0.01, clearance: 0.05 }
    const bent = reviewAnimatedClearance(doc, spec)
    expect(bent.firstCollision?.partIds).toEqual(expect.arrayContaining(['part-arm', 'shell']))
    const row = bent.pairs.find((p) => p.partIds.includes('part-arm') && p.partIds.includes('shell'))!
    expect(row.skinnedPartIds).toContain('part-arm')
    expect(row.status).toBe('intersected')
    // At rest the same shell (placed at the bent tip) does not touch the arm.
    const restTip = evaluateSkinVertex(bind, doc, 'v-tip')
    expect(Math.hypot(restTip.x - tip.x, restTip.y - tip.y)).toBeGreaterThan(0.3)
    const rest = reviewAnimatedClearance(doc, { ...spec, start: 0, end: 0 })
    expect(rest.pairs.find((p) => p.partIds.includes('shell'))?.status).not.toBe('intersected')
  })

  it('records intentional contacts separately with their reason', () => {
    const r = reviewAnimatedClearance(crossingDoc(), crossSpec({
      intentionalContacts: [{ partIds: ['wall', 'mover'], reason: 'grip grasp' }],
    }))
    expect(r.firstCollision).toBeNull()
    expect(r.intentional.length).toBeGreaterThan(0)
    expect(r.intentional[0]).toMatchObject({ kind: 'intentional-contact', reason: 'grip grasp' })
    expect(r.pairs[0]!.status).toBe('intentional')
    expect(r.pairs[0]!.intentionalReason).toBe('grip grasp')
  })

  it('reports within-tolerance non-intentional contact as unresolved-contact, never clear', () => {
    const r = reviewAnimatedClearance(touchingDoc('p-contact', 0.005), touchSpec())
    expect(r.firstCollision).toBeNull()
    expect(r.firstContact).not.toBeNull()
    expect(r.firstContact!.frame).toBe(0)
    expect(r.firstContact!.partIds).toEqual(['mover', 'wall'])
    expect(r.firstContact!.gapM).toBeGreaterThan(0)
    expect(r.firstContact!.gapM).toBeLessThanOrEqual(0.01)
    expect(r.firstContact!.faceIds.length).toBeGreaterThan(0)
    expect(r.unresolvedContacts).toHaveLength(1)
    expect(r.unresolvedContacts[0]).toMatchObject({ kind: 'unresolved-contact', severity: 'contact', frame: 0, partIds: ['mover', 'wall'], gapM: expect.any(Number), reason: null })
    expect(r.unresolvedContacts[0]!.faceIds.length).toBeGreaterThan(0)
    expect(r.counts).toMatchObject({ intersections: 0, unresolvedContacts: 1, intentionalContacts: 0 })
    expect(r.coverage.counts).toEqual(r.counts)
    const row = r.pairs.find((p) => p.partIds.join() === 'mover,wall')!
    expect(row.status).toBe('unresolved-contact')
    expect(row.status).not.toBe('clear')
    expect(row.contactFrames).toEqual([0])
    expect(row.minGapM).toBeGreaterThan(0)
    expect(row.minGapM).toBeLessThanOrEqual(0.01)
    expect(row.faceIds.length).toBeGreaterThan(0)
    expect(row.firstFrame).toBe(0)
  })

  it('separates clear near-gap contact intersection and intentional contact', () => {
    // clear: gap beyond clearance — no findings, no contact/collision
    const clear = reviewAnimatedClearance(touchingDoc('p-clear', 0.2), touchSpec())
    expect(clear.findings).toEqual([])
    expect(clear.firstCollision).toBeNull()
    expect(clear.firstContact).toBeNull()
    expect(clear.unresolvedContacts).toEqual([])
    expect(clear.counts).toEqual({ intersections: 0, unresolvedContacts: 0, near: 0, intentionalContacts: 0 })
    for (const p of clear.pairs) expect(['clear', 'untested']).toContain(p.status)
    // near only: tolerance < gap <= clearance
    const near = reviewAnimatedClearance(touchingDoc('p-near', 0.03), touchSpec())
    expect(near.firstCollision).toBeNull()
    expect(near.firstContact).toBeNull()
    expect(near.unresolvedContacts).toEqual([])
    expect(near.findings).toHaveLength(1)
    expect(near.findings[0]).toMatchObject({ kind: 'near', severity: 'near', frame: 0 })
    expect(near.findings[0]!.faceIds.length).toBeGreaterThan(0)
    expect(near.pairs.find((p) => p.partIds.join() === 'mover,wall')!.status).toBe('near')
    // intentional: same within-tolerance gap, declared with reason — not unresolved, not failure
    const intentional = reviewAnimatedClearance(touchingDoc('p-intent', 0.005), touchSpec({
      intentionalContacts: [{ partIds: ['wall', 'mover'], reason: 'handshake join' }],
    }))
    expect(intentional.firstCollision).toBeNull()
    expect(intentional.firstContact).toBeNull()
    expect(intentional.unresolvedContacts).toEqual([])
    expect(intentional.intentional).toHaveLength(1)
    expect(intentional.intentional[0]).toMatchObject({ kind: 'intentional-contact', severity: 'intentional', reason: 'handshake join' })
    expect(intentional.intentional[0]!.faceIds.length).toBeGreaterThan(0)
    expect(intentional.counts).toMatchObject({ unresolvedContacts: 0, intentionalContacts: 1 })
    expect(intentional.pairs.find((p) => p.partIds.join() === 'mover,wall')!.status).toBe('intentional')
    // intersection: overlapping boxes — collision, not contact
    const hit = reviewAnimatedClearance(touchingDoc('p-hit', -0.2), touchSpec())
    expect(hit.firstCollision).not.toBeNull()
    expect(hit.firstContact).toBeNull()
    expect(hit.unresolvedContacts).toEqual([])
    expect(hit.counts.intersections).toBeGreaterThan(0)
    expect(hit.pairs.find((p) => p.partIds.join() === 'mover,wall')!.status).toBe('intersected')
  })

  it('orders firstContact by frame then pair ids deterministically', () => {
    const doc = createProject({
      id: 'p-order', name: 'Order',
      parts: [
        box('a-wall', tr(0, 0, 0)), box('a-mover', tr(3, 0, 0)),
        box('c-wall', tr(0, 0, 5)), box('c-mover', tr(1.005, 0, 5)),
      ],
      clips: [{
        id: 'ord', name: 'Ord', endFrame: 10, loop: false,
        tracks: [{ nodeId: 'a-mover', keys: [key(0, 3), key(10, 1.005)] }],
      }],
    })
    const spec: AnimatedClearanceSpec = { clipId: 'ord', start: 0, end: 10, step: 10, tolerance: 0.01, clearance: 0.05 }
    const r = reviewAnimatedClearance(doc, spec)
    expect(r.firstCollision).toBeNull()
    // c-pair touches at frame 0; a-pair only at frame 10 — frame wins over lexicographic order.
    expect(r.firstContact).toMatchObject({ frame: 0, partIds: ['c-mover', 'c-wall'] })
    expect(r.unresolvedContacts.map((f) => f.frame)).toEqual([...r.unresolvedContacts.map((f) => f.frame)].sort((x, y) => x - y))
    expect(r.firstContact!.frame).toBe(r.unresolvedContacts[0]!.frame)
    expect(reviewAnimatedClearance(doc, { ...spec, partIds: [...spec.partIds ?? [], 'c-wall', 'c-mover', 'a-wall', 'a-mover'] })).toEqual(r)
  })

  it('is deterministic regardless of partIds order', () => {
    const doc = crossingDoc()
    const a = reviewAnimatedClearance(doc, crossSpec({ partIds: ['wall', 'mover'] }))
    const b = reviewAnimatedClearance(doc, crossSpec({ partIds: ['mover', 'wall'] }))
    expect(b).toEqual(a)
    expect(reviewAnimatedClearance(doc, crossSpec({ partIds: ['wall', 'mover'] }))).toEqual(a)
  })

  it('throws structured errors for cancelled / stale / invalid input', () => {
    const doc = crossingDoc()
    const ac = new AbortController(); ac.abort()
    expect(() => reviewAnimatedClearance(doc, crossSpec(), { signal: ac.signal }))
      .toThrowError(expect.objectContaining({ code: 'cancelled' }))
    try { reviewAnimatedClearance(doc, crossSpec(), { isCurrent: () => false }); expect.unreachable() }
    catch (e) { expect(e).toBeInstanceOf(AnimatedClearanceError); expect((e as AnimatedClearanceError).code).toBe('stale-generation') }
    expect(() => reviewAnimatedClearance(doc, crossSpec({ clipId: 'nope' })))
      .toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    expect(() => reviewAnimatedClearance(doc, crossSpec({ step: 0 })))
      .toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    expect(() => reviewAnimatedClearance(doc, crossSpec({ generation: 1 }), { expectedGeneration: 2 }))
      .toThrowError(expect.objectContaining({ code: 'stale-generation' }))
  })

  it('rejects a stale worker response (generation mismatch + dispose)', async () => {
    const doc = crossingDoc()
    class MockWorker implements MotionReviewWorkerLike {
      onmessage: ((e: any) => void) | null = null
      onerror: ((e: any) => void) | null = null
      onmessageerror: ((e: any) => void) | null = null
      posted: any = null
      terminate = vi.fn()
      postMessage(m: any) { this.posted = m }
      reply(data: unknown) { this.onmessage?.({ data } as any) }
    }
    const workers: MockWorker[] = []
    const pool = new MotionReviewWorkerPool({ createWorker: () => { const w = new MockWorker(); workers.push(w); return w }, idleTimeoutMs: 0 })
    const fresh = reviewAnimatedClearance(doc, crossSpec({ generation: 7 }))
    const p = pool.runAnimatedClearance(doc, crossSpec({ generation: 7 }))
    const reqId = workers[0]!.posted.requestId
    expect(workers[0]!.posted.kind).toBe('animated-clearance')
    workers[0]!.reply({ requestId: reqId, result: { ...fresh, generation: 6 } })
    await expect(p).rejects.toThrow(/stale/i)
    const p2 = pool.runAnimatedClearance(doc, crossSpec({ generation: 7 }))
    workers[1]!.reply({ requestId: workers[1]!.posted.requestId, result: fresh })
    await expect(p2).resolves.toMatchObject({ generation: 7, clipId: 'cross' })
    pool.dispose()
  })
})
