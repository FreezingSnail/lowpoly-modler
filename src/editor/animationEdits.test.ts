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
import type { CameraPoseKey, PoseKey } from './animationTypes'
import {
  closeLoop,
  closeLoopEdit,
  createClip,
  createClipEdit,
  deleteCameraKey,
  deleteCameraKeyEdit,
  deleteClip,
  deleteClipEdit,
  deleteKey,
  deleteKeyEdit,
  insertCameraCut,
  insertCameraCutEdit,
  moveCameraKey,
  moveCameraKeyEdit,
  removeCameraCut,
  removeCameraCutEdit,
  retimeCameraCut,
  retimeCameraCutEdit,
  moveKey,
  moveKeyEdit,
  renameClip,
  repeatNodeTracks,
  renameClipEdit,
  setCameraKey,
  setCameraKeyEdit,
  setClipLength,
  setClipLengthEdit,
  setClipLoop,
  setClipLoopEdit,
  setKey,
  setKeyEdit,
  toggleClipLoop,
  toggleClipLoopEdit,
  applyPropertyOverlay,
  deletePropertyKey,
  deletePropertyKeyEdit,
  deletePropertyTrack,
  listPropertyTracks,
  propertyExportLossReport,
  readPropertyValue,
  replacePropertyKeys,
  setPropertyKey,
  setPropertyKeyEdit,
} from './animationEdits'
import { clipPropertyOverlay } from './animationPose'
import { NestedClipError } from './nestedClips'
import { deleteNode, deleteNodeEdit, renameNodeEdit } from './partEdits'
import { duplicatePart } from './copyPart'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import { createAnimationFixture } from './animationFixtures'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { sampleClipPose, resolveClipTracks } from './animationPose'
import { LIGHT_PROPERTY_REGISTRY } from './lightEvaluation'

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

  it('repeats closed selected tracks into one independent destination track', () => {
    let doc = createClip(makeDocument(), { id: 'source', name: 'Source', endFrame: 24, loop: true })
    doc = setKey(doc, 'source', 'part-door', key(0, { x: 0, y: 0, z: 0 }))
    doc = setKey(doc, 'source', 'part-door', key(12, { x: 1, y: 0, z: 0 }, rotationY(90)))
    doc = setKey(doc, 'source', 'part-door', key(24, { x: 0, y: 0, z: 0 }, { x: 0, y: -0, z: 0, w: -1 }))
    doc = createClip(doc, { id: 'target', name: 'Target', endFrame: 48, loop: true })
    const sourceSnapshot = doc.clips[0]
    const result = repeatNodeTracks(doc, 'source', 'target', ['part-door'], 2)
    expect(doc.clips[0]).toBe(sourceSnapshot)
    expect(result.clips[0]).toBe(sourceSnapshot)
    expect(result.clips[1].tracks[0].keys.map(k => k.frame)).toEqual([0, 12, 24, 36, 48])
    expect(result.clips[1].tracks[0].keys[3].position.x).toBe(1)
    expect(result.clips[1].tracks[0].keys[3].scale).toBeUndefined()
    expect(result.clips[1].tracks[0].keys[4].rotation).toEqual(sourceSnapshot.tracks[0].keys[2].rotation)
    expect(result.clips[1].tracks[0].keys[0]).not.toBe(result.clips[0].tracks[0].keys[0])
  })

  it('keeps repeat output through session undo/redo and archive round trip', () => {
    const fixture = createAnimationFixture()
    const source = { ...fixture.clips[0], loop: true }
    const document: ProjectDocument = { ...fixture.project, clips: [source] }
    const session = new EditorSession(document)
    expect(session.apply(current => createClip(current, { id: 'long', name: 'Long', endFrame: 48, loop: true }))).toBe(true)
    const beforeRepeat = session.document
    expect(session.apply(current => repeatNodeTracks(current, source.id, 'long', ['left-foot'], 2))).toBe(true)
    const expanded = session.document
    expect(expanded.clips[0]).toEqual(beforeRepeat.clips[0])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(beforeRepeat)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(expanded)
    const reopened = decodeProjectArchive(encodeProjectArchive(expanded))
    const repeated = reopened.clips.find(clip => clip.id === 'long')!
    const sourceResolved = resolveClipTracks(reopened, reopened.clips.find(clip => clip.id === source.id)!)
    const expandedResolved = resolveClipTracks(reopened, repeated)
    for (const frame of [0, 23.5, 24, 24.5, 48]) {
      expect(sampleClipPose(expandedResolved, frame).get('left-foot')).toEqual(
        sampleClipPose(sourceResolved, frame % 24).get('left-foot'),
      )
    }
  })

  it('rejects duplicate nodes, nonclosed seams and occupied destinations without mutation', () => {
    let doc = createClip(makeDocument(), { id: 'source', name: 'Source', endFrame: 24, loop: true })
    doc = setKey(doc, 'source', 'part-door', key(0))
    doc = setKey(doc, 'source', 'part-door', key(24, { x: 1, y: 0, z: 0 }))
    doc = createClip(doc, { id: 'target', name: 'Target', endFrame: 48, loop: true })
    expect(() => repeatNodeTracks(doc, 'source', 'target', ['part-door', 'part-door'], 2)).toThrow(/distinct/)
    expect(() => repeatNodeTracks(doc, 'source', 'target', ['part-door'], 2)).toThrow(/does not close/)
    const occupied = setKey(doc, 'target', 'part-door', key(0))
    expect(() => repeatNodeTracks(occupied, 'source', 'target', ['part-door'], 2)).toThrow(/no existing tracks/)
    expect(doc.clips[1].tracks).toEqual([])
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

describe('camera key edits (FL8.10)', () => {
  const IDENTITY_ROTATION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

  function cameraKey(
    frame: number,
    overrides: Partial<CameraPoseKey> = {},
  ): CameraPoseKey {
    return {
      frame,
      eye: { x: 0, y: 2, z: 10 },
      rotation: { ...IDENTITY_ROTATION },
      focus: 10,
      fovDegrees: 50,
      ...overrides,
    }
  }

  function cameraDocument(locked = false): ProjectDocument {
    return createProject({
      cameras: [
        {
          id: 'camera-hero',
          name: 'Hero',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
          ...(locked ? { locked: true } : {}),
        },
        {
          id: 'camera-ortho',
          name: 'Ortho',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'orthographic',
          orthoHeight: 6,
        },
        {
          id: 'part-door',
          name: 'Same-string camera',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
        },
      ],
      groups: [createGroup({ id: 'group-root', name: 'Root' })],
      parts: [
        createPart({
          id: 'part-door',
          name: 'Door',
          parentGroupId: 'group-root',
        }),
      ],
      clips: [
        {
          id: 'clip-camera',
          name: 'Camera clip',
          endFrame: 24,
          loop: false,
          tracks: [],
        },
      ],
    })
  }

  function cameraFrames(
    document: ProjectDocument,
    cameraId = 'camera-hero',
  ): number[] {
    const track = document.clips[0].cameraTracks?.find(
      (candidate) => candidate.cameraId === cameraId,
    )
    return track === undefined ? [] : track.keys.map((key) => key.frame)
  }

  it('sets, replaces, sorts and no-ops camera keys with normalized rotations', () => {
    let document = cameraDocument()
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(12))
    document = setCameraKey(
      document,
      'clip-camera',
      'camera-hero',
      cameraKey(0, {
        eye: { x: 1, y: 2, z: 10 },
        rotation: { x: 0, y: 0, z: 0, w: 2 },
      }),
    )
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(24))
    expect(cameraFrames(document)).toEqual([0, 12, 24])
    const normalized = document.clips[0].cameraTracks![0].keys[0]
    expect(normalized.rotation).toEqual(IDENTITY_ROTATION)
    expect(validateProjectDocument(document)).toEqual([])

    const session = new EditorSession(document)
    const revision = session.revision
    expect(
      session.apply(
        setCameraKeyEdit(
          'clip-camera',
          'camera-hero',
          cameraKey(12, {
            rotation: { x: -0, y: -0, z: -0, w: -1 },
          }),
        ),
      ),
    ).toBe(false)
    expect(session.revision).toBe(revision)

    const replaced = setCameraKey(
      document,
      'clip-camera',
      'camera-hero',
      cameraKey(12, {
        fovDegrees: 70,
        shift: { x: 0.2, y: 0.1 },
        hold: 3,
        easing: 'eased',
      }),
    )
    const key = replaced.clips[0].cameraTracks![0].keys[1]
    expect(key.fovDegrees).toBe(70)
    expect(key.shift).toEqual({ x: 0.2, y: 0.1 })
    expect(key.hold).toBe(3)
    expect(key.easing).toBe('eased')
    expect(validateProjectDocument(replaced)).toEqual([])
  })

  it('keeps same-string node and camera tracks independent', () => {
    let document = cameraDocument()
    document = setKey(
      document,
      'clip-camera',
      'part-door',
      key(0, { x: 2, y: 0, z: 0 }),
    )
    document = setCameraKey(
      document,
      'clip-camera',
      'part-door',
      cameraKey(6, { fovDegrees: 45 }),
    )
    expect(document.clips[0].tracks.map((track) => track.nodeId)).toEqual([
      'part-door',
    ])
    expect(
      document.clips[0].cameraTracks?.map((track) => track.cameraId),
    ).toEqual(['part-door'])
    expect(frames(document)).toEqual([0])
    expect(cameraFrames(document, 'part-door')).toEqual([6])
    expect(validateProjectDocument(document)).toEqual([])
    expect(
      deleteCameraKey(document, 'clip-camera', 'part-door', 6)
        .clips[0].tracks,
    ).toHaveLength(1)
    expect(
      deleteKey(document, 'clip-camera', 'part-door', 0)
        .clips[0].cameraTracks,
    ).toHaveLength(1)
  })

  it('moves and deletes camera keys, trimming tracks and fields when empty', () => {
    let document = cameraDocument()
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(0))
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(12))
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(24))

    const moved = moveCameraKey(document, 'clip-camera', 'camera-hero', 12, 18)
    expect(cameraFrames(moved)).toEqual([0, 18, 24])
    expect(() =>
      moveCameraKey(moved, 'clip-camera', 'camera-hero', 18, 24),
    ).toThrow('already has a key')
    expect(() =>
      moveCameraKey(moved, 'clip-camera', 'camera-hero', 18, 30),
    ).toThrow('ends at 24')
    expect(moveCameraKey(moved, 'clip-camera', 'camera-hero', 18, 18)).toBe(moved)

    const oneLeft = deleteCameraKey(moved, 'clip-camera', 'camera-hero', 18)
    expect(cameraFrames(oneLeft)).toEqual([0, 24])
    const afterA = deleteCameraKey(oneLeft, 'clip-camera', 'camera-hero', 0)
    const empty = deleteCameraKey(afterA, 'clip-camera', 'camera-hero', 24)
    expect(empty.clips[0]).not.toHaveProperty('cameraTracks')
    expect(empty.clips[0].tracks).toEqual([])
    expect(validateProjectDocument(empty)).toEqual([])
  })

  it('rejects lens/projection mismatches, locked cameras and unknown ids', () => {
    const document = cameraDocument()
    expect(() =>
      setCameraKey(
        document,
        'clip-camera',
        'camera-ortho',
        cameraKey(0, { fovDegrees: 50, orthoHeight: 6 }),
      ),
    ).toThrow('orthographic')
    expect(() =>
      setCameraKey(
        document,
        'clip-camera',
        'camera-hero',
        cameraKey(0, { fovDegrees: undefined, orthoHeight: 6 }),
      ),
    ).toThrow('perspective')
    expect(() =>
      setCameraKey(
        document,
        'clip-camera',
        'camera-hero',
        cameraKey(0, { focus: 0 }),
      ),
    ).toThrow('focus')
    expect(() =>
      setCameraKey(document, 'clip-camera', 'camera-missing', cameraKey(0)),
    ).toThrow('unknown camera')
    expect(() =>
      setCameraKey(document, 'clip-missing', 'camera-hero', cameraKey(0)),
    ).toThrow('Cannot find')

    const locked = cameraDocument(true)
    expect(() =>
      setCameraKey(locked, 'clip-camera', 'camera-hero', cameraKey(0)),
    ).toThrow(/locked/i)
    expect(() =>
      moveCameraKey(locked, 'clip-camera', 'camera-hero', 0, 1),
    ).toThrow(/locked/i)
    expect(() =>
      deleteCameraKey(locked, 'clip-camera', 'camera-hero', 0),
    ).toThrow(/locked/i)
  })

  it('refuses to shorten a clip past a camera key and undoes camera key edits as one step', () => {
    let document = cameraDocument()
    document = setCameraKey(document, 'clip-camera', 'camera-hero', cameraKey(20))
    expect(() => setClipLength(document, 'clip-camera', 16)).toThrow(
      'camera "camera-hero" has a key at frame 20',
    )
    expect(document.clips[0].endFrame).toBe(24)

    const session = new EditorSession(cameraDocument())
    expect(
      session.apply(
        setCameraKeyEdit('clip-camera', 'camera-hero', cameraKey(0)),
      ),
    ).toBe(true)
    expect(
      session.apply(
        setCameraKeyEdit('clip-camera', 'camera-hero', cameraKey(24)),
      ),
    ).toBe(true)
    expect(
      session.apply(
        moveCameraKeyEdit('clip-camera', 'camera-hero', 24, 12),
      ),
    ).toBe(true)
    expect(cameraFrames(session.document)).toEqual([0, 12])
    expect(
      session.apply(
        deleteCameraKeyEdit('clip-camera', 'camera-hero', 12),
      ),
    ).toBe(true)
    expect(cameraFrames(session.document)).toEqual([0])

    expect(session.undo()).toBe(true)
    expect(cameraFrames(session.document)).toEqual([0, 12])
    expect(session.undo()).toBe(true)
    expect(cameraFrames(session.document)).toEqual([0, 24])
    expect(session.undo()).toBe(true)
    expect(cameraFrames(session.document)).toEqual([0])
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0]).not.toHaveProperty('cameraTracks')
  })
})

