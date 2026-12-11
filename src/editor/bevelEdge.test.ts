import { describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { makeFacesPaintable } from '../paint/makePaintable'
import { createBoxMesh } from './primitives'
import { buildMeshAdjacency } from './meshAdjacency'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { EditorSession } from './session'
import {
  bevelEdge,
  bevelEdgeEdit,
  bevelWidthLimits,
  probeBevelEdge,
  type BevelSegments,
} from './bevelEdge'

const TOP_FRONT_EDGE = ['box-vertex-6', 'box-vertex-7'] as const

function partOf(document: ProjectDocument, partId: string): PartRecord {
  return document.parts.find((part) => part.id === partId)!
}

function faceOf(document: ProjectDocument, partId: string, faceId: string): Face {
  return partOf(document, partId).mesh.faces.find((face) => face.id === faceId)!
}

function positionOf(document: ProjectDocument, partId: string, vertexId: string): Vec3 {
  return partOf(document, partId).mesh.vertices.find(
    (vertex) => vertex.id === vertexId,
  )!.position
}

function boxDocument(): ProjectDocument {
  const part = createPart({
    id: 'box',
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: 'box' }),
  })
  return createProject({ id: 'project-box', name: 'Box', parts: [part] })
}

function paintedBoxDocument(): ProjectDocument {
  const start = boxDocument()
  const allocated = allocateUv(start, 'box', [
    'box-face-front',
    'box-face-bottom',
    'box-face-top',
  ]).document
  let document = fillFaceInDocument(allocated, 'box-face-front', [220, 40, 30, 255])
  document = fillFaceInDocument(document, 'box-face-bottom', [30, 60, 220, 255])
  document = fillFaceInDocument(document, 'box-face-top', [240, 200, 40, 255])
  return document
}

/** Texel at the centroid of a mapped face's UV polygon. */
function sampleFaceCentroid(
  document: ProjectDocument,
  faceId: string,
): readonly [number, number, number, number] {
  let found: Face | null = null
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      found = face
      break
    }
  }
  expect(found).not.toBeNull()
  const face = found!
  expect(face.textureId).not.toBeNull()
  expect(face.uvs).not.toBeNull()
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)!
  const uvs = face.uvs!
  const centroidU = uvs.reduce((sum, uv) => sum + uv.u, 0) / uvs.length
  const centroidV = uvs.reduce((sum, uv) => sum + uv.v, 0) / uvs.length
  const x = Math.min(texture.width - 1, Math.max(0, Math.floor(centroidU * texture.width)))
  const y = Math.min(texture.height - 1, Math.max(0, Math.floor(centroidV * texture.height)))
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

function expectClosedConsistent(document: ProjectDocument, partId: string): void {
  for (const edge of buildMeshAdjacency(partOf(document, partId).mesh).edges) {
    expect(edge.occurrences).toHaveLength(2)
    const [first, second] = edge.occurrences
    expect(first.faceId).not.toBe(second.faceId)
    expect(first.fromVertexId).toBe(second.toVertexId)
    expect(first.toVertexId).toBe(second.fromVertexId)
  }
}

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data =
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}

/** Minimal canvas surface for GLTFExporter's DataTexture image path. */
class TestCanvasContext {
  private image: TestImageData | null = null

  translate(): void {}

  scale(): void {}

  putImageData(image: TestImageData): void {
    this.image = image
  }

