import { describe, expect, it } from 'vitest'
import {
  BAKE_LIGHT_DIRECTIONS,
  buildNormalBakeStart,
  describeBakeStatus,
} from './normalBakePanelModel'

describe('normal bake panel model (8ya.2)', () => {
  it('builds the shared start action with the pinned revision', () => {
    expect(buildNormalBakeStart({
      baseRevision: 7,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      normalStrength: 1.5,
      replaceExistingNormalLayer: true,
    })).toEqual({
      action: 'start',
      baseRevision: 7,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      normalStrength: 1.5,
      replaceExistingNormalLayer: true,
    })
  })

  it('forwards an explicit rigid-rest pose policy and labels ready summaries', () => {
    expect(buildNormalBakeStart({
      baseRevision: 7,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      posePolicy: 'rigid-rest',
    })).toMatchObject({ posePolicy: 'rigid-rest' })
    expect(describeBakeStatus({
      status: 'ready',
      summary: {
        posePolicy: 'rigid-rest',
        totals: { hitTexels: 1, missTexels: 0, conflictTexels: 0, textureBytes: 10 },
        eligibility: { eligibleRemovalPartIds: [], retainedPartIds: ['source'] },
      },
    })).toContain('rigid rest')
  })

  it('describes running, ready, and failed statuses', () => {
    expect(describeBakeStatus({ status: 'running', stage: 'baking' })).toContain('baking')
    const ready = describeBakeStatus({
      status: 'ready',
      summary: { totals: { hitTexels: 42, missTexels: 3, conflictTexels: 1, textureBytes: 900 } },
    })
    expect(ready).toContain('42 hit texels')
    expect(ready).toContain('900 texture bytes')
    expect(describeBakeStatus({
      status: 'failed',
      error: { code: 'ineligible-removal', message: 'page shared' },
    })).toContain('page shared')
  })

  it('offers two opposing comparison lights', () => {
    expect(BAKE_LIGHT_DIRECTIONS.left).toEqual({ x: -0.75, y: 0, z: 0.66 })
    expect(BAKE_LIGHT_DIRECTIONS.right).toEqual({ x: 0.75, y: 0, z: 0.66 })
  })
})
