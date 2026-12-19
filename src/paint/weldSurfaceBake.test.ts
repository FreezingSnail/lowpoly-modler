import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import type {
  Face,
  Mesh,
  Rgba,
  TextureRecord,
  Uv,
  Vec3,
} from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { prepareWeldOperands, type WeldSourceTriangle } from '../editor/weldOperands'
import {
  CAMPER_SADDLE_COLOR,
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  CAMPER_SEAT_COLOR,
  createCamperWeldDocument,
} from '../editor/weldOperands.fixtures'
import { unionWeldOperands } from '../editor/weldKernel'
import {
  collectWeldSourceTrianglePositions,
  reconstructWeldExteriorFromUnion,
  type WeldExteriorFragment,
  type WeldExteriorSuccess,
} from '../editor/weldExterior'
import {
  mapWeldExteriorSurfaces,
  type WeldBakeMapping,
  type WeldFaceMapping,
  type WeldSurfaceFragment,
  type WeldSurfaceMappingSuccess,
} from './weldSurfaceMapping'
import {
  bakeWeldSurfaces,
  bakeWeldSurfacesWithMetrics,
  type WeldSurfaceBakeResult,
} from './weldSurfaceBake'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const RED: Rgba = [255, 0, 0, 255]
const BLUE: Rgba = [0, 0, 255, 255]
const GREEN: Rgba = [0, 255, 0, 255]
const WHITE: Rgba = [255, 255, 255, 255]
const INTERIOR: Rgba = [255, 0, 255, 255]

function v(x: number, y: number, z = 0): Vec3 {
  return { x, y, z }
}

/** 4x4 texture whose texel (x, y) is a hand-computable distinct colour. */
function gridTexture(id = 'tex-a'): TextureRecord {
  return patternTexture(id, 4, 4, (x, y) => [
    x * 40 + 10,
    y * 40 + 20,
    x * 4 + y,
    255,
  ])
}

function texel(x: number, y: number): Rgba {
  return [x * 40 + 10, y * 40 + 20, x * 4 + y, 255]
}

function patternTexture(
  id: string,
  width: number,
  height: number,
  color: (x: number, y: number) => Rgba,
): TextureRecord {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      const value = color(x, y)
      pixels[offset] = value[0]
      pixels[offset + 1] = value[1]
      pixels[offset + 2] = value[2]
      pixels[offset + 3] = value[3]
    }
  }
  return { id, ownerPartId: 'part-owner', width, height, pixels }
}

// ---- Bake-input builders -----------------------------------------------------

let fragmentCounter = 0

interface SurfaceFragOptions {
  baseColor?: Rgba
  textureId?: string | null
  slot?: number | null
  uvs?: readonly [Uv, Uv, Uv] | null
  sourceUvs?: readonly [Uv, Uv, Uv] | null
  sourcePositions?: readonly [Vec3, Vec3, Vec3] | null
}

function surfaceFrag(
  partId: string,
  positions: readonly [Vec3, Vec3, Vec3],
  options: SurfaceFragOptions = {},
): WeldSurfaceFragment {
  fragmentCounter += 1
  const uvs = options.uvs ?? null
  return {
    triangleIndex: fragmentCounter,
    sourceTriangleIndex: fragmentCounter,
    partId,
    faceId: `${partId}-face`,
    faceTriangleIndex: 0,
    baseColor: options.baseColor ?? WHITE,
    textureId: options.textureId ?? null,
    slot: options.slot ?? null,
    positions: positions.map((point) => ({ ...point })) as [Vec3, Vec3, Vec3],
    sourcePositions:
      options.sourcePositions === undefined
        ? (positions.map((point) => ({ ...point })) as [Vec3, Vec3, Vec3])
        : options.sourcePositions,
    sourceUvs: options.sourceUvs ?? uvs,
    uvs,
    visibleArea: 2,
  }
}

interface FaceInput {
  id: string
  vertexIds: string[]
  mapping: WeldFaceMapping
  meshFace?: Face
}

function bakeFace(
  id: string,
  vertexIds: string[],
  fragments: WeldSurfaceFragment[],
  reason: WeldBakeMapping['reason'] = 'mixed-solid-colors',
): FaceInput {
  return {
    id,
    vertexIds,
    mapping: { kind: 'bake', faceId: id, reason, fragments },
    meshFace: {
      id,
      vertexIds: [...vertexIds],
      baseColor: [...fragments[0].baseColor] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    },
  }
}

function solidFaceInput(
  id: string,
  vertexIds: string[],
  color: Rgba,
  fragments: WeldSurfaceFragment[],
): FaceInput {
  return {
    id,
    vertexIds,
    mapping: { kind: 'solid', faceId: id, baseColor: color, fragments },
    meshFace: {
      id,
      vertexIds: [...vertexIds],
      baseColor: [...color] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    },
  }
}

function makeSurfaces(
  vertices: readonly { id: string; position: Vec3 }[],
  faces: readonly FaceInput[],
): WeldSurfaceMappingSuccess {
  let solidCount = 0
  let textureCount = 0
  let bakeCount = 0
  for (const face of faces) {
    if (face.mapping.kind === 'solid') solidCount += 1
    else if (face.mapping.kind === 'texture') textureCount += 1
    else bakeCount += 1
  }
  return {
    ok: true,
    mesh: {
      vertices: vertices.map((vertex) => ({
        id: vertex.id,
        position: { ...vertex.position },
      })),
      faces: faces.map(
        (face) =>
          face.meshFace ?? {
            id: face.id,
            vertexIds: [...face.vertexIds],
            baseColor: [...WHITE] as Rgba,
            textureId: null,
            slot: null,
            uvs: null,
          },
      ),
    },
    mappings: faces.map((face) => face.mapping),
    solidCount,
    textureCount,
    bakeCount,
  }
}