describe('camera cut edits (FL8.19)', () => {
  function cutDocument(locked = false): ProjectDocument {
    const base = withClip()
    return {
      ...base,
      cameras: [
        {
          id: 'camera-wide',
          name: 'Wide',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
          ...(locked ? { locked: true } : {}),
        },
        {
          id: 'camera-escort',
          name: 'Escort',
          position: { x: 3, y: 1.5, z: 8 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
    }
  }

  function cuts(document: ProjectDocument): Array<{ frame: number; cameraId: string }> {
    return document.clips[0].cameraCuts ?? []
  }

  it('inserts sorted immutable cuts and rejects duplicates, non-zero first cuts, unknown cameras and out-of-range frames', () => {
    const document = cutDocument()
    const before = JSON.stringify(document)
    let next = insertCameraCut(document, 'clip-open', { frame: 0, cameraId: 'camera-wide' })
    next = insertCameraCut(next, 'clip-open', { frame: 24, cameraId: 'camera-wide' })
    next = insertCameraCut(next, 'clip-open', { frame: 12, cameraId: 'camera-escort' })
    expect(cuts(next)).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 12, cameraId: 'camera-escort' },
      { frame: 24, cameraId: 'camera-wide' },
    ])
    expect(JSON.stringify(document)).toBe(before)
    expect(document.clips[0]).not.toHaveProperty('cameraCuts')

    expect(() =>
      insertCameraCut(document, 'clip-open', { frame: 6, cameraId: 'camera-wide' }),
    ).toThrow('first camera cut must be at frame 0')
    expect(() =>
      insertCameraCut(next, 'clip-open', { frame: 12, cameraId: 'camera-wide' }),
    ).toThrow('a cut already exists there')
    expect(() =>
      insertCameraCut(next, 'clip-open', { frame: 30, cameraId: 'camera-wide' }),
    ).toThrow('ends at 24')
    expect(() =>
      insertCameraCut(next, 'clip-open', { frame: 6, cameraId: 'camera-missing' }),
    ).toThrow('unknown camera')
    expect(() =>
      insertCameraCut(next, 'clip-open', { frame: -1, cameraId: 'camera-wide' }),
    ).toThrow('non-negative integer frame')
  })

  it('retimes and removes cuts immutably, protects frame zero and rejects collisions', () => {
    let document = cutDocument()
    document = insertCameraCut(document, 'clip-open', { frame: 0, cameraId: 'camera-wide' })
    document = insertCameraCut(document, 'clip-open', { frame: 12, cameraId: 'camera-escort' })

    expect(retimeCameraCut(document, 'clip-open', 12, 12)).toBe(document)
    const retimed = retimeCameraCut(document, 'clip-open', 12, 18)
    expect(cuts(retimed)).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 18, cameraId: 'camera-escort' },
    ])
    expect(cuts(document)).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 12, cameraId: 'camera-escort' },
    ])
    expect(() => retimeCameraCut(document, 'clip-open', 0, 6)).toThrow(/frame 0/)
    expect(() => retimeCameraCut(document, 'clip-open', 12, 0)).toThrow('already exists there')
    expect(() => retimeCameraCut(document, 'clip-open', 12, 25)).toThrow('ends at 24')
    expect(() => retimeCameraCut(document, 'clip-open', 6, 8)).toThrow('Cannot find a camera cut')

    expect(() => removeCameraCut(document, 'clip-open', 0)).toThrow('while later cuts remain')
    const removed = removeCameraCut(document, 'clip-open', 12)
    expect(cuts(removed)).toEqual([{ frame: 0, cameraId: 'camera-wide' }])
    const cleared = removeCameraCut(removed, 'clip-open', 0)
    expect(cleared.clips[0]).not.toHaveProperty('cameraCuts')
    expect(() => removeCameraCut(document, 'clip-open', 6)).toThrow('Cannot find a camera cut')
  })

  it('reorders cuts by retiming across another cut while keeping sorted camera mapping', () => {
    let document = cutDocument()
    document = insertCameraCut(document, 'clip-open', { frame: 0, cameraId: 'camera-wide' })
    document = insertCameraCut(document, 'clip-open', { frame: 12, cameraId: 'camera-escort' })
    document = insertCameraCut(document, 'clip-open', { frame: 18, cameraId: 'camera-wide' })

    const movedAfter = retimeCameraCut(document, 'clip-open', 12, 20)
    expect(cuts(movedAfter)).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 18, cameraId: 'camera-wide' },
      { frame: 20, cameraId: 'camera-escort' },
    ])
    const movedBefore = retimeCameraCut(movedAfter, 'clip-open', 18, 6)
    expect(cuts(movedBefore)).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 6, cameraId: 'camera-wide' },
      { frame: 20, cameraId: 'camera-escort' },
    ])
    expect(cuts(document).map((cut) => cut.frame)).toEqual([0, 12, 18])
    expect(() => retimeCameraCut(document, 'clip-open', 12, 18)).toThrow('already exists there')
  })

  it('rejects shrinking past a cut, keeps locked camera records unchanged and supports copy/clone', () => {
    const locked = cutDocument(true)
    const cameraBefore = JSON.stringify(locked.cameras)
    const withCut = insertCameraCut(locked, 'clip-open', { frame: 0, cameraId: 'camera-wide' })
    const trimmedDocument = insertCameraCut(withCut, 'clip-open', { frame: 20, cameraId: 'camera-escort' })
    expect(() => setClipLength(trimmedDocument, 'clip-open', 16)).toThrow(/camera cuts include frame 20/)
    expect(trimmedDocument.clips[0].endFrame).toBe(24)
    expect(setClipLength(trimmedDocument, 'clip-open', 48).clips[0].endFrame).toBe(48)
    expect(JSON.stringify(trimmedDocument.cameras)).toBe(cameraBefore)
    expect(trimmedDocument.cameras?.[0].locked).toBe(true)

    const copied = { ...trimmedDocument.clips[0], id: 'clip-copy' }
    expect(cuts({ ...trimmedDocument, clips: [copied] })).toEqual(cuts(trimmedDocument))
  })

  it('routes insert, retime and remove as one undo step each through EditorSession', () => {
    const session = new EditorSession(cutDocument())
    expect(session.apply(insertCameraCutEdit('clip-open', { frame: 0, cameraId: 'camera-wide' }))).toBe(true)
    expect(session.apply(insertCameraCutEdit('clip-open', { frame: 12, cameraId: 'camera-escort' }))).toBe(true)
    expect(cuts(session.document)).toHaveLength(2)
    expect(session.apply(retimeCameraCutEdit('clip-open', 12, 18))).toBe(true)
    expect(cuts(session.document).map((cut) => cut.frame)).toEqual([0, 18])
    expect(session.apply(removeCameraCutEdit('clip-open', 18))).toBe(true)
    expect(cuts(session.document)).toEqual([{ frame: 0, cameraId: 'camera-wide' }])

    expect(session.undo()).toBe(true)
    expect(cuts(session.document).map((cut) => cut.frame)).toEqual([0, 18])
    expect(session.undo()).toBe(true)
    expect(cuts(session.document).map((cut) => cut.frame)).toEqual([0, 12])
    expect(session.undo()).toBe(true)
    expect(cuts(session.document)).toEqual([{ frame: 0, cameraId: 'camera-wide' }])
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0]).not.toHaveProperty('cameraCuts')
  })
})

