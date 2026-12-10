import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import type {
  Mesh,
  Rgba,
  TextureRecord,
  Uv,
  Vec3,
} from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { prepareWeldOperands, type WeldSourceTriangle } from '../editor/weldOperands'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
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
  evaluateWeldFragmentUv,
  findVisibleWeldFragment,
  mapWeldExteriorSurfaces,
  sampleWeldFragmentColor,
  type WeldSurfaceFragment,
} from './weldSurfaceMapping'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const RED: Rgba = [255, 0, 0, 255]
const BLUE: Rgba = [0, 0, 255, 255]
const WHITE: Rgba = [255, 255, 255, 255]

function v(x: number, y: number, z = 0): Vec3 {
  return { x, y, z }
}

/** 4x4 texture whose texel (x, y) is a hand-computable distinct colour. */
function gridTexture(id = 'tex-a'): TextureRecord {
  const pixels = new Uint8Array(4 * 4 * 4)
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const offset = (y * 4 + x) * 4
      pixels[offset] = x * 40 + 10
      pixels[offset + 1] = y * 40 + 20
      pixels[offset + 2] = x * 4 + y
      pixels[offset + 3] = 255
    }
  }
  return { id, ownerPartId: 'part-owner', width: 4, height: 4, pixels }
}

function texel(x: number, y: number): Rgba {
  return [x * 40 + 10, y * 40 + 20, x * 4 + y, 255]
}

interface FragOptions {
  faceId?: string
  baseColor?: Rgba
  textureId?: string | null
  slot?: number | null
  sourceUvs?: readonly [Uv, Uv, Uv] | null
  uvs?: readonly [Uv, Uv, Uv] | null
  sourcePositions?: readonly [Vec3, Vec3, Vec3] | null | 'positions'
}

function frag(
  triangleIndex: number,
  sourceTriangleIndex: number,
  partId: string,
  positions: readonly [Vec3, Vec3, Vec3],
  options: FragOptions = {},
): WeldExteriorFragment {
  const source: WeldSourceTriangle = {
    partId,
    faceId: options.faceId ?? `${partId}-face`,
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
    sourcePositions:
      options.sourcePositions === 'positions' || options.sourcePositions === undefined
        ? positions.map((point) => ({ ...point })) as [Vec3, Vec3, Vec3]
        : options.sourcePositions,
    uvs: options.uvs ?? null,
  }
}

interface FaceSpec {
  id: string
  vertexIds: string[]
  fragments: WeldExteriorFragment[]
}

