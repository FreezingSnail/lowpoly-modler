import { describe, expect, it } from 'vitest'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import {
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { createPartViewState } from './editability'
import { createPlaneMesh } from './primitives'
import { pullFaceWithUvs } from './pullFaceUv'
import { EditorSession } from './session'
import { runInsetFaceAction } from './insetFaceAction'

const FACE_ID = 'quad-face-top'
const PART_ID = 'quad'
const INK = [220, 40, 30, 255] as const

function paintedQuad(): ProjectDocument {
  const start = createProject({
    id: 'project-inset-action',
    name: 'Inset action',
    parts: [
      createPart({
        id: PART_ID,
        name: 'Quad',
        mesh: createPlaneMesh({ idPrefix: PART_ID }),
      }),
    ],
  })
  const allocated = allocateUv(start, PART_ID, [FACE_ID]).document
  return fillFaceInDocument(allocated, FACE_ID, [...INK])
}

function findPart(
  document: ProjectDocument,
  partId: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function mappedFace(document: ProjectDocument, faceId: string): MappedFace {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      if (face.textureId === null || face.slot === null || face.uvs === null) {
        throw new Error(`face ${faceId} is not mapped`)
      }
      return face
    }
  }
  throw new Error(`missing face ${faceId}`)
}

function nonPlanarQuadDocument(): ProjectDocument {
  return createProject({
    id: 'project-nonplanar',
    name: 'Nonplanar',
    parts: [
      createPart({
        id: 'bent',
        name: 'Bent',
        mesh: {
          vertices: [
            { id: 'bent-0', position: { x: -1, y: 0, z: 0 } },
            { id: 'bent-1', position: { x: 1, y: 0, z: 0 } },
            { id: 'bent-2', position: { x: 1, y: 1, z: 0 } },
            { id: 'bent-3', position: { x: -1, y: 1, z: 0.5 } },
          ],
          faces: [
            {
              id: 'bent-face',
              vertexIds: ['bent-0', 'bent-1', 'bent-2', 'bent-3'],
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      }),
    ],
  })
}

describe('runInsetFaceAction', () => {
  it('commits geometry and paint as one step and leaves the center selected', () => {
    const session = new EditorSession(paintedQuad())
    const faceBefore = mappedFace(session.document, FACE_ID)
    const revisionBefore = session.revision
    const faceCountBefore = findPart(session.document, PART_ID).mesh.faces.length

    const result = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(true)
    expect(result.centerFaceId).toBe(FACE_ID)
    expect(result.status).toContain('center selected for Pull Face')
    expect(session.revision).toBe(revisionBefore + 1)

    const faceAfter = mappedFace(session.document, FACE_ID)
    expect(faceAfter.slot).toBe(faceBefore.slot)
    expect(faceAfter.textureId).toBe(faceBefore.textureId)
    expect(findPart(session.document, PART_ID).mesh.faces.length).toBe(
      faceCountBefore + 4,
    )

    // The freshly selected center accepts the existing Pull Face action.
    const pulled = pullFaceWithUvs(session.document, PART_ID, FACE_ID, 0.4)
    expect(pulled.capFaceId).toBe(FACE_ID)
    expect(pulled.sideFaceIds).toHaveLength(4)
  })

  it('undoes the pull and the inset independently', () => {
    const session = new EditorSession(paintedQuad())
    const original = session.document
    const insetApplied = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState(),
    })
    expect(insetApplied.applied).toBe(true)
    const insetDocument = session.document
    const insetFaceCount = findPart(insetDocument, PART_ID).mesh.faces.length

    const pulled = pullFaceWithUvs(session.document, PART_ID, FACE_ID, 0.3)
    expect(session.apply(() => pulled.document)).toBe(true)
    expect(findPart(session.document, PART_ID).mesh.faces.length).toBe(
      insetFaceCount + 4,
    )

    expect(session.undo()).toBe(true)
    expect(findPart(session.document, PART_ID).mesh.faces.length).toBe(
      insetFaceCount,
    )
    expect(session.document).toBe(insetDocument)

    expect(session.undo()).toBe(true)
    expect(findPart(session.document, PART_ID).mesh.faces.length).toBe(
      findPart(original, PART_ID).mesh.faces.length,
    )
    expect(session.document).toBe(original)
  })

  it('rejects a locked part without changing the document or revision', () => {
    const session = new EditorSession(paintedQuad())
    const before = session.document
    const revisionBefore = session.revision

    const result = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState({ lockedPartIds: [PART_ID] }),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Locked part')
    expect(session.revision).toBe(revisionBefore)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a hidden part and a missing selection with useful status', () => {
    const session = new EditorSession(paintedQuad())
    const revisionBefore = session.revision

    const hidden = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState({ hiddenPartIds: [PART_ID] }),
    })
    expect(hidden.applied).toBe(false)
    expect(hidden.status).toContain('Hidden part')

    const missingFace = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: null,
      viewState: createPartViewState(),
    })
    expect(missingFace.applied).toBe(false)
    expect(missingFace.status).toBe('Select a face to inset')
    expect(session.revision).toBe(revisionBefore)
  })

  it('refuses to run during an active edit gesture', () => {
    const session = new EditorSession(paintedQuad())
    session.begin()
    const revisionBefore = session.revision

    const result = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Finish the current edit')
    expect(session.revision).toBe(revisionBefore)
    session.cancel()
  })

  it('rejects unsupported geometry atomically with the reason', () => {
    const session = new EditorSession(nonPlanarQuadDocument())
    const before = session.document
    const revisionBefore = session.revision

    const result = runInsetFaceAction({
      session,
      partId: 'bent',
      faceId: 'bent-face',
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Inset Face failed')
    expect(result.status).toContain('nonplanar')
    expect(session.revision).toBe(revisionBefore)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a full project atlas before touching the session', () => {
    const session = new EditorSession(paintedQuad())
    // Fill every atlas slot with dummy mapped faces so only this painted face
    // is left: the wrapper needs fresh border slots and must refuse.
    const atlas = session.document.textures.find(
      (texture) => texture.id === mappedFace(session.document, FACE_ID).textureId,
    )
    expect(atlas).toBeDefined()
    const fillerFaces = Array.from({ length: 63 }, (_, index) => ({
      id: `filler-${index}`,
      vertexIds: ['quad-vertex-0', 'quad-vertex-1', 'quad-vertex-2'],
      baseColor: [10, 10, 10, 255] as [number, number, number, number],
      textureId: atlas!.id,
      slot: index + 1,
      uvs: [
        { u: 0, v: 0 },
        { u: 0.1, v: 0 },
        { u: 0, v: 0.1 },
      ],
    }))
    const filled: ProjectDocument = {
      ...session.document,
      parts: session.document.parts.map((part) =>
        part.id === PART_ID
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: [...part.mesh.faces, ...fillerFaces],
              },
            }
          : part,
      ),
    }
    session.replaceDocument(filled)
    const revisionBefore = session.revision
    const before = session.document

    const result = runInsetFaceAction({
      session,
      partId: PART_ID,
      faceId: FACE_ID,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('atlas is full')
    expect(session.revision).toBe(revisionBefore)
    expect(session.document).toBe(before)
  })
})
