import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import { DEFAULT_HISTORY_LABEL, EditorSession } from '../editor/session'
import { PAINT_PAGE_HEIGHT, PAINT_PAGE_WIDTH } from './allocateUv'
import { slotPixelRect } from './pixelCoordinates'
import {
  beginStroke,
  type StrokeSample,
} from './stroke'

const FACE_A_COLOR: Rgba = [200, 40, 40, 255]
const FACE_B_COLOR: Rgba = [40, 80, 220, 255]
const INK: Rgba = [10, 220, 30, 255]
const QUAD_UVS: Uv[] = [
  { u: 0, v: 0 },
  { u: 1, v: 0 },
  { u: 1, v: 1 },
  { u: 0, v: 1 },
]

interface Fixture {
  document: ProjectDocument
  faceA: MappedFace
  faceB: MappedFace
  textures: Record<string, TextureRecord>
}

function emptyPage(id: string): TextureRecord {
  return {
    id,
    ownerPartId: 'part-paint',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels: new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4),
  }
}

function fillSlot(
  texture: TextureRecord,
  slot: number,
  color: Rgba,
): TextureRecord {
  const pixels = texture.pixels.slice()
  const rect = slotPixelRect(slot)

  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const offset = (y * texture.width + x) * 4
      pixels[offset] = color[0]
      pixels[offset + 1] = color[1]
      pixels[offset + 2] = color[2]
      pixels[offset + 3] = color[3]
    }
  }

  return { ...texture, pixels }
}

function quadVertices(prefix: string): Array<{
  id: string
  position: { x: number; y: number; z: number }
}> {
  return [
    { id: `${prefix}-0`, position: { x: 0, y: 0, z: 0 } },
    { id: `${prefix}-1`, position: { x: 1, y: 0, z: 0 } },
    { id: `${prefix}-2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${prefix}-3`, position: { x: 0, y: 1, z: 0 } },
  ]
}

