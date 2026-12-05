import { describe, expect, it } from 'vitest'
import {
  allocateUv,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  type PaintRegionAllocation,
} from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Uv,
} from './document'
import { INSET_FACE_SCALE } from './insetFace'
import {
  insetFaceWithPaint,
  insetFaceWithPaintEdit,
} from './insetFacePaint'
import { createPlaneMesh, createPyramidMesh } from './primitives'
import { EditorSession } from './session'

interface PixelPoint {
  x: number
  y: number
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

function findMapped(document: ProjectDocument, faceId: string): MappedFace {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      if (face.textureId === null || face.slot === null || face.uvs === null) {
        throw new Error(`face ${faceId} is not mapped`)
      }
      return face
    }
  }
  throw new Error(`missing face ${faceId}`)
}

function findTexture(document: ProjectDocument, textureId: string): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function slotBytes(texture: TextureRecord, slot: number): Uint8Array {
  const location = paintSlotLocation(slot)
  const bytes = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)
  let cursor = 0
  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const offset = ((location.y + y) * texture.width + location.x + x) * 4
      bytes[cursor] = texture.pixels[offset]
      bytes[cursor + 1] = texture.pixels[offset + 1]
      bytes[cursor + 2] = texture.pixels[offset + 2]
      bytes[cursor + 3] = texture.pixels[offset + 3]
      cursor += 4
    }
  }
  return bytes
}

function allocationFor(face: MappedFace): PaintRegionAllocation {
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
  }
}

function paintCoordinatePattern(
  document: ProjectDocument,
  textureId: string,
  slot: number,
): ProjectDocument {
  const texture = findTexture(document, textureId)
  const location = paintSlotLocation(slot)
  const pixels = texture.pixels.slice()

  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const pageX = location.x + x
      const pageY = location.y + y
      const offset = (pageY * texture.width + pageX) * 4
      pixels[offset] = pageX
      pixels[offset + 1] = pageY
      pixels[offset + 2] = (pageX + pageY) % 256
      pixels[offset + 3] = 255
    }
  }

  return {
    ...document,
    textures: document.textures.map((candidate) =>
      candidate.id === textureId ? { ...candidate, pixels } : candidate,
    ),
  }
}

function mappedPlaneDocument(prefix: string): ProjectDocument {
  const start = createProject({
    id: `project-${prefix}`,
    name: 'Inset paint',
    parts: [
      createPart({
        id: prefix,
        name: 'Quad',
        mesh: createPlaneMesh({ idPrefix: prefix }),
      }),
    ],
  })
  return allocateUv(start, prefix, [`${prefix}-face-top`]).document
}

function paintedQuadDocument(): ProjectDocument {
  const allocated = mappedPlaneDocument('quad')
  const face = findMapped(allocated, 'quad-face-top')
  return paintCoordinatePattern(allocated, face.textureId, face.slot)
}

function paintedTriangleDocument(): ProjectDocument {
  const start = createProject({
    id: 'project-triangle',
    name: 'Inset triangle paint',
    parts: [
      createPart({
        id: 'pyramid',
        name: 'Pyramid',
        mesh: createPyramidMesh({ idPrefix: 'pyramid' }),
      }),
    ],
  })
  const allocated = allocateUv(
    start,
    'pyramid',
    ['pyramid-face-front'],
  ).document
  const face = findMapped(allocated, 'pyramid-face-front')
  return paintCoordinatePattern(allocated, face.textureId, face.slot)
}

function cropUvs(uvs: readonly Uv[]): Uv[] {
  const centerU = uvs.reduce((sum, uv) => sum + uv.u, 0) / uvs.length
  const centerV = uvs.reduce((sum, uv) => sum + uv.v, 0) / uvs.length
  return uvs.map((uv) => ({
    u: centerU + (uv.u - centerU) * INSET_FACE_SCALE,
    v: centerV + (uv.v - centerV) * INSET_FACE_SCALE,
  }))
}

