import { describe, expect, it } from 'vitest'
import {
  NORMAL_BAKE_RECEIVER_STRIDE,
  bakeNormalsKernel,
  estimateNormalBakeWork,
  runNormalBake,
  type NormalBakeKernelRequest,
  type NormalBakePageRequest,
} from './normalBakeKernel'

/**
 * 8ya.1 kernel tests: synthetic packed geometry only. Receiver is a +Z
 * quad (u -> +X, v -> +Y in world); the source is a 45-degree roof ridge
 * running along Y whose slopes face -X (left) and +X (right).
 */

const SIZE = 16

type V3 = [number, number, number]

function packReceiverTriangle(
  positions: V3[],
  normals: V3[],
  uvs: Array<[number, number]>,
  faceOrdinal: number,
): number[] {
  const out: number[] = []
  for (const p of positions) out.push(...p)
  for (const n of normals) out.push(...n)
  for (const uv of uvs) out.push(...uv)
  out.push(faceOrdinal)
  return out
}

function quadReceiver(
  uvRect: [number, number, number, number],
  faceOrdinal = 0,
  flipU = false,
): Float32Array {
  const [u0, v0, u1, v1] = uvRect
  const corners: V3[] = [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
  ]
  const uvs: Array<[number, number]> = flipU
    ? [
        [u1, v0],
        [u0, v0],
        [u0, v1],
        [u1, v1],
      ]
    : [
        [u0, v0],
        [u1, v0],
        [u1, v1],
        [u0, v1],
      ]
  const n: V3 = [0, 0, 1]
  const tris = [
    packReceiverTriangle([corners[0]!, corners[1]!, corners[2]!], [n, n, n], [uvs[0]!, uvs[1]!, uvs[2]!], faceOrdinal),
    packReceiverTriangle([corners[0]!, corners[2]!, corners[3]!], [n, n, n], [uvs[0]!, uvs[2]!, uvs[3]!], faceOrdinal),
  ]
  return new Float32Array(tris.flat())
}

function ridgeSource(): { positions: Float32Array; normals: Float32Array } {
  const s = Math.SQRT1_2
  const leftN: V3 = [-s, 0, s]
  const rightN: V3 = [s, 0, s]
  const a: V3 = [-1, -1, 0.05]
  const b: V3 = [0, -1, 0.55]
  const c: V3 = [0, 1, 0.55]
  const d: V3 = [-1, 1, 0.05]
  const e: V3 = [1, -1, 0.05]
  const f: V3 = [1, 1, 0.05]
  const tris: Array<{ p: V3[]; n: V3 }> = [
    { p: [a, b, c], n: leftN },
    { p: [a, c, d], n: leftN },
    { p: [b, e, f], n: rightN },
    { p: [b, f, c], n: rightN },
  ]
  const positions: number[] = []
  const normals: number[] = []
  for (const tri of tris) {
    for (const p of tri.p) positions.push(...p)
    for (let i = 0; i < 3; i += 1) normals.push(...tri.n)
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals) }
}

function makeRequest(overrides?: Partial<NormalBakeKernelRequest>): NormalBakeKernelRequest {
  const source = ridgeSource()
  const page: NormalBakePageRequest = {
    textureId: 'page',
    width: SIZE,
    height: SIZE,
    triangles: quadReceiver([0.25, 0.25, 0.75, 0.75]),
  }
  return {
    type: 'geometry-normal-bake',
    requestId: 1,
    projectionDistance: 0.6,
    supersample: 2,
    gutter: 0,
    sourcePositions: source.positions,
    sourceNormals: source.normals,
    pages: [page],
    ...overrides,
  }
}

function texel(pixels: Uint8ClampedArray, x: number, y: number): [number, number, number] {
  const o = (y * SIZE + x) * 4
  return [pixels[o]!, pixels[o + 1]!, pixels[o + 2]!]
}

