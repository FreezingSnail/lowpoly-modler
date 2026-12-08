import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { createSampleDocument } from './document.fixtures'
import { createPartViewState } from './editability'
import { translateVerticesEdit } from './editCorners'
import { describeJoinPartsSelection, runJoinPartsAction } from './joinPartsAction'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import { fillFaceInSession } from '../paint/fillFace'

function boxPart(id: string, name = id): PartRecord {
  return createPart({
    id,
    name,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function directlyKeyedClip(
  nodeId: string,
): ProjectDocument['clips'][number] {
  return {
    id: 'clip-test',
    name: 'Test clip',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId,
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
  }
}

const WALL_ID = 'part-wall'
const SIGN_ID = 'part-sign'
const SIBLINGS = [WALL_ID, SIGN_ID] as const

describe('describeJoinPartsSelection', () => {
  it('accepts editable sibling parts with a selected destination', () => {
    expect(
      describeJoinPartsSelection({
        document: createSampleDocument(),
        partIds: [...SIBLINGS],
        destinationId: WALL_ID,
        viewState: createPartViewState(),
      }),
    ).toBeNull()
  })

  it('reports missing, duplicate, mismatched and non-sibling selections', () => {
    const document = createSampleDocument()
    const viewState = createPartViewState()

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [WALL_ID],
        destinationId: WALL_ID,
        viewState,
      }),
    ).toMatch(/at least two|two or more/)

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [WALL_ID, WALL_ID],
        destinationId: WALL_ID,
        viewState,
      }),
    ).toMatch(/duplicate/)

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [...SIBLINGS],
        destinationId: null,
        viewState,
      }),
    ).toMatch(/destination/)

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [...SIBLINGS],
        destinationId: 'part-missing',
        viewState,
      }),
    ).toMatch(/destination/)

    const withOutside = createProject({
      ...document,
      parts: [
        ...document.parts,
        boxPart('part-outside', 'Outside'),
      ],
    })
    expect(
      describeJoinPartsSelection({
        document: withOutside,
        partIds: [WALL_ID, 'part-outside'],
        destinationId: WALL_ID,
        viewState,
      }),
    ).toMatch(/sibling/)
  })

  it('rejects hidden, locked and directly animated parts', () => {
    const document = createSampleDocument()
    const keyed = { ...document, clips: [directlyKeyedClip(SIGN_ID)] }

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [...SIBLINGS],
        destinationId: WALL_ID,
        viewState: createPartViewState({ lockedPartIds: [SIGN_ID] }),
      }),
    ).toMatch(/Locked/)

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [...SIBLINGS],
        destinationId: WALL_ID,
        viewState: createPartViewState({ hiddenPartIds: [WALL_ID] }),
      }),
    ).toMatch(/Hidden/)

    expect(
      describeJoinPartsSelection({
        document: keyed,
        partIds: [...SIBLINGS],
        destinationId: WALL_ID,
        viewState: createPartViewState(),
      }),
    ).toMatch(/animation keys/)
  })

  it('allows animation on an ancestor group because only direct keys block', () => {
    const document = {
      ...createSampleDocument(),
      clips: [directlyKeyedClip('group-building')],
    }

    expect(
      describeJoinPartsSelection({
        document,
        partIds: [...SIBLINGS],
        destinationId: WALL_ID,
        viewState: createPartViewState(),
      }),
    ).toBeNull()
  })
})

