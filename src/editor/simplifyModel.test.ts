import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Triangle, Vector3 } from 'three'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { allocateUv, paintSlotLocation, PAINT_SLOT_SIZE } from '../paint/allocateUv'
import type { Face, TextureRecord, Uv } from './document'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { createPartViewState } from './editability'
import { faceNormal, triangulateFace } from './faceGeometry'
import { createBoxMesh, createPlaneMesh } from './primitives'
import { pullFace } from './pullFace'
import { EditorSession } from './session'
import { simplifyModel, simplifyPart, remapFaceSelection } from './simplifyModel'
import {
  applySimplifyModelPreview,
  previewSimplifyModelAction,
  runSimplifyModelAction,
} from './simplifyModelAction'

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
  it('merges independent solid islands while retaining their face order and remaps', () => {
    const base = splitRectangle(false)
    const islands = Array.from({ length: 128 }, (_, index) => {
      const prefix = (id: string) => index + '-' + id
      return {
        vertices: base.mesh.vertices.map(({ id, position }) => ({
          id: prefix(id), position: { ...position, x: position.x + 4 * index },
        })),
        faces: base.mesh.faces.map((face) => ({
          ...face, id: prefix(face.id), vertexIds: face.vertexIds.map(prefix),
        })),
      }
    })
    const part = createPart({ id: 'tiles', name: 'Tiles', mesh: {
      vertices: islands.flatMap((island) => island.vertices),
      faces: islands.flatMap((island) => island.faces),
    } })
    const result = simplifyModel(documentWith(part), createPartViewState())
    assertValidProjectDocument(result.document)
    expect(result.mergedRegions).toBe(islands.length)
    const mesh = findPart(result.document, part.id).mesh
    expect(mesh.vertices).toHaveLength(4 * islands.length)
    islands.forEach(({ faces }, index) => {
      expect(mesh.faces[index].id).toBe(faces[0].id)
      expect(result.faceRemap.get(faces[1].id)).toBe(faces[0].id)
    })
  })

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
  function solidPlane(id: string) {
    return createPart({
      id,
      name: id,
      mesh: createPlaneMesh({ idPrefix: id }),
    })
  }

  function overflowDocument(): ProjectDocument {
    return createProject({
      id: 'project-overflow',
      name: 'Overflow',
      parts: ['a', 'b', 'c', 'd'].map((suffix) => solidPlane(`block-${suffix}`)),
    })
  }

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
    expect(result.status).toContain('removed 1 face')
    expect(result.status).toContain('Cmd/Ctrl+Z to undo')
    expect(result.result?.faceRemap.get('right-face')).toBe('left-face')
    expect(
      remapFaceSelection(
        ['right-face', 'left-face'],
        result.result!.faceRemap,
      ),
    ).toEqual(['left-face'])

    const report = result.report!
    expect(report.solidIslands).toBe(1)
    expect(report.sourceRegions).toBe(0)
    expect(result.status).toContain(
      `${report.width}x${report.height} sheet`,
    )
    const sheet = session.document.textures.find(
      (texture) => texture.id === report.sheetTextureId,
    )
    expect(sheet?.source?.name).toBe('Packed simplify sheet')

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

    const revisionAfterFirst = session.revision
    const again = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(again.applied).toBe(false)
    expect(again.status).toContain('Already simplified')
    expect(again.report).toBeNull()
    expect(session.revision).toBe(revisionAfterFirst)
    expect(session.canUndo).toBe(true)
  })

  it('scopes out hidden and locked parts and leaves them byte-identical', () => {
    const visible = solidPlane('visible')
    const hidden = solidPlane('hidden')
    const locked = solidPlane('locked')
    const document = createProject({
      id: 'project-view-state',
      name: 'View state',
      parts: [visible, hidden, locked],
    })
    const beforeHidden = document.parts.find((part) => part.id === 'hidden')!
    const beforeLocked = document.parts.find((part) => part.id === 'locked')!
    const session = new EditorSession(document)

    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState({
        hiddenPartIds: ['hidden'],
        lockedPartIds: ['locked'],
      }),
      operation: 'pack',
    })

    expect(result.applied).toBe(true)
    expect(result.scopePartIds).toEqual(['visible'])
    expect(result.report?.solidIslands).toBe(1)
    expect(
      session.document.parts.find((part) => part.id === 'hidden'),
    ).toBe(beforeHidden)
    expect(
      session.document.parts.find((part) => part.id === 'locked'),
    ).toBe(beforeLocked)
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

  it('requires an intentional pack choice when nothing merges', () => {
    const start = documentWith(solidPlane('quad'))
    const session = new EditorSession(start)
    const preview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })

    expect(preview.merge?.changed).toBe(false)
    expect(preview.geometry.changed).toBe(false)
    expect(preview.geometry.beforeFaces).toBe(1)
    expect(preview.geometry.afterFaces).toBe(1)
    expect(preview.geometry.removedTriangles).toBe(0)
    expect(preview.packing?.ok).toBe(true)
    expect(preview.packing?.sheet.width).toBe(64)
    expect(preview.packing?.sheet.height).toBe(64)
    expect(preview.packing?.sheet.rgbaBytes).toBe(64 * 64 * 4)
    expect(preview.onlyTextureLayoutChanges).toBe(true)
    expect(preview.canApplyGeometry).toBe(false)
    expect(preview.canApplyPacking).toBe(true)
    expect(preview.status).toContain('texture layout')

    const noOp = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(noOp.applied).toBe(false)
    expect(noOp.report).toBeNull()
    expect(noOp.failure).toBeNull()
    expect(noOp.onlyTextureLayoutChanges).toBe(false)
    expect(noOp.status).toContain('texture layout')
    expect(noOp.geometry.removedFaces).toBe(0)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const geometryOnly = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      operation: 'geometry',
    })
    expect(geometryOnly.applied).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    const action = applySimplifyModelPreview({
      session,
      viewState: createPartViewState(),
      preview,
      operation: 'pack',
    })
    expect(action.applied).toBe(true)
    expect(action.onlyTextureLayoutChanges).toBe(true)
    expect(action.report?.solidIslands).toBe(1)
    expect(action.status).toContain('No geometry changes')
    expect(action.status).toContain('texture layout only')
    expect(action.status).toContain('Cmd/Ctrl+Z to undo')
    expect(action.geometry.beforeFaces).toBe(1)
    expect(action.geometry.afterFaces).toBe(1)
    expect(action.geometry.removedFaces).toBe(0)
    expect(action.geometry.removedTriangles).toBe(0)
    expect(session.document).not.toBe(start)
    expect(
      findPart(session.document, 'quad').mesh.faces.map((face) => face.id),
    ).toEqual(
      findPart(start, 'quad').mesh.faces.map((face) => face.id),
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('exposes geometry savings separately when packing overflows', () => {
    const start = documentWith(splitRectangle(false))
    const session = new EditorSession(start)
    const options = { maxAxis: 8, maxPixels: 64 }
    const preview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options,
    })

    expect(preview.merge?.changed).toBe(true)
    expect(preview.geometry).toMatchObject({
      beforeFaces: 2,
      afterFaces: 1,
      beforeTriangles: 4,
      afterTriangles: 2,
      removedFaces: 1,
      removedTriangles: 2,
      mergedRegions: 1,
      changed: true,
    })
    expect(preview.packing?.ok).toBe(false)
    expect(preview.packing?.failure?.code).toBe('overflow')
    expect(preview.canApplyGeometry).toBe(true)
    expect(preview.canApplyPacking).toBe(false)
    expect(preview.status).toContain('2 → 1 faces')
    expect(preview.status).toContain('4 → 2 triangles')
    expect(preview.status).toContain('geometry can be applied separately')

    const overflow = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options,
    })
    expect(overflow.applied).toBe(false)
    expect(overflow.failure?.code).toBe('overflow')
    expect(overflow.report).toBeNull()
    expect(overflow.geometry.removedFaces).toBe(1)
    expect(overflow.geometry.removedTriangles).toBe(2)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const geometry = applySimplifyModelPreview({
      session,
      viewState: createPartViewState(),
      preview,
      operation: 'geometry',
    })
    expect(geometry.applied).toBe(true)
    expect(geometry.failure).toBeNull()
    expect(geometry.report).toBeNull()
    expect(geometry.onlyTextureLayoutChanges).toBe(false)
    expect(geometry.geometry.removedFaces).toBe(1)
    expect(geometry.status).toContain('geometry only')
    expect(geometry.status).toContain('Cmd/Ctrl+Z to undo')
    expect(findPart(session.document, 'rect').mesh.faces).toHaveLength(1)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('invalidates a preview when the session or scope changes', () => {
    const start = documentWith(splitRectangle(false))
    const session = new EditorSession(start)
    const preview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(preview.merge?.changed).toBe(true)

    session.apply((document) => ({
      ...document,
      name: 'Changed elsewhere',
    }))
    const revisionAfterEdit = session.revision
    const documentAfterEdit = session.document

    const stale = applySimplifyModelPreview({
      session,
      viewState: createPartViewState(),
      preview,
      operation: 'geometry',
    })
    expect(stale.applied).toBe(false)
    expect(stale.stale).toBe(true)
    expect(stale.status).toContain('stale')
    expect(stale.geometry.removedFaces).toBe(1)
    expect(session.revision).toBe(revisionAfterEdit)
    expect(session.document).toBe(documentAfterEdit)

    const scopePreview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    const scopedStale = applySimplifyModelPreview({
      session,
      viewState: createPartViewState({ hiddenPartIds: ['rect'] }),
      preview: scopePreview,
      operation: 'geometry',
    })
    expect(scopedStale.applied).toBe(false)
    expect(scopedStale.stale).toBe(true)
    expect(scopedStale.status).toContain('stale')
    expect(session.revision).toBe(revisionAfterEdit)
    expect(session.document).toBe(documentAfterEdit)
  })

  it('fails overflow before any pixels, textures or history change', () => {
    const document = overflowDocument()
    const beforeParts = document.parts
    const beforeTextures = document.textures
    const session = new EditorSession(document)

    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options: { maxAxis: 128, maxPixels: 4096 },
      operation: 'pack',
    })

    expect(result.applied).toBe(false)
    expect(result.report).toBeNull()
    expect(result.failure?.code).toBe('overflow')
    if (result.failure?.code !== 'overflow') {
      return
    }
    expect(result.failure.required.height).toBeGreaterThan(128)
    expect(result.failure.limits).toEqual({
      maxAxis: 128,
      maxPixels: 4096,
    })
    expect(result.failure.retry).toContain('Retry with solidIslandSize 16')
    expect(result.failure.retry).toContain('Retry with solidIslandSize 8')
    expect(result.failure.retry).toContain(
      'Reduce scope by hiding or locking parts',
    )
    expect(result.failure.retry).toContain(
      'Import without Simplify on Import',
    )
    expect(result.status).toContain('at least')
    expect(result.status).toContain('nothing changed')

    expect(session.document).toBe(document)
    expect(session.document.parts).toBe(beforeParts)
    expect(session.document.textures).toBe(beforeTextures)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('can retry overflow with 16 or 8 px solid islands as a fresh plan', () => {
    for (const solidIslandSize of [16, 8] as const) {
      const session = new EditorSession(overflowDocument())
      const before = session.document

      const overflow = runSimplifyModelAction({
        session,
        viewState: createPartViewState(),
        options: { maxAxis: 128, maxPixels: 4096 },
        operation: 'pack',
      })
      expect(overflow.applied).toBe(false)
      expect(session.revision).toBe(0)

      const retried = runSimplifyModelAction({
        session,
        viewState: createPartViewState(),
        options: { solidIslandSize, maxAxis: 128, maxPixels: 4096 },
        operation: 'pack',
      })
      expect(retried.applied).toBe(true)
      expect(retried.failure).toBeNull()
      expect(retried.report?.solidIslands).toBe(4)
      expect(retried.report!.width).toBeLessThanOrEqual(128)
      expect(retried.report!.height).toBeLessThanOrEqual(128)
      expect(
        retried.report!.width * retried.report!.height,
      ).toBeLessThanOrEqual(4096)
      expect(session.revision).toBe(1)
      expect(session.undo()).toBe(true)
      expect(session.document).toBe(before)
    }
  })

  it('shows Meridian zero geometry savings, 16 px overflow and a 2048×4096 8 px sheet', () => {
    const colonyPath = fileURLToPath(
      new URL(
        '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
        import.meta.url,
      ),
    )
    const document = decodeProjectArchive(
      new Uint8Array(readFileSync(colonyPath)),
    )
    const session = new EditorSession(document)

    const preview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
      options: { solidIslandSize: 16 },
    })

    expect(preview.geometry.changed).toBe(false)
    expect(preview.geometry).toMatchObject({
      beforeFaces: 34_814,
      afterFaces: 34_814,
      beforeTriangles: 65_940,
      afterTriangles: 65_940,
      removedFaces: 0,
      removedTriangles: 0,
      mergedRegions: 0,
    })
    expect(preview.packing?.ok).toBe(false)
    expect(preview.packing?.failure?.code).toBe('overflow')
    expect(preview.packing?.retries.map((attempt) => attempt.solidIslandSize)).toEqual([
      8,
    ])
    expect(preview.packing?.retries[0]).toMatchObject({
      ok: true,
      width: 2048,
      height: 4096,
      rgbaBytes: 2048 * 4096 * 4,
    })
    expect(preview.packing?.viableRetrySizes).toEqual([8])
    expect(preview.status).toContain('2048x4096')

    const defaultPreview = previewSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(defaultPreview.packing?.sheet.ok).toBe(false)
    expect(defaultPreview.packing?.sheet.failure?.code).toBe('overflow')
    expect(defaultPreview.packing?.retries.map((attempt) => attempt.solidIslandSize)).toEqual([
      16,
      8,
    ])
    expect(defaultPreview.packing?.retries[1]).toMatchObject({
      ok: true,
      width: 2048,
      height: 4096,
    })
    expect(defaultPreview.packing?.viableRetrySizes).toEqual([8])

    const noOp = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })
    expect(noOp.applied).toBe(false)
    expect(noOp.stale).toBe(false)
    expect(noOp.report).toBeNull()
    expect(noOp.failure).toBeNull()
    expect(noOp.geometry.removedFaces).toBe(0)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(document)
  }, 120_000)
})

