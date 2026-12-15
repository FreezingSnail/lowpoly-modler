/**
 * 7t3.5 relief preservation: both source kinds (imported PNG normals
 * and grayscale height) through owned copies, shared pages, atlas
 * slot copies, mirroring (incl. double mirrors), resize, sheet
 * packing, UV transforms, external colour refresh and undo — plus
 * atomic preflight refusal for conflicting layers. Synthetic
 * fixtures only; existing examples untouched.
 */
import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  findLayoutViolations,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { duplicatePart, mirrorPart } from '../editor/copyPart'
import { remapComponentDocument } from '../editor/componentInsert'
import { paintSlotLocation } from './allocateUv'
import {
  applyAsepriteFrame,
  createAsepriteLinkTarget,
} from './asepriteLink'
import {
  assignHeightMap,
  buildTextureIslandIds,
  createHeightMap,
  encodeHeightMapPng,
  heightPixelsOf,
  withHeightPixels,
} from './heightMap'
import { assignNormalMap, decodeNormalMapPng } from './normalMap'
import { packTextureSheet, planPackTextureSheet } from './packTextureSheet'
import { resizeProjectTexture } from './resizeTexture'
import {
  createNeutralReliefField,
  decodeReliefField,
  flipReliefRegion,
  reliefTexel,
  rotateReliefRegion,
} from './reliefTransform'
import { projectUvDocument, SheetOpError, transformUvDocument } from './sheetOps'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function solidPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 180
    pixels[index + 1] = 170
    pixels[index + 2] = 160
    pixels[index + 3] = 255
  }
  return pixels
}

/** Distinct per-texel normal pattern; texel (0,0) is an extreme slope. */
function patternNormalPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (255 - x * 3 - y) % 256
      pixels[offset + 1] = (30 + x + y * 5) % 256
      pixels[offset + 2] = 200
      pixels[offset + 3] = 255
    }
  }
  return pixels
}

function patternNormalPng(width: number, height: number): Uint8Array {
  const rgba = patternNormalPixels(width, height)
  const data = new Uint8Array(width * height * 3)
  for (let source = 0, target = 0; target < data.length;) {
    data[target++] = rgba[source++]!
    data[target++] = rgba[source++]!
    data[target++] = rgba[source++]!
    source += 1
  }
  return encodePng({ width, height, data, channels: 3, depth: 8 })
}

function patternHeightPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = (x * 31 + y * 17 + 9) % 256
    }
  }
  return pixels
}

type ReliefKindUnderTest = 'png' | 'height'

function quadPart(
  id: string,
  textureId: string | null,
  uvs: Array<{ u: number; v: number }> | null = [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ],
): ReturnType<typeof createPart> {
  const mapped = textureId !== null && uvs !== null
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        mapped
          ? {
              id: `${id}-face`,
              vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
              baseColor: [180, 170, 160, 255] as const,
              textureId,
              slot: 0,
              uvs,
            }
          : {
              id: `${id}-face`,
              vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
              baseColor: [180, 170, 160, 255] as const,
              textureId: null,
              slot: null,
              uvs: null,
            },
      ],
    },
  })
}

function withRelief(
  doc: ProjectDocument,
  textureId: string,
  kind: ReliefKindUnderTest,
  width: number,
  height: number,
  options?: { strength?: number; enabled?: boolean },
): ProjectDocument {
  return kind === 'png'
    ? assignNormalMap(doc, textureId, patternNormalPng(width, height), options)
    : assignHeightMap(
        doc,
        textureId,
        encodeHeightMapPng(patternHeightPixels(width, height), width, height),
        options,
      )
}

/** Re-slot a mapped quad fixture face (e.g. onto atlas page 2). */
function withSlot(
  part: ReturnType<typeof quadPart>,
  slot: number,
): ReturnType<typeof quadPart> {
  ;(part.mesh.faces[0] as MappedFace).slot = slot
  return part
}

function textureOf(doc: ProjectDocument, id: string): TextureRecord {
  const texture = doc.textures.find((candidate) => candidate.id === id)
  if (texture === undefined) throw new Error(`missing texture ${id}`)
  return texture
}

function faceOf(doc: ProjectDocument, partId: string): MappedFace {
  const part = doc.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part.mesh.faces[0] as MappedFace
}

/** Decoded relief texels (RGBA for PNG, gray for height) of one texture. */
function reliefPixelsOf(texture: TextureRecord): Uint8Array {
  const layer = texture.normalMap
  if (layer === undefined) throw new Error(`texture ${texture.id} has no relief`)
  if (layer.kind === 'png') {
    return decodeNormalMapPng(layer.sourceBytes, texture).pixels
  }
  return heightPixelsOf(texture)!
}

function slotBlock(texture: TextureRecord, slot: number): Uint8Array {
  const pixels = reliefPixelsOf(texture)
  const bpp = texture.normalMap!.kind === 'png' ? 4 : 1
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const block = new Uint8Array(32 * 32 * bpp)
  for (let row = 0; row < 32; row += 1) {
    const offset = ((location.y + row) * texture.width + location.x) * bpp
    block.set(pixels.subarray(offset, offset + 32 * bpp), row * 32 * bpp)
  }
  return block
}

