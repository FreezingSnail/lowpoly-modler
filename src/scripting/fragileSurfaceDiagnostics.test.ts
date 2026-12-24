import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { faceNormal } from '../editor/faceGeometry'
import { resolveShotCameraPose } from '../export/shotResolution'
import {
  FragileSurfaceDiagnosticsError,
  measureFragileSurfaceDiagnostics,
  type FragileSurfaceCameraInput,
  type FragileSurfaceDiagnosticsRequest,
} from './fragileSurfaceDiagnostics'

const REV = 7
const identity = { x: 0, y: 0, z: 0, w: 1 }
const unit = { x: 1, y: 1, z: 1 }

function tr(x: number, y: number, z: number, scale: Vec3 = unit): Transform {
  return { position: { x, y, z }, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 } }
}

interface QuadSpec {
  faceId: string
  corners: readonly Vec3[]
  uvs?: Array<{ u: number; v: number }>
  textureId?: string | null
  slot?: number | null
  baseColor?: readonly [number, number, number, number]
  emissive?: [number, number, number]
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND'
  materialId?: string
  twoSided?: true
}

function quadPart(
  id: string,
  quads: readonly QuadSpec[],
  transform: Transform = tr(0, 0, 0),
  parentGroupId: string | null = null,
): PartRecord {
  const vertices: Array<{ id: string; position: Vec3 }> = []
  const seen = new Map<string, string>()
  const faces: Face[] = quads.map((quad) => {
    const vertexIds = quad.corners.map((corner) => {
      const key = `${corner.x},${corner.y},${corner.z}`
      const existing = seen.get(key)
      if (existing !== undefined) return existing
      const vertexId = `${id}-v${vertices.length}`
      seen.set(key, vertexId)
      vertices.push({ id: vertexId, position: { ...corner } })
      return vertexId
    })
    const base: Face = quad.uvs !== undefined && (quad.textureId ?? null) !== null
      ? {
          id: quad.faceId,
          vertexIds,
          baseColor: quad.baseColor ?? [210, 210, 210, 255],
          textureId: quad.textureId!,
          slot: quad.slot ?? 0,
          uvs: quad.uvs,
        } as Face
      : {
          id: quad.faceId,
          vertexIds,
          baseColor: quad.baseColor ?? [210, 210, 210, 255],
          textureId: null,
          slot: null,
          uvs: null,
        } as Face
    return {
      ...base,
      ...(quad.materialId !== undefined ? { materialId: quad.materialId } : {}),
      ...(quad.emissive !== undefined ? { emissive: quad.emissive } : {}),
      ...(quad.alphaMode !== undefined ? { alphaMode: quad.alphaMode } : {}),
      ...(quad.twoSided === true ? { twoSided: true as const } : {}),
    }
  })
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform,
    mesh: { vertices, faces },
  })
}

/** Long strip (4m × 0.04m) facing +Z. */
function stripPart(id = 'strip', extra: Partial<QuadSpec> = {}): PartRecord {
  return quadPart(id, [{
    faceId: `${id}-f0`,
    corners: [
      { x: -2, y: -0.02, z: 0 },
      { x: 2, y: -0.02, z: 0 },
      { x: 2, y: 0.02, z: 0 },
      { x: -2, y: 0.02, z: 0 },
    ],
    ...extra,
  }])
}

function project(
  parts: PartRecord[],
  options: {
    id?: string
    groups?: ProjectDocument['groups']
    materials?: ProjectDocument['materials']
    textures?: TextureRecord[]
    cameras?: ProjectDocument['cameras']
    clips?: ProjectDocument['clips']
  } = {},
): ProjectDocument {
  return createProject({
    id: options.id ?? 'project-fragile',
    name: options.id ?? 'Fragile',
    parts,
    groups: options.groups ?? [],
    ...(options.materials !== undefined ? { materials: options.materials } : {}),
    textures: options.textures ?? [],
    cameras: options.cameras ?? [],
    clips: options.clips ?? [],
  })
}

function poseCam(distance = 5, shotId?: string): FragileSurfaceCameraInput {
  return {
    kind: 'pose',
    ...(shotId !== undefined ? { shotId } : { shotId: `cam-${distance}` }),
    pose: {
      position: { x: 0, y: 0, z: distance },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
      near: 0.1,
      far: 100,
    },
  }
}

function measure(
  document: ProjectDocument,
  extra: Partial<FragileSurfaceDiagnosticsRequest> = {},
  camera: FragileSurfaceCameraInput = poseCam(5),
) {
  return measureFragileSurfaceDiagnostics(document, {
    revision: REV,
    width: 512,
    height: 512,
    cameras: [camera],
    ...extra,
  }, { cache: null })
}

function sheetTexture(id = 'sheet-main'): TextureRecord {
  return {
    id,
    ownerPartId: 'part-a',
    width: 256,
    height: 256,
    pixels: new Uint8Array(256 * 256 * 4).fill(200),
    kind: 'imported',
    source: {
      name: 'Sheet',
      uri: null,
      mimeType: 'image/png',
      width: 256,
      height: 256,
      wrap: 'clamp',
    },
  }
}

const rectUvs = (x0: number, y0: number, x1: number, y1: number) => [
  { u: x0, v: y0 },
  { u: x1, v: y0 },
  { u: x1, v: y1 },
  { u: x0, v: y1 },
]

function issuesOf(result: ReturnType<typeof measure>, cls: string) {
  return result.issues.filter((issue) => issue.class === cls)
}

