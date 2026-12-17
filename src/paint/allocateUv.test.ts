import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type SolidFace,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import { pullFace } from '../editor/pullFace'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  PROJECT_ATLAS_TEXTURE_ID,
  allocateUv,
  allocateUvEdit,
  isProjectAtlasTexture,
  projectAtlasPageIndex,
  projectAtlasTextureId,
  paintSlotLocation,
  type PaintRegionAllocation,
} from './allocateUv'

const NEUTRAL: Rgba = [200, 200, 200, 255]

function boxDocument(): ProjectDocument {
  const mesh = createBoxMesh({ idPrefix: 'box', baseColor: NEUTRAL })
  const part = createPart({ id: 'box', name: 'Box', mesh })
  return createProject({
    id: 'project-box',
    name: 'Boxes',
    parts: [part],
  })
}

function authoredBoxDocument(
  faceId: string,
): ProjectDocument {
  const document = boxDocument()
  return {
    ...document,
    materials: [
      { id: 'mat-steel', name: 'Steel', color: [100, 110, 120, 255] },
    ],
    parts: document.parts.map((part) =>
      part.id !== 'box'
        ? part
        : {
            ...part,
            mesh: {
              ...part.mesh,
              faces: part.mesh.faces.map((face) =>
                face.id === faceId
                  ? {
                      ...face,
                      materialId: 'mat-steel',
                      emissive: [0.2, 0.4, 0.6] as [number, number, number],
                    }
                  : face,
              ),
            },
          },
    ),
  }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findFace(part: PartRecord, faceId: string): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`missing face ${faceId}`)
  }
  return face
}

function mappedFaces(part: PartRecord): MappedFace[] {
  return part.mesh.faces.filter(
    (face): face is MappedFace => face.textureId !== null,
  )
}

function findTexture(
  document: ProjectDocument,
  textureId: string,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function slotPixels(
  texture: TextureRecord,
  slot: number,
): Uint8Array {
  const location = paintSlotLocation(slot)
  const pixels = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)

  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const source =
      ((location.y + row) * PAINT_PAGE_WIDTH + location.x) * 4
    pixels.set(
      texture.pixels.subarray(source, source + PAINT_SLOT_SIZE * 4),
      row * PAINT_SLOT_SIZE * 4,
    )
  }

  return pixels
}

function fillSlot(
  document: ProjectDocument,
  textureId: string,
  slot: number,
  color: Rgba,
): ProjectDocument {
  const location = paintSlotLocation(slot)
  return {
    ...document,
    textures: document.textures.map((texture) => {
      if (texture.id !== textureId) {
        return texture
      }

      const pixels = texture.pixels.slice()
      for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
        for (let column = 0; column < PAINT_SLOT_SIZE; column += 1) {
          const byte =
            ((location.y + row) * PAINT_PAGE_WIDTH + location.x + column) * 4
          pixels[byte] = color[0]
          pixels[byte + 1] = color[1]
          pixels[byte + 2] = color[2]
          pixels[byte + 3] = color[3]
        }
      }

      return { ...texture, pixels }
    }),
  }
}

function rectOf(allocation: PaintRegionAllocation): {
  left: number
  top: number
  right: number
  bottom: number
} {
  return {
    left: allocation.x,
    top: allocation.y,
    right: allocation.x + PAINT_SLOT_SIZE,
    bottom: allocation.y + PAINT_SLOT_SIZE,
  }
}

function rectanglesOverlap(
  left: PaintRegionAllocation,
  right: PaintRegionAllocation,
): boolean {
  const a = rectOf(left)
  const b = rectOf(right)
  return (
    a.left < b.right &&
    b.left < a.right &&
    a.top < b.bottom &&
    b.top < a.bottom
  )
}

