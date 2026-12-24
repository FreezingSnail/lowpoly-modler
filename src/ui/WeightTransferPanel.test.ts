import { describe, expect, it } from 'vitest'
import { weightTransferPanelModel } from './WeightTransferPanel'
import type { WeightTransferPlan } from '../editor/weightTransfer'
import type { ProjectDocument } from '../editor/document'

const plan = (over: Partial<WeightTransferPlan>): WeightTransferPlan => ({
  ok: false, sourcePartId: 'body', targetPartId: 'jacket', rows: [], perVertex: [],
  summary: {
    totalVertices: 3, byStatus: {}, ambiguousVertexIds: ['j0'], unboundVertexIds: [],
    discardedMass: 0.25, worstLossPerVertex: 0, sourceTrianglesIndexed: 2,
    sourceTrianglesSkippedDegenerate: 0, sourceTrianglesSkippedMissingRows: 0, candidatesChecked: 4,
  },
  errors: ['vertex "j0": ambiguous'], planToken: 'tok', edit: null, ...over,
})

describe('W3 panel model (props contract)', () => {
  it('highlights ambiguous vertices and disables apply with reasons', () => {
    const model = weightTransferPanelModel(plan({}))
    expect(model.highlightedVertexIds).toEqual(['j0'])
    expect(model.canApply).toBe(false)
    expect(model.disabledReasons).toContain('vertex "j0": ambiguous')
    expect(model.summaryLine).toMatch(/3 vertices/)
  })

  it('enables apply only for an ok, non-busy plan; null plan disables all', () => {
    expect(weightTransferPanelModel(plan({ ok: true, errors: [], edit: (d: ProjectDocument) => d })).canApply).toBe(true)
    expect(weightTransferPanelModel(plan({ ok: true, errors: [] }), true).canApply).toBe(false)
    expect(weightTransferPanelModel(null).disabledReasons).toEqual(['no transfer preview'])
  })
})
