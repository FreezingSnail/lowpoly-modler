import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import type { PoseKey } from './animationTypes'
import {
  closeLoop,
  closeLoopEdit,
  createClip,
  createClipEdit,
  deleteClip,
  deleteClipEdit,
  deleteKey,
  deleteKeyEdit,
  moveKey,
  moveKeyEdit,
  renameClip,
  renameClipEdit,
  setClipLength,
  setClipLengthEdit,
  setClipLoop,
  setClipLoopEdit,
  setKey,
  setKeyEdit,
  toggleClipLoop,
  toggleClipLoopEdit,
} from './animationEdits'
import { deleteNode, deleteNodeEdit, renameNodeEdit } from './partEdits'
import { duplicatePart } from './copyPart'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function key(
  frame: number,
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): PoseKey {
  return {
    frame,
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  }
}

function makeDocument(): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const child = createGroup({
    id: 'group-child',
    name: 'Child',
    parentGroupId: root.id,
  })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: child.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const survivor = createPart({ id: 'part-survivor', name: 'Survivor' })

  return createProject({
    groups: [root, child],
    parts: [door, survivor],
  })
}

function withClip(document: ProjectDocument = makeDocument()): ProjectDocument {
  return createClip(document, { id: 'clip-open', name: 'Open', endFrame: 24 })
}

function frames(document: ProjectDocument, nodeId = 'part-door'): number[] {
  const track = document.clips[0].tracks.find(
    (candidate) => candidate.nodeId === nodeId,
  )
  return track === undefined ? [] : track.keys.map((stored) => stored.frame)
}

function trackCount(document: ProjectDocument): number {
  return document.clips[0].tracks.length
}

describe('clip edits', () => {
  it('creates a one-second clip by default without mutating the input', () => {
    const document = makeDocument()
    const next = createClip(document, { id: 'clip-open', name: 'Open' })

    expect(next).not.toBe(document)
    expect(document.clips).toEqual([])
    expect(next.clips).toEqual([
      {
        id: 'clip-open',
        name: 'Open',
        endFrame: 24,
        loop: false,
        tracks: [],
      },
    ])
  })

  it('rejects duplicate ids, blank names and invalid lengths', () => {
    const document = withClip()

    expect(() =>
      createClip(document, { id: 'clip-open', name: 'Another' }),
    ).toThrow('already exists')
    expect(() =>
      createClip(document, { id: 'clip-two', name: '  ' }),
    ).toThrow('non-empty')
    expect(() =>
      createClip(document, { id: 'clip-two', name: 'Two', endFrame: 0 }),
    ).toThrow('positive integer')
  })

  it('renames and deletes clips as single undo steps and keeps tracks on rename', () => {
    const session = new EditorSession(makeDocument())
    expect(
      session.apply(createClipEdit({ id: 'clip-open', name: 'Open' })),
    ).toBe(true)
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(12, { x: 2, y: 0, z: 0 })),
      ),
    ).toBe(true)

    const track = session.document.clips[0].tracks[0]
    expect(session.apply(renameClipEdit('clip-open', 'Door swing'))).toBe(true)
    expect(session.document.clips[0].name).toBe('Door swing')
    expect(session.document.clips[0].tracks[0]).toBe(track)

    expect(session.apply(deleteClipEdit('clip-open'))).toBe(true)
    expect(session.document.clips).toEqual([])
    expect(() =>
      session.apply(deleteClipEdit('clip-open')),
    ).toThrow('Cannot find')

    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].tracks[0]).toBe(track)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].name).toBe('Open')
  })

  it('retains tracks when the keyed node is renamed', () => {
    const session = new EditorSession(withClip())
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(0, { x: 1, y: 0, z: 0 })),
      ),
    ).toBe(true)
    const track = session.document.clips[0].tracks[0]

    expect(session.apply(renameNodeEdit('part-door', 'Front door'))).toBe(true)
    expect(session.document.clips[0].tracks[0]).toBe(track)
    expect(session.document.clips[0].tracks[0].nodeId).toBe('part-door')

    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].tracks[0]).toBe(track)
  })

  it('grows a clip freely and refuses to shrink past an authored key', () => {
    const session = new EditorSession(withClip())
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(20, { x: 2, y: 0, z: 0 })),
      ),
    ).toBe(true)

    const revision = session.revision
    expect(() =>
      session.apply(setClipLengthEdit('clip-open', 16)),
    ).toThrow('Cannot shorten')
    expect(session.revision).toBe(revision)
    expect(session.document.clips[0].endFrame).toBe(24)
    expect(frames(session.document)).toEqual([20])

    expect(session.apply(setClipLengthEdit('clip-open', 48))).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(48)
    expect(() =>
      session.apply(setClipLengthEdit('clip-open', 0)),
    ).toThrow('positive integer')
  })

  it('stores the loop preference and toggles it', () => {
    const session = new EditorSession(withClip())

    expect(session.apply(toggleClipLoopEdit('clip-open'))).toBe(true)
    expect(session.document.clips[0].loop).toBe(true)
    expect(session.apply(setClipLoopEdit('clip-open', false))).toBe(true)
    expect(session.document.clips[0].loop).toBe(false)

    const toggled = toggleClipLoop(withClip(), 'clip-open')
    expect(toggled.clips[0].loop).toBe(true)
    expect(setClipLoop(toggled, 'clip-open', false).clips[0].loop).toBe(false)
  })

  it('throws for unknown clips instead of leaving a dangling reference', () => {
    const document = withClip()

    expect(() => renameClip(document, 'clip-missing', 'Name')).toThrow(
      'Cannot find',
    )
    expect(() => deleteClip(document, 'clip-missing')).toThrow('Cannot find')
    expect(() => setClipLength(document, 'clip-missing', 24)).toThrow(
      'Cannot find',
    )
    expect(() => setClipLoop(document, 'clip-missing', true)).toThrow(
      'Cannot find',
    )
  })
})