const SIDE_TEXTURE_ID = 'tex-camper-side'
const FRONT_TEXTURE_ID = 'tex-camper-front'

type UvMap = (x: number, y: number) => Uv

function importedTexture(
  id: string,
  name: string,
  width: number,
  height: number,
): TextureRecord {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (x * 29 + y * 7 + 11) & 255
      pixels[offset + 1] = (x * 5 + y * 31 + 23) & 255
      pixels[offset + 2] = (x * 17 + y * 13 + 47) & 255
      pixels[offset + 3] = 255
    }
  }
  return {
    id,
    ownerPartId: 'part-paint',
    width,
    height,
    pixels,
    kind: 'imported',
    source: {
      name,
      uri: `${name}.png`,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
  }
}

/** Camper side evidence: raw UVs run outside the image and clamp. */
const camperSideMap: UvMap = (x, y) => ({
  u: -2.1 + (4.76 / 6) * x + 0.01 * y,
  v: -0.62 + 0.05 * x + (1.62 / 2) * y,
})

const camperFrontMap: UvMap = (x, y) => ({ u: x / 2, v: y })

interface SplitPaintOptions {
  leftMap?: UvMap
  rightMap?: UvMap
  leftTextureId?: string
  rightTextureId?: string
}

/**
 * Two coplanar quads split at x = 1 with separate seam vertex ids, matching the
 * imported split-face layout that Simplify Model must weld and remap.
 */
