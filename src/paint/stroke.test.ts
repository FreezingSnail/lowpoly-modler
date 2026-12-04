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
import { EditorSession } from '../editor/session'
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
