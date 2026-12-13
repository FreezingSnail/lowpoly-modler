import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  isEffectivelyTwoSided,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { makeFacesPaintable } from '../paint/makePaintable'
import { packTextureSheet } from '../paint/packTextureSheet'
import { duplicatePart } from './copyPart'
import { pullFaceWithUvs } from './pullFaceUv'
import {
  createBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
  createWedgeMesh,
} from './primitives'
import { faceNormal, faceProjection, triangulateFace, turn } from './faceGeometry'
import { buildMeshAdjacency } from './meshAdjacency'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { derivePartGeometry } from '../viewport/meshGeometry'
import { EditorSession } from './session'
import {
  cutFace,
  cutFaceEdit,
  probeCutFace,
  type CutFaceDirection,
} from './cutFace'

const GREEN = [40, 180, 80, 255] as const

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

/** Painted one-face sign: an implicit two-sided panel on the project atlas. */
function paintedSignDocument(): ProjectDocument {
  const part = createPart({
    id: 'sign',
    name: 'Sign',
    mesh: createPlaneMesh({ idPrefix: 'sign' }),
  })
  const start = createProject({
    id: 'project-sign',
    name: 'Sign',
    parts: [part],
  })
  const allocated = allocateUv(start, 'sign', ['sign-face-top']).document
  return fillFaceInDocument(allocated, 'sign-face-top', [...GREEN])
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
  let found: { face: Face; partId: string } | null = null
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      found = { face, partId: part.id }
      break
    }
  }
  expect(found).not.toBeNull()
  const face = found!.face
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

/** Directed boundary spans emitted by the shared render triangulation. */
function emittedBoundarySpans(
  document: ProjectDocument,
  partId: string,
  faceId: string,
): Set<string> {
  const derived = derivePartGeometry(partOf(document, partId))
  const face = faceOf(document, partId, faceId)
  const spans = new Set<string>()
  for (const triangle of derived.triangles) {
    if (triangle.faceId !== faceId) {
      continue
    }
    const ids = triangle.cornerIndices.map((corner) => face.vertexIds[corner])
    spans.add(`${ids[0]}->${ids[1]}`)
    spans.add(`${ids[1]}->${ids[2]}`)
    spans.add(`${ids[2]}->${ids[0]}`)
  }
  return spans
}