/** Quad corners A(0,0) B(2,0) C(2,2) D(0,2) at z=0, offset by (dx, dy). */
function quad(
  prefix: string,
  dx = 0,
  dy = 0,
  width = 2,
  height = 2,
): {
  vertices: { id: string; position: Vec3 }[]
  ids: string[]
  a: Vec3
  b: Vec3
  c: Vec3
  d: Vec3
  abc: [Vec3, Vec3, Vec3]
  acd: [Vec3, Vec3, Vec3]
} {
  const a = v(dx, dy)
  const b = v(dx + width, dy)
  const c = v(dx + width, dy + height)
  const d = v(dx, dy + height)
  const vertices = [
    { id: `${prefix}-a`, position: a },
    { id: `${prefix}-b`, position: b },
    { id: `${prefix}-c`, position: c },
    { id: `${prefix}-d`, position: d },
  ]
  return {
    vertices,
    ids: vertices.map((vertex) => vertex.id),
    a,
    b,
    c,
    d,
    abc: [a, b, c],
    acd: [a, c, d],
  }
}

function expectOk(result: WeldSurfaceBakeResult) {
  expect(result.ok, result.ok ? '' : result.message).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return result
}

function sheetPixel(texture: TextureRecord, x: number, y: number): Rgba {
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

// ---- Independent samplers (ground truth, not bake internals) ------------------

function barycentric(
  point: Vec3,
  tri: readonly [Vec3, Vec3, Vec3],
): [number, number, number] | null {
  const [a, b, c] = tri
  const v0 = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }
  const v1 = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z }
  const v2 = { x: point.x - a.x, y: point.y - a.y, z: point.z - a.z }
  const dot = (p: Vec3, q: Vec3) => p.x * q.x + p.y * q.y + p.z * q.z
  const d00 = dot(v0, v0)
  const d01 = dot(v0, v1)
  const d11 = dot(v1, v1)
  const denom = d00 * d11 - d01 * d01
  if (denom === 0) return null
  const w1 = (d11 * dot(v2, v0) - d01 * dot(v2, v1)) / denom
  const w2 = (d00 * dot(v2, v1) - d01 * dot(v2, v0)) / denom
  return [1 - w1 - w2, w1, w2]
}

function insideWeights(weights: readonly number[]): boolean {
  return weights.every((weight) => weight >= -1e-6 && weight <= 1 + 1e-6)
}

function sampleTexel(texture: TextureRecord, u: number, vv: number): Rgba {
  const x = Math.min(texture.width - 1, Math.max(0, Math.floor(u * texture.width)))
  const y = Math.min(
    texture.height - 1,
    Math.max(0, Math.floor(vv * texture.height)),
  )
  return sheetPixel(texture, x, y)
}

