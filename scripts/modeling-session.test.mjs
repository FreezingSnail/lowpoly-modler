import { describe, expect, it, vi } from 'vitest'
import { createModelingSession } from './modeling-session.mjs'
import { encode } from '@toon-format/toon'

describe('modeling session', () => {
  it('caches only explicit pinned inspections and pins from summary receipts', async () => {
    const callTool = vi.fn(async () => ({ structuredContent: { revision: 8 } }))
    const session = createModelingSession({ callTool })
    await session.refreshSummary()
    await session.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    await session.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    await session.call('inspect_scene', { query: { kind: 'parts' } })
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(session.revision).toBe(8)
  })
  it('invalidates across revision, reset, mutation, and failures', async () => {
    let revision = 1
    const callTool = vi.fn(async () => ({ structuredContent: { revision } }))
    const s = createModelingSession({ callTool })
    await s.refreshSummary(); await s.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    revision = 2; await s.refreshSummary(); await s.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    s.reset({ generation: 3, client: 'c2', role: 'editor' })
    await s.refreshSummary(); await s.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    expect(callTool).toHaveBeenCalledTimes(6)
  })
  it('consumes a successful compact edit receipt revision without a summary read', async () => {
    const callTool = vi.fn(async (tool) => tool === 'apply_edits'
      ? { structuredContent: { ok: true, revision: 9, compact: { revision: 9 } } }
      : { structuredContent: { revision: 8 } })
    const session = createModelingSession({ callTool })
    await session.refreshSummary()
    expect(session.revision).toBe(8)
    await session.call('apply_edits', { includeCompactResult: true })
    expect(session.revision).toBe(9)
    expect(callTool).toHaveBeenCalledTimes(2)
  })
  it('keeps volatile queries fresh, evicts failed references, and bounds maps', async () => {
    const callTool = vi.fn(async () => ({ structuredContent: { revision: 1 } }))
    const s = createModelingSession({ callTool, maxEntries: 1 })
    await s.refreshSummary()
    await s.call('inspect_selection', {}, { pinned: true }); await s.call('inspect_selection', {}, { pinned: true })
    expect(callTool).toHaveBeenCalledTimes(3)
    const load = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok')
    await expect(s.reference('x', load)).rejects.toThrow('x')
    await expect(s.reference('x', load)).resolves.toBe('ok')
  })
  it('decodes TOON summaries and resets cache when generation changes at the same revision', async () => {
    let generation = 4
    const callTool = vi.fn(async (tool, args) => tool === 'inspect_scene' && args.query.kind === 'summary'
      ? { content: [{ type: 'text', text: `# TOON 4.4\n${encode({ revision: 2, generation })}` }] }
      : { structuredContent: { revision: 2 } })
    const s = createModelingSession({ callTool })
    await s.refreshSummary()
    const args = { query: { kind: 'parts' } }
    await s.call('inspect_scene', args, { pinned: true })
    await s.call('inspect_scene', args, { pinned: true })
    generation = 5
    await s.refreshSummary()
    await s.call('inspect_scene', args, { pinned: true })
    expect(callTool).toHaveBeenCalledTimes(4)
    expect(s.revision).toBe(2)
  })
  it('preserves tool error results and ignores reads started before an edit', async () => {
    let finish
    let reads = 0
    const callTool = vi.fn((tool) => {
      if (tool === 'inspect_scene' && reads++ === 0) return new Promise(resolve => { finish = resolve })
      if (tool === 'inspect_scene') return Promise.resolve({ structuredContent: { revision: 3 } })
      return Promise.resolve({ isError: true, errorCode: 'stale-revision' })
    })
    const s = createModelingSession({ callTool })
    const pending = s.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    const failed = await s.call('apply_edits', {})
    expect(failed).toMatchObject({ isError: true, errorCode: 'stale-revision' })
    finish({ structuredContent: { revision: 3 } })
    await pending
    await s.call('inspect_scene', { query: { kind: 'parts' } }, { pinned: true })
    expect(callTool).toHaveBeenCalledTimes(3)
  })
})