function expectBoundaryCovered(
  document: ProjectDocument,
  partId: string,
  faceId: string,
): void {
  const face = faceOf(document, partId, faceId)
  const spans = emittedBoundarySpans(document, partId, faceId)
  for (let index = 0; index < face.vertexIds.length; index += 1) {
    const next = (index + 1) % face.vertexIds.length
    expect(spans.has(`${face.vertexIds[index]}->${face.vertexIds[next]}`)).toBe(true)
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

/** Two coplanar quads sharing an edge: a panel only when flagged two-sided. */
function twoQuadPanelDocument(twoSided: boolean): ProjectDocument {
  const vertex = (id: string, x: number, z: number) => ({
    id,
    position: { x, y: 0, z },
  })
  const vertices = [
    vertex('a', 0, 0),
    vertex('b', 1, 0),
    vertex('c', 1, 1),
    vertex('d', 0, 1),
    vertex('f', 2, 0),
    vertex('e', 2, 1),
  ]
  const flags = twoSided ? { twoSided: true as const } : {}
  const part = createPart({
    id: 'panel',
    name: 'Panel',
    mesh: {
      vertices,
      faces: [
        {
          id: 'panel-face-a',
          vertexIds: ['a', 'b', 'c', 'd'],
          baseColor: [190, 190, 190, 255],
          textureId: null,
          slot: null,
          uvs: null,
          ...flags,
        },
        {
          id: 'panel-face-b',
          vertexIds: ['b', 'f', 'e', 'c'],
          baseColor: [190, 190, 190, 255],
          textureId: null,
          slot: null,
          uvs: null,
          ...flags,
        },
      ],
    },
  })
  return createProject({ id: 'project-panel', name: 'Panel', parts: [part] })
}

describe('cutFace preview probe', () => {
  it('reports the cut segment, deterministic ids and panel kind', () => {
    const document = paintedSignDocument()
    const probe = probeCutFace(document, 'sign', 'sign-face-top', 0, 0.5)
    expect(probe.ok).toBe(true)
    if (!probe.ok) return
    expect(probe.preview.kind).toBe('panel')
    expect(probe.preview.edgeVertexIds).toEqual([
      ['sign-vertex-0', 'sign-vertex-1'],
      ['sign-vertex-2', 'sign-vertex-3'],
    ])
    expect(probe.preview.newVertexIds).toEqual([
      'sign-face-top-cut-vertex-0',
      'sign-face-top-cut-vertex-2',
    ])
    expect(probe.preview.newVertexPositions).toEqual([
      { x: 0, y: 0, z: 0.5 },
      { x: 0, y: 0, z: -0.5 },
    ])
    expect(probe.preview.retainedFaceId).toBe('sign-face-top')
    expect(probe.preview.newFaceId).toBe('sign-face-top-cut-face')
    expect(probe.preview.affectedFaceIds).toEqual([])
  })

  it('reports invalid fractions, targets and geometry without throwing', () => {
    const document = paintedSignDocument()
    for (const fraction of [0, 0.04, 0.96, 1, Number.NaN]) {
      expect(probeCutFace(document, 'sign', 'sign-face-top', 0, fraction).ok).toBe(false)
    }
    expect(probeCutFace(document, 'sign', 'sign-face-top', 0, 0.04)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('between 5% and 95%'),
    })
    expect(probeCutFace(document, 'missing', 'sign-face-top', 0, 0.5).ok).toBe(false)
    expect(probeCutFace(document, 'sign', 'missing-face', 0, 0.5).ok).toBe(false)
    expect(
      probeCutFace(document, 'sign', 'sign-face-top', 2 as CutFaceDirection, 0.5).ok,
    ).toBe(false)
  })

  it('rejects triangles, nonplanar quads and concave quads', () => {
    const make = (positions: Vec3[], ids: string[]): ProjectDocument => {
      const part = createPart({
        id: 'quad',
        name: 'Quad',
        mesh: {
          vertices: ids.map((id, index) => ({ id, position: positions[index] })),
          faces: [
            {
              id: 'quad-face',
              vertexIds: ids,
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      })
      return createProject({ id: 'project-quad', name: 'Quad', parts: [part] })
    }

    const triangle = make(
      [
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        { x: 0, y: 0, z: 1 },
      ],
      ['t0', 't1', 't2'],
    )
    expect(probeCutFace(triangle, 'quad', 'quad-face', 0, 0.5)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('four-corner'),
    })

    const nonplanar = make(
      [
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        { x: 1, y: 0, z: 1 },
        { x: 0, y: 0.25, z: 1 },
      ],
      ['n0', 'n1', 'n2', 'n3'],
    )
    expect(probeCutFace(nonplanar, 'quad', 'quad-face', 0, 0.5)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('nonplanar'),
    })

    const concave = make(
      [
        { x: 0, y: 0, z: 0 },
        { x: 2, y: 0, z: 0 },
        { x: 0.5, y: 0, z: 0.5 },
        { x: 0, y: 0, z: 2 },
      ],
      ['c0', 'c1', 'c2', 'c3'],
    )
    expect(probeCutFace(concave, 'quad', 'quad-face', 0, 0.5).ok).toBe(false)
    expect(() => cutFace(concave, 'quad', 'quad-face', 0, 0.5)).toThrow('convex')
  })
})

describe('cutFace on a painted two-sided sign', () => {
  it('cuts along direction 0, stamps two-sided on both children and keeps paint', () => {
    const before = paintedSignDocument()
    const result = cutFace(before, 'sign', 'sign-face-top', 0, 0.5)
    const document = result.document
    const part = partOf(document, 'sign')

    expect(result.kind).toBe('panel')
    expect(result.retainedFaceId).toBe('sign-face-top')
    expect(result.newFaceId).toBe('sign-face-top-cut-face')
    expect(part.mesh.faces).toHaveLength(2)
    expect(positionOf(document, 'sign', 'sign-face-top-cut-vertex-0')).toEqual({
      x: 0,
      y: 0,
      z: 0.5,
    })
    expect(positionOf(document, 'sign', 'sign-face-top-cut-vertex-2')).toEqual({
      x: 0,
      y: 0,
      z: -0.5,
    })

    const retained = faceOf(document, 'sign', 'sign-face-top')
    const created = faceOf(document, 'sign', 'sign-face-top-cut-face')
    expect(retained.vertexIds).toEqual([
      'sign-vertex-0',
      'sign-face-top-cut-vertex-0',
      'sign-face-top-cut-vertex-2',
      'sign-vertex-3',
    ])
    expect(created.vertexIds).toEqual([
      'sign-face-top-cut-vertex-0',
      'sign-vertex-1',
      'sign-vertex-2',
      'sign-face-top-cut-vertex-2',
    ])
    // Formerly implicit (one-face) sidedness becomes explicit on descendants.
    expect(retained.twoSided).toBe(true)
    expect(created.twoSided).toBe(true)
    expect(isEffectivelyTwoSided(retained, part.mesh)).toBe(true)
    expect(isEffectivelyTwoSided(created, part.mesh)).toBe(true)

    // Same binding, cropped UVs: inserted corners are edge midpoints.
    const original = faceOf(before, 'sign', 'sign-face-top')
    expect(retained.textureId).toBe(original.textureId)
    expect(created.textureId).toBe(original.textureId)
    expect(created.slot).toBe(original.slot)
    const midpointUv = (a: number, b: number) => ({
      u: (original.uvs![a].u + original.uvs![b].u) / 2,
      v: (original.uvs![a].v + original.uvs![b].v) / 2,
    })
    expect(created.uvs![0]).toEqual(midpointUv(0, 1))
    expect(created.uvs![3]).toEqual(midpointUv(2, 3))
    expect(document.textures).toBe(before.textures)
    expect(sampleFaceCentroid(document, 'sign-face-top')).toEqual([...GREEN])
    expect(sampleFaceCentroid(document, 'sign-face-top-cut-face')).toEqual([...GREEN])
    expectBoundaryCovered(document, 'sign', 'sign-face-top')
    expectBoundaryCovered(document, 'sign', 'sign-face-top-cut-face')

    // Paint each side independently; the other child keeps its pixels.
    const paintedRetained = fillFaceInDocument(
      document,
      'sign-face-top',
      [220, 30, 30, 255],
    )
    expect(sampleFaceCentroid(paintedRetained, 'sign-face-top')).toEqual([
      220, 30, 30, 255,
    ])
    expect(sampleFaceCentroid(paintedRetained, 'sign-face-top-cut-face')).toEqual([
      ...GREEN,
    ])
    const paintedBoth = fillFaceInDocument(
      paintedRetained,
      'sign-face-top-cut-face',
      [30, 30, 220, 255],
    )
    expect(sampleFaceCentroid(paintedBoth, 'sign-face-top')).toEqual([220, 30, 30, 255])
    expect(sampleFaceCentroid(paintedBoth, 'sign-face-top-cut-face')).toEqual([
      30, 30, 220, 255,
    ])
  })

  it('cuts along direction 1 keeping the source id on the first-corner child', () => {
    const before = paintedSignDocument()
    const result = cutFace(before, 'sign', 'sign-face-top', 1, 0.5)
    expect(result.document.parts[0].mesh.faces).toHaveLength(2)
    // Edges 1 (v1-v2) and 3 (v3-v0); the retained child starts at v0.
    expect(faceOf(result.document, 'sign', 'sign-face-top').vertexIds).toEqual([
      'sign-vertex-0',
      'sign-vertex-1',
      'sign-face-top-cut-vertex-1',
      'sign-face-top-cut-vertex-3',
    ])
    expect(faceOf(result.document, 'sign', result.newFaceId).vertexIds).toEqual([
      'sign-face-top-cut-vertex-1',
      'sign-vertex-2',
      'sign-vertex-3',
      'sign-face-top-cut-vertex-3',
    ])
    expect(faceOf(result.document, 'sign', result.newFaceId).twoSided).toBe(true)
    expectBoundaryCovered(result.document, 'sign', 'sign-face-top')
    expectBoundaryCovered(result.document, 'sign', result.newFaceId)
  })

  it('can cut a panel descendant again because the flag is now explicit', () => {
    const first = cutFace(paintedSignDocument(), 'sign', 'sign-face-top', 0, 0.5).document
    const second = cutFace(first, 'sign', 'sign-face-top', 0, 0.5)
    expect(second.kind).toBe('panel')
    const grandchildren = second.document.parts[0].mesh.faces.filter((face) =>
      face.id.startsWith('sign-face-top'),
    )
    expect(grandchildren.length).toBeGreaterThanOrEqual(3)
    for (const face of second.document.parts[0].mesh.faces) {
      expect(face.twoSided).toBe(true)
    }
  })
})

describe('cutFace on a closed box', () => {
  it('conforms neighbouring loops and keeps the mesh closed', () => {
    const before = boxDocument()
    const result = cutFace(before, 'box', 'box-face-front', 0, 0.5)
    const document = result.document
    const part = partOf(document, 'box')

    expect(result.kind).toBe('closed')
    expect(result.affectedFaceIds).toEqual(
      expect.arrayContaining(['box-face-bottom', 'box-face-top']),
    )
    expect(faceOf(document, 'box', 'box-face-front').vertexIds).toEqual([
      'box-vertex-3',
      'box-face-front-cut-vertex-0',
      'box-face-front-cut-vertex-2',
      'box-vertex-7',
    ])
    expect(faceOf(document, 'box', result.newFaceId).vertexIds).toEqual([
      'box-face-front-cut-vertex-0',
      'box-vertex-2',
      'box-vertex-6',
      'box-face-front-cut-vertex-2',
    ])
    // Solid children inherit the colour and carry no panel intent.
    for (const faceId of ['box-face-front', result.newFaceId]) {
      const child = faceOf(document, 'box', faceId)
      expect(child.textureId).toBeNull()
      expect(child.baseColor).toEqual(faceOf(before, 'box', 'box-face-front').baseColor)
      expect('twoSided' in child).toBe(false)
    }

    // Neighbours gain the shared vertex on the walked edge only.
    expect(faceOf(document, 'box', 'box-face-bottom').vertexIds).toEqual([
      'box-vertex-0',
      'box-vertex-1',
      'box-vertex-2',
      'box-face-front-cut-vertex-0',
      'box-vertex-3',
    ])
    expect(faceOf(document, 'box', 'box-face-top').vertexIds).toEqual([
      'box-vertex-4',
      'box-vertex-7',
      'box-face-front-cut-vertex-2',
      'box-vertex-6',
      'box-vertex-5',
    ])
    // Untouched faces keep their exact records.
    expect(faceOf(document, 'box', 'box-face-left')).toBe(
      faceOf(before, 'box', 'box-face-left'),
    )
    expect(faceOf(document, 'box', 'box-face-right')).toBe(
      faceOf(before, 'box', 'box-face-right'),
    )

    // Every edge is still walked twice oppositely: the solid stayed closed.
    for (const edge of buildMeshAdjacency(part.mesh).edges) {
      expect(edge.occurrences).toHaveLength(2)
    }

    // The render triangulation emits the subdivided boundary spans, never
    // the long span across a collinear inserted point.
    for (const faceId of [
      'box-face-front',
      result.newFaceId,
      'box-face-bottom',
      'box-face-top',
    ]) {
      expectBoundaryCovered(document, 'box', faceId)
    }
    const bottomSpans = emittedBoundarySpans(document, 'box', 'box-face-bottom')
    expect(bottomSpans.has('box-vertex-2->box-vertex-3')).toBe(false)
    expect(bottomSpans.has('box-vertex-2->box-face-front-cut-vertex-0')).toBe(true)
    expect(bottomSpans.has('box-face-front-cut-vertex-0->box-vertex-3')).toBe(true)
  })

  it('preserves painted neighbours with seam-specific inserted UVs', () => {
    const before = paintedBoxDocument()
    const result = cutFace(before, 'box', 'box-face-front', 0, 0.25)
    const document = result.document
    expect(document.textures).toBe(before.textures)

    for (const faceId of ['box-face-bottom', 'box-face-top']) {
      const original = faceOf(before, 'box', faceId)
      const cut = faceOf(document, 'box', faceId)
      expect(cut.vertexIds).toHaveLength(5)
      expect(cut.uvs).toHaveLength(5)
      const insertedIndex = cut.vertexIds.findIndex((id) => id.includes('-cut-vertex-'))
      expect(insertedIndex).toBeGreaterThan(0)
      const fromId = cut.vertexIds[insertedIndex - 1]
      const toId = cut.vertexIds[(insertedIndex + 1) % cut.vertexIds.length]
      const fromUv = original.uvs![original.vertexIds.indexOf(fromId)]
      const toUv = original.uvs![original.vertexIds.indexOf(toId)]
      // The inserted corner sits at the cut fraction along the source
      // traversal; closed neighbours walk the edge backwards, so along
      // their own traversal the same point is at 1 - fraction.
      const insertedUv = cut.uvs![insertedIndex]
      // Collinear with the neighbours' edge UVs (same affine map).
      const cross =
        (toUv.u - fromUv.u) * (insertedUv.v - fromUv.v) -
        (toUv.v - fromUv.v) * (insertedUv.u - fromUv.u)
      expect(Math.abs(cross)).toBeLessThan(1e-12)
      const along =
        Math.abs(toUv.u - fromUv.u) > Math.abs(toUv.v - fromUv.v)
          ? (insertedUv.u - fromUv.u) / (toUv.u - fromUv.u)
          : (insertedUv.v - fromUv.v) / (toUv.v - fromUv.v)
      expect(along).toBeCloseTo(0.75, 6)
      expect(sampleFaceCentroid(document, faceId)).toEqual(
        sampleFaceCentroid(before, faceId),
      )
    }
    expect(result.newVertexIds).toEqual([
      'box-face-front-cut-vertex-0',
      'box-face-front-cut-vertex-2',
    ])
  })

  it('pulls a cut child into a step with paintable sides', () => {
    const cut = cutFace(boxDocument(), 'box', 'box-face-front', 0, 0.5)
    const pulled = pullFaceWithUvs(cut.document, 'box', cut.newFaceId, 0.25)
    expect(pulled.uvAllocated).toBe(true)
    const cap = faceOf(pulled.document, 'box', cut.newFaceId)
    expect(cap.vertexIds).toEqual(pulled.capVertexIds)
    for (const vertexId of cap.vertexIds) {
      expect(positionOf(pulled.document, 'box', vertexId).z).toBeCloseTo(0.75, 6)
    }
    // The retained half stayed on the original front plane.
    for (const vertexId of faceOf(pulled.document, 'box', 'box-face-front').vertexIds) {
      expect(positionOf(pulled.document, 'box', vertexId).z).toBeCloseTo(0.5, 6)
    }
    for (const sideId of pulled.sideFaceIds) {
      expect(faceOf(pulled.document, 'box', sideId).textureId).not.toBeNull()
    }
  })

  it('conforms triangular neighbours on a wedge slope', () => {
    const part = createPart({
      id: 'wedge',
      name: 'Wedge',
      mesh: createWedgeMesh({ idPrefix: 'wedge' }),
    })
    const before = createProject({
      id: 'project-wedge',
      name: 'Wedge',
      parts: [part],
    })
    // Direction 1 cuts the two side edges of the slope, each shared with a
    // triangular end face.
    const result = cutFace(before, 'wedge', 'wedge-face-slope', 1, 0.5)
    expect(result.kind).toBe('closed')
    expect(result.affectedFaceIds).toEqual(
      expect.arrayContaining(['wedge-face-left', 'wedge-face-right']),
    )
    expect(faceOf(result.document, 'wedge', 'wedge-face-left').vertexIds).toHaveLength(4)
    expect(faceOf(result.document, 'wedge', 'wedge-face-right').vertexIds).toHaveLength(4)
    for (const edge of buildMeshAdjacency(
      partOf(result.document, 'wedge').mesh,
    ).edges) {
      expect(edge.occurrences).toHaveLength(2)
    }
    for (const faceId of [
      'wedge-face-slope',
      result.newFaceId,
      'wedge-face-left',
      'wedge-face-right',
    ]) {
      expectBoundaryCovered(result.document, 'wedge', faceId)
    }
  })

  it('rejects a non-affine neighbour map without mutation', () => {
    const painted = paintedBoxDocument()
    const skewed: ProjectDocument = {
      ...painted,
      parts: painted.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => {
            if (face.id !== 'box-face-bottom' || face.uvs === null) return face
            const uvs = face.uvs.map((uv) => ({ ...uv }))
            uvs[0] = { u: uvs[0].u + 0.2, v: uvs[0].v }
            return { ...face, uvs }
          }),
        },
      })),
    }
    expect(() => cutFace(skewed, 'box', 'box-face-front', 0, 0.5)).toThrow(/not affine/)
    expect(() => cutFace(skewed, 'box', 'box-face-front', 0, 0.5)).toThrow(/box-face-bottom/)

    const session = new EditorSession(skewed)
    expect(() =>
      session.apply(cutFaceEdit('box', 'box-face-front', 0, 0.5)),
    ).toThrow(/not affine/)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(skewed)
    expect(session.canUndo).toBe(false)
  })
})

