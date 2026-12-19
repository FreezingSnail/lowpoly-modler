import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  NORMAL_BAKE_RECEIVER_STRIDE,
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
} from './normalBakeKernel'
import {
  NORMAL_BAKE_PACKED_VERSION,
  packNormalBakeRequest,
  packNormalBakeResponse,
  unpackNormalBakeRequest,
  unpackNormalBakeResponse,
} from './normalBakePacked'
import {
  executePackedNormalBake,
  type NormalBakeWasmModule,
} from './normalBakeWasm'
import { prepareNormalBakeCandidate } from '../editor/normalBakeAction'
import { decodeProjectArchive } from '../storage/projectArchive'
import type { ProjectDocument } from '../editor/document'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REAL_FIXTURE_REL = 'imports/Manta Frigate - armor and tower refit.lowpoly'
const REAL_PROJECTION_DISTANCE = 1.5
const REAL_SUPERSAMPLE = 1
const REAL_GUTTER = 0
const REAL_RECEIVER_PART_ID = 'arcing-hull'
const REAL_RECEIVER_PAGES = ['whole-hull-dorsal', 'whole-hull-ventral'] as const
const REAL_SOURCE_PART_IDS = [
  'deck-microdetail-port-deck-optimized-1',
  'deck-microdetail-starboard-deck-optimized-1',
  'fine-service-hardware-port-deck-optimized-1',
  'ventral-microdetail-port-ventral-optimized-1',
  'ventral-microdetail-starboard-ventral-optimized-1',
  'fine-service-hardware-port-ventral-optimized-1',
] as const
const WASM_DIR = path.join(
  ROOT,
  'src-tauri',
  'target',
  'normal-bake-wasm-assets',
  'normal-bake-wasm',
)
const WASM_JS = path.join(WASM_DIR, 'modler_normal_bake_wasm.js')
const WASM_BIN = path.join(WASM_DIR, 'modler_normal_bake_wasm_bg.wasm')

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
    packReceiverTriangle(
      [corners[0]!, corners[1]!, corners[2]!],
      [n, n, n],
      [uvs[0]!, uvs[1]!, uvs[2]!],
      faceOrdinal,
    ),
    packReceiverTriangle(
      [corners[0]!, corners[2]!, corners[3]!],
      [n, n, n],
      [uvs[0]!, uvs[2]!, uvs[3]!],
      faceOrdinal,
    ),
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

function studSource(): { positions: Float32Array; normals: Float32Array } {
  const b = 0.4
  const t = 0.25
  const zb = 0
  const zt = 0.18
  const faces: Array<{ p: V3[]; n: V3 }> = []
  const quad = (p: V3[], n: V3) => faces.push({ p, n })
  quad(
    [
      [-b, -b, zb],
      [b, -b, zb],
      [b, b, zb],
    ],
    [0, 0, -1],
  )
  quad(
    [
      [-b, -b, zb],
      [b, b, zb],
      [-b, b, zb],
    ],
    [0, 0, -1],
  )
  const bevel = (axis: 'x' | 'y', sign: 1 | -1) => {
    const n: V3 = axis === 'x' ? [sign * 0.64, 0, 0.77] : [0, sign * 0.64, 0.77]
    const c = (s: number, u: number, z: number): V3 =>
      axis === 'x' ? [sign * s, u, z] : [u, sign * s, z]
    quad([c(b, -b, zb), c(t, -t, zt), c(t, t, zt)], n)
    quad([c(b, -b, zb), c(t, t, zt), c(b, b, zb)], n)
  }
  bevel('x', -1)
  bevel('x', 1)
  bevel('y', -1)
  bevel('y', 1)
  quad(
    [
      [-t, -t, zt],
      [t, -t, zt],
      [t, t, zt],
    ],
    [0, 0, 1],
  )
  quad(
    [
      [-t, -t, zt],
      [t, t, zt],
      [-t, t, zt],
    ],
    [0, 0, 1],
  )
  const positions: number[] = []
  const normals: number[] = []
  for (const tri of faces) {
    for (const p of tri.p) positions.push(...p)
    for (let i = 0; i < 3; i += 1) normals.push(...tri.n)
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals) }
}

const SIZE = 16

function ridgeRequest(overrides: Partial<NormalBakeKernelRequest> = {}): NormalBakeKernelRequest {
  const source = ridgeSource()
  return {
    type: 'geometry-normal-bake',
    requestId: 1,
    projectionDistance: 0.6,
    supersample: 2,
    gutter: 0,
    sourcePositions: source.positions,
    sourceNormals: source.normals,
    pages: [
      {
        textureId: 'page',
        width: SIZE,
        height: SIZE,
        triangles: quadReceiver([0.25, 0.25, 0.75, 0.75]),
      },
    ],
    ...overrides,
  }
}