function ownedDocument(kind: ReliefKindUnderTest): ProjectDocument {
  const doc = createProject({
    id: 'relief-owned',
    name: 'Relief owned',
    parts: [quadPart('part-a', 'page-a')],
    textures: [
      {
        id: 'page-a',
        ownerPartId: 'part-a',
        width: 16,
        height: 16,
        pixels: solidPixels(16, 16),
      },
    ],
  })
  return withRelief(doc, 'page-a', kind, 16, 16, { strength: 2.5, enabled: false })
}

function atlasDocument(kind: ReliefKindUnderTest): ProjectDocument {
  const doc = createProject({
    id: 'relief-atlas',
    name: 'Relief atlas',
    parts: [
      quadPart('part-a', 'project-atlas', [
        { u: 0, v: 0 },
        { u: 32 / 256, v: 0 },
        { u: 32 / 256, v: 32 / 256 },
        { u: 0, v: 32 / 256 },
      ]),
    ],
    textures: [
      {
        id: 'project-atlas',
        ownerPartId: 'part-a',
        width: 256,
        height: 256,
        pixels: solidPixels(256, 256),
      },
    ],
  })
  return withRelief(doc, 'project-atlas', kind, 256, 256)
}

function sheetDocument(
  kind: ReliefKindUnderTest,
  options?: { locked?: boolean },
): ProjectDocument {
  const texture: TextureRecord = {
    id: 'sheet-1',
    ownerPartId: 'part-a',
    width: 16,
    height: 16,
    pixels: solidPixels(16, 16),
    kind: 'imported',
    source: {
      name: 'Sheet',
      uri: null,
      mimeType: 'image/png',
      width: 16,
      height: 16,
      wrap: 'clamp',
    },
    ...(options?.locked === true
      ? {
          layout: {
            regions: [{ name: 'r', x: 0, y: 0, width: 8, height: 8 }],
            locked: true,
          },
        }
      : {}),
  }
  const doc = createProject({
    id: 'relief-sheet',
    name: 'Relief sheet',
    parts: [
      quadPart('part-a', 'sheet-1', [
        { u: 0, v: 0 },
        { u: 0.5, v: 0 },
        { u: 0.5, v: 0.5 },
        { u: 0, v: 0.5 },
      ]),
    ],
    textures: [texture],
  })
  return withRelief(doc, 'sheet-1', kind, 16, 16)
}

// ---------------------------------------------------------------------------
// reliefTransform orientation rules
// ---------------------------------------------------------------------------

describe('reliefTransform rotations and flips', () => {
  it('rotates PNG texels CW and reorients vectors with them', () => {
    const field = createNeutralReliefField('png', 4, 4)
    const rgba = patternNormalPixels(4, 4)
    field.pixels.set(rgba)
    const before = new Uint8Array(rgba)
    rotateReliefRegion(field, 0, 0, 4, 1)
    // Source (0,0) moves to (3,0) with (nx,ny)->(-ny,nx): R'=255-G, G'=R.
    const movedTopRight = reliefTexel(field, 3, 0)
    expect(movedTopRight[0]).toBe(255 - before[1]!)
    expect(movedTopRight[1]).toBe(before[0]!)
    expect(movedTopRight[2]).toBe(before[2]!)
    // Source (3,3) moves to (0,3).
    const src33 = 4 * (3 * 4 + 3)
    const movedBottomLeft = reliefTexel(field, 0, 3)
    expect(movedBottomLeft[0]).toBe(255 - before[src33 + 1]!)
    expect(movedBottomLeft[1]).toBe(before[src33]!)
    // Four CW turns restore byte-for-byte.
    rotateReliefRegion(field, 0, 0, 4, 3)
    expect(field.pixels).toEqual(before)
  })

  it('flips negate the matching PNG component; height scalars only move', () => {
    const png = createNeutralReliefField('png', 4, 4)
    png.pixels.set(patternNormalPixels(4, 4))
    const before = new Uint8Array(png.pixels)
    flipReliefRegion(png, 0, 0, 4, 4, { flipU: true })
    expect(reliefTexel(png, 3, 0)[0]).toBe(255 - before[0]!)
    expect(reliefTexel(png, 3, 0)[1]).toBe(before[1]!)
    flipReliefRegion(png, 0, 0, 4, 4, { flipV: true })
    flipReliefRegion(png, 0, 0, 4, 4, { flipV: true })
    flipReliefRegion(png, 0, 0, 4, 4, { flipU: true })
    expect(png.pixels).toEqual(before)
  })

  it('height rotation moves scalars without reorientation values', () => {
    const field = createNeutralReliefField('height', 4, 4)
    field.pixels.set(patternHeightPixels(4, 4))
    const before = [...field.pixels].sort((a, b) => a - b)
    rotateReliefRegion(field, 0, 0, 4, 1)
    expect([...field.pixels].sort((a, b) => a - b)).toEqual(before)
    // Source (0,0) value lands at (3,0) unchanged.
    expect(reliefTexel(field, 3, 0)[0]).toBe(patternHeightPixels(4, 4)[0]!)
  })
})

// ---------------------------------------------------------------------------
// Copy independence / sharing
// ---------------------------------------------------------------------------