/** Sample the baked output face the way the renderer would (unlit). */
function sampleOutputFace(
  mesh: Mesh,
  faceId: string,
  point: Vec3,
  textures: readonly TextureRecord[],
): Rgba | null {
  const face = mesh.faces.find((candidate) => candidate.id === faceId)!
  const byId = new Map(mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
  const corners = face.vertexIds.map((id) => byId.get(id)!)
  const normal = faceNormal(corners, 0)!
  for (const tri of triangulateFace(corners, normal)) {
    const positions = tri.map((corner) => corners[corner]) as [Vec3, Vec3, Vec3]
    const weights = barycentric(point, positions)
    if (weights === null || !insideWeights(weights)) continue
    if (face.textureId === null) return [...face.baseColor] as Rgba
    const uvs = tri.map((corner) => face.uvs![corner])
    const u =
      weights[0] * uvs[0].u + weights[1] * uvs[1].u + weights[2] * uvs[2].u
    const vv =
      weights[0] * uvs[0].v + weights[1] * uvs[1].v + weights[2] * uvs[2].v
    const texture = textures.find(
      (candidate) => candidate.id === face.textureId,
    )!
    return sampleTexel(texture, u, vv)
  }
  return null
}

/** Sample surviving source fragments in precedence order (independent). */
function sampleSurviving(
  fragments: readonly WeldSurfaceFragment[],
  point: Vec3,
  textures: readonly TextureRecord[],
): Rgba | null {
  for (const fragment of fragments) {
    const weights = barycentric(point, fragment.positions)
    if (weights === null || !insideWeights(weights)) continue
    if (fragment.textureId === null) return [...fragment.baseColor] as Rgba
    let uvs: readonly [Uv, Uv, Uv]
    let uvWeights = weights
    if (fragment.uvs !== null) {
      uvs = fragment.uvs
    } else {
      const sourceWeights = barycentric(point, fragment.sourcePositions!)
      if (sourceWeights === null) continue
      uvWeights = sourceWeights
      uvs = fragment.sourceUvs!
    }
    const u =
      uvWeights[0] * uvs[0].u + uvWeights[1] * uvs[1].u + uvWeights[2] * uvs[2].u
    const vv =
      uvWeights[0] * uvs[0].v +
      uvWeights[1] * uvs[1].v +
      uvWeights[2] * uvs[2].v
    const texture = textures.find(
      (candidate) => candidate.id === fragment.textureId,
    )!
    return sampleTexel(texture, u, vv)
  }
  return null
}

// ---- Exterior builders for the .8 -> bake integration test ---------------------

function exteriorFrag(
  triangleIndex: number,
  sourceTriangleIndex: number,
  partId: string,
  positions: readonly [Vec3, Vec3, Vec3],
  options: {
    baseColor?: Rgba
    textureId?: string | null
    slot?: number | null
    sourceUvs?: readonly [Uv, Uv, Uv] | null
    uvs?: readonly [Uv, Uv, Uv] | null
  } = {},
): WeldExteriorFragment {
  const source: WeldSourceTriangle = {
    partId,
    faceId: `${partId}-face`,
    faceTriangleIndex: 0,
    cornerIndices: [0, 1, 2],
    sourceVertexIds: ['a', 'b', 'c'],
    baseColor: options.baseColor ?? WHITE,
    textureId: options.textureId ?? null,
    slot: options.slot ?? null,
    uvs: options.sourceUvs ?? null,
  }
  return {
    triangleIndex,
    sourceTriangleIndex,
    source,
    inputVertexIndices: [0, 1, 2],
    positions,
    sourcePositions: positions.map((point) => ({ ...point })) as [Vec3, Vec3, Vec3],
    uvs: options.uvs ?? null,
  }
}

function makeExterior(
  vertices: readonly { id: string; position: Vec3 }[],
  faceId: string,
  vertexIds: string[],
  fragments: WeldExteriorFragment[],
): WeldExteriorSuccess {
  const byId = new Map(vertices.map((vertex) => [vertex.id, vertex.position]))
  const points = vertexIds.map((id) => byId.get(id)!)
  const seen = new Set<number>()
  const sourceTriangleIndices: number[] = []
  for (const fragment of fragments) {
    if (!seen.has(fragment.sourceTriangleIndex)) {
      seen.add(fragment.sourceTriangleIndex)
      sourceTriangleIndices.push(fragment.sourceTriangleIndex)
    }
  }
  return {
    ok: true,
    mesh: {
      vertices: vertices.map((vertex) => ({
        id: vertex.id,
        position: { ...vertex.position },
      })),
      faces: [
        {
          id: faceId,
          vertexIds: [...vertexIds],
          baseColor: [1, 2, 3, 255] as Rgba,
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
    faces: [
      {
        id: faceId,
        vertexIds: [...vertexIds],
        vertexIndices: vertexIds.map((id) =>
          vertices.findIndex((vertex) => vertex.id === id),
        ),
        normal: faceNormal(points, 0)!,
        fragments,
        sourceTriangleIndices,
      },
    ],
    faceCount: 1,
    vertexCount: vertices.length,
    triangleCount: fragments.length,
    signedVolume: 0,
    bounds: { min: v(0, 0), max: v(0, 0) },
    tolerance: 1e-6,
  }
}

// ---- Bake behaviour ------------------------------------------------------------

describe('bakeWeldSurfaces mixed paint', () => {
  it('bakes mixed solid colours across one polygon, preserving both sides', () => {
    const q = quad('q')
    const fragments = [
      surfaceFrag('dest', q.abc, { baseColor: RED }),
      surfaceFrag('other', q.acd, { baseColor: BLUE }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments)],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [], { ownerPartId: 'dest' }),
    )
    expect(result.bakedCount).toBe(1)
    expect(result.textureAdditions).toHaveLength(1)
    const sheet = result.textureAdditions[0]
    expect(sheet.kind).toBe('imported')
    expect(sheet.ownerPartId).toBe('dest')
    expect(sheet.source?.width).toBe(sheet.width)
    const face = result.mesh.faces[0]
    if (face.textureId === null) throw new Error('expected baked mapped face')
    expect(face.textureId).toBe(sheet.id)
    expect(face.slot).toBe(0)
    expect(face.uvs).toHaveLength(4)
    expect(result.islands[0]).toMatchObject({
      faceId: 'q-face',
      reason: 'mixed-solid-colors',
      slot: 0,
      islandSize: { width: 32, height: 32 },
    })

    const all = [...result.textureAdditions]
    // Probes well away from the A-C diagonal seam (one-output-texel margin
    // is far exceeded at these points).
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.5), all)).toEqual(RED)
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.5, 1.5), all)).toEqual(BLUE)
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.5), all)).toEqual(
      sampleSurviving(fragments, v(1.5, 0.5), []),
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.5, 1.5), all)).toEqual(
      sampleSurviving(fragments, v(0.5, 1.5), []),
    )
    // The placeholder input face is untouched.
    expect(surfaces.mesh.faces[0].textureId).toBeNull()
  })

  it('bakes mixed source sheets, keeping each side on its own texture', () => {
    const q = quad('q')
    const texA = gridTexture('tex-a')
    const texB = patternTexture('tex-b', 4, 4, (x, y) => [
      200 - x * 30,
      30 + y * 50,
      x + y * 7,
      255,
    ])
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [uvA, uvB, uvC],
      }),
      surfaceFrag('other', q.acd, {
        textureId: 'tex-b',
        slot: 0,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'mixed-textures')],
    )
    const bytesA = texA.pixels.slice()
    const bytesB = texB.pixels.slice()
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [texA, texB], {
        ownerPartId: 'dest',
        minimumIslandSize: 16,
      }),
    )
    const all = [texA, texB, ...result.textureAdditions]
    // Probes sit at centres of 16px-island texels well inside each half:
    // (1.6875, 0.6875) maps to tex-a texel(3,1); (0.6875, 1.6875) to
    // tex-b texel(1,3). Both are far from the A-C diagonal and from every
    // source texel boundary.
    expect(
      sampleOutputFace(result.mesh, 'q-face', v(1.6875, 0.6875), all),
    ).toEqual(texel(3, 1))
    expect(
      sampleOutputFace(result.mesh, 'q-face', v(0.6875, 1.6875), all),
    ).toEqual([200 - 1 * 30, 30 + 3 * 50, 1 + 3 * 7, 255])
    expect(
      sampleOutputFace(result.mesh, 'q-face', v(1.6875, 0.6875), all),
    ).toEqual(sampleSurviving(fragments, v(1.6875, 0.6875), all))
    expect(
      sampleOutputFace(result.mesh, 'q-face', v(0.6875, 1.6875), all),
    ).toEqual(sampleSurviving(fragments, v(0.6875, 1.6875), all))
    expect(texA.pixels).toEqual(bytesA)
    expect(texB.pixels).toEqual(bytesB)
  })

  it('bakes solid plus textured fragments without bleeding across the seam', () => {
    const q = quad('q')
    const texA = gridTexture('tex-a')
    const uvA = { u: 0, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const fragments = [
      surfaceFrag('dest', q.abc, { baseColor: RED }),
      surfaceFrag('dest', q.acd, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'mixed-solid-and-textured')],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [texA], { ownerPartId: 'dest' }),
    )
    const all = [texA, ...result.textureAdditions]
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.5), all)).toEqual(RED)
    // Centre of the island texel whose source texel is (1,3).
    expect(
      sampleOutputFace(result.mesh, 'q-face', v(0.53125, 1.53125), all),
    ).toEqual(texel(1, 3))
  })

  it('samples with nearest and clamp semantics for UVs outside 0-1', () => {
    const q = quad('q')
    const texA = gridTexture('tex-a')
    const uvA = { u: -0.5, v: -0.5 }
    const uvB = { u: 1.5, v: -0.5 }
    const uvC = { u: 1.5, v: 1.5 }
    const uvD = { u: -0.5, v: 1.5 }
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [uvA, uvB, uvC],
      }),
      surfaceFrag('dest', q.acd, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'incompatible-uv-mapping')],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [texA], { ownerPartId: 'dest' }),
    )
    const all = [texA, ...result.textureAdditions]
    // uv approx (1.3, -0.2): clamped to texel (3, 0).
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.8, 0.3), all)).toEqual(
      texel(3, 0),
    )
    // uv approx (-0.3, 1.3): clamped to texel (0, 3).
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.2, 1.8), all)).toEqual(
      texel(0, 3),
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.8, 0.3), all)).toEqual(
      sampleSurviving(fragments, v(1.8, 0.3), all),
    )
  })

  it('never paints removed interior paint: only surviving fragments are sampled', () => {
    const q = quad('q')
    const fragments = [
      surfaceFrag('dest', q.abc, { baseColor: RED }),
      surfaceFrag('dest', q.acd, { baseColor: BLUE }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments)],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [], { ownerPartId: 'dest' }),
    )
    const sheet = result.textureAdditions[0]
    const rect = result.islands[0].sheetRect
    const seen = new Set<string>()
    for (let y = rect.y; y < rect.y + rect.height; y += 1) {
      for (let x = rect.x; x < rect.x + rect.width; x += 1) {
        seen.add(sheetPixel(sheet, x, y).join(','))
      }
    }
    expect([...seen].sort()).toEqual(
      [[...RED].join(','), [...BLUE].join(',')].sort(),
    )
    expect(seen.has(INTERIOR.join(','))).toBe(false)
    expect(seen.has(GREEN.join(','))).toBe(false)
  })
})