function studRequest(overrides: Partial<NormalBakeKernelRequest> = {}): NormalBakeKernelRequest {
  const source = studSource()
  return ridgeRequest({
    sourcePositions: source.positions,
    sourceNormals: source.normals,
    reportSourceUsage: true,
    ...overrides,
  })
}

function overlapRequest(kind: 'incompatible' | 'equivalent' | 'mirrored'): NormalBakeKernelRequest {
  const base = quadReceiver([0.25, 0.25, 0.75, 0.75], 0)
  const extra =
    kind === 'equivalent'
      ? quadReceiver([0.25, 0.25, 0.75, 0.75], 1)
      : kind === 'mirrored'
        ? quadReceiver([0.25, 0.25, 0.75, 0.75], 1, true)
        : quadReceiver([0.5, 0.25, 0.75, 0.75], 1)
  const merged = new Float32Array(base.length + extra.length)
  merged.set(base, 0)
  merged.set(extra, base.length)
  const request = ridgeRequest()
  request.pages = [
    {
      textureId: 'overlap',
      width: SIZE,
      height: SIZE,
      triangles: merged,
    },
  ]
  return request
}

function budgetRequest(): NormalBakeKernelRequest {
  const request = ridgeRequest()
  return request
}

function malformedRequests(): Array<{ name: string; request: NormalBakeKernelRequest }> {
  return [
    { name: 'projectionDistance=0', request: ridgeRequest({ projectionDistance: 0 }) },
    { name: 'supersample=9', request: ridgeRequest({ supersample: 9 }) },
    { name: 'gutter=99', request: ridgeRequest({ gutter: 99 }) },
    {
      name: 'source normals mismatch',
      request: ridgeRequest({ sourceNormals: new Float32Array(9) }),
    },
    {
      name: 'empty pages',
      request: ridgeRequest({ pages: [] }),
    },
    {
      name: 'empty texture id',
      request: ridgeRequest({
        pages: [
          {
            textureId: '',
            width: SIZE,
            height: SIZE,
            triangles: quadReceiver([0.25, 0.25, 0.75, 0.75]),
          },
        ],
      }),
    },
    {
      name: 'non-finite source',
      request: (() => {
        const request = ridgeRequest()
        request.sourcePositions[0] = Number.NaN
        return request
      })(),
    },
    {
      name: 'non-finite UV',
      request: (() => {
        const request = ridgeRequest()
        request.pages[0]!.triangles[18] = Number.POSITIVE_INFINITY
        return request
      })(),
    },
  ]
}

let wasmModulePromise: Promise<NormalBakeWasmModule | null> | null = null
const HAS_WASM_ASSETS = existsSync(WASM_JS) && existsSync(WASM_BIN)

async function loadWasmForTest(): Promise<NormalBakeWasmModule | null> {
  if (!HAS_WASM_ASSETS) return null
  if (wasmModulePromise === null) {
    wasmModulePromise = (async () => {
      const module = (await import(pathToFileURL(WASM_JS).href)) as {
        initSync: (input: { module: WebAssembly.Module }) => unknown
        bake_packed: (request: Uint8Array) => Uint8Array
        frame_version: () => number
      }
      const wasmModule = new WebAssembly.Module(readFileSync(WASM_BIN))
      module.initSync({ module: wasmModule })
      return {
        bake_packed: (request: Uint8Array) => module.bake_packed(request),
        frame_version: () => module.frame_version(),
      }
    })()
  }
  return wasmModulePromise
}

function normalizeResult(result: NormalBakeKernelResult): unknown {
  if (!result.ok) {
    return {
      ok: false,
      code: result.code,
      message: result.message,
      pages: result.pages ?? null,
    }
  }
  return {
    ok: true,
    sourceTriangles: result.sourceTriangles,
    sourceTrianglesUsed: result.sourceTrianglesUsed,
    degenerateSourceTriangles: result.degenerateSourceTriangles,
    ambiguousSamples: result.ambiguousSamples,
    usedSourceTriangleIndices: result.usedSourceTriangleIndices ?? null,
    ambiguousSourceTriangleIndices: result.ambiguousSourceTriangleIndices ?? null,
    sourceTriangleFirstHitCounts: result.sourceTriangleFirstHitCounts ?? null,
    sourceTriangleThroughCounts: result.sourceTriangleThroughCounts ?? null,
    pages: result.pages.map((page) => ({
      textureId: page.textureId,
      width: page.width,
      height: page.height,
      stats: page.stats,
      pixels: Array.from(page.pixels),
    })),
  }
}