describe('copy independence and sharing', () => {
  it.each(['png', 'height'] as const)(
    'owned %s copies carry kind/strength/enabled independently',
    (kind) => {
      const doc = ownedDocument(kind)
      const result = duplicatePart(doc, 'part-a', { id: 'part-copy' })
      const copyTexture = result.document.textures.find(
        (t) => t.ownerPartId === 'part-copy',
      )!
      expect(copyTexture.normalMap!.kind).toBe(kind)
      expect(copyTexture.normalMap!.strength).toBe(2.5)
      expect(copyTexture.normalMap!.enabled).toBe(false)
      expect(reliefPixelsOf(copyTexture)).toEqual(reliefPixelsOf(textureOf(doc, 'page-a')))
      expect(copyTexture.normalMap!.sourceBytes).not.toBe(
        textureOf(doc, 'page-a').normalMap!.sourceBytes,
      )

      const mutated =
        kind === 'png'
          ? assignNormalMap(result.document, copyTexture.id, encodePng({
              width: 16,
              height: 16,
              data: new Uint8Array(16 * 16 * 3).fill(90),
              channels: 3,
              depth: 8,
            }))
          : withHeightPixels(
              result.document,
              copyTexture.id,
              new Uint8Array(16 * 16).fill(7),
            )
      expect(textureOf(mutated, 'page-a').normalMap!.sourceBytes).toEqual(
        textureOf(doc, 'page-a').normalMap!.sourceBytes,
      )
    },
  )

  it('shared imported page copies fresh per duplicate; non-owned shared page stays linked', () => {
    const sheet: TextureRecord = {
      id: 'sheet-1',
      ownerPartId: 'part-a',
      width: 16,
      height: 16,
      pixels: solidPixels(16, 16),
      kind: 'imported',
      source: {
        name: 'Sheet',
        uri: null,
        mimeType: 'image/png',
        width: 16,
        height: 16,
        wrap: 'clamp',
      },
    }
    const base = createProject({
      id: 'relief-shared',
      name: 'Relief shared',
      parts: [quadPart('part-a', 'sheet-1'), quadPart('part-b', 'sheet-1')],
      textures: [sheet],
    })
    const doc = assignNormalMap(base, 'sheet-1', patternNormalPng(16, 16), {
      strength: 1.5,
    })
    const result = duplicatePart(doc, 'part-b', { id: 'part-b-copy' })
    const copyFace = faceOf(result.document, 'part-b-copy')
    expect(copyFace.textureId).not.toBe('sheet-1')
    const copyTexture = textureOf(result.document, copyFace.textureId!)
    expect(copyTexture.normalMap!.strength).toBe(1.5)
    expect(reliefPixelsOf(copyTexture)).toEqual(reliefPixelsOf(sheetTextureOf(doc)))
    const mutated = assignNormalMap(result.document, copyTexture.id, encodePng({
      width: 16,
      height: 16,
      data: new Uint8Array(16 * 16 * 3).fill(200),
      channels: 3,
      depth: 8,
    }))
    expect(reliefPixelsOf(textureOf(mutated, 'sheet-1'))).toEqual(
      reliefPixelsOf(sheetTextureOf(doc)),
    )

    // Non-imported page owned by another part: the copy stays linked
    // to the same record (instance propagation), relief included.
    const linked = createProject({
      id: 'relief-linked',
      name: 'Relief linked',
      parts: [quadPart('part-a', 'shared'), quadPart('part-b', 'shared')],
      textures: [
        {
          id: 'shared',
          ownerPartId: 'part-a',
          width: 16,
          height: 16,
          pixels: solidPixels(16, 16),
        },
      ],
    })
    const linkedDoc = withRelief(linked, 'shared', 'height', 16, 16)
    const linkedResult = duplicatePart(linkedDoc, 'part-b', { id: 'part-b-copy' })
    expect(faceOf(linkedResult.document, 'part-b-copy').textureId).toBe('shared')
    expect(textureOf(linkedResult.document, 'shared').normalMap!.kind).toBe('height')
  })

  function sheetTextureOf(doc: ProjectDocument): TextureRecord {
    return textureOf(doc, 'sheet-1')
  }
})

// ---------------------------------------------------------------------------
// Atlas copies, mirrors, double mirrors
// ---------------------------------------------------------------------------