function barycentric(
  point: PixelPoint,
  a: PixelPoint,
  b: PixelPoint,
  c: PixelPoint,
): [number, number, number] | null {
  const denominator =
    (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y)
  if (Math.abs(denominator) <= 1e-9) {
    return null
  }

  const weightA =
    ((b.y - c.y) * (point.x - c.x) + (c.x - b.x) * (point.y - c.y)) /
    denominator
  const weightB =
    ((c.y - a.y) * (point.x - c.x) + (a.x - c.x) * (point.y - c.y)) /
    denominator
  const weightC = 1 - weightA - weightB

  if (weightA < -1e-9 || weightB < -1e-9 || weightC < -1e-9) {
    return null
  }
  return [weightA, weightB, weightC]
}

/**
 * Independent oracle for one border slot. Starts from the allocator's
 * base-colour fill, then nearest-neighbour samples the source region using
 * the border corner correspondence.
 */
function expectedBorderSlot(
  source: TextureRecord,
  sourceUvs: readonly Uv[],
  target: TextureRecord,
  allocation: PaintRegionAllocation,
  baseColor: Rgba,
): Uint8Array {
  const bytes = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)
  for (let index = 0; index < bytes.length; index += 4) {
    bytes[index] = baseColor[0]
    bytes[index + 1] = baseColor[1]
    bytes[index + 2] = baseColor[2]
    bytes[index + 3] = baseColor[3]
  }

  const sourcePoints = sourceUvs.map((uv) => ({
    x: uv.u * source.width,
    y: uv.v * source.height,
  }))
  const targetPoints = allocation.uvs.map((uv) => ({
    x: uv.u * target.width,
    y: uv.v * target.height,
  }))

  let cursor = 0
  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const point = { x: allocation.x + x + 0.5, y: allocation.y + y + 0.5 }
      let sourcePixel: PixelPoint | null = null

      for (let index = 1; index < targetPoints.length - 1; index += 1) {
        const weights = barycentric(
          point,
          targetPoints[0],
          targetPoints[index],
          targetPoints[index + 1],
        )
        if (weights === null) {
          continue
        }
        sourcePixel = {
          x:
            sourcePoints[0].x * weights[0] +
            sourcePoints[index].x * weights[1] +
            sourcePoints[index + 1].x * weights[2],
          y:
            sourcePoints[0].y * weights[0] +
            sourcePoints[index].y * weights[1] +
            sourcePoints[index + 1].y * weights[2],
        }
        break
      }

      if (sourcePixel !== null) {
        const sourceX = Math.min(
          source.width - 1,
          Math.max(0, Math.floor(sourcePixel.x)),
        )
        const sourceY = Math.min(
          source.height - 1,
          Math.max(0, Math.floor(sourcePixel.y)),
        )
        const offset = (sourceY * source.width + sourceX) * 4
        bytes[cursor] = source.pixels[offset]
        bytes[cursor + 1] = source.pixels[offset + 1]
        bytes[cursor + 2] = source.pixels[offset + 2]
        bytes[cursor + 3] = source.pixels[offset + 3]
      }
      cursor += 4
    }
  }

  return bytes
}

