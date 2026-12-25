import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../document'
import { allocateUv } from '../../paint/allocateUv'
import { fillFaceInDocument } from '../../paint/fillFace'
import { createBoxMesh, createCylinderMesh, createPlaneMesh } from '../primitives'
import { faceNormal } from '../faceGeometry'
import { buildMeshAdjacency } from '../meshAdjacency'
import { createPartViewState } from '../editability'
import { EditorSession } from '../session'
import { decodeProjectArchive, encodeProjectArchive } from '../../storage/projectArchive'
import {
  SupportedApertureError,
  applySupportedAperture,
  planSupportedAperture,
  probeSupportedAperture,
  raycastApertureSightline,
  runSupportedApertureAction,
  supportedApertureEdit,
  type SupportedApertureErrorCode,
} from './supportedApertures'

function partOf(document: ProjectDocument, partId: string): PartRecord {
  return document.parts.find((part) => part.id === partId)!
}

function faceOf(document: ProjectDocument, partId: string, faceId: string): Face {
  return partOf(document, partId).mesh.faces.find((face) => face.id === faceId)!
}

function positionsOf(part: PartRecord): Map<string, Vec3> {
  return new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
}

function cornersOf(document: ProjectDocument, partId: string, faceId: string): Vec3[] {
  const part = partOf(document, partId)
  const positions = positionsOf(part)
  return faceOf(document, partId, faceId).vertexIds.map((id) => positions.get(id)!)
}

function boxDocument(): ProjectDocument {
  return createProject({
    id: 'project-aperture-box',
    name: 'Aperture box',
    parts: [createPart({ id: 'box', name: 'Box', mesh: createBoxMesh({ idPrefix: 'box' }) })],
  })
}

function panelDocument(): ProjectDocument {
  return createProject({
    id: 'project-aperture-panel',
    name: 'Aperture panel',
    parts: [createPart({ id: 'sign', name: 'Sign', mesh: createPlaneMesh({ idPrefix: 'sign' }) })],
  })
}

const GREEN = [40, 180, 80, 255] as const

function paintedBoxDocument(): ProjectDocument {
  const start = boxDocument()
  const allocated = allocateUv(start, 'box', ['box-face-front', 'box-face-back']).document
  let document = fillFaceInDocument(allocated, 'box-face-front', [...GREEN])
  document = fillFaceInDocument(document, 'box-face-back', [30, 60, 220, 255])
  return document
}

/** Texel at the centroid of a mapped face's UV polygon. */
function sampleCentroid(document: ProjectDocument, partId: string, faceId: string): readonly number[] {
  const face = faceOf(document, partId, faceId)
  expect(face.textureId).not.toBeNull()
  expect(face.uvs).not.toBeNull()
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)!
  const uvs = face.uvs!
  const cu = uvs.reduce((sum, uv) => sum + uv.u, 0) / uvs.length
  const cv = uvs.reduce((sum, uv) => sum + uv.v, 0) / uvs.length
  const x = Math.min(texture.width - 1, Math.max(0, Math.floor(cu * texture.width)))
  const y = Math.min(texture.height - 1, Math.max(0, Math.floor(cv * texture.height)))
  const offset = (y * texture.width + x) * 4
  return [texture.pixels[offset], texture.pixels[offset + 1], texture.pixels[offset + 2], texture.pixels[offset + 3]]
}

const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z

function codeOf(run: () => unknown): SupportedApertureErrorCode {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(SupportedApertureError)
    return (error as SupportedApertureError).code
  }
  throw new Error('expected SupportedApertureError')
}