describe('property lane edits (M03)', () => {
  const eyeMaterial = {
    id: 'mat-eye',
    name: 'Eye',
    color: [40, 30, 20, 255] as const,
    emissiveStrength: 0,
  }
  const opaqueMaterial = {
    id: 'mat-opaque',
    name: 'Opaque',
    color: [10, 20, 30, 255] as const,
    alphaMode: 'OPAQUE' as const,
  }

  function propertyDocument(): ProjectDocument {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const door = createPart({
      id: 'part-door',
      name: 'Door',
      parentGroupId: root.id,
      mesh: createBoxMesh({ idPrefix: 'door' }),
    })
    const bound = {
      ...door,
      mesh: {
        ...door.mesh,
        faces: door.mesh.faces.map((face, i) =>
          i === 0 ? { ...face, materialId: 'mat-eye' } : face,
        ),
      },
    }
    return createClip(
      createProject({
        groups: [root],
        parts: [bound],
        materials: [eyeMaterial, opaqueMaterial],
      }),
      { id: 'clip-awaken', name: 'Awaken', endFrame: 24 },
    )
  }

  const emissiveSel = { targetKind: 'material' as const, targetId: 'mat-eye', property: 'emissive' }
  const strengthSel = { targetKind: 'material' as const, targetId: 'mat-eye', property: 'emissiveStrength' }
  const visibleSel = { targetKind: 'node' as const, targetId: 'part-door', property: 'visible' }

  it('drives black-to-lit emission on a nonblack zero-emission base, without mutating the base', () => {
    let document = propertyDocument()
    document = setPropertyKey(document, 'clip-awaken', emissiveSel, { frame: 0, value: [0, 0, 0] })
    document = setPropertyKey(document, 'clip-awaken', emissiveSel, { frame: 24, value: [1, 0.6, 0.2] })
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 0, value: 0 })
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 24, value: 2 })
    const clip = document.clips[0]
    for (const frame of [0, 6, 12.5, 24]) {
      const overlay = clipPropertyOverlay(document, clip, frame)
      const applied = applyPropertyOverlay(document, overlay)
      const record = applied.document.materials!.find((m) => m.id === 'mat-eye')!
      // Zero-emission fixture base stays nonblack throughout.
      expect(record.color).toEqual([40, 30, 20, 255])
      expect(applied.unsupported).toEqual([])
      const sampledEmissive = overlay.values.find((v) => v.property === 'emissive')!.value
      expect(record.emissive).toEqual(sampledEmissive)
      const sampledStrength = overlay.values.find((v) => v.property === 'emissiveStrength')!.value
      expect(record.emissiveStrength).toBe(sampledStrength)
      // Absolute values: at frame 0 the lane sets black/zero even though rest strength is 0.
      if (frame === 0) expect(record.emissive).toEqual([0, 0, 0])
      if (frame === 24) expect(record.emissive).toEqual([1, 0.6, 0.2])
    }
    // Base document unchanged by sampling/application.
    expect(document.materials!.find((m) => m.id === 'mat-eye')!.emissive).toBeUndefined()
    expect(document.materials!.find((m) => m.id === 'mat-eye')!.emissiveStrength).toBe(0)
    // Readback reports source + rest + shared consumers.
    const atEnd = readPropertyValue(document, 'clip-awaken', strengthSel, 24)
    expect(atEnd).toMatchObject({ effectiveValue: 2, source: 'key', restValue: 0, clamped: false })
    expect(atEnd.consumerPartIds).toContain('part-door')
    const beforeFirst = readPropertyValue(document, 'clip-awaken', strengthSel, 0)
    expect(beforeFirst.clamped).toBe(false)
  })

  // F2 (1.15): a mixed light+material clip (canonical cinematic clip) must
  // not make material readback throw on the unrelated light lane.
  function mixedLightPropertyDocument(): ProjectDocument {
    let document = propertyDocument()
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 0, value: 0 })
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 24, value: 2 })
    const clip = document.clips[0]!
    return {
      ...document,
      lights: [
        {
          id: 'lamp-1',
          kind: 'point',
          parentNodeId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY,
          enabled: true,
          intensity: 1,
          color: [255, 255, 255],
          range: 10,
        },
      ],
      clips: [
        {
          ...clip,
          propertyTracks: [
            ...(clip.propertyTracks ?? []),
            {
              targetKind: 'light' as const,
              targetId: 'lamp-1',
              property: 'intensity',
              keys: [
                { frame: 0, value: 0 },
                { frame: 24, value: 3 },
              ],
            },
          ],
        },
      ],
    }
  }
  const lightIntensitySel = { targetKind: 'light' as const, targetId: 'lamp-1', property: 'intensity' }

  it('reads a material lane back on a mixed light+material clip with the default registry', () => {
    const document = mixedLightPropertyDocument()
    const readback = readPropertyValue(document, 'clip-awaken', strengthSel, 24)
    expect(readback).toMatchObject({ effectiveValue: 2, source: 'key', restValue: 0, clamped: false })
    expect(readback.consumerPartIds).toContain('part-door')
    const mid = readPropertyValue(document, 'clip-awaken', strengthSel, 12)
    expect(mid.effectiveValue).toBe(1)
  })

  it('reads mixed-clip lanes through the merged LIGHT registry and keeps builtin rejection for the requested light lane', () => {
    const document = mixedLightPropertyDocument()
    // Requested light lane without a registry still rejects (default is builtin).
    expect(() => readPropertyValue(document, 'clip-awaken', lightIntensitySel, 12)).toThrow(
      /unregistered property "intensity"/,
    )
    // Options-object form (registry + explicit targetExists, as liveEditorApi passes).
    const viaOptions = readPropertyValue(document, 'clip-awaken', lightIntensitySel, 12, {
      registry: LIGHT_PROPERTY_REGISTRY,
      targetExists: (targetKind, targetId) => targetKind === 'light' && targetId === 'lamp-1',
    })
    expect(viaOptions).toMatchObject({
      effectiveValue: 1.5,
      source: 'key',
      clamped: false,
      valueKind: 'scalar',
      interpolation: 'linear',
      overlayDestination: 'lightIntensity',
    })
    expect(viaOptions.restValue).toBeNull()
    // Bare-registry positional form resolves light via document.lights.
    const viaRegistry = readPropertyValue(document, 'clip-awaken', lightIntensitySel, 24, LIGHT_PROPERTY_REGISTRY)
    expect(viaRegistry.effectiveValue).toBe(3)
    // Merged registry also reads the material lane on the same mixed clip.
    const material = readPropertyValue(document, 'clip-awaken', strengthSel, 24, LIGHT_PROPERTY_REGISTRY)
    expect(material).toMatchObject({ effectiveValue: 2, source: 'key', restValue: 0 })
    // Unknown light targets still reject under the merged registry.
    expect(() =>
      readPropertyValue(
        document,
        'clip-awaken',
        { targetKind: 'light', targetId: 'lamp-gone', property: 'intensity' },
        12,
        LIGHT_PROPERTY_REGISTRY,
      ),
    ).toThrow(/unknown light target "lamp-gone"/)
  })

  it('drives flicker-to-hold and stepped visibility at exact boundaries and subframes', () => {
    let document = propertyDocument()
    for (const [frame, value] of [[0, 0], [4, 3], [6, 0], [8, 3], [24, 3]] as const) {
      document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame, value })
    }
    document = setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 0, value: true })
    document = setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 12, value: false })
    document = setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 18, value: true })
    const clip = document.clips[0]
    const strengthAt = (frame: number) =>
      clipPropertyOverlay(document, clip, frame).values.find((v) => v.property === 'emissiveStrength')!.value
    expect(strengthAt(0)).toBe(0)
    expect(strengthAt(5)).toBe(1.5)
    expect(strengthAt(6)).toBe(0)
    expect(strengthAt(7)).toBe(1.5)
    expect(strengthAt(8)).toBe(3)
    expect(strengthAt(24)).toBe(3)
    const hiddenAt = (frame: number) =>
      applyPropertyOverlay(document, clipPropertyOverlay(document, clip, frame)).hiddenNodeIds
    expect(hiddenAt(11)).toEqual([])
    expect(hiddenAt(12)).toEqual(['part-door'])
    expect(hiddenAt(17.5)).toEqual(['part-door'])
    expect(hiddenAt(18)).toEqual([])
  })

  it('lists, replaces and deletes property keys/tracks; deleting the last key omits the lane field', () => {
    let document = propertyDocument()
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 0, value: 0 })
    document = replacePropertyKeys(document, 'clip-awaken', strengthSel, [
      { frame: 24, value: 4 },
      { frame: 12, value: 2 },
    ])
    expect(listPropertyTracks(document, 'clip-awaken')).toEqual([
      {
        targetKind: 'material',
        targetId: 'mat-eye',
        property: 'emissiveStrength',
        keys: [
          { frame: 12, value: 2 },
          { frame: 24, value: 4 },
        ],
      },
    ])
    document = deletePropertyKey(document, 'clip-awaken', strengthSel, 12)
    expect(document.clips[0].propertyTracks).toHaveLength(1)
    document = deletePropertyKey(document, 'clip-awaken', strengthSel, 24)
    expect(document.clips[0]).not.toHaveProperty('propertyTracks')
    expect(() => deletePropertyKey(document, 'clip-awaken', strengthSel, 24)).toThrow(/Cannot find/)
    // Track delete + no-op rewrite identity.
    document = setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 0, value: false })
    expect(setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 0, value: false })).toBe(document)
    document = deletePropertyTrack(document, 'clip-awaken', visibleSel)
    expect(document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('rejects unknown/deleted targets, bad values, stepped easing and OPAQUE opacity with guidance', () => {
    const document = propertyDocument()
    expect(() =>
      setPropertyKey(document, 'clip-awaken', { targetKind: 'material', targetId: 'mat-gone', property: 'emissive' }, { frame: 0, value: [1, 1, 1] }),
    ).toThrow(/unknown material/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', { targetKind: 'node', targetId: 'part-gone', property: 'visible' }, { frame: 0, value: false }),
    ).toThrow(/unknown node/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', { targetKind: 'material', targetId: 'mat-eye', property: 'bogusPath' }, { frame: 0, value: 1 }),
    ).toThrow(/unregistered/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 0, value: 99 }),
    ).toThrow(/<= 32/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 0, value: false, easing: 'eased' }),
    ).toThrow(/stepped/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', { targetKind: 'material', targetId: 'mat-opaque', property: 'opacity' }, { frame: 0, value: 0.5 }),
    ).toThrow(/OPAQUE.*opacity|opacity.*OPAQUE/)
    expect(() =>
      setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 25, value: 1 }),
    ).toThrow(/ends at 24/)
    expect(document.clips[0]).not.toHaveProperty('propertyTracks')
  })

  it('reports OPAQUE opacity overlays unsupported at apply time instead of applying them', () => {
    const document = propertyDocument()
    const applied = applyPropertyOverlay(document, {
      frame: 0,
      values: [
        { targetKind: 'material', targetId: 'mat-opaque', property: 'opacity', value: 0.25, overlayDestination: 'materialOpacity' },
        { targetKind: 'material', targetId: 'mat-eye', property: 'opacity', value: 0.5, overlayDestination: 'materialOpacity' },
        { targetKind: 'light', targetId: 'lamp-1', property: 'intensity', value: 2, overlayDestination: 'lightIntensity' },
      ],
    })
    expect(applied.unsupported.map((u) => u.overlayDestination)).toEqual(['materialOpacity', 'lightIntensity'])
    expect(applied.unsupported[0].reason).toMatch(/OPAQUE/)
    expect(applied.document.materials!.find((m) => m.id === 'mat-opaque')!.color).toEqual([10, 20, 30, 255])
    expect(applied.document.materials!.find((m) => m.id === 'mat-eye')!.color).toEqual([40, 30, 20, 128])
  })

  it('is one undoable session step with redo, and survives archive save/reload', () => {
    const session = new EditorSession(propertyDocument())
    const before = session.document
    expect(session.apply(setPropertyKeyEdit('clip-awaken', strengthSel, { frame: 0, value: 1 }))).toBe(true)
    expect(session.apply(setPropertyKeyEdit('clip-awaken', strengthSel, { frame: 24, value: 3 }))).toBe(true)
    const after = session.document
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].propertyTracks).toHaveLength(1)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(after)
    const reopened = decodeProjectArchive(encodeProjectArchive(after))
    expect(reopened.clips[0].propertyTracks).toEqual(after.clips[0].propertyTracks)
    expect(before.clips[0]).not.toHaveProperty('propertyTracks')
    void deletePropertyKeyEdit
  })

  it('explicitly reports every lane as unsupported by GLB property export', () => {
    let document = propertyDocument()
    document = setPropertyKey(document, 'clip-awaken', strengthSel, { frame: 0, value: 1 })
    document = setPropertyKey(document, 'clip-awaken', visibleSel, { frame: 0, value: false })
    const losses = propertyExportLossReport(document)
    expect(losses.map((l) => [l.property, l.overlayDestination])).toEqual([
      ['emissiveStrength', 'materialEmissiveStrength'],
      ['visible', 'nodeVisibility'],
    ])
    expect(losses.every((l) => /not represented/.test(l.reason))).toBe(true)
    expect(propertyExportLossReport(document, new Set(['other-clip']))).toEqual([])
  })
})

