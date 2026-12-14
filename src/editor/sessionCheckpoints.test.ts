import { describe, expect, it } from 'vitest'
import { createSampleDocument } from './document.fixtures'
import { ProjectLifecycle } from './projectLifecycle'
import {
  EditorSession,
  MAX_SESSION_CHECKPOINTS,
  SessionCheckpointError,
  createNewSessionDocument,
  type SessionCheckpointErrorCode,
} from './session'
import type { ProjectDocument } from './document'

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

function paintPixel(
  document: ProjectDocument,
  textureId: string,
  offset: number,
  rgba: readonly [number, number, number, number],
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) => {
      if (texture.id !== textureId) {
        return texture
      }
      const pixels = texture.pixels.slice()
      pixels.set(rgba, offset)
      return { ...texture, pixels }
    }),
  }
}

function addLinkAndCamera(document: ProjectDocument): ProjectDocument {
  return {
    ...document,
    instanceLinks: [
      {
        sourceGroupId: 'group-building',
        copyRootId: 'group-building-copy',
        signature: 'signature-before-detail',
        nodeIds: { 'part-wall': 'part-wall-copy' },
        faceIds: { 'face-wall-front': 'face-wall-front-copy' },
      },
    ],
    cameras: [
      {
        id: 'camera-detail',
        name: 'Detail',
        position: { x: 2, y: 3, z: 4 },
        target: { x: 0, y: 1, z: 0 },
        fovDegrees: 45,
      },
    ],
  }
}

function addEmptyClip(document: ProjectDocument): ProjectDocument {
  return {
    ...document,
    clips: [
      {
        id: 'clip-detail',
        name: 'Detail pass',
        endFrame: 12,
        loop: false,
        tracks: [],
      },
    ],
  }
}

function expectCheckpointError(
  action: () => unknown,
  code: SessionCheckpointErrorCode,
): void {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(SessionCheckpointError)
    expect((error as SessionCheckpointError).code).toBe(code)
    return
  }
  throw new Error(`expected checkpoint error ${code}`)
}