function splitPaintedRectangle(
  options: SplitPaintOptions = {},
): PartRecord {
  const leftMap = options.leftMap ?? camperSideMap
  const rightMap = options.rightMap ?? leftMap
  const leftTextureId = options.leftTextureId ?? SIDE_TEXTURE_ID
  const rightTextureId = options.rightTextureId ?? leftTextureId

  const leftCorners = [
    ['left-0', 0, 0],
    ['left-1', 1, 0],
    ['left-2', 1, 1],
    ['left-3', 0, 1],
  ] as const
  const rightCorners = [
    ['right-0', 1, 0],
    ['right-1', 2, 0],
    ['right-2', 2, 1],
    ['right-3', 1, 1],
  ] as const

  return createPart({
    id: 'painted-rect',
    name: 'Painted rectangle',
    mesh: {
      vertices: [...leftCorners, ...rightCorners].map(([id, x, y]) => ({
        id,
        position: { x, y, z: 0 },
      })),
      faces: [
        {
          id: 'left-face',
          vertexIds: leftCorners.map(([id]) => id),
          baseColor: NEUTRAL,
          textureId: leftTextureId,
          slot: 3,
          uvs: leftCorners.map(([, x, y]) => leftMap(x, y)),
        },
        {
          id: 'right-face',
          vertexIds: rightCorners.map(([id]) => id),
          baseColor: NEUTRAL,
          textureId: rightTextureId,
          slot: 7,
          uvs: rightCorners.map(([, x, y]) => rightMap(x, y)),
        },
      ],
    },
  })
}

