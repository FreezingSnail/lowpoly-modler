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
  drawShapeInDocument,
  drawShapeInSession,
  drawShapePixels,
  drawShapesPixels,
  shapeOutlinePixels,
  type ShapeDrawRequest,
} from './shapes'

const SENTINEL: Rgba = [9, 9, 9, 255]
const INK: Rgba = [210, 60, 30, 255]
const SLOT = 3

function solidPixels(width: number, height: number, color: Rgba): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
  }
  return pixels
}

function texel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): number[] {
  const offset = (y * width + x) * 4
  return Array.from(pixels.slice(offset, offset + 4))
}

function uvFromPixel(x: number, y: number): Uv {
  return { u: x / PAINT_PAGE_WIDTH, v: y / PAINT_PAGE_HEIGHT }
}

function atlasPage(
  id = 'project-atlas',
  width = PAINT_PAGE_WIDTH,
  height = PAINT_PAGE_HEIGHT,
): TextureRecord {
  return {
    id,
    ownerPartId: 'part-paint',
    width,
    height,
    pixels: solidPixels(width, height, SENTINEL),
  }
}

function quadFace(
  overrides: Partial<MappedFace> = {},
): MappedFace {
  return {
    id: 'face-quad',
    vertexIds: ['v0', 'v1', 'v2', 'v3'],
    baseColor: [180, 170, 150, 255],
    textureId: 'project-atlas',
    slot: SLOT,
    uvs: [
      uvFromPixel(96.5, 0.5),
      uvFromPixel(120.5, 0.5),
      uvFromPixel(120.5, 24.5),
      uvFromPixel(96.5, 24.5),
    ],
    ...overrides,
  }
}

function triangleFace(slot = SLOT): MappedFace {
  const rect = slotPixelRect(slot)
  return {
    id: 'face-triangle',
    vertexIds: ['v0', 'v1', 'v2'],
    baseColor: [180, 170, 150, 255],
    textureId: 'project-atlas',
    slot,
    uvs: [
      uvFromPixel(rect.x + 0.5, rect.y + 0.5),
      uvFromPixel(rect.x + 24.5, rect.y + 0.5),
      uvFromPixel(rect.x + 0.5, rect.y + 24.5),
    ],
  }
}

function documentWith(
  face: MappedFace,
  texture: TextureRecord = atlasPage(),
): ProjectDocument {
  return createProject({
    id: 'project-shapes',
    name: 'Shape tools',
    parts: [
      createPart({
        id: 'part-paint',
        name: 'Paint target',
        mesh: {
          vertices: [
            { id: 'v0', position: { x: 0, y: 0, z: 0 } },
            { id: 'v1', position: { x: 1, y: 0, z: 0 } },
            { id: 'v2', position: { x: 1, y: 1, z: 0 } },
            { id: 'v3', position: { x: 0, y: 1, z: 0 } },
          ],
          faces: [face],
        },
      }),
    ],
    textures: [texture],
  })
}

function request(
  face: MappedFace,
  overrides: Partial<ShapeDrawRequest> = {},
): ShapeDrawRequest {
  return {
    kind: 'line',
    faceId: face.id,
    start: { x: 96.5, y: 0.5 },
    end: { x: 120.5, y: 24.5 },
    color: INK,
    ...overrides,
  }
}

describe('shapeOutlinePixels', () => {
  it('rasterizes a one-pixel diagonal line with both endpoints', () => {
    const points = shapeOutlinePixels(
      'line',
      { x: 96.5, y: 0.5 },
      { x: 120.5, y: 24.5 },
    )

    expect(points).toHaveLength(25)
    expect(points[0]).toEqual({ x: 96, y: 0 })
    expect(points.at(-1)).toEqual({ x: 120, y: 24 })
    expect(points).toContainEqual({ x: 108, y: 12 })
  })

  it('returns the same line and rectangle path when corners are reversed', () => {
    const start = { x: 98.5, y: 2.5 }
    const end = { x: 118.5, y: 22.5 }
    const reversed = shapeOutlinePixels('rectangle', end, start)
    const forward = shapeOutlinePixels('rectangle', start, end)

    expect(reversed).toEqual(forward)
    expect(forward).toContainEqual({ x: 98, y: 2 })
    expect(forward).toContainEqual({ x: 118, y: 22 })
    expect(forward).toContainEqual({ x: 108, y: 2 })
    expect(forward).toContainEqual({ x: 108, y: 22 })
    expect(forward).not.toContainEqual({ x: 108, y: 12 })
  })
})