/** Independent manifold check: every edge walked twice oppositely, or once (panel boundary). */
function expectManifold(document: ProjectDocument, partId: string, closed: boolean): void {
  const adjacency = buildMeshAdjacency(partOf(document, partId).mesh)
  for (const edge of adjacency.edges) {
    if (closed) {
      expect(edge.occurrences, `edge ${edge.vertexIds.join('-')}`).toHaveLength(2)
    } else {
      expect(edge.occurrences.length, `edge ${edge.vertexIds.join('-')}`).toBeGreaterThanOrEqual(1)
      expect(edge.occurrences.length).toBeLessThanOrEqual(2)
    }
    if (edge.occurrences.length === 2) {
      const [a, b] = edge.occurrences
      expect(a!.faceId).not.toBe(b!.faceId)
      expect(a!.fromVertexId).toBe(b!.toVertexId)
      expect(a!.toVertexId).toBe(b!.fromVertexId)
    }
  }
}

const recessSpec = {
  partId: 'box',
  faceId: 'box-face-front',
  mode: 'recess' as const,
  margin: 0.15,
  depth: 0.3,
  bevelWidth: 0.05,
  bevelSegments: 2 as const,
}

describe('supported recess (recessed instrument)', () => {
  it('cuts a beveled recess preserving the floor id, neighbours and outer ring', () => {
    const start = boxDocument()
    const before = partOf(start, 'box')
    const result = applySupportedAperture(start, recessSpec)
    assertValidProjectDocument(result.document)

    const part = partOf(result.document, 'box')
    // Neighbouring faces are untouched objects; outer ring vertices retained.
    for (const faceId of ['box-face-bottom', 'box-face-top', 'box-face-back', 'box-face-right', 'box-face-left']) {
      expect(faceOf(result.document, 'box', faceId)).toBe(faceOf(start, 'box', faceId))
    }
    for (const vertexId of faceOf(start, 'box', 'box-face-front').vertexIds) {
      expect(positionsOf(part).get(vertexId)).toEqual(positionsOf(before).get(vertexId))
    }

    const plan = result.plan
    expect(plan.mode).toBe('recess')
    expect(plan.floorFaceId).toBe('box-face-front')
    expect(plan.frameFaceIds).toHaveLength(4)
    expect(plan.bevelFaceIds).toHaveLength(8) // 2 segments x 4 edges
    expect(plan.wallFaceIds).toHaveLength(4)
    expect(plan.remainingClearance).toBeCloseTo(0.7, 9)
    expect(plan.sightline.clear).toBe(true)

    // Floor sits at depth behind the front plane (z: 0.5 -> 0.2), inset by margin.
    const floorCorners = cornersOf(result.document, 'box', 'box-face-front')
    for (const corner of floorCorners) {
      expect(corner.z).toBeCloseTo(0.2, 9)
      expect(Math.abs(corner.x)).toBeCloseTo(0.35, 9)
      expect(Math.abs(corner.y)).toBeCloseTo(0.35, 9)
    }
    // Floor winding faces the front (+Z); frame faces too; walls face the axis.
    const frontNormal = faceNormal(cornersOf(start, 'box', 'box-face-front'))!
    expect(dot(faceNormal(floorCorners)!, frontNormal)).toBeCloseTo(1, 9)
    for (const faceId of plan.frameFaceIds) {
      expect(dot(faceNormal(cornersOf(result.document, 'box', faceId))!, frontNormal)).toBeGreaterThan(0.9)
    }
    for (const faceId of plan.wallFaceIds) {
      const corners = cornersOf(result.document, 'box', faceId)
      const normal = faceNormal(corners)!
      const mid = corners.reduce<Vec3>(
        (sum, c) => ({ x: sum.x + c.x / 4, y: sum.y + c.y / 4, z: sum.z + c.z / 4 }),
        { x: 0, y: 0, z: 0 },
      )
      expect(dot(normal, { x: -mid.x, y: -mid.y, z: 0 })).toBeGreaterThan(0)
    }
    // Multi-segment bevel strips are smooth-shaded; allocation covers bevel+walls.
    for (const faceId of plan.bevelFaceIds) {
      expect(faceOf(result.document, 'box', faceId).smoothShading).toBe(true)
    }
    expect(result.allocations.map((a) => a.faceId).sort()).toEqual([...plan.allocatedFaceIds].sort())
    expectManifold(result.document, 'box', true)

    // Centre sightline reaches the floor exactly at the declared depth.
    const hit = raycastApertureSightline(result.document, 'box', { x: 0, y: 0, z: 0.5 }, { x: 0, y: 0, z: -1 }, 2)
    expect(hit?.faceId).toBe('box-face-front')
    expect(hit?.distance).toBeCloseTo(0.3, 9)
  })

  it('cuts a recess into a faceted cylinder cap patch', () => {
    const start = createProject({
      id: 'project-aperture-cylinder',
      name: 'Aperture cylinder',
      parts: [createPart({ id: 'cyl', name: 'Cyl', mesh: createCylinderMesh({ idPrefix: 'cyl' }) })],
    })
    const result = applySupportedAperture(start, {
      partId: 'cyl',
      faceId: 'cyl-face-top-cap',
      mode: 'recess',
      margin: 0.12,
      depth: 0.25,
      bevelWidth: 0.03,
      bevelSegments: 1,
    })
    assertValidProjectDocument(result.document)
    expect(result.plan.frameFaceIds.length).toBeGreaterThan(3)
    const floor = cornersOf(result.document, 'cyl', 'cyl-face-top-cap')
    for (const corner of floor) expect(corner.y).toBeCloseTo(0.25, 9)
    expectManifold(result.document, 'cyl', true)
    const hit = raycastApertureSightline(result.document, 'cyl', { x: 0, y: 0.5, z: 0 }, { x: 0, y: -1, z: 0 }, 2)
    expect(hit?.faceId).toBe('cyl-face-top-cap')
    expect(hit?.distance).toBeCloseTo(0.25, 9)
  })

  it('cuts a sharp-lipped recess with no bevel', () => {
    const result = applySupportedAperture(boxDocument(), { ...recessSpec, bevelWidth: 0, bevelSegments: undefined })
    expect(result.plan.bevelFaceIds).toHaveLength(0)
    expect(result.plan.wallFaceIds).toHaveLength(4)
    expectManifold(result.document, 'box', true)
  })
})