describe('atlas copies and mirrors carry relief blocks', () => {
  it.each(['png', 'height'] as const)(
    'atlas %s duplicate fills the fresh slot from the source slot',
    (kind) => {
      const doc = atlasDocument(kind)
      const result = duplicatePart(doc, 'part-a', { id: 'part-copy' })
      const copyFace = faceOf(result.document, 'part-copy')
      expect(copyFace.slot).not.toBe(0)
      const page = textureOf(result.document, copyFace.textureId!)
      expect(slotBlock(page, copyFace.slot!)).toEqual(
        slotBlock(textureOf(doc, 'project-atlas'), 0),
      )
      // Source page and source part untouched.
      expect(faceOf(doc, 'part-a').slot).toBe(0)
      expect(doc.parts).toHaveLength(1)
    },
  )

  it('double mirror returns relief texels and corner pairing to the original', () => {
    const doc = atlasDocument('png')
    const once = mirrorPart(doc, 'part-a', 'x')
    // Mirror keeps per-corner UV pairing (basis mirrors with geometry).
    const sourceFace = faceOf(doc, 'part-a')
    const mirroredFace = faceOf(once.document, once.partId)
    const mirroredVertexId = new Set(mirroredFace.vertexIds)
    expect(mirroredVertexId.size).toBe(4)
    // Atlas copies translate UVs by the slot delta; pairing must hold
    // modulo that translation.
    const sourceLoc = paintSlotLocation(sourceFace.slot!, 256, 256)
    const mirroredLoc = paintSlotLocation(mirroredFace.slot!, 256, 256)
    mirroredFace.vertexIds.forEach((vertexId, index) => {
      const sourceIndex = sourceFace.vertexIds.findIndex(
        (candidate) =>
          once.vertexIdBySourceId.get(candidate) === vertexId,
      )
      expect(sourceIndex).toBeGreaterThanOrEqual(0)
      const sourceUv = sourceFace.uvs[sourceIndex]!
      expect(mirroredFace.uvs[index]!.u).toBeCloseTo(
        (sourceUv.u * 256 - sourceLoc.x + mirroredLoc.x) / 256,
        12,
      )
      expect(mirroredFace.uvs[index]!.v).toBeCloseTo(
        (sourceUv.v * 256 - sourceLoc.y + mirroredLoc.y) / 256,
        12,
      )
    })

    const twice = mirrorPart(once.document, once.partId, 'x', { id: 'part-again' })
    const againFace = faceOf(twice.document, 'part-again')
    const againPage = textureOf(twice.document, againFace.textureId!)
    expect(slotBlock(againPage, againFace.slot!)).toEqual(
      slotBlock(textureOf(doc, 'project-atlas'), 0),
    )
    const againPart = twice.document.parts.find((p) => p.id === 'part-again')!
    const sourcePart = doc.parts[0]!
    expect(againPart.position.x).toBeCloseTo(sourcePart.position.x, 9)
  })

  it('atlas copy refuses when the destination page signature conflicts', () => {
    // Page 0 (strength 2) has a free slot and is filled first by the
    // allocator; the copied face's relief lives on page 1 (strength 1).
    const base = createProject({
      id: 'relief-atlas-conflict',
      name: 'Relief atlas conflict',
      parts: [
        quadPart('part-filler', 'project-atlas', [
          { u: 0, v: 0 },
          { u: 32 / 256, v: 0 },
          { u: 32 / 256, v: 32 / 256 },
          { u: 0, v: 32 / 256 },
        ]),
        withSlot(
          quadPart('part-a', 'project-atlas-page-2', [
            { u: 0, v: 0 },
            { u: 32 / 256, v: 0 },
            { u: 32 / 256, v: 32 / 256 },
            { u: 0, v: 32 / 256 },
          ]),
          64,
        ),
      ],
      textures: [
        {
          id: 'project-atlas',
          ownerPartId: 'part-filler',
          width: 256,
          height: 256,
          pixels: solidPixels(256, 256),
        },
        {
          id: 'project-atlas-page-2',
          ownerPartId: 'part-a',
          width: 256,
          height: 256,
          pixels: solidPixels(256, 256),
        },
      ],
    })
    let doc = assignNormalMap(base, 'project-atlas', patternNormalPng(256, 256), {
      strength: 2,
    })
    doc = assignNormalMap(doc, 'project-atlas-page-2', patternNormalPng(256, 256), {
      strength: 1,
    })
    const sourceBytes = textureOf(doc, 'project-atlas-page-2').normalMap!.sourceBytes
    expect(() => duplicatePart(doc, 'part-a', { id: 'part-copy' })).toThrow(
      /conflicting normal map/,
    )
    expect(doc.parts).toHaveLength(2)
    expect(
      textureOf(doc, 'project-atlas-page-2').normalMap!.sourceBytes,
    ).toBe(sourceBytes)
  })
})

// ---------------------------------------------------------------------------
// Resize (then pack)
// ---------------------------------------------------------------------------