describe('thin strips and shot-resolution thresholds', () => {
  it('same strip crosses the declared 2px threshold at two distances', () => {
    const document = project([stripPart()], { id: 'p-two-distances' })
    const close = measure(document, {}, poseCam(5, 'close'))
    const wide = measure(document, {}, poseCam(20, 'wide'))

    const closeRow = close.faceMeasurements.find((row) => row.faceId === 'strip-f0')!
    expect(closeRow.status).toBe('measured')
    // 0.04m at depth 5, 512px / 50° vertical: ~4.4px.
    expect(closeRow.minCrossSectionWidthPx!).toBeGreaterThan(3)
    expect(issuesOf(close, 'subpixel-thin-strip')).toHaveLength(0)

    const wideRow = wide.faceMeasurements.find((row) => row.faceId === 'strip-f0')!
    // Same strip at depth 20: ~1.1px.
    expect(wideRow.minCrossSectionWidthPx!).toBeLessThan(2)
    expect(wideRow.minCrossSectionWidthPx!).toBeGreaterThan(0.5)
    const flagged = issuesOf(wide, 'subpixel-thin-strip')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].key).toBe('subpixel-thin-strip|strip|strip-f0|wide')
    expect(flagged[0].candidate).toBe(true)
    expect(flagged[0].defectClaim).toBe(false)
    expect(flagged[0].measurements.atWorst.minCrossSectionWidthPx).toBeLessThan(2)
    expect(flagged[0].measurements.thresholdPx).toBe(2)
  })

  it('samples several cross sections and reports the worst (tapered strip)', () => {
    const tapered = quadPart('taper', [{
      faceId: 'taper-f0',
      corners: [
        { x: -2, y: -0.01, z: 0 },
        { x: 2, y: -0.06, z: 0 },
        { x: 2, y: 0.06, z: 0 },
        { x: -2, y: 0.01, z: 0 },
      ],
    }])
    const document = project([tapered], { id: 'p-taper' })
    const result = measure(document, {}, poseCam(20, 'wide'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'taper-f0')!
    expect(row.crossSectionWidthsPx).toHaveLength(3)
    const [w0, w1, w2] = row.crossSectionWidthsPx
    expect(w0).toBeLessThan(w1)
    expect(w1).toBeLessThan(w2)
    expect(row.minCrossSectionWidthPx).toBeCloseTo(w0, 6)
    // Heights 0.045/0.07/0.095 m at ~27.4 px/m → ~1.2/1.9/2.6 px.
    expect(w0).toBeGreaterThan(0.8)
    expect(w0).toBeLessThan(1.8)
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(1)
  })

  it('measures a frustum-crossing strip on its clipped polygon only', () => {
    const strip = quadPart('edge-strip', [{
      faceId: 'edge-f0',
      corners: [
        { x: 2, y: -0.02, z: 0 },
        { x: 6, y: -0.02, z: 0 },
        { x: 6, y: 0.02, z: 0 },
        { x: 2, y: 0.02, z: 0 },
      ],
    }])
    const document = project([strip], { id: 'p-edge-clip' })
    const result = measure(document, {}, poseCam(5, 'close'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'edge-f0')!
    expect(row.status).toBe('measured')
    expect(row.partiallyClipped).toBe(true)
    // Unclipped length would be ~440px; visible length is only the sliver
    // inside the right frustum edge (half-width ~2.33m at depth 5).
    expect(row.projectedLengthPx!).toBeLessThan(200)
    expect(row.projectedLengthPx!).toBeGreaterThan(10)
    expect(row.clippedFraction!).toBeGreaterThan(0.03)
    expect(row.clippedFraction!).toBeLessThan(0.25)
  })

  it('separates edge-on collapse from intrinsic thinness', () => {
    const slab = quadPart('slab', [{
      faceId: 'slab-f0',
      corners: [
        { x: -2, y: 0, z: -0.25 },
        { x: 2, y: 0, z: -0.25 },
        { x: 2, y: 0, z: 0.25 },
        { x: -2, y: 0, z: 0.25 },
      ],
    }])
    const document = project([slab], { id: 'p-edge-on' })
    const result = measure(document, {}, poseCam(5, 'front'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'slab-f0')!
    expect(row.status).toBe('measured')
    expect(Math.abs(row.facingCos!)).toBeLessThan(0.01)
    // Intrinsic short dimension (0.5m) would project ~55px fronto-parallel.
    expect(row.intrinsicShortProjectedPx!).toBeGreaterThan(20)
    expect(row.minCrossSectionWidthPx!).toBeLessThan(2)
    expect(issuesOf(result, 'edge-on-collapse')).toHaveLength(1)
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(0)
    expect(issuesOf(result, 'edge-on-collapse')[0].key)
      .toBe('edge-on-collapse|slab|slab-f0|front')
  })

  it('classifies an emissive thin strip as subpixel-light, not a plain strip', () => {
    const document = project([stripPart('lamp', { emissive: [1, 0.7, 0.2] })], { id: 'p-lamp' })
    const result = measure(document, {}, poseCam(20, 'wide'))
    expect(issuesOf(result, 'subpixel-light')).toHaveLength(1)
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(0)
    expect(issuesOf(result, 'subpixel-light')[0].key)
      .toBe('subpixel-light|lamp|lamp-f0|wide')
  })

  it('retains the worst clip frame where the strip was sampled', () => {
    const strip = stripPart('mover-strip')
    const document = project([strip], {
      id: 'p-clip-worst',
      clips: [{
        id: 'dolly',
        name: 'Dolly',
        endFrame: 10,
        loop: false,
        tracks: [{
          nodeId: 'mover-strip',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: -15 }, rotation: identity },
            { frame: 10, position: { x: 0, y: 0, z: 0 }, rotation: identity },
          ],
        }],
      }],
    })
    const result = measure(document, { clipId: 'dolly', frames: [0, 10] }, poseCam(5, 'front'))
    const flagged = issuesOf(result, 'subpixel-thin-strip')
    expect(flagged).toHaveLength(1)
    // Frame 0: depth 20 → ~1.1px (flagged). Frame 10: depth 5 → ~4.4px (clean).
    expect(flagged[0].sample).toMatchObject({ kind: 'clip', clipId: 'dolly', frame: 0 })
    expect(flagged[0].samples.frames).toEqual([0])
    expect(flagged[0].samples.firstFrame).toBe(0)
    expect(flagged[0].samples.lastFrame).toBe(0)
    expect(result.faceMeasurements).toHaveLength(2)
    expect(result.samples).toEqual([
      { kind: 'clip', clipId: 'dolly', frame: 0 },
      { kind: 'clip', clipId: 'dolly', frame: 10 },
    ])
  })
})