function assertParity(request: NormalBakeKernelRequest, module: NormalBakeWasmModule): void {
  const ts = bakeNormalsKernel(request)
  const wasm = executePackedNormalBake(request, module).result
  expect(normalizeResult(wasm)).toEqual(normalizeResult(ts))
}

describe('normal bake packed frames', () => {
  it('round-trips an A4 request and response through the shared binary layout', () => {
    const request = ridgeRequest({ reportSourceUsage: true })
    const packed = packNormalBakeRequest(request)
    const unpacked = unpackNormalBakeRequest(packed)
    expect(unpacked.request.requestId).toBe(0)
    expect(unpacked.request.projectionDistance).toBe(request.projectionDistance)
    expect(unpacked.request.supersample).toBe(request.supersample)
    expect(unpacked.request.gutter).toBe(request.gutter)
    expect([...unpacked.request.sourcePositions]).toEqual([...request.sourcePositions])
    expect([...unpacked.request.sourceNormals]).toEqual([...request.sourceNormals])
    expect(unpacked.request.reportSourceUsage).toBe(true)
    expect(unpacked.request.pages).toHaveLength(1)
    expect([...unpacked.request.pages[0]!.triangles]).toEqual([
      ...request.pages[0]!.triangles,
    ])

    const result = bakeNormalsKernel(request)
    const responseBytes = packNormalBakeResponse(result)
    expect(unpackNormalBakeResponse(responseBytes)).toEqual(result)
  })

  it('rejects malformed frames: magic, version, truncation, trailing bytes and strides', () => {
    const packed = packNormalBakeRequest(ridgeRequest())
    const badMagic = packed.slice()
    badMagic[0] = 0
    expect(() => unpackNormalBakeRequest(badMagic)).toThrow(/unknown magic/)

    const badVersion = packed.slice()
    new DataView(badVersion.buffer, badVersion.byteOffset, badVersion.byteLength).setUint32(
      4,
      NORMAL_BAKE_PACKED_VERSION + 1,
      true,
    )
    expect(() => unpackNormalBakeRequest(badVersion)).toThrow(/version .* unsupported/)

    expect(() => unpackNormalBakeRequest(packed.slice(0, packed.length - 1))).toThrow(
      /truncated/,
    )
    const trailing = new Uint8Array(packed.length + 1)
    trailing.set(packed, 0)
    expect(() => unpackNormalBakeRequest(trailing)).toThrow(/trailing bytes/)

    const badStride = packed.slice()
    // sourcePositions length field starts at 4+4+4+8+4+4+5*8+4 = 76
    new DataView(badStride.buffer, badStride.byteOffset, badStride.byteLength).setBigUint64(
      72,
      123n,
      true,
    )
    expect(() => unpackNormalBakeRequest(badStride)).toThrow(/stride|multiple of 9/)

    const badResponse = packNormalBakeResponse(bakeNormalsKernel(ridgeRequest()))
    expect(() => unpackNormalBakeResponse(badResponse.slice(0, -2))).toThrow(/truncated/)
  })

  it('rejects a packed request whose declared page strides are inconsistent', () => {
    const packed = packNormalBakeRequest(ridgeRequest())
    // Layout: magic/version/flags(12) + f64/i32/i32(16) + 5*u64 limits(40)
    // + sourceCount(4) + 2*u64 floats(16) = 88; payload 2*36 f32 = 288
    // -> 376; pageCount(4)->380; string len+4 -> 388; w/h(8)->396;
    // triangleCount(4)->400; triangleFloats(8) starts at 400.
    const mutated = packed.slice()
    const view = new DataView(mutated.buffer, mutated.byteOffset, mutated.byteLength)
    expect(view.getBigUint64(400, true)).toBe(
      BigInt(2 * NORMAL_BAKE_RECEIVER_STRIDE),
    )
    view.setBigUint64(400, BigInt(NORMAL_BAKE_RECEIVER_STRIDE), true)
    expect(() => unpackNormalBakeRequest(mutated)).toThrow(/malformed|truncated/)
  })
})

async function captureRealMultiPageRequest(): Promise<NormalBakeKernelRequest> {
  const fixtureDocument: ProjectDocument = decodeProjectArchive(
    readFileSync(path.join(ROOT, REAL_FIXTURE_REL)),
  )
  const receiverPart = fixtureDocument.parts.find(
    (part) => part.id === REAL_RECEIVER_PART_ID,
  )
  if (receiverPart === undefined) throw new Error(`missing fixture part ${REAL_RECEIVER_PART_ID}`)
  const selected = new Set<string>(REAL_RECEIVER_PAGES)
  const receiverFaceIds: string[] = []
  for (const face of receiverPart.mesh.faces) {
    if (face.uvs === null || face.textureId === null || !selected.has(face.textureId)) {
      continue
    }
    receiverFaceIds.push(face.id)
  }
  let captured: NormalBakeKernelRequest | null = null
  const result = await prepareNormalBakeCandidate({
    document: fixtureDocument,
    sourcePartIds: [...REAL_SOURCE_PART_IDS],
    receiverFaceIds,
    projectionDistance: REAL_PROJECTION_DISTANCE,
    supersample: REAL_SUPERSAMPLE,
    gutter: REAL_GUTTER,
    runBake: (request) => {
      captured = request
      return {
        promise: Promise.resolve({
          ok: false,
          code: 'invalid-input',
          message: 'request capture',
        }),
        cancel: () => {},
      }
    },
  })
  expect(result.ok).toBe(false)
  if (captured === null) throw new Error('planner did not issue a normal bake request')
  return captured
}