describe('supported passage (open passage)', () => {
  it('cuts a matched-loop through opening with no cap and a clear rear sightline', () => {
    const start = boxDocument()
    const result = applySupportedAperture(start, {
      partId: 'box',
      faceId: 'box-face-front',
      mode: 'passage',
      oppositeFaceId: 'box-face-back',
      margin: 0.18,
      bevelWidth: 0.05,
      bevelSegments: 1,
    })
    assertValidProjectDocument(result.document)
    const plan = result.plan
    expect(plan.passageLength).toBeCloseTo(1, 9)
    expect(plan.floorFaceId).toBeNull()
    expect(plan.frameFaceIds).toHaveLength(4)
    expect(plan.bevelFaceIds).toHaveLength(4)
    expect(plan.tunnelFaceIds).toHaveLength(4)
    expect(plan.rearFrameFaceIds).toHaveLength(4)
    expect(plan.rearBevelFaceIds).toHaveLength(4)

    // No cap: no face loop equals the lip ring, and the centre sightline
    // passes through the whole box in both directions.
    const lipKey = [...plan.lipVertexIds].sort().join(',')
    const part = partOf(result.document, 'box')
    for (const face of part.mesh.faces) {
      expect([...face.vertexIds].sort().join(',')).not.toBe(lipKey)
    }
    expect(raycastApertureSightline(result.document, 'box', { x: 0, y: 0, z: 0.5 }, { x: 0, y: 0, z: -1 }, 2)).toBeNull()
    expect(raycastApertureSightline(result.document, 'box', { x: 0, y: 0, z: -0.5 }, { x: 0, y: 0, z: 1 }, 2)).toBeNull()
    expectManifold(result.document, 'box', true)

    // Tunnel walls face the axis.
    for (const faceId of plan.tunnelFaceIds) {
      const corners = cornersOf(result.document, 'box', faceId)
      const normal = faceNormal(corners)!
      const mid = corners.reduce<Vec3>(
        (sum, c) => ({ x: sum.x + c.x / 4, y: sum.y + c.y / 4, z: sum.z + c.z / 4 }),
        { x: 0, y: 0, z: 0 },
      )
      expect(dot(normal, { x: -mid.x, y: -mid.y, z: 0 })).toBeGreaterThan(0)
    }
    // Side neighbours untouched.
    for (const faceId of ['box-face-bottom', 'box-face-top', 'box-face-right', 'box-face-left']) {
      expect(faceOf(result.document, 'box', faceId)).toBe(faceOf(start, 'box', faceId))
    }
  })

  it('cuts a panel passage at the declared thickness with a synthesized rear loop', () => {
    const result = applySupportedAperture(panelDocument(), {
      partId: 'sign',
      faceId: 'sign-face-top',
      mode: 'passage',
      thickness: 0.18,
      margin: 0.12,
      bevelWidth: 0.04,
      bevelSegments: 2,
    })
    assertValidProjectDocument(result.document)
    const plan = result.plan
    expect(plan.componentKind).toBe('panel')
    expect(plan.passageLength).toBeCloseTo(0.18, 9)
    expect(plan.tunnelFaceIds).toHaveLength(4)
    expect(plan.rearFrameFaceIds).toHaveLength(4)
    // Rear outer ring sits one thickness behind the panel plane (y=0).
    const rearOuter = plan.newVertexIds.filter((id) => id.includes('rear-outer'))
    expect(rearOuter).toHaveLength(4)
    const positions = positionsOf(partOf(result.document, 'sign'))
    for (const id of rearOuter) expect(positions.get(id)!.y).toBeCloseTo(-0.18, 9)
    // Clear sightline through the panel.
    expect(raycastApertureSightline(result.document, 'sign', { x: 0, y: 0.5, z: 0 }, { x: 0, y: -1, z: 0 }, 2)).toBeNull()
    expectManifold(result.document, 'sign', false)
  })

  it('cuts a panel recess as a tray behind the panel plane', () => {
    const result = applySupportedAperture(panelDocument(), {
      partId: 'sign',
      faceId: 'sign-face-top',
      mode: 'recess',
      margin: 0.12,
      depth: 0.2,
    })
    assertValidProjectDocument(result.document)
    const floor = cornersOf(result.document, 'sign', 'sign-face-top')
    for (const corner of floor) expect(corner.y).toBeCloseTo(-0.2, 9)
    expect(faceOf(result.document, 'sign', 'sign-face-top').twoSided).toBe(true)
    expectManifold(result.document, 'sign', false)
  })
})