function makeExterior(
  vertices: readonly { id: string; position: Vec3 }[],
  specs: FaceSpec[],
): WeldExteriorSuccess {
  const byId = new Map(vertices.map((vertex) => [vertex.id, vertex.position]))
  const faces = specs.map((spec) => {
    const points = spec.vertexIds.map((id) => byId.get(id)!)
    const seen = new Set<number>()
    const sourceTriangleIndices: number[] = []
    for (const fragment of spec.fragments) {
      if (!seen.has(fragment.sourceTriangleIndex)) {
        seen.add(fragment.sourceTriangleIndex)
        sourceTriangleIndices.push(fragment.sourceTriangleIndex)
      }
    }
    return {
      id: spec.id,
      vertexIds: [...spec.vertexIds],
      vertexIndices: spec.vertexIds.map((id) =>
        vertices.findIndex((vertex) => vertex.id === id),
      ),
      normal: faceNormal(points, 0)!,
      fragments: spec.fragments,
      sourceTriangleIndices,
    }
  })
  return {
    ok: true,
    mesh: {
      vertices: vertices.map((vertex) => ({
        id: vertex.id,
        position: { ...vertex.position },
      })),
      faces: specs.map((spec) => ({
        id: spec.id,
        vertexIds: [...spec.vertexIds],
        baseColor: [1, 2, 3, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      })),
    },
    faces,
    faceCount: specs.length,
    vertexCount: vertices.length,
    triangleCount: specs.reduce((sum, spec) => sum + spec.fragments.length, 0),
    signedVolume: 0,
    bounds: { min: v(0, 0), max: v(0, 0) },
    tolerance: 1e-6,
  }
}

/** Quad A(0,0) B(2,0) C(2,2) D(0,2) at z=0, offset in x by `dx` / id prefix. */
function quadSpec(
  prefix: string,
  dx: number,
  fragments: WeldExteriorFragment[],
): { vertices: { id: string; position: Vec3 }[]; spec: FaceSpec } {
  const vertices = [
    { id: `${prefix}-a`, position: v(dx, 0) },
    { id: `${prefix}-b`, position: v(dx + 2, 0) },
    { id: `${prefix}-c`, position: v(dx + 2, 2) },
    { id: `${prefix}-d`, position: v(dx, 2) },
  ]
  return {
    vertices,
    spec: {
      id: `${prefix}-face`,
      vertexIds: vertices.map((vertex) => vertex.id),
      fragments,
    },
  }
}

function quadTriangles(dx: number): {
  abc: [Vec3, Vec3, Vec3]
  acd: [Vec3, Vec3, Vec3]
  a: Vec3
  b: Vec3
  c: Vec3
  d: Vec3
} {
  const a = v(dx, 0)
  const b = v(dx + 2, 0)
  const c = v(dx + 2, 2)
  const d = v(dx, 2)
  return { abc: [a, b, c], acd: [a, c, d], a, b, c, d }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

// ---- Independent test-local samplers (ground-truth conventions) ------------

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
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

/** Sample an output document face the way the renderer would (unlit). */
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

/** Sample one source surface fragment the bake stage would (unlit). */
function sampleSourceFragment(
  fragment: WeldSurfaceFragment,
  point: Vec3,
  textures: readonly TextureRecord[],
): Rgba | null {
  const weights = barycentric(point, fragment.positions)
  if (weights === null || !insideWeights(weights)) return null
  if (fragment.textureId === null) return [...fragment.baseColor] as Rgba
  const uvs = fragment.uvs ?? fragment.sourceUvs!
  const positions = fragment.uvs !== null ? fragment.positions : fragment.sourcePositions!
  const sourceWeights = barycentric(point, positions)!
  const u =
    sourceWeights[0] * uvs[0].u +
    sourceWeights[1] * uvs[1].u +
    sourceWeights[2] * uvs[2].u
  const vv =
    sourceWeights[0] * uvs[0].v +
    sourceWeights[1] * uvs[1].v +
    sourceWeights[2] * uvs[2].v
  const texture = textures.find(
    (candidate) => candidate.id === fragment.textureId,
  )!
  return sampleTexel(texture, u, vv)
}

function expectOk(result: ReturnType<typeof mapWeldExteriorSurfaces>) {
  expect(result.ok, result.ok ? '' : result.message).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return result
}

describe('mapWeldExteriorSurfaces solid classification', () => {
  it('keeps an unchanged solid colour as a direct solid face', () => {
    const { abc, acd } = quadTriangles(0)
    const color: Rgba = [10, 20, 30, 255]
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, { baseColor: color }),
      frag(1, 1, 'dest', acd, { baseColor: color }),
    ])
    const result = expectOk(
      mapWeldExteriorSurfaces(makeExterior(vertices, [spec])),
    )
    expect(result.solidCount).toBe(1)
    expect(result.textureCount).toBe(0)
    expect(result.bakeCount).toBe(0)
    const face = result.mesh.faces[0]
    expect(face.baseColor).toEqual(color)
    expect(face.textureId).toBeNull()
    expect(face.uvs).toBeNull()
    expect(result.mappings[0]).toMatchObject({
      kind: 'solid',
      faceId: 'q-face',
      baseColor: color,
    })
    const mapping = result.mappings[0]
    if (mapping.kind !== 'solid') throw new Error('expected solid mapping')
    expect(mapping.fragments).toHaveLength(2)
    // Both unit-square halves are fully visible (area 2 each).
    expect(mapping.fragments[0].visibleArea).toBeCloseTo(2, 9)
    expect(mapping.fragments[1].visibleArea).toBeCloseTo(2, 9)
  })

  it('sends mixed solid colours to a bake request, destination first', () => {
    const { abc, acd } = quadTriangles(0)
    const { vertices, spec } = quadSpec('q', 0, [
      // Competitor listed first in input order; destination must still win.
      frag(0, 10, 'other', abc, { baseColor: BLUE }),
      frag(1, 11, 'dest', acd, { baseColor: RED }),
    ])
    const result = expectOk(
      mapWeldExteriorSurfaces(makeExterior(vertices, [spec]), {
        destinationPartId: 'dest',
      }),
    )
    expect(result.bakeCount).toBe(1)
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    expect(mapping.reason).toBe('mixed-solid-colors')
    expect(mapping.fragments.map((fragment) => fragment.partId)).toEqual([
      'dest',
      'other',
    ])
    // Bake fragments carry enough geometry and paint for the baking stage.
    expect(mapping.fragments[0].positions).toEqual(acd)
    expect(mapping.fragments[0].baseColor).toEqual(RED)
    expect(mapping.fragments[1].baseColor).toEqual(BLUE)
    expect(mapping.fragments[0].sourcePositions).not.toBeNull()
    // Placeholder mesh face uses the destination colour.
    expect(result.mesh.faces[0].baseColor).toEqual(RED)
    expect(result.mesh.faces[0].textureId).toBeNull()
  })
})