describe('cutFace eligibility', () => {
  it('rejects an unflagged open panel and accepts the flagged one', () => {
    const open = twoQuadPanelDocument(false)
    expect(probeCutFace(open, 'panel', 'panel-face-a', 0, 0.5)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('closed mesh or a two-sided planar panel'),
    })

    const flagged = twoQuadPanelDocument(true)
    // Direction 1 cuts edges b-c and d-a; panel-face-b walks b-c, so it is
    // the conforming neighbour that gains the shared inserted vertex.
    const result = cutFace(flagged, 'panel', 'panel-face-a', 1, 0.5)
    expect(result.kind).toBe('panel')
    expect(result.affectedFaceIds).toContain('panel-face-b')
    expect(faceOf(result.document, 'panel', 'panel-face-b').vertexIds).toHaveLength(5)
    expect(faceOf(result.document, 'panel', 'panel-face-a').twoSided).toBe(true)
    expect(faceOf(result.document, 'panel', result.newFaceId).twoSided).toBe(true)
  })

  it('rejects a closed-looking mesh with an inconsistently wound neighbour', () => {
    const before = boxDocument()
    const flipped: ProjectDocument = {
      ...before,
      parts: before.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'box-face-top'
              ? { ...face, vertexIds: [...face.vertexIds].reverse() }
              : face,
          ),
        },
      })),
    }
    expect(probeCutFace(flipped, 'box', 'box-face-front', 0, 0.5).ok).toBe(false)
    expect(() => cutFace(flipped, 'box', 'box-face-front', 0, 0.5)).toThrow(
      /closed mesh or a two-sided/,
    )
  })
})