function expectPaintedInsetPreserved(
  start: ProjectDocument,
  partId: string,
  faceId: string,
): void {
  const sourceFace = findMapped(start, faceId)
  const sourceTexture = findTexture(start, sourceFace.textureId)
  const sourceSlotBytes = slotBytes(sourceTexture, sourceFace.slot)
  const cropped = cropUvs(sourceFace.uvs)

  const result = insetFaceWithPaint(start, partId, faceId)
  assertValidProjectDocument(result.document)
  expect(result.centerFaceId).toBe(faceId)

  const center = findMapped(result.document, faceId)
  expect(center.textureId).toBe(sourceFace.textureId)
  expect(center.slot).toBe(sourceFace.slot)
  expect(center.uvs).toEqual(cropped)

  // The centre keeps every original slot byte; only its UV loop shrinks.
  expect(
    Array.from(slotBytes(findTexture(result.document, center.textureId), center.slot)),
  ).toEqual(Array.from(sourceSlotBytes))

  expect(result.borderFaceIds).toHaveLength(sourceFace.uvs.length)
  const borderFaces = result.borderFaceIds.map((id) => findMapped(result.document, id))
  expect(new Set(borderFaces.map((face) => face.slot)).size).toBe(
    borderFaces.length,
  )
  expect(borderFaces.some((face) => face.slot === center.slot)).toBe(false)

  result.borderFaceIds.forEach((borderId, index) => {
    const border = findMapped(result.document, borderId)
    const next = (index + 1) % sourceFace.uvs.length
    const borderSourceUvs: Uv[] = [
      sourceFace.uvs[index],
      sourceFace.uvs[next],
      cropped[next],
      cropped[index],
    ]
    const expected = expectedBorderSlot(
      sourceTexture,
      borderSourceUvs,
      findTexture(result.document, border.textureId),
      allocationFor(border),
      border.baseColor,
    )
    expect(
      Array.from(slotBytes(findTexture(result.document, border.textureId), border.slot)),
    ).toEqual(Array.from(expected))
  })

  // Every existing atlas byte outside the new border slots stays identical.
  const updatedTexture = findTexture(result.document, sourceFace.textureId)
  const borderSlots = new Set(borderFaces.map((face) => face.slot))
  for (let offset = 0; offset < sourceTexture.pixels.length; offset += 4) {
    const pixel = offset / 4
    const x = pixel % sourceTexture.width
    const y = Math.floor(pixel / sourceTexture.width)
    const slot =
      x < 8 * PAINT_SLOT_SIZE && y < 8 * PAINT_SLOT_SIZE
        ? Math.floor(y / PAINT_SLOT_SIZE) * 8 + Math.floor(x / PAINT_SLOT_SIZE)
        : -1
    if (borderSlots.has(slot)) {
      continue
    }
    expect(updatedTexture.pixels[offset]).toBe(sourceTexture.pixels[offset])
    expect(updatedTexture.pixels[offset + 1]).toBe(sourceTexture.pixels[offset + 1])
    expect(updatedTexture.pixels[offset + 2]).toBe(sourceTexture.pixels[offset + 2])
    expect(updatedTexture.pixels[offset + 3]).toBe(sourceTexture.pixels[offset + 3])
  }
}

