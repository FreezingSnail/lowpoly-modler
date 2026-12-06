import { describe, expect, it } from 'vitest'
import { allocateUv, paintSlotLocation } from '../paint/allocateUv'
import {
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { insetFace } from './insetFace'
import { createBoxMesh } from './primitives'
import { pullFace } from './pullFace'
import {
  pullFaceWithUvs,
  pullFaceWithUvsAndAutoJoin,
} from './pullFaceUv'
import { EditorSession } from './session'

const NEUTRAL = [200, 200, 200, 255] as const

function boxDocument(id = 'box'): ProjectDocument {
  return createProject({
    id: `project-${id}`,
    name: id,
    parts: [
      createPart({
        id,
        name: id,
        mesh: createBoxMesh({ idPrefix: id, baseColor: NEUTRAL }),
      }),
    ],
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function mappedFace(part: PartRecord, faceId: string): MappedFace {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined || face.textureId === null) {
    throw new Error(`missing mapped face ${faceId}`)
  }
  return face as MappedFace
}

describe('Auto-Join on Pull', () => {
  it('keeps four new side faces when the toggle is off', () => {
    const start = boxDocument()
    const result = pullFaceWithUvsAndAutoJoin(
      start,
      'box',
      'box-face-top',
      1,
      false,
    )

    expect(result.sideFaceIds).toHaveLength(4)
    expect(result.autoJoin).toBeUndefined()
    expect(findPart(result.document, 'box').mesh.faces).toHaveLength(10)
    expect(result.uvAllocated).toBe(true)
  })

  it('retains six faces and the cap selection when the toggle is on', () => {
    const start = boxDocument()
    const result = pullFaceWithUvsAndAutoJoin(
      start,
      'box',
      'box-face-top',
      1,
      true,
    )

    const part = findPart(result.document, 'box')
    expect(part.mesh.faces).toHaveLength(6)
    expect(result.capFaceId).toBe('box-face-top')
    expect(part.mesh.faces.some((face) => face.id === 'box-face-top')).toBe(true)
    expect(result.autoJoin?.mergedCount).toBe(4)
    expect(result.autoJoin?.survivingSideFaceIds).toHaveLength(0)

    for (const sideId of result.sideFaceIds) {
      const surviving = result.autoJoin?.sideToFace.get(sideId)
      expect(surviving).toBeDefined()
      expect(surviving).not.toBe('box-face-top')
      expect(part.mesh.faces.some((face) => face.id === surviving)).toBe(true)
      expect(part.mesh.faces.some((face) => face.id === sideId)).toBe(false)
    }
  })

  it('keeps the necessary walls after an inset pull', () => {
    const inset = insetFace(boxDocument(), 'box', 'box-face-top')
    expect(inset.borderFaceIds).toHaveLength(4)

    const result = pullFaceWithUvsAndAutoJoin(
      inset.document,
      'box',
      'box-face-top',
      0.5,
      true,
    )

    const part = findPart(result.document, 'box')
    expect(part.mesh.faces).toHaveLength(14)
    expect(result.autoJoin?.mergedCount).toBe(0)
    expect(result.autoJoin?.survivingSideFaceIds).toHaveLength(4)
    for (const borderId of inset.borderFaceIds) {
      expect(part.mesh.faces.some((face) => face.id === borderId)).toBe(true)
    }
  })

  it('keeps a detailed painted neighbour separate', () => {
    const start = boxDocument()
    const allocated = allocateUv(
      start,
      'box',
      findPart(start, 'box').mesh.faces.map((face) => face.id),
    ).document
    const right = mappedFace(findPart(allocated, 'box'), 'box-face-right')
    const texture = allocated.textures.find(
      (candidate) => candidate.id === right.textureId,
    )!
    const location = paintSlotLocation(
      right.slot,
      texture.width,
      texture.height,
    )
    const pixels = texture.pixels.slice()
    pixels.set([1, 2, 3, 255], (location.y * texture.width + location.x) * 4)
    const detailed: ProjectDocument = {
      ...allocated,
      textures: allocated.textures.map((candidate) =>
        candidate.id === texture.id ? { ...candidate, pixels } : candidate,
      ),
    }

    const result = pullFaceWithUvsAndAutoJoin(
      detailed,
      'box',
      'box-face-top',
      1,
      true,
    )

    const part = findPart(result.document, 'box')
    expect(result.autoJoin?.mergedCount).toBe(3)
    expect(result.autoJoin?.survivingSideFaceIds).toHaveLength(1)
    expect(part.mesh.faces).toHaveLength(7)
    expect(part.mesh.faces.some((face) => face.id === 'box-face-right')).toBe(
      true,
    )
  })

  it('commits one undo step and records nothing for a zero-distance pull', () => {
    const session = new EditorSession(boxDocument())
    const baseline = session.document

    session.begin()
    session.preview(() => baseline)
    expect(session.commit()).toBe(false)
    expect(session.document).toBe(baseline)
    expect(session.canUndo).toBe(false)

    session.begin()
    const pulled = pullFaceWithUvsAndAutoJoin(
      baseline,
      'box',
      'box-face-top',
      0.5,
      true,
    )
    session.preview(() => pulled.document)
    expect(session.commit()).toBe(true)
    expect(findPart(session.document, 'box').mesh.faces).toHaveLength(6)
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(baseline)
  })

  it('leaves the default pull unchanged when auto-join is not requested', () => {
    const start = boxDocument()
    const plain = pullFace(start, 'box', 'box-face-top', 1).document
    const withUvs = pullFaceWithUvs(start, 'box', 'box-face-top', 1).document
    expect(findPart(plain, 'box').mesh.faces).toHaveLength(10)
    expect(findPart(withUvs, 'box').mesh.faces).toHaveLength(10)
  })
})
