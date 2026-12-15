import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  assignNormalMap,
  decodeNormalMapPng,
  removeNormalMap,
  setNormalMapEnabled,
  setNormalMapStrength,
} from './normalMap'

const SIZE = 8

function greyPixels(): Uint8Array {
  const pixels = new Uint8Array(SIZE * SIZE * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 180
    pixels[index + 1] = 170
    pixels[index + 2] = 160
    pixels[index + 3] = 255
  }
  return pixels
}

function baseDocument(): ProjectDocument {
  const part = createPart({
    id: 'part-box',
    name: 'Box',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: -1, y: -1, z: 0 } },
        { id: 'v1', position: { x: 1, y: -1, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-front',
          vertexIds: ['v0', 'v1', 'v2', 'v3'],
          baseColor: [180, 170, 160, 255],
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
  return createProject({
    id: 'normal-fixture',
    name: 'Normal fixture',
    parts: [part],
    textures: [
      {
        id: 'page',
        ownerPartId: 'part-box',
        width: SIZE,
        height: SIZE,
        pixels: greyPixels(),
      },
    ],
  })
}

/** Asymmetric ridge: left half tilts -x, right half tilts +x, alpha junk. */
function ridgePngRgba(): Uint8Array {
  const data = new Uint8Array(SIZE * SIZE * 4)
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const offset = (y * SIZE + x) * 4
      const left = x < SIZE / 2
      data[offset] = left ? 37 : 218
      data[offset + 1] = 128
      data[offset + 2] = 218
      data[offset + 3] = left ? 0 : 77
    }
  }
  return encodePng({ width: SIZE, height: SIZE, data, channels: 4, depth: 8 })
}

function ridgePngRgb(): Uint8Array {
  const data = new Uint8Array(SIZE * SIZE * 3)
  for (let index = 0; index < data.length; index += 3) {
    const x = Math.floor(index / 3) % SIZE
    data[index] = x < SIZE / 2 ? 37 : 218
    data[index + 1] = 128
    data[index + 2] = 218
  }
  return encodePng({ width: SIZE, height: SIZE, data, channels: 3, depth: 8 })
}

describe('normal map PNG decode', () => {
  it('accepts RGBA and disregards alpha', () => {
    const decoded = decodeNormalMapPng(ridgePngRgba(), {
      width: SIZE,
      height: SIZE,
    })
    expect(decoded.channels).toBe(4)
    expect(decoded.pixels[0]).toBe(37)
    expect(decoded.pixels[3]).toBe(255)
    expect(decoded.pixels[4 * 7 + 3]).toBe(255)
  })

  it('accepts RGB', () => {
    const decoded = decodeNormalMapPng(ridgePngRgb(), {
      width: SIZE,
      height: SIZE,
    })
    expect(decoded.channels).toBe(3)
    expect(decoded.pixels[0]).toBe(37)
  })

  it('rejects invalid dimensions with the page size in the message', () => {
    const wrong = encodePng({
      width: 4,
      height: SIZE,
      data: new Uint8Array(4 * SIZE * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    expect(() =>
      decodeNormalMapPng(wrong, { width: SIZE, height: SIZE }),
    ).toThrow(/4x8.*8x8|match the page dimensions/)
  })

  it('rejects corrupt and non-PNG bytes', () => {
    expect(() =>
      decodeNormalMapPng(new Uint8Array([1, 2, 3]), {
        width: SIZE,
        height: SIZE,
      }),
    ).toThrow(/not a PNG/)
    const truncated = ridgePngRgb().slice(0, 40)
    expect(() =>
      decodeNormalMapPng(truncated, { width: SIZE, height: SIZE }),
    ).toThrow(/could not be decoded/)
    expect(() =>
      decodeNormalMapPng(new Uint8Array(0), { width: SIZE, height: SIZE }),
    ).toThrow(/no PNG data/)
  })
})

describe('normal map document edits', () => {
  it('assigns a layer with default strength and copies the bytes', () => {
    const bytes = ridgePngRgba()
    const next = assignNormalMap(baseDocument(), 'page', bytes)
    const normalMap = next.textures[0]!.normalMap
    expect(normalMap).toBeDefined()
    expect(normalMap!.kind).toBe('png')
    expect(normalMap!.enabled).toBe(true)
    expect(normalMap!.strength).toBe(1)
    expect(normalMap!.width).toBe(SIZE)
    bytes[20] = 99
    expect(normalMap!.sourceBytes[20]).not.toBe(99)
    expect(validateProjectDocument(next)).toEqual([])
  })

  it('rejects wrong dimensions atomically (previous layer kept by caller)', () => {
    const doc = assignNormalMap(baseDocument(), 'page', ridgePngRgb())
    const wrong = encodePng({
      width: SIZE,
      height: SIZE / 2,
      data: new Uint8Array(SIZE * (SIZE / 2) * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    expect(() => assignNormalMap(doc, 'page', wrong)).toThrow(/dimensions/)
    expect(doc.textures[0]!.normalMap).toBeDefined()
  })

  it('rejects unknown pages and out-of-range strength', () => {
    const doc = baseDocument()
    expect(() => assignNormalMap(doc, 'nope', ridgePngRgb())).toThrow(
      /unknown paint page/,
    )
    expect(() =>
      assignNormalMap(doc, 'page', ridgePngRgb(), { strength: 5 }),
    ).toThrow(/strength/)
    expect(() =>
      assignNormalMap(doc, 'page', ridgePngRgb(), { strength: Number.NaN }),
    ).toThrow(/strength/)
  })

  it('removes the layer; removing an absent layer is a no-op', () => {
    const doc = baseDocument()
    expect(removeNormalMap(doc, 'page')).toBe(doc)
    const withMap = assignNormalMap(doc, 'page', ridgePngRgb())
    const removed = removeNormalMap(withMap, 'page')
    expect(removed.textures[0]!.normalMap).toBeUndefined()
    expect(removed.textures[0]!.pixels).toEqual(withMap.textures[0]!.pixels)
  })

  it('toggles enabled/strength without touching bytes', () => {
    const withMap = assignNormalMap(baseDocument(), 'page', ridgePngRgb(), {
      strength: 2,
    })
    const disabled = setNormalMapEnabled(withMap, 'page', false)
    expect(disabled.textures[0]!.normalMap!.enabled).toBe(false)
    expect(disabled.textures[0]!.normalMap!.sourceBytes).toEqual(
      withMap.textures[0]!.normalMap!.sourceBytes,
    )
    const restyled = setNormalMapStrength(disabled, 'page', 0)
    expect(restyled.textures[0]!.normalMap!.strength).toBe(0)
    expect(() => setNormalMapStrength(doc0(), 'page', 1)).toThrow(/no normal map/)
  })
})

function doc0(): ProjectDocument {
  return baseDocument()
}

describe('normal map undo', () => {
  it('assign and remove are single undo steps', () => {
    const session = new EditorSession(baseDocument())
    expect(
      session.apply((doc) => assignNormalMap(doc, 'page', ridgePngRgb())),
    ).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeDefined()
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeDefined()
    expect(
      session.apply((doc) => removeNormalMap(doc, 'page')),
    ).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeDefined()
  })

  it('rejected import leaves session revision and history untouched', () => {
    const session = new EditorSession(baseDocument())
    const revision = session.revision
    expect(() =>
      session.apply((doc) => assignNormalMap(doc, 'page', new Uint8Array([9]))),
    ).toThrow()
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
  })
})