describe('cutFace affine UV handling', () => {
  function importedSignDocument(uvs: { u: number; v: number }[]): ProjectDocument {
    const pixels = new Uint8Array(64 * 64 * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 90
      pixels[i + 1] = 140
      pixels[i + 2] = 200
      pixels[i + 3] = 255
    }
    const part = createPart({
      id: 'imported',
      name: 'Imported',
      mesh: {
        vertices: [
          { id: 'i0', position: { x: 0, y: 0, z: 0 } },
          { id: 'i1', position: { x: 2, y: 0, z: 0 } },
          { id: 'i2', position: { x: 2, y: 0, z: 1 } },
          { id: 'i3', position: { x: 0, y: 0, z: 1 } },
        ],
        faces: [
          {
            id: 'imported-face',
            vertexIds: ['i0', 'i1', 'i2', 'i3'],
            baseColor: [255, 255, 255, 255],
            textureId: 'tex-imported',
            slot: 0,
            uvs,
          },
        ],
      },
    })
    return createProject({
      id: 'project-imported',
      name: 'Imported',
      parts: [part],
      textures: [
        {
          id: 'tex-imported',
          ownerPartId: 'imported',
          width: 64,
          height: 64,
          pixels,
          kind: 'imported',
          source: {
            name: 'sign.png',
            uri: null,
            mimeType: 'image/png',
            width: 64,
            height: 64,
            wrap: 'clamp',
          },
        },
      ],
    })
  }

  it('preserves a sheared affine imported map on cropped children', () => {
    // u = 0.1 + 0.3x + 0.1y', v = 0.2 + 0.7y' over the unit quad (y' along +z).
    const document = importedSignDocument([
      { u: 0.1, v: 0.2 },
      { u: 0.7, v: 0.2 },
      { u: 0.8, v: 0.9 },
      { u: 0.2, v: 0.9 },
    ])
    const result = cutFace(document, 'imported', 'imported-face', 0, 0.25)
    const retained = faceOf(result.document, 'imported', 'imported-face')
    const created = faceOf(result.document, 'imported', result.newFaceId)
    expect(retained.textureId).toBe('tex-imported')
    expect(created.textureId).toBe('tex-imported')
    expect(created.slot).toBe(0)
    // p at 25% along i0->i1, q at 25% along i2->i3 under the affine map.
    expect(created.uvs![0].u).toBeCloseTo(0.25, 9)
    expect(created.uvs![0].v).toBeCloseTo(0.2, 9)
    expect(created.uvs![3].u).toBeCloseTo(0.65, 9)
    expect(created.uvs![3].v).toBeCloseTo(0.9, 9)
    expect(result.document.textures).toBe(document.textures)
  })

  it('rejects a non-affine imported map without mutation', () => {
    const document = importedSignDocument([
      { u: 0.1, v: 0.2 },
      { u: 0.7, v: 0.2 },
      { u: 0.8, v: 0.9 },
      { u: 0.35, v: 0.9 },
    ])
    expect(() => cutFace(document, 'imported', 'imported-face', 0, 0.5)).toThrow(
      /not affine/,
    )
    const session = new EditorSession(document)
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
  })
})