  encode(): Uint8Array {
    if (this.image === null) {
      throw new Error('test canvas has no image data')
    }
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()

  getContext(): TestCanvasContext {
    return this.context
  }

  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

/** Minimal FileReader for GLTFExporter's binary path under vitest. */
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null

  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

function glbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const length = view.getUint32(12, true)
  const text = new TextDecoder().decode(
    new Uint8Array(buffer, 20, length),
  ).replace(/\0+$/u, '')
  return JSON.parse(text) as Record<string, any>
}

describe('probeBevelEdge preview', () => {
  it('reports rails, arcs, ids and the analytic width bound for a box edge', () => {
    const document = paintedBoxDocument()
    const probe = probeBevelEdge(document, 'box', [...TOP_FRONT_EDGE], 0.25, 1)
    expect(probe.ok).toBe(true)
    if (!probe.ok) return
    const preview = probe.preview
    expect(preview.vertexIds).toEqual(['box-vertex-6', 'box-vertex-7'])
    // Document order: top precedes front in the box face list.
    expect(preview.incidentFaceIds).toEqual(['box-face-top', 'box-face-front'])
    expect(preview.endFaceIds).toEqual(['box-face-right', 'box-face-left'])
    expect(preview.newVertexIdsAtA).toEqual(['box-vertex-6-bevel-0', 'box-vertex-6-bevel-1'])
    expect(preview.newVertexIdsAtB).toEqual(['box-vertex-7-bevel-0', 'box-vertex-7-bevel-1'])
    expect(preview.stripFaceIds).toEqual(['box-face-top-bevel-strip-0'])
    expect(preview.newVertexPositionsAtA).toEqual([
      { x: 0.5, y: 0.5, z: 0.25 },
      { x: 0.5, y: 0.25, z: 0.5 },
    ])
    expect(preview.newVertexPositionsAtB).toEqual([
      { x: -0.5, y: 0.5, z: 0.25 },
      { x: -0.5, y: 0.25, z: 0.5 },
    ])
    expect(preview.sectionPositions).toEqual([
      { x: 0, y: 0.5, z: 0.25 },
      { x: 0, y: 0.25, z: 0.5 },
    ])
    expect(preview.maxWidth).toBeCloseTo(1, 9)
    expect(preview.suggestedWidth).toBeCloseTo(0.5, 9)
    expect(bevelWidthLimits(document, 'box', [...TOP_FRONT_EDGE])).toEqual({
      maxWidth: expect.closeTo(1, 9),
      suggestedWidth: expect.closeTo(0.5, 9),
    })
  })

  it('is order-insensitive and reports invalid selections without throwing', () => {
    const document = paintedBoxDocument()
    const reversed = probeBevelEdge(document, 'box', ['box-vertex-7', 'box-vertex-6'], 0.25, 3)
    expect(reversed.ok).toBe(true)
    if (reversed.ok) {
      expect(reversed.preview.vertexIds).toEqual(['box-vertex-6', 'box-vertex-7'])
      expect(reversed.preview.newVertexIdsAtA).toHaveLength(4)
      expect(reversed.preview.stripFaceIds).toHaveLength(3)
    }
    for (const selection of [
      [],
      ['box-vertex-6'],
      ['box-vertex-6', 'box-vertex-6'],
      ['box-vertex-6', 'box-vertex-7', 'box-vertex-0'],
      ['box-vertex-0', 'box-vertex-6'],
      ['missing', 'box-vertex-6'],
    ]) {
      expect(probeBevelEdge(document, 'box', selection, 0.25, 1)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('two points on one edge'),
      })
    }
    expect(probeBevelEdge(document, 'missing-part', [...TOP_FRONT_EDGE], 0.25, 1).ok).toBe(false)
    expect(bevelWidthLimits(document, 'box', ['box-vertex-0', 'box-vertex-6'])).toBeNull()
  })

  it('rejects invalid widths and segment counts', () => {
    const document = boxDocument()
    for (const width of [0, -0.25, Number.NaN, Number.POSITIVE_INFINITY, 1, 1.5]) {
      expect(probeBevelEdge(document, 'box', [...TOP_FRONT_EDGE], width, 1).ok).toBe(false)
    }
    expect(probeBevelEdge(document, 'box', [...TOP_FRONT_EDGE], 1.5, 1)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('reduce the width'),
    })
    expect(
      probeBevelEdge(document, 'box', [...TOP_FRONT_EDGE], 0.25, 4 as BevelSegments).ok,
    ).toBe(false)
    expect(() => bevelEdge(document, 'box', [...TOP_FRONT_EDGE], 0, 1)).toThrow(/width/)
  })
})