function expectUvsInsideSlot(
  uvs: readonly Uv[],
  allocation: PaintRegionAllocation,
): void {
  for (const uv of uvs) {
    expect(uv.u * PAINT_PAGE_WIDTH).toBeGreaterThanOrEqual(
      allocation.x + 0.5,
    )
    expect(uv.u * PAINT_PAGE_WIDTH).toBeLessThanOrEqual(
      allocation.x + PAINT_SLOT_SIZE - 0.5,
    )
    expect(uv.v * PAINT_PAGE_HEIGHT).toBeGreaterThanOrEqual(
      allocation.y + 0.5,
    )
    expect(uv.v * PAINT_PAGE_HEIGHT).toBeLessThanOrEqual(
      allocation.y + PAINT_SLOT_SIZE - 0.5,
    )
  }
}

function expectSlotFilled(
  texture: TextureRecord,
  slot: number,
  color: Rgba,
): void {
  const pixels = slotPixels(texture, slot)
  for (let index = 0; index < pixels.length; index += 4) {
    expect(Array.from(pixels.slice(index, index + 4))).toEqual([
      color[0],
      color[1],
      color[2],
      color[3],
    ])
  }
}

describe('allocateUv', () => {
  it('gives a box six nonoverlapping paint regions on the shared 256 x 265 atlas', () => {
    const start = boxDocument()
    const box = findPart(start, 'box')

    const result = allocateUv(
      start,
      'box',
      box.mesh.faces.map((face) => face.id),
    )

    assertValidProjectDocument(result.document)
    expect(result.document.textures).toHaveLength(1)
    expect(result.allocations).toHaveLength(6)
    expect(result.allocations.map((allocation) => allocation.slot)).toEqual([
      0, 1, 2, 3, 4, 5,
    ])

    const texture = result.document.textures[0]
    expect(texture.id).toBe(projectAtlasTextureId(0))
    expect(texture.id).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(texture.ownerPartId).toBe('box')
    expect(texture.width).toBe(256)
    expect(texture.height).toBe(265)
    expect(texture.pixels).toHaveLength(256 * 265 * 4)

    for (let index = 0; index < result.allocations.length; index += 1) {
      const allocation = result.allocations[index]
      expect(allocation.textureId).toBe(texture.id)
      expect(allocation.pageIndex).toBe(0)
      expect(allocation.localSlot).toBe(index)
      expect(allocation.column).toBe(index)
      expect(allocation.row).toBe(0)
      expectUvsInsideSlot(allocation.uvs, allocation)
      expectSlotFilled(texture, allocation.slot, NEUTRAL)

      for (
        let otherIndex = index + 1;
        otherIndex < result.allocations.length;
        otherIndex += 1
      ) {
        expect(
          rectanglesOverlap(allocation, result.allocations[otherIndex]),
        ).toBe(false)
      }
    }

    const mapped = mappedFaces(findPart(result.document, 'box'))
    expect(mapped).toHaveLength(6)
    mapped.forEach((face, index) => {
      expect(face.textureId).toBe(texture.id)
      expect(face.slot).toBe(index)
      expect(face.uvs).toHaveLength(face.vertexIds.length)
      expectUvsInsideSlot(face.uvs, result.allocations[index])
    })

    // The page starts transparent outside the allocated slots.
    expect(Array.from(texture.pixels.slice(0, 4))).toEqual([200, 200, 200, 255])
    expect(
      Array.from(
        texture.pixels.slice(256 * PAINT_PAGE_WIDTH * 4, 256 * PAINT_PAGE_WIDTH * 4 + 4),
      ),
    ).toEqual([0, 0, 0, 0])
  })

  it('preserves the named material binding and emissive carrier when mapping a solid face', () => {
    const faceId = boxDocument().parts[0].mesh.faces[0].id
    const start = authoredBoxDocument(faceId)

    const result = allocateUv(start, 'box', [faceId])

    assertValidProjectDocument(result.document)
    const mapped = findFace(findPart(result.document, 'box'), faceId)
    expect(mapped.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(mapped.slot).not.toBeNull()
    expect(mapped.materialId).toBe('mat-steel')
    expect(mapped.emissive).toEqual([0.2, 0.4, 0.6])
  })

  it('preserves the named material binding and emissive carrier through allocateUvEdit', () => {
    const faceId = boxDocument().parts[0].mesh.faces[0].id
    const start = authoredBoxDocument(faceId)
    const session = new EditorSession(start)

    expect(session.apply(allocateUvEdit('box', [faceId]))).toBe(true)

    const mapped = findFace(findPart(session.document, 'box'), faceId)
    expect(mapped.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(mapped.materialId).toBe('mat-steel')
    expect(mapped.emissive).toEqual([0.2, 0.4, 0.6])
  })

  it('preserves a painted cap, its UVs and neighbours when new sides are allocated', () => {
    const start = boxDocument()
    const box = findPart(start, 'box')
    const first = allocateUv(
      start,
      'box',
      box.mesh.faces.map((face) => face.id),
    )

    const top = findFace(findPart(first.document, 'box'), 'box-face-top') as MappedFace
    const capColor: Rgba = [12, 34, 56, 255]
    const painted = fillSlot(
      first.document,
      top.textureId,
      top.slot,
      capColor,
    )

    const beforePull = findPart(painted, 'box')
    const beforeCap = findFace(beforePull, 'box-face-top') as MappedFace
    const beforeCapPixels = slotPixels(
      findTexture(painted, beforeCap.textureId),
      beforeCap.slot,
    )
    const neighbourIds = [
      'box-face-bottom',
      'box-face-front',
      'box-face-back',
      'box-face-right',
      'box-face-left',
    ]
    const beforeNeighbours = new Map(
      neighbourIds.map((faceId) => [
        faceId,
        findFace(beforePull, faceId) as MappedFace,
      ]),
    )
    const beforeNeighbourPixels = new Map(
      [...beforeNeighbours.values()].map((face) => [
        face.id,
        slotPixels(findTexture(painted, face.textureId), face.slot),
      ]),
    )

    const pulled = pullFace(painted, 'box', 'box-face-top', 0.5)
    const allocated = allocateUv(
      pulled.document,
      'box',
      pulled.sideFaceIds,
    )

    assertValidProjectDocument(allocated.document)
    const afterBox = findPart(allocated.document, 'box')
    const afterCap = findFace(afterBox, 'box-face-top') as MappedFace
    const afterTexture = findTexture(allocated.document, afterCap.textureId)

    // The cap keeps its slot, texture and exact per-corner UVs; only its
    // corner vertex ids moved with the pull.
    expect(afterCap.textureId).toBe(beforeCap.textureId)
    expect(afterCap.slot).toBe(beforeCap.slot)
    expect(afterCap.uvs).toEqual(beforeCap.uvs)
    expect(Array.from(slotPixels(afterTexture, afterCap.slot))).toEqual(
      Array.from(beforeCapPixels),
    )

    // Existing neighbours are untouched by the side allocation.
    for (const faceId of neighbourIds) {
      const before = beforeNeighbours.get(faceId)!
      const after = findFace(afterBox, faceId) as MappedFace
      expect(after).toEqual(before)
      expect(Array.from(slotPixels(afterTexture, after.slot))).toEqual(
        Array.from(beforeNeighbourPixels.get(faceId)!),
      )
    }

    expect(allocated.allocations).toHaveLength(4)
    const existingSlots = new Set(
      mappedFaces(afterBox)
        .filter((face) => !pulled.sideFaceIds.includes(face.id))
        .map((face) => face.slot),
    )
    for (const allocation of allocated.allocations) {
      expect(existingSlots.has(allocation.slot)).toBe(false)
      existingSlots.add(allocation.slot)
      expectSlotFilled(afterTexture, allocation.slot, NEUTRAL)
      expectUvsInsideSlot(allocation.uvs, allocation)
      const side = findFace(afterBox, allocation.faceId) as MappedFace
      expect(side.textureId).toBe(afterTexture.id)
      expect(side.slot).toBe(allocation.slot)
      expect(side.uvs).toEqual(allocation.uvs)
    }

    // No two of the ten regions overlap.
    const all = mappedFaces(afterBox).map((face) => {
      const location = paintSlotLocation(face.slot)
      return {
        faceId: face.id,
        textureId: face.textureId,
        slot: face.slot,
        pageIndex: location.pageIndex,
        localSlot: location.localSlot,
        column: location.column,
        row: location.row,
        x: location.x,
        y: location.y,
        uvs: face.uvs,
      } satisfies PaintRegionAllocation
    })
    for (let left = 0; left < all.length; left += 1) {
      for (let right = left + 1; right < all.length; right += 1) {
        expect(rectanglesOverlap(all[left], all[right])).toBe(false)
      }
    }
  })

  it('appends a shared overflow page when the atlas fills', () => {
    const vertices = [
      { id: 'many-a', position: { x: 0, y: 0, z: 0 } },
      { id: 'many-b', position: { x: 1, y: 0, z: 0 } },
      { id: 'many-c', position: { x: 0, y: 1, z: 0 } },
    ]
    const faces: SolidFace[] = Array.from({ length: 65 }, (_, index) => ({
      id: `many-face-${index}`,
      vertexIds: ['many-a', 'many-b', 'many-c'],
      baseColor: [10 + index, 20, 30, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }))
    const part = createPart({
      id: 'many',
      name: 'Many faces',
      mesh: { vertices, faces },
    })
    const start = createProject({
      id: 'project-many',
      name: 'Many',
      parts: [part],
    })

    const result = allocateUv(
      start,
      'many',
      faces.map((face) => face.id),
    )

    assertValidProjectDocument(result.document)
    expect(result.document.textures).toHaveLength(2)
    expect(result.allocations).toHaveLength(65)

    const firstPage = result.document.textures[0]
    const secondPage = result.document.textures[1]
    for (const page of [firstPage, secondPage]) {
      expect(page.width).toBe(256)
      expect(page.height).toBe(265)
      expect(page.pixels).toHaveLength(256 * 265 * 4)
      expect(page.ownerPartId).toBe('many')
    }
    expect(firstPage.id).toBe(projectAtlasTextureId(0))
    expect(secondPage.id).toBe(projectAtlasTextureId(1))

    const firstPageAllocations = result.allocations.slice(0, 64)
    const secondPageAllocations = result.allocations.slice(64)
    expect(
      firstPageAllocations.map((allocation) => allocation.slot),
    ).toEqual(Array.from({ length: 64 }, (_, index) => index))
    expect(
      firstPageAllocations.every(
        (allocation) =>
          allocation.pageIndex === 0 &&
          allocation.textureId === firstPage.id,
      ),
    ).toBe(true)

    expect(secondPageAllocations).toHaveLength(1)
    expect(secondPageAllocations[0].slot).toBe(64)
    expect(secondPageAllocations[0].localSlot).toBe(0)
    expect(secondPageAllocations[0].pageIndex).toBe(1)
    expect(secondPageAllocations[0].textureId).toBe(secondPage.id)
    expect(secondPageAllocations[0].column).toBe(0)
    expect(secondPageAllocations[0].row).toBe(0)
    expectUvsInsideSlot(
      secondPageAllocations[0].uvs,
      secondPageAllocations[0],
    )

    // Every slot on page one is painted; only slot zero on page two is.
    for (let slot = 0; slot < 64; slot += 1) {
      expectSlotFilled(firstPage, slot, faces[slot].baseColor)
    }
    expectSlotFilled(secondPage, 0, faces[64].baseColor)
    expect(Array.from(slotPixels(secondPage, 1))).toEqual(
      new Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4).fill(0),
    )

    const mapped = mappedFaces(findPart(result.document, 'many'))
    expect(mapped).toHaveLength(65)
    expect(mapped[64].slot).toBe(64)
    expect(mapped[64].textureId).toBe(secondPage.id)
  })

  it('projects a very large valid face without a spread stack overflow', () => {
    const cornerCount = 140_000
    const vertices = Array.from({ length: cornerCount }, (_, index) => {
      const angle = (2 * Math.PI * index) / cornerCount
      return {
        id: `ring-${index}`,
        position: { x: Math.cos(angle), y: Math.sin(angle), z: 0 },
      }
    })
    const face: SolidFace = {
      id: 'ring-face',
      vertexIds: vertices.map((vertex) => vertex.id),
      baseColor: NEUTRAL,
      textureId: null,
      slot: null,
      uvs: null,
    }
    const part = createPart({
      id: 'ring',
      name: 'Ring',
      mesh: { vertices, faces: [face] },
    })
    const start = createProject({
      id: 'project-ring',
      name: 'Ring',
      parts: [part],
    })

    const result = allocateUv(start, 'ring', [face.id])

    expect(result.allocations).toHaveLength(1)
    expect(result.document.textures).toHaveLength(1)
    const mapped = findFace(findPart(result.document, 'ring'), face.id) as MappedFace
    expect(mapped.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(mapped.slot).toBe(0)
    expect(mapped.uvs).toHaveLength(cornerCount)
  })

  it('shares one atlas across parts without moving earlier mappings or pixels', () => {
    const partA = createPart({
      id: 'box-a',
      name: 'Box A',
      mesh: createBoxMesh({ idPrefix: 'box-a', baseColor: NEUTRAL }),
    })
    const partB = createPart({
      id: 'box-b',
      name: 'Box B',
      mesh: createBoxMesh({ idPrefix: 'box-b', baseColor: NEUTRAL }),
    })
    const start = createProject({
      id: 'project-shared',
      name: 'Shared atlas',
      parts: [partA, partB],
    })

    const first = allocateUv(
      start,
      'box-a',
      partA.mesh.faces.map((face) => face.id),
    )
    const atlasId = first.document.textures[0].id
    expect(atlasId).toBe(PROJECT_ATLAS_TEXTURE_ID)

    const firstFace = mappedFaces(findPart(first.document, 'box-a'))[0]
    const paintedColor: Rgba = [9, 8, 7, 255]
    const painted = fillSlot(
      first.document,
      atlasId,
      firstFace.slot,
      paintedColor,
    )
    const paintedPixels = slotPixels(findTexture(painted, atlasId), firstFace.slot)
    const beforeFaces = new Map(
      mappedFaces(findPart(painted, 'box-a')).map((face) => [face.id, face]),
    )

    const second = allocateUv(
      painted,
      'box-b',
      partB.mesh.faces.map((face) => face.id),
    )

    assertValidProjectDocument(second.document)
    expect(second.document.textures).toHaveLength(1)
    expect(second.document.textures[0].id).toBe(atlasId)
    expect(second.allocations.map((allocation) => allocation.slot)).toEqual([
      6, 7, 8, 9, 10, 11,
    ])
    for (const allocation of second.allocations) {
      expect(allocation.textureId).toBe(atlasId)
    }

    // The first part's slots, UVs and painted pixels are byte-for-byte intact.
    const afterA = mappedFaces(findPart(second.document, 'box-a'))
    expect(afterA).toHaveLength(6)
    for (const face of afterA) {
      expect(face).toEqual(beforeFaces.get(face.id))
    }
    const afterAtlas = findTexture(second.document, atlasId)
    expect(Array.from(slotPixels(afterAtlas, firstFace.slot))).toEqual(
      Array.from(paintedPixels),
    )

    // Both parts now render from the one shared atlas.
    for (const partId of ['box-a', 'box-b']) {
      for (const face of mappedFaces(findPart(second.document, partId))) {
        expect(face.textureId).toBe(atlasId)
      }
    }
  })

  it('adds a shared atlas to a legacy multi-image document without reusing legacy pages', () => {
    const legacyPixels = new Uint8Array(
      PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4,
    )
    legacyPixels.set([11, 22, 33, 255], 0)
    legacyPixels.set([44, 55, 66, 128], 4)
    const legacyTexture: TextureRecord = {
      id: 'legacy-wall-texture',
      ownerPartId: 'legacy-wall',
      width: PAINT_PAGE_WIDTH,
      height: PAINT_PAGE_HEIGHT,
      pixels: legacyPixels,
    }
    const mappedFace: MappedFace = {
      id: 'legacy-face-mapped',
      vertexIds: ['legacy-v0', 'legacy-v1', 'legacy-v2', 'legacy-v3'],
      baseColor: [180, 170, 150, 255],
      textureId: legacyTexture.id,
      slot: 5,
      uvs: [
        { u: 0.1, v: 0.1 },
        { u: 0.6, v: 0.1 },
        { u: 0.6, v: 0.6 },
        { u: 0.1, v: 0.6 },
      ],
    }
    const solidFace: SolidFace = {
      id: 'legacy-face-solid',
      vertexIds: ['legacy-v0', 'legacy-v1', 'legacy-v4'],
      baseColor: [20, 40, 60, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    const part = createPart({
      id: 'legacy-wall',
      name: 'Legacy wall',
      mesh: {
        vertices: [
          { id: 'legacy-v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'legacy-v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'legacy-v2', position: { x: 1, y: 1, z: 0 } },
          { id: 'legacy-v3', position: { x: 0, y: 1, z: 0 } },
          { id: 'legacy-v4', position: { x: 2, y: 0.5, z: 0 } },
        ],
        faces: [mappedFace, solidFace],
      },
    })
    const start = createProject({
      id: 'project-legacy',
      name: 'Legacy multi-image',
      parts: [part],
      textures: [legacyTexture],
    })

    const result = allocateUv(start, 'legacy-wall', [solidFace.id])

    assertValidProjectDocument(result.document)
    expect(result.document.textures).toHaveLength(2)
    // Existing legacy data is the same object, not a re-encoded page.
    expect(result.document.textures[0]).toBe(legacyTexture)
    expect(result.document.textures[1].id).toBe(PROJECT_ATLAS_TEXTURE_ID)

    const afterPart = findPart(result.document, 'legacy-wall')
    expect(findFace(afterPart, mappedFace.id)).toBe(mappedFace)
    const afterSolid = findFace(afterPart, solidFace.id) as MappedFace
    expect(afterSolid.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(afterSolid.slot).toBe(0)
    expect(result.allocations.map((allocation) => allocation.slot)).toEqual([0])

    // The legacy page's free slot 6 was not reused.
    const atlas = findTexture(result.document, PROJECT_ATLAS_TEXTURE_ID)
    expectSlotFilled(atlas, 0, solidFace.baseColor)
    expect(result.document.textures[0].pixels).toBe(legacyPixels)
    expect(Array.from(legacyPixels.slice(0, 8))).toEqual([
      11, 22, 33, 255, 44, 55, 66, 128,
    ])
  })

  it('keeps an explicit imported image with an atlas-like id as an image', () => {
    const importedPixels = new Uint8Array(64 * 64 * 4)
    importedPixels.fill(7)
    importedPixels.set([1, 2, 3, 4], 0)
    importedPixels.set([5, 6, 7, 8], importedPixels.length - 4)
    const imported: TextureRecord = {
      id: PROJECT_ATLAS_TEXTURE_ID,
      ownerPartId: 'box',
      width: 64,
      height: 64,
      kind: 'imported',
      source: {
        name: 'Atlas-looking import',
        uri: null,
        mimeType: 'image/png',
        width: 64,
        height: 64,
        wrap: 'clamp',
      },
      pixels: importedPixels,
    }
    const base = boxDocument()
    const start: ProjectDocument = { ...base, textures: [imported] }
    const box = findPart(start, 'box')

    const result = allocateUv(
      start,
      'box',
      box.mesh.faces.map((face) => face.id),
    )

    assertValidProjectDocument(result.document)
    expect(result.document.textures).toHaveLength(2)
    // The imported record and its exact bytes are never reused or rewritten.
    expect(result.document.textures[0]).toBe(imported)
    expect(result.document.textures[0].pixels).toBe(importedPixels)
    expect(Array.from(importedPixels.slice(0, 4))).toEqual([1, 2, 3, 4])
    expect(Array.from(importedPixels.slice(-4))).toEqual([5, 6, 7, 8])

    const pageId = projectAtlasTextureId(1)
    expect(pageId).toBe(`${PROJECT_ATLAS_TEXTURE_ID}-page-2`)
    expect(result.document.textures[1].id).toBe(pageId)
    expect(projectAtlasPageIndex(imported)).toBeNull()
    expect(isProjectAtlasTexture(imported)).toBe(false)
    expect(result.allocations.map((allocation) => allocation.textureId)).toEqual(
      new Array(6).fill(pageId),
    )
    expect(result.allocations.map((allocation) => allocation.slot)).toEqual([
      64, 65, 66, 67, 68, 69,
    ])
    expect(result.allocations.every((allocation) => allocation.pageIndex === 1))
      .toBe(true)
  })

  it('fills free slots without moving existing allocations', () => {
    const start = boxDocument()
    const box = findPart(start, 'box')
    const faceIds = box.mesh.faces.map((face) => face.id)
    const paintedColor: Rgba = [1, 2, 3, 255]

    const first = allocateUv(start, 'box', [faceIds[0]])
    const firstFace = findFace(findPart(first.document, 'box'), faceIds[0]) as MappedFace
    const painted = fillSlot(
      first.document,
      firstFace.textureId,
      firstFace.slot,
      paintedColor,
    )
    const paintedPixels = slotPixels(
      findTexture(painted, firstFace.textureId),
      firstFace.slot,
    )

    const second = allocateUv(painted, 'box', [faceIds[1], faceIds[2]])
    const secondFace = findFace(findPart(second.document, 'box'), faceIds[0]) as MappedFace
    const texture = findTexture(second.document, secondFace.textureId)

    expect(second.allocations.map((allocation) => allocation.slot)).toEqual([
      1, 2,
    ])
    expect(secondFace).toEqual(firstFace)
    expect(Array.from(slotPixels(texture, firstFace.slot))).toEqual(
      Array.from(paintedPixels),
    )
  })

  it('applies and undoes through the editor session as one step', () => {
    const start = boxDocument()
    const box = findPart(start, 'box')
    const faceIds = box.mesh.faces.map((face) => face.id)
    const session = new EditorSession(start)

    expect(session.apply(allocateUvEdit('box', faceIds))).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(mappedFaces(findPart(session.document, 'box'))).toHaveLength(6)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

describe('allocateUv validation', () => {
  it('rejects empty, duplicate, unknown and already mapped faces', () => {
    const start = boxDocument()
    const box = findPart(start, 'box')
    const faceIds = box.mesh.faces.map((face) => face.id)

    expect(() => allocateUv(start, 'box', [])).toThrow('empty face selection')
    expect(() =>
      allocateUv(start, 'box', [faceIds[0], faceIds[0]]),
    ).toThrow('duplicate face ids')
    expect(() => allocateUv(start, 'box', ['missing'])).toThrow(
      'unknown face',
    )
    expect(() => allocateUv(start, 'missing', [faceIds[0]])).toThrow(
      'unknown part',
    )

    const mapped = allocateUv(start, 'box', [faceIds[0]])
    expect(() => allocateUv(mapped.document, 'box', [faceIds[0]])).toThrow(
      'already mapped',
    )
  })

  it('rejects degenerate faces before changing the document', () => {
    const part = createPart({
      id: 'flat',
      name: 'Flat',
      mesh: {
        vertices: [
          { id: 'flat-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'flat-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'flat-c', position: { x: 2, y: 0, z: 0 } },
        ],
        faces: [
          {
            id: 'flat-face',
            vertexIds: ['flat-a', 'flat-b', 'flat-c'],
            baseColor: NEUTRAL,
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const start = createProject({
      id: 'project-flat',
      name: 'Flat',
      parts: [part],
    })

    expect(() => allocateUv(start, 'flat', ['flat-face'])).toThrow(
      'degenerate',
    )
    expect(start.textures).toEqual([])
    expect(findPart(start, 'flat').mesh.faces[0]).toEqual(part.mesh.faces[0])
  })
})
