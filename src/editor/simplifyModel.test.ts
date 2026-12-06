import { describe, expect, it } from 'vitest'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { allocateUv, paintSlotLocation, PAINT_SLOT_SIZE } from '../paint/allocateUv'
import type { Face } from './document'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { createPartViewState } from './editability'
import { createBoxMesh, createPlaneMesh } from './primitives'
import { pullFace } from './pullFace'
import { EditorSession } from './session'
import { simplifyModel, simplifyPart, remapFaceSelection } from './simplifyModel'
import { runSimplifyModelAction } from './simplifyModelAction'

const NEUTRAL = [200, 200, 200, 255] as const
const INK = [210, 40, 30, 255] as const

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function documentWith(part: PartRecord): ProjectDocument {
  return createProject({
    id: 'project-simplify',
    name: 'Simplify',
    parts: [part],
  })
}

function rectFace(
  id: string,
  vertexIds: string[],
  color: readonly [number, number, number, number] = NEUTRAL,
): Face {
  return {
    id,
    vertexIds,
    baseColor: color,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

/** Two quads split by an x = 1 seam, optionally with duplicate seam ids. */
function splitRectangle(duplicateSeam: boolean): PartRecord {
  const leftBottom = 'left-bottom'
  const leftTop = 'left-top'
  const rightBottom = duplicateSeam ? 'right-bottom' : leftBottom
  const rightTop = duplicateSeam ? 'right-top' : leftTop

  const seamVertices = duplicateSeam
    ? [
        { id: rightBottom, position: { x: 1, y: 0, z: 0 } },
        { id: rightTop, position: { x: 1, y: 1, z: 0 } },
      ]
    : []

  return createPart({
    id: 'rect',
    name: 'Rect',
    mesh: {
      vertices: [
        { id: 'outer-a', position: { x: 0, y: 0, z: 0 } },
        { id: leftBottom, position: { x: 1, y: 0, z: 0 } },
        { id: 'outer-c', position: { x: 2, y: 0, z: 0 } },
        { id: 'outer-d', position: { x: 2, y: 1, z: 0 } },
        { id: leftTop, position: { x: 1, y: 1, z: 0 } },
        { id: 'outer-f', position: { x: 0, y: 1, z: 0 } },
        ...seamVertices,
      ],
      faces: [
        rectFace('left-face', ['outer-a', leftBottom, leftTop, 'outer-f']),
        rectFace('right-face', [rightBottom, 'outer-c', 'outer-d', rightTop]),
      ],
    },
  })
}

function cellGrid(
  id: string,
  include: (x: number, y: number) => boolean,
): PartRecord {
  const vertices = []
  const vertexId = (x: number, y: number): string => `${id}-v-${x}-${y}`
  for (let y = 0; y <= 3; y += 1) {
    for (let x = 0; x <= 3; x += 1) {
      vertices.push({ id: vertexId(x, y), position: { x, y, z: 0 } })
    }
  }

  const faces: Face[] = []
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      if (!include(x, y)) {
        continue
      }
      faces.push(
        rectFace(`${id}-cell-${x}-${y}`, [
          vertexId(x, y),
          vertexId(x + 1, y),
          vertexId(x + 1, y + 1),
          vertexId(x, y + 1),
        ]),
      )
    }
  }

  return createPart({ id, name: id, mesh: { vertices, faces } })
}

function mappedFace(part: PartRecord, faceId: string): MappedFace {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined || face.textureId === null) {
    throw new Error(`missing mapped face ${faceId}`)
  }
  return face as MappedFace
}

function fillSlot(
  document: ProjectDocument,
  face: MappedFace,
  color: readonly [number, number, number, number],
): ProjectDocument {
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )!
  const location = paintSlotLocation(face.slot, texture.width, texture.height)
  const pixels = texture.pixels.slice()
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      pixels.set(color, (y * texture.width + x) * 4)
    }
  }
  return {
    ...document,
    textures: document.textures.map((candidate) =>
      candidate.id === texture.id ? { ...candidate, pixels } : candidate,
    ),
  }
}

function slotHasColor(
  document: ProjectDocument,
  face: MappedFace,
  color: readonly [number, number, number, number],
): boolean {
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )!
  const location = paintSlotLocation(face.slot, texture.width, texture.height)
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * texture.width + x) * 4
      if (
        texture.pixels[offset] === color[0] &&
        texture.pixels[offset + 1] === color[1] &&
        texture.pixels[offset + 2] === color[2] &&
        texture.pixels[offset + 3] === color[3]
      ) {
        return true
      }
    }
  }
  return false
}