function quadFace(
  id: string,
  vertexPrefix: string,
  baseColor: Rgba,
  textureId: string,
  slot: number,
): MappedFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${vertexPrefix}-${corner}`),
    baseColor,
    textureId,
    slot,
    uvs: QUAD_UVS,
  }
}

function buildFixture(
  textureList: TextureRecord[],
  faceA: MappedFace,
  faceB: MappedFace,
): Fixture {
  const part = createPart({
    id: 'part-paint',
    name: 'Paint target',
    mesh: {
      vertices: [...quadVertices('a'), ...quadVertices('b')],
      faces: [faceA, faceB],
    },
  })

  return {
    document: createProject({
      id: 'project-paint',
      name: 'Paint fixture',
      parts: [part],
      textures: textureList,
    }),
    faceA,
    faceB,
    textures: Object.fromEntries(
      textureList.map((texture) => [texture.id, texture]),
    ),
  }
}

/** Two faces whose slots sit at opposite corners of one 256 x 265 page. */
function createTwoFaceDocument(): Fixture {
  let atlas = emptyPage('atlas')
  atlas = fillSlot(atlas, 0, FACE_A_COLOR)
  atlas = fillSlot(atlas, 63, FACE_B_COLOR)

  return buildFixture(
    [atlas],
    quadFace('face-a', 'a', FACE_A_COLOR, 'atlas', 0),
    quadFace('face-b', 'b', FACE_B_COLOR, 'atlas', 63),
  )
}

/** Two faces on different texture pages, with slot 64 opening page two. */
function createTwoPageDocument(): Fixture {
  const pageOne = fillSlot(emptyPage('page-one'), 0, FACE_A_COLOR)
  const pageTwo = fillSlot(emptyPage('page-two'), 0, FACE_B_COLOR)

  return buildFixture(
    [pageOne, pageTwo],
    quadFace('face-a', 'a', FACE_A_COLOR, 'page-one', 0),
    quadFace('face-b', 'b', FACE_B_COLOR, 'page-two', 64),
  )
}

function sampleAt(face: MappedFace, x: number, y: number): StrokeSample {
  return {
    textureId: face.textureId,
    slot: face.slot,
    faceId: face.id,
    x,
    y,
  }
}

function slotPoint(slot: number, offsetX: number, offsetY: number) {
  const rect = slotPixelRect(slot)
  return { x: rect.x + offsetX, y: rect.y + offsetY }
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

function changedPixelOffsets(
  before: Uint8Array,
  after: Uint8Array,
): number[] {
  const offsets: number[] = []
  for (let offset = 0; offset < before.length; offset += 4) {
    if (
      before[offset] !== after[offset] ||
      before[offset + 1] !== after[offset + 1] ||
      before[offset + 2] !== after[offset + 2] ||
      before[offset + 3] !== after[offset + 3]
    ) {
      offsets.push(offset)
    }
  }
  return offsets
}

function pixelOffset(texture: TextureRecord, x: number, y: number): number {
  return (y * texture.width + x) * 4
}

function pixelAt(
  texture: TextureRecord,
  x: number,
  y: number,
): number[] {
  const offset = pixelOffset(texture, x, y)
  return Array.from(texture.pixels.slice(offset, offset + 4))
}

function expectNoChangeBetween(
  before: Uint8Array,
  after: Uint8Array,
  allowedOffsets: readonly number[],
): void {
  const allowed = new Set(allowedOffsets)
  const mismatched: number[] = []
  for (let offset = 0; offset < before.length; offset += 4) {
    if (allowed.has(offset)) {
      continue
    }
    if (
      before[offset] !== after[offset] ||
      before[offset + 1] !== after[offset + 1] ||
      before[offset + 2] !== after[offset + 2] ||
      before[offset + 3] !== after[offset + 3]
    ) {
      mismatched.push(offset)
    }
  }

  expect(mismatched).toEqual([])
}

const IMPORTED_WIDTH = 128
const IMPORTED_HEIGHT = 96
const IMPORTED_BASE: Rgba = [24, 48, 72, 255]
const IMPORTED_SOURCE = {
  name: 'roadliner-source.png',
  uri: 'roadliner-source.png',
  mimeType: 'image/png',
  width: IMPORTED_WIDTH,
  height: IMPORTED_HEIGHT,
  wrap: 'clamp' as const,
}

function importedTexture(id = 'imported'): TextureRecord {
  const pixels = new Uint8Array(IMPORTED_WIDTH * IMPORTED_HEIGHT * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = IMPORTED_BASE[0]
    pixels[offset + 1] = IMPORTED_BASE[1]
    pixels[offset + 2] = IMPORTED_BASE[2]
    pixels[offset + 3] = IMPORTED_BASE[3]
  }
  return {
    id,
    ownerPartId: 'part-imported',
    width: IMPORTED_WIDTH,
    height: IMPORTED_HEIGHT,
    pixels,
    kind: 'imported',
    source: IMPORTED_SOURCE,
  }
}

function importedQuad(
  id: string,
  prefix: string,
  textureId: string,
  box: { left: number; top: number; right: number; bottom: number },
): MappedFace {
  const uvs = [
    { u: box.left / IMPORTED_WIDTH, v: box.top / IMPORTED_HEIGHT },
    { u: box.right / IMPORTED_WIDTH, v: box.top / IMPORTED_HEIGHT },
    { u: box.right / IMPORTED_WIDTH, v: box.bottom / IMPORTED_HEIGHT },
    { u: box.left / IMPORTED_WIDTH, v: box.bottom / IMPORTED_HEIGHT },
  ]
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [255, 255, 255, 255],
    textureId,
    slot: 0,
    uvs,
  }
}

function importedDocument(
  faces: MappedFace[],
  texture: TextureRecord = importedTexture(),
): ProjectDocument {
  const vertices = faces.flatMap((_, index) => quadVertices(`imported-${index}`))
  return createProject({
    id: 'project-imported',
    name: 'Imported paint fixture',
    parts: [
      createPart({
        id: 'part-imported',
        name: 'Imported',
        mesh: { vertices, faces },
      }),
    ],
    textures: [texture],
  })
}

function importedSample(
  face: MappedFace,
  x: number,
  y: number,
  origin?: '2d' | '3d',
): StrokeSample {
  return {
    textureId: face.textureId,
    slot: face.slot,
    faceId: face.id,
    x,
    y,
    ...(origin === undefined ? {} : { origin }),
  }
}

describe('PaintStroke imported images', () => {
  it('paints source pixels beyond the first atlas slot and undo restores bytes', () => {
    const face = importedQuad('face-imported', 'imported-0', 'imported', {
      left: 80,
      top: 50,
      right: 120,
      bottom: 90,
    })
    const fixture = importedDocument([face])
    const original = Uint8Array.from(fixture.textures[0].pixels)
    const session = new EditorSession(fixture)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    expect(
      stroke.addSample(importedSample(face, 100.5, 70.5, '3d')),
    ).toBe(true)

    const painted = findTexture(session.document, 'imported')
    expect(pixelAt(painted, 100, 70)).toEqual([...INK])
    // The old 32 x 32 slot corner is outside the hit UV island and untouched.
    expect(pixelAt(painted, 0, 0)).toEqual([...IMPORTED_BASE])
    expect(pixelAt(painted, 32, 32)).toEqual([...IMPORTED_BASE])

    expect(stroke.commit()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(
      Array.from(findTexture(session.document, 'imported').pixels),
    ).toEqual(Array.from(original))
  })

  it('lets the 2D brush edit imported pixels directly outside the UV polygon', () => {
    const face = importedQuad('face-imported', 'imported-0', 'imported', {
      left: 80,
      top: 50,
      right: 120,
      bottom: 90,
    })
    const fixture = importedDocument([face])
    const session = new EditorSession(fixture)
    const direct = beginStroke(session, { tool: 'pencil', color: INK })

    expect(direct.addSample(importedSample(face, 5.5, 5.5, '2d'))).toBe(true)
    expect(pixelAt(findTexture(session.document, 'imported'), 5, 5)).toEqual([
      ...INK,
    ])

    expect(direct.commit()).toBe(true)
    const clipped = beginStroke(session, { tool: 'pencil', color: INK })
    expect(clipped.addSample(importedSample(face, 6.5, 6.5, '3d'))).toBe(false)
    expect(clipped.commit()).toBe(false)
  })

  it('clips a 3D brush to the hit UV island instead of the atlas slot', () => {
    const face = importedQuad('face-imported', 'imported-0', 'imported', {
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
    })
    const fixture = importedDocument([face])
    const session = new EditorSession(fixture)
    const before = Uint8Array.from(fixture.textures[0].pixels)
    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      brushSize: 5,
    })

    expect(stroke.addSample(importedSample(face, 18.5, 10.5, '3d'))).toBe(true)
    const painted = findTexture(session.document, 'imported')
    const changed = changedPixelOffsets(before, painted.pixels)
    expect(changed.length).toBeGreaterThan(0)
    for (const offset of changed) {
      const pixel = offset / 4
      expect(pixel % IMPORTED_WIDTH).toBeLessThan(20)
    }
  })

  it('does not interpolate between disconnected imported UV islands', () => {
    const faceA = importedQuad('face-a', 'imported-0', 'imported', {
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
    })
    const faceB = importedQuad('face-b', 'imported-1', 'imported', {
      left: 80,
      top: 0,
      right: 100,
      bottom: 20,
    })
    const fixture = importedDocument([faceA, faceB])
    const session = new EditorSession(fixture)
    const before = Uint8Array.from(fixture.textures[0].pixels)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    expect(stroke.addSample(importedSample(faceA, 5.5, 5.5, '3d'))).toBe(true)
    expect(stroke.addSample(importedSample(faceB, 90.5, 5.5, '3d'))).toBe(true)

    const changed = changedPixelOffsets(
      before,
      findTexture(session.document, 'imported').pixels,
    )
    expect(changed).toHaveLength(2)
  })

  it('shares imported pixels between faces with overlapping UVs', () => {
    const box = { left: 40, top: 30, right: 70, bottom: 60 }
    const faceA = importedQuad('face-a', 'imported-0', 'imported', box)
    const faceB = importedQuad('face-b', 'imported-1', 'imported', box)
    const fixture = importedDocument([faceA, faceB])
    const session = new EditorSession(fixture)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    expect(stroke.addSample(importedSample(faceA, 50.5, 40.5, '2d'))).toBe(true)
    const painted = findTexture(session.document, 'imported')
    expect(pixelAt(painted, 50, 40)).toEqual([...INK])

    // Both face loops resolve to the same image coordinates, so the second
    // surface samples the bytes painted through the first.
    expect(faceB.uvs).toEqual(faceA.uvs)
  })

  it('erases an imported texel back to the hit face base colour', () => {
    const face = importedQuad('face-imported', 'imported-0', 'imported', {
      left: 80,
      top: 50,
      right: 120,
      bottom: 90,
    })
    const fixture = importedDocument([face])
    const session = new EditorSession(fixture)

    const pencil = beginStroke(session, { tool: 'pencil', color: INK })
    pencil.addSample(importedSample(face, 100.5, 70.5, '2d'))
    expect(pencil.commit()).toBe(true)

    const eraser = beginStroke(session, { tool: 'eraser', color: INK })
    expect(eraser.addSample(importedSample(face, 100.5, 70.5, '2d'))).toBe(true)
    expect(pixelAt(findTexture(session.document, 'imported'), 100, 70)).toEqual(
      [...face.baseColor],
    )
  })
})

describe('PaintStroke', () => {
  it('marks two widely separated slots and leaves the space between them untouched', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const atlasBefore = Uint8Array.from(fixture.textures.atlas.pixels)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    const a = slotPoint(fixture.faceA.slot, 10, 12)
    const b = slotPoint(fixture.faceB.slot, 20, 21)

    expect(stroke.addSample(sampleAt(fixture.faceA, a.x, a.y))).toBe(true)
    expect(stroke.addSample(sampleAt(fixture.faceB, b.x, b.y))).toBe(true)

    const atlasAfter = findTexture(session.document, 'atlas')
    const offsetA = pixelOffset(atlasAfter, a.x, a.y)
    const offsetB = pixelOffset(atlasAfter, b.x, b.y)
    const changed = changedPixelOffsets(atlasBefore, atlasAfter.pixels).sort(
      (left, right) => left - right,
    )

    expect(changed).toEqual([offsetA, offsetB].sort((left, right) => left - right))
    expect(pixelAt(atlasAfter, a.x, a.y)).toEqual([...INK])
    expect(pixelAt(atlasAfter, b.x, b.y)).toEqual([...INK])
    expectNoChangeBetween(atlasBefore, atlasAfter.pixels, [offsetA, offsetB])

    expect(stroke.commit()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(fixture.document)
    expect(
      Array.from(findTexture(session.document, 'atlas').pixels),
    ).toEqual(Array.from(atlasBefore))
    expect(session.undo()).toBe(false)
  })

  it('interpolates consecutive samples inside one face without gaps', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    const start = slotPoint(fixture.faceA.slot, 5, 5)
    const end = slotPoint(fixture.faceA.slot, 10, 5)
    expect(stroke.addSample(sampleAt(fixture.faceA, start.x, start.y))).toBe(
      true,
    )
    expect(stroke.addSample(sampleAt(fixture.faceA, end.x, end.y))).toBe(true)

    const atlas = findTexture(session.document, 'atlas')
    for (let x = 5; x <= 10; x += 1) {
      const point = slotPoint(fixture.faceA.slot, x, 5)
      expect(pixelAt(atlas, point.x, point.y)).toEqual([...INK])
    }

    const beforeStart = slotPoint(fixture.faceA.slot, 4, 5)
    const afterEnd = slotPoint(fixture.faceA.slot, 11, 5)
    expect(pixelAt(atlas, beforeStart.x, beforeStart.y)).toEqual([
      ...FACE_A_COLOR,
    ])
    expect(pixelAt(atlas, afterEnd.x, afterEnd.y)).toEqual([...FACE_A_COLOR])
  })

  it('does not interpolate across a face or page switch', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const atlasBefore = Uint8Array.from(fixture.textures.atlas.pixels)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    const a = slotPoint(fixture.faceA.slot, 1, 1)
    const b = slotPoint(fixture.faceB.slot, 30, 30)
    stroke.addSample(sampleAt(fixture.faceA, a.x, a.y))
    stroke.addSample(sampleAt(fixture.faceB, b.x, b.y))

    const atlasAfter = findTexture(session.document, 'atlas')
    expect(changedPixelOffsets(atlasBefore, atlasAfter.pixels)).toHaveLength(2)
  })

  it('skips samples outside the targeted slot', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })
    const rect = slotPixelRect(fixture.faceA.slot)

    expect(
      stroke.addSample(
        sampleAt(
          fixture.faceA,
          rect.x + rect.width + 3,
          rect.y + rect.height + 3,
        ),
      ),
    ).toBe(false)
    expect(session.document).toBe(fixture.document)
    expect(stroke.commit()).toBe(false)
  })

  it('clips a large brush to the face slot', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const atlasBefore = Uint8Array.from(fixture.textures.atlas.pixels)
    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      brushSize: 5,
    })
    const rect = slotPixelRect(fixture.faceA.slot)
    const center = { x: rect.x + rect.width - 1, y: rect.y + 5 }

    expect(stroke.addSample(sampleAt(fixture.faceA, center.x, center.y))).toBe(
      true,
    )

    const atlasAfter = findTexture(session.document, 'atlas')
    const changed = changedPixelOffsets(atlasBefore, atlasAfter.pixels)

    // The 5 x 5 footprint is cut from x 29..33 down to the slot's x 29..31.
    expect(changed).toHaveLength(15)
    for (const offset of changed) {
      const pixel = offset / 4
      const x = pixel % atlasAfter.width
      const y = Math.floor(pixel / atlasAfter.width)
      expect(x).toBeGreaterThanOrEqual(rect.x)
      expect(x).toBeLessThan(rect.x + rect.width)
      expect(y).toBeGreaterThanOrEqual(rect.y)
      expect(y).toBeLessThan(rect.y + rect.height)
    }

    // The neighbouring slot is still empty.
    expect(pixelAt(atlasAfter, rect.x + rect.width, center.y)).toEqual([
      0, 0, 0, 0,
    ])
  })

  it('erases back to the face base colour', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const first = slotPoint(fixture.faceA.slot, 10, 10)
    const second = slotPoint(fixture.faceA.slot, 11, 10)

    const pencil = beginStroke(session, { tool: 'pencil', color: INK })
    pencil.addSample(sampleAt(fixture.faceA, first.x, first.y))
    pencil.addSample(sampleAt(fixture.faceA, second.x, second.y))
    expect(pencil.commit()).toBe(true)

    const painted = findTexture(session.document, 'atlas')
    const paintedBytes = Uint8Array.from(painted.pixels)

    const eraser = beginStroke(session, { tool: 'eraser', color: INK })
    expect(
      eraser.addSample(sampleAt(fixture.faceA, first.x, first.y)),
    ).toBe(true)

    const erased = findTexture(session.document, 'atlas')
    expect(pixelAt(erased, first.x, first.y)).toEqual([...FACE_A_COLOR])
    expect(pixelAt(erased, second.x, second.y)).toEqual([...INK])

    expect(eraser.commit()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(
      Array.from(findTexture(session.document, 'atlas').pixels),
    ).toEqual(Array.from(paintedBytes))
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(fixture.document)
  })

  it('commits a stroke across two texture pages as one undo step', () => {
    const fixture = createTwoPageDocument()
    const session = new EditorSession(fixture.document)
    const pageOneBefore = Uint8Array.from(fixture.textures['page-one'].pixels)
    const pageTwoBefore = Uint8Array.from(fixture.textures['page-two'].pixels)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })

    const a = slotPoint(fixture.faceA.slot, 8, 9)
    const b = slotPoint(fixture.faceB.slot, 18, 19)
    expect(stroke.addSample(sampleAt(fixture.faceA, a.x, a.y))).toBe(true)
    expect(stroke.addSample(sampleAt(fixture.faceB, b.x, b.y))).toBe(true)

    const pageOneAfter = findTexture(session.document, 'page-one')
    const pageTwoAfter = findTexture(session.document, 'page-two')
    expect(changedPixelOffsets(pageOneBefore, pageOneAfter.pixels)).toHaveLength(
      1,
    )
    expect(changedPixelOffsets(pageTwoBefore, pageTwoAfter.pixels)).toHaveLength(
      1,
    )
    expect(pixelAt(pageOneAfter, a.x, a.y)).toEqual([...INK])
    expect(pixelAt(pageTwoAfter, b.x, b.y)).toEqual([...INK])

    expect(stroke.commit()).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(
      Array.from(findTexture(session.document, 'page-one').pixels),
    ).toEqual(Array.from(pageOneBefore))
    expect(
      Array.from(findTexture(session.document, 'page-two').pixels),
    ).toEqual(Array.from(pageTwoBefore))
    expect(session.undo()).toBe(false)
  })

  it('cancels back to the exact original bytes', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const originalPixels = fixture.textures.atlas.pixels
    const originalBytes = Uint8Array.from(originalPixels)
    const stroke = beginStroke(session, { tool: 'pencil', color: INK })
    const point = slotPoint(fixture.faceA.slot, 7, 7)

    expect(stroke.addSample(sampleAt(fixture.faceA, point.x, point.y))).toBe(
      true,
    )
    expect(session.document).not.toBe(fixture.document)

    expect(stroke.cancel()).toBe(true)
    expect(session.document).toBe(fixture.document)
    expect(session.document.textures[0].pixels).toBe(originalPixels)
    expect(
      Array.from(findTexture(session.document, 'atlas').pixels),
    ).toEqual(Array.from(originalBytes))
    expect(session.canUndo).toBe(false)
  })

  it('rejects mismatched targets and invalid brush options', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const point = slotPoint(fixture.faceA.slot, 4, 4)

    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: INK,
    })
    expect(() =>
      stroke.addSample({
        ...sampleAt(fixture.faceA, point.x, point.y),
        slot: fixture.faceB.slot,
      }),
    ).toThrow('does not match')
    expect(() =>
      stroke.addSample({
        ...sampleAt(fixture.faceA, point.x, point.y),
        textureId: 'missing-texture',
      }),
    ).toThrow('unknown texture')
    expect(() =>
      stroke.addSample({
        ...sampleAt(fixture.faceA, point.x, point.y),
        faceId: 'missing',
      }),
    ).toThrow('unknown face')
    expect(stroke.cancel()).toBe(false)

    expect(
      () =>
        beginStroke(session, { tool: 'pencil', color: [0, 0, 0, 300] }),
    ).toThrow('colour')
    expect(
      () => beginStroke(session, { tool: 'pencil', color: INK, brushSize: 0 }),
    ).toThrow('brush size')
  })
})

describe('PaintStroke history label scoping (7mjw)', () => {
  function nextUnlabeledLabel(session: EditorSession): string[] {
    expect(session.apply((d) => ({ ...d, name: `${d.name} next` }))).toBe(true)
    return session.listHistoryEntries().map((entry) => entry.label)
  }

  it('startup failure before assignment adds no entry and leaks no label to next edit', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)

    // Mirrors App.handlePaintStart: the label is offered with the stroke
    // options, and construction throws before any stroke is assigned.
    expect(() =>
      beginStroke(session, {
        tool: 'pencil',
        color: [0, 0, 0, 300],
        historyLabel: 'Paint stroke',
      }),
    ).toThrow('colour')
    expect(() =>
      beginStroke(session, {
        tool: 'pencil',
        color: INK,
        brushSize: 0,
        historyLabel: 'Paint stroke',
      }),
    ).toThrow('brush size')

    expect(session.isEditing).toBe(false)
    expect(session.undoDepth).toBe(0)
    expect(session.listHistoryEntries()).toEqual([])
    expect(nextUnlabeledLabel(session)).toEqual([DEFAULT_HISTORY_LABEL])
  })

  it('successful stroke keeps its intended label as one undo entry', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      historyLabel: 'Paint stroke',
    })
    const point = slotPoint(fixture.faceA.slot, 3, 3)
    expect(stroke.addSample(sampleAt(fixture.faceA, point.x, point.y))).toBe(true)
    expect(stroke.commit()).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(session.listHistoryEntries().map((entry) => entry.label)).toEqual([
      'Paint stroke',
    ])
  })

  it('cancelled and no-op strokes add no entry and leak no label', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const point = slotPoint(fixture.faceA.slot, 4, 4)

    const cancelled = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      historyLabel: 'Paint stroke',
    })
    expect(cancelled.addSample(sampleAt(fixture.faceA, point.x, point.y))).toBe(true)
    cancelled.cancel()
    expect(session.undoDepth).toBe(0)

    // No-op: sample outside the targeted slot changes nothing.
    const noop = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      historyLabel: 'Paint stroke',
    })
    expect(
      noop.addSample({ ...sampleAt(fixture.faceA, point.x, point.y), x: 9999 }),
    ).toBe(false)
    expect(noop.commit()).toBe(false)
    expect(session.undoDepth).toBe(0)
    expect(session.listHistoryEntries()).toEqual([])

    expect(nextUnlabeledLabel(session)).toEqual([DEFAULT_HISTORY_LABEL])
  })

  it('first-sample failure followed by cancel (App catch path) stays clean', () => {
    const fixture = createTwoFaceDocument()
    const session = new EditorSession(fixture.document)
    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: INK,
      historyLabel: 'Paint stroke',
    })
    const point = slotPoint(fixture.faceA.slot, 4, 4)
    expect(() =>
      stroke.addSample({
        ...sampleAt(fixture.faceA, point.x, point.y),
        textureId: 'missing-texture',
      }),
    ).toThrow('unknown texture')
    stroke.cancel()
    expect(session.isEditing).toBe(false)
    expect(session.undoDepth).toBe(0)
    expect(nextUnlabeledLabel(session)).toEqual([DEFAULT_HISTORY_LABEL])
  })
})
