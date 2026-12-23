import { afterEach, expect, it, vi } from 'vitest'
import { packAutomaticMotionReviewDocument, reviewMotion } from './automaticMotionReview'
import { createAgentStressFixture } from './agentStressFixture'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { EditorSession } from './session'
import { parseSceneRenderRequest } from '../scripting/sceneRender'
import { runMotionReview, disposeSharedMotionReviewPool } from '../scripting/runMotionReview'
import { createGroup, createIdentityTransform, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'

class MockWorker {
  static latest: MockWorker | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  onmessageerror: (() => void) | null = null
  readonly postMessage = vi.fn()
  readonly terminate = vi.fn()
  constructor() { MockWorker.latest = this }
  reply(data: unknown) { this.onmessage?.({ data } as MessageEvent) }
}

afterEach(() => { disposeSharedMotionReviewPool(); vi.unstubAllGlobals(); MockWorker.latest = null })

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

it('packs only requested geometry, excludes pixels, and preserves review parity through group ancestry', () => {
  const source = createAgentStressFixture()
  const spec = { clipId: 'clip-0', partIds: ['rig', 'fold-0', 'missing'], start: 0, end: 24, step: 7 }
  const packed = packAutomaticMotionReviewDocument(source, spec)
  expect(packed.textures).toEqual([])
  expect(packed.parts.find((part) => part.id === 'fold-0')?.mesh.vertices.length).toBeGreaterThan(0)
  expect(packed.parts.find((part) => part.id === 'marker')?.mesh.vertices).toHaveLength(0)
  expect(packed.groups).toEqual(source.groups)
  expect(packed.clips).toEqual(source.clips)
  expect(reviewMotion(packed, spec)).toEqual(reviewMotion(source, spec))
})

it('retains moving ancestors and unselected keyed rest targets for scoped sampling and closure', () => {
  const identity = createIdentityTransform()
  const parent = createGroup({ id: 'parent', name: 'Parent', transform: { ...identity, position: { x: 2, y: 0, z: 0 } } })
  const child = createGroup({ id: 'child', name: 'Child', parentGroupId: parent.id })
  const moving = createPart({ id: 'moving', name: 'Moving', parentGroupId: child.id, mesh: createBoxMesh({ idPrefix: 'moving' }) })
  const outside = createPart({ id: 'outside', name: 'Outside', mesh: createBoxMesh({ idPrefix: 'outside' }) })
  const key = (frame: number, x: number) => ({ frame, position: { x, y: 0, z: 0 }, rotation: identity.rotation })
  const clip = { id: 'nested', name: 'Nested', endFrame: 2, loop: true, tracks: [
    { nodeId: parent.id, keys: [key(0, 0), key(2, 3)] },
    { nodeId: outside.id, keys: [key(0, 0), key(1, 4), key(2, 0)] },
  ] }
  const document = createProject({ groups: [parent, child], parts: [moving, outside], clips: [clip] })
  const spec = { clipId: clip.id, partIds: [child.id], start: 0, end: 2, step: 2 }
  const packed = packAutomaticMotionReviewDocument(document, spec)
  expect(packed.parts.find((part) => part.id === 'moving')?.mesh.vertices.length).toBeGreaterThan(0)
  expect(packed.parts.find((part) => part.id === 'outside')?.mesh.vertices).toHaveLength(0)
  expect(reviewMotion(packed, spec)).toEqual(reviewMotion(document, spec))
})

it('cancels and terminates a worker, ignores a late result, and never transfers live data', async () => {
  vi.stubGlobal('Worker', MockWorker)
  const source = createAgentStressFixture()
  const abort = new AbortController()
  const pending = runMotionReview(source, { clipId: 'clip-0', partIds: ['fold-0'], start: 0, end: 24, step: 1 }, abort.signal)
  const worker = MockWorker.latest!
  const posted = worker.postMessage.mock.calls[0]
  expect(posted[0].document.textures).toEqual([])
  expect(posted).toHaveLength(1)
  expect(source.textures[0].pixels.byteLength).toBe(16 * 8 * 4)
  abort.abort()
  await expect(pending).rejects.toThrow('Review interrupted')
  expect(worker.terminate).toHaveBeenCalledTimes(1)
  worker.reply({ requestId: posted[0].requestId, result: {} })
  expect(worker.terminate).toHaveBeenCalledTimes(1)
})

it('returns worker failures to the async caller and terminates the failed worker', async () => {
  vi.stubGlobal('Worker', MockWorker)
  const pending = runMotionReview(createAgentStressFixture(), { clipId: 'clip-0', partIds: ['fold-0'], start: 0, end: 24, step: 1 })
  const worker = MockWorker.latest!
  const requestId = worker.postMessage.mock.calls[0][0].requestId
  worker.reply({ requestId, error: 'fixture worker failure' })
  await expect(pending).rejects.toThrow('fixture worker failure')
  expect(worker.terminate).toHaveBeenCalledTimes(1)
})

it('rejects a late worker completion after the editor revision changes', async () => {
  vi.stubGlobal('Worker', MockWorker)
  const document = createAgentStressFixture()
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  const pending = api.inspectDetailsAsync!({ kind: 'motion-analysis', clipId: 'clip-0', autoPairs: true,
    targetIds: ['fold-0', 'marker'], frameRange: { start: 0, end: 24, step: 1 } })
  const worker = MockWorker.latest!
  const requestId = worker.postMessage.mock.calls[0][0].requestId
  session.apply((current) => ({ ...current, name: 'Replacement revision' }))
  worker.reply({ requestId, result: reviewMotion(document, { clipId: 'clip-0', partIds: ['fold-0', 'marker'], start: 0, end: 24, step: 1, maxPairs: 64 }) })
  await expect(pending).rejects.toMatchObject({ code: 'stale-revision' })
})