describe('single-patch inset mode', () => {
  it('delegates to the paint-preserving inset kernel', () => {
    const start = paintedBoxDocument()
    const result = applySupportedAperture(start, { partId: 'box', faceId: 'box-face-front', mode: 'inset' })
    assertValidProjectDocument(result.document)
    expect(result.plan.mode).toBe('inset')
    expect(result.plan.componentKind).toBe('inset')
    expect(result.plan.allocatedFaceIds).toEqual([])
    expect(result.allocations).toEqual([])
    expect(result.plan.frameFaceIds).toHaveLength(4)
    const center = faceOf(result.document, 'box', 'box-face-front')
    expect(center.textureId).toBe(faceOf(start, 'box', 'box-face-front').textureId)
    expect(sampleCentroid(result.document, 'box', 'box-face-front')).toEqual([...GREEN])
    expect(result.transaction.undoSteps).toBe(1)
  })
})

describe('paint ownership and single undo', () => {
  it('preserves painted floor/frame ownership, allocates strips, and undoes in one step', () => {
    const start = paintedBoxDocument()
    const session = new EditorSession(start)
    const frontBefore = faceOf(start, 'box', 'box-face-front')

    const applied = session.apply(supportedApertureEdit(recessSpec))
    expect(applied).toBe(true)
    expect(session.undoDepth).toBe(1)
    const after = session.document

    const floor = faceOf(after, 'box', 'box-face-front')
    expect(floor.textureId).toBe(frontBefore.textureId)
    expect(floor.slot).toBe(frontBefore.slot)
    expect(sampleCentroid(after, 'box', 'box-face-front')).toEqual([...GREEN])
    // Frame strips keep the source slot with cropped affine UVs.
    const probe = probeSupportedAperture(start, recessSpec)
    expect(probe.ok).toBe(true)
    if (probe.ok) {
      for (const faceId of probe.plan.frameFaceIds) {
        const frame = faceOf(after, 'box', faceId)
        expect(frame.textureId).toBe(frontBefore.textureId)
        expect(frame.slot).toBe(frontBefore.slot)
      }
      // Bevel/wall strips received fresh allocations filled with base colour.
      for (const faceId of probe.plan.allocatedFaceIds) {
        const strip = faceOf(after, 'box', faceId)
        expect(strip.textureId).not.toBeNull()
        expect(sampleCentroid(after, 'box', faceId)).toEqual([...strip.baseColor])
      }
    }

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(after)
  })

  it('round-trips through the project archive', () => {
    const result = applySupportedAperture(boxDocument(), recessSpec)
    const decoded = decodeProjectArchive(encodeProjectArchive(result.document))
    expect(decoded.parts[0].mesh.faces.some((face) => face.id === 'box-face-front')).toBe(true)
    expect(decoded.parts[0].mesh.faces.length).toBe(partOf(result.document, 'box').mesh.faces.length)
    expectManifold(decoded, 'box', true)
  })

  it('runs through the session action as one undo step and refuses stale revisions', () => {
    const session = new EditorSession(boxDocument())
    const action = runSupportedApertureAction({ session, spec: recessSpec, expectedRevision: session.revision })
    expect(action.applied).toBe(true)
    expect(session.undoDepth).toBe(1)
    const stale = runSupportedApertureAction({ session, spec: recessSpec, expectedRevision: 99 })
    expect(stale.applied).toBe(false)
    expect(stale.code).toBe('stale-revision')
    expect(session.undoDepth).toBe(1)
    expect(session.undo()).toBe(true)
  })
})