describe('EditorSession named checkpoints', () => {
  it('captures before detailing and restores paint, links, cameras and clips as one undoable edit', () => {
    const session = new EditorSession(createSampleDocument())
    const lifecycle = new ProjectLifecycle(session)
    const baseline = session.committedDocument

    const checkpoint = session.createCheckpoint('Ring before detail')
    expect(checkpoint).toMatchObject({
      name: 'Ring before detail',
      generation: session.generation,
      revision: session.revision,
    })
    expect(lifecycle.isDirty).toBe(false)

    expect(
      session.apply((document) =>
        translatePartX(document, 'part-sign', 0.75),
      ),
    ).toBe(true)
    expect(
      session.apply((document) =>
        paintPixel(document, 'texture-sign', 0, [9, 8, 7, 255]),
      ),
    ).toBe(true)
    expect(session.apply(addLinkAndCamera)).toBe(true)
    expect(session.apply(addEmptyClip)).toBe(true)
    expect(lifecycle.isDirty).toBe(true)
    expect(session.document).not.toBe(baseline)

    const restored = session.restoreCheckpoint(checkpoint.id, session.revision)
    expect(restored.applied).toBe(true)
    expect(restored.checkpoint).toEqual(checkpoint)
    expect(session.committedDocument).toBe(baseline)
    expect(session.document.clips).toEqual([])
    expect(session.document.cameras).toBeUndefined()
    expect(session.document.instanceLinks).toBeUndefined()
    expect(Array.from(session.document.textures[0].pixels)).toEqual(
      Array.from(baseline.textures[0].pixels),
    )
    // The real save baseline is authoritative: restoring the exact initial
    // snapshot of a never-saved project is clean again.
    expect(lifecycle.isDirty).toBe(false)

    expect(session.undo()).toBe(true)
    expect(session.document).not.toBe(baseline)
    expect(session.document.clips.map((clip) => clip.id)).toEqual([
      'clip-detail',
    ])
    expect(session.document.cameras?.map((camera) => camera.id)).toEqual([
      'camera-detail',
    ])
    expect(session.document.instanceLinks?.[0]?.copyRootId).toBe(
      'group-building-copy',
    )
    expect(lifecycle.isDirty).toBe(true)
    expect(session.canRedo).toBe(true)
    expect(session.redo()).toBe(true)
    expect(session.committedDocument).toBe(baseline)
    expect(lifecycle.isDirty).toBe(false)
    // Checkpoint retention is independent of document Undo/Redo history.
    expect(session.listCheckpoints()).toEqual([checkpoint])
  })

  it('keeps checkpoints through ordinary undo and redo', () => {
    const session = new EditorSession(createSampleDocument())
    const checkpoint = session.createCheckpoint('Kept')
    session.apply((document) => translatePartX(document, 'part-sign', 1))

    expect(session.undo()).toBe(true)
    expect(session.listCheckpoints()).toEqual([checkpoint])
    expect(session.redo()).toBe(true)
    expect(session.listCheckpoints()).toEqual([checkpoint])
  })

  it('reports duplicate names and trims the stored name', () => {
    const session = new EditorSession(createSampleDocument())
    const created = session.createCheckpoint('  Ring  ')
    expect(created.name).toBe('Ring')
    expectCheckpointError(
      () => session.createCheckpoint('Ring'),
      'duplicate-name',
    )
    expectCheckpointError(
      () => session.createCheckpoint('   '),
      'invalid-name',
    )
    expectCheckpointError(
      () => session.createCheckpoint('x'.repeat(121)),
      'invalid-name',
    )
    expect(session.listCheckpoints()).toEqual([created])
  })

  it('reports capacity explicitly and accepts a create after removal', () => {
    const session = new EditorSession(createSampleDocument())
    for (let index = 0; index < MAX_SESSION_CHECKPOINTS; index += 1) {
      session.createCheckpoint(`stage-${index}`)
    }
    expect(session.checkpointCount).toBe(MAX_SESSION_CHECKPOINTS)
    expect(session.checkpointCapacity).toBe(MAX_SESSION_CHECKPOINTS)
    expectCheckpointError(
      () => session.createCheckpoint('overflow'),
      'capacity',
    )

    const first = session.listCheckpoints()[0]
    session.removeCheckpoint(first.id)
    expect(session.checkpointCount).toBe(MAX_SESSION_CHECKPOINTS - 1)
    expect(session.createCheckpoint('overflow').name).toBe('overflow')
  })

  it('reports busy while a gesture is active but keeps listing read-only', () => {
    const session = new EditorSession(createSampleDocument())
    const checkpoint = session.createCheckpoint('before gesture')
    session.begin()
    session.preview((document) =>
      translatePartX(document, 'part-sign', 0.5),
    )

    expect(session.listCheckpoints()).toEqual([checkpoint])
    expectCheckpointError(
      () => session.createCheckpoint('during gesture'),
      'busy',
    )
    expectCheckpointError(
      () => session.restoreCheckpoint(checkpoint.id, session.revision),
      'busy',
    )
    session.cancel()
  })

  it('pins restore to the current revision and rejects repeated restores', () => {
    const session = new EditorSession(createSampleDocument())
    const checkpoint = session.createCheckpoint('pinned')
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const revision = session.revision
    session.restoreCheckpoint(checkpoint.id, revision)
    expectCheckpointError(
      () => session.restoreCheckpoint(checkpoint.id, revision),
      'stale-revision',
    )
  })

  it('reports stale ids after project replacement and keeps the new ring empty', () => {
    const session = new EditorSession(createSampleDocument())
    const checkpoint = session.createCheckpoint('old project')
    session.replaceDocument(createNewSessionDocument())

    expect(session.listCheckpoints()).toEqual([])
    expect(session.checkpointCount).toBe(0)
    expectCheckpointError(
      () => session.restoreCheckpoint(checkpoint.id, session.revision),
      'stale-checkpoint',
    )
    expectCheckpointError(
      () => session.removeCheckpoint(checkpoint.id),
      'stale-checkpoint',
    )
  })

  it('reports unknown ids and repeated removal explicitly', () => {
    const session = new EditorSession(createSampleDocument())
    // Same-generation shaped id that was never issued.
    expectCheckpointError(
      () => session.removeCheckpoint('checkpoint-g0-nope'),
      'unknown-checkpoint',
    )
    const checkpoint = session.createCheckpoint('remove me')
    expect(session.removeCheckpoint(checkpoint.id)).toEqual(checkpoint)
    expectCheckpointError(
      () => session.removeCheckpoint(checkpoint.id),
      'unknown-checkpoint',
    )
  })
})
