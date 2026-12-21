import { describe, expect, it, vi } from 'vitest'
import { analyzeMotion, renderMotionPreviews } from './modeling-motion.mjs'
import { validateInspectionQuery } from '../src/scripting/editDsl.ts'
import { parseSceneRenderRequest } from '../src/scripting/sceneRender.ts'

const result = (overrides = {}) => ({
  kind: 'motion-analysis', status: 'complete', measured: true,
  revision: 7, clipId: 'clip-1', pairs: [{ pairId: 'a::b', partIds: ['a', 'b'], worstFrame: 12, worstFrameFindings: { frame: 12 },
    designedContact: { frame: 12, gapM: 0.002 }, clearanceViolation: null,
    surfaceIntersection: null, penetration: null },
  ],
  ...overrides,
})

describe('motion triage helper', () => {
  it('passes one bounded native query through session.call and suggests a contact thumbnail', async () => {
    const session = { call: vi.fn(async () => ({ structuredContent: result() })) }
    const triage = await analyzeMotion(session, {
      clipId: 'clip-1', targetIds: ['rig'], frameRange: { start: 0, end: 24, step: 2 },
      pairs: [{ partIds: ['a', 'b'], tolerance: 0.01, clearance: 0.04 }], thumbnail: true,
    })
    expect(session.call).toHaveBeenCalledTimes(1)
    expect(session.call).toHaveBeenCalledWith('inspect_scene', { query: {
      kind: 'motion-analysis', clipId: 'clip-1', targetIds: ['rig'],
      frameRange: { start: 0, end: 24, step: 2 },
      pairs: [{ partIds: ['a', 'b'], tolerance: 0.01, clearance: 0.04 }],
    } })
    expect(validateInspectionQuery(session.call.mock.calls[0][1].query)).toEqual([])
    expect(triage.previews).toEqual([{ frame: 12, targets: ['a', 'b'], thumbnail: true }])
  })

  it('omits empty pairs for target-only queries and rejects pair-derived targets above the native cap', async () => {
    const session = { call: vi.fn(async () => ({ structuredContent: result({ pairs: [] }) })) }
    await analyzeMotion(session, { clipId: 'clip-1', targetIds: ['group-1'], frameRange: { start: 0, end: 2, step: 1 } })
    const query = session.call.mock.calls[0][1].query
    expect(query).not.toHaveProperty('pairs')
    expect(validateInspectionQuery(query)).toEqual([])
    const pairs = Array.from({ length: 9 }, (_, i) => ({ partIds: [`a${i}`, `b${i}`] }))
    await expect(analyzeMotion(session, { clipId: 'clip-1', pairs, frameRange: { start: 0, end: 2, step: 1 } })).rejects.toThrow(/cannot exceed 16/)
  })

  it('retains clearance, intersection and partial sampling flags, dedupes and caps preview frames', async () => {
    const native = result({ status: 'partial', measured: false, truncation: { reason: 'pose-budget' },
      unmeasuredPairIds: ['c::d'], pairs: [{ pairId: 'a::b', partIds: ['a', 'b'],
        worstFrame: 10, worstFrameFindings: { frame: 10 }, designedContact: null,
        clearanceViolation: { frame: 10, gapM: 0.02 }, surfaceIntersection: { frame: 14 },
        penetration: { frame: 14, axis: 'x', depth: 0.01, basis: 'aabb-overlap-candidate' } },
      { pairId: 'c::d', partIds: ['c', 'd'], worstFrame: 18, worstFrameFindings: { frame: 18 },
        designedContact: null, clearanceViolation: null, surfaceIntersection: null, penetration: null }] })
    const session = { call: vi.fn(async () => ({ structuredContent: native })) }
    const triage = await analyzeMotion(session, { clipId: 'clip', frameRange: { start: 0, end: 20, step: 2 }, pairs: [{ partIds: ['a', 'b'] }, { partIds: ['c', 'd'] }], thumbnail: true, previewLimit: 2 })
    expect(triage.result).toBe(native)
    expect(triage.result.truncation).toEqual({ reason: 'pose-budget' })
    expect(triage.result.pairs[0].clearanceViolation).toEqual({ frame: 10, gapM: 0.02 })
    expect(triage.previews.map(p => p.frame)).toEqual([10, 18])
  })

  it('renders only targeted thumbnail suggestions and passes through tool errors', async () => {
    const session = { call: vi.fn(async () => ({ ok: true })) }
    const triage = { result: { revision: 5, clipId: 'clip-1' }, previews: [{ frame: 7, targets: ['a', 'b'], thumbnail: true }] }
    await renderMotionPreviews(session, triage)
    const payload = session.call.mock.calls[0][1]
    expect(payload).toEqual({ frame: 7, targetPartIds: ['a', 'b'], clipId: 'clip-1', thumbnail: true, baseRevision: 5 })
    expect(parseSceneRenderRequest({ ...payload, width: 320, height: 320 })).toMatchObject({ frame: 7, targetPartIds: ['a', 'b'], clipId: 'clip-1', thumbnail: true, baseRevision: 5 })
    await expect(renderMotionPreviews(session, triage, { baseRevision: 6 })).rejects.toThrow(/must match/)
    const err = { isError: true, errorCode: 'stale-revision' }
    const failed = await analyzeMotion({ call: vi.fn(async () => err) }, { clipId: 'clip', frameRange: { start: 0, end: 1, step: 1 }, targetIds: ['a'] })
    expect(failed.receipt).toBe(err)
    expect(failed.result).toBeNull()
  })
})