describe('resize carries relief, then packs', () => {
  it.each(['png', 'height'] as const)(
    'atlas %s resize reflows slot blocks onto neutral fields',
    (kind) => {
      const doc = atlasDocument(kind)
      const layer = textureOf(doc, 'project-atlas').normalMap!
      const resized = resizeProjectTexture(doc, 128, 128)
      const face = faceOf(resized, 'part-a')
      const page = textureOf(resized, face.textureId!)
      expect(page.normalMap!.kind).toBe(kind)
      expect(page.normalMap!.strength).toBe(layer.strength)
      expect(page.normalMap!.enabled).toBe(layer.enabled)
      expect(slotBlock(page, face.slot!)).toEqual(
        slotBlock(textureOf(doc, 'project-atlas'), 0),
      )
      // Unused texels are neutral, never smeared pattern.
      const field = decodeReliefField(page.normalMap!, { width: 128, height: 128 })
      const far = reliefTexel(field, 100, 100)
      if (kind === 'png') expect(far).toEqual([128, 128, 255, 255])
      else expect(far).toEqual([128])
      expect(doc.textures[0]!.width).toBe(256)
    },
  )

  it('resize refuses merged pages with conflicting strengths, original intact', () => {
    const base = createProject({
      id: 'relief-resize-conflict',
      name: 'Relief resize conflict',
      parts: [
        quadPart('part-a', 'project-atlas', [
          { u: 0, v: 0 },
          { u: 32 / 256, v: 0 },
          { u: 32 / 256, v: 32 / 256 },
          { u: 0, v: 32 / 256 },
        ]),
        withSlot(
          quadPart('part-b', 'project-atlas-page-2', [
            { u: 0, v: 0 },
            { u: 32 / 256, v: 0 },
            { u: 32 / 256, v: 32 / 256 },
            { u: 0, v: 32 / 256 },
          ]),
          64,
        ),
      ],
      textures: [
        {
          id: 'project-atlas',
          ownerPartId: 'part-a',
          width: 256,
          height: 256,
          pixels: solidPixels(256, 256),
        },
        {
          id: 'project-atlas-page-2',
          ownerPartId: 'part-b',
          width: 256,
          height: 256,
          pixels: solidPixels(256, 256),
        },
      ],
    })
    let doc = assignNormalMap(base, 'project-atlas', patternNormalPng(256, 256), {
      strength: 1,
    })
    doc = assignNormalMap(doc, 'project-atlas-page-2', patternNormalPng(256, 256), {
      strength: 2,
    })
    const before = textureOf(doc, 'project-atlas').normalMap!.sourceBytes
    expect(() => resizeProjectTexture(doc, 128, 128)).toThrow(
      /conflicting normal map/,
    )
    expect(textureOf(doc, 'project-atlas').normalMap!.sourceBytes).toBe(before)
    expect(textureOf(doc, 'project-atlas').width).toBe(256)
  })

  it('resize then pack keeps the slot pattern on the sheet', () => {
    const doc = resizeProjectTexture(atlasDocument('png'), 128, 128)
    const packed = packTextureSheet(doc, ['part-a'])
    expect(packed.ok).toBe(true)
    if (!packed.ok) return
    const sheet = textureOf(packed.document, packed.report.sheetTextureId)
    const region = packed.report.regions.find((r) => r.kind === 'source')!
    const sheetField = decodeReliefField(sheet.normalMap!, sheet)
    const pageFace = faceOf(doc, 'part-a')
    const page = textureOf(doc, pageFace.textureId!)
    const sourceField = decodeReliefField(page.normalMap!, page)
    const dx = 5
    const dy = 7
    expect(
      reliefTexel(sheetField, region.sheetRect.x + dx, region.sheetRect.y + dy),
    ).toEqual(
      reliefTexel(
        sourceField,
        region.sourceRect!.x + dx,
        region.sourceRect!.y + dy,
      ),
    )
  })
})

// ---------------------------------------------------------------------------
// Pack: interiors, gutters, adjacent islands, conflicts, retained, locks
// ---------------------------------------------------------------------------

function packedSourceRegion(doc: ProjectDocument, scope: string[]) {
  const packed = packTextureSheet(doc, scope)
  if (!packed.ok) throw new Error(`pack failed: ${packed.message}`)
  const sheet = textureOf(packed.document, packed.report.sheetTextureId)
  return { packed, sheet }
}