describe('mapWeldExteriorSurfaces coincident precedence', () => {
  it('drops a fully covered competitor and keeps the destination solid direct', () => {
    const { abc, acd } = quadTriangles(0)
    const { vertices, spec } = quadSpec('q', 0, [
      // Competitor fragments coincide exactly with the destination ones.
      frag(0, 10, 'other', abc, { baseColor: BLUE }),
      frag(1, 11, 'other', acd, { baseColor: BLUE }),
      frag(2, 12, 'dest', abc, { baseColor: RED }),
      frag(3, 13, 'dest', acd, { baseColor: RED }),
    ])
    const result = expectOk(
      mapWeldExteriorSurfaces(makeExterior(vertices, [spec]), {
        destinationPartId: 'dest',
      }),
    )
    expect(result.solidCount).toBe(1)
    expect(result.bakeCount).toBe(0)
    expect(result.mesh.faces[0].baseColor).toEqual(RED)
    const mapping = result.mappings[0]
    if (mapping.kind !== 'solid') throw new Error('expected solid mapping')
    expect(mapping.fragments).toHaveLength(2)
    expect(
      new Set(mapping.fragments.map((fragment) => fragment.partId)),
    ).toEqual(new Set(['dest']))
    expect(mapping.fragments.map((f) => f.sourceTriangleIndex)).toEqual([12, 13])
  })

  it('drops a solid competitor under a destination texture', () => {
    const { abc, acd } = quadTriangles(0)
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const textured = (index: number, sourceIndex: number, tri: [Vec3, Vec3, Vec3], uvs: [Uv, Uv, Uv]) =>
      frag(index, sourceIndex, 'dest', tri, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 3,
        sourceUvs: uvs,
        uvs,
      })
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 10, 'other', abc, { baseColor: BLUE }),
      frag(1, 11, 'other', acd, { baseColor: BLUE }),
      textured(2, 12, abc, [uvA, uvB, uvC]),
      textured(3, 13, acd, [uvA, uvC, uvD]),
    ])
    const result = expectOk(
      mapWeldExteriorSurfaces(makeExterior(vertices, [spec]), {
        destinationPartId: 'dest',
      }),
    )
    expect(result.textureCount).toBe(1)
    expect(result.bakeCount).toBe(0)
    const face = result.mesh.faces[0]
    expect(face.textureId).toBe('tex-a')
    if (face.textureId === null) throw new Error('expected mapped face')
    expect(face.slot).toBe(3)
    expect(face.uvs).toEqual([uvA, uvB, uvC, uvD])
  })
})