describe('unseen faces', () => {
  it('a back-facing single-sided strip is unseen, never a thin-strip defect', () => {
    // Two faces in the part: the legacy one-face two-sided rule must not
    // rescue the reversed strip.
    const reversed = quadPart('back-strip', [
      {
        faceId: 'back-f0',
        corners: [
          { x: -2, y: -0.02, z: 0 },
          { x: -2, y: 0.02, z: 0 },
          { x: 2, y: 0.02, z: 0 },
          { x: 2, y: -0.02, z: 0 },
        ],
      },
      {
        faceId: 'backing-f0',
        corners: [
          { x: 3, y: -1, z: -1 },
          { x: 4, y: -1, z: -1 },
          { x: 4, y: 0, z: -1 },
          { x: 3, y: 0, z: -1 },
        ],
      },
    ])
    const document = project([reversed], { id: 'p-unseen' })
    const result = measure(document, {}, poseCam(20, 'wide'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'back-f0')!
    expect(row.status).toBe('unseen-backface')
    expect(row.visible).toBe(false)
    expect(row.facingCos!).toBeLessThan(-0.99)
    expect(result.issues).toHaveLength(0)
  })

  it('the same strip declared two-sided is measured and flagged', () => {
    const reversed = quadPart('back-strip2', [
      {
        faceId: 'back2-f0',
        corners: [
          { x: -2, y: -0.02, z: 0 },
          { x: -2, y: 0.02, z: 0 },
          { x: 2, y: 0.02, z: 0 },
          { x: 2, y: -0.02, z: 0 },
        ],
        twoSided: true,
      },
      {
        faceId: 'backing2-f0',
        corners: [
          { x: 3, y: -1, z: -1 },
          { x: 4, y: -1, z: -1 },
          { x: 4, y: 0, z: -1 },
          { x: 3, y: 0, z: -1 },
        ],
      },
    ])
    const document = project([reversed], { id: 'p-two-sided' })
    const result = measure(document, {}, poseCam(20, 'wide'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'back2-f0')!
    expect(row.status).toBe('measured')
    expect(row.twoSided).toBe(true)
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(1)
  })
})

describe('depth ties vs transparent overlaps', () => {
  function tieDocument(frontZ: number, blend: boolean, id: string): ProjectDocument {
    const quad = (partId: string, z: number, extra: Partial<QuadSpec> = {}) => quadPart(partId, [{
      faceId: `${partId}-f0`,
      corners: [
        { x: -1, y: -1, z },
        { x: 1, y: -1, z },
        { x: 1, y: 1, z },
        { x: -1, y: 1, z },
      ],
      ...extra,
    }])
    return project([
      quad('front-plate', frontZ, blend
        ? { alphaMode: 'BLEND', baseColor: [200, 200, 200, 128] }
        : {}),
      quad('back-plate', 0),
    ], { id })
  }

  it('transparent near-tie is a risk, not a proven sorting defect', () => {
    const document = tieDocument(0.001, true, 'p-transparent-tie')
    const result = measure(document, {}, poseCam(5, 'front'))
    const flagged = issuesOf(result, 'transparent-depth-tie')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].defectClaim).toBe(false)
    expect(flagged[0].candidate).toBe(true)
    expect(flagged[0].partIds).toEqual(['back-plate', 'front-plate'])
    expect(flagged[0].measurements.atWorst.absSeparationNdc)
      .toBeLessThanOrEqual(result.thresholds.depthTieThresholdNdc)
    expect(flagged[0].measurements.atWorst.separationM).toBeCloseTo(0.001, 3)
    expect(issuesOf(result, 'depth-tie')).toHaveLength(0)
  })

  it('a transparent overlap separated in depth is clean (overlap alone proves nothing)', () => {
    const document = tieDocument(0.5, true, 'p-transparent-clear')
    const result = measure(document, {}, poseCam(5, 'front'))
    expect(issuesOf(result, 'transparent-depth-tie')).toHaveLength(0)
    expect(issuesOf(result, 'depth-tie')).toHaveLength(0)
  })

  it('an opaque near-tie is a depth-tie risk', () => {
    const document = tieDocument(0.001, false, 'p-opaque-tie')
    const result = measure(document, {}, poseCam(5, 'front'))
    expect(issuesOf(result, 'depth-tie')).toHaveLength(1)
    expect(issuesOf(result, 'transparent-depth-tie')).toHaveLength(0)
  })
})