describe('pack carries relief with neutral gutters', () => {
  it.each(['png', 'height'] as const)(
    'sheet %s interior copies texels 1:1 and gutter stays neutral',
    (kind) => {
      const doc = (() => {
        const base = createProject({
          id: 'relief-pack',
          name: 'Relief pack',
          parts: [quadPart('part-a', 'sheet-1')],
          textures: [
            {
              id: 'sheet-1',
              ownerPartId: 'part-a',
              width: 16,
              height: 16,
              pixels: solidPixels(16, 16),
              kind: 'imported',
              source: {
                name: 'Sheet',
                uri: null,
                mimeType: 'image/png',
                width: 16,
                height: 16,
                wrap: 'clamp',
              },
            },
          ],
        })
        return withRelief(base, 'sheet-1', kind, 16, 16)
      })()
      const { packed, sheet } = packedSourceRegion(doc, ['part-a'])
      const region = packed.report.regions.find((r) => r.kind === 'source')!
      const field = decodeReliefField(sheet.normalMap!, sheet)
      const sourceField = decodeReliefField(textureOf(doc, 'sheet-1').normalMap!, {
        width: 16,
        height: 16,
      })
      expect(
        reliefTexel(field, region.sheetRect.x + 3, region.sheetRect.y + 5),
      ).toEqual(reliefTexel(sourceField, 3, 5))
      // Gutter one texel left of the region: neutral, not the smeared
      // extreme edge texel (0,5) of the source pattern.
      const gutter = reliefTexel(field, region.sheetRect.x - 1, region.sheetRect.y + 5)
      if (kind === 'png') expect(gutter).toEqual([128, 128, 255, 255])
      else expect(gutter).toEqual([128])
    },
  )

  it('adjacent islands pack as one verbatim region; separated islands keep neutral gutters', () => {
    const makeDoc = (secondU: number): ProjectDocument => {
      const base = createProject({
        id: 'relief-pack-islands',
        name: 'Relief pack islands',
        parts: [
          quadPart('part-a', 'sheet-1', [
            { u: 0, v: 0 },
            { u: 0.25, v: 0 },
            { u: 0.25, v: 0.25 },
            { u: 0, v: 0.25 },
          ]),
          quadPart('part-b', 'sheet-1', [
            { u: secondU, v: 0 },
            { u: secondU + 0.25, v: 0 },
            { u: secondU + 0.25, v: 0.25 },
            { u: secondU, v: 0.25 },
          ]),
        ],
        textures: [
          {
            id: 'sheet-1',
            ownerPartId: 'part-a',
            width: 16,
            height: 16,
            pixels: solidPixels(16, 16),
            kind: 'imported',
            source: {
              name: 'Sheet',
              uri: null,
              mimeType: 'image/png',
              width: 16,
              height: 16,
              wrap: 'clamp',
            },
          },
        ],
      })
      return assignNormalMap(base, 'sheet-1', patternNormalPng(16, 16))
    }

    const adjacent = packedSourceRegion(makeDoc(0.25), ['part-a', 'part-b'])
    const adjacentRegions = adjacent.packed.report.regions.filter(
      (r) => r.kind === 'source',
    )
    expect(adjacentRegions).toHaveLength(1)
    const adjacentField = decodeReliefField(adjacent.sheet.normalMap!, adjacent.sheet)
    const adjacentRect = adjacentRegions[0]!.sheetRect
    // Bridge texel at the touch boundary is the verbatim source texel.
    expect(reliefTexel(adjacentField, adjacentRect.x + 4, adjacentRect.y + 2)).toEqual(
      reliefTexel(
        decodeReliefField(textureOf(makeDoc(0.25), 'sheet-1').normalMap!, {
          width: 16,
          height: 16,
        }),
        4,
        2,
      ),
    )

    const separated = packedSourceRegion(makeDoc(0.5), ['part-a', 'part-b'])
    const separatedRegions = separated.packed.report.regions.filter(
      (r) => r.kind === 'source',
    )
    expect(separatedRegions).toHaveLength(2)
    const separatedField = decodeReliefField(separated.sheet.normalMap!, separated.sheet)
    const first = separatedRegions[0]!
    // First gutter texel right of the first region stays neutral.
    expect(
      reliefTexel(
        separatedField,
        first.sheetRect.x + first.sheetRect.width,
        first.sheetRect.y + 1,
      ),
    ).toEqual([128, 128, 255, 255])
  })

  it('pack refuses conflicting kinds and strengths before publication', () => {
    const attempt = (configure: (doc: ProjectDocument) => ProjectDocument) => {
      const base = createProject({
        id: 'relief-pack-conflict',
        name: 'Relief pack conflict',
        parts: [quadPart('part-a', 'sheet-a'), quadPart('part-b', 'sheet-b')],
        textures: [
          {
            id: 'sheet-a',
            ownerPartId: 'part-a',
            width: 16,
            height: 16,
            pixels: solidPixels(16, 16),
            kind: 'imported',
            source: { name: 'A', uri: null, mimeType: 'image/png', width: 16, height: 16, wrap: 'clamp' },
          },
          {
            id: 'sheet-b',
            ownerPartId: 'part-b',
            width: 16,
            height: 16,
            pixels: solidPixels(16, 16),
            kind: 'imported',
            source: { name: 'B', uri: null, mimeType: 'image/png', width: 16, height: 16, wrap: 'clamp' },
          },
        ],
      })
      return configure(base)
    }

    const kindConflict = attempt((doc) =>
      assignHeightMap(
        assignNormalMap(doc, 'sheet-a', patternNormalPng(16, 16)),
        'sheet-b',
        encodeHeightMapPng(patternHeightPixels(16, 16), 16, 16),
      ),
    )
    const kindPlan = planPackTextureSheet(kindConflict, ['part-a', 'part-b'])
    expect(kindPlan.ok).toBe(false)
    if (!kindPlan.ok) {
      expect(kindPlan.code).toBe('unsupported-uv')
      expect(kindPlan.message).toMatch(/conflicting normal map/)
    }
    expect(packTextureSheet(kindConflict, ['part-a', 'part-b']).ok).toBe(false)

    const strengthConflict = attempt((doc) => {
      let next = assignNormalMap(doc, 'sheet-a', patternNormalPng(16, 16), { strength: 1 })
      next = assignNormalMap(next, 'sheet-b', patternNormalPng(16, 16), { strength: 2.5 })
      return next
    })
    const strengthPlan = planPackTextureSheet(strengthConflict, ['part-a', 'part-b'])
    expect(strengthPlan.ok).toBe(false)
    if (!strengthPlan.ok) {
      expect(strengthPlan.message).toMatch(/conflicting normal map/)
    }
    // Originals intact after both refusals.
    expect(textureOf(kindConflict, 'sheet-a').normalMap!.kind).toBe('png')
    expect(textureOf(strengthConflict, 'sheet-b').normalMap!.strength).toBe(2.5)
  })

  it('pack refuses to discard an unreferenced relief page', () => {
    const base = createProject({
      id: 'relief-pack-discarded',
      name: 'Relief pack discarded',
      parts: [quadPart('part-a', null, null)],
      textures: [
        {
          id: 'orphan',
          ownerPartId: 'part-a',
          width: 16,
          height: 16,
          pixels: solidPixels(16, 16),
        },
      ],
    })
    const doc = assignNormalMap(base, 'orphan', patternNormalPng(16, 16))
    const plan = planPackTextureSheet(doc, ['part-a'])
    expect(plan.ok).toBe(false)
    if (!plan.ok) expect(plan.message).toMatch(/discard the normal map/)
    expect(textureOf(doc, 'orphan').normalMap).toBeDefined()
  })

  it('out-of-scope retained relief stays byte-identical while the sheet copies it', () => {
    const base = createProject({
      id: 'relief-pack-retained',
      name: 'Relief pack retained',
      parts: [quadPart('part-a', 'sheet-1'), quadPart('part-b', 'sheet-1')],
      textures: [
        {
          id: 'sheet-1',
          ownerPartId: 'part-a',
          width: 16,
          height: 16,
          pixels: solidPixels(16, 16),
          kind: 'imported',
          source: { name: 'S', uri: null, mimeType: 'image/png', width: 16, height: 16, wrap: 'clamp' },
        },
      ],
    })
    const doc = assignNormalMap(base, 'sheet-1', patternNormalPng(16, 16), {
      strength: 1.25,
    })
    const retainedBytes = textureOf(doc, 'sheet-1').normalMap!.sourceBytes
    const { packed, sheet } = packedSourceRegion(doc, ['part-a'])
    expect(textureOf(packed.document, 'sheet-1').normalMap!.sourceBytes).toBe(retainedBytes)
    expect(faceOf(packed.document, 'part-b').textureId).toBe('sheet-1')
    expect(sheet.normalMap!.strength).toBe(1.25)
    // Sheet layer is independent of the retained record.
    const mutated = assignNormalMap(packed.document, sheet.id, encodePng({
      width: sheet.width,
      height: sheet.height,
      data: new Uint8Array(sheet.width * sheet.height * 3).fill(5),
      channels: 3,
      depth: 8,
    }))
    expect(textureOf(mutated, 'sheet-1').normalMap!.sourceBytes).toBe(retainedBytes)
  })

  it('locked layouts: retained locked page passes the layout guard; packed-away locked page is flagged', () => {
    // Retained: packing an unrelated solid part leaves the locked
    // sheet (referenced out of scope) completely untouched.
    const retainedBase = createProject({
      id: 'relief-lock-retained',
      name: 'Relief lock retained',
      parts: [
        quadPart('part-a', null, null),
        quadPart('part-b', 'sheet-1'),
      ],
      textures: [
        {
          id: 'sheet-1',
          ownerPartId: 'part-b',
          width: 16,
          height: 16,
          pixels: solidPixels(16, 16),
          kind: 'imported',
          source: { name: 'S', uri: null, mimeType: 'image/png', width: 16, height: 16, wrap: 'clamp' },
          layout: { regions: [{ name: 'r', x: 0, y: 0, width: 16, height: 16 }], locked: true },
        },
      ],
    })
    const retainedDoc = assignNormalMap(retainedBase, 'sheet-1', patternNormalPng(16, 16))
    const retainedPacked = packedSourceRegion(retainedDoc, ['part-a'])
    expect(findLayoutViolations(retainedDoc, retainedPacked.packed.document)).toEqual([])
    expect(
      textureOf(retainedPacked.packed.document, 'sheet-1').normalMap!.sourceBytes,
    ).toBe(textureOf(retainedDoc, 'sheet-1').normalMap!.sourceBytes)

    // In-scope only: packing removes the locked record, so the shared
    // session guard flags it and the commit layer refuses atomically.
    const packedDoc = sheetDocument('png', { locked: true })
    const packed = packTextureSheet(packedDoc, ['part-a'])
    expect(packed.ok).toBe(true)
    if (packed.ok) {
      expect(findLayoutViolations(packedDoc, packed.document).length).toBeGreaterThan(0)
    }
  })
})

