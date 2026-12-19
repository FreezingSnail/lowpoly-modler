import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build as esbuildBuild } from 'esbuild'
import {
  bakeNormalsKernel,
  runNormalBake,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeWorkerDiagnostics,
  type NormalBakeWorkerResponse,
} from './normalBakeKernel'
import { loadNormalBakeWasm } from './normalBakeWasm'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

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
): Float32Array {
  const [u0, v0, u1, v1] = uvRect
  const corners: V3[] = [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
  ]
  const uvs: Array<[number, number]> = [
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

function ridgeRequest(): NormalBakeKernelRequest {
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
    for (let i = 1; i <= 3; i += 1) normals.push(...tri.n)
  }
  return {
    type: 'geometry-normal-bake',
    requestId: 1,
    projectionDistance: 0.6,
    supersample: 2,
    gutter: 0,
    sourcePositions: new Float32Array(positions),
    sourceNormals: new Float32Array(normals),
    pages: [
      {
        textureId: 'page',
        width: 16,
        height: 16,
        triangles: quadReceiver([0.25, 0.25, 0.75, 0.75]),
      },
    ],
  }
}

async function workerSource(): Promise<string> {
  const built = await esbuildBuild({
    entryPoints: [path.join(ROOT, 'src/paint/normalBakeKernel.worker.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    write: false,
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  if (code === undefined) throw new Error('worker bundle failed')
  return `const { parentPort } = require('node:worker_threads');
globalThis.self = {
  addEventListener(type, listener) {
    if (type === 'message') parentPort.on('message', (data) => listener({ data }));
  },
  postMessage(message, transfer) {
    parentPort.postMessage(message, Array.isArray(transfer) ? transfer : []);
  },
};
${code}
`
}

interface WorkerOutcome {
  result: NormalBakeKernelResult
  diagnostics: NormalBakeWorkerDiagnostics | undefined
  elapsedMs: number
}

function runWorker(
  source: string,
  request: NormalBakeKernelRequest,
): { worker: Worker; outcome: Promise<WorkerOutcome> } {
  const worker = new Worker(source, { eval: true })
  const started = performance.now()
  const outcome = new Promise<WorkerOutcome>((resolve, reject) => {
    worker.once('message', (message: NormalBakeWorkerResponse) => {
      resolve({
        result: message.result,
        diagnostics: message.diagnostics,
        elapsedMs: performance.now() - started,
      })
    })
    worker.once('error', reject)
    worker.postMessage(request, [
      request.sourcePositions.buffer as ArrayBuffer,
      request.sourceNormals.buffer as ArrayBuffer,
      ...request.pages.map((page) => page.triangles.buffer as ArrayBuffer),
    ])
  })
  return { worker, outcome }
}

function canonical(result: NormalBakeKernelResult): unknown {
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
    pages: result.pages.map((page) => ({
      textureId: page.textureId,
      width: page.width,
      height: page.height,
      stats: page.stats,
      pixels: Array.from(page.pixels),
    })),
    sourceTriangles: result.sourceTriangles,
    sourceTrianglesUsed: result.sourceTrianglesUsed,
    degenerateSourceTriangles: result.degenerateSourceTriangles,
    ambiguousSamples: result.ambiguousSamples,
  }
}

describe('normal bake worker executor comparison (lowpoly-modler-a8h.11)', () => {
  it('keeps the default TypeScript path unchanged and reports its diagnostics', async () => {
    const source = await workerSource()
    const request = ridgeRequest()
    const expected = bakeNormalsKernel({
      ...request,
      sourcePositions: request.sourcePositions.slice(),
      sourceNormals: request.sourceNormals.slice(),
      pages: request.pages.map((page) => ({
        ...page,
        triangles: page.triangles.slice(),
      })),
    })
    const { worker, outcome } = runWorker(source, request)
    const settled = await outcome
    await worker.terminate()
    expect(canonical(settled.result)).toEqual(canonical(expected))
    expect(settled.diagnostics?.executor).toBe('typescript')
    expect(settled.diagnostics?.fallback).toBeUndefined()
    expect(settled.diagnostics?.kernelMs).toBeGreaterThanOrEqual(0)
  }, 30_000)

  it('falls back to the TypeScript kernel when the local Wasm assets are unavailable', async () => {
    const source = await workerSource()
    const request = ridgeRequest()
    request.executor = 'wasm'
    const expected = bakeNormalsKernel({
      ...request,
      sourcePositions: request.sourcePositions.slice(),
      sourceNormals: request.sourceNormals.slice(),
      pages: request.pages.map((page) => ({
        ...page,
        triangles: page.triangles.slice(),
      })),
    })
    const { worker, outcome } = runWorker(source, request)
    const settled = await outcome
    await worker.terminate()
    expect(canonical(settled.result)).toEqual(canonical(expected))
    expect(settled.diagnostics?.executor).toBe('typescript')
    expect(settled.diagnostics?.fallback).toMatch(
      /Normal bake Wasm|import|fetch|Failed|URL|scheme|http/i,
    )
  }, 30_000)

  it('loads the generated assets through the loader or rejects so the worker can fall back', async () => {
    await expect(
      loadNormalBakeWasm({
        baseUrl: '/',
        locationHref: 'http://127.0.0.1:1/',
        importModule: async () => {
          throw new Error('module unavailable')
        },
      }),
    ).rejects.toThrow(/module unavailable/)
    await expect(
      loadNormalBakeWasm({
        baseUrl: '/',
        locationHref: 'http://127.0.0.1:1/',
        importModule: async () => ({ default: () => {} }),
      }),
    ).rejects.toThrow(/initializer|missing/i)
  })

  it('cancels a running worker job and terminates exactly once', async () => {
    const source = await workerSource()
    const workerFactory = () => {
      const worker = new Worker(source, { eval: true })
      let terminated = 0
      const listeners = new Map<string, Set<(event: { data?: unknown; message?: string }) => void>>([
        ['message', new Set()],
        ['error', new Set()],
      ])
      worker.on('message', (data) => {
        for (const listener of listeners.get('message')!) listener({ data })
      })
      worker.on('error', (error) => {
        for (const listener of listeners.get('error')!) listener({ message: error.message })
      })
      return {
        postMessage(message: unknown, transfer?: readonly Transferable[]) {
          worker.postMessage(message, transfer as unknown as ArrayBuffer[] | undefined)
        },
        terminate() {
          terminated += 1
          void worker.terminate()
        },
        addEventListener(type: 'message' | 'error', listener: (event: { data?: unknown; message?: string }) => void) {
          const set = listeners.get(type)
          if (set !== undefined) set.add(listener)
        },
        removeEventListener(type: 'message' | 'error', listener: (event: { data?: unknown; message?: string }) => void) {
          const set = listeners.get(type)
          if (set !== undefined) set.delete(listener)
        },
        terminatedCount: () => terminated,
      }
    }
    let holder: ReturnType<typeof workerFactory> | null = null
    const request = ridgeRequest()
    request.executor = 'wasm'
    request.pages = [
      {
        textureId: 'big',
        width: 256,
        height: 256,
        triangles: quadReceiver([0.0, 0.0, 1.0, 1.0]),
      },
    ]
    const handle = runNormalBake(request, {
      executor: 'wasm',
      workerFactory: () => {
        holder = workerFactory()
        return holder as never
      },
    })
    handle.cancel()
    const result = await handle.promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('cancelled')
    expect(holder!.terminatedCount()).toBe(1)
  }, 30_000)
})
