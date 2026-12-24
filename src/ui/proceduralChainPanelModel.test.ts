import { describe, expect, it } from 'vitest'
import { planProceduralChain, PROCEDURAL_FISH_INPUT, type ProceduralChainPartPlan } from '../editor/proceduralChainBinding'
import { proceduralChainPanelModel } from './proceduralChainPanelModel'

describe('proceduralChainPanelModel', () => {
  it('summarizes an 8-control plan without a document', () => {
    const model = proceduralChainPanelModel(planProceduralChain(PROCEDURAL_FISH_INPUT))
    expect(model.mode).toBe('transient')
    expect(model.canPersist).toBe(false)
    expect(model.rows[0]).toEqual({ label: 'joint_0', detail: expect.stringContaining('s=0.000') })
    expect(model.maxInfluences).toBeLessThanOrEqual(2)
  })

  it('surfaces reviewed-remap report (mapping/loss) and rigid-attachment persist gate', () => {
    const chain = planProceduralChain(PROCEDURAL_FISH_INPUT)
    const remapPlan = {
      ok: true, mode: 'reviewed-remap', issues: [], chain, partId: 'part-body', rows: [], hasRecipe: true,
      remapReport: {
        previousVertexCount: 120, currentVertexCount: 168, droppedVertexIds: ['old-1'], addedVertexIds: ['new-1'],
        droppedSourceVertexIds: ['old-1', 'old-2'], mapping: [{ newVertexId: 'new-1', sources: [{ vertexId: 'old-3', weight: 1 }] }],
        lossFraction: 2 / 120, sourceVertexCount: 118,
      },
    } as unknown as ProceduralChainPartPlan
    const model = proceduralChainPanelModel(chain, remapPlan)
    expect(model.canPersist).toBe(true)
    expect(model.rows.some((r) => r.label === 'reviewed remap' && r.detail.includes('loss'))).toBe(true)
    const rigidPlan = { ...remapPlan, mode: 'rigid-attachment', remapReport: null } as unknown as ProceduralChainPartPlan
    expect(proceduralChainPanelModel(chain, rigidPlan).canPersist).toBe(true)
    const transientPlan = { ...remapPlan, mode: 'transient', remapReport: null } as unknown as ProceduralChainPartPlan
    expect(proceduralChainPanelModel(chain, transientPlan).canPersist).toBe(false)
  })

  it('surfaces invalid-plan issues verbatim', () => {
    const bad = planProceduralChain({
      ...PROCEDURAL_FISH_INPUT,
      stations: [
        { at: 0, width: 1, height: 1 },
        { at: 0, width: 1, height: 1 },
      ],
      segments: 4,
    })
    const model = proceduralChainPanelModel(bad)
    expect(model.canPersist).toBe(false)
    expect(model.mode).toBe('invalid')
    expect(model.issues[0]).toContain('repeat')
  })
})
