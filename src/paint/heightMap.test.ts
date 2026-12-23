import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type TextureNormalMap,
} from '../editor/document'
import { DEFAULT_HISTORY_LABEL, EditorSession } from '../editor/session'
import { fillFaceInDocument } from './fillFace'
import {
  HEIGHT_NEUTRAL_VALUE,
  assignHeightMap,
  beginHeightStroke,
  buildTextureIslandIds,
  createHeightMap,
  createNeutralHeightPixels,
  decodeHeightMapPng,
  deriveHeightNormals,
  deriveHeightNormalsRegion,
  dirtyHeightNormalRect,
  drawHeightShapeInDocument,
  encodeHeightMapPng,
  fillHeightFaceInDocument,
  heightPixelsOf,
  resetHeightMap,
  resolveHeightNormalsForDocument,
  sampleDocumentHeight,
  withHeightPixels,
} from './heightMap'

function colorPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let index = 0, texel = 0; index < pixels.length; index += 4, texel += 1) {
    pixels[index] = 40 + (texel % 61)
    pixels[index + 1] = 90 + (texel % 43)
    pixels[index + 2] = 150
    pixels[index + 3] = 255
  }
  return pixels
}

interface FaceSpec {
  id: string
  uvs: Array<{ u: number; v: number }>
}

function makeDocument(
  width: number,
  height: number,
  faces: FaceSpec[],
  layer?: TextureNormalMap,
): ProjectDocument {
  const part = createPart({
    id: 'part-a',
    name: 'A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: -1, y: -1, z: 0 } },
        { id: 'v1', position: { x: 1, y: -1, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: -1, y: 1, z: 0 } },
      ],
      faces: faces.map((face) => ({
        id: face.id,
        vertexIds: ['v0', 'v1', 'v2', 'v3'],
        baseColor: [180, 170, 160, 255] as const,
        textureId: 'page',
        slot: 0,
        uvs: face.uvs,
      })),
    },
  })
  return createProject({
    id: 'height-fixture',
    name: 'Height fixture',
    parts: [part],
    textures: [
      {
        id: 'page',
        ownerPartId: 'part-a',
        width,
        height,
        pixels: colorPixels(width, height),
        ...(layer === undefined ? {} : { normalMap: layer }),
      },
    ],
  })
}