describe('bevelEdge on a solid box', () => {
  it('bevels one segment: trimmed incident faces, arc end faces, flat strip', () => {
    const before = boxDocument()
    const result = bevelEdge(before, 'box', [...TOP_FRONT_EDGE], 0.25, 1)
    const document = result.document
    const part = partOf(document, 'box')

    expect(result.incidentFaceIds).toEqual(['box-face-top', 'box-face-front'])
    expect(result.endFaceIds).toEqual(['box-face-right', 'box-face-left'])
    expect(result.stripFaceIds).toEqual(['box-face-top-bevel-strip-0'])
    expect(result.newVertexIds).toEqual([
      'box-vertex-6-bevel-0',
      'box-vertex-6-bevel-1',
      'box-vertex-7-bevel-0',
      'box-vertex-7-bevel-1',
    ])
    expect(part.mesh.faces).toHaveLength(7)
    expect(part.mesh.vertices).toHaveLength(10)
    // Original endpoints are retired.
    expect(part.mesh.vertices.some((vertex) => vertex.id === 'box-vertex-6')).toBe(false)
    expect(part.mesh.vertices.some((vertex) => vertex.id === 'box-vertex-7')).toBe(false)
    expect(positionOf(document, 'box', 'box-vertex-6-bevel-0')).toEqual({ x: 0.5, y: 0.5, z: 0.25 })
    expect(positionOf(document, 'box', 'box-vertex-6-bevel-1')).toEqual({ x: 0.5, y: 0.25, z: 0.5 })

    // Retained incident faces keep only their tangency rail.
    expect(faceOf(document, 'box', 'box-face-top').vertexIds).toEqual([
      'box-vertex-4',
      'box-vertex-7-bevel-0',
      'box-vertex-6-bevel-0',
      'box-vertex-5',
    ])
    expect(faceOf(document, 'box', 'box-face-front').vertexIds).toEqual([
      'box-vertex-3',
      'box-vertex-2',
      'box-vertex-6-bevel-1',
      'box-vertex-7-bevel-1',
    ])
    // End faces trade the corner for the arc (reversed where the loop walks
    // the predecessor from the second incident face).
    expect(faceOf(document, 'box', 'box-face-right').vertexIds).toEqual([
      'box-vertex-2',
      'box-vertex-1',
      'box-vertex-5',
      'box-vertex-6-bevel-0',
      'box-vertex-6-bevel-1',
    ])
    expect(faceOf(document, 'box', 'box-face-left').vertexIds).toEqual([
      'box-vertex-0',
      'box-vertex-3',
      'box-vertex-7-bevel-1',
      'box-vertex-7-bevel-0',
      'box-vertex-4',
    ])
    // Untouched faces keep their exact records.
    expect(faceOf(document, 'box', 'box-face-bottom')).toBe(faceOf(before, 'box', 'box-face-bottom'))
    expect(faceOf(document, 'box', 'box-face-back')).toBe(faceOf(before, 'box', 'box-face-back'))

    const strip = faceOf(document, 'box', result.stripFaceIds[0])
    expect(strip.vertexIds).toEqual([
      'box-vertex-6-bevel-0',
      'box-vertex-7-bevel-0',
      'box-vertex-7-bevel-1',
      'box-vertex-6-bevel-1',
    ])
    // One segment stays flat and receives its own paint region.
    expect('smoothShading' in strip).toBe(false)
    expect(strip.textureId).toBe('project-atlas')
    expect(strip.baseColor).toEqual(faceOf(before, 'box', 'box-face-top').baseColor)
    expect(result.allocations).toHaveLength(1)
    expect(result.allocations[0].faceId).toBe(strip.id)

    expectClosedConsistent(document, 'box')
  })

  it('takes the strip base colour from the first incident face in document order', () => {
    const start = boxDocument()
    const tinted: ProjectDocument = {
      ...start,
      parts: start.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'box-face-top'
              ? { ...face, baseColor: [200, 10, 10, 255] as const }
              : face.id === 'box-face-front'
                ? { ...face, baseColor: [10, 10, 200, 255] as const }
                : face,
          ),
        },
      })),
    }
    const result = bevelEdge(tinted, 'box', [...TOP_FRONT_EDGE], 0.25, 2)
    expect(result.document.parts[0].mesh.faces).toHaveLength(8)
    for (const stripId of result.stripFaceIds) {
      expect(faceOf(result.document, 'box', stripId).baseColor).toEqual([200, 10, 10, 255])
    }
  })

  it('bevels three segments: tangent arc inside the wedge, smooth strips', () => {
    const before = boxDocument()
    const result = bevelEdge(before, 'box', [...TOP_FRONT_EDGE], 0.25, 3)
    const document = result.document
    const part = partOf(document, 'box')

    expect(part.mesh.faces).toHaveLength(9)
    expect(part.mesh.vertices).toHaveLength(14)
    expect(result.stripFaceIds).toEqual([
      'box-face-top-bevel-strip-0',
      'box-face-top-bevel-strip-1',
      'box-face-top-bevel-strip-2',
    ])
    for (const stripId of result.stripFaceIds) {
      expect(faceOf(document, 'box', stripId).smoothShading).toBe(true)
      expect(faceOf(document, 'box', stripId).textureId).not.toBeNull()
    }
    // Retained faces do not gain smooth shading they never had.
    expect('smoothShading' in faceOf(document, 'box', 'box-face-top')).toBe(false)

    // Every new point stays inside the original box and strictly inside the
    // wedge cut by the two incident planes (except on its own tangency).
    const edgePoint = { x: 0, y: 0.5, z: 0.5 }
    for (const vertexId of result.newVertexIds) {
      const point = positionOf(document, 'box', vertexId)
      expect(point.y).toBeLessThanOrEqual(0.5 + 1e-12)
      expect(point.z).toBeLessThanOrEqual(0.5 + 1e-12)
      expect(point.y - edgePoint.y).toBeLessThanOrEqual(1e-12)
      expect(point.z - edgePoint.z).toBeLessThanOrEqual(1e-12)
    }
    const section = result.stripFaceIds
      .flatMap((stripId) => faceOf(document, 'box', stripId).vertexIds)
      .filter((vertexId, index, all) => all.indexOf(vertexId) === index)
      .map((vertexId) => positionOf(document, 'box', vertexId))
      .filter((point) => point.x === 0.5)
    const interiorArc = section.filter(
      (point) => point.y < 0.5 - 1e-9 && point.z < 0.5 - 1e-9,
    )
    // Arc points bulge toward the removed corner (0.5,0.5) relative to the
    // chord between tangency points (0.5,0.25)-(0.25,0.5) in (y,z).
    expect(interiorArc.length).toBe(2)
    for (const point of interiorArc) {
      const chordDistance = Math.abs(point.y + point.z - 0.75)
      expect(chordDistance).toBeGreaterThan(0)
      expect(point.y + point.z).toBeGreaterThan(0.75)
    }
    expectClosedConsistent(document, 'box')
  })

  it('compares one- and three-segment bevels on duplicate painted boxes', () => {
    const one = bevelEdge(paintedBoxDocument(), 'box', [...TOP_FRONT_EDGE], 0.25, 1)
    const three = bevelEdge(paintedBoxDocument(), 'box', [...TOP_FRONT_EDGE], 0.25, 3)

    expect(partOf(one.document, 'box').mesh.vertices).toHaveLength(10)
    expect(partOf(three.document, 'box').mesh.vertices).toHaveLength(14)
    expect(one.stripFaceIds).toHaveLength(1)
    expect(three.stripFaceIds).toHaveLength(3)
    expectClosedConsistent(one.document, 'box')
    expectClosedConsistent(three.document, 'box')

    // Same retained paint and same tangency rails in both results.
    for (const result of [one, three]) {
      expect(sampleFaceCentroid(result.document, 'box-face-top')).toEqual([240, 200, 40, 255])
      expect(sampleFaceCentroid(result.document, 'box-face-front')).toEqual([220, 40, 30, 255])
      expect(positionOf(result.document, 'box', 'box-vertex-6-bevel-0')).toEqual({
        x: 0.5,
        y: 0.5,
        z: 0.25,
      })
      // Second tangency is the last profile point at the A end.
      const secondTangencyId = result.newVertexIds[result.segments]
      expect(positionOf(result.document, 'box', secondTangencyId)).toEqual({
        x: 0.5,
        y: 0.25,
        z: 0.5,
      })
      const end = faceOf(result.document, 'box', 'box-face-right')
      expect(end.vertexIds).toContain('box-vertex-6-bevel-0')
      expect(end.vertexIds).toContain('box-vertex-6-bevel-1')
      expect(end.vertexIds).not.toContain('box-vertex-6')
    }
    // Only the three-segment strip opts into smooth shading.
    expect('smoothShading' in faceOf(one.document, 'box', one.stripFaceIds[0])).toBe(false)
    for (const stripId of three.stripFaceIds) {
      expect(faceOf(three.document, 'box', stripId).smoothShading).toBe(true)
    }
  })

  it('accepts smaller widths and a second bevel on the new strip edge rails only via rejection', () => {
    const small = bevelEdge(boxDocument(), 'box', [...TOP_FRONT_EDGE], 0.05, 2)
    expectClosedConsistent(small.document, 'box')
    const stripCorner = positionOf(small.document, 'box', 'box-vertex-6-bevel-0')
    expect(stripCorner.z).toBeCloseTo(0.45, 9)
  })
})

