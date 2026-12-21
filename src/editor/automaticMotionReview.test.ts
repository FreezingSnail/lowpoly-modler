import { expect, it } from 'vitest'
import { reviewMotion } from './automaticMotionReview'
import { createAgentStressFixture } from './agentStressFixture'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { EditorSession } from './session'
import { parseSceneRenderRequest } from '../scripting/sceneRender'

it('confirms only the crossing, with stable ordering, intended pairs and explicit coverage', async () => {
  const document = createAgentStressFixture()
  const spec = { clipId: 'clip-0', partIds: ['fold-0','marker'], start: 0, end: 24, step: 1 }
  const report = reviewMotion(document, spec)
  expect(report.pairs[0]).toMatchObject({ confirmedFrames: [11], firstFrame: 11, worstFrame: 11, intended: false })
  expect(reviewMotion(document, { ...spec, partIds: ['marker','fold-0'] })).toEqual(report)
  expect(reviewMotion(document, { ...spec, intendedPairs: [['marker','fold-0']] }).pairs[0].intended).toBe(true)
  expect(reviewMotion(document, { ...spec, step: 7 }).frames).toEqual([0,7,14,21,24])
  expect(reviewMotion(document, { ...spec, triangleBudget: 0 }).partial).toBe(true)
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  const result = api.inspectDetails({ kind: 'motion-analysis', clipId: spec.clipId, autoPairs: true,
    targetIds: spec.partIds, frameRange: { start: 0, end: 24, step: 1 } })
  if (result.kind !== 'motion-analysis') throw Error()
  const sheet = result.automatic!.pairs[0].sheet!
  expect(parseSceneRenderRequest(sheet).frames).toEqual([10,11,12])
  expect(sheet.isolateNodeIds).toEqual(['fold-0', 'marker'])
  expect(report.pairs[0].intervals).toEqual([[11, 11]])
  expect(session.revision).toBe(0)
  session.apply(doc => ({ ...doc, name: 'Edited' }))
  expect(await api.renderScene(sheet)).toMatchObject({ ok: false, code: 'stale-revision' })
})
