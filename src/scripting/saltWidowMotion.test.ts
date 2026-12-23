import { expect, it } from 'vitest'
import profile from '../../docs/planning/2026-12-21-salt-widow/research/timing-profile.json'
import { createGroup, createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import { resolveCameraTracks, resolveClipTracks, sampleCameraTrack, sampleClipPose } from '../editor/animationPose'
import { createLiveEditorApi } from './liveEditorApi'

const rotation = { x: 0, y: 0, z: 0, w: 1 }
function pose(index: number, frame: number) {
  return { frame, rotation, position: { x: index, y: (frame % 120) / 120, z: 0 } }
}

const tracks = profile.tracks.map(({ index, sourceFrames }) => ({
  nodeId: 'node-' + index, keys: sourceFrames.map(frame => pose(index, frame)),
}))
const source = { id: 'short', name: 'Short', endFrame: 120, loop: true, tracks }
const target = { id: 'long', name: 'Long', endFrame: 480, loop: true }
const baseline = profile.tracks.map(({ index, explicitTargetFrames, sourceFrames }) => {
  const frames = explicitTargetFrames ?? [
    ...[0, 120, 240, 360].flatMap(start => sourceFrames.filter(f => f < 120).map(f => start + f)), 480,
  ]
  return { nodeId: tracks[index].nodeId, keys: frames.map(frame => pose(index, frame)) }
})
const create = { type: 'create-clip', clipId: target.id, name: target.name, endFrame: 480, loop: true }
const commands = [
  create,
  ...profile.partitions.map((_, i) => ({
    type: 'repeat-node-tracks', sourceClipId: 'short', clipId: 'long', cycles: 4,
    nodeIds: profile.tracks.filter(t => t.repeatPartition === i).map(t => tracks[t.index].nodeId),
  })),
  ...profile.tracks.flatMap(t => (t.explicitTargetFrames ?? []).map(frame => ({
    type: 'set-key', clipId: 'long', nodeId: tracks[t.index].nodeId, ...pose(t.index, frame),
  }))),
]
function transaction(baseRevision: number, edits: unknown[]) {
  return { dslVersion: 1, baseRevision, chunks: Array.from({ length: Math.ceil(edits.length / 64) },
    (_, i) => ({ commands: edits.slice(i * 64, i * 64 + 64) })) }
}

it('bakes four cycles and staggered events in one revision with independent camera motion', () => {
  const document = createProject({
    id: 'storm', name: 'Storm', clips: [source],
    groups: tracks.map(({ nodeId }) => createGroup({ id: nodeId, name: nodeId })),
    cameras: [{ id: 'gull', name: 'Gull', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 0, z: 0 } }],
  })
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  expect(tracks.flatMap(t => t.keys)).toHaveLength(3437)
  expect(commands).toHaveLength(222)
  const request = transaction(0, commands)
  const original = JSON.stringify(session.document)
  expect(api.inspectDetails({ kind: 'edit-batch-preflight', baseRevision: 0, chunks: request.chunks }))
    .toMatchObject({ ok: true, repeat: { generatedKeyCount: 13002, selectedTrackCount: 114, omitted: { model: 15 } } })
  expect(session.revision).toBe(0)
  const start = performance.now()
  const result = api.execute(request)
  const elapsed = performance.now() - start
  if (!result.ok) throw new Error(JSON.stringify(result).slice(0, 600))
  expect(result.revision).toBe(1)
  const baked = session.document.clips[1]
  expect(baked.tracks.flatMap(t => t.keys)).toHaveLength(13219)
  expect(session.document.clips[0]).toEqual(source)
  expect(baked.cameraTracks).toBeUndefined()
  const actual = resolveClipTracks(session.document, baked)
  const expected = resolveClipTracks(session.document, { ...target, tracks: baseline })
  const samples = [...Array.from({ length: 481 }, (_, i) => i), 119.5,120.5,239.5,240.5,359.5,360.5]
  for (const frame of samples) {
    const values = sampleClipPose(actual, frame)
    for (const [id, value] of sampleClipPose(expected, frame)) {
      if (JSON.stringify(values.get(id)) !== JSON.stringify(value)) throw new Error('pose mismatch ' + id + ' at ' + frame)
    }
  }
  expect(session.undo()).toBe(true)
  expect(JSON.stringify(session.document) === original).toBe(true)
  expect(session.redo()).toBe(true)
  const camera = Array.from({ length: 161 }, (_, i) => ({
    type: 'set-camera-key', clipId: 'long', cameraId: 'gull', frame: i * 3,
    eye: { x: i / 10, y: 1, z: 5 }, rotation, focus: 5, fovDegrees: 50,
  }))
  const attached = api.execute(transaction(session.revision, camera))
  if (!attached.ok) throw new Error(JSON.stringify(attached).slice(0, 500))
  const [lane] = resolveCameraTracks(session.document, session.document.clips[1])
  expect(lane.keys).toHaveLength(161)
  for (let frame = 0; frame < 480; frame++) sampleCameraTrack(lane, 'gull', frame)
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  // Approximate a linked representation with a stored source id, selections
  // and event tracks. This is a storage comparison, not a second player.
  const linked = { ...target, repeats: commands.slice(1, 5), tracks: baseline.filter(
    (_, i) => profile.tracks[i].explicitTargetFrames !== undefined,
  ) }
  const encoded = JSON.stringify(baked)
  const reopenStart = performance.now()
  const reopened = resolveClipTracks(document, JSON.parse(encoded))
  const reopenMs = performance.now() - reopenStart
  const sampleStart = performance.now()
  for (let i = 0; i < 480; i++) sampleClipPose(reopened, i)
  const sampleMs = performance.now() - sampleStart
  console.info('generated motion metrics', {
    elapsed, commands: bytes(commands), request: bytes(request), clip: bytes(baked),
    linkedEstimate: bytes(linked), reopenMs, sampleMs,
  })
}, 30000)

it('pages effective closure without returning transforms and rejects stale continuations', () => {
  const doc = createProject({
    id: 'inventory', name: 'Inventory', clips: [source],
    groups: tracks.map(({ nodeId }) => createGroup({ id: nodeId, name: nodeId })),
  })
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session })
  const query = { kind: 'clip-track-summary', clipId: 'short' }
  let cursor: { revision: number; offset: number } | undefined
  const ids: string[] = []
  do {
    const page = api.inspectDetails({ ...query, ...(cursor ? { cursor } : {}) })
    if (page.kind !== 'clip-track-summary') throw new Error('missing track inventory')
    expect(page.lanes.model).toBe(129)
    expect(page.items.length).toBeLessThanOrEqual(64)
    expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThanOrEqual(4000)
    expect(JSON.stringify(page)).not.toMatch(/position|rotation|"keys"/)
    ids.push(...page.items.map(row => row.nodeId))
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  expect(ids).toEqual(tracks.map(t => t.nodeId))
  expect(() => api.inspectDetails({ ...query, cursor: { revision: 1, offset: 1 } })).toThrow(/revision/)
  expect(session.revision).toBe(0)
})