describe('bakeNormalsKernel', () => {
  it('bakes a known bevel to expected tangent-space normals', () => {
    const result = bakeNormalsKernel(makeRequest())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const page = result.pages[0]!
    // Left slope faces -X: R encodes -0.707 -> ~37. Right slope +X -> ~218.
    const left = texel(page.pixels, 5, 8)
    const right = texel(page.pixels, 10, 8)
    expect(left[0]).toBeLessThan(60)
    expect(left[1]).toBe(128)
    expect(left[2]).toBeGreaterThan(200)
    expect(right[0]).toBeGreaterThan(195)
    expect(right[1]).toBe(128)
    expect(right[2]).toBeGreaterThan(200)
    expect(result.sourceTrianglesUsed).toBeGreaterThan(0)
    expect(page.stats.missTexels).toBe(0)
    expect(page.stats.mappedTexels).toBe(64)
  })

  it('leaves neutral normals outside the mapped area', () => {
    const result = bakeNormalsKernel(makeRequest())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const pixels = result.pages[0]!.pixels
    expect(texel(pixels, 0, 0)).toEqual([128, 128, 255])
    expect(texel(pixels, 15, 15)).toEqual([128, 128, 255])
    expect(texel(pixels, 2, 8)).toEqual([128, 128, 255])
  })

  it('extends island edge texels into the gutter only', () => {
    const result = bakeNormalsKernel(
      makeRequest({ gutter: 2 }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const page = result.pages[0]!
    // Mapped block is x,y in [4,11]. Gutter reaches 2 texels beyond.
    expect(page.stats.gutterTexels).toBeGreaterThan(0)
    const near = texel(page.pixels, 3, 8)
    expect(near).not.toEqual([128, 128, 255])
    const far = texel(page.pixels, 0, 8)
    expect(far).toEqual([128, 128, 255])
  })

  it('is deterministic across repeated runs', () => {
    const a = bakeNormalsKernel(makeRequest())
    const b = bakeNormalsKernel(makeRequest())
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect([...b.pages[0]!.pixels]).toEqual([...a.pages[0]!.pixels])
    expect(b.pages[0]!.stats).toEqual(a.pages[0]!.stats)
  })

  it('rejects over-budget work before allocation', () => {
    const request = makeRequest()
    const error = estimateNormalBakeWork(request, {
      maxSourceTriangles: 300_000,
      maxReceiverTriangles: 200_000,
      maxOutputTexels: 4_194_304,
      maxSamples: 10,
      maxPages: 16,
    })
    expect(error).toMatch(/samples/)
    const result = bakeNormalsKernel(request, {
      limits: {
        maxSourceTriangles: 300_000,
        maxReceiverTriangles: 200_000,
        maxOutputTexels: 4_194_304,
        maxSamples: 10,
        maxPages: 16,
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('budget-exceeded')
  })

  it('rejects malformed input with a typed error', () => {
    const bad = makeRequest({ projectionDistance: 0 })
    const result = bakeNormalsKernel(bad)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('invalid-input')
    const bad2 = makeRequest({ supersample: 9 })
    const result2 = bakeNormalsKernel(bad2)
    expect(result2.ok).toBe(false)
  })

  it('reports cancellation via AbortSignal', () => {
    const controller = new AbortController()
    controller.abort()
    const result = bakeNormalsKernel(makeRequest(), { signal: controller.signal })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('cancelled')
  })

  it('rejects incompatible overlapping receivers from different faces as a conflict', () => {
    const request = makeRequest()
    // Overlapping UV rect whose world samples land on the opposite ridge
    // slope: resulting tangent normals disagree at shared texels.
    const extra = quadReceiver([0.5, 0.25, 0.75, 0.75], 1)
    const merged = new Float32Array(
      request.pages[0]!.triangles.length + extra.length,
    )
    merged.set(request.pages[0]!.triangles, 0)
    merged.set(extra, request.pages[0]!.triangles.length)
    request.pages = [{ ...request.pages[0]!, triangles: merged }]
    const result = bakeNormalsKernel(request)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('conflict')
  })

  it('allows equivalent overlap from coincident duplicate receivers (8ya.3)', () => {
    const request = makeRequest()
    const extra = quadReceiver([0.25, 0.25, 0.75, 0.75], 1)
    // The extra quad above maps a sub-rectangle at different world samples
    // (incompatible). An exact duplicate — same UV rect, same geometry,
    // different face ordinal — shares surface samples and normals.
    const duplicate = quadReceiver([0.25, 0.25, 0.75, 0.75], 1)
    const base = quadReceiver([0.25, 0.25, 0.75, 0.75], 0)
    void extra
    const merged = new Float32Array(base.length + duplicate.length)
    merged.set(base, 0)
    merged.set(duplicate, base.length)
    request.pages = [{ ...request.pages[0]!, triangles: merged }]
    const result = bakeNormalsKernel(request)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages[0]!.stats.conflictTexels).toBe(0)
    expect(result.pages[0]!.stats.equivalentOverlapTexels).toBeGreaterThan(0)
    expect(result.pages[0]!.stats.hitTexels).toBeGreaterThan(0)
  })

  it('rejects overlap whose resulting tangent normals disagree (mirrored UVs)', () => {
    const request = makeRequest()
    const base = quadReceiver([0.25, 0.25, 0.75, 0.75], 0)
    const mirrored = quadReceiver([0.25, 0.25, 0.75, 0.75], 1, true)
    const merged = new Float32Array(base.length + mirrored.length)
    merged.set(base, 0)
    merged.set(mirrored, base.length)
    request.pages = [{ ...request.pages[0]!, triangles: merged }]
    const result = bakeNormalsKernel(request)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('conflict')
  })

  it('counts degenerate receiver UV triangles and stays neutral there', () => {
    const degenerate = new Float32Array([
      ...packReceiverTriangle(
        [
          [-1, -1, 0],
          [1, -1, 0],
          [1, 1, 0],
        ],
        [
          [0, 0, 1],
          [0, 0, 1],
          [0, 0, 1],
        ],
        [
          [0.5, 0.5],
          [0.5, 0.5],
          [0.5, 0.5],
        ],
        0,
      ),
    ])
    const request = makeRequest({
      pages: [{ textureId: 'page', width: SIZE, height: SIZE, triangles: degenerate }],
    })
    const result = bakeNormalsKernel(request)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages[0]!.stats.degenerateReceiverTriangles).toBe(1)
    expect(texel(result.pages[0]!.pixels, 8, 8)).toEqual([128, 128, 255])
  })

  it('mirrored UV islands reconstruct the same world normals', () => {
    const request = makeRequest({
      pages: [
        {
          textureId: 'page',
          width: SIZE,
          height: SIZE,
          triangles: quadReceiver([0.25, 0.25, 0.75, 0.75], 0, true),
        },
      ],
    })
    const result = bakeNormalsKernel(request)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Mirrored u: page-left now faces world +X geometry (right slope,
    // normal +X) but the tangent basis T also flipped, so stored X is
    // negated relative to world. Reconstruct: T=-X, B=+Y, N=+Z.
    const pageLeft = texel(result.pages[0]!.pixels, 5, 8)
    const pageRight = texel(result.pages[0]!.pixels, 10, 8)
    const decode = (c: number) => (c / 255) * 2 - 1
    const worldLeft: V3 = [-decode(pageLeft[0])!, decode(pageLeft[1])!, decode(pageLeft[2])!]
    const worldRight: V3 = [-decode(pageRight[0])!, decode(pageRight[1])!, decode(pageRight[2])!]
    // Page-left texel sits over world +X half -> right slope normal (+X,+Z).
    expect(worldLeft[0]).toBeGreaterThan(0.5)
    expect(worldLeft[2]).toBeGreaterThan(0.5)
    // Page-right texel sits over world -X half -> left slope normal (-X,+Z).
    expect(worldRight[0]).toBeLessThan(-0.5)
    expect(worldRight[2]).toBeGreaterThan(0.5)
  })

  it('rotated receiver+source produce identical tangent bytes', () => {
    const base = bakeNormalsKernel(makeRequest())
    expect(base.ok).toBe(true)
    // Rotate all packed positions/normals 90 degrees about Z.
    const rotZ = (v: V3): V3 => [-v[1], v[0], v[2]]
    const source = ridgeSource()
    const rot = (arr: Float32Array) => {
      const out = new Float32Array(arr.length)
      for (let i = 0; i < arr.length; i += 3) {
        const r = rotZ([arr[i]!, arr[i + 1]!, arr[i + 2]!])
        out[i] = r[0]; out[i + 1] = r[1]; out[i + 2] = r[2]
      }
      return out
    }
    const packed = quadReceiver([0.25, 0.25, 0.75, 0.75])
    const rotatedPacked = new Float32Array(packed.length)
    for (let t = 0; t < packed.length / NORMAL_BAKE_RECEIVER_STRIDE; t += 1) {
      const b = t * NORMAL_BAKE_RECEIVER_STRIDE
      for (let c = 0; c < 3; c += 1) {
        const p = rotZ([packed[b + c * 3]!, packed[b + c * 3 + 1]!, packed[b + c * 3 + 2]!])
        rotatedPacked[b + c * 3] = p[0]
        rotatedPacked[b + c * 3 + 1] = p[1]
        rotatedPacked[b + c * 3 + 2] = p[2]
        const n = rotZ([packed[b + 9 + c * 3]!, packed[b + 10 + c * 3]!, packed[b + 11 + c * 3]!])
        rotatedPacked[b + 9 + c * 3] = n[0]
        rotatedPacked[b + 9 + c * 3 + 1] = n[1]
        rotatedPacked[b + 9 + c * 3 + 2] = n[2]
      }
      for (let k = 18; k < 25; k += 1) rotatedPacked[b + k] = packed[b + k]!
    }
    const rotated = bakeNormalsKernel(
      makeRequest({
        sourcePositions: rot(source.positions),
        sourceNormals: rot(source.normals),
        pages: [{ textureId: 'page', width: SIZE, height: SIZE, triangles: rotatedPacked }],
      }),
    )
    expect(rotated.ok).toBe(true)
    if (!base.ok || !rotated.ok) return
    expect([...rotated.pages[0]!.pixels]).toEqual([...base.pages[0]!.pixels])
  })
})

describe('receiver-facing ray-cast projection (8ya.4)', () => {
  /** Closed beveled stud: bottom (2 tris, -Z), 4 bevels (8 tris), top (2 tris, +Z). */
  function studSource(): { positions: Float32Array; normals: Float32Array } {
    const b = 0.4, t = 0.25, zb = 0, zt = 0.18
    const faces: Array<{ p: V3[]; n: V3 }> = []
    const quad = (p: V3[], n: V3) => faces.push({ p, n })
    // Bottom facing down (contact underside).
    quad([[-b, -b, zb], [b, -b, zb], [b, b, zb]], [0, 0, -1])
    quad([[-b, -b, zb], [b, b, zb], [-b, b, zb]], [0, 0, -1])
    const bevel = (axis: 'x' | 'y', sign: 1 | -1) => {
      const n: V3 = axis === 'x' ? [sign * 0.64, 0, 0.77] : [0, sign * 0.64, 0.77]
      const c = (s: number, u: number, z: number): V3 =>
        axis === 'x' ? [sign * s, u, z] : [u, sign * s, z]
      quad([c(b, -b, zb), c(t, -t, zt), c(t, t, zt)], n)
      quad([c(b, -b, zb), c(t, t, zt), c(b, b, zb)], n)
    }
    bevel('x', -1); bevel('x', 1); bevel('y', -1); bevel('y', 1)
    quad([[-t, -t, zt], [t, -t, zt], [t, t, zt]], [0, 0, 1])
    quad([[-t, -t, zt], [t, t, zt], [-t, t, zt]], [0, 0, 1])
    const positions: number[] = []
    const normals: number[] = []
    for (const tri of faces) {
      for (const p of tri.p) positions.push(...p)
      for (let i = 0; i < 3; i += 1) normals.push(...tri.n)
    }
    return { positions: new Float32Array(positions), normals: new Float32Array(normals) }
  }

  function studRequest(overrides?: Partial<NormalBakeKernelRequest>): NormalBakeKernelRequest {
    const source = studSource()
    return makeRequest({
      sourcePositions: source.positions,
      sourceNormals: source.normals,
      projectionDistance: 0.6,
      reportSourceUsage: true,
      ...overrides,
    })
  }

  it('bakes the visible top/bevel of a proud stud, never its underside', () => {
    const result = bakeNormalsKernel(studRequest())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const page = result.pages[0]!
    // Center texel over the flat top: top normal +Z == receiver normal.
    expect(texel(page.pixels, 8, 8)).toEqual([128, 128, 255])
    // West bevel texel: normal tilts -X/+Z (R small, B high) — an
    // underside hit would encode B < 128 (downward normal).
    const west = texel(page.pixels, 6, 8)
    expect(west[0]).toBeLessThan(110)
    expect(west[2]).toBeGreaterThan(170)
    // Bottom tris (0,1) never the accepted hit; top tris (10,11) are.
    const used = result.usedSourceTriangleIndices ?? []
    expect(used).not.toContain(0)
    expect(used).not.toContain(1)
    expect(used).toContain(10)
    expect(used).toContain(11)
    // Back-facing underside tris are never even ray-through counted.
    expect(result.sourceTriangleThroughCounts?.[0]).toBe(0)
    expect(result.sourceTriangleThroughCounts?.[10]).toBeGreaterThan(0)
    expect(result.sourceTriangleFirstHitCounts?.[10]).toBeGreaterThan(0)
    // Only seam/corner samples (bevel-to-bevel edges at equal t) may
    // compete; the stud body itself never does.
    expect(result.ambiguousSamples).toBeLessThanOrEqual(16)
  })

  it('ignores a back-facing-only source plate (no hit, source unused)', () => {
    const positions = new Float32Array([
      -0.5, -0.5, 0.2, 0.5, 0.5, 0.2, 0.5, -0.5, 0.2,
      -0.5, -0.5, 0.2, -0.5, 0.5, 0.2, 0.5, 0.5, 0.2,
    ])
    const normals = new Float32Array(18)
    for (let i = 2; i < normals.length; i += 3) normals[i] = -1
    const result = bakeNormalsKernel(studRequest({
      sourcePositions: positions,
      sourceNormals: normals,
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pages[0]!.stats.hitTexels).toBe(0)
    expect(result.sourceTrianglesUsed).toBe(0)
    expect(texel(result.pages[0]!.pixels, 8, 8)).toEqual([128, 128, 255])
  })

  it('accepts the first outward-facing hit in a stacked pair, without ambiguity', () => {
    // Flat plate at z=0.1 (index 0,1) in front of a tilted plate at
    // z=0.3 (index 2,3): the first outward-facing hit along the ray
    // (smallest t) wins deterministically; the plate behind it is
    // occluded, not ambiguous (different t).
    const positions = new Float32Array([
      -0.5, -0.5, 0.1, 0.5, -0.5, 0.1, 0.5, 0.5, 0.1,
      -0.5, -0.5, 0.1, 0.5, 0.5, 0.1, -0.5, 0.5, 0.1,
      -0.5, -0.5, 0.3, 0.5, -0.5, 0.3, 0.5, 0.5, 0.3,
      -0.5, -0.5, 0.3, 0.5, 0.5, 0.3, -0.5, 0.5, 0.3,
    ])
    const s = Math.SQRT1_2
    const normals = new Float32Array([
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      -s, 0, s, -s, 0, s, -s, 0, s,
      -s, 0, s, -s, 0, s, -s, 0, s,
    ])
    const result = bakeNormalsKernel(studRequest({
      sourcePositions: positions,
      sourceNormals: normals,
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Flat plate normal == receiver normal over the whole footprint.
    expect(texel(result.pages[0]!.pixels, 8, 8)).toEqual([128, 128, 255])
    const used = result.usedSourceTriangleIndices ?? []
    expect(used).toEqual(expect.arrayContaining([0, 1]))
    expect(used).not.toContain(2)
    expect(used).not.toContain(3)
    // Occluded plate behind: rays pass through it (through > 0) but
    // it is never the first hit (first == 0) — sampled-visible 0.
    expect(result.sourceTriangleThroughCounts?.[2]).toBeGreaterThan(0)
    expect(result.sourceTriangleFirstHitCounts?.[2]).toBe(0)
    expect(result.ambiguousSamples).toBe(0)
  })

  it('marks coplanar competing facing hits with differing normals ambiguous', () => {
    // Two identical-footprint plates at the same z: flat (0,1) and
    // tilted -X (2,3). Same ray t -> ambiguous samples.
    const positions = new Float32Array([
      -0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, 0.5, 0.2, -0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, 0.5, 0.2, -0.5, 0.5, 0.2,
    ])
    const s = Math.SQRT1_2
    const normals = new Float32Array([
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      -s, 0, s, -s, 0, s, -s, 0, s,
      -s, 0, s, -s, 0, s, -s, 0, s,
    ])
    const result = bakeNormalsKernel(studRequest({
      sourcePositions: positions,
      sourceNormals: normals,
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ambiguousSamples).toBeGreaterThan(0)
    expect(result.pages[0]!.stats.ambiguousSamples).toBeGreaterThan(0)
    // Deterministic tie-break: lower index (flat plate) is accepted.
    expect(texel(result.pages[0]!.pixels, 8, 8)).toEqual([128, 128, 255])
  })

  it('agrees on identical overlapping facing hits (not ambiguous)', () => {
    const positions = new Float32Array([
      -0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, 0.5, 0.2, -0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, -0.5, 0.2, 0.5, 0.5, 0.2,
      -0.5, -0.5, 0.2, 0.5, 0.5, 0.2, -0.5, 0.5, 0.2,
    ])
    const normals = new Float32Array(36)
    for (let i = 2; i < normals.length; i += 3) normals[i] = 1
    const result = bakeNormalsKernel(studRequest({
      sourcePositions: positions,
      sourceNormals: normals,
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ambiguousSamples).toBe(0)
    expect(texel(result.pages[0]!.pixels, 8, 8)).toEqual([128, 128, 255])
  })
})

describe('runNormalBake (fake worker)', () => {
  function fakeWorker(respond: (request: NormalBakeKernelRequest) => unknown) {
    const state = { terminated: 0, messages: [] as unknown[] }
    const factory = () => {
      let onMessage: ((event: { data?: unknown }) => void) | null = null
      const worker = {
        postMessage(message: unknown) {
          state.messages.push(message)
          const data = respond(message as NormalBakeKernelRequest)
          if (data === null) return // silent worker
          queueMicrotask(() => onMessage?.({ data }))
        },
        terminate() {
          state.terminated += 1
        },
        addEventListener(type: string, listener: (event: { data?: unknown; message?: string }) => void) {
          if (type === 'message') onMessage = listener as never
        },
        removeEventListener() {},
      }
      return worker as never
    }
    return { factory, state }
  }

  it('round-trips a kernel result and terminates the worker', async () => {
    const { factory, state } = fakeWorker((request) => ({
      type: 'geometry-normal-bake-result',
      requestId: request.requestId,
      result: bakeNormalsKernel(request),
    }))
    const result = await runNormalBake(makeRequest(), { workerFactory: factory }).promise
    expect(result.ok).toBe(true)
    expect(state.terminated).toBe(1)
  })

  it('enforces budgets before spawning a worker', async () => {
    let spawned = false
    const result = await runNormalBake(makeRequest(), {
      workerFactory: () => {
        spawned = true
        throw new Error('must not spawn')
      },
      limits: {
        maxSourceTriangles: 300_000,
        maxReceiverTriangles: 200_000,
        maxOutputTexels: 4_194_304,
        maxSamples: 1,
        maxPages: 16,
      },
    }).promise
    expect(spawned).toBe(false)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('budget-exceeded')
  })

  it('cancels via handle and terminates the worker', async () => {
    const { factory, state } = fakeWorker(() => null)
    const handle = runNormalBake(makeRequest(), { workerFactory: factory })
    handle.cancel()
    const result = await handle.promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('cancelled')
    expect(state.terminated).toBe(1)
  })

  it('times out a silent worker and terminates it', async () => {
    const { factory, state } = fakeWorker(() => null)
    const result = await runNormalBake(makeRequest(), {
      workerFactory: factory,
      timeoutMs: 20,
    }).promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('timeout')
    expect(state.terminated).toBe(1)
  })
})