function fullFace(id = 'face-front'): FaceSpec {
  return {
    id,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
}

function heightLayer(
  pixels: Uint8Array,
  width: number,
  height: number,
): TextureNormalMap {
  return {
    kind: 'height',
    enabled: true,
    strength: 1.5,
    sourceBytes: encodeHeightMapPng(pixels, width, height),
    width,
    height,
  }
}

function texel(rgba: Uint8Array, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4
  return [rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!, rgba[offset + 3]!]
}

function fullIslands(width: number, height: number): Int32Array {
  return new Int32Array(width * height)
}

describe('height derivation golden data', () => {
  it('neutral height derives neutral normals everywhere', () => {
    const derived = deriveHeightNormals(
      createNeutralHeightPixels(4, 3),
      4,
      3,
      fullIslands(4, 3),
    )
    for (let texelIndex = 0; texelIndex < 12; texelIndex += 1) {
      expect([...derived.slice(texelIndex * 4, texelIndex * 4 + 4)]).toEqual([
        128, 128, 255, 255,
      ])
    }
  })

  it('X ramp: rising right tilts -x; border uses center height at the gap', () => {
    const derived = deriveHeightNormals(
      Uint8Array.of(0, 64, 128, 192, 255),
      5,
      1,
      fullIslands(5, 1),
    )
    expect(texel(derived, 5, 2, 0)).toEqual([70, 128, 241, 255])
    expect(texel(derived, 5, 0, 0)).toEqual([96, 128, 251, 255])
    expect(texel(derived, 5, 4, 0)).toEqual([97, 128, 251, 255])
  })

  it('opposing X ramp tilts +x (sign flips with slope)', () => {
    const derived = deriveHeightNormals(
      Uint8Array.of(255, 192, 128, 64, 0),
      5,
      1,
      fullIslands(5, 1),
    )
    expect(texel(derived, 5, 2, 0)).toEqual([185, 128, 241, 255])
  })

  it('Y ramp downward: positive downward slope encodes +green (OpenGL)', () => {
    const derived = deriveHeightNormals(
      Uint8Array.of(0, 64, 128, 192, 255),
      1,
      5,
      fullIslands(1, 5),
    )
    expect(texel(derived, 1, 0, 2)).toEqual([128, 185, 241, 255])
    expect(texel(derived, 1, 0, 0)).toEqual([128, 159, 251, 255])
    const opposing = deriveHeightNormals(
      Uint8Array.of(255, 192, 128, 64, 0),
      1,
      5,
      fullIslands(1, 5),
    )
    expect(texel(opposing, 1, 0, 2)).toEqual([128, 70, 241, 255])
  })

  it('asymmetric reference proves both axes with distinct magnitudes', () => {
    // h = 128 + 32x - 48y: xSlope = +64/255, downwardSlope = -96/255.
    const pixels = new Uint8Array(25)
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 5; x += 1) {
        pixels[y * 5 + x] = Math.max(0, Math.min(255, 128 + 32 * x - 48 * y))
      }
    }
    const derived = deriveHeightNormals(pixels, 5, 5, fullIslands(5, 5))
    expect(texel(derived, 5, 2, 2)).toEqual([98, 84, 244, 255])
    expect(texel(derived, 5, 0, 0)).toEqual([112, 104, 252, 255])
  })

  it('opposing steps tilt both edges of the step on both axes', () => {
    const stepX = new Uint8Array(15)
    for (let y = 0; y < 3; y += 1) {
      for (let x = 0; x < 5; x += 1) stepX[y * 5 + x] = x < 2 ? 128 : 255
    }
    const derivedX = deriveHeightNormals(stepX, 5, 3, fullIslands(5, 3))
    expect(texel(derivedX, 5, 1, 1)).toEqual([71, 128, 242, 255])
    expect(texel(derivedX, 5, 2, 1)).toEqual([71, 128, 242, 255])
    expect(texel(derivedX, 5, 0, 1)).toEqual([128, 128, 255, 255])

    const stepY = new Uint8Array(15)
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 3; x += 1) stepY[y * 3 + x] = y < 2 ? 128 : 255
    }
    const derivedY = deriveHeightNormals(stepY, 3, 5, fullIslands(3, 5))
    expect(texel(derivedY, 3, 1, 1)).toEqual([128, 184, 242, 255])
    expect(texel(derivedY, 3, 1, 2)).toEqual([128, 184, 242, 255])
  })

  it('incremental region recomputation byte-equals full recomputation', () => {
    const width = 16
    const height = 12
    const before = createNeutralHeightPixels(width, height)
    const islands = fullIslands(width, height)
    const incremental = deriveHeightNormals(before, width, height, islands)
    const after = before.slice()
    // Recessed patch + raised border line.
    for (let y = 4; y <= 8; y += 1) {
      for (let x = 3; x <= 10; x += 1) after[y * width + x] = 64
    }
    for (let x = 5; x <= 9; x += 1) after[6 * width + x] = 224
    const dirty = dirtyHeightNormalRect(
      { x: 3, y: 4, width: 8, height: 5 },
      width,
      height,
    )!
    expect(dirty).toEqual({ x: 2, y: 3, width: 10, height: 7 })
    deriveHeightNormalsRegion(after, width, height, islands, incremental, dirty)
    expect(incremental).toEqual(deriveHeightNormals(after, width, height, islands))
  })
})