function paintedDocument(
  part: PartRecord,
  textures: readonly TextureRecord[] = [
    importedTexture(SIDE_TEXTURE_ID, 'bosozoku-camper-side', 16, 8),
  ],
): ProjectDocument {
  return createProject({
    id: 'project-painted',
    name: 'Painted',
    parts: [part],
    textures: textures.map((texture) => ({
      ...texture,
      ownerPartId: part.id,
    })),
  })
}

/** An affine-mapped grid part, such as the 12-face camper side. */
function affineGrid(
  id: string,
  columns: number,
  rows: number,
  textureId: string,
  map: UvMap,
): PartRecord {
  const vertexId = (x: number, y: number) => `${id}-v-${x}-${y}`
  const vertices = []
  for (let y = 0; y <= rows; y += 1) {
    for (let x = 0; x <= columns; x += 1) {
      vertices.push({ id: vertexId(x, y), position: { x, y, z: 0 } })
    }
  }

  const faces: Face[] = []
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      const corners = [
        [x, y],
        [x + 1, y],
        [x + 1, y + 1],
        [x, y + 1],
      ] as const
      faces.push({
        id: `${id}-face-${x}-${y}`,
        vertexIds: corners.map(([cx, cy]) => vertexId(cx, cy)),
        baseColor: NEUTRAL,
        textureId,
        slot: 5,
        uvs: corners.map(([cx, cy]) => map(cx, cy)),
      })
    }
  }

  return createPart({ id, name: id, mesh: { vertices, faces } })
}

