import { describe, expect, it } from 'vitest'
import { createSampleDocument } from '../editor/document.fixtures'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import {
  EditorSession,
  MAX_SESSION_CHECKPOINTS,
  createNewSessionDocument,
} from '../editor/session'
import type { ProjectDocument } from '../editor/document'
import { createLiveEditorApi } from './liveEditorApi'

function translatePartX(
  document: ProjectDocument,
  partId: string,
  delta: number,
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? {
            ...part,
            position: { ...part.position, x: part.position.x + delta },
          }
        : part,
    ),
  }
}

describe('live editor checkpoint API', () => {
  it('creates, lists, restores and removes checkpoints with explicit capacity', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const baseline = session.committedDocument

    const created = api.createCheckpoint({ name: '  Ring before detail  ' })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.checkpoint.name).toBe('Ring before detail')
    expect(created.capacity).toEqual({ used: 1, max: MAX_SESSION_CHECKPOINTS })

    expect(api.listCheckpoints()).toMatchObject({
      ok: true,
      revision: session.revision,
      checkpoints: [created.checkpoint],
      capacity: { used: 1, max: MAX_SESSION_CHECKPOINTS },
    })

    session.apply((document) => translatePartX(document, 'part-sign', 2))
    const restoreRevision = session.revision
    const restored = api.restoreCheckpoint({
      checkpointId: created.checkpoint.id,
      baseRevision: restoreRevision,
    })
    expect(restored).toMatchObject({
      ok: true,
      applied: true,
      checkpoint: created.checkpoint,
      capacity: { used: 1, max: MAX_SESSION_CHECKPOINTS },
    })
    expect(session.committedDocument).toBe(baseline)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.committedDocument).not.toBe(baseline)

    // Repeating the same pinned restore is stale, not a second commit.
    expect(
      api.restoreCheckpoint({
        checkpointId: created.checkpoint.id,
        baseRevision: restoreRevision,
      }),
    ).toMatchObject({ ok: false, code: 'stale-revision' })

    expect(api.removeCheckpoint({ checkpointId: created.checkpoint.id })).toMatchObject({
      ok: true,
      checkpoint: created.checkpoint,
      capacity: { used: 0, max: MAX_SESSION_CHECKPOINTS },
    })
    expect(api.removeCheckpoint({ checkpointId: created.checkpoint.id })).toMatchObject({
      ok: false,
      code: 'unknown-checkpoint',
    })
  })

  it('reports duplicate names, malformed requests and capacity explicitly', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    expect(api.createCheckpoint({ name: 'stage' }).ok).toBe(true)
    expect(api.createCheckpoint({ name: 'stage' })).toMatchObject({
      ok: false,
      code: 'duplicate-name',
    })
    expect(api.createCheckpoint({ name: '   ' })).toMatchObject({
      ok: false,
      code: 'invalid-name',
    })
    expect(api.createCheckpoint({ name: 'stage', extra: true })).toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
    expect(api.restoreCheckpoint({ checkpointId: 'x', baseRevision: -1 })).toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })

    for (let index = 1; index < MAX_SESSION_CHECKPOINTS; index += 1) {
      expect(api.createCheckpoint({ name: `stage-${index}` }).ok).toBe(true)
    }
    expect(api.createCheckpoint({ name: 'overflow' })).toMatchObject({
      ok: false,
      code: 'capacity',
      capacity: { used: MAX_SESSION_CHECKPOINTS, max: MAX_SESSION_CHECKPOINTS },
    })
  })

  it('reports busy during a gesture and stale ids after replacement', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const checkpoint = api.createCheckpoint({ name: 'old' })
    expect(checkpoint.ok).toBe(true)

    session.begin()
    expect(api.createCheckpoint({ name: 'during' })).toMatchObject({
      ok: false,
      code: 'busy',
    })
    session.cancel()

    session.replaceDocument(createNewSessionDocument())
    expect(api.listCheckpoints()).toMatchObject({
      ok: true,
      checkpoints: [],
      capacity: { used: 0, max: MAX_SESSION_CHECKPOINTS },
    })
    if (!checkpoint.ok) return
    expect(
      api.restoreCheckpoint({
        checkpointId: checkpoint.checkpoint.id,
        baseRevision: session.revision,
      }),
    ).toMatchObject({ ok: false, code: 'stale-checkpoint' })
  })

  it('keeps the never-saved save baseline authoritative across restore and undo', () => {
    const session = new EditorSession(createSampleDocument())
    const lifecycle = new ProjectLifecycle(session)
    const api = createLiveEditorApi({ session })
    const checkpoint = api.createCheckpoint({ name: 'clean' })
    if (!checkpoint.ok) throw new Error('checkpoint creation failed')

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(lifecycle.isDirty).toBe(true)

    expect(
      api.restoreCheckpoint({
        checkpointId: checkpoint.checkpoint.id,
        baseRevision: session.revision,
      }).ok,
    ).toBe(true)
    expect(lifecycle.isDirty).toBe(false)

    expect(session.undo()).toBe(true)
    expect(lifecycle.isDirty).toBe(true)
  })
})