describe('mapWeldExteriorSurfaces direct texture mappings', () => {
  it('reuses matched affine UVs and preserves sampled colours at interior probes', () => {
    const { abc, acd } = quadTriangles(0)
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const opts = {
      baseColor: WHITE,
      textureId: 'tex-a',
      slot: 3,
    }
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, {
        ...opts,
        sourceUvs: [uvA, uvB, uvC],
        uvs: [uvA, uvB, uvC],
      }),
      frag(1, 1, 'other', acd, {
        ...opts,
        sourceUvs: [uvA, uvC, uvD],
        uvs: [uvA, uvC, uvD],
      }),
    ])
    const texture = gridTexture()
    const result = expectOk(mapWeldExteriorSurfaces(makeExterior(vertices, [spec])))
    expect(result.textureCount).toBe(1)
    const face = result.mesh.faces[0]
    if (face.textureId === null) throw new Error('expected mapped face')
    expect(face.uvs).toEqual([uvA, uvB, uvC, uvD])
    expect(face.slot).toBe(3)

    // Interior probes (away from texel and triangle boundaries), verified
    // against hand-computed texels: uv = (x/2, y/2) over the 4x4 grid.
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.4), [texture])).toEqual(
      texel(3, 0),
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.4, 1.5), [texture])).toEqual(
      texel(0, 3),
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.8, 1.2), [texture])).toEqual(
      texel(3, 2),
    )
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.2, 0.9), [texture])).toEqual(
      texel(0, 1),
    )
  })

  it('reuses a clipped textured triangle with interpolated fragment UVs', () => {
    // Source triangle (0,0)-(4,0)-(0,4) with full-image UVs, clipped by the
    // union to the small triangle (1,0)-(0,1)-(1,1).
    const s0 = v(0, 0)
    const s1 = v(4, 0)
    const s2 = v(0, 4)
    const f0 = v(1, 0)
    const f1 = v(0, 1)
    const f2 = v(1, 1)
    const sourceUvs: [Uv, Uv, Uv] = [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ]
    const fragmentUvs: [Uv, Uv, Uv] = [
      { u: 0.25, v: 0 },
      { u: 0, v: 0.25 },
      { u: 0.25, v: 0.25 },
    ]
    const vertices = [
      { id: 't0', position: f0 },
      { id: 't1', position: f1 },
      { id: 't2', position: f2 },
    ]
    const spec: FaceSpec = {
      id: 'clip-face',
      vertexIds: ['t0', 't1', 't2'],
      fragments: [
        frag(0, 0, 'dest', [f0, f1, f2], {
          baseColor: WHITE,
          textureId: 'tex-a',
          slot: 1,
          sourceUvs,
          uvs: fragmentUvs,
          sourcePositions: [s0, s1, s2],
        }),
      ],
    }
    const texture = gridTexture()
    const result = expectOk(
      mapWeldExteriorSurfaces(makeExterior(vertices, [spec])),
    )
    expect(result.textureCount).toBe(1)
    const face = result.mesh.faces[0]
    if (face.textureId === null) throw new Error('expected mapped face')
    expect(face.uvs).toEqual(fragmentUvs)
    // Probe (1, 0.2): source UV (0.25, 0.05) -> texel (1, 0).
    expect(
      sampleOutputFace(result.mesh, 'clip-face', v(1, 0.2), [texture]),
    ).toEqual(texel(1, 0))
    // Probe centroid (2/3, 2/3): source UV (1/6, 1/6) -> texel (0, 0).
    expect(
      sampleOutputFace(result.mesh, 'clip-face', v(2 / 3, 2 / 3), [texture]),
    ).toEqual(texel(0, 0))
  })

  it('keeps a non-affine source direct when the output triangulation follows it', () => {
    const { abc, acd } = quadTriangles(0)
    // Source face split along A-C; gradients differ across the diagonal but
    // agree on it (D pulled to uv (0.5, 0)). The output fan uses A-C.
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0.5, v: 0 }
    const opts = { baseColor: WHITE, textureId: 'tex-a', slot: 0 }
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, {
        ...opts,
        sourceUvs: [uvA, uvB, uvC],
        uvs: [uvA, uvB, uvC],
      }),
      frag(1, 1, 'dest', acd, {
        ...opts,
        sourceUvs: [uvA, uvC, uvD],
        uvs: [uvA, uvC, uvD],
      }),
    ])
    const texture = gridTexture()
    const result = expectOk(mapWeldExteriorSurfaces(makeExterior(vertices, [spec])))
    expect(result.textureCount).toBe(1)
    expect(result.bakeCount).toBe(0)
    const face = result.mesh.faces[0]
    if (face.textureId === null) throw new Error('expected mapped face')
    expect(face.uvs).toEqual([uvA, uvB, uvC, uvD])
    // Below diagonal: affine of ABC, uv (0.75, 0.25) -> texel (3, 1).
    expect(sampleOutputFace(result.mesh, 'q-face', v(1.5, 0.5), [texture])).toEqual(
      texel(3, 1),
    )
    // Above diagonal: affine of ACD at (0.5, 1.5) is uv (0.5, 0.25) -> (2, 1).
    expect(sampleOutputFace(result.mesh, 'q-face', v(0.5, 1.5), [texture])).toEqual(
      texel(2, 1),
    )
  })

  it('sends a non-affine source to bake when the output triangulation cuts across it', () => {
    const a = v(0, 0)
    const b = v(2, 0)
    const c = v(2, 2)
    const d = v(0, 2)
    // Source split along B-D (continuous there); output fan uses A-C, which
    // crosses the source diagonal, so no single affine or source triangle
    // reproduces the source interpolation.
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 0.5, v: 1 }
    const uvD = { u: 0, v: 1 }
    const opts = { baseColor: WHITE, textureId: 'tex-a', slot: 0 }
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', [a, b, d], {
        ...opts,
        sourceUvs: [uvA, uvB, uvD],
        uvs: [uvA, uvB, uvD],
      }),
      frag(1, 1, 'dest', [b, c, d], {
        ...opts,
        sourceUvs: [uvB, uvC, uvD],
        uvs: [uvB, uvC, uvD],
      }),
    ])
    const result = expectOk(mapWeldExteriorSurfaces(makeExterior(vertices, [spec])))
    expect(result.bakeCount).toBe(1)
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    expect(mapping.reason).toBe('incompatible-uv-mapping')
    expect(mapping.fragments).toHaveLength(2)
    expect(mapping.fragments[0].sourceUvs).toEqual([uvA, uvB, uvD])
    expect(mapping.fragments[0].uvs).toEqual([uvA, uvB, uvD])
  })
})

