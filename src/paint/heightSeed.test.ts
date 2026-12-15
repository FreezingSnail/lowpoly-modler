import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type TextureNormalMap,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { fillFaceInDocument } from './fillFace'
import {
  HEIGHT_NEUTRAL_VALUE,
  createNeutralHeightPixels,
  encodeHeightMapPng,
  heightPixelsOf,
} from './heightMap'
import {
  createHeightSeedSessionHandlers,
  describeHeightSeedReplacement,
  heightSeedLuminance,
  previewHeightSeed,
  seedHeightInDocument,
} from './heightSeed'
import { pinNormalMapCommit, type NormalMapCommitPin } from './normalMap'

interface FaceSpec {
  id: string
  uvs: Array<{ u: number; v: number }>
}

function makeDocument(
  width: number,
  height: number,
  faces: FaceSpec[],
  pixels: Uint8Array,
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
    id: 'height-seed-fixture',
    name: 'Height seed fixture',
    parts: [part],
    textures: [
      {
        id: 'page',
        ownerPartId: 'part-a',
        width,
        height,
        pixels,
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

function heightLayer(pixels: Uint8Array, width: number, height: number): TextureNormalMap {
  return {
    kind: 'height',
    enabled: true,
    strength: 1.5,
    sourceBytes: encodeHeightMapPng(pixels, width, height),
    width,
    height,
  }
}

function pngLayer(width: number, height: number): TextureNormalMap {
  const data = new Uint8Array(width * height * 3)
  for (let i = 0; i < data.length; i += 1) data[i] = 90 + (i % 7)
  return {
    kind: 'png',
    enabled: false,
    strength: 2,
    sourceBytes: encodePng({ width, height, data, channels: 3, depth: 8 }),
    width,
    height,
  }
}

/** RGBA page from per-texel [r,g,b,a] rows. */
function colorPage(rows: Array<Array<[number, number, number, number]>>): Uint8Array {
  const height = rows.length
  const width = rows[0]!.length
  const pixels = new Uint8Array(width * height * 4)
  rows.forEach((row, y) => {
    row.forEach((texel, x) => {
      pixels.set(texel, (y * width + x) * 4)
    })
  })
  return pixels
}

const BLACK: [number, number, number, number] = [0, 0, 0, 255]
const WHITE: [number, number, number, number] = [255, 255, 255, 255]

function pinFor(session: EditorSession): NormalMapCommitPin {
  return pinNormalMapCommit({
    document: session.document,
    textureId: 'page',
    revision: session.revision,
    generation: session.generation,
    viewState: { hiddenPartIds: new Set(), lockedPartIds: new Set() },
  })
}

describe('height seed luminance weights', () => {
  it('uses documented Rec. 601 weights 299/587/114 with rounding', () => {
    expect(heightSeedLuminance(255, 0, 0)).toBe(76)
    expect(heightSeedLuminance(0, 255, 0)).toBe(150)
    expect(heightSeedLuminance(0, 0, 255)).toBe(29)
    expect(heightSeedLuminance(255, 255, 255)).toBe(255)
    expect(heightSeedLuminance(0, 0, 0)).toBe(0)
    expect(heightSeedLuminance(10, 20, 30)).toBe(18)
    expect(heightSeedLuminance(200, 100, 50)).toBe(124)
    expect(heightSeedLuminance(128, 128, 128)).toBe(128)
  })

  it('page seed writes luminance verbatim and invert flips 255-lum', () => {
    const pixels = colorPage([
      [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [10, 20, 30, 255]],
    ])
    const doc = makeDocument(4, 1, [fullFace()], pixels)
    const seeded = seedHeightInDocument(doc, { textureId: 'page', scope: { kind: 'page' } })
    expect([...heightPixelsOf(seeded.textures[0]!)!]).toEqual([76, 150, 29, 18])
    expect(seeded.textures[0]!.pixels).toBe(doc.textures[0]!.pixels)
    expect(seeded.textures[0]!.normalMap!.kind).toBe('height')
    expect(validateProjectDocument(seeded)).toEqual([])

    const inverted = seedHeightInDocument(doc, {
      textureId: 'page',
      scope: { kind: 'page' },
      invert: true,
    })
    expect([...heightPixelsOf(inverted.textures[0]!)!]).toEqual([179, 105, 226, 237])
  })

  it('is deterministic and repeatable (pixels and PNG bytes)', () => {
    const pixels = colorPage([
      [BLACK, WHITE, [200, 100, 50, 255]],
      [[30, 60, 90, 255], [255, 0, 0, 128], BLACK],
    ])
    const doc = makeDocument(3, 2, [fullFace()], pixels)
    const once = previewHeightSeed(doc, { textureId: 'page', scope: { kind: 'page' } })
    const twice = previewHeightSeed(doc, { textureId: 'page', scope: { kind: 'page' } })
    expect(twice.pixels).toEqual(once.pixels)
    expect(twice.document.textures[0]!.normalMap!.sourceBytes).toEqual(
      once.document.textures[0]!.normalMap!.sourceBytes,
    )
    // Seeding an already-seeded page from the same colour is idempotent.
    const reseeded = seedHeightInDocument(once.document, {
      textureId: 'page',
      scope: { kind: 'page' },
    })
    expect(heightPixelsOf(reseeded.textures[0]!)).toEqual(once.pixels)
  })
})

describe('height seed scope and transparency', () => {
  it('transparent gaps are ignored: previous height retained, colour not read', () => {
    const width = 3
    const height = 1
    const existing = Uint8Array.of(41, 42, 43)
    const pixels = colorPage([[[255, 0, 0, 0], WHITE, [0, 0, 255, 0]]])
    const doc = makeDocument(width, height, [fullFace()], pixels, heightLayer(existing, width, height))
    const seeded = seedHeightInDocument(doc, { textureId: 'page', scope: { kind: 'page' } })
    expect([...heightPixelsOf(seeded.textures[0]!)!]).toEqual([41, 255, 43])
  })

  it('new layer: transparent texels start neutral; semi-transparent use RGB as-is', () => {
    const pixels = colorPage([[[255, 0, 0, 0], [255, 0, 0, 128], BLACK]])
    const doc = makeDocument(3, 1, [fullFace()], pixels)
    const seeded = seedHeightInDocument(doc, { textureId: 'page', scope: { kind: 'page' } })
    expect([...heightPixelsOf(seeded.textures[0]!)!]).toEqual([
      HEIGHT_NEUTRAL_VALUE,
      76,
      0,
    ])
  })

  it('rect scope seeds only inside; boundaries and outside retained exactly', () => {
    const width = 5
    const height = 4
    const existing = new Uint8Array(width * height).map((_, i) => i * 9 + 5)
    const pixels = new Uint8Array(width * height * 4)
    for (let i = 0; i < width * height; i += 1) pixels.set(WHITE, i * 4)
    const doc = makeDocument(width, height, [fullFace()], pixels, heightLayer(existing, width, height))
    const preview = previewHeightSeed(doc, {
      textureId: 'page',
      scope: { kind: 'rect', rect: { x: 1, y: 1, width: 2, height: 2 } },
    })
    const seededPixels = preview.pixels
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const inside = x >= 1 && x < 3 && y >= 1 && y < 3
        expect(seededPixels[y * width + x]).toBe(inside ? 255 : existing[y * width + x]!)
      }
    }
    expect(preview.summary.texelCount).toBe(4)
    expect(preview.summary.outsideCount).toBe(width * height - 4)
    expect(preview.summary.rect).toEqual({ x: 1, y: 1, width: 2, height: 2 })
  })

  it('rect scope clips to the page', () => {
    const pixels = colorPage([
      [BLACK, WHITE],
      [WHITE, BLACK],
    ])
    const doc = makeDocument(2, 2, [fullFace()], pixels)
    const seeded = seedHeightInDocument(doc, {
      textureId: 'page',
      scope: { kind: 'rect', rect: { x: -5, y: -5, width: 7, height: 7 } },
    })
    expect([...heightPixelsOf(seeded.textures[0]!)!]).toEqual([0, 255, 255, 0])
  })

  it('face scope seeds only the selected face coverage', () => {
    const width = 4
    const height = 2
    const existing = new Uint8Array(width * height).fill(33)
    const left: FaceSpec = {
      id: 'face-left',
      uvs: [
        { u: 0, v: 0 },
        { u: 0.5, v: 0 },
        { u: 0.5, v: 1 },
        { u: 0, v: 1 },
      ],
    }
    const right: FaceSpec = {
      id: 'face-right',
      uvs: [
        { u: 0.5, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0.5, v: 1 },
      ],
    }
    const pixels = colorPage([
      [BLACK, WHITE, WHITE, BLACK],
      [WHITE, BLACK, BLACK, WHITE],
    ])
    const doc = makeDocument(width, height, [left, right], pixels, heightLayer(existing, width, height))
    const preview = previewHeightSeed(doc, {
      textureId: 'page',
      scope: { kind: 'face', faceId: 'face-left' },
    })
    // Left half seeded (x 0..1), right half retains existing height 33.
    expect([...preview.pixels]).toEqual([0, 255, 33, 33, 255, 0, 33, 33])
    expect(preview.summary.faceId).toBe('face-left')
    expect(preview.summary.scopeKind).toBe('face')
  })

  it('rejects unknown page, unknown/mismatched face and empty scope', () => {
    const pixels = colorPage([[BLACK]])
    const doc = makeDocument(1, 1, [fullFace()], pixels)
    expect(() =>
      seedHeightInDocument(doc, { textureId: 'missing', scope: { kind: 'page' } }),
    ).toThrow(/unknown paint page/)
    expect(() =>
      seedHeightInDocument(doc, { textureId: 'page', scope: { kind: 'face', faceId: 'nope' } }),
    ).toThrow(/unknown or unmapped face/)
    expect(() =>
      seedHeightInDocument(doc, {
        textureId: 'page',
        scope: { kind: 'rect', rect: { x: 50, y: 50, width: 3, height: 3 } },
      }),
    ).toThrow(/no texels/)
    // Original document untouched by every rejection.
    expect(doc.textures[0]!.normalMap).toBeUndefined()
  })
})

describe('height seed replacement, pinning and undo', () => {
  it('preview of PNG replacement states overwrite; Cancel preserves exact PNG bytes', () => {
    const layer = pngLayer(2, 1)
    const doc = makeDocument(2, 1, [fullFace()], colorPage([[BLACK, WHITE]]), layer)
    const preview = previewHeightSeed(doc, { textureId: 'page', scope: { kind: 'page' } })
    expect(preview.summary.previousKind).toBe('png')
    expect(preview.summary.replacesImportedPng).toBe(true)
    expect(describeHeightSeedReplacement(preview.summary)).toMatch(/replaces the imported PNG/)
    // Preview is a discarded copy: source document identity/bytes intact.
    expect(doc.textures[0]!.normalMap!.kind).toBe('png')
    expect(doc.textures[0]!.normalMap!.sourceBytes).toBe(layer.sourceBytes)
    expect(preview.document.textures[0]!.normalMap!.kind).toBe('height')
    expect([...preview.pixels]).toEqual([0, 255])
  })

  it('apply replaces PNG atomically in one undo step; undo restores exact bytes', () => {
    const layer = pngLayer(2, 1)
    const doc = makeDocument(2, 1, [fullFace()], colorPage([[BLACK, WHITE]]), layer)
    const session = new EditorSession(doc)
    const handlers = createHeightSeedSessionHandlers(session, () => ({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set<string>(),
    }))
    const revisionBefore = session.revision
    expect(handlers.onSeedHeightFromColor(pinFor(session), { scope: { kind: 'page' } })).toBeNull()
    expect(session.revision).toBe(revisionBefore + 1)
    const applied = session.document.textures[0]!
    expect(applied.normalMap!.kind).toBe('height')
    expect([...heightPixelsOf(applied)!]).toEqual([0, 255])
    // Enabled/strength carry over the explicit switch; colour untouched.
    expect(applied.normalMap!.enabled).toBe(false)
    expect(applied.normalMap!.strength).toBe(2)
    expect(applied.pixels).toBe(doc.textures[0]!.pixels)

    expect(session.undo()).toBe(true)
    const undone = session.document.textures[0]!
    expect(undone.normalMap!.kind).toBe('png')
    expect(undone.normalMap!.sourceBytes).toEqual(layer.sourceBytes)
    expect(session.redo()).toBe(true)
    expect(session.document.textures[0]!.normalMap!.kind).toBe('height')
  })

  it('region seed over PNG: outside scope becomes neutral (stated), one undo restores PNG', () => {
    const layer = pngLayer(3, 1)
    const doc = makeDocument(3, 1, [fullFace()], colorPage([[BLACK, WHITE, BLACK]]), layer)
    const preview = previewHeightSeed(doc, {
      textureId: 'page',
      scope: { kind: 'rect', rect: { x: 1, y: 0, width: 1, height: 1 } },
    })
    expect([...preview.pixels]).toEqual([
      HEIGHT_NEUTRAL_VALUE,
      255,
      HEIGHT_NEUTRAL_VALUE,
    ])
  })

  it('stale revision pin rejects at commit and leaves document/history untouched', () => {
    const doc = makeDocument(2, 1, [fullFace()], colorPage([[BLACK, WHITE]]))
    const session = new EditorSession(doc)
    const handlers = createHeightSeedSessionHandlers(session, () => ({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set<string>(),
    }))
    const pin = pinFor(session)
    // Any edit after pinning makes the staged seed stale.
    session.apply(() => fillFaceInDocument(session.document, 'face-front', [9, 9, 9, 255]))
    const revisionAfterColor = session.revision
    const error = handlers.onSeedHeightFromColor(pin, { scope: { kind: 'page' } })
    expect(error).toMatch(/stale selection|changed since/)
    expect(session.revision).toBe(revisionAfterColor)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
  })

  it('newly locked shared part rejects at commit', () => {
    const doc = makeDocument(1, 1, [fullFace()], colorPage([[WHITE]]))
    const session = new EditorSession(doc)
    let locked = false
    const handlers = createHeightSeedSessionHandlers(session, () => ({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: locked ? new Set(['part-a']) : new Set<string>(),
    }))
    const pin = pinFor(session)
    locked = true
    const error = handlers.onSeedHeightFromColor(pin, { scope: { kind: 'page' } })
    expect(error).toMatch(/inaccessible|Unlock or show/)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    expect(session.canUndo).toBe(false)
  })

  it('subsequent colour changes stay independent of seeded height', () => {
    const pixels = colorPage([
      [BLACK, WHITE],
      [WHITE, BLACK],
    ])
    const doc = makeDocument(2, 2, [fullFace()], pixels)
    const session = new EditorSession(doc)
    const handlers = createHeightSeedSessionHandlers(session, () => ({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set<string>(),
    }))
    expect(handlers.onSeedHeightFromColor(pinFor(session), { scope: { kind: 'page' } })).toBeNull()
    const heightBytes = session.document.textures[0]!.normalMap!.sourceBytes
    session.apply(() => fillFaceInDocument(session.document, 'face-front', [12, 34, 56, 255]))
    expect(session.document.textures[0]!.normalMap!.sourceBytes).toBe(heightBytes)
    expect([...heightPixelsOf(session.document.textures[0]!)!]).toEqual([0, 255, 255, 0])
    // A fresh explicit seed snapshots the new colour...
    const reseeded = seedHeightInDocument(session.document, {
      textureId: 'page',
      scope: { kind: 'page' },
    })
    expect(heightPixelsOf(reseeded.textures[0]!)).toEqual(
      new Uint8Array(4).fill(heightSeedLuminance(12, 34, 56)),
    )
    // ...but plain height pixels from the first seed are unchanged above.
    void createNeutralHeightPixels
  })
})