describe('portable Rust normal baker Wasm parity (lowpoly-modler-a8h.11)', () => {
  it.skipIf(!HAS_WASM_ASSETS)(
    'matches the TypeScript kernel on ridge, overlap, source usage and malformed fixtures',
    async () => {
      const module = await loadWasmForTest()
      expect(module).not.toBeNull()
      const wasm = module!
      expect(wasm.frame_version()).toBe(NORMAL_BAKE_PACKED_VERSION)

      assertParity(ridgeRequest(), wasm)
      assertParity(ridgeRequest({ gutter: 2 }), wasm)
      assertParity(ridgeRequest({ supersample: 4, projectionDistance: 0.6 }), wasm)
      assertParity(overlapRequest('equivalent'), wasm)
      assertParity(overlapRequest('incompatible'), wasm)
      assertParity(overlapRequest('mirrored'), wasm)
      assertParity(studRequest(), wasm)
      for (const fixture of malformedRequests()) {
        assertParity(fixture.request, wasm)
      }
      // Structurally un-packable TS request: the worker's typed TypeScript
      // fallback path returns the ordinary kernel error.
      const broken = ridgeRequest({ sourcePositions: new Float32Array(8) })
      expect(() => packNormalBakeRequest(broken)).toThrow(/multiple of 9/)
      expect(normalizeResult(bakeNormalsKernel(broken))).toMatchObject({
        ok: false,
        code: 'invalid-input',
      })
    },
  )

  it.skipIf(!HAS_WASM_ASSETS)('matches TypeScript budget rejection and source usage', async () => {
    const module = await loadWasmForTest()
    const wasm = module!
    const request = studRequest()
    const ts = bakeNormalsKernel(request)
    const wasmResult = executePackedNormalBake(request, wasm).result
    expect(normalizeResult(wasmResult)).toEqual(normalizeResult(ts))
    if (!ts.ok || !wasmResult.ok) throw new Error('stud bake failed')
    expect(wasmResult.usedSourceTriangleIndices).toEqual(ts.usedSourceTriangleIndices)
    expect(wasmResult.sourceTriangleFirstHitCounts).toEqual(ts.sourceTriangleFirstHitCounts)
    expect(wasmResult.sourceTriangleThroughCounts).toEqual(ts.sourceTriangleThroughCounts)

    const tight = {
      maxSourceTriangles: 300_000,
      maxReceiverTriangles: 200_000,
      maxOutputTexels: 4_194_304,
      maxSamples: 10,
      maxPages: 16,
    }
    const requestWithLimits = ridgeRequest()
    // TS budget check via options, Wasm via packed limits.
    const tsBudget = bakeNormalsKernel(requestWithLimits, { limits: tight })
    expect(tsBudget.ok).toBe(false)
    const packed = packNormalBakeRequest(requestWithLimits, tight)
    const moduleWithLimits: NormalBakeWasmModule = {
      bake_packed: wasm.bake_packed,
      frame_version: wasm.frame_version,
    }
    const wasmBudget = unpackNormalBakeResponse(moduleWithLimits.bake_packed(packed))
    expect(wasmBudget).toEqual(tsBudget)
    void budgetRequest
  })

  it.skipIf(!HAS_WASM_ASSETS || !existsSync(path.join(ROOT, REAL_FIXTURE_REL)))(
    'matches the TypeScript kernel on the real multi-page Manta Frigate workload and error parity',
    async () => {
      const module = await loadWasmForTest()
      const wasm = module!
      const request = await captureRealMultiPageRequest()
      expect(request.pages.length).toBeGreaterThanOrEqual(2)
      expect(request.sourcePositions.length).toBeGreaterThan(1000)
      assertParity(request, wasm)

      const errorRequest = ridgeRequest({ projectionDistance: 0 })
      assertParity(errorRequest, wasm)

      const realError = { ...request, projectionDistance: 0 }
      assertParity(realError, wasm)
    },
    30_000,
  )
})
