import { describe, expect, it, vi } from 'vitest'
import { createPart, createProject, type ProjectDocument } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { createClip, setKey } from '../editor/animationEdits'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import type { EditBatchChunk } from './editDsl'

const q = { x: 0, y: 0, z: 0, w: 1 }
const part = (id: string) => createPart({ id, name: id, mesh: createBoxMesh({ idPrefix: id }) })
function setup(): { api: LiveEditorApi; session: EditorSession } {
  let doc: ProjectDocument = createProject({ id: 'repeat-tx', name: 'Repeat transaction', parts: [part('a'), part('b')] })
  doc = createClip(doc, { id: 'source', name: 'Source', endFrame: 24, loop: true })
  for (const [id, x] of [['a', 0], ['b', 2]] as const) {
    doc = setKey(doc, 'source', id, { frame: 0, position: { x, y: 0, z: 0 }, rotation: q })
    doc = setKey(doc, 'source', id, { frame: 24, position: { x, y: 0, z: 0 }, rotation: q })
  }
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session, getSelection: vi.fn(() => ({ partIds: [], groupIds: [], faceIds: [] })) })
  return { api, session }
}
const repeat = (nodeIds: string[]) => ({ type: 'repeat-node-tracks' as const, sourceClipId: 'source', clipId: 'target', cycles: 2, nodeIds })
const tx = (revision: number, chunks: EditBatchChunk[]) => ({ dslVersion: 1 as const, baseRevision: revision, chunks })

describe('repeat tracks in multi-chunk native transactions', () => {
  it('appends disjoint partitions, commits once, and leaves the source unchanged', () => {
    const { api, session } = setup()
    const source = session.document.clips[0]
    const beforeRevision = session.revision
    const result = api.execute(tx(beforeRevision, [
      { commands: [{ type: 'create-clip', clipId: 'target', name: 'Target', endFrame: 48, loop: true }, repeat(['a'])] },
      { commands: [repeat(['b']), { type: 'set-key', clipId: 'target', nodeId: 'a', frame: 12, position: { x: 4, y: 0, z: 0 }, rotation: q }] },
    ]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(beforeRevision + 1)
    expect(session.document.clips[0]).toBe(source)
    expect(session.document.clips[1].tracks.map(track => track.nodeId)).toEqual(['a', 'b'])
    expect(session.document.clips[1].tracks[0].keys).toHaveLength(4)
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(expect.objectContaining({ clips: [source] }))
    expect(session.redo()).toBe(true)
    expect(session.document.clips[1].tracks).toHaveLength(2)
  })

  it('rejects repeated ids and a late chunk atomically', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const existingTarget = createClip(session.document, { id: 'target', name: 'Existing empty', endFrame: 48, loop: true })
    const existingSession = new EditorSession(existingTarget)
    const existingApi = createLiveEditorApi({ session: existingSession, getSelection: vi.fn(() => ({ partIds: [], groupIds: [], faceIds: [] })) })
    const occupied = existingApi.execute(tx(existingSession.revision, [{ commands: [repeat(['a'])] }]))
    expect(occupied.ok).toBe(false)
    expect(existingSession.document).toBe(existingTarget)
    const duplicate = api.execute(tx(revision, [
      { commands: [{ type: 'create-clip', clipId: 'target', name: 'Target', endFrame: 48, loop: true }, repeat(['a'])] },
      { commands: [repeat(['a'])] },
    ]))
    expect(duplicate.ok).toBe(false)
    expect(session.document).toBe(before)
    const lateFailure = api.execute(tx(revision, [
      { commands: [{ type: 'create-clip', clipId: 'target', name: 'Target', endFrame: 48, loop: true }, repeat(['a'])] },
      { commands: [{ type: 'set-key', clipId: 'target', nodeId: 'missing', frame: 1, position: { x: 0, y: 0, z: 0 }, rotation: q }] },
    ]))
    expect(lateFailure.ok).toBe(false)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(revision)
    const stale = api.execute(tx(revision + 1, [{ commands: [{ type: 'create-clip', clipId: 'stale-target', name: 'Stale', endFrame: 48, loop: true }, repeat(['a'])] }]))
    expect(stale.ok).toBe(false)
    expect(stale.ok ? '' : stale.code).toBe('stale-revision')
    expect(session.document).toBe(before)
  })

  it('preflights aggregate repeated and explicit key budget before changing the document', () => {
    const base = createProject({ id: 'repeat-budget', name: 'Repeat budget', parts: Array.from({ length: 9 }, (_, i) => part(`n${i}`)) })
    const keys = Array.from({ length: 1001 }, (_, frame) => ({ frame, position: { x: 0, y: 0, z: 0 }, rotation: q }))
    const doc: ProjectDocument = { ...base, clips: [{ id: 'source', name: 'Source', endFrame: 1000, loop: true, tracks: Array.from({ length: 9 }, (_, i) => ({ nodeId: `n${i}`, keys })) }] }
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session, getSelection: vi.fn(() => ({ partIds: [], groupIds: [], faceIds: [] })) })
    const before = session.document
    const result = api.execute(tx(session.revision, [
      { commands: [{ type: 'create-clip', clipId: 'target', name: 'Target', endFrame: 2000, loop: true }, repeat(['n0', 'n1', 'n2'])] },
      { commands: [repeat(['n3', 'n4', 'n5']), repeat(['n6', 'n7', 'n8'])] },
    ]))
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.issues[0]?.message).toContain('16384')
    expect(session.document).toBe(before)
  })
})