describe('island-aware derivation from document UVs', () => {
  it('disconnected islands and gaps never contribute slope across', () => {
    const width = 8
    const height = 4
    const heights = new Uint8Array(width * height).fill(128)
    // Left island (x 0..2) high at its right edge; right island (x 4..6) low.
    for (let y = 0; y < height; y += 1) {
      heights[y * width + 2] = 255
      heights[y * width + 4] = 0
    }
    const doc = makeDocument(
      width,
      height,
      [
        {
          id: 'face-left',
          uvs: [
            { u: 0, v: 0 },
            { u: 0.375, v: 0 },
            { u: 0.375, v: 1 },
            { u: 0, v: 1 },
          ],
        },
        {
          id: 'face-right',
          uvs: [
            { u: 0.5, v: 0 },
            { u: 0.875, v: 0 },
            { u: 0.875, v: 1 },
            { u: 0.5, v: 1 },
          ],
        },
      ],
      heightLayer(heights, width, height),
    )
    const islands = buildTextureIslandIds(doc, 'page')!
    expect(islands[1 * width + 3]).toBe(-1) // gap column
    expect(islands[1 * width + 2]).not.toBe(islands[1 * width + 4])
    const derived = resolveHeightNormalsForDocument(doc, 'page')!
    // Island-edge texels substitute the center height across the gap, so
    // the 255->0 cliff across the gap contributes nothing: both edges tilt
    // only from their inner neighbour (cross-gap sampling would flip x=2
    // to R>128 and x=4 to R<70's mirror).
    expect(texel(derived, width, 2, 1)[0]).toBe(71)
    expect(texel(derived, width, 4, 1)[0]).toBe(70)
    // Gap texel itself is unmapped: neutral.
    expect(texel(derived, width, 3, 1)).toEqual([128, 128, 255, 255])
    // Interior edge: x=1 sees the 255 at x=2 only on its right sample.
    expect(texel(derived, width, 1, 1)[0]).toBeLessThan(128)
  })

  it('mirrored UV island covers the same texels and derives identically', () => {
    const width = 5
    const height = 5
    const pixels = new Uint8Array(25)
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 5; x += 1) {
        pixels[y * 5 + x] = Math.max(0, Math.min(255, 128 + 32 * x - 48 * y))
      }
    }
    const mirrored: FaceSpec = {
      id: 'face-mirror',
      uvs: [
        { u: 1, v: 0 },
        { u: 0, v: 0 },
        { u: 0, v: 1 },
        { u: 1, v: 1 },
      ],
    }
    const doc = makeDocument(width, height, [mirrored], heightLayer(pixels, width, height))
    const islands = buildTextureIslandIds(doc, 'page')!
    expect([...islands].every((id) => id === 0)).toBe(true)
    expect(resolveHeightNormalsForDocument(doc, 'page')).toEqual(
      deriveHeightNormals(pixels, width, height, fullIslands(width, height)),
    )
  })
})