describe('UV conflicts, mirrored reuse and atlas coverage', () => {
  const quadOnSheet = (id: string, faceId: string, x: number, uvs: QuadSpec['uvs'], mirroredOrder = false) =>
    quadPart(id, [{
      faceId,
      corners: mirroredOrder
        ? [
            { x, y: 0, z: 0 },
            { x, y: 1, z: 0 },
            { x: x + 1, y: 1, z: 0 },
            { x: x + 1, y: 0, z: 0 },
          ]
        : [
            { x, y: 0, z: 0 },
            { x: x + 1, y: 0, z: 0 },
            { x: x + 1, y: 1, z: 0 },
            { x, y: 1, z: 0 },
          ],
      uvs,
      textureId: 'sheet-main',
      slot: 0,
    }])

  it('intentional mirrored UVs are reuse, not a defect', () => {
    const rect = rectUvs(0.1, 0.1, 0.5, 0.5)
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rect),
      quadOnSheet('part-b', 'face-b', 3, [...rect].reverse(), true),
    ], { id: 'p-mirrored-uv', textures: [sheetTexture()] })
    const result = measure(document, {}, poseCam(8, 'front'))
    const pair = result.uvPairs.find((entry) =>
      entry.faceA.faceId === 'face-a' && entry.faceB.faceId === 'face-b')
    expect(pair).toBeDefined()
    expect(pair!.classification).toBe('intentional-mirrored')
    expect(pair!.fullOverlap).toBe(true)
    expect(pair!.mirrored).toBe(true)
    expect(pair!.overlapAreaPx2).toBeCloseTo(0.16 * 256 * 256, 3)
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(0)
  })

  it('partially overlapping painted UVs are a conflict with exact area', () => {
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rectUvs(0.1, 0.1, 0.5, 0.5)),
      quadOnSheet('part-c', 'face-c', 3, rectUvs(0.3, 0.1, 0.7, 0.5)),
    ], { id: 'p-uv-overlap', textures: [sheetTexture()] })
    const result = measure(document, {}, poseCam(8, 'front'))
    const flagged = issuesOf(result, 'uv-overlap')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].defectClaim).toBe(true)
    expect(flagged[0].severity).toBe('conflict')
    expect(flagged[0].faceIds).toEqual(['face-a', 'face-c'])
    // Overlap u[0.3,0.5] × v[0.1,0.5] = 0.2 × 0.4 UV².
    expect(flagged[0].measurements.atWorst.overlapAreaPx2)
      .toBeCloseTo(0.08 * 256 * 256, 3)
    const pair = result.uvPairs.find((entry) => entry.classification === 'overlap-conflict')!
    expect(pair.fractionOfMinArea).toBeCloseTo(0.5, 6)
    const atlas = result.atlas.find((entry) => entry.textureId === 'sheet-main')!
    expect(atlas.status).toBe('complete')
    expect(atlas.mappedFaceCount).toBe(2)
    expect(atlas.uvCoverageFractionSum).toBeCloseTo(0.32, 6)
  })

  it('caller-declared UV reuse pairs suppress the conflict', () => {
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rectUvs(0.1, 0.1, 0.5, 0.5)),
      quadOnSheet('part-c', 'face-c', 3, rectUvs(0.3, 0.1, 0.7, 0.5)),
    ], { id: 'p-uv-declared', textures: [sheetTexture()] })
    const result = measure(document, {
      intentionalUvPairs: [{
        faceA: { partId: 'part-c', faceId: 'face-c' },
        faceB: { partId: 'part-a', faceId: 'face-a' },
      }],
    }, poseCam(8, 'front'))
    expect(result.uvPairs[0].classification).toBe('intentional-declared')
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(0)
  })

  it('faces sharing an atlas slot on a slot-kind texture are documented sharing', () => {
    const slotTexture: TextureRecord = {
      id: 'atlas',
      ownerPartId: 'part-a',
      width: 256,
      height: 256,
      pixels: new Uint8Array(256 * 256 * 4).fill(200),
    }
    const uvs = rectUvs(0.05, 0.05, 0.2, 0.2)
    const make = (id: string, faceId: string, x: number) => quadPart(id, [{
      faceId,
      corners: [
        { x, y: 0, z: 0 },
        { x: x + 1, y: 0, z: 0 },
        { x: x + 1, y: 1, z: 0 },
        { x, y: 1, z: 0 },
      ],
      uvs,
      textureId: 'atlas',
      slot: 3,
    }])
    const document = project([make('part-a', 'face-a', 0), make('part-b', 'face-b', 3)], {
      id: 'p-slot-share',
      textures: [slotTexture],
    })
    const result = measure(document, {}, poseCam(8, 'front'))
    expect(result.uvPairs[0].classification).toBe('intentional-slot-share')
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(0)
  })

  it('a missing texture stays unknown: no UV defect from absent data', () => {
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rectUvs(0.1, 0.1, 0.5, 0.5)),
    ], { id: 'p-missing-texture' })
    const result = measure(document, {}, poseCam(8, 'front'))
    const atlas = result.atlas.find((entry) => entry.textureId === 'sheet-main')!
    expect(atlas.status).toBe('unknown-missing-texture')
    expect(result.coverage.status).toBe('incomplete')
    expect(result.uvPairs).toHaveLength(0)
  })
})

describe('flipped normals', () => {
  function boxPart(id: string): PartRecord {
    return createPart({
      id,
      name: id,
      parentGroupId: null,
      transform: tr(0, 0, 0),
      mesh: createBoxMesh({ idPrefix: id }),
    })
  }

  function frontFaceId(part: PartRecord): string {
    const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
    for (const face of part.mesh.faces) {
      const corners = face.vertexIds.map((vid) => positions.get(vid)!)
      const normal = faceNormal(corners)
      if (normal !== null && normal.z > 0.9) return face.id
    }
    throw new Error('no front face')
  }

  it('a clean box has no flipped-normal issues and complete coverage', () => {
    const document = project([boxPart('crate')], { id: 'p-clean-box' })
    const result = measure(document, {}, poseCam(6, 'front'))
    expect(issuesOf(result, 'flipped-normal')).toHaveLength(0)
    expect(result.issues).toHaveLength(0)
    expect(result.coverage.status).toBe('complete')
  })

  it('reversing one face loop conflicts on its shared edges (defect claim)', () => {
    const clean = boxPart('crate2')
    const flippedId = frontFaceId(clean)
    const flipped: PartRecord = {
      ...clean,
      mesh: {
        ...clean.mesh,
        faces: clean.mesh.faces.map((face) => face.id === flippedId
          ? { ...face, vertexIds: [...face.vertexIds].reverse() }
          : face),
      },
    }
    const document = project([flipped], { id: 'p-flipped' })
    const result = measure(document, {}, poseCam(6, 'front'))
    const flagged = issuesOf(result, 'flipped-normal')
    expect(flagged.length).toBeGreaterThanOrEqual(1)
    for (const issue of flagged) {
      expect(issue.faceIds).toContain(flippedId)
      expect(issue.defectClaim).toBe(true)
      expect(issue.severity).toBe('defect')
      expect(issue.key.startsWith('flipped-normal|crate2|')).toBe(true)
      expect(issue.edgeVertexIds).not.toBeNull()
    }
  })
})

describe('thickness', () => {
  it('measures thickness only where an opposite surface is defined', () => {
    const sheet = quadPart('sheet', [{
      faceId: 'sheet-f0',
      corners: [
        { x: -1, y: -1, z: 0 },
        { x: 1, y: -1, z: 0 },
        { x: 1, y: 1, z: 0 },
        { x: -1, y: 1, z: 0 },
      ],
    }])
    const document = project([sheet], { id: 'p-thickness-undefined' })
    const result = measure(document, {}, poseCam(6, 'front'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'sheet-f0')!
    expect(row.thicknessStatus).toBe('undefined-no-opposite')
    expect(row.thicknessM).toBeNull()
    expect(result.thicknessPairs).toHaveLength(0)
  })

  it('a box front face has defined thickness from its opposite face', () => {
    const crate = createPart({
      id: 'crate3',
      name: 'crate3',
      parentGroupId: null,
      transform: tr(0, 0, 0),
      mesh: createBoxMesh({ idPrefix: 'crate3' }),
    })
    const positions = new Map(crate.mesh.vertices.map((v) => [v.id, v.position]))
    let frontId = ''
    for (const face of crate.mesh.faces) {
      const normal = faceNormal(face.vertexIds.map((vid) => positions.get(vid)!))
      if (normal !== null && normal.z > 0.9) frontId = face.id
    }
    const document = project([crate], { id: 'p-thickness-box' })
    const result = measure(document, {}, poseCam(6, 'front'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === frontId)!
    expect(row.thicknessStatus).toBe('defined')
    expect(row.thicknessM!).toBeCloseTo(1, 6)
    expect(result.thicknessPairs.some((pair) => pair.thicknessMMin > 0.9)).toBe(true)
  })

  it('an edge-on thin sheet flags subpixel thickness', () => {
    const top = {
      faceId: 'sheet-top',
      corners: [
        { x: -2, y: 0.005, z: -0.25 },
        { x: 2, y: 0.005, z: -0.25 },
        { x: 2, y: 0.005, z: 0.25 },
        { x: -2, y: 0.005, z: 0.25 },
      ] as Vec3[],
    }
    const bottom = {
      faceId: 'sheet-bottom',
      corners: [...top.corners].reverse().map((c) => ({ ...c, y: -0.005 })),
    }
    const sheet = quadPart('thin-sheet', [top, bottom])
    const document = project([sheet], { id: 'p-thin-sheet' })
    const result = measure(document, {}, poseCam(5, 'front'))
    const flagged = issuesOf(result, 'subpixel-thickness')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].faceIds).toEqual(['sheet-bottom', 'sheet-top'])
    expect(flagged[0].measurements.atWorst.thicknessM).toBeCloseTo(0.01, 6)
    expect(flagged[0].measurements.atWorst.projectedThicknessPx).toBeLessThan(2)
  })
})