function sampleFaceColor(
  document: ProjectDocument,
  part: PartRecord,
  face: Face,
  point: { x: number; y: number },
): readonly [number, number, number, number] | null {
  const positions = new Map(
    part.mesh.vertices.map((vertex) => [
      vertex.id,
      new Vector3(vertex.position.x, vertex.position.y, vertex.position.z),
    ]),
  )
  const corners = face.vertexIds.map((id) => positions.get(id)!)
  const normal = faceNormal(
    corners.map((corner) => ({ x: corner.x, y: corner.y, z: corner.z })),
  )
  if (normal === null) {
    return null
  }

  const target = new Vector3(point.x, point.y, 0)
  for (const [a, b, c] of triangulateFace(
    corners.map((corner) => ({ x: corner.x, y: corner.y, z: corner.z })),
    normal,
  )) {
    const triangle = new Triangle(corners[a], corners[b], corners[c])
    const weights = triangle.getBarycoord(target, new Vector3())
    if (
      weights === null ||
      weights.x < -1e-9 ||
      weights.y < -1e-9 ||
      weights.z < -1e-9
    ) {
      continue
    }

    if (face.textureId === null) {
      return face.baseColor
    }
    const texture = document.textures.find(
      (candidate) => candidate.id === face.textureId,
    )!
    const u =
      face.uvs[a].u * weights.x +
      face.uvs[b].u * weights.y +
      face.uvs[c].u * weights.z
    const v =
      face.uvs[a].v * weights.x +
      face.uvs[b].v * weights.y +
      face.uvs[c].v * weights.z
    const x = Math.min(texture.width - 1, Math.max(0, Math.floor(u * texture.width)))
    const y = Math.min(texture.height - 1, Math.max(0, Math.floor(v * texture.height)))
    const offset = (y * texture.width + x) * 4
    return [
      texture.pixels[offset],
      texture.pixels[offset + 1],
      texture.pixels[offset + 2],
      texture.pixels[offset + 3],
    ]
  }

  return null
}

