import { describe, expect, it, vi } from 'vitest'
import { createModelingCheckpoint, restoreModelingCheckpoint } from './modeling-checkpoint.mjs'
import { encode } from '@toon-format/toon'
import { createModelingSession } from './modeling-session.mjs'

const cp = () => createModelingCheckpoint({ projectName: 'Scene', revision: 7, generation: 'project#1.0.0.0', client: 'c', role: 'editor', ids: ['node-a'] })
const summary = { kind: 'summary', projectName: 'Scene', revision: 7, generation: 'project#1.0.0.0', selection: {}, totals: {}, groups: [], nextCursor: null }
const refresh = vi.fn(async () => ({ content: [{ type: 'text', text: `# TOON 4.4\n${encode(summary)}` }] }))

describe('modeling checkpoint', () => {
  it('restores after refreshing matching project and revision', async () => {
    const session = createModelingSession({ callTool: refresh })
    await expect(restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: () => session.refreshSummary(), client: 'c', role: 'editor' })).resolves.toMatchObject({ ids: ['node-a'], projectName: 'Scene', revision: 7 })
  })
  it('rejects malformed, replaced, stale and out of scope checkpoints', async () => {
    expect(await restoreModelingCheckpoint({ checkpoint: { version: 1 }, refreshSummary: refresh, client: 'c', role: 'editor' })).toBeNull()
    expect(await restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: async () => ({ projectName: 'Other', revision: 7, generation: 'project#1.0.0.0' }), client: 'c', role: 'editor' })).toBeNull()
    expect(await restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: async () => ({ projectName: 'Scene', revision: 8, generation: 'project#1.0.0.0' }), client: 'c', role: 'editor' })).toBeNull()
    expect(await restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: async () => ({ projectName: 'Scene', revision: 7, generation: 'other#1.0.0.0' }), client: 'c', role: 'editor' })).toBeNull()
    expect(await restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: async () => ({ isError: true }) , client: 'c', role: 'editor' })).toBeNull()
    expect(await restoreModelingCheckpoint({ checkpoint: cp(), refreshSummary: refresh, client: 'other', role: 'editor' })).toBeNull()
  })
  it('bounds saved IDs and checkpoint size', () => {
    expect(() => createModelingCheckpoint({ projectName: 'p', revision: 1, generation: 'project#1.0.0.0', client: 'c', role: 'r', ids: Array(129).fill('x') })).toThrow(RangeError)
  })
})