describe('drawShapePixels', () => {
  it('matches the ordered single-shape fold while allocating one batch buffer', () => {
    const texture = atlasPage()
    const face = quadFace()
    const shapes = [
      request(face, { start: { x: 98.5, y: 2.5 }, end: { x: 115.5, y: 2.5 } }),
      request(face, { kind: 'filled-rectangle', start: { x: 102.5, y: 2.5 }, end: { x: 106.5, y: 8.5 }, color: [40, 90, 170, 128] }),
      request(face, { kind: 'line', start: { x: 102.5, y: 2.5 }, end: { x: 106.5, y: 2.5 }, color: INK }),
    ]
    let folded = texture
    for (const shape of shapes) {
      const result = drawShapePixels(folded, face, shape)
      if (result.changed) folded = { ...folded, pixels: result.pixels }
    }

    const batch = drawShapesPixels(texture, face, shapes)
    expect(batch.changed).toBe(true)
    expect(batch.pixels).toEqual(folded.pixels)
    expect(batch.pixels).not.toBe(texture.pixels)
    expect(texture.pixels).toEqual(solidPixels(texture.width, texture.height, SENTINEL))
  })

  it('retains the source buffer when all writes have identical colors', () => {
    const texture = atlasPage()
    const face = quadFace()
    const result = drawShapesPixels(texture, face, [
      request(face, { color: SENTINEL }),
      request(face, { color: SENTINEL }),
    ])
    expect(result.changed).toBe(false)
    expect(result.pixels).toBe(texture.pixels)
  })

  it('clips every ordered batch shape to a nonrectangular UV island', () => {
    const texture = atlasPage()
    const face = triangleFace()
    const shapes = [
      request(face, { kind: 'filled-rectangle', start: { x: 96.5, y: 0.5 }, end: { x: 120.5, y: 24.5 } }),
      request(face, { kind: 'line', start: { x: 120.5, y: 24.5 }, end: { x: 96.5, y: 24.5 }, color: [40, 90, 170, 128] }),
    ]
    let folded = texture
    for (const shape of shapes) {
      const result = drawShapePixels(folded, face, shape)
      if (result.changed) folded = { ...folded, pixels: result.pixels }
    }

    const batch = drawShapesPixels(texture, face, shapes)
    expect(batch.changed).toBe(true)
    expect(batch.pixels).toEqual(folded.pixels)
    expect(texel(batch.pixels, texture.width, 120, 24)).toEqual(SENTINEL)
    expect(texel(batch.pixels, texture.width, 96, 24)).toEqual([40, 90, 170, 128])
  })
  it('paints a clipped diagonal stripe inside one atlas slot', () => {
    const texture = atlasPage()
    const face = quadFace()
    const original = Uint8Array.from(texture.pixels)
    const result = drawShapePixels(texture, face, request(face))

    expect(result.changed).toBe(true)
    expect(result.pixels).not.toBe(texture.pixels)
    expect(texture.pixels).toEqual(original)

    for (const [x, y] of [
      [96, 0],
      [104, 8],
      [108, 12],
      [120, 24],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...INK])
    }

    for (const [x, y] of [
      [0, 0],
      [95, 0],
      [121, 24],
      [127, 31],
      [96, 1],
      [120, 23],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([
        ...SENTINEL,
      ])
    }
  })

  it('paints a one-pixel rectangle frame and leaves its interior untouched', () => {
    const texture = atlasPage()
    const face = quadFace()
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'rectangle',
        start: { x: 98.5, y: 2.5 },
        end: { x: 118.5, y: 22.5 },
      }),
    )

    expect(result.changed).toBe(true)
    for (const [x, y] of [
      [98, 2],
      [108, 2],
      [118, 2],
      [118, 12],
      [118, 22],
      [108, 22],
      [98, 22],
      [98, 12],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...INK])
    }
    for (const [x, y] of [
      [108, 12],
      [99, 3],
      [117, 21],
      [97, 2],
      [119, 22],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([
        ...SENTINEL,
      ])
    }
  })

  it('clips a line to a triangular face UV polygon', () => {
    const texture = atlasPage()
    const face = triangleFace()
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        start: { x: 90.5, y: 10.5 },
        end: { x: 125.5, y: 10.5 },
      }),
    )

    expect(result.changed).toBe(true)
    // At the y = 10 row centre, the triangle x + y <= 121 keeps x <= 110.
    expect(texel(result.pixels, texture.width, 95, 10)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 96, 10)).toEqual([...INK])
    expect(texel(result.pixels, texture.width, 109, 10)).toEqual([...INK])
    expect(texel(result.pixels, texture.width, 110, 10)).toEqual([...INK])
    expect(texel(result.pixels, texture.width, 111, 10)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 121, 10)).toEqual([...SENTINEL])
  })

  it('keeps a shape inside a triangle with a repeated imported UV corner', () => {
    const texture: TextureRecord = {
      id: 'imported-scan',
      ownerPartId: 'part-paint',
      width: 16,
      height: 16,
      kind: 'imported',
      pixels: solidPixels(16, 16, SENTINEL),
    }
    const uv = (x: number, y: number): Uv => ({
      u: x / texture.width,
      v: y / texture.height,
    })
    const face: MappedFace = {
      id: 'face-imported-triangle',
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      baseColor: [180, 170, 150, 255],
      textureId: texture.id,
      slot: 0,
      uvs: [uv(2.5, 2.5), uv(2.5, 2.5), uv(13.5, 2.5), uv(2.5, 13.5)],
    }
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        start: { x: 1.5, y: 8.5 },
        end: { x: 14.5, y: 8.5 },
      }),
    )

    expect(result.changed).toBe(true)
    // At the y = 8 row centre, x + y <= 16 keeps x <= 7.
    expect(texel(result.pixels, texture.width, 1, 8)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 2, 8)).toEqual([...INK])
    expect(texel(result.pixels, texture.width, 7, 8)).toEqual([...INK])
    expect(texel(result.pixels, texture.width, 8, 8)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 13, 8)).toEqual([...SENTINEL])
  })

  it('clips to the face slot on an overflow atlas page', () => {
    const slot = 70
    const rect = slotPixelRect(slot)
    const texture = atlasPage('project-atlas-page-2')
    const face = triangleFace(slot)
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        start: { x: rect.x - 4.5, y: rect.y + 16.5 },
        end: { x: rect.x + 36.5, y: rect.y + 16.5 },
      }),
    )

    expect(result.changed).toBe(true)
    expect(
      texel(result.pixels, texture.width, rect.x - 1, rect.y + 16),
    ).toEqual([...SENTINEL])
    expect(
      texel(result.pixels, texture.width, rect.x, rect.y + 16),
    ).toEqual([...INK])
    expect(
      texel(result.pixels, texture.width, rect.x + 8, rect.y + 16),
    ).toEqual([...INK])
    expect(
      texel(result.pixels, texture.width, rect.x + 9, rect.y + 16),
    ).toEqual([...SENTINEL])
    expect(
      texel(result.pixels, texture.width, rect.x + 24, rect.y + 16),
    ).toEqual([...SENTINEL])
  })

  it('fills an inclusive rectangle and ignores non-ink outside it', () => {
    const texture = atlasPage()
    const face = quadFace()
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: 98.5, y: 2.5 },
        end: { x: 118.5, y: 6.5 },
      }),
    )

    expect(result.changed).toBe(true)
    for (const [x, y] of [
      [98, 2],
      [108, 2],
      [118, 2],
      [98, 4],
      [118, 6],
      [108, 6],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...INK])
    }
    for (const [x, y] of [
      [97, 2],
      [119, 2],
      [108, 1],
      [108, 7],
      [108, 12],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([
        ...SENTINEL,
      ])
    }
  })

  it('produces the same filled rectangle for reversed endpoints', () => {
    const texture = atlasPage()
    const face = quadFace()
    const forward = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: 98.5, y: 2.5 },
        end: { x: 118.5, y: 6.5 },
      }),
    )
    const reversed = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: 118.5, y: 6.5 },
        end: { x: 98.5, y: 2.5 },
      }),
    )

    expect(reversed.pixels).toEqual(forward.pixels)
  })

  it('fills an ellipse by texel centres and excludes its corners', () => {
    const texture = atlasPage()
    const face = quadFace()
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-ellipse',
        start: { x: 96.5, y: 0.5 },
        end: { x: 120.5, y: 24.5 },
      }),
    )

    expect(result.changed).toBe(true)
    for (const [x, y] of [
      [108, 12],
      [108, 0],
      [96, 12],
      [120, 12],
      [108, 24],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...INK])
    }
    for (const [x, y] of [
      [96, 0],
      [120, 0],
      [96, 24],
      [120, 24],
      [97, 1],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([
        ...SENTINEL,
      ])
    }

    const reversed = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-ellipse',
        start: { x: 120.5, y: 24.5 },
        end: { x: 96.5, y: 0.5 },
      }),
    )
    expect(reversed.pixels).toEqual(result.pixels)
  })

  it('resolves collapsed filled bounds to a point or a line', () => {
    const texture = atlasPage()
    const face = quadFace()
    const point = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-ellipse',
        start: { x: 100.5, y: 5.5 },
        end: { x: 100.5, y: 5.5 },
      }),
    )
    expect(texel(point.pixels, texture.width, 100, 5)).toEqual([...INK])
    expect(texel(point.pixels, texture.width, 99, 5)).toEqual([...SENTINEL])
    expect(texel(point.pixels, texture.width, 100, 6)).toEqual([...SENTINEL])

    const line = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-ellipse',
        start: { x: 100.5, y: 5.5 },
        end: { x: 100.5, y: 9.5 },
      }),
    )
    for (let y = 5; y <= 9; y += 1) {
      expect(texel(line.pixels, texture.width, 100, y)).toEqual([...INK])
    }
    expect(texel(line.pixels, texture.width, 100, 4)).toEqual([...SENTINEL])
    expect(texel(line.pixels, texture.width, 100, 10)).toEqual([...SENTINEL])
    expect(texel(line.pixels, texture.width, 99, 7)).toEqual([...SENTINEL])
  })

  it('clips filled shapes to a triangular UV polygon', () => {
    const texture = atlasPage()
    const face = triangleFace()
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: 90.5, y: 10.5 },
        end: { x: 125.5, y: 10.5 },
      }),
    )

    expect(result.changed).toBe(true)
    expect(texel(result.pixels, texture.width, 95, 10)).toEqual([...SENTINEL])
    for (let x = 96; x <= 110; x += 1) {
      expect(texel(result.pixels, texture.width, x, 10)).toEqual([...INK])
    }
    expect(texel(result.pixels, texture.width, 111, 10)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 121, 10)).toEqual([...SENTINEL])
  })

  it('clips a filled ellipse to an irregular imported face', () => {
    const texture: TextureRecord = {
      id: 'imported-scan',
      ownerPartId: 'part-paint',
      width: 16,
      height: 16,
      kind: 'imported',
      pixels: solidPixels(16, 16, SENTINEL),
    }
    const uv = (x: number, y: number): Uv => ({
      u: x / texture.width,
      v: y / texture.height,
    })
    const face: MappedFace = {
      id: 'face-imported-triangle',
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      baseColor: [180, 170, 150, 255],
      textureId: texture.id,
      slot: 0,
      uvs: [uv(2.5, 2.5), uv(2.5, 2.5), uv(13.5, 2.5), uv(2.5, 13.5)],
    }
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: 0.5, y: 8.5 },
        end: { x: 15.5, y: 8.5 },
      }),
    )

    expect(result.changed).toBe(true)
    expect(texel(result.pixels, texture.width, 1, 8)).toEqual([...SENTINEL])
    for (let x = 2; x <= 7; x += 1) {
      expect(texel(result.pixels, texture.width, x, 8)).toEqual([...INK])
    }
    expect(texel(result.pixels, texture.width, 8, 8)).toEqual([...SENTINEL])
    expect(texel(result.pixels, texture.width, 13, 8)).toEqual([...SENTINEL])
  })

  it('clips a filled rectangle to the face slot on an overflow atlas page', () => {
    const slot = 70
    const rect = slotPixelRect(slot)
    const texture = atlasPage('project-atlas-page-2')
    const face = triangleFace(slot)
    const result = drawShapePixels(
      texture,
      face,
      request(face, {
        kind: 'filled-rectangle',
        start: { x: rect.x - 4.5, y: rect.y + 16.5 },
        end: { x: rect.x + 36.5, y: rect.y + 16.5 },
      }),
    )

    expect(result.changed).toBe(true)
    expect(
      texel(result.pixels, texture.width, rect.x - 1, rect.y + 16),
    ).toEqual([...SENTINEL])
    expect(
      texel(result.pixels, texture.width, rect.x, rect.y + 16),
    ).toEqual([...INK])
    expect(
      texel(result.pixels, texture.width, rect.x + 8, rect.y + 16),
    ).toEqual([...INK])
    expect(
      texel(result.pixels, texture.width, rect.x + 9, rect.y + 16),
    ).toEqual([...SENTINEL])
    expect(
      texel(result.pixels, texture.width, rect.x + 24, rect.y + 16),
    ).toEqual([...SENTINEL])
  })

  it('returns the original buffer when the same shape is drawn twice', () => {
    const texture = atlasPage()
    const face = quadFace()
    const first = drawShapePixels(texture, face, request(face))
    const second = drawShapePixels(
      { ...texture, pixels: first.pixels },
      face,
      request(face),
    )

    expect(second.changed).toBe(false)
    expect(second.pixels).toBe(first.pixels)
  })
})