describe('key edits', () => {
  it('captures position and rotation and keeps frames sorted and unique', () => {
    let document = withClip()
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(24, { x: 3, y: 0, z: 0 }, rotationY(90)),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, { x: 0, y: 0, z: 0 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 1, y: 0, z: 0 }),
    )

    expect(frames(document)).toEqual([0, 12, 24])
    expect(trackCount(document)).toBe(1)

    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 9, y: 1, z: 2 }, rotationY(180)),
    )

    expect(frames(document)).toEqual([0, 12, 24])
    const replaced = document.clips[0].tracks[0].keys[1]
    expect(replaced.frame).toBe(12)
    expect(replaced.position).toEqual({ x: 9, y: 1, z: 2 })
    expect(replaced.rotation.y).toBeCloseTo(1, 10)
    expect(replaced.rotation.w).toBeCloseTo(0, 10)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('stores an optional finite key scale and rejects a non-finite one', () => {
    const document = withClip()
    const stored = setKey(document, 'clip-open', 'part-door', {
      ...key(0, { x: 0, y: 0, z: 0 }),
      scale: { x: 2, y: 3, z: 0.5 },
    })
    expect(stored.clips[0].tracks[0].keys[0].scale).toEqual({
      x: 2,
      y: 3,
      z: 0.5,
    })
    expect(validateProjectDocument(stored)).toEqual([])

    expect(() =>
      setKey(document, 'clip-open', 'part-door', {
        ...key(0),
        scale: { x: 1, y: Number.NaN, z: 1 },
      }),
    ).toThrow('key scale.y must be a finite number')
  })

  it('normalizes equivalent quaternion signs and rejects out-of-range frames', () => {
    const document = withClip()
    const normalized = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, undefined, { x: 0, y: 0, z: 0, w: 2 }),
    )
    expect(normalized.clips[0].tracks[0].keys[0].rotation).toEqual(IDENTITY)
    expect(validateProjectDocument(normalized)).toEqual([])

    expect(() =>
      setKey(document, 'clip-open', 'part-door', key(25)),
    ).toThrow('ends at 24')
    expect(() =>
      setKey(document, 'clip-open', 'part-missing', key(0)),
    ).toThrow('unknown node')
    expect(() =>
      setKey(document, 'clip-missing', 'part-door', key(0)),
    ).toThrow('Cannot find')
  })

  it('treats rewriting the same pose with a negated quaternion as a no-op', () => {
    const session = new EditorSession(withClip())
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(0, { x: 1, y: 0, z: 0 })),
      ),
    ).toBe(true)
    const revision = session.revision

    // Same orientation, opposite quaternion sign: no new history entry.
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', {
          frame: 0,
          position: { x: 1, y: 0, z: 0 },
          rotation: { x: -0, y: -0, z: -0, w: -1 },
        }),
      ),
    ).toBe(false)
    expect(session.revision).toBe(revision)
    expect(session.document.clips[0].tracks[0].keys[0].rotation).toEqual(
      IDENTITY,
    )
  })

  it('moves keys and rejects a move onto an occupied frame', () => {
    let document = withClip()
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, { x: 0, y: 0, z: 0 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 2, y: 0, z: 0 }),
    )

    const moved = moveKey(document, 'clip-open', 'part-door', 12, 24)
    expect(frames(moved)).toEqual([0, 24])
    expect(moved.clips[0].tracks[0].keys[1].position).toEqual({
      x: 2,
      y: 0,
      z: 0,
    })

    expect(() => moveKey(moved, 'clip-open', 'part-door', 24, 0)).toThrow(
      'already has a key',
    )
    expect(() => moveKey(moved, 'clip-open', 'part-door', 5, 12)).toThrow(
      'Cannot find a key',
    )
    expect(moveKey(moved, 'clip-open', 'part-door', 0, 0)).toBe(moved)
    expect(() => moveKey(moved, 'clip-open', 'part-door', 0, 25)).toThrow(
      'ends at 24',
    )
  })

  it('deletes keys, removes an empty track, and keeps the clip', () => {
    let document = withClip()
    document = setKey(document, 'clip-open', 'part-door', key(0))
    document = setKey(document, 'clip-open', 'part-door', key(12))

    const oneLeft = deleteKey(document, 'clip-open', 'part-door', 12)
    expect(frames(oneLeft)).toEqual([0])
    expect(trackCount(oneLeft)).toBe(1)

    const empty = deleteKey(oneLeft, 'clip-open', 'part-door', 0)
    expect(trackCount(empty)).toBe(0)
    expect(empty.clips).toHaveLength(1)

    expect(() =>
      deleteKey(empty, 'clip-open', 'part-door', 0),
    ).toThrow('Cannot find a key track')
  })

  it('applies key edits through the session as one undo step each', () => {
    const session = new EditorSession(withClip())

    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(0, { x: 0, y: 0, z: 0 })),
      ),
    ).toBe(true)
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(0, { x: 4, y: 0, z: 0 })),
      ),
    ).toBe(true)
    const revision = session.revision
    expect(
      session.apply(
        moveKeyEdit('clip-open', 'part-door', 0, 0),
      ),
    ).toBe(false)
    expect(session.revision).toBe(revision)

    expect(
      session.apply(deleteKeyEdit('clip-open', 'part-door', 0)),
    ).toBe(true)
    expect(session.document.clips[0].tracks).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].tracks[0].keys[0].position).toEqual({
      x: 4,
      y: 0,
      z: 0,
    })
  })
})