describe('bakeWeldSurfaces island sizing from texel density', () => {
  it('sizes islands from anisotropic source texel density', () => {
    // Rectangle 2 x 1 m mapped onto a 128 x 16 texture: 64 texels/m along x,
    // 16 texels/m along y.
    const q = quad('r', 0, 0, 2, 1)
    const bigTexel = (x: number, y: number): Rgba => [
      x,
      y * 16,
      x + y,
      255,
    ]
    const tex = patternTexture('tex-big', 128, 16, bigTexel)
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-big',
        slot: 0,
        uvs: [uvA, uvB, uvC],
      }),
      surfaceFrag('dest', q.acd, {
        textureId: 'tex-big',
        slot: 0,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('r-face', q.ids, fragments, 'incompatible-uv-mapping')],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [tex], {
        ownerPartId: 'dest',
        minimumIslandSize: 2,
      }),
    )
    const island = result.islands[0]
    expect(island.islandSize).toEqual({ width: 128, height: 16 })
    expect(island.sourceDensity).toEqual({ x: 64, y: 16 })
    expect(island.effectiveDensity.x).toBeCloseTo(64, 9)
    expect(island.effectiveDensity.y).toBeCloseTo(16, 9)

    const all = [tex, ...result.textureAdditions]
    // Probes at island texel centres (33,4) and (97,12), half a texel from
    // every source texel boundary.
    expect(
      sampleOutputFace(result.mesh, 'r-face', v(0.5234375, 0.28125), all),
    ).toEqual(bigTexel(33, 4))
    expect(
      sampleOutputFace(result.mesh, 'r-face', v(1.5234375, 0.78125), all),
    ).toEqual(bigTexel(97, 12))
  })

  it('takes the maximum density across mixed source sheets', () => {
    const q = quad('q')
    const texSmall = gridTexture('tex-small')
    const texWide = patternTexture('tex-wide', 64, 16, (x, y) => [
      x * 4,
      y * 16,
      x + y,
      255,
    ])
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    // abc on the 4x4 texture over a 2x2 quad: density 2 texels/m per axis.
    // acd on tex-wide (64x16): du/dx = 32, dv/dx = 0 and du/dy = 0,
    // dv/dy = 8, so density x is 32 texels/m and density y is 8. Max wins.
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-small',
        slot: 0,
        uvs: [uvA, uvB, uvC],
      }),
      surfaceFrag('other', q.acd, {
        textureId: 'tex-wide',
        slot: 0,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'mixed-textures')],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [texSmall, texWide], {
        ownerPartId: 'dest',
        minimumIslandSize: 2,
      }),
    )
    const island = result.islands[0]
    expect(island.sourceDensity.x).toBeCloseTo(32, 9)
    expect(island.sourceDensity.y).toBeCloseTo(8, 9)
    expect(island.islandSize.width).toBe(64)
    expect(island.islandSize.height).toBe(16)
  })
})

