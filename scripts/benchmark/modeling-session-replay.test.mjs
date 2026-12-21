import { describe, expect, it } from 'vitest'
import { replayModelingSession } from './modeling-session-replay.mjs'
import { validateInspectionQuery } from '../../src/scripting/editDsl.ts'
import { parseSceneRenderRequest } from '../../src/scripting/sceneRender.ts'

describe('modeling session replay benchmark', () => {
  it('reports deterministic simulated call and thumbnail pixel counts', async () => {
    const result = await replayModelingSession()
    expect(result).toMatchObject({
      calls: 9,
      attemptedRequests: 13,
      byTool: { apply_edits: 1, get_modeling_reference: 1, inspect_scene: 5, render_scene: 2 },
      repeatedReadsAvoided: 4,
      referenceCalls: 1,
      renderCalls: 2,
      thumbnail: { source: [512, 512], output: [320, 320], pixels: 102400, sourcePixels: 262144, reduction: 0.609375 },
      revisionAfterReceipt: 13,
      summaryCalls: 1,
    })
    const inspectCalls = result.requests.filter(call => call.tool === 'inspect_scene')
    for (const call of inspectCalls) expect(validateInspectionQuery(call.args.query)).toEqual([])
    expect(inspectCalls.filter(call => call.args.query.kind === 'keys').map(call => call.args.query)).toEqual([
      { kind: 'keys', clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] },
      { kind: 'keys', clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] },
      { kind: 'keys', clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] },
    ])
    const renderCalls = result.requests.filter(call => call.tool === 'render_scene')
    expect(renderCalls.map(call => parseSceneRenderRequest(call.args))).toHaveLength(2)
    expect(result.recordedCalls).toHaveLength(result.calls)
    expect(result.recordedCalls.filter(call => call.tool === 'inspect_scene' && call.args.query.kind === 'keys')).toHaveLength(2)
  })
})