describe('bevelEdge retained paint', () => {
  it('samples retained affine paint at the inserted corners', () => {
    const before = paintedBoxDocument()
    const result = bevelEdge(before, 'box', [...TOP_FRONT_EDGE], 0.25, 3)
    const document = result.document
    const originalTop = faceOf(before, 'box', 'box-face-top')
    const retainedTop = faceOf(document, 'box', 'box-face-top')
    expect(retainedTop.textureId).toBe(originalTop.textureId)
    expect(retainedTop.slot).toBe(originalTop.slot)
    // Top loop order [4, 7, 6, 5]; the A tangency corner sits 25% along the
    // 6->5 boundary edge in the top face's own UVs, the B tangency corner
    // 25% along 7->4 (its predecessor edge in traversal).
    const topUv = (vertexId: string) =>
      originalTop.uvs![originalTop.vertexIds.indexOf(vertexId)]
    const insertedAtA = retainedTop.uvs![retainedTop.vertexIds.indexOf('box-vertex-6-bevel-0')]
    const fromA = topUv('box-vertex-6')
    const toA = topUv('box-vertex-5')
    expect(insertedAtA.u).toBeCloseTo(fromA.u + (toA.u - fromA.u) * 0.25, 9)
    expect(insertedAtA.v).toBeCloseTo(fromA.v + (toA.v - fromA.v) * 0.25, 9)
    const insertedAtB = retainedTop.uvs![retainedTop.vertexIds.indexOf('box-vertex-7-bevel-0')]
    const fromB = topUv('box-vertex-7')
    const toB = topUv('box-vertex-4')
    expect(insertedAtB.u).toBeCloseTo(fromB.u + (toB.u - fromB.u) * 0.25, 9)
    expect(insertedAtB.v).toBeCloseTo(fromB.v + (toB.v - fromB.v) * 0.25, 9)

    const originalFront = faceOf(before, 'box', 'box-face-front')
    const retainedFront = faceOf(document, 'box', 'box-face-front')
    expect(retainedFront.textureId).toBe(originalFront.textureId)
    expect(document.textures.some((texture) => texture.id === retainedFront.textureId)).toBe(true)
    expect(sampleFaceCentroid(document, 'box-face-top')).toEqual([240, 200, 40, 255])
    expect(sampleFaceCentroid(document, 'box-face-front')).toEqual([220, 40, 30, 255])

    // The strip is independently paintable from its fresh atlas region.
    const stripId = result.stripFaceIds[1]
    const painted = fillFaceInDocument(document, stripId, [12, 34, 56, 255])
    expect(sampleFaceCentroid(painted, stripId)).toEqual([12, 34, 56, 255])
    expect(sampleFaceCentroid(painted, 'box-face-top')).toEqual([240, 200, 40, 255])
    expect(sampleFaceCentroid(painted, 'box-face-front')).toEqual([220, 40, 30, 255])

    // Solid retained end faces can be made paintable afterwards.
    const paintable = makeFacesPaintable(document, 'box', ['box-face-right', 'box-face-left'])
    expect(paintable.ok).toBe(true)
    expect(faceOf(paintable.document, 'box', 'box-face-right').textureId).not.toBeNull()
    expect(faceOf(paintable.document, 'box', 'box-face-left').textureId).not.toBeNull()
  })

  it('rejects a non-affine retained map without mutation', () => {
    const painted = paintedBoxDocument()
    const skewed: ProjectDocument = {
      ...painted,
      parts: painted.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => {
            if (face.id !== 'box-face-top' || face.uvs === null) return face
            const uvs = face.uvs.map((uv) => ({ ...uv }))
            uvs[0] = { u: uvs[0].u + 0.2, v: uvs[0].v }
            return { ...face, uvs }
          }),
        },
      })),
    }
    expect(() => bevelEdge(skewed, 'box', [...TOP_FRONT_EDGE], 0.25, 1)).toThrow(/not affine/)
    expect(() => bevelEdge(skewed, 'box', [...TOP_FRONT_EDGE], 0.25, 1)).toThrow(/box-face-top/)

    const session = new EditorSession(skewed)
    expect(() =>
      session.apply(bevelEdgeEdit('box', [...TOP_FRONT_EDGE], 0.25, 1)),
    ).toThrow(/not affine/)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(skewed)
    expect(session.canUndo).toBe(false)
  })
})