describe('loop closure edits', () => {
  it('copies frame-zero position, rotation and scale to the end frame', () => {
    let document = withClip()
    document = setClipLoop(document, 'clip-open', true)
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, { x: 1, y: 0, z: 0 }, IDENTITY, { x: 1, y: 2, z: 3 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 5, y: 0, z: 0 }, rotationY(90), { x: 2, y: 2, z: 2 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(24, { x: 8, y: 0, z: 0 }, rotationY(45), { x: 4, y: 5, z: 6 }),
    )

    const closed = closeLoop(document, 'clip-open')
    const keys = closed.clips[0].tracks[0].keys

    expect(keys.map((stored) => stored.frame)).toEqual([0, 12, 24])
    expect(keys[2]).toEqual({
      frame: 24,
      position: { x: 1, y: 0, z: 0 },
      rotation: IDENTITY,
      scale: { x: 1, y: 2, z: 3 },
    })
    expect(closeLoop(closed, 'clip-open')).toBe(closed)
  })

  it('uses the rest-derived frame-zero pose for a late first key', () => {
    let document = withClip()
    document = setClipLoop(document, 'clip-open', true)
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 4, y: 0, z: 0 }, rotationY(90), { x: 2, y: 2, z: 2 }),
    )

    const closed = closeLoop(document, 'clip-open')
    const keys = closed.clips[0].tracks[0].keys

    expect(keys[0]).toMatchObject({
      frame: 12,
      position: { x: 4, y: 0, z: 0 },
    })
    expect(keys[1]).toEqual({
      frame: 24,
      position: { x: 1, y: 0, z: 0 },
      rotation: IDENTITY,
      scale: { x: 1, y: 1, z: 1 },
    })
  })

  it('closes a missing end key and closes in one undo step', () => {
    let document = withClip()
    document = setClipLoop(document, 'clip-open', true)
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, { x: 1, y: 0, z: 0 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(12, { x: 3, y: 0, z: 0 }),
    )

    const session = new EditorSession(document)
    const before = session.document
    const revision = session.revision

    expect(session.apply(closeLoopEdit('clip-open'))).toBe(true)
    expect(session.revision).toBe(revision + 1)
    expect(session.document.clips[0].tracks[0].keys).toEqual([
      {
        frame: 0,
        position: { x: 1, y: 0, z: 0 },
        rotation: IDENTITY,
      },
      {
        frame: 12,
        position: { x: 3, y: 0, z: 0 },
        rotation: IDENTITY,
      },
      {
        frame: 24,
        position: { x: 1, y: 0, z: 0 },
        rotation: IDENTITY,
        scale: { x: 1, y: 1, z: 1 },
      },
    ])

    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(revision + 2)
    expect(session.document).toBe(before)
  })

  it('leaves a closed clip and unknown clips untouched', () => {
    let document = withClip()
    document = setClipLoop(document, 'clip-open', true)
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(0, { x: 1, y: 0, z: 0 }),
    )
    document = setKey(
      document,
      'clip-open',
      'part-door',
      key(24, { x: 1, y: 0, z: 0 }),
    )

    expect(closeLoop(document, 'clip-open')).toBe(document)
    expect(() => closeLoop(document, 'clip-missing')).toThrow('Cannot find')
  })
})