describe('incomplete coverage stays unknown', () => {
  it('faces truncated by the snapshot cap produce no screen defect for the hidden face', () => {
    const part = quadPart('capped', [
      {
        faceId: 'capped-big',
        corners: [
          { x: -1, y: -1, z: 0 },
          { x: 1, y: -1, z: 0 },
          { x: 1, y: 1, z: 0 },
          { x: -1, y: 1, z: 0 },
        ],
      },
      {
        faceId: 'capped-strip',
        corners: [
          { x: -2, y: 3, z: 0 },
          { x: 2, y: 3, z: 0 },
          { x: 2, y: 3.04, z: 0 },
          { x: -2, y: 3.04, z: 0 },
        ],
      },
    ])
    const document = project([part], { id: 'p-truncated' })
    const result = measure(document, { maxFacesPerPart: 1 }, poseCam(20, 'wide'))
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.truncatedFacePartIds).toContain('capped')
    expect(result.faceMeasurements.map((row) => row.faceId)).toEqual(['capped-big'])
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(0)
    const row = result.faceMeasurements[0]
    expect(row.thicknessStatus).toBe('unknown-truncated')
  })

  it('an unknown scope id is unsupported and incomplete, never thrown and never clean', () => {
    const document = project([stripPart()], { id: 'p-unknown-scope' })
    const result = measure(document, { partIds: ['nope'] }, poseCam(20, 'wide'))
    expect(result.issues).toHaveLength(0)
    expect(result.faceMeasurements).toHaveLength(0)
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.unsupportedSamples).toContainEqual(
      expect.objectContaining({ partId: 'nope' }),
    )
  })

  it('a singular pose is unsupported with named reason and no measurements', () => {
    const part = stripPart('flat-strip')
    const singular: PartRecord = { ...part, scale: { x: 0, y: 1, z: 1 } }
    const document = project([singular], { id: 'p-singular' })
    const result = measure(document, {}, poseCam(20, 'wide'))
    expect(result.faceMeasurements).toHaveLength(0)
    expect(result.issues).toHaveLength(0)
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.unsupportedSamples.some(
      (entry) => entry.partId === 'flat-strip' && entry.reason.includes('singular'),
    )).toBe(true)
  })

  it('exhausted depth budget marks coverage incomplete', () => {
    const front = quadPart('front-plate', [{
      faceId: 'front-f0',
      corners: [
        { x: -1, y: -1, z: 0.001 },
        { x: 1, y: -1, z: 0.001 },
        { x: 1, y: 1, z: 0.001 },
        { x: -1, y: 1, z: 0.001 },
      ],
    }])
    const back = quadPart('back-plate', [{
      faceId: 'back-f0',
      corners: [
        { x: -1, y: -1, z: 0 },
        { x: 1, y: -1, z: 0 },
        { x: 1, y: 1, z: 0 },
        { x: -1, y: 1, z: 0 },
      ],
    }])
    const document = project([front, back], { id: 'p-depth-budget' })
    const result = measure(document, { maxDepthPairChecks: 0 }, poseCam(5, 'front'))
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.some((r) => r.includes('depth pair budget'))).toBe(true)
    expect(issuesOf(result, 'depth-tie')).toHaveLength(0)
  })
})