describe('triangulateFace collinear boundary repair', () => {
  const normal = { x: 0, y: 0, z: 1 }

  function totalProjectedArea(
    corners: readonly Vec3[],
    triangles: readonly (readonly [number, number, number])[],
  ): number {
    let area = 0
    for (const [a, b, c] of triangles) {
      const ab = { x: corners[b].x - corners[a].x, y: corners[b].y - corners[a].y }
      const ac = { x: corners[c].x - corners[a].x, y: corners[c].y - corners[a].y }
      area += Math.abs(ab.x * ac.y - ab.y * ac.x) / 2
    }
    return area
  }

  it('subdivides the long span when a midpoint sits on an edge', () => {
    const corners: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0.5, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 1, z: 0 },
    ]
    const triangles = triangulateFace(corners, normal)
    const spans = new Set<string>()
    for (const [a, b, c] of triangles) {
      spans.add(`${a}->${b}`)
      spans.add(`${b}->${c}`)
      spans.add(`${c}->${a}`)
      expect(totalProjectedArea([corners[a], corners[b], corners[c]], [[0, 1, 2]])).toBeGreaterThan(0)
    }
    expect(spans.has('0->1')).toBe(true)
    expect(spans.has('1->2')).toBe(true)
    expect(spans.has('0->2')).toBe(false)
    expect(totalProjectedArea(corners, triangles)).toBeCloseTo(1, 9)
  })

  it('reinserts midpoints dropped on every edge of a square', () => {
    const corners: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0.5, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 0.5, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0.5, y: 1, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0.5, z: 0 },
    ]
    const triangles = triangulateFace(corners, normal)
    for (let index = 0; index < corners.length; index += 1) {
      const next = (index + 1) % corners.length
      const present = triangles.some(([a, b, c]) =>
        [a, b, c, a].some((corner, at, all) => at < 3 && corner === index && all[at + 1] === next),
      )
      expect(present).toBe(true)
    }
    expect(totalProjectedArea(corners, triangles)).toBeCloseTo(1, 9)
  })

  function directedSpanCounts(
    triangles: readonly (readonly [number, number, number])[],
  ): Map<string, number> {
    const counts = new Map<string, number>()
    for (const [a, b, c] of triangles) {
      for (const span of [`${a}->${b}`, `${b}->${c}`, `${c}->${a}`]) {
        counts.set(span, (counts.get(span) ?? 0) + 1)
      }
    }
    return counts
  }

  function expectLoopCoveredExactlyOnce(
    cornerCount: number,
    triangles: readonly (readonly [number, number, number])[],
  ): void {
    const counts = directedSpanCounts(triangles)
    for (let index = 0; index < cornerCount; index += 1) {
      const next = (index + 1) % cornerCount
      expect(counts.get(`${index}->${next}`)).toBe(1)
    }
  }

  /** 16-segment cylinder with ring indices 14,15,0,1,2 flattened to z=0.304. */
  function flattenedCylinderMesh() {
    const mesh = createCylinderMesh({ idPrefix: 'flat-cyl', segments: 16 })
    const flattened = new Set([14, 15, 0, 1, 2])
    return {
      ...mesh,
      vertices: mesh.vertices.map((vertex) => {
        const ringIndex = Number(vertex.id.split('-').at(-1))
        return flattened.has(ringIndex)
          ? { ...vertex, position: { ...vertex.position, z: 0.304 } }
          : vertex
      }),
    }
  }

  function capCorners(faceId: string): Vec3[] {
    const mesh = flattenedCylinderMesh()
    const face = mesh.faces.find((candidate) => candidate.id === faceId)!
    return face.vertexIds.map(
      (vertexId) => mesh.vertices.find((vertex) => vertex.id === vertexId)!.position,
    )
  }

  it('repairs a wraparound run together with a separate disjoint run', () => {
    // Bottom run [5,0,1] wraps the seam; right run [1,2,3] is disjoint.
    const base: Vec3[] = [
      { x: 0.5, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 0.5, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: 0 },
    ]
    for (const winding of [base, [...base].reverse()]) {
      for (let rotation = 0; rotation < winding.length; rotation += 1) {
        const corners = winding.map(
          (_, index) => winding[(index + rotation) % winding.length],
        )
        const triangles = triangulateFace(corners, normal)
        expectLoopCoveredExactlyOnce(corners.length, triangles)
        for (const [a, b, c] of triangles) {
          expect(
            totalProjectedArea(
              [corners[a], corners[b], corners[c]],
              [[0, 1, 2]],
            ),
          ).toBeGreaterThan(0)
        }
        expect(totalProjectedArea(corners, triangles)).toBeCloseTo(1, 9)
      }
    }
  })

  it('terminates on degenerate all-collinear and coincident loops', () => {
    const collinear: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 3, y: 0, z: 0 },
    ]
    const collinearTriangles = triangulateFace(collinear, normal)
    expect(Array.isArray(collinearTriangles)).toBe(true)
    expect(totalProjectedArea(collinear, collinearTriangles)).toBe(0)

    const coincident: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
    ]
    const coincidentTriangles = triangulateFace(coincident, normal)
    expect(Array.isArray(coincidentTriangles)).toBe(true)
    expect(totalProjectedArea(coincident, coincidentTriangles)).toBe(0)
  })

  it('triangulates flattened cylinder cap in all 32 loop orderings', () => {
    const base = capCorners('flat-cyl-face-top-cap')
    for (const winding of [base, [...base].reverse()]) {
      for (let rotation = 0; rotation < 16; rotation += 1) {
        const corners = winding.map(
          (_, index) => winding[(index + rotation) % 16],
        )
        const capNormal = faceNormal(corners)!
        expect(capNormal).not.toBeNull()
        const triangles = triangulateFace(corners, capNormal)
        expect(triangles).toHaveLength(14)

        const project = faceProjection(capNormal)
        const points = corners.map(project)
        let signedArea = 0
        for (let index = 0; index < points.length; index += 1) {
          const a = points[index]
          const b = points[(index + 1) % points.length]
          signedArea += a.x * b.y - b.x * a.y
        }
        expect(signedArea).not.toBe(0)
        const sign = Math.sign(signedArea)
        let area = 0
        for (const [a, b, c] of triangles) {
          const turnValue = turn(points[a], points[b], points[c])
          expect(sign * turnValue).toBeGreaterThan(0)
          area += Math.abs(turnValue) / 2
        }
        expect(area).toBeCloseTo(Math.abs(signedArea) / 2, 9)
        expectLoopCoveredExactlyOnce(16, triangles)
      }
    }
  })

  it('derives both flattened caps and preserves them through archive round-trip', () => {
    const mesh = flattenedCylinderMesh()
    const part = createPart({
      id: 'flat-cyl',
      name: 'Flattened cylinder',
      mesh,
    })
    const start = createProject({
      id: 'project-flat-cyl',
      name: 'Flattened cylinder',
      parts: [part],
    })
    const document = allocateUv(start, 'flat-cyl', [
      'flat-cyl-face-top-cap',
      'flat-cyl-face-bottom-cap',
    ]).document

    const expectCaps = (candidate: ProjectDocument): void => {
      const derived = derivePartGeometry(partOf(candidate, 'flat-cyl'))
      for (const faceId of [
        'flat-cyl-face-top-cap',
        'flat-cyl-face-bottom-cap',
      ]) {
        const face = faceOf(candidate, 'flat-cyl', faceId)
        const capTriangles = derived.triangles.filter(
          (triangle) => triangle.faceId === faceId,
        )
        expect(capTriangles).toHaveLength(14)
        const counts = directedSpanCounts(
          capTriangles.map(
            (triangle) => triangle.cornerIndices as [number, number, number],
          ),
        )
        for (let index = 0; index < face.vertexIds.length; index += 1) {
          const next = (index + 1) % face.vertexIds.length
          expect(counts.get(`${index}->${next}`)).toBe(1)
        }
        // Winding matches the parent face normal; UVs ride along per corner.
        const capNormal = faceNormal(
          face.vertexIds.map(
            (vertexId) =>
              partOf(candidate, 'flat-cyl').mesh.vertices.find(
                (vertex) => vertex.id === vertexId,
              )!.position,
          ),
        )!
        for (const triangle of capTriangles) {
          const [a, b, c] = triangle.positions
          const crossX = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y)
          const crossY = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z)
          const crossZ = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
          expect(
            crossX * capNormal.x + crossY * capNormal.y + crossZ * capNormal.z,
          ).toBeGreaterThan(0)
          expect(triangle.imageUvs).not.toBeNull()
        }
      }
    }

    expectCaps(document)
    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded.parts[0].mesh.vertices).toEqual(document.parts[0].mesh.vertices)
    expect(decoded.parts[0].mesh.faces).toEqual(document.parts[0].mesh.faces)
    for (const vertex of decoded.parts[0].mesh.vertices) {
      const ringIndex = Number(vertex.id.split('-').at(-1))
      if ([14, 15, 0, 1, 2].includes(ringIndex)) {
        expect(vertex.position.z).toBe(0.304)
      }
    }
    expectCaps(decoded)
  })
})