describe('deletion cleanup', () => {
  function documentWithTracks(): ProjectDocument {
    let document = withClip()
    for (const nodeId of [
      'group-root',
      'group-child',
      'part-door',
      'part-survivor',
    ]) {
      document = setKey(document, 'clip-open', nodeId, key(0))
    }
    return document
  }

  it('removes tracks for a deleted subtree in the same edit as the deletion', () => {
    const start = documentWithTracks()
    const session = new EditorSession(start)
    const originalClip = start.clips[0]

    expect(session.apply(deleteNodeEdit('group-root'))).toBe(true)
    const deleted = session.document

    expect(deleted.groups).toEqual([])
    expect(deleted.parts.map((part) => part.id)).toEqual(['part-survivor'])
    expect(
      deleted.clips[0].tracks.map((track) => track.nodeId),
    ).toEqual(['part-survivor'])
    expect(validateProjectDocument(deleted)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.clips[0]).toBe(originalClip)
  })

  it('removes only the deleted part track and keeps other clips intact', () => {
    const start = documentWithTracks()
    const deleted = deleteNode(start, 'part-door')

    expect(
      deleted.clips[0].tracks.map((track) => track.nodeId),
    ).toEqual(['group-root', 'group-child', 'part-survivor'])
    expect(validateProjectDocument(deleted)).toEqual([])
  })

  it('leaves a duplicated part unkeyed', () => {
    const door = createPart({
      id: 'part-door',
      name: 'Door',
      mesh: createBoxMesh({ idPrefix: 'door' }),
    })
    let document = createProject({ parts: [door] })
    document = withClip(document)
    document = setKey(document, 'clip-open', 'part-door', key(0))

    const duplicated = duplicatePart(document, 'part-door')

    expect(
      duplicated.document.clips[0].tracks.map((track) => track.nodeId),
    ).toEqual(['part-door'])
    expect(duplicated.partId).not.toBe('part-door')
    expect(validateProjectDocument(duplicated.document)).toEqual([])
  })
})