describe('mapWeldExteriorSurfaces bake classification', () => {
  function texturedQuad(
    second: { textureId: string; slot: number },
  ): WeldExteriorSuccess {
    const { abc, acd } = quadTriangles(0)
    const uvs: [Uv, Uv, Uv] = [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
    ]
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 1,
        sourceUvs: uvs,
        uvs,
      }),
      frag(1, 1, 'dest', acd, {
        baseColor: WHITE,
        textureId: second.textureId,
        slot: second.slot,
        sourceUvs: uvs,
        uvs,
      }),
    ])
    return makeExterior(vertices, [spec])
  }

  it('classifies different textures as bake', () => {
    const result = expectOk(
      mapWeldExteriorSurfaces(texturedQuad({ textureId: 'tex-b', slot: 1 })),
    )
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    expect(mapping.reason).toBe('mixed-textures')
  })

  it('classifies different slots of one texture as bake', () => {
    const result = expectOk(
      mapWeldExteriorSurfaces(texturedQuad({ textureId: 'tex-a', slot: 2 })),
    )
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    expect(mapping.reason).toBe('mixed-slots')
  })

  it('classifies solid plus textured fragments as bake', () => {
    const { abc, acd } = quadTriangles(0)
    const uvs: [Uv, Uv, Uv] = [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
    ]
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, { baseColor: RED }),
      frag(1, 1, 'dest', acd, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 0,
        sourceUvs: uvs,
        uvs,
      }),
    ])
    const result = expectOk(mapWeldExteriorSurfaces(makeExterior(vertices, [spec])))
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    expect(mapping.reason).toBe('mixed-solid-and-textured')
  })

  it('carries source geometry and mapping in bake fragments for sampling', () => {
    const { abc, acd } = quadTriangles(0)
    const sourceUvs: [Uv, Uv, Uv] = [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ]
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, { baseColor: RED }),
      frag(1, 1, 'dest', acd, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 0,
        sourceUvs,
        uvs: sourceUvs,
        sourcePositions: acd,
      }),
    ])
    const texture = gridTexture()
    const result = expectOk(mapWeldExteriorSurfaces(makeExterior(vertices, [spec])))
    const mapping = result.mappings[0]
    if (mapping.kind !== 'bake') throw new Error('expected bake mapping')
    const texturedFragment = mapping.fragments[1]
    expect(texturedFragment.sourcePositions).toEqual(acd)
    expect(texturedFragment.sourceUvs).toEqual(sourceUvs)
    // Bake sampling at a point of the textured half returns texture paint;
    // the solid half returns its exact colour, never the other's paint.
    expect(
      sampleWeldFragmentColor(texturedFragment, v(0.5, 1.5), [texture]),
    ).toEqual(sampleSourceFragment(texturedFragment, v(0.5, 1.5), [texture]))
    expect(
      sampleWeldFragmentColor(mapping.fragments[0], v(1.5, 0.5), [texture]),
    ).toEqual(RED)
  })
})