describe('simplifyModel', () => {
  it('merges a coplanar split rectangle with shared ids and is a no-op when rerun', () => {
    const start = documentWith(splitRectangle(false))
    const first = simplifyModel(start, createPartViewState())

    expect(first.changed).toBe(true)
    expect(first.mergedRegions).toBe(1)
    expect(first.removedFaces).toBe(1)
    assertValidProjectDocument(first.document)

    const part = findPart(first.document, 'rect')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.faces[0].id).toBe('left-face')
    expect(part.mesh.faces[0].vertexIds).toHaveLength(4)
    expect(part.mesh.vertices).toHaveLength(4)
    expect(first.faceRemap.get('right-face')).toBe('left-face')

    const second = simplifyModel(first.document, createPartViewState())
    expect(second.changed).toBe(false)
    expect(second.document).toBe(first.document)
  })

  it('welds duplicate seam endpoints and prunes the orphaned vertices', () => {
    const start = documentWith(splitRectangle(true))
    const result = simplifyPart(start, 'rect')
    assertValidProjectDocument(result.document)

    const part = findPart(result.document, 'rect')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.faces[0].vertexIds).toHaveLength(4)
    expect(part.mesh.vertices).toHaveLength(4)
    for (const id of ['left-bottom', 'left-top', 'right-bottom', 'right-top']) {
      expect(part.mesh.vertices.some((vertex) => vertex.id === id)).toBe(false)
    }
    expect(result.removedFaces).toBe(1)
  })

  it('removes redundant seams across a chain', () => {
    const start = documentWith(
      cellGrid('strip', (_, y) => y === 0),
    )
    const result = simplifyModel(start, createPartViewState())
    assertValidProjectDocument(result.document)

    const part = findPart(result.document, 'strip')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.faces[0].vertexIds).toHaveLength(4)
    expect(result.removedFaces).toBe(2)
  })

  it('preserves sharp edges, separate surfaces, point contacts and holes', () => {
    const box = simplifyModel(
      documentWith(
        createPart({
          id: 'box',
          name: 'Box',
          mesh: createBoxMesh({ idPrefix: 'box', baseColor: NEUTRAL }),
        }),
      ),
      createPartViewState(),
    )
    expect(box.changed).toBe(false)

    const gap = createPart({
      id: 'gap',
      name: 'Gap',
      mesh: {
        vertices: [
          { id: 'g-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'g-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'g-c', position: { x: 1, y: 1, z: 0 } },
          { id: 'g-d', position: { x: 0, y: 1, z: 0 } },
          { id: 'h-a', position: { x: 2, y: 0, z: 0 } },
          { id: 'h-b', position: { x: 3, y: 0, z: 0 } },
          { id: 'h-c', position: { x: 3, y: 1, z: 0 } },
          { id: 'h-d', position: { x: 2, y: 1, z: 0 } },
        ],
        faces: [
          rectFace('gap-face', ['g-a', 'g-b', 'g-c', 'g-d']),
          rectFace('gap-other', ['h-a', 'h-b', 'h-c', 'h-d']),
        ],
      },
    })
    expect(simplifyModel(documentWith(gap), createPartViewState()).changed).toBe(
      false,
    )

    const contact = createPart({
      id: 'contact',
      name: 'Contact',
      mesh: {
        vertices: [
          { id: 'c-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'c-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'c-c', position: { x: 1, y: 1, z: 0 } },
          { id: 'c-d', position: { x: 0, y: 1, z: 0 } },
          { id: 'd-a', position: { x: 1, y: 1, z: 0 } },
          { id: 'd-b', position: { x: 2, y: 1, z: 0 } },
          { id: 'd-c', position: { x: 2, y: 2, z: 0 } },
          { id: 'd-d', position: { x: 1, y: 2, z: 0 } },
        ],
        faces: [
          rectFace('contact-a', ['c-a', 'c-b', 'c-c', 'c-d']),
          rectFace('contact-b', ['d-a', 'd-b', 'd-c', 'd-d']),
        ],
      },
    })
    expect(
      simplifyModel(documentWith(contact), createPartViewState()).changed,
    ).toBe(false)

    const ring = documentWith(
      cellGrid('ring', (x, y) => !(x === 1 && y === 1)),
    )
    const ringResult = simplifyModel(ring, createPartViewState())
    expect(ringResult.changed).toBe(false)
    expect(findPart(ringResult.document, 'ring').mesh.faces).toHaveLength(8)
  })

  it('skips hidden and locked parts', () => {
    const pulled = pullFace(
      documentWith(
        createPart({
          id: 'box',
          name: 'Box',
          mesh: createBoxMesh({ idPrefix: 'box', baseColor: NEUTRAL }),
        }),
      ),
      'box',
      'box-face-right',
      1,
    ).document

    for (const state of [
      createPartViewState({ hiddenPartIds: ['box'] }),
      createPartViewState({ lockedPartIds: ['box'] }),
    ]) {
      const result = simplifyModel(pulled, state)
      expect(result.changed).toBe(false)
      expect(result.document).toBe(pulled)
    }

    const visible = simplifyModel(pulled, createPartViewState())
    expect(visible.changed).toBe(true)
    expect(findPart(visible.document, 'box').mesh.faces).toHaveLength(6)
  })

  it('merges uniform painted faces and preserves a covering paint region', () => {
    const start = documentWith(splitRectangle(false))
    const allocated = allocateUv(start, 'rect', ['left-face', 'right-face'])
    const paintedLeft = fillSlot(
      allocated.document,
      mappedFace(findPart(allocated.document, 'rect'), 'left-face'),
      INK,
    )
    const paintedRight = fillSlot(
      paintedLeft,
      mappedFace(findPart(paintedLeft, 'rect'), 'right-face'),
      INK,
    )

    const result = simplifyModel(paintedRight, createPartViewState())
    assertValidProjectDocument(result.document)
    const joined = mappedFace(findPart(result.document, 'rect'), 'left-face')
    expect(joined.uvs).toHaveLength(4)
    expect(slotHasColor(result.document, joined, INK)).toBe(true)
  })

  it('keeps detailed painted surfaces separate', () => {
    const start = documentWith(splitRectangle(false))
    const allocated = allocateUv(start, 'rect', ['left-face', 'right-face'])
    const left = mappedFace(findPart(allocated.document, 'rect'), 'left-face')
    const uniform = fillSlot(allocated.document, left, INK)
    const texture = uniform.textures.find(
      (candidate) => candidate.id === left.textureId,
    )!
    const location = paintSlotLocation(
      left.slot,
      texture.width,
      texture.height,
    )
    const pixels = texture.pixels.slice()
    pixels.set([1, 2, 3, 255], (location.y * texture.width + location.x) * 4)
    const detailed: ProjectDocument = {
      ...uniform,
      textures: uniform.textures.map((candidate) =>
        candidate.id === texture.id ? { ...candidate, pixels } : candidate,
      ),
    }

    const result = simplifyModel(detailed, createPartViewState())
    expect(result.changed).toBe(false)
    expect(findPart(result.document, 'rect').mesh.faces).toHaveLength(2)
  })

  it('round-trips the simplified painted mesh through save and reopen', () => {
    const start = documentWith(splitRectangle(false))
    const allocated = allocateUv(start, 'rect', ['left-face', 'right-face'])
    const painted = fillSlot(
      allocated.document,
      mappedFace(findPart(allocated.document, 'rect'), 'left-face'),
      INK,
    )
    const result = simplifyModel(painted, createPartViewState())
    const reopened = decodeProjectArchive(encodeProjectArchive(result.document))

    assertValidProjectDocument(reopened)
    const part = findPart(reopened, 'rect')
    expect(part.mesh.faces).toHaveLength(1)
    const joined = mappedFace(part, 'left-face')
    expect(joined.textureId).not.toBeNull()
    expect(joined.uvs).toHaveLength(joined.vertexIds.length)
    expect(slotHasColor(reopened, joined, INK)).toBe(true)
  })
})