describe('bakeWeldSurfaces sheet packing', () => {
  it('fills gutters from island edges so neighbouring paint cannot bleed', () => {
    const red = quad('red', 0, 0)
    const blue = quad('blue', 10, 0)
    const redFragments = [
      surfaceFrag('dest', red.abc, { baseColor: RED }),
      surfaceFrag('dest', red.acd, { baseColor: RED }),
    ]
    const blueFragments = [
      surfaceFrag('dest', blue.abc, { baseColor: BLUE }),
      surfaceFrag('dest', blue.acd, { baseColor: BLUE }),
    ]
    const surfaces = makeSurfaces(red.vertices.concat(blue.vertices), [
      bakeFace('red-face', red.ids, redFragments),
      bakeFace('blue-face', blue.ids, blueFragments),
    ])
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [], {
        ownerPartId: 'dest',
        gutter: 2,
        minimumIslandSize: 16,
      }),
    )
    const sheet = result.textureAdditions[0]
    const byFace = new Map(
      result.islands.map((island) => [island.faceId, island]),
    )
    const redIsland = byFace.get('red-face')!
    const blueIsland = byFace.get('blue-face')!

    // Every gutter pixel around each (uniform) island replicates that
    // island's edge colour, never the neighbouring island's.
    const expectGutter = (rect: typeof redIsland.sheetRect, color: Rgba) => {
      for (let y = rect.y - 2; y < rect.y + rect.height + 2; y += 1) {
        for (let x = rect.x - 2; x < rect.x + rect.width + 2; x += 1) {
          const inside =
            x >= rect.x &&
            x < rect.x + rect.width &&
            y >= rect.y &&
            y < rect.y + rect.height
          if (inside) continue
          expect(sheetPixel(sheet, x, y)).toEqual(color)
        }
      }
    }
    expectGutter(redIsland.sheetRect, RED)
    expectGutter(blueIsland.sheetRect, BLUE)

    // Interiors are separated by at least both gutters (2 px each side).
    const horizontalGap =
      Math.max(
        blueIsland.sheetRect.x - (redIsland.sheetRect.x + redIsland.sheetRect.width),
        redIsland.sheetRect.x -
          (blueIsland.sheetRect.x + blueIsland.sheetRect.width),
      )
    const verticalGap =
      Math.max(
        blueIsland.sheetRect.y - (redIsland.sheetRect.y + redIsland.sheetRect.height),
        redIsland.sheetRect.y -
          (blueIsland.sheetRect.y + blueIsland.sheetRect.height),
      )
    expect(Math.max(horizontalGap, verticalGap)).toBeGreaterThanOrEqual(4)
  })

  it('preserves unrelated textures and direct mappings byte-for-byte', () => {
    const bakeQuad = quad('bake', 0, 0)
    const directQuad = quad('direct', 10, 0)
    const texA = gridTexture('tex-a')
    const unrelated = patternTexture('tex-unrelated', 2, 2, (x, y) => [
      x * 100 + 7,
      y * 100 + 9,
      42,
      255,
    ])
    const unrelatedBytes = unrelated.pixels.slice()
    const texABytes = texA.pixels.slice()
    const directUvs = [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ]
    const directFragments = [
      surfaceFrag('dest', directQuad.abc, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [directUvs[0], directUvs[1], directUvs[2]],
      }),
      surfaceFrag('dest', directQuad.acd, {
        textureId: 'tex-a',
        slot: 0,
        uvs: [directUvs[0], directUvs[2], directUvs[3]],
      }),
    ]
    const bakeFragments = [
      surfaceFrag('dest', bakeQuad.abc, { baseColor: RED }),
      surfaceFrag('dest', bakeQuad.acd, { baseColor: BLUE }),
    ]
    const surfaces = makeSurfaces(
      bakeQuad.vertices.concat(directQuad.vertices),
      [
        bakeFace('bake-face', bakeQuad.ids, bakeFragments),
        {
          id: 'direct-face',
          vertexIds: directQuad.ids,
          mapping: {
            kind: 'texture',
            faceId: 'direct-face',
            textureId: 'tex-a',
            slot: 0,
            baseColor: WHITE,
            uvs: directUvs,
            fragments: directFragments,
          },
          meshFace: {
            id: 'direct-face',
            vertexIds: [...directQuad.ids],
            baseColor: [...WHITE] as Rgba,
            textureId: 'tex-a',
            slot: 0,
            uvs: directUvs.map((uv) => ({ ...uv })),
          },
        },
      ],
    )
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [texA, unrelated], { ownerPartId: 'dest' }),
    )
    // Unrelated and source pixels stay identical; additions are new records.
    expect(unrelated.pixels).toEqual(unrelatedBytes)
    expect(texA.pixels).toEqual(texABytes)
    expect(result.textureAdditions.map((texture) => texture.id)).not.toContain(
      'tex-unrelated',
    )
    expect(result.textureAdditions.map((texture) => texture.id)).not.toContain(
      'tex-a',
    )
    // Direct face passes through with identical paint mapping...
    const direct = result.mesh.faces.find((face) => face.id === 'direct-face')!
    expect(direct).toEqual(surfaces.mesh.faces[1])
    // ...but as a copy, so mutating the result cannot rewrite the input.
    if (direct.textureId === null) throw new Error('expected mapped direct face')
    direct.uvs[0].u = 99
    expect(surfaces.mesh.faces[1].textureId).not.toBeNull()
    if (surfaces.mesh.faces[1].textureId === null) throw new Error('snap')
    expect(surfaces.mesh.faces[1].uvs![0].u).toBe(0)
    // Writing into the sheet cannot alias source bytes either.
    const sheet = result.textureAdditions[0]
    sheet.pixels[0] = 123
    expect(texA.pixels).toEqual(texABytes)
  })

  it('returns an unchanged copy and no texture when nothing needs baking', () => {
    const q = quad('q')
    const color: Rgba = [10, 20, 30, 255]
    const fragments = [
      surfaceFrag('dest', q.abc, { baseColor: color }),
      surfaceFrag('dest', q.acd, { baseColor: color }),
    ]
    const surfaces = makeSurfaces(q.vertices, [
      solidFaceInput('q-face', q.ids, color, fragments),
    ])
    const result = expectOk(
      bakeWeldSurfaces(surfaces, [], { ownerPartId: 'dest' }),
    )
    expect(result.bakedCount).toBe(0)
    expect(result.textureAdditions).toEqual([])
    expect(result.sheetTextureId).toBeNull()
    expect(result.mesh.faces[0]).toEqual(surfaces.mesh.faces[0])
    expect(result.mesh.faces[0]).not.toBe(surfaces.mesh.faces[0])
  })
})