describe('runJoinPartsAction', () => {
  it('joins the chosen destination through one undo step and keeps its id', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const startRevision = session.revision

    const result = runJoinPartsAction({
      session,
      partIds: [...SIBLINGS],
      destinationId: SIGN_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(true)
    expect(result.destinationId).toBe(SIGN_ID)
    expect(result.status).toContain('Joined 2 parts')
    expect(session.document.parts.map((part) => part.id)).toEqual([SIGN_ID])
    expect(session.revision).toBe(startRevision + 1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.undo()).toBe(false)
    expect(session.canRedo).toBe(true)
    expect(session.redo()).toBe(true)
    expect(session.document.parts.map((part) => part.id)).toEqual([SIGN_ID])
    expect(session.canRedo).toBe(false)
  })

  it('leaves the joined part editable in Shape and Paint', () => {
    const session = new EditorSession(createSampleDocument())

    expect(
      runJoinPartsAction({
        session,
        partIds: [...SIBLINGS],
        destinationId: SIGN_ID,
        viewState: createPartViewState(),
      }).applied,
    ).toBe(true)

    const joined = session.document.parts[0]
    expect(joined.id).toBe(SIGN_ID)
    const vertexId = joined.mesh.vertices[0].id
    const before = joined.mesh.vertices.find(
      (vertex) => vertex.id === vertexId,
    )!.position

    expect(
      session.apply(
        translateVerticesEdit(joined.id, [vertexId], { x: 0.25, y: 0, z: 0 }),
      ),
    ).toBe(true)
    expect(
      session.document.parts[0].mesh.vertices.find(
        (vertex) => vertex.id === vertexId,
      )!.position.x,
    ).toBeCloseTo(before.x + 0.25)

    const pixelsBeforeFill = session.document.textures[0].pixels
    expect(
      fillFaceInSession(session, 'face-wall-front', [10, 20, 30, 255], {
        viewState: createPartViewState(),
      }),
    ).toBe(true)
    const pixelsAfterFill = session.document.textures[0].pixels
    expect(pixelsAfterFill).not.toBe(pixelsBeforeFill)
    expect(Array.from(pixelsAfterFill)).not.toEqual(
      Array.from(pixelsBeforeFill),
    )

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('preserves solid and textured face paint through the action', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const texture = start.textures[0]
    const wall = start.parts.find((part) => part.id === WALL_ID)!
    const sign = start.parts.find((part) => part.id === SIGN_ID)!

    const result = runJoinPartsAction({
      session,
      partIds: [...SIBLINGS],
      destinationId: SIGN_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(true)
    const joined = session.document.parts[0]
    expect(joined.mesh.vertices).toHaveLength(
      wall.mesh.vertices.length + sign.mesh.vertices.length,
    )
    expect(joined.mesh.faces).toHaveLength(
      wall.mesh.faces.length + sign.mesh.faces.length,
    )
    expect(session.document.textures[0].ownerPartId).toBe(SIGN_ID)
    expect(session.document.textures[0].pixels).toBe(texture.pixels)
    expect(
      joined.mesh.faces.filter((face) => face.textureId !== null),
    ).toHaveLength(1)
  })

  it('rejects invalid selections without advancing revision or history', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const revision = session.revision

    const invalid = runJoinPartsAction({
      session,
      partIds: [WALL_ID],
      destinationId: WALL_ID,
      viewState: createPartViewState(),
    })
    const locked = runJoinPartsAction({
      session,
      partIds: [...SIBLINGS],
      destinationId: WALL_ID,
      viewState: createPartViewState({ lockedPartIds: [SIGN_ID] }),
    })
    expect(invalid.applied).toBe(false)
    expect(locked.applied).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a directly animated part but accepts an animated ancestor', () => {
    const directStart = {
      ...createSampleDocument(),
      clips: [directlyKeyedClip(SIGN_ID)],
    }
    const directSession = new EditorSession(directStart)
    const direct = runJoinPartsAction({
      session: directSession,
      partIds: [...SIBLINGS],
      destinationId: WALL_ID,
      viewState: createPartViewState(),
    })
    expect(direct.applied).toBe(false)
    expect(direct.status).toMatch(/animation keys/)
    expect(directSession.document).toBe(directStart)

    const ancestorStart = {
      ...createSampleDocument(),
      clips: [directlyKeyedClip('group-building')],
    }
    const ancestorSession = new EditorSession(ancestorStart)
    const joined = runJoinPartsAction({
      session: ancestorSession,
      partIds: [...SIBLINGS],
      destinationId: WALL_ID,
      viewState: createPartViewState(),
    })
    expect(joined.applied).toBe(true)
    expect(ancestorSession.document.clips).toBe(ancestorStart.clips)
  })

  it('refuses to run during an active gesture', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    session.begin()

    const result = runJoinPartsAction({
      session,
      partIds: [...SIBLINGS],
      destinationId: WALL_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toMatch(/current edit/)
    expect(session.isEditing).toBe(true)
    expect(session.document).toBe(start)
    session.cancel()
  })
})