describe('runSimplifyModelAction', () => {
  it('commits all parts as one undo step and exposes the face remap', () => {
    const session = new EditorSession(documentWith(splitRectangle(false)))
    const before = session.document
    const revisionBefore = session.revision

    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(true)
    expect(result.status).toContain('Simplified 1 region')
    expect(result.result?.faceRemap.get('right-face')).toBe('left-face')
    expect(
      remapFaceSelection(
        ['right-face', 'left-face'],
        result.result!.faceRemap,
      ),
    ).toEqual(['left-face'])
    expect(session.revision).toBe(revisionBefore + 1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('reports hidden, locked and already-simplified states without history', () => {
    const session = new EditorSession(documentWith(splitRectangle(false)))

    const hidden = runSimplifyModelAction({
      session,
      viewState: createPartViewState({ hiddenPartIds: ['rect'] }),
    })
    expect(hidden.applied).toBe(false)
    expect(hidden.status).toContain('No visible unlocked parts')

    expect(
      runSimplifyModelAction({
        session,
        viewState: createPartViewState(),
      }).applied,
    ).toBe(true)

    const again = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(again.applied).toBe(false)
    expect(again.status).toBe('No redundant seams to simplify')
    expect(session.canUndo).toBe(true)
  })

  it('refuses during an active gesture', () => {
    const session = new EditorSession(documentWith(splitRectangle(false)))
    session.begin()

    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Finish the current edit')
    session.cancel()
  })

  it('keeps a flat plane unchanged', () => {
    const start = documentWith(
      createPart({
        id: 'quad',
        name: 'Quad',
        mesh: createPlaneMesh({ idPrefix: 'quad' }),
      }),
    )
    const session = new EditorSession(start)
    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(result.applied).toBe(false)
    expect(session.document).toBe(start)
  })
})