describe('bakeWeldSurfaces failures are atomic', () => {
  function twoSolidBakes(): {
    surfaces: WeldSurfaceMappingSuccess
    vertices: ReturnType<typeof quad>['vertices']
  } {
    const red = quad('red', 0, 0)
    const blue = quad('blue', 10, 0)
    const surfaces = makeSurfaces(red.vertices.concat(blue.vertices), [
      bakeFace('red-face', red.ids, [
        surfaceFrag('dest', red.abc, { baseColor: RED }),
        surfaceFrag('dest', red.acd, { baseColor: BLUE }),
      ]),
      bakeFace('blue-face', blue.ids, [
        surfaceFrag('dest', blue.abc, { baseColor: BLUE }),
        surfaceFrag('dest', blue.acd, { baseColor: RED }),
      ]),
    ])
    return { surfaces, vertices: red.vertices.concat(blue.vertices) }
  }

  it('returns typed overflow with no partial mesh or texture (maxAxis)', () => {
    const { surfaces } = twoSolidBakes()
    const before = JSON.stringify(surfaces.mesh)
    const result = bakeWeldSurfaces(surfaces, [{ ...gridTexture(), id: 'tex-a' }], {
      ownerPartId: 'dest',
      minimumIslandSize: 32,
      maxAxis: 16,
    })
    expect(result.ok).toBe(false)
    if (result.ok || result.code !== 'overflow') {
      throw new Error('expected overflow')
    }
    expect(result.required.width).toBeGreaterThan(16)
    expect(result.limits).toEqual({ maxAxis: 16, maxPixels: 8_388_608 })
    expect(result).not.toHaveProperty('mesh')
    expect(result).not.toHaveProperty('textureAdditions')
    expect(JSON.stringify(surfaces.mesh)).toBe(before)
  })

  it('returns typed overflow with no partial output (maxPixels)', () => {
    const { surfaces } = twoSolidBakes()
    const result = bakeWeldSurfaces(surfaces, [], {
      ownerPartId: 'dest',
      minimumIslandSize: 32,
      maxAxis: 512,
      maxPixels: 100,
    })
    expect(result.ok).toBe(false)
    if (result.ok || result.code !== 'overflow') {
      throw new Error('expected overflow')
    }
    expect(result.required.width * result.required.height).toBeGreaterThan(100)
    expect(result).not.toHaveProperty('mesh')
  })

  it('fails before sampling when a surviving fragment texture is missing', () => {
    const q = quad('q')
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-missing',
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
        ],
      }),
      surfaceFrag('dest', q.acd, { baseColor: RED }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'mixed-solid-and-textured')],
    )
    const before = JSON.stringify(surfaces.mesh)
    const result = bakeWeldSurfaces(surfaces, [], { ownerPartId: 'dest' })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected missing texture failure')
    expect(result.code).toBe('missing-texture')
    if (result.code === 'missing-texture') {
      expect(result.textureId).toBe('tex-missing')
      expect(result.faceId).toBe('q-face')
    }
    expect(result).not.toHaveProperty('mesh')
    expect(JSON.stringify(surfaces.mesh)).toBe(before)
  })

  it('fails typed when a textured fragment has no usable UV mapping', () => {
    const q = quad('q')
    const fragments = [
      surfaceFrag('dest', q.abc, {
        textureId: 'tex-a',
        slot: 0,
        uvs: null,
        sourcePositions: null,
        sourceUvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
        ],
      }),
      surfaceFrag('dest', q.acd, { baseColor: RED }),
    ]
    const surfaces = makeSurfaces(
      q.vertices,
      [bakeFace('q-face', q.ids, fragments, 'mixed-solid-and-textured')],
    )
    const result = bakeWeldSurfaces(surfaces, [gridTexture()], {
      ownerPartId: 'dest',
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected unsupported UV failure')
    expect(result.code).toBe('unsupported-uv')
    expect(result).not.toHaveProperty('mesh')
  })
})

describe('bakeWeldSurfaces consuming committed classifications (.8)', () => {
  it('bakes the .8 bake request and drops the fully covered interior fragment', () => {
    const q = quad('q')
    // Destination red/blue halves; a green competitor coincides exactly with
    // both and is fully covered, so .8 drops it (interior/covered paint).
    const exterior = makeExterior(q.vertices, 'q-face', q.ids, [
      exteriorFrag(0, 10, 'other', q.abc, { baseColor: GREEN }),
      exteriorFrag(1, 11, 'other', q.acd, { baseColor: GREEN }),
      exteriorFrag(2, 12, 'dest', q.abc, { baseColor: RED }),
      exteriorFrag(3, 13, 'dest', q.acd, { baseColor: BLUE }),
    ])
    const mapped = mapWeldExteriorSurfaces(exterior, {
      destinationPartId: 'dest',
    })
    if (!mapped.ok) throw new Error(mapped.message)
    expect(mapped.bakeCount).toBe(1)
    const mapping = mapped.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping from .8')
    expect(mapping.fragments.map((fragment) => fragment.partId)).toEqual([
      'dest',
      'dest',
    ])

    const result = expectOk(
      bakeWeldSurfaces(mapped, [], { ownerPartId: 'dest' }),
    )
    const sheet = result.textureAdditions[0]
    const rect = result.islands[0].sheetRect
    const seen = new Set<string>()
    for (let y = rect.y; y < rect.y + rect.height; y += 1) {
      for (let x = rect.x; x < rect.x + rect.width; x += 1) {
        seen.add(sheetPixel(sheet, x, y).join(','))
      }
    }
    expect(seen.has(GREEN.join(','))).toBe(false)
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.5), [sheet])).toEqual(
      RED,
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.5, 1.5), [sheet])).toEqual(
      BLUE,
    )
  })
})