describe('mapWeldExteriorSurfaces failures and immutability', () => {
  it('fails when a visible textured fragment has no usable UV mapping', () => {
    const { abc } = quadTriangles(0)
    const vertices = [
      { id: 't0', position: abc[0] },
      { id: 't1', position: abc[1] },
      { id: 't2', position: abc[2] },
    ]
    const spec: FaceSpec = {
      id: 'broken-face',
      vertexIds: ['t0', 't1', 't2'],
      fragments: [
        frag(0, 0, 'dest', abc, {
          baseColor: WHITE,
          textureId: 'tex-a',
          slot: 0,
          sourceUvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
          ],
          uvs: null,
          sourcePositions: null,
        }),
      ],
    }
    const result = mapWeldExteriorSurfaces(makeExterior(vertices, [spec]))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.kind).toBe('missing-source-mapping')
    expect(result.message).toContain('broken-face')
  })

  it('does not mutate the exterior input or texture bytes', () => {
    const { abc, acd } = quadTriangles(0)
    const uvA = { u: 0, v: 0 }
    const uvB = { u: 1, v: 0 }
    const uvC = { u: 1, v: 1 }
    const uvD = { u: 0, v: 1 }
    const { vertices, spec } = quadSpec('q', 0, [
      frag(0, 0, 'dest', abc, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 0,
        sourceUvs: [uvA, uvB, uvC],
        uvs: [uvA, uvB, uvC],
      }),
      frag(1, 1, 'dest', acd, {
        baseColor: WHITE,
        textureId: 'tex-a',
        slot: 0,
        sourceUvs: [uvA, uvC, uvD],
        uvs: [uvA, uvC, uvD],
      }),
    ])
    const exterior = deepFreeze(makeExterior(vertices, [spec]))
    const texture = gridTexture()
    const bytesBefore = texture.pixels.slice()

    const result = expectOk(mapWeldExteriorSurfaces(exterior))
    const face = result.mesh.faces[0]
    if (face.textureId === null) throw new Error('expected mapped face')
    face.uvs![0].u = 99
    // Mutating the result must not leak into the frozen input.
    expect(exterior.faces[0].fragments[0].uvs![0].u).toBe(0)

    const mapping = result.mappings[0]
    if (mapping.kind !== 'texture') throw new Error('expected texture mapping')
    expect(
      sampleWeldFragmentColor(mapping.fragments[0], v(1.2, 0.3), [texture]),
    ).not.toBeNull()
    expect(texture.pixels).toEqual(bytesBefore)
  })
})