describe('cutFace session, archive and export', () => {
  it('commits as one undoable step and redoes', () => {
    const before = paintedSignDocument()
    const session = new EditorSession(before)
    expect(session.apply(cutFaceEdit('sign', 'sign-face-top', 0, 0.5))).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(2)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.redo()).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(2)
    expect(faceOf(session.document, 'sign', 'sign-face-top').twoSided).toBe(true)
  })

  it('round-trips through the archive with two-sided descendants intact', () => {
    const cut = cutFace(paintedSignDocument(), 'sign', 'sign-face-top', 0, 0.5).document
    const decoded = decodeProjectArchive(encodeProjectArchive(cut))
    expect(decoded).toEqual(cut)
    for (const face of decoded.parts[0].mesh.faces) {
      expect(face.twoSided).toBe(true)
    }
    expect(isEffectivelyTwoSided(faceOf(decoded, 'sign', 'sign-face-top'), decoded.parts[0].mesh)).toBe(true)
  })

  it('exports the cut sign double-sided and the cut box front-sided', async () => {
    ;(globalThis as { FileReader?: unknown }).FileReader = TestFileReader
    // A solid sign keeps this GLB assertion on the canvas-free export path;
    // the painted binding shares the same derived material key.
    const solidSign = createProject({
      id: 'project-solid-sign',
      name: 'Solid sign',
      parts: [
        createPart({
          id: 'sign',
          name: 'Sign',
          mesh: createPlaneMesh({ idPrefix: 'sign' }),
        }),
      ],
    })
    const signCut = cutFace(solidSign, 'sign', 'sign-face-top', 0, 0.5).document
    const signJson = glbJson(await exportProjectGlb(signCut))
    const signMaterials = signJson.materials as Record<string, any>[]
    expect(
      signMaterials.some(
        (material) =>
          material.doubleSided === true && String(material.name).includes(':two-sided'),
      ),
    ).toBe(true)
    const signNode = (signJson.nodes as Record<string, any>[]).find(
      (candidate) => candidate.name === 'Sign',
    )
    const signPrimitives = signJson.meshes[signNode!.mesh].primitives as Record<string, any>[]
    for (const primitive of signPrimitives) {
      expect(signMaterials[primitive.material].doubleSided).toBe(true)
    }

    const boxCut = cutFace(boxDocument(), 'box', 'box-face-front', 0, 0.5).document
    const boxJson = glbJson(await exportProjectGlb(boxCut))
    const boxMaterials = (boxJson.materials ?? []) as Record<string, any>[]
    expect(boxMaterials.every((material) => material.doubleSided !== true)).toBe(true)
  })

  it('keeps fill, pack, duplicate and make-paintable working on cut meshes', () => {
    // Make Paintable allocates independent regions for solid children.
    const solidCut = cutFace(boxDocument(), 'box', 'box-face-front', 0, 0.5)
    const paintable = makeFacesPaintable(solidCut.document, 'box', [
      'box-face-front',
      solidCut.newFaceId,
    ])
    expect(paintable.ok).toBe(true)
    expect(paintable.allocations).toHaveLength(2)
    expect(faceOf(paintable.document, 'box', solidCut.newFaceId).textureId).not.toBeNull()

    // Pack remaps both children of a painted cut box.
    const packed = packTextureSheet(solidCut.document, ['box'])
    const paintedCut = cutFace(paintedBoxDocument(), 'box', 'box-face-front', 0, 0.5)
    const packedPainted = packTextureSheet(paintedCut.document, ['box'])
    expect(packed.ok).toBe(true)
    expect(packedPainted.ok).toBe(true)
    if (packedPainted.ok) {
      const packedFaceIds = packedPainted.report.regions.flatMap((region) => region.faceIds)
      expect(packedFaceIds).toContain('box-face-front')
      expect(packedFaceIds).toContain(paintedCut.newFaceId)
      expect(faceOf(packedPainted.document, 'box', paintedCut.newFaceId).vertexIds).toEqual(
        faceOf(paintedCut.document, 'box', paintedCut.newFaceId).vertexIds,
      )
    }

    // Duplicate preserves explicit two-sided descendants and paint values.
    const signCut = cutFace(paintedSignDocument(), 'sign', 'sign-face-top', 0, 0.5).document
    const copy = duplicatePart(signCut, 'sign')
    const copied = partOf(copy.document, copy.partId)
    expect(copied.mesh.faces).toHaveLength(2)
    for (const face of copied.mesh.faces) {
      expect(face.twoSided).toBe(true)
    }
    // Atlas copies land in fresh regions carrying the same paint.
    for (const sourceFaceId of ['sign-face-top', 'sign-face-top-cut-face']) {
      const copiedFaceId = copy.faceIdBySourceId.get(sourceFaceId)!
      expect(sampleFaceCentroid(copy.document, copiedFaceId)).toEqual([...GREEN])
    }
  })
})