describe('drawShapeInSession', () => {
  it('records one undo step and restores the exact bytes', () => {
    const face = quadFace()
    const document = documentWith(face)
    const session = new EditorSession(document)
    const before = document.textures[0].pixels

    expect(drawShapeInSession(session, request(face))).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.document.textures[0].pixels).not.toBe(before)

    expect(drawShapeInSession(session, request(face))).toBe(false)

    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toBe(before)
    expect(session.document).toBe(document)
  })

  it('rejects a locked target before any history step', () => {
    const face = quadFace()
    const session = new EditorSession(documentWith(face))

    const applied = drawShapeInSession(session, request(face), {
      viewState: {
        hiddenPartIds: new Set<string>(),
        lockedPartIds: new Set(['part-paint']),
      },
    })

    expect(applied).toBe(false)
    expect(session.canUndo).toBe(false)
  })

  it('returns the same document for an unmapped or empty shape', () => {
    const face = quadFace()
    const document = documentWith(face)

    expect(
      drawShapeInDocument(document, request(face, { faceId: 'missing' })),
    ).toBe(document)
    expect(
      drawShapeInDocument(
        document,
        request(face, {
          start: { x: 0.5, y: 250.5 },
          end: { x: 20.5, y: 260.5 },
        }),
      ),
    ).toBe(document)
  })
})