describe('weld fragment sampling helpers', () => {
  const triangle: [Vec3, Vec3, Vec3] = [v(0, 0), v(2, 0), v(0, 2)]
  const uvs: [Uv, Uv, Uv] = [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 0, v: 1 },
  ]
  function surfaceFragment(
    overrides: Partial<WeldSurfaceFragment> = {},
  ): WeldSurfaceFragment {
    return {
      triangleIndex: 0,
      sourceTriangleIndex: 0,
      partId: 'dest',
      faceId: 'dest-face',
      faceTriangleIndex: 0,
      baseColor: WHITE,
      textureId: 'tex-a',
      slot: 0,
      positions: triangle,
      sourcePositions: triangle,
      sourceUvs: uvs,
      uvs,
      visibleArea: 2,
      ...overrides,
    }
  }

  it('evaluates UVs barycentrically, including source-triangle fallback', () => {
    const fragment = surfaceFragment()
    // Centroid averages the corner UVs.
    expect(evaluateWeldFragmentUv(fragment, v(2 / 3, 2 / 3))).toEqual({
      u: 1 / 3,
      v: 1 / 3,
    })
    const sourceOnly = surfaceFragment({ uvs: null })
    expect(evaluateWeldFragmentUv(sourceOnly, v(2 / 3, 2 / 3))).toEqual({
      u: 1 / 3,
      v: 1 / 3,
    })
    expect(evaluateWeldFragmentUv(fragment, v(3, 3))).toBeNull()
  })

  it('samples nearest texels with clamp semantics in upper-left coordinates', () => {
    const texture = gridTexture()
    const fragment = surfaceFragment({
      uvs: [
        { u: 1.5, v: -0.5 },
        { u: 1.5, v: 0 },
        { u: 0, v: -0.5 },
      ],
    })
    // Corner (0,0) has uv (1.5, -0.5): clamped to the last column, first row.
    expect(sampleWeldFragmentColor(fragment, v(0, 0), [texture])).toEqual(
      texel(3, 0),
    )
    // Interior probe uv (0.75, 0.2) area -> texel (3, 0) as well.
    const plain = surfaceFragment()
    expect(sampleWeldFragmentColor(plain, v(1.5, 0.4), [texture])).toEqual(
      texel(3, 0),
    )
    expect(sampleWeldFragmentColor(plain, v(3, 3), [texture])).toBeNull()
    expect(sampleWeldFragmentColor(plain, v(1, 0.5), [])).toBeNull()
  })

  it('samples solid fragments exactly and rejects outside points', () => {
    const fragment = surfaceFragment({ textureId: null, slot: null, baseColor: RED })
    expect(sampleWeldFragmentColor(fragment, v(0.5, 0.5), [])).toEqual(RED)
    expect(sampleWeldFragmentColor(fragment, v(3, 3), [])).toBeNull()
  })

  it('finds the first covering fragment in precedence order', () => {
    const dest = surfaceFragment({ partId: 'dest' })
    const other = surfaceFragment({
      partId: 'other',
      positions: [v(1, 0), v(3, 0), v(1, 2)],
      sourcePositions: [v(1, 0), v(3, 0), v(1, 2)],
    })
    // (1.2, 0.3) is inside both; destination fragment is listed first.
    expect(findVisibleWeldFragment([dest, other], v(1.2, 0.3))).toBe(dest)
    expect(findVisibleWeldFragment([dest, other], v(2.5, 0.2))).toBe(other)
    expect(findVisibleWeldFragment([dest, other], v(5, 5))).toBeNull()
  })
})

describe('mapWeldExteriorSurfaces camper integration', () => {
  it('maps the reconstructed camper exterior, preserving direct paint exactly', () => {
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
    expect(exterior.faceCount).toBe(10)

    const result = expectOk(
      mapWeldExteriorSurfaces(exterior, {
        destinationPartId: CAMPER_SADDLE_ID,
      }),
    )
    expect(result.mappings).toHaveLength(10)
    expect(result.mesh.faces).toHaveLength(10)
    expect(result.solidCount + result.textureCount + result.bakeCount).toBe(10)
    // The seat front survives as a directly reusable textured face.
    expect(result.textureCount).toBeGreaterThanOrEqual(1)

    const textures = document.textures
    result.mappings.forEach((mapping, faceIndex) => {
      const face = result.mesh.faces[faceIndex]
      expect(face.id).toBe(mapping.faceId)
      // Visible fragments tile the output polygon with no leftover area.
      const byId = new Map(
        result.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
      )
      const corners = face.vertexIds.map((id) => byId.get(id)!)
      const normal = faceNormal(corners, 0)!
      let faceArea = 0
      for (const tri of triangulateFace(corners, normal)) {
        const [p, q, r] = tri.map((corner) => corners[corner])
        const ux = q.x - p.x
        const uy = q.y - p.y
        const uz = q.z - p.z
        const vx = r.x - p.x
        const vy = r.y - p.y
        const vz = r.z - p.z
        faceArea +=
          Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
      }
      const visibleArea = mapping.fragments.reduce(
        (sum, fragment) => sum + fragment.visibleArea,
        0,
      )
      expect(Math.abs(visibleArea - faceArea)).toBeLessThan(
        1e-6 + faceArea * 1e-6,
      )

      // Interior probes: fragment centroids must sample identically through
      // the direct output face and through the source fragment.
      if (mapping.kind === 'bake') return
      for (const fragment of mapping.fragments) {
        const centroid: Vec3 = {
          x: (fragment.positions[0].x + fragment.positions[1].x + fragment.positions[2].x) / 3,
          y: (fragment.positions[0].y + fragment.positions[1].y + fragment.positions[2].y) / 3,
          z: (fragment.positions[0].z + fragment.positions[1].z + fragment.positions[2].z) / 3,
        }
        const expected = sampleSourceFragment(fragment, centroid, textures)
        const actual = sampleOutputFace(result.mesh, face.id, centroid, textures)
        expect(actual).toEqual(expected)
      }
    })
  })
})