describe('camera inputs, validation and determinism', () => {
  it('resolves a saved named camera and keys issues by its id', () => {
    const document = project([stripPart()], {
      id: 'p-named-camera',
      cameras: [{
        id: 'wide',
        name: 'Wide',
        position: { x: 0, y: 0, z: 20 },
        target: { x: 0, y: 0, z: 0 },
        fovDegrees: 50,
        near: 0.1,
        far: 100,
      }],
    })
    const result = measure(document, {}, { kind: 'named', cameraId: 'wide' })
    const flagged = issuesOf(result, 'subpixel-thin-strip')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].key).toBe('subpixel-thin-strip|strip|strip-f0|wide')
    expect(flagged[0].cameraId).toBe('wide')
    expect(result.shots[0]).toMatchObject({ shotKey: 'wide', cameraId: 'wide', near: 0.1, far: 100 })
  })

  it('accepts raw view/projection matrices as a shot camera', () => {
    const resolved = resolveShotCameraPose({
      position: { x: 0, y: 0, z: 20 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
      near: 0.1,
      far: 100,
    }, { width: 512, height: 512 })
    const document = project([stripPart()], { id: 'p-matrix-camera' })
    const result = measure(document, {}, {
      kind: 'matrices',
      shotId: 'matrix-shot',
      viewMatrix: resolved.viewMatrix,
      projectionMatrix: resolved.projectionMatrix,
      near: resolved.near,
      far: resolved.far,
      position: resolved.position,
    })
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(1)
    expect(issuesOf(result, 'subpixel-thin-strip')[0].key)
      .toBe('subpixel-thin-strip|strip|strip-f0|matrix-shot')
  })

  it('an unknown named camera rejects as invalid input, not unknown coverage', () => {
    const document = project([stripPart()], { id: 'p-bad-camera' })
    let caught: unknown = null
    try {
      measure(document, {}, { kind: 'named', cameraId: 'ghost' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FragileSurfaceDiagnosticsError)
    expect((caught as FragileSurfaceDiagnosticsError).code).toBe('invalid-input')
  })

  it('rejects ambiguous requests (frame without clip, both camera forms, bad size)', () => {
    const document = project([stripPart()], { id: 'p-invalid' })
    expect(() => measure(document, { frame: 3 })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measure(document, { frames: [1] })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measure(document, { clipId: 'nope', frame: 0 })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measure(document, { width: 0 })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measure(document, { thinStripThresholdPx: 0 })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measure(document, { crossSectionFractions: [0] })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measureFragileSurfaceDiagnostics(document, {
      revision: REV,
      width: 512,
      height: 512,
    }, { cache: null })).toThrowError(FragileSurfaceDiagnosticsError)
    expect(() => measureFragileSurfaceDiagnostics(document, {
      revision: REV,
      width: 512,
      height: 512,
      camera: poseCam(5),
      cameras: [poseCam(5)],
    }, { cache: null })).toThrowError(FragileSurfaceDiagnosticsError)
  })

  it('cancellation throws a coded error', () => {
    const document = project([stripPart()], { id: 'p-cancelled' })
    const controller = new AbortController()
    controller.abort()
    let caught: unknown = null
    try {
      measureFragileSurfaceDiagnostics(document, {
        revision: REV,
        width: 512,
        height: 512,
        cameras: [poseCam(5)],
      }, { cache: null, signal: controller.signal })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FragileSurfaceDiagnosticsError)
    expect((caught as FragileSurfaceDiagnosticsError).code).toBe('cancelled')
  })

  it('issue keys and measurements are deterministic across runs', () => {
    const document = project([stripPart()], { id: 'p-deterministic' })
    const first = measure(document, {}, poseCam(20, 'wide'))
    const second = measure(document, {}, poseCam(20, 'wide'))
    expect(second.issues.map((issue) => issue.key)).toEqual(first.issues.map((issue) => issue.key))
    expect(second.issues).toEqual(first.issues)
    expect(second.faceMeasurements).toEqual(first.faceMeasurements)
  })

  it('a clean front-facing quad scene is complete with no issues', () => {
    const quad = quadPart('panel', [{
      faceId: 'panel-f0',
      corners: [
        { x: -1, y: -1, z: 0 },
        { x: 1, y: -1, z: 0 },
        { x: 1, y: 1, z: 0 },
        { x: -1, y: 1, z: 0 },
      ],
    }])
    const document = project([quad], { id: 'p-clean' })
    const result = measure(document, {}, poseCam(6, 'front'))
    expect(result.issues).toHaveLength(0)
    expect(result.coverage.status).toBe('complete')
    expect(result.counts.facesMeasured).toBe(1)
  })
})

describe('additional shot/camera coverage', () => {
  it('aggregates two distances of one shot into one keyed issue with worst retained', () => {
    const document = project([stripPart()], { id: 'p-multi-camera' })
    const result = measureFragileSurfaceDiagnostics(document, {
      revision: REV,
      width: 512,
      height: 512,
      cameras: [poseCam(5, 'shot'), poseCam(20, 'shot')],
    }, { cache: null })
    const flagged = issuesOf(result, 'subpixel-thin-strip')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].key).toBe('subpixel-thin-strip|strip|strip-f0|shot')
    expect(result.shots).toHaveLength(2)
    // Only the far observation was flagged; it is the worst (and only) one.
    expect(flagged[0].measurements.min.minCrossSectionWidthPx)
      .toBeCloseTo(flagged[0].measurements.max.minCrossSectionWidthPx, 9)
    expect(flagged[0].measurements.atWorst.minCrossSectionWidthPx).toBeLessThan(2)
  })

  it('resolves a sequence (hard-cut) camera source per sampled frame', () => {
    const document = project([stripPart()], {
      id: 'p-sequence-camera',
      cameras: [{
        id: 'wide',
        name: 'Wide',
        position: { x: 0, y: 0, z: 20 },
        target: { x: 0, y: 0, z: 0 },
        fovDegrees: 50,
        near: 0.1,
        far: 100,
      }],
      clips: [{
        id: 'seq',
        name: 'Seq',
        endFrame: 10,
        loop: false,
        tracks: [],
        cameraCuts: [{ frame: 0, cameraId: 'wide' }],
      }],
    })
    const result = measure(document, { clipId: 'seq', frame: 4 }, { kind: 'sequence' })
    const flagged = issuesOf(result, 'subpixel-thin-strip')
    expect(flagged).toHaveLength(1)
    expect(flagged[0].key).toBe('subpixel-thin-strip|strip|strip-f0|wide')
    expect(flagged[0].sample).toMatchObject({ kind: 'clip', clipId: 'seq', frame: 4, cameraId: 'wide' })
  })

  it('reports outside-frustum and behind-camera faces without issues', () => {
    const outside = quadPart('far-right', [{
      faceId: 'out-f0',
      corners: [
        { x: 98, y: -1, z: 0 },
        { x: 102, y: -1, z: 0 },
        { x: 102, y: 1, z: 0 },
        { x: 98, y: 1, z: 0 },
      ],
    }])
    const behind = quadPart('behind', [{
      faceId: 'behind-f0',
      corners: [
        { x: -1, y: -1, z: 10 },
        { x: -1, y: 1, z: 10 },
        { x: 1, y: 1, z: 10 },
        { x: 1, y: -1, z: 10 },
      ],
    }])
    const document = project([outside, behind], { id: 'p-outside-behind' })
    const result = measure(document, {}, poseCam(5, 'front'))
    const byFace = new Map(result.faceMeasurements.map((row) => [row.faceId, row]))
    expect(byFace.get('out-f0')!.status).toBe('outside-frustum')
    expect(byFace.get('behind-f0')!.status).toBe('behind-camera')
    expect(result.issues).toHaveLength(0)
  })

  it('a strip crossing the near plane is measured on its visible clipped part', () => {
    const crossing = quadPart('near-cross', [{
      faceId: 'near-f0',
      corners: [
        { x: -2, y: -0.02, z: 3 },
        { x: 2, y: -0.02, z: 6 },
        { x: 2, y: 0.02, z: 6 },
        { x: -2, y: 0.02, z: 3 },
      ],
    }])
    const document = project([crossing], { id: 'p-near-cross' })
    const result = measure(document, {}, poseCam(5, 'front'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'near-f0')!
    expect(row.status).toBe('measured')
    expect(row.partiallyClipped).toBe(true)
  })

  it('a MASK-alpha near-tie is an opaque depth tie, not a transparent tie', () => {
    const quad = (partId: string, z: number, extra: Partial<QuadSpec> = {}) => quadPart(partId, [{
      faceId: `${partId}-f0`,
      corners: [
        { x: -1, y: -1, z },
        { x: 1, y: -1, z },
        { x: 1, y: 1, z },
        { x: -1, y: 1, z },
      ],
      ...extra,
    }])
    const document = project([
      quad('mask-front', 0.001, { alphaMode: 'MASK', baseColor: [200, 200, 200, 128] }),
      quad('back-plate', 0),
    ], { id: 'p-mask-tie' })
    const result = measure(document, {}, poseCam(5, 'front'))
    expect(issuesOf(result, 'depth-tie')).toHaveLength(1)
    expect(issuesOf(result, 'transparent-depth-tie')).toHaveLength(0)
  })

  it('exhausted UV budget stays unknown with no UV conflict claimed', () => {
    const quadOnSheet = (id: string, faceId: string, x: number, uvs: QuadSpec['uvs']) => quadPart(id, [{
      faceId,
      corners: [
        { x, y: 0, z: 0 },
        { x: x + 1, y: 0, z: 0 },
        { x: x + 1, y: 1, z: 0 },
        { x, y: 1, z: 0 },
      ],
      uvs,
      textureId: 'sheet-main',
      slot: 0,
    }])
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rectUvs(0.1, 0.1, 0.5, 0.5)),
      quadOnSheet('part-c', 'face-c', 3, rectUvs(0.3, 0.1, 0.7, 0.5)),
    ], { id: 'p-uv-budget', textures: [sheetTexture()] })
    const result = measure(document, { maxUvPairChecks: 0 }, poseCam(8, 'front'))
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.some((r) => r.includes('UV pair budget'))).toBe(true)
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(0)
  })

  it('expands group scope ids to their descendant parts', () => {
    const grouped = quadPart('strip', [{
      faceId: 'strip-f0',
      corners: [
        { x: -2, y: -0.02, z: 0 },
        { x: 2, y: -0.02, z: 0 },
        { x: 2, y: 0.02, z: 0 },
        { x: -2, y: 0.02, z: 0 },
      ],
    }], tr(0, 0, 0), 'grp-strip')
    const document = project([grouped], {
      id: 'p-group-scope-g2',
      groups: [createGroup({ id: 'grp-strip', name: 'Grp', transform: tr(0, 0, 0) })],
    })
    const result = measure(document, { partIds: ['grp-strip'] }, poseCam(20, 'wide'))
    expect(result.parts.map((part) => part.partId)).toEqual(['strip'])
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(1)
  })
})