describe('height source operations', () => {
  it('create makes neutral height, preserves strength on switch, validates doc', () => {
    const doc = makeDocument(8, 8, [fullFace()])
    const created = createHeightMap(doc, 'page')
    const layer = created.textures[0]!.normalMap!
    expect(layer.kind).toBe('height')
    expect(layer.enabled).toBe(true)
    expect(layer.strength).toBe(1)
    expect(heightPixelsOf(created.textures[0]!)).toEqual(
      createNeutralHeightPixels(8, 8),
    )
    expect(created.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
    expect(validateProjectDocument(created)).toEqual([])

    const switched = createHeightMap(
      { ...created, textures: created.textures.map((t) => ({ ...t, normalMap: { ...layer, strength: 2.5, enabled: false } })) },
      'page',
    )
    expect(switched.textures[0]!.normalMap!.strength).toBe(2.5)
    expect(switched.textures[0]!.normalMap!.enabled).toBe(false)
  })

  it('assign rejects RGB PNGs and wrong sizes, accepts grayscale verbatim', () => {
    const doc = makeDocument(4, 4, [fullFace()])
    const rgb = encodePng({
      width: 4,
      height: 4,
      data: new Uint8Array(4 * 4 * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    expect(() => assignHeightMap(doc, 'page', rgb)).toThrow(/single-channel/)
    const gray = encodeHeightMapPng(Uint8Array.of(...Array(16).fill(200)), 4, 4)
    const wrongSize = encodeHeightMapPng(createNeutralHeightPixels(2, 2), 2, 2)
    expect(() => assignHeightMap(doc, 'page', wrongSize)).toThrow(/4x4/)
    const assigned = assignHeightMap(doc, 'page', gray)
    expect(assigned.textures[0]!.normalMap!.sourceBytes).toEqual(gray)
    expect(decodeHeightMapPng(gray, { width: 4, height: 4 }).pixels).toEqual(
      new Uint8Array(16).fill(200),
    )
    expect(() => withHeightPixels(doc, 'page', createNeutralHeightPixels(4, 4))).toThrow(
      /no height layer/,
    )
  })

  it('reset restores neutral height only', () => {
    const doc = makeDocument(
      4,
      4,
      [fullFace()],
      heightLayer(new Uint8Array(16).fill(30), 4, 4),
    )
    const reset = resetHeightMap(doc, 'page')
    expect(heightPixelsOf(reset.textures[0]!)).toEqual(
      createNeutralHeightPixels(4, 4),
    )
    expect(reset.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
    expect(reset.textures[0]!.normalMap!.strength).toBe(1.5)
  })

  it('sample reads height texels and misses outside / without a layer', () => {
    const heights = createNeutralHeightPixels(4, 4)
    heights[1 * 4 + 2] = 77
    const doc = makeDocument(4, 4, [fullFace()], heightLayer(heights, 4, 4))
    expect(sampleDocumentHeight(doc, { textureId: 'page', x: 2.4, y: 1.2 })).toBe(77)
    expect(sampleDocumentHeight(doc, { textureId: 'page', x: 99, y: 0 })).toBeNull()
    const plain = makeDocument(4, 4, [fullFace()])
    expect(sampleDocumentHeight(plain, { textureId: 'page', x: 0, y: 0 })).toBeNull()
  })
})

describe('height gestures (one undo, cancel, colour untouched)', () => {
  function sessionWithHeight() {
    const base = makeDocument(64, 64, [fullFace()])
    const doc = createHeightMap(base, 'page')
    return { doc, session: new EditorSession(doc) }
  }

  it('pencil stroke commits as one undo; colour buffer identity kept', () => {
    const { doc, session } = sessionWithHeight()
    const stroke = beginHeightStroke(session, { tool: 'pencil', value: 64, brushSize: 2 })
    stroke.addSample({ textureId: 'page', slot: 0, faceId: 'face-front', x: 3, y: 3 })
    stroke.addSample({ textureId: 'page', slot: 0, faceId: 'face-front', x: 10, y: 3 })
    expect(stroke.accumulator.dirtyRectFor('page')).toEqual({
      x: 3,
      y: 3,
      width: 9,
      height: 2,
    })
    expect(stroke.accumulator.dirtyNormalRectFor('page')).toEqual({
      x: 2,
      y: 2,
      width: 11,
      height: 4,
    })
    expect(stroke.commit()).toBe(true)
    const painted = session.document
    expect(painted.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
    expect(heightPixelsOf(painted.textures[0]!)).not.toEqual(
      createNeutralHeightPixels(64, 64),
    )
    expect(session.canUndo).toBe(true)
    const revisionAfterStroke = session.revision
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0]!.normalMap!.sourceBytes).toEqual(
      doc.textures[0]!.normalMap!.sourceBytes,
    )
    expect(session.redo()).toBe(true)
    expect(session.revision).toBeGreaterThan(revisionAfterStroke)
  })

  it('cancel restores the exact starting height bytes', () => {
    const { doc, session } = sessionWithHeight()
    const stroke = beginHeightStroke(session, { tool: 'pencil', value: 240 })
    stroke.addSample({ textureId: 'page', slot: 0, faceId: 'face-front', x: 5, y: 5 })
    expect(heightPixelsOf(session.document.textures[0]!)).not.toEqual(
      createNeutralHeightPixels(64, 64),
    )
    stroke.cancel()
    expect(session.document.textures[0]!.normalMap!.sourceBytes).toEqual(
      doc.textures[0]!.normalMap!.sourceBytes,
    )
    expect(session.canUndo).toBe(false)
  })

  it('line + rectangle + fill shapes write height only', () => {
    const { doc, session } = sessionWithHeight()
    const lined = drawHeightShapeInDocument(session.document, {
      kind: 'line',
      faceId: 'face-front',
      start: { x: 1, y: 1 },
      end: { x: 6, y: 1 },
      value: 220,
    })
    const rect = drawHeightShapeInDocument(lined, {
      kind: 'rectangle',
      faceId: 'face-front',
      start: { x: 3, y: 4 },
      end: { x: 8, y: 9 },
      value: 40,
    })
    expect(rect.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
    const heights = heightPixelsOf(rect.textures[0]!)!
    expect(heights[1 * 64 + 3]).toBe(220)
    expect(heights[4 * 64 + 3]).toBe(40) // rectangle corner
    expect(heights[4 * 64 + 5]).toBe(40) // rectangle top edge
    expect(heights[6 * 64 + 5]).toBe(HEIGHT_NEUTRAL_VALUE) // interior untouched

    session.apply(() => fillHeightFaceInDocument(session.document, 'face-front', 90))
    expect(heightPixelsOf(session.document.textures[0]!)).toEqual(
      new Uint8Array(64 * 64).fill(90),
    )
    expect(session.document.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
  })

  it('colour repaint leaves height bytes fixed (and vice versa)', () => {
    const { session } = sessionWithHeight()
    session.apply(() =>
      fillHeightFaceInDocument(session.document, 'face-front', 70),
    )
    const heightBytes = session.document.textures[0]!.normalMap!.sourceBytes
    session.apply(() => fillFaceInDocument(session.document, 'face-front', [1, 2, 3, 255]))
    expect(session.document.textures[0]!.normalMap!.sourceBytes).toBe(heightBytes)
    const colorAfter = session.document.textures[0]!.pixels
    session.apply(() => fillHeightFaceInDocument(session.document, 'face-front', 200))
    expect(session.document.textures[0]!.pixels).toBe(colorAfter)
  })

  it('painting without a height layer rejects before any preview', () => {
    const doc = makeDocument(8, 8, [fullFace()])
    const session = new EditorSession(doc)
    // Construction opens the transaction; the first sample rejects and the
    // caller cancels, leaving document + history untouched.
    const stroke = beginHeightStroke(session, { tool: 'pencil', value: 10 })
    expect(() =>
      stroke.addSample({
        textureId: 'page',
        slot: 0,
        faceId: 'face-front',
        x: 2,
        y: 2,
      }),
    ).toThrow(/no height layer/)
    stroke.cancel()
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })

  it('startup failure before assignment adds no entry and leaks no label (7mjw)', () => {
    const { session } = sessionWithHeight()
    expect(() =>
      beginHeightStroke(session, { tool: 'pencil', value: 999, historyLabel: 'Paint height' }),
    ).toThrow('Height value')
    expect(() =>
      beginHeightStroke(session, {
        tool: 'pencil',
        value: 64,
        brushSize: 0,
        historyLabel: 'Paint height',
      }),
    ).toThrow('brush size')
    expect(session.isEditing).toBe(false)
    expect(session.undoDepth).toBe(0)
    expect(session.listHistoryEntries()).toEqual([])
    expect(session.apply((d) => ({ ...d, name: `${d.name} next` }))).toBe(true)
    expect(session.listHistoryEntries().map((entry) => entry.label)).toEqual([
      DEFAULT_HISTORY_LABEL,
    ])
  })

  it('successful height stroke keeps its label; cancel/no-op stay clean (7mjw)', () => {
    const { session } = sessionWithHeight()
    const sample = { textureId: 'page', slot: 0, faceId: 'face-front', x: 3, y: 3 }

    const ok = beginHeightStroke(session, {
      tool: 'pencil',
      value: 64,
      historyLabel: 'Paint height',
    })
    expect(ok.addSample(sample)).toBe(true)
    expect(ok.commit()).toBe(true)
    expect(session.listHistoryEntries().map((entry) => entry.label)).toEqual([
      'Paint height',
    ])

    const cancelled = beginHeightStroke(session, {
      tool: 'pencil',
      value: 200,
      historyLabel: 'Paint height',
    })
    cancelled.addSample({ ...sample, x: 4 })
    cancelled.cancel()
    expect(session.undoDepth).toBe(1)

    const noop = beginHeightStroke(session, {
      tool: 'pencil',
      value: 64,
      historyLabel: 'Paint height',
    })
    // Same value already written by the committed stroke: no change.
    expect(noop.addSample(sample)).toBe(false)
    expect(noop.commit()).toBe(false)
    expect(session.undoDepth).toBe(1)

    expect(session.apply((d) => ({ ...d, name: `${d.name} next` }))).toBe(true)
    expect(session.listHistoryEntries().map((entry) => entry.label)).toEqual([
      'Paint height',
      DEFAULT_HISTORY_LABEL,
    ])
  })
})