describe('bevelEdge eligibility', () => {
  it('rejects an open panel edge', () => {
    const part = createPart({
      id: 'panel',
      name: 'Panel',
      mesh: {
        vertices: [
          { id: 'p0', position: { x: 0, y: 0, z: 0 } },
          { id: 'p1', position: { x: 1, y: 0, z: 0 } },
          { id: 'p2', position: { x: 1, y: 0, z: 1 } },
          { id: 'p3', position: { x: 0, y: 0, z: 1 } },
        ],
        faces: [
          {
            id: 'panel-face',
            vertexIds: ['p0', 'p1', 'p2', 'p3'],
            baseColor: [190, 190, 190, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const document = createProject({ id: 'project-panel', name: 'Panel', parts: [part] })
    expect(probeBevelEdge(document, 'panel', ['p0', 'p1'], 0.25, 1)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('closed'),
    })
  })

  it('rejects a four-face end junction without mutation', () => {
    const start = boxDocument()
    const split: ProjectDocument = {
      ...start,
      parts: start.parts.map((part) => ({
        ...part,
        mesh: {
          vertices: part.mesh.vertices,
          faces: part.mesh.faces.flatMap((face) => {
            if (face.id !== 'box-face-left') return [face]
            const base = { baseColor: face.baseColor, textureId: null, slot: null, uvs: null } as const
            return [
              { ...base, id: 'box-face-left-a', vertexIds: ['box-vertex-0', 'box-vertex-3', 'box-vertex-7'] },
              { ...base, id: 'box-face-left-b', vertexIds: ['box-vertex-0', 'box-vertex-7', 'box-vertex-4'] },
            ]
          }),
        },
      })),
    }
    expect(probeBevelEdge(split, 'box', [...TOP_FRONT_EDGE], 0.25, 1)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('three-face junction'),
    })
    const session = new EditorSession(split)
    expect(() =>
      session.apply(bevelEdgeEdit('box', [...TOP_FRONT_EDGE], 0.25, 1)),
    ).toThrow(/three-face junction/)
    expect(session.document).toBe(split)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a concave dent edge', () => {
    // Extruded pentagon cross-section with a dent at (1, 1) in (x, z).
    const section: [number, number][] = [
      [0, 0],
      [2, 0],
      [2, 2],
      [1, 1],
      [0, 2],
    ]
    const vertices = [
      ...section.map(([x, z], index) => ({
        id: `dent-bottom-${index}`,
        position: { x, y: 0, z },
      })),
      ...section.map(([x, z], index) => ({
        id: `dent-top-${index}`,
        position: { x, y: 1, z },
      })),
    ]
    const solidCentroid = { x: 1, y: 0.5, z: 1 }
    const orientOutward = (ids: string[]): string[] => {
      const points = ids.map((id) => vertices.find((vertex) => vertex.id === id)!.position)
      let nx = 0
      let ny = 0
      let nz = 0
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i]
        const b = points[(i + 1) % points.length]
        nx += (a.y - b.y) * (a.z + b.z)
        ny += (a.z - b.z) * (a.x + b.x)
        nz += (a.x - b.x) * (a.y + b.y)
      }
      const centroid = points.reduce(
        (sum, point) => ({
          x: sum.x + point.x / points.length,
          y: sum.y + point.y / points.length,
          z: sum.z + point.z / points.length,
        }),
        { x: 0, y: 0, z: 0 },
      )
      const outward =
        nx * (centroid.x - solidCentroid.x) +
        ny * (centroid.y - solidCentroid.y) +
        nz * (centroid.z - solidCentroid.z)
      return outward < 0 ? [...ids].reverse() : ids
    }
    const side = (index: number): string[] => {
      const a = `dent-bottom-${index}`
      const b = `dent-bottom-${(index + 1) % section.length}`
      const c = `dent-top-${(index + 1) % section.length}`
      const d = `dent-top-${index}`
      return orientOutward([a, b, c, d])
    }
    const faces = [
      { id: 'dent-face-bottom', vertexIds: orientOutward(section.map((_, i) => `dent-bottom-${i}`)) },
      { id: 'dent-face-top', vertexIds: orientOutward(section.map((_, i) => `dent-top-${i}`)) },
      ...section.map((_, index) => ({ id: `dent-side-${index}`, vertexIds: side(index) })),
    ].map((face) => ({
      ...face,
      baseColor: [180, 180, 180, 255] as const,
      textureId: null,
      slot: null,
      uvs: null,
    }))
    const part = createPart({
      id: 'dent',
      name: 'Dent',
      mesh: { vertices, faces },
    })
    const document = createProject({ id: 'project-dent', name: 'Dent', parts: [part] })
    // The dent edge joins section points 2 -> 3 -> 4 corner at index 3.
    const probe = probeBevelEdge(document, 'dent', ['dent-bottom-3', 'dent-top-3'], 0.1, 1)
    expect(probe.ok).toBe(false)
    if (!probe.ok) {
      expect(probe.reason).toMatch(/concave|convex/)
    }
    expect(bevelWidthLimits(document, 'dent', ['dent-bottom-3', 'dent-top-3'])).toBeNull()
  })

  it('rejects excessive widths atomically through a session', () => {
    const before = paintedBoxDocument()
    const session = new EditorSession(before)
    expect(() =>
      session.apply(bevelEdgeEdit('box', [...TOP_FRONT_EDGE], 2, 3)),
    ).toThrow(/reduce the width/)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back when strip allocation has no usable page', () => {
    const start = boxDocument()
    const tiny = createProject({
      id: 'project-tiny',
      name: 'Tiny',
      parts: start.parts,
      textureSize: { width: 16, height: 16 },
    })
    const session = new EditorSession(tiny)
    expect(() =>
      session.apply(bevelEdgeEdit('box', [...TOP_FRONT_EDGE], 0.25, 1)),
    ).toThrow(/project texture/)
    expect(session.document).toBe(tiny)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('bevelEdge strip allocation across atlas pages', () => {
  it('allocates the strip on a new atlas page when the first page is full', () => {
    // Fan of 16 triangles fills every slot of a 128x128 page (4x4 slots).
    const rim = Array.from({ length: 16 }, (_, index) => {
      const angle = (index / 16) * Math.PI * 2
      return {
        id: `filler-rim-${index}`,
        position: { x: Math.cos(angle), y: 0, z: Math.sin(angle) },
      }
    })
    const filler = createPart({
      id: 'filler',
      name: 'Filler',
      mesh: {
        vertices: [{ id: 'filler-center', position: { x: 0, y: 0, z: 0 } }, ...rim],
        faces: rim.map((_, index) => ({
          id: `filler-face-${index}`,
          vertexIds: [
            'filler-center',
            `filler-rim-${index}`,
            `filler-rim-${(index + 1) % rim.length}`,
          ],
          baseColor: [210, 210, 210, 255] as const,
          textureId: null,
          slot: null,
          uvs: null,
        })),
      },
    })
    const box = createPart({
      id: 'box',
      name: 'Box',
      mesh: createBoxMesh({ idPrefix: 'box' }),
    })
    const start = createProject({
      id: 'project-pages',
      name: 'Pages',
      parts: [filler, box],
      textureSize: { width: 128, height: 128 },
    })
    const filled = allocateUv(
      start,
      'filler',
      filler.mesh.faces.map((face) => face.id),
    ).document
    expect(filled.textures).toHaveLength(1)
    expect(filled.textures[0].id).toBe('project-atlas')

    const result = bevelEdge(filled, 'box', [...TOP_FRONT_EDGE], 0.25, 1)
    expect(result.document.textures).toHaveLength(2)
    expect(result.document.textures[1].id).toBe('project-atlas-page-2')
    const strip = faceOf(result.document, 'box', result.stripFaceIds[0])
    expect(strip.textureId).toBe('project-atlas-page-2')
    expect(strip.slot).toBe(16)
    expect(result.allocations[0]).toMatchObject({
      textureId: 'project-atlas-page-2',
      pageIndex: 1,
      slot: 16,
    })
    // The filled page keeps its exact pixels; only the new page is appended.
    expect(result.document.textures[0].pixels).toBe(filled.textures[0].pixels)
  })
})

describe('bevelEdge session, archive and export', () => {
  it('commits as one undoable step and redoes', () => {
    const before = paintedBoxDocument()
    const session = new EditorSession(before)
    expect(session.apply(bevelEdgeEdit('box', [...TOP_FRONT_EDGE], 0.25, 3))).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(9)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.redo()).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(9)
    expectClosedConsistent(session.document, 'box')
  })

  it('round-trips through the archive with smooth strips intact', () => {
    const beveled = bevelEdge(paintedBoxDocument(), 'box', [...TOP_FRONT_EDGE], 0.25, 3).document
    const decoded = decodeProjectArchive(encodeProjectArchive(beveled))
    expect(decoded).toEqual(beveled)
    const strip = decoded.parts[0].mesh.faces.find(
      (face) => face.id === 'box-face-top-bevel-strip-1',
    )!
    expect(strip.smoothShading).toBe(true)
    expect(strip.textureId).not.toBeNull()
  })

  it('exports the beveled box to GLB with the strip triangles', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') {
          throw new Error(`unexpected test DOM element "${tag}"`)
        }
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    const beveled = bevelEdge(boxDocument(), 'box', [...TOP_FRONT_EDGE], 0.25, 1).document
    let json: Record<string, any>
    try {
      json = glbJson(await exportProjectGlb(beveled))
    } finally {
      vi.unstubAllGlobals()
    }
    const node = (json.nodes as Record<string, any>[]).find(
      (candidate) => candidate.name === 'Box',
    )
    expect(node).toBeDefined()
    const primitives = json.meshes[node!.mesh].primitives as Record<string, any>[]
    const indexCount = primitives.reduce(
      (sum, primitive) => sum + json.accessors[primitive.indices].count,
      0,
    )
    // 5 quads (bottom, top, front, back, strip) + 2 pentagons = 16 triangles.
    expect(indexCount).toBe(48)
    const materials = (json.materials ?? []) as Record<string, any>[]
    expect(materials.every((material) => material.doubleSided !== true)).toBe(true)
    for (const primitive of primitives) {
      expect(json.accessors[primitive.attributes.NORMAL].count).toBeGreaterThan(0)
      expect(json.accessors[primitive.attributes.TEXCOORD_0].count).toBeGreaterThan(0)
    }
  })
})