describe('rejections before mutation', () => {
  it('rejects locked and hidden parts with named codes', () => {
    const start = boxDocument()
    const before = JSON.stringify(start)
    expect(codeOf(() => applySupportedAperture(start, recessSpec, { viewState: createPartViewState({ lockedPartIds: ['box'] }) }))).toBe('locked-part')
    expect(codeOf(() => applySupportedAperture(start, recessSpec, { viewState: createPartViewState({ hiddenPartIds: ['box'] }) }))).toBe('hidden-part')
    const session = new EditorSession(start)
    const action = runSupportedApertureAction({
      session,
      spec: recessSpec,
      viewState: createPartViewState({ lockedPartIds: ['box'] }),
    })
    expect(action.applied).toBe(false)
    expect(action.code).toBe('locked-part')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(JSON.stringify(start)).toBe(before)
  })

  it('rejects a margin that crosses the patch boundary seam', () => {
    const start = boxDocument()
    expect(codeOf(() => applySupportedAperture(start, { ...recessSpec, margin: 0.5 }))).toBe('crossing-seam')
    const probe = probeSupportedAperture(start, { ...recessSpec, margin: 0.6 })
    expect(probe.ok).toBe(false)
    if (!probe.ok) expect(probe.code).toBe('crossing-seam')
  })

  it('rejects unsafe bevel widths before mutation', () => {
    const start = boxDocument()
    expect(codeOf(() => applySupportedAperture(start, { ...recessSpec, bevelWidth: 0.15 }))).toBe('unsafe-bevel-width')
    expect(codeOf(() => applySupportedAperture(start, { ...recessSpec, bevelWidth: 0.3 }))).toBe('unsafe-bevel-width')
    expect(codeOf(() => applySupportedAperture(start, { ...recessSpec, bevelWidth: -0.1 }))).toBe('invalid-bevel-width')
    const session = new EditorSession(start)
    expect(() => session.apply(supportedApertureEdit({ ...recessSpec, bevelWidth: 0.2 }))).toThrow(/bevelWidth/)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects excessive recess depth as insufficient clearance', () => {
    expect(codeOf(() => applySupportedAperture(boxDocument(), { ...recessSpec, depth: 1.2 }))).toBe('insufficient-clearance')
    expect(codeOf(() => applySupportedAperture(boxDocument(), { ...recessSpec, depth: 1 }))).toBe('insufficient-clearance')
  })

  it('rejects passage spec and loop mismatches with named codes', () => {
    const start = boxDocument()
    expect(codeOf(() => applySupportedAperture(start, { partId: 'box', faceId: 'box-face-front', mode: 'passage', margin: 0.15 }))).toBe('missing-opposite-face')
    expect(codeOf(() => applySupportedAperture(start, {
      partId: 'box', faceId: 'box-face-front', mode: 'passage', oppositeFaceId: 'box-face-top', margin: 0.15,
    }))).toBe('opposite-not-parallel')
    expect(codeOf(() => applySupportedAperture(start, {
      partId: 'box', faceId: 'box-face-front', mode: 'passage', oppositeFaceId: 'box-face-back', thickness: 0.2, margin: 0.15,
    }))).toBe('invalid-spec')
    expect(codeOf(() => applySupportedAperture(panelDocument(), {
      partId: 'sign', faceId: 'sign-face-top', mode: 'passage', margin: 0.15,
    }))).toBe('unsupported-passage-support')
  })

  it('rejects a passage whose sightline is blocked inside the part', () => {
    const start = boxDocument()
    const part = partOf(start, 'box')
    const blocked: ProjectDocument = {
      ...start,
      parts: [{
        ...part,
        mesh: {
          vertices: [
            ...part.mesh.vertices,
            { id: 'box-vertex-mid-0', position: { x: -0.4, y: -0.4, z: 0 } },
            { id: 'box-vertex-mid-1', position: { x: 0.4, y: -0.4, z: 0 } },
            { id: 'box-vertex-mid-2', position: { x: 0.4, y: 0.4, z: 0 } },
            { id: 'box-vertex-mid-3', position: { x: -0.4, y: 0.4, z: 0 } },
          ],
          faces: [
            ...part.mesh.faces,
            {
              id: 'box-face-partition',
              vertexIds: ['box-vertex-mid-0', 'box-vertex-mid-1', 'box-vertex-mid-2', 'box-vertex-mid-3'],
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      }],
    }
    expect(codeOf(() => applySupportedAperture(blocked, {
      partId: 'box', faceId: 'box-face-front', mode: 'passage', oppositeFaceId: 'box-face-back', margin: 0.18,
    }))).toBe('sightline-blocked')
  })

  it('rejects UV seam crossings and non-affine paint before mutation', () => {
    const start = paintedBoxDocument()
    const part = partOf(start, 'box')
    const tamper = (mutate: (face: Face) => Face): ProjectDocument => ({
      ...start,
      parts: [{
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => (face.id === 'box-face-front' ? mutate(face) : face)),
        },
      }],
    })
    const seamCrossed = tamper((face) => {
      if (face.textureId === null || face.uvs === null) throw new Error('expected mapped face')
      const uvs = face.uvs.map((uv, index) => (index === 1 ? { u: uv.u + 0.5, v: uv.v } : uv))
      return { ...face, uvs }
    })
    expect(codeOf(() => applySupportedAperture(seamCrossed, recessSpec))).toBe('crossing-seam')

    const nonAffine = tamper((face) => {
      if (face.textureId === null || face.uvs === null) throw new Error('expected mapped face')
      const cu = face.uvs.reduce((sum, uv) => sum + uv.u, 0) / face.uvs.length
      const cv = face.uvs.reduce((sum, uv) => sum + uv.v, 0) / face.uvs.length
      const uvs = face.uvs.map((uv, index) => (index === 1 ? { u: uv.u + (cu - uv.u) * 0.3, v: uv.v + (cv - uv.v) * 0.3 } : uv))
      return { ...face, uvs }
    })
    expect(codeOf(() => applySupportedAperture(nonAffine, recessSpec))).toBe('non-affine-uv')
  })

  it('rejects nonplanar and concave patches and unsupported components', () => {
    const quad = (id: string, corners: readonly Vec3[]): ProjectDocument => createProject({
      id: `project-${id}`,
      name: id,
      parts: [createPart({
        id,
        name: id,
        mesh: {
          vertices: corners.map((position, index) => ({ id: `${id}-vertex-${index}`, position })),
          faces: [{
            id: `${id}-face`,
            vertexIds: corners.map((_, index) => `${id}-vertex-${index}`),
            baseColor: [200, 200, 200, 255],
            textureId: null,
            slot: null,
            uvs: null,
          }],
        },
      })],
    })
    const nonplanar = quad('nonplanar', [
      { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0.1 },
    ])
    expect(codeOf(() => applySupportedAperture(nonplanar, {
      partId: 'nonplanar', faceId: 'nonplanar-face', mode: 'recess', margin: 0.1, depth: 0.2,
    }))).toBe('nonplanar-face')

    const concave = quad('concave', [
      { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 2, z: 0 }, { x: 1, y: 0.5, z: 0 },
    ])
    expect(codeOf(() => applySupportedAperture(concave, {
      partId: 'concave', faceId: 'concave-face', mode: 'recess', margin: 0.1, depth: 0.2,
    }))).toBe('concave-face')

    // Two-face open component that is neither closed nor a single panel.
    const open = createProject({
      id: 'project-open',
      name: 'open',
      parts: [createPart({
        id: 'open',
        name: 'open',
        mesh: {
          vertices: [
            { id: 'o0', position: { x: 0, y: 0, z: 0 } },
            { id: 'o1', position: { x: 1, y: 0, z: 0 } },
            { id: 'o2', position: { x: 1, y: 1, z: 0 } },
            { id: 'o3', position: { x: 0, y: 1, z: 0 } },
            { id: 'o4', position: { x: 2, y: 0, z: 0 } },
            { id: 'o5', position: { x: 2, y: 1, z: 0 } },
          ],
          faces: [
            { id: 'open-a', vertexIds: ['o0', 'o1', 'o2', 'o3'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null },
            { id: 'open-b', vertexIds: ['o1', 'o4', 'o5', 'o2'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null },
          ],
        },
      })],
    })
    expect(codeOf(() => applySupportedAperture(open, {
      partId: 'open', faceId: 'open-a', mode: 'recess', margin: 0.1, depth: 0.2,
    }))).toBe('unsupported-patch')
  })

  it('rejects unknown parts/faces and conflicting inset fields', () => {
    expect(codeOf(() => applySupportedAperture(boxDocument(), { ...recessSpec, partId: 'nope' }))).toBe('unknown-part')
    expect(codeOf(() => applySupportedAperture(boxDocument(), { ...recessSpec, faceId: 'nope' }))).toBe('unknown-face')
    expect(codeOf(() => applySupportedAperture(boxDocument(), {
      partId: 'box', faceId: 'box-face-front', mode: 'inset', margin: 0.2,
    }))).toBe('invalid-spec')
    expect(codeOf(() => applySupportedAperture(boxDocument(), { ...recessSpec, bevelSegments: 4 as never }))).toBe('invalid-bevel-segments')
  })

  it('probe and plan agree and never mutate', () => {
    const start = boxDocument()
    const before = JSON.stringify(start)
    const plan = planSupportedAperture(start, recessSpec)
    expect(plan.floorFaceId).toBe('box-face-front')
    const probe = probeSupportedAperture(start, recessSpec)
    expect(probe.ok).toBe(true)
    if (probe.ok) expect(probe.plan.derivedFaceIds).toEqual(plan.derivedFaceIds)
    expect(JSON.stringify(start)).toBe(before)
  })
})