describe('bakeWeldSurfaces camper integration', () => {
  it('bakes the marked camper seam into one polygon per side, preserving surviving paint', () => {
    const document = createCamperWeldDocument()
    const prepared = prepareWeldOperands(
      document,
      [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID],
      CAMPER_SADDLE_ID,
    )
    if (!prepared.ok) throw new Error('camper fixture must prepare successfully')
    const union = unionWeldOperands(api, prepared.operands, prepared.tolerance)
    if (!union.ok) throw new Error(union.message)
    const exterior = reconstructWeldExteriorFromUnion(
      union,
      prepared.sourceTriangles,
      {
        idPrefix: CAMPER_SADDLE_ID,
        destinationPartId: CAMPER_SADDLE_ID,
        sourceTrianglePositions:
          collectWeldSourceTrianglePositions(prepared.operands),
      },
    )
    if (!exterior.ok) throw new Error(exterior.message)
    const mapped = mapWeldExteriorSurfaces(exterior, {
      destinationPartId: CAMPER_SADDLE_ID,
    })
    if (!mapped.ok) throw new Error(mapped.message)
    // The marked seam: both L-shaped side polygons (faces 0 and 5 in the
    // reconstruction) merge saddle paint with seat-back paint and are the
    // only bake requests; the textured seat front stays a direct mapping.
    const bakeMappings = mapped.mappings.filter(
      (mapping) => mapping.kind === 'bake',
    )
    expect(bakeMappings.map((mapping) => mapping.faceId)).toEqual([
      `${CAMPER_SADDLE_ID}-face-0`,
      `${CAMPER_SADDLE_ID}-face-5`,
    ])
    expect(
      bakeMappings.every((mapping) => mapping.reason === 'mixed-solid-colors'),
    ).toBe(true)
    expect(mapped.textureCount).toBe(1)

    const sourceBytes = document.textures.map((texture) =>
      texture.pixels.slice(),
    )
    const result = expectOk(
      bakeWeldSurfaces(mapped, document.textures, {
        ownerPartId: CAMPER_SADDLE_ID,
      }),
    )
    expect(result.bakedCount).toBe(2)
    expect(result.islands.map((island) => island.faceId)).toEqual([
      `${CAMPER_SADDLE_ID}-face-0`,
      `${CAMPER_SADDLE_ID}-face-5`,
    ])
    expect(result.mesh.faces).toHaveLength(10)
    // Source textures (still needed by the direct seat front) are untouched.
    document.textures.forEach((texture, index) => {
      expect(texture.pixels).toEqual(sourceBytes[index])
    })
    const saddle: Rgba = [...CAMPER_SADDLE_COLOR] as Rgba
    const seat: Rgba = [...CAMPER_SEAT_COLOR] as Rgba
    const sheet = result.textureAdditions[0]
    expect(sheet.ownerPartId).toBe(CAMPER_SADDLE_ID)
    // No interior or seat-front texture colour bleeds into the side islands:
    // every island pixel is one of the two surviving solid colours.
    for (const island of result.islands) {
      const rect = island.sheetRect
      for (let y = rect.y; y < rect.y + rect.height; y += 1) {
        for (let x = rect.x; x < rect.x + rect.width; x += 1) {
          const pixel = sheetPixel(sheet, x, y).join(',')
          expect(pixel === saddle.join(',') || pixel === seat.join(',')).toBe(
            true,
          )
        }
      }
    }

    // Independent probes in destination-local coordinates (the exterior is
    // reconstructed in the saddle frame). On each side polygon the saddle
    // rectangle sits around (y=0, z=0.2) and the surviving seat-back strip
    // around (y=2, z=-0.44); both points sit inside output texels that lie
    // wholly within their region, far from the seam boundary.
    const allTextures = [...document.textures, ...result.textureAdditions]
    for (const mapping of bakeMappings) {
      const x = mapping.faceId.endsWith('-face-0') ? -0.5 : 0.5
      const saddleProbe = v(x, 0, 0.2)
      const seatProbe = v(x, 2, -0.44)
      expect(
        sampleSurviving(mapping.fragments, saddleProbe, document.textures),
      ).toEqual(saddle)
      expect(
        sampleSurviving(mapping.fragments, seatProbe, document.textures),
      ).toEqual(seat)
      expect(
        sampleOutputFace(result.mesh, mapping.faceId, saddleProbe, allTextures),
      ).toEqual(saddle)
      expect(
        sampleOutputFace(result.mesh, mapping.faceId, seatProbe, allTextures),
      ).toEqual(seat)
    }
    // The direct textured face passes through with its .8 mapping intact.
    const directIndex = mapped.mappings.findIndex(
      (mapping) => mapping.kind === 'texture',
    )
    expect(result.mesh.faces[directIndex]).toEqual(
      mapped.mesh.faces[directIndex],
    )
  })
})