describe('insetFaceWithPaint', () => {
  it('crops a painted quad centre and samples each border region', () => {
    expectPaintedInsetPreserved(paintedQuadDocument(), 'quad', 'quad-face-top')
  })

  it('crops a painted triangle centre and samples each border region', () => {
    expectPaintedInsetPreserved(
      paintedTriangleDocument(),
      'pyramid',
      'pyramid-face-front',
    )
  })

  it('allocates paint regions for an unmapped source face', () => {
    const start = createProject({
      id: 'project-solid-inset',
      name: 'Solid inset',
      parts: [
        createPart({
          id: 'solid',
          name: 'Solid',
          mesh: createPlaneMesh({ idPrefix: 'solid' }),
        }),
      ],
    })

    const result = insetFaceWithPaint(start, 'solid', 'solid-face-top')
    assertValidProjectDocument(result.document)
    expect(result.centerFaceId).toBe('solid-face-top')
    expect(result.borderFaceIds).toHaveLength(4)

    const mapped = [
      findMapped(result.document, 'solid-face-top'),
      ...result.borderFaceIds.map((id) => findMapped(result.document, id)),
    ]
    expect(result.document.textures).toHaveLength(1)
    expect(new Set(mapped.map((face) => face.slot)).size).toBe(mapped.length)
    for (const face of mapped) {
      expect(face.textureId).toBe(result.document.textures[0].id)
      expect(face.uvs).toHaveLength(face.vertexIds.length)
    }
  })

  it('rejects a legacy per-part mapping without recording a change', () => {
    const allocated = mappedPlaneDocument('legacy')
    const face = findMapped(allocated, 'legacy-face-top')
    const legacy: ProjectDocument = {
      ...allocated,
      textures: allocated.textures.map((texture) => ({
        ...texture,
        id: 'legacy-texture',
      })),
      parts: allocated.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((candidate) =>
            candidate.id === face.id
              ? {
                  id: face.id,
                  vertexIds: [...face.vertexIds],
                  baseColor: face.baseColor,
                  textureId: 'legacy-texture',
                  slot: face.slot,
                  uvs: face.uvs.map((uv) => ({ ...uv })),
                }
              : candidate,
          ),
        },
      })),
    }
    assertValidProjectDocument(legacy)

    expect(() => insetFaceWithPaint(legacy, 'legacy', face.id)).toThrow(
      /legacy|unsupported/i,
    )

    const session = new EditorSession(legacy)
    expect(() =>
      session.apply(insetFaceWithPaintEdit('legacy', face.id)),
    ).toThrow(/legacy|unsupported/i)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(legacy)
  })

  it('rejects a full atlas without changing pixels or topology', () => {
    const vertices = [
      { id: 'full-a', position: { x: 0, y: 0, z: 0 } },
      { id: 'full-b', position: { x: 1, y: 0, z: 0 } },
      { id: 'full-c', position: { x: 0, y: 1, z: 0 } },
    ]
    const faces = Array.from({ length: 64 }, (_, index): Face => ({
      id: `full-face-${index}`,
      vertexIds: ['full-a', 'full-b', 'full-c'],
      baseColor: [10 + index, 20, 30, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }))
    const solid = createProject({
      id: 'project-full-atlas',
      name: 'Full atlas',
      parts: [
        createPart({
          id: 'full',
          name: 'Full',
          mesh: { vertices, faces },
        }),
      ],
    })
    const start = allocateUv(
      solid,
      'full',
      faces.map((face) => face.id),
    ).document

    expect(new Set(findPart(start, 'full').mesh.faces.map((face) => {
      const mapped = face as MappedFace
      return mapped.slot
    })).size).toBe(64)

    const session = new EditorSession(start)
    expect(() => insetFaceWithPaint(start, 'full', 'full-face-0')).toThrow(
      /atlas is full/i,
    )
    expect(() =>
      session.apply(insetFaceWithPaintEdit('full', 'full-face-0')),
    ).toThrow(/atlas is full/i)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)
  })

  it('undoes the geometry, UVs and pixels as one step', () => {
    const start = paintedQuadDocument()
    const session = new EditorSession(start)

    expect(
      session.apply(insetFaceWithPaintEdit('quad', 'quad-face-top')),
    ).toBe(true)
    expect(session.canUndo).toBe(true)

    const applied = findPart(session.document, 'quad')
    expect(findFace(applied, 'quad-face-top').vertexIds).not.toEqual(
      findFace(findPart(start, 'quad'), 'quad-face-top').vertexIds,
    )
    expect(applied.mesh.faces).toHaveLength(5)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(findPart(session.document, 'quad').mesh.faces).toHaveLength(1)
  })

  it('paints one border without touching the centre or another border', () => {
    const result = insetFaceWithPaint(
      paintedQuadDocument(),
      'quad',
      'quad-face-top',
    )
    const [paintedId, untouchedId] = result.borderFaceIds
    const center = findMapped(result.document, 'quad-face-top')
    const paintedBorder = findMapped(result.document, paintedId)
    const untouchedBorder = findMapped(result.document, untouchedId)
    const beforeCenter = slotBytes(
      findTexture(result.document, center.textureId),
      center.slot,
    )
    const beforeUntouched = slotBytes(
      findTexture(result.document, untouchedBorder.textureId),
      untouchedBorder.slot,
    )

    const color: Rgba = [1, 2, 3, 255]
    const painted = fillFaceInDocument(result.document, paintedId, color)
    expect(painted).not.toBe(result.document)

    expect(
      Array.from(
        slotBytes(findTexture(painted, center.textureId), center.slot),
      ),
    ).toEqual(Array.from(beforeCenter))
    expect(
      Array.from(
        slotBytes(
          findTexture(painted, untouchedBorder.textureId),
          untouchedBorder.slot,
        ),
      ),
    ).toEqual(Array.from(beforeUntouched))

    const afterPainted = slotBytes(
      findTexture(painted, paintedBorder.textureId),
      paintedBorder.slot,
    )
    expect(afterPainted).not.toEqual(
      slotBytes(
        findTexture(result.document, paintedBorder.textureId),
        paintedBorder.slot,
      ),
    )
    let foundColor = false
    for (let index = 0; index < afterPainted.length; index += 4) {
      if (
        afterPainted[index] === color[0] &&
        afterPainted[index + 1] === color[1] &&
        afterPainted[index + 2] === color[2] &&
        afterPainted[index + 3] === color[3]
      ) {
        foundColor = true
        break
      }
    }
    expect(foundColor).toBe(true)
  })

  it('round-trips the painted inset through the project archive', () => {
    const result = insetFaceWithPaint(
      paintedQuadDocument(),
      'quad',
      'quad-face-top',
    )
    const decoded = decodeProjectArchive(encodeProjectArchive(result.document))
    expect(decoded).toEqual(result.document)
  })
})