// ---------------------------------------------------------------------------
// Sheet UV ops
// ---------------------------------------------------------------------------

describe('sheet UV ops preserve relief', () => {
  it('transformUv quarter turn keeps PNG and height layers untouched', () => {
    for (const kind of ['png', 'height'] as const) {
      const doc = sheetDocument(kind)
      const before = textureOf(doc, 'sheet-1').normalMap!.sourceBytes
      const result = transformUvDocument(doc, {
        partId: 'part-a',
        faceIds: ['part-a-face'],
        pivotPx: { x: 4, y: 4 },
        scale: { x: 1, y: 1 },
        quarterTurns: 1,
        offsetPx: { x: 0, y: 0 },
      })
      expect(textureOf(result.document, 'sheet-1').normalMap!.sourceBytes).toBe(before)
      expect(faceOf(result.document, 'part-a').uvs).not.toEqual(faceOf(doc, 'part-a').uvs)
      if (kind === 'height') {
        const islands = buildTextureIslandIds(result.document, 'sheet-1')!
        expect([...islands].some((value) => value >= 0)).toBe(true)
      }
    }
  })

  it('projectUv reprojects a mapped PNG face without touching relief bytes', () => {
    const doc = sheetDocument('png')
    const before = textureOf(doc, 'sheet-1').normalMap!.sourceBytes
    const result = projectUvDocument(doc, {
      partId: 'part-a',
      faceIds: ['part-a-face'],
      textureId: 'sheet-1',
      plane: 'XY',
      rect: { x: 4, y: 4, width: 8, height: 8 },
    })
    expect(textureOf(result.document, 'sheet-1').normalMap!.sourceBytes).toBe(before)
  })

  it('locked layout refuses transformUv atomically even with relief present', () => {
    const doc = sheetDocument('png', { locked: true })
    const beforeUvs = faceOf(doc, 'part-a').uvs
    let caught: unknown
    try {
      transformUvDocument(doc, {
        partId: 'part-a',
        faceIds: ['part-a-face'],
        pivotPx: { x: 4, y: 4 },
        scale: { x: 1, y: 1 },
        quarterTurns: 1,
        offsetPx: { x: 0, y: 0 },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SheetOpError)
    expect((caught as SheetOpError).code).toBe('layout-locked')
    expect(faceOf(doc, 'part-a').uvs).toBe(beforeUvs)
  })
})

// ---------------------------------------------------------------------------
// External colour refresh, component insert, undo
// ---------------------------------------------------------------------------

describe('external refresh, insert and undo', () => {
  it('Aseprite colour refresh keeps relief byte-identical through undo', () => {
    const doc = sheetDocument('png')
    const texture = textureOf(doc, 'sheet-1')
    const reliefBytes = texture.normalMap!.sourceBytes
    const session = new EditorSession(doc)
    const target = createAsepriteLinkTarget(session.document, texture, 1)
    const framePixels = new Uint8Array(16 * 16 * 4).fill(33)
    const applied = applyAsepriteFrame(session.document, target, {
      seq: 1,
      width: 16,
      height: 16,
      pixels: framePixels,
    })
    expect(applied.status).toBe('apply')
    if (applied.status !== 'apply') return
    expect(textureOf(applied.document, 'sheet-1').normalMap!.sourceBytes).toBe(reliefBytes)
    expect(textureOf(applied.document, 'sheet-1').pixels[0]).toBe(33)

    expect(session.apply(() => applied.document)).toBe(true)
    expect(session.undo()).toBe(true)
    expect(textureOf(session.document, 'sheet-1').pixels).toEqual(texture.pixels)
    expect(textureOf(session.document, 'sheet-1').normalMap!.sourceBytes).toEqual(reliefBytes)
  })

  it('component insert slices relief independently with metadata preserved', () => {
    const sourcePng = ownedDocument('png')
    const remapped = remapComponentDocument(
      createProject({ id: 'target', name: 'Target', parts: [], textures: [] }),
      sourcePng,
      'ins',
    )
    const inserted = remapped.textures[0]!
    expect(inserted.normalMap!.kind).toBe('png')
    expect(inserted.normalMap!.strength).toBe(2.5)
    expect(inserted.normalMap!.sourceBytes).toEqual(
      textureOf(sourcePng, 'page-a').normalMap!.sourceBytes,
    )
    expect(inserted.normalMap!.sourceBytes).not.toBe(
      textureOf(sourcePng, 'page-a').normalMap!.sourceBytes,
    )

    const sourceHeight = (() => {
      const doc = ownedDocument('png')
      const cleared = createHeightMap(doc, 'page-a')
      return withHeightPixels(cleared, 'page-a', patternHeightPixels(16, 16))
    })()
    const remappedHeight = remapComponentDocument(
      createProject({ id: 'target-2', name: 'Target 2', parts: [], textures: [] }),
      sourceHeight,
      'ins',
    )
    expect(remappedHeight.textures[0]!.normalMap!.kind).toBe('height')
    expect(heightPixelsOf(remappedHeight.textures[0]!)).toEqual(
      patternHeightPixels(16, 16),
    )
  })

  it('undo restores relief byte-exactly after copy, resize and pack', () => {
    // Copy (atlas).
    const atlas = atlasDocument('height')
    const atlasBytes = textureOf(atlas, 'project-atlas').normalMap!.sourceBytes
    const copySession = new EditorSession(atlas)
    expect(
      copySession.apply((doc) => duplicatePart(doc, 'part-a', { id: 'part-copy' }).document),
    ).toBe(true)
    expect(copySession.document.parts).toHaveLength(2)
    expect(copySession.undo()).toBe(true)
    expect(copySession.document.parts).toHaveLength(1)
    expect(
      textureOf(copySession.document, 'project-atlas').normalMap!.sourceBytes,
    ).toEqual(atlasBytes)

    // Resize.
    const resizeSession = new EditorSession(atlas)
    expect(resizeSession.apply((doc) => resizeProjectTexture(doc, 128, 128))).toBe(true)
    expect(resizeSession.undo()).toBe(true)
    expect(
      textureOf(resizeSession.document, 'project-atlas').normalMap!.sourceBytes,
    ).toEqual(atlasBytes)
    expect(textureOf(resizeSession.document, 'project-atlas').width).toBe(256)

    // Pack.
    const sheet = sheetDocument('png')
    const sheetBytes = textureOf(sheet, 'sheet-1').normalMap!.sourceBytes
    const packSession = new EditorSession(sheet)
    expect(
      packSession.apply((doc) => {
        const packed = packTextureSheet(doc, ['part-a'])
        if (!packed.ok) throw new Error(packed.message)
        return packed.document
      }),
    ).toBe(true)
    expect(packSession.undo()).toBe(true)
    expect(textureOf(packSession.document, 'sheet-1').normalMap!.sourceBytes).toEqual(
      sheetBytes,
    )
    expect(packSession.document.textures.map((t) => t.id)).toEqual(['sheet-1'])
  })
})