describe('deleteClip nested-source guard (C3, 1.17)', () => {
  function nestedDocument() {
    return createProject({
      groups: [createGroup({ id: 'grp', name: 'Grp' })],
      parts: [],
      clips: [
        { id: 'clip-source', name: 'Source', endFrame: 24, loop: false, tracks: [] },
        {
          id: 'clip-parent',
          name: 'Parent',
          endFrame: 48,
          loop: false,
          tracks: [],
          instances: [
            { id: 'inst-1', sourceClipId: 'clip-source', startFrame: 0 },
          ],
        },
      ],
    })
  }

  it('refuses deleting a referenced source clip, naming the referrers', () => {
    const document = nestedDocument()
    let caught: unknown
    try {
      deleteClip(document, 'clip-source')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(NestedClipError)
    expect((caught as NestedClipError).code).toBe('nested-source-in-use')
    expect((caught as Error).message).toContain('clip-parent')
    expect((caught as Error).message).toContain('inst-1')
    // Document untouched by the refused delete.
    expect(document.clips.map((clip) => clip.id)).toEqual(['clip-source', 'clip-parent'])
  })

  it('allows deleting the parent, and the source once unreferenced', () => {
    const document = nestedDocument()
    const withoutParent = deleteClip(document, 'clip-parent')
    expect(withoutParent.clips.map((clip) => clip.id)).toEqual(['clip-source'])
    const withoutSource = deleteClip(withoutParent, 'clip-source')
    expect(withoutSource.clips).toEqual([])
  })
})
