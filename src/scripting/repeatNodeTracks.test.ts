import { describe, expect, it } from 'vitest'
import { validateEditBatch } from './editDsl'

const batch = (commands: unknown[]) => ({ dslVersion: 1, baseRevision: 0, commands })
const repeat = (over: Record<string, unknown> = {}) => ({
  type: 'repeat-node-tracks', sourceClipId: 'source', clipId: 'target', cycles: 2, nodeIds: ['hull'], ...over,
})

describe('repeat-node-tracks DSL', () => {
  it('accepts a well-shaped command and rejects invalid cycle and node selections', () => {
    expect(validateEditBatch(batch([repeat()]))).toEqual([])
    expect(validateEditBatch(batch([repeat({ cycles: 1 })])).map(i => i.field)).toContain('cycles')
    expect(validateEditBatch(batch([repeat({ nodeIds: [] })])).map(i => i.field)).toContain('nodeIds')
    expect(validateEditBatch(batch([repeat({ nodeIds: ['hull', 'hull'] })])).map(i => i.field)).toContain('nodeIds')
    expect(validateEditBatch(batch([repeat({ unexpected: true })])).map(i => i.code)).toContain('unknown-field')
  })
})