function sampleFacesAt(
  document: ProjectDocument,
  part: PartRecord,
  faceIds: readonly string[],
  point: { x: number; y: number },
): readonly [number, number, number, number] {
  for (const id of faceIds) {
    const face = part.mesh.faces.find((candidate) => candidate.id === id)!
    const color = sampleFaceColor(document, part, face, point)
    if (color !== null) {
      return color
    }
  }
  throw new Error(`No face covers ${point.x},${point.y}`)
}

const SAMPLE_POINTS = [
  { x: 0.2, y: 0.2 },
  { x: 0.45, y: 0.8 },
  { x: 0.9, y: 0.5 },
  { x: 1.1, y: 0.5 },
  { x: 1.5, y: 0.25 },
  { x: 1.8, y: 0.9 },
]

describe('simplifyModel imported affine paint', () => {
  it('merges a split rectangle with affine imported UVs without resampling', () => {
    const start = paintedDocument(splitPaintedRectangle())
    const sourcePart = findPart(start, 'painted-rect')
    const sourceTextures = start.textures

    const result = simplifyModel(start, createPartViewState())
    assertValidProjectDocument(result.document)

    const part = findPart(result.document, 'painted-rect')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.vertices).toHaveLength(4)
    const joined = mappedFace(part, 'left-face')
    expect(joined.textureId).toBe(SIDE_TEXTURE_ID)
    expect(joined.slot).toBe(3)
    expect(result.faceRemap.get('right-face')).toBe('left-face')
    expect(result.document.textures).toEqual(sourceTextures)

    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    joined.vertexIds.forEach((id, index) => {
      const point = positions.get(id)!
      const expected = camperSideMap(point.x, point.y)
      expect(joined.uvs[index].u).toBeCloseTo(expected.u, 9)
      expect(joined.uvs[index].v).toBeCloseTo(expected.v, 9)
    })

    for (const point of SAMPLE_POINTS) {
      const before = sampleFacesAt(
        start,
        sourcePart,
        ['left-face', 'right-face'],
        point,
      )
      expect(sampleFaceColor(result.document, part, joined, point)).toEqual(before)
    }

    const rerun = simplifyModel(result.document, createPartViewState())
    expect(rerun.changed).toBe(false)
    expect(rerun.document).toBe(result.document)
  })

  it('keeps different textures, non-affine UVs and UV seams separate', () => {
    const other = importedTexture('tex-other', 'other', 16, 8)
    const differentTexture = paintedDocument(
      splitPaintedRectangle({
        leftTextureId: SIDE_TEXTURE_ID,
        rightTextureId: 'tex-other',
      }),
      [importedTexture(SIDE_TEXTURE_ID, 'side', 16, 8), other],
    )
    const nonAffine = paintedDocument(
      splitPaintedRectangle({
        rightMap: (x, y) => {
          const mapped = camperSideMap(x, y)
          return x === 2 && y === 1
            ? { u: mapped.u + 0.08, v: mapped.v }
            : mapped
        },
      }),
    )
    const seam = paintedDocument(
      splitPaintedRectangle({
        rightMap: (x, y) => {
          const mapped = camperSideMap(x, y)
          return { u: mapped.u + 0.3, v: mapped.v }
        },
      }),
    )

    for (const document of [differentTexture, nonAffine, seam]) {
      const result = simplifyModel(document, createPartViewState())
      expect(result.changed).toBe(false)
      expect(findPart(result.document, 'painted-rect').mesh.faces).toHaveLength(2)
    }
  })

  it('merges solid faces only with exactly equal base colours', () => {
    const equal = simplifyModel(
      documentWith(splitRectangle(false)),
      createPartViewState(),
    )
    const solid = findPart(equal.document, 'rect').mesh.faces[0]
    expect(equal.changed).toBe(true)
    expect(solid.textureId).toBeNull()
    expect(solid.slot).toBeNull()
    expect(solid.uvs).toBeNull()

    const split = splitRectangle(false)
    const different = createProject({
      id: 'project-different-colors',
      name: 'Different colours',
      parts: [
        {
          ...split,
          mesh: {
            ...split.mesh,
            faces: split.mesh.faces.map((face, index) =>
              index === 1
                ? { ...face, baseColor: INK }
                : face,
            ),
          },
        },
      ],
    })
    const result = simplifyModel(different, createPartViewState())
    expect(result.changed).toBe(false)
    expect(findPart(result.document, 'rect').mesh.faces).toHaveLength(2)
  })

  it('merges the 12-face camper side with raw clamp UVs preserved', () => {
    const side = affineGrid(
      'camper-side',
      6,
      2,
      SIDE_TEXTURE_ID,
      camperSideMap,
    )
    const start = paintedDocument(side, [
      importedTexture(SIDE_TEXTURE_ID, 'bosozoku-camper-side', 512, 256),
    ])
    const result = simplifyModel(start, createPartViewState())
    assertValidProjectDocument(result.document)

    const part = findPart(result.document, 'camper-side')
    expect(part.mesh.faces).toHaveLength(1)
    expect(result.removedFaces).toBe(11)
    const joined = mappedFace(part, 'camper-side-face-0-0')
    expect(joined.textureId).toBe(SIDE_TEXTURE_ID)
    expect(result.document.textures).toEqual(start.textures)

    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    joined.vertexIds.forEach((id, index) => {
      const point = positions.get(id)!
      const expected = camperSideMap(point.x, point.y)
      expect(joined.uvs[index].u).toBeCloseTo(expected.u, 9)
      expect(joined.uvs[index].v).toBeCloseTo(expected.v, 9)
    })
    expect(joined.uvs.some((uv) => uv.u < 0 || uv.u > 1)).toBe(true)
    expect(joined.uvs.some((uv) => uv.v < 0 || uv.v > 1)).toBe(true)
  })

  it('merges the front full 0-1 UV pair and round-trips through the archive', () => {
    const front = affineGrid(
      'camper-front',
      2,
      1,
      FRONT_TEXTURE_ID,
      camperFrontMap,
    )
    const start = paintedDocument(front, [
      importedTexture(FRONT_TEXTURE_ID, 'bosozoku-camper-front', 8, 4),
    ])
    const result = simplifyModel(start, createPartViewState())
    const reopened = decodeProjectArchive(encodeProjectArchive(result.document))
    assertValidProjectDocument(reopened)

    const part = findPart(reopened, 'camper-front')
    expect(part.mesh.faces).toHaveLength(1)
    const joined = mappedFace(part, 'camper-front-face-0-0')
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    joined.vertexIds.forEach((id, index) => {
      const point = positions.get(id)!
      expect(joined.uvs[index].u).toBeCloseTo(point.x / 2, 9)
      expect(joined.uvs[index].v).toBeCloseTo(point.y, 9)
    })
    expect(
      part.mesh.faces.every((face) => face.textureId === FRONT_TEXTURE_ID),
    ).toBe(true)
    expect(reopened.textures[0].pixels).toEqual(start.textures[0].pixels)
  })
})

describe('runSimplifyModelAction imported paint', () => {
  it('merges imported faces and packs them into one undoable sheet', () => {
    const start = paintedDocument(splitPaintedRectangle())
    const session = new EditorSession(start)

    const result = runSimplifyModelAction({
      session,
      viewState: createPartViewState(),
    })

    expect(result.applied).toBe(true)
    expect(result.result?.removedFaces).toBe(1)
    expect(result.report?.sourceRegions).toBe(1)
    expect(result.report?.solidIslands).toBe(0)
    expect(result.report?.inScopeFaces).toBe(1)
    expect(result.status).toContain('removed 1 face')
    expect(result.status).toContain(
      `${result.report!.width}x${result.report!.height} sheet`,
    )

    const part = findPart(session.document, 'painted-rect')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.faces[0].textureId).toBe(
      result.report!.sheetTextureId,
    )
    const sheet = session.document.textures.find(
      (texture) => texture.id === result.report!.sheetTextureId,
    )
    expect(sheet?.source?.name).toBe('Packed simplify sheet')

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})