describe('reviewer repair probes (material sidedness, alpha-mode precedence, UV congruence)', () => {
  const reversedStripCorners: Vec3[] = [
    { x: -2, y: -0.02, z: 0 },
    { x: -2, y: 0.02, z: 0 },
    { x: 2, y: 0.02, z: 0 },
    { x: 2, y: -0.02, z: 0 },
  ]
  const backingQuad: QuadSpec = {
    faceId: 'backing-f0',
    corners: [
      { x: 3, y: -1, z: -1 },
      { x: 4, y: -1, z: -1 },
      { x: 4, y: 0, z: -1 },
      { x: 3, y: 0, z: -1 },
    ],
  }

  it('material doubleSided:false overrides the legacy one-face rule (unseen)', () => {
    const part = quadPart('single-strip', [{
      faceId: 'single-f0',
      corners: reversedStripCorners,
      materialId: 'mat-single',
    }])
    const document = project([part], {
      id: 'p-material-false-legacy',
      materials: [{ id: 'mat-single', name: 'Single', color: [200, 200, 200, 255], doubleSided: false }],
    })
    const result = measure(document, {}, poseCam(20, 'wide'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'single-f0')!
    expect(row.twoSided).toBe(false)
    expect(row.status).toBe('unseen-backface')
    expect(row.visible).toBe(false)
    expect(result.issues).toHaveLength(0)
  })

  it('material doubleSided:false overrides an explicit face twoSided flag (unseen)', () => {
    const part = quadPart('flagged-strip', [
      {
        faceId: 'flagged-f0',
        corners: reversedStripCorners,
        twoSided: true,
        materialId: 'mat-single2',
      },
      backingQuad,
    ])
    const document = project([part], {
      id: 'p-material-false-flag',
      materials: [{ id: 'mat-single2', name: 'Single2', color: [200, 200, 200, 255], doubleSided: false }],
    })
    const result = measure(document, {}, poseCam(20, 'wide'))
    const row = result.faceMeasurements.find((entry) => entry.faceId === 'flagged-f0')!
    expect(row.twoSided).toBe(false)
    expect(row.status).toBe('unseen-backface')
    expect(issuesOf(result, 'subpixel-thin-strip')).toHaveLength(0)
  })

  it('controls unchanged: material true forces measured; no material keeps the legacy one-face rule', () => {
    const forced = quadPart('forced-strip', [
      {
        faceId: 'forced-f0',
        corners: reversedStripCorners,
        materialId: 'mat-double',
      },
      backingQuad,
    ])
    const forcedDoc = project([forced], {
      id: 'p-material-true-control',
      materials: [{ id: 'mat-double', name: 'Double', color: [200, 200, 200, 255], doubleSided: true }],
    })
    const forcedResult = measure(forcedDoc, {}, poseCam(20, 'wide'))
    const forcedRow = forcedResult.faceMeasurements.find((entry) => entry.faceId === 'forced-f0')!
    expect(forcedRow.twoSided).toBe(true)
    expect(forcedRow.status).toBe('measured')
    expect(issuesOf(forcedResult, 'subpixel-thin-strip')).toHaveLength(1)

    const legacy = quadPart('legacy-strip', [{
      faceId: 'legacy-f0',
      corners: reversedStripCorners,
    }])
    const legacyDoc = project([legacy], { id: 'p-legacy-control' })
    const legacyResult = measure(legacyDoc, {}, poseCam(20, 'wide'))
    const legacyRow = legacyResult.faceMeasurements.find((entry) => entry.faceId === 'legacy-f0')!
    expect(legacyRow.twoSided).toBe(true)
    expect(legacyRow.status).toBe('measured')
    expect(issuesOf(legacyResult, 'subpixel-thin-strip')).toHaveLength(1)
  })

  it('explicit OPAQUE forces opaque ties; only BLEND/unspecified-alpha blend', () => {
    const tie = (
      id: string,
      frontExtra: Partial<QuadSpec>,
      materials?: ProjectDocument['materials'],
    ) => {
      const quad = (partId: string, z: number, extra: Partial<QuadSpec> = {}) => quadPart(partId, [{
        faceId: `${partId}-f0`,
        corners: [
          { x: -1, y: -1, z },
          { x: 1, y: -1, z },
          { x: 1, y: 1, z },
          { x: -1, y: 1, z },
        ],
        ...extra,
      }])
      return project([
        quad('front-plate', 0.001, frontExtra),
        quad('back-plate', 0),
      ], { id, ...(materials !== undefined ? { materials } : {}) })
    }
    const cases: Array<{
      label: string
      document: ProjectDocument
      expectedClass: 'depth-tie' | 'transparent-depth-tie'
      expectedBlend: boolean
    }> = [
      {
        label: 'face-level OPAQUE with alpha 128',
        document: tie('p-repair-opaque-face', {
          alphaMode: 'OPAQUE',
          baseColor: [200, 200, 200, 128],
        }),
        expectedClass: 'depth-tie',
        expectedBlend: false,
      },
      {
        label: 'material OPAQUE with colour alpha 128',
        document: tie('p-repair-opaque-material', { materialId: 'mat-opa' }, [
          { id: 'mat-opa', name: 'Opa', color: [200, 200, 200, 128], alphaMode: 'OPAQUE' },
        ]),
        expectedClass: 'depth-tie',
        expectedBlend: false,
      },
      {
        label: 'unspecified mode with alpha 128',
        document: tie('p-repair-unspecified', { baseColor: [200, 200, 200, 128] }),
        expectedClass: 'transparent-depth-tie',
        expectedBlend: true,
      },
      {
        label: 'BLEND with alpha 255',
        document: tie('p-repair-blend-255', {
          alphaMode: 'BLEND',
          baseColor: [200, 200, 200, 255],
        }),
        expectedClass: 'transparent-depth-tie',
        expectedBlend: true,
      },
      {
        label: 'MASK with alpha 128 stays opaque',
        document: tie('p-repair-mask', {
          alphaMode: 'MASK',
          baseColor: [200, 200, 200, 128],
        }),
        expectedClass: 'depth-tie',
        expectedBlend: false,
      },
    ]
    for (const { label, document, expectedClass, expectedBlend } of cases) {
      const result = measure(document, {}, poseCam(5, 'front'))
      const otherClass = expectedClass === 'depth-tie' ? 'transparent-depth-tie' : 'depth-tie'
      expect(issuesOf(result, expectedClass), label).toHaveLength(1)
      expect(issuesOf(result, otherClass), label).toHaveLength(0)
      const row = result.faceMeasurements.find((entry) => entry.faceId === 'front-plate-f0')!
      expect(row.isBlend, label).toBe(expectedBlend)
    }
  })

  it('a small mirrored island inside a large island is a UV conflict, not reuse', () => {
    const quadOnSheet = (id: string, faceId: string, x: number, uvs: QuadSpec['uvs'], mirroredOrder = false) =>
      quadPart(id, [{
        faceId,
        corners: mirroredOrder
          ? [
              { x, y: 0, z: 0 },
              { x, y: 1, z: 0 },
              { x: x + 1, y: 1, z: 0 },
              { x: x + 1, y: 0, z: 0 },
            ]
          : [
              { x, y: 0, z: 0 },
              { x: x + 1, y: 0, z: 0 },
              { x: x + 1, y: 1, z: 0 },
              { x, y: 1, z: 0 },
            ],
        uvs,
        textureId: 'sheet-main',
        slot: 0,
      }])
    const small = rectUvs(0.2, 0.2, 0.5, 0.5)
    const document = project([
      quadOnSheet('part-large', 'face-large', 0, rectUvs(0.05, 0.05, 0.85, 0.85)),
      quadOnSheet('part-small', 'face-small', 3, [...small].reverse(), true),
    ], { id: 'p-small-mirrored-inside-large', textures: [sheetTexture()] })
    const result = measure(document, {}, poseCam(8, 'front'))
    const pair = result.uvPairs.find((entry) => entry.faceA.faceId === 'face-large')!
    expect(pair).toBeDefined()
    expect(pair.mirrored).toBe(true)
    // Covers 100% of the small island but only ~14% of the large one.
    expect(pair.fractionOfMinArea).toBeCloseTo(1, 6)
    expect(pair.fractionOfMaxArea).toBeCloseTo(0.09 / 0.64, 6)
    expect(pair.fullOverlap).toBe(false)
    expect(pair.classification).toBe('overlap-conflict')
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(1)
  })

  it('a congruent cyclic-shifted UV loop is intentional reuse', () => {
    const quadOnSheet = (id: string, faceId: string, x: number, uvs: QuadSpec['uvs']) => quadPart(id, [{
      faceId,
      corners: [
        { x, y: 0, z: 0 },
        { x: x + 1, y: 0, z: 0 },
        { x: x + 1, y: 1, z: 0 },
        { x, y: 1, z: 0 },
      ],
      uvs,
      textureId: 'sheet-main',
      slot: 0,
    }])
    const rect = rectUvs(0.1, 0.1, 0.5, 0.5)
    const shifted = [rect[1], rect[2], rect[3], rect[0]]
    const document = project([
      quadOnSheet('part-a', 'face-a', 0, rect),
      quadOnSheet('part-b', 'face-b', 3, shifted),
    ], { id: 'p-cyclic-shift-reuse', textures: [sheetTexture()] })
    const result = measure(document, {}, poseCam(8, 'front'))
    const pair = result.uvPairs.find((entry) => entry.faceA.faceId === 'face-a')!
    expect(pair).toBeDefined()
    expect(pair.mirrored).toBe(false)
    expect(pair.fullOverlap).toBe(true)
    expect(pair.fractionOfMaxArea).toBeCloseTo(1, 6)
    expect(pair.classification).toBe('intentional-reuse')
    expect(issuesOf(result, 'uv-overlap')).toHaveLength(0)
  })
})
