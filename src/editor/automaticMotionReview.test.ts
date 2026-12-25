import { afterEach, expect, it, vi } from 'vitest'
import { clipPoseOverrides } from './animationPose'
import type { AnimationClip, AnimationLayer, PoseKey } from './animationTypes'
import { createBezierPathRecord } from './bezierRoutes'
import { PATH_CONSTRAINT_VERSION, type PathConstraintRecord } from './pathConstraints'
import { packAutomaticMotionReviewDocument, reviewMotion } from './automaticMotionReview'
import { createAgentStressFixture } from './agentStressFixture'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { EditorSession } from './session'
import { parseSceneRenderRequest } from '../scripting/sceneRender'
import { runMotionReview, disposeSharedMotionReviewPool } from '../scripting/runMotionReview'
import { createGroup, createIdentityTransform, createPart, createProject, type ProjectDocument } from './document'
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

/** Composed M09 + M07 + M06 fixture where each stage changes the auto-pairs. */
function composedReviewFixture(): { document: ProjectDocument; clip: AnimationClip } {
  const identity = createIdentityTransform()
  const key = (frame: number, x: number, y = 0): PoseKey => ({
    frame,
    position: { x, y, z: 0 },
    rotation: identity.rotation,
  })
  const box = (id: string, x = 0) => createPart({
    id,
    name: id,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: { ...identity, position: { x, y: 0, z: 0 } },
  })
  const target = box('target')
  const probe = box('probe', -6)
  const nested = box('nested', -6)
  // Base probe crosses target at mid-clip; the v45 route lifts it to y=5.
  const route = createBezierPathRecord({
    id: 'route-lift',
    name: 'Lifted probe route',
    points: [{ x: -6, y: 5, z: 0 }, { x: 6, y: 5, z: 0 }],
    space: 'world',
  })
  const constraint: PathConstraintRecord = {
    version: PATH_CONSTRAINT_VERSION,
    id: 'probe-lift',
    subjectId: 'probe',
    pathRouteId: route.id,
    pathEndFrame: 24,
  }
  // Nested source drives `nested` into target; an additive layer nudges y.
  const source: AnimationClip = {
    id: 'clip-source',
    name: 'Source',
    endFrame: 24,
    loop: false,
    tracks: [{ nodeId: 'nested', keys: [key(0, -6), key(24, 0)] }],
  }
  const layer: AnimationLayer = {
    id: 'layer-nudge',
    name: 'Nudge',
    mode: 'additive',
    weight: 1,
    tracks: [{ nodeId: 'nested', keys: [key(0, -6, 0.25), key(24, -6, 0.25)] }],
  }
  const clip: AnimationClip = {
    id: 'clip-main',
    name: 'Main',
    endFrame: 24,
    loop: false,
    tracks: [{ nodeId: 'probe', keys: [key(0, -6), key(24, 6)] }],
    layers: [layer],
    instances: [{ id: 'inst-source', sourceClipId: source.id, startFrame: 0 }],
  }
  const document = createProject({
    parts: [target, probe, nested],
    clips: [source, clip],
    bezierRoutes: [route],
    pathConstraints: [constraint],
  })
  return { document, clip }
}

it('composes v45 constraints, nested instances and layers in worker/main auto-pairs, leaving legacy control unchanged', async () => {
  vi.stubGlobal('Worker', MockWorker)
  const { document, clip } = composedReviewFixture()
  const spec = { clipId: clip.id, partIds: ['target', 'probe', 'nested'], start: 0, end: 24, step: 3, maxPairs: 64 }
  const packed = packAutomaticMotionReviewDocument(document, spec)
  expect(packed.pathConstraints).toEqual(document.pathConstraints)
  expect(packed.bezierRoutes).toEqual(document.bezierRoutes)
  expect(packed.clips).toEqual(document.clips)

  const composed = reviewMotion(packed, spec)
  const explicitComposed = reviewMotion(packed, spec, undefined, {
    pathConstraints: document.pathConstraints,
    routes: document.bezierRoutes,
  })
  expect(composed).toEqual(explicitComposed)
  expect(composed).toEqual(reviewMotion(document, spec))
  expect(composed.pairs.map((pair) => [...pair.partIds])).toEqual([['nested', 'target']])
  expect(composed.pairs[0].confirmedFrames.length).toBeGreaterThan(0)

  // Composed poses are the ones clipPoseOverrides reports: lifted probe, nudge layer.
  const atMid = clipPoseOverrides(document, clip, 12)
  expect(atMid.get('probe')!.position.y).toBeCloseTo(5, 8)
  const atEnd = clipPoseOverrides(document, clip, 24)
  expect(atEnd.get('nested')!.position.x).toBeCloseTo(0, 8)
  expect(atEnd.get('nested')!.position.y).toBeCloseTo(0.25, 8)

  // Legacy/uncomposed control is unchanged: base probe crosses target,
  // nested + layer stages are absent.
  const legacy = reviewMotion(packed, spec, undefined, {
    pathConstraints: [],
    disableNestedClips: true,
    disableAnimationLayers: true,
  })
  const legacyKeys = legacy.pairs.map((pair) => pair.partIds.join('+'))
  expect(legacyKeys).toContain('probe+target')
  expect(legacyKeys).not.toContain('nested+target')
  expect(legacy.pairs.find((pair) => pair.partIds.join('+') === 'probe+target')!.confirmedFrames).toContain(12)

  // Main motion-analysis auto-pairs use the same composed reviewMotion.
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  const main = api.inspectDetails({ kind: 'motion-analysis', clipId: clip.id, autoPairs: true,
    targetIds: spec.partIds, frameRange: { start: spec.start, end: spec.end, step: spec.step } })
  if (main.kind !== 'motion-analysis') throw Error()
  expect(main.automatic!.partial).toBe(false)
  const stripPresentation = ({ preview, sheet, ...p }: (typeof composed.pairs)[number]) => p
  expect(main.automatic!.pairs.map(stripPresentation)).toEqual(composed.pairs.map(stripPresentation))

  // Worker auto-pairs compose on the packed document too.
  const workerPending = runMotionReview(document, spec)
  const worker = MockWorker.latest!
  const posted = worker.postMessage.mock.calls[0][0]
  expect(posted.document.pathConstraints).toEqual(document.pathConstraints)
  worker.reply({ requestId: posted.requestId, result: reviewMotion(posted.document, posted.spec) })
  await expect(workerPending).resolves.toEqual(composed)
})