describe('bakeWeldSurfaces instrumentation, slivers and partial coverage', () => {
  function texturedQuad(
    color: Rgba = RED,
  ): {
    surfaces: WeldSurfaceMappingSuccess
    textures: TextureRecord[]
  } {
    const q = quad('q')
    const tex = gridTexture('tex-a')
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const fragments = [
      surfaceFrag('dest', q.abc, {
        baseColor: color,
        textureId: 'tex-a',
        slot: 0,
        uvs: [uvA, uvB, uvC],
      }),
      surfaceFrag('dest', q.acd, {
        baseColor: BLUE,
        uvs: [uvA, uvC, uvD],
      }),
    ]
    return {
      surfaces: makeSurfaces(q.vertices, [
        bakeFace(
          'q-face',
          q.ids,
          fragments,
          'mixed-solid-and-textured',
        ),
      ]),
      textures: [tex],
    }
  }

  it('reports deterministic counters and phase timings for a textured seam', () => {
    const { surfaces, textures } = texturedQuad()
    const first = bakeWeldSurfacesWithMetrics(surfaces, textures, {
      ownerPartId: 'dest',
      gutter: 2,
      minimumIslandSize: 16,
    })
    const second = bakeWeldSurfacesWithMetrics(surfaces, textures, {
      ownerPartId: 'dest',
      gutter: 2,
      minimumIslandSize: 16,
    })
    expect(first.result.ok).toBe(true)
    expect(second.result.ok).toBe(true)
    if (!first.result.ok || !second.result.ok) return

    // Counters are deterministic across identical calls.
    expect(second.metrics.counters).toEqual(first.metrics.counters)
    expect(first.metrics.counters.bakeFaces).toBe(1)
    expect(first.metrics.counters.rasterizedIslands).toBe(1)
    expect(first.metrics.counters.rasterizedTexels).toBe(
      (first.result.islands[0].islandSize.width) *
        (first.result.islands[0].islandSize.height),
    )
    expect(first.metrics.counters.sampledTexels).toBeGreaterThan(0)
    expect(
      first.metrics.counters.sampledTexels +
        first.metrics.counters.nearestFillTexels,
    ).toBe(first.metrics.counters.rasterizedTexels)
    expect(first.metrics.counters.texturedFragments).toBe(1)
    expect(first.metrics.counters.gutterTexels).toBeGreaterThan(0)
    expect(first.metrics.counters.sheetWidth).toBe(first.result.sheet!.width)
    expect(first.metrics.counters.sheetHeight).toBe(first.result.sheet!.height)
    expect(first.metrics.counters.sheetBytes).toBe(
      first.result.sheet!.width * first.result.sheet!.height * 4,
    )
    for (const key of Object.keys(first.metrics.phases) as Array<
      keyof typeof first.metrics.phases
    >) {
      expect(Number.isFinite(first.metrics.phases[key])).toBe(true)
      expect(first.metrics.phases[key]).toBeGreaterThanOrEqual(0)
    }
    // The sheet pixels are byte-identical across repeated calls.
    expect([...first.result.textureAdditions[0].pixels]).toEqual([
      ...second.result.textureAdditions[0].pixels,
    ])
  })

  it('counts partial coverage and fills uncovered texels from the nearest covered texel', () => {
    const q = quad('q')
    // Only the lower-right half of the quad is visible; the rest of the
    // polygon is uncovered and must be filled by the nearest-texel spread.
    const fragments = [surfaceFrag('dest', q.abc, { baseColor: RED })]
    const surfaces = makeSurfaces(q.vertices, [
      bakeFace('q-face', q.ids, fragments),
    ])
    const baked = bakeWeldSurfacesWithMetrics(surfaces, [], {
      ownerPartId: 'dest',
      minimumIslandSize: 16,
    })
    expect(baked.result.ok).toBe(true)
    if (!baked.result.ok) return
    expect(baked.metrics.counters.partialCoverageIslands).toBe(1)
    expect(baked.metrics.counters.sliverFallbackIslands).toBe(0)
    expect(baked.metrics.counters.sampledTexels).toBeGreaterThan(0)
    expect(baked.metrics.counters.nearestFillTexels).toBeGreaterThan(0)
    expect(
      baked.metrics.counters.sampledTexels +
        baked.metrics.counters.nearestFillTexels,
    ).toBe(baked.metrics.counters.rasterizedTexels)
    const sheet = baked.result.textureAdditions[0]
    const rect = baked.result.islands[0].sheetRect
    expect(
      sheetPixel(sheet, rect.x + 2, rect.y + rect.height - 3),
    ).toEqual(RED)
  })

  it('counts the sliver fallback when no texel centre lands inside a fragment', () => {
    const q = quad('q')
    // Tiny triangle around the quad centre; the 16px island grid has no
    // texel centre inside it, so the nearest-fragment fallback samples all
    // texels from the closest point on the fragment.
    const tiny: [Vec3, Vec3, Vec3] = [
      v(0.995, 0.995),
      v(1.0, 0.995),
      v(0.995, 1.0),
    ]
    const surfaces = makeSurfaces(q.vertices, [
      bakeFace('q-face', q.ids, [surfaceFrag('dest', tiny, { baseColor: BLUE })]),
    ])
    const baked = bakeWeldSurfacesWithMetrics(surfaces, [], {
      ownerPartId: 'dest',
      minimumIslandSize: 16,
    })
    expect(baked.result.ok).toBe(true)
    if (!baked.result.ok) return
    expect(baked.metrics.counters.sliverFallbackIslands).toBe(1)
    expect(baked.metrics.counters.partialCoverageIslands).toBe(0)
    expect(baked.metrics.counters.sampledTexels).toBe(
      baked.metrics.counters.rasterizedTexels,
    )
    expect(baked.metrics.counters.nearestFillTexels).toBe(0)
    const sheet = baked.result.textureAdditions[0]
    const rect = baked.result.islands[0].sheetRect
    for (let y = rect.y; y < rect.y + rect.height; y += 1) {
      for (let x = rect.x; x < rect.x + rect.width; x += 1) {
        expect(sheetPixel(sheet, x, y)).toEqual(BLUE)
      }
    }
  })

  it('cancels cleanly at every bake phase without returning partial output', () => {
    const phases = ['plan', 'raster', 'gutter', 'assemble'] as const
    for (const target of phases) {
      const { surfaces, textures } = texturedQuad()
      const controller = new AbortController()
      const seen: string[] = []
      const baked = bakeWeldSurfacesWithMetrics(surfaces, textures, {
        ownerPartId: 'dest',
        signal: controller.signal,
        onPhase: (phase) => {
          seen.push(phase)
          if (phase === target) controller.abort()
        },
      })
      expect(baked.result).toMatchObject({
        ok: false,
        code: 'cancelled',
        message: expect.stringMatching(/cancelled/u),
      })
      expect(seen).toContain(target)
      expect(baked.metrics.phases.totalMs).toBeGreaterThanOrEqual(0)
    }
  })
})
