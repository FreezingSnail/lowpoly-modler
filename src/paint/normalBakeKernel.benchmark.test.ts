import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build as esbuildBuild } from 'esbuild'
import {
  NORMAL_BAKE_RECEIVER_STRIDE,
  bakeNormalsKernel,
  runNormalBake,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeQueryCounters,
  type NormalBakeWorkerLike,
} from './normalBakeKernel'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { prepareNormalBakeCandidate } from '../editor/normalBakeAction'
import { decodeProjectArchive } from '../storage/projectArchive'

/**
 * Permanent normal-bake spatial bucket benchmark (lowpoly-modler-a8h.4).
 *
 * Run explicitly:
 *   NORMAL_BAKE_BENCHMARK=1 node_modules/.bin/vitest run src/paint/normalBakeKernel.benchmark.test.ts
 *
 * Writes evidence JSON/text under evidence/lowpoly-modler-a8h.4/. The
 * uncached leg disables only the last-query bucket cache; every other
 * kernel stage is identical to the cached production path. The real
 * multi-page workload is decoded from a checked-in project archive and
 * planned through `prepareNormalBakeCandidate`; worker evidence uses
 * node:worker_threads (never an in-process fake worker).
 */

const ENABLED = process.env.NORMAL_BAKE_BENCHMARK === '1'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EVIDENCE_DIR = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.4')
const WARM_REPS = 5
const SIZES = [256, 512, 1024] as const
const PROJECTION_DISTANCE = 0.6
const SUPERSAMPLE = 2
const MULTI_PAGES = 4
const MULTI_PAGE_SIZE = 256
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
  const n: V3 = [0, 0, 1]
  const uvs: Array<[number, number]> = [
    [u0, v0],
    [u1, v0],
    [u1, v1],
    [u0, v1],
  ]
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

function singlePageRequest(size: number): NormalBakeKernelRequest {
  const source = ridgeSource()
  return {
    type: 'geometry-normal-bake',
    requestId: 1,
    projectionDistance: PROJECTION_DISTANCE,
    supersample: SUPERSAMPLE,
    gutter: 0,
    sourcePositions: source.positions,
    sourceNormals: source.normals,
    pages: [
      {
        textureId: 'ridge-page',
        width: size,
        height: size,
        triangles: quadReceiver([0, 0, 1, 1]),
      },
    ],
    reportSourceUsage: true,
  }
}

function digestKernelResult(result: NormalBakeKernelResult): string {
  const hash = createHash('sha256')
  if (!result.ok) {
    hash.update(JSON.stringify({
      ok: false,
      code: result.code,
      message: result.message,
      pages: result.pages,
    }))
    return hash.digest('hex')
  }
  hash.update(JSON.stringify({
    ok: true,
    sourceTriangles: result.sourceTriangles,
    sourceTrianglesUsed: result.sourceTrianglesUsed,
    degenerateSourceTriangles: result.degenerateSourceTriangles,
    ambiguousSamples: result.ambiguousSamples,
    usedSourceTriangleIndices: result.usedSourceTriangleIndices,
    ambiguousSourceTriangleIndices: result.ambiguousSourceTriangleIndices,
    sourceTriangleFirstHitCounts: result.sourceTriangleFirstHitCounts,
    sourceTriangleThroughCounts: result.sourceTriangleThroughCounts,
    pages: result.pages.map((page) => ({
      textureId: page.textureId,
      width: page.width,
      height: page.height,
      stats: page.stats,
    })),
  }))
  for (const page of result.pages) hash.update(page.pixels)
  return hash.digest('hex')
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function cloneKernelRequest(request: NormalBakeKernelRequest): NormalBakeKernelRequest {
  return {
    ...request,
    sourcePositions: request.sourcePositions.slice(),
    sourceNormals: request.sourceNormals.slice(),
    pages: request.pages.map((page) => ({
      ...page,
      triangles: page.triangles.slice(),
    })),
  }
}

function transferListForRequest(request: NormalBakeKernelRequest): ArrayBuffer[] {
  const transfer: ArrayBuffer[] = [
    request.sourcePositions.buffer as ArrayBuffer,
    request.sourceNormals.buffer as ArrayBuffer,
  ]
  for (const page of request.pages) transfer.push(page.triangles.buffer as ArrayBuffer)
  return transfer
}

interface TimedOutcome {
  coldMs: number
  timesMs: number[]
  medianMs: number
  minMs: number
  maxMs: number
  digest: string
  counters: NormalBakeQueryCounters
  result: NormalBakeKernelResult
}

function timedKernel(
  request: NormalBakeKernelRequest,
  cacheSpatialBuckets: boolean,
): { ms: number; result: NormalBakeKernelResult; counters: NormalBakeQueryCounters } {
  const holder: { counters: NormalBakeQueryCounters | null } = { counters: null }
  const start = performance.now()
  const result = bakeNormalsKernel(request, {
    cacheSpatialBuckets,
    onQueryCounters: (counters) => { holder.counters = counters },
  })
  const ms = performance.now() - start
  if (holder.counters === null) throw new Error('missing query counters')
  return { ms, result, counters: holder.counters }
}

function measureKernel(
  request: NormalBakeKernelRequest,
  cacheSpatialBuckets: boolean,
): TimedOutcome {
  const cold = timedKernel(request, cacheSpatialBuckets)
  const digest = digestKernelResult(cold.result)
  const timesMs: number[] = []
  let last = cold
  for (let rep = 0; rep < WARM_REPS; rep += 1) {
    const run = timedKernel(request, cacheSpatialBuckets)
    expect(digestKernelResult(run.result)).toBe(digest)
    timesMs.push(run.ms)
    last = run
  }
  return {
    coldMs: cold.ms,
    timesMs,
    medianMs: median(timesMs),
    minMs: Math.min(...timesMs),
    maxMs: Math.max(...timesMs),
    digest,
    counters: last.counters,
    result: last.result,
  }
}

function assertCounterParity(
  cached: NormalBakeQueryCounters,
  uncached: NormalBakeQueryCounters,
): void {
  expect(cached.queries).toBe(uncached.queries)
  expect(cached.narrowRayTests).toBe(uncached.narrowRayTests)
  expect(cached.candidateVisits).toBe(uncached.candidateVisits)
  expect(cached.visitedStampsSkipped).toBe(uncached.visitedStampsSkipped)
  expect(cached.bucketReferencesIterated).toBe(uncached.bucketReferencesIterated)
  expect(cached.bucketEntriesIterated).toBe(uncached.bucketEntriesIterated)
  expect(cached.largeTriangleCandidates).toBe(uncached.largeTriangleCandidates)
  expect(cached.bucketCacheHits + cached.bucketCacheMisses).toBe(cached.queries)
  expect(cached.bucketLookupPasses).toBe(cached.bucketCacheMisses)
  expect(uncached.bucketCacheHits).toBe(0)
  expect(uncached.bucketCacheMisses).toBe(uncached.queries)
  expect(uncached.bucketLookupPasses).toBe(uncached.queries)
  expect(cached.gridBucketLookups).toBeLessThanOrEqual(uncached.gridBucketLookups)
}

function greyPage(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(MULTI_PAGE_SIZE * MULTI_PAGE_SIZE * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 170
    pixels[i + 1] = 160
    pixels[i + 2] = 150
    pixels[i + 3] = 255
  }
  return { id, ownerPartId, width: MULTI_PAGE_SIZE, height: MULTI_PAGE_SIZE, pixels }
}

function quadPart(id: string, textureId: string): PartRecord {
  const vertices = [
    { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
    { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
    { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
  ]
  const face: Face = {
    id: `${id}-face`,
    vertexIds: vertices.map((v) => v.id),
    baseColor: [200, 30, 30, 255],
    textureId,
    slot: 0,
    uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
  }
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: { vertices, faces: [face] },
  })
}

function ridgePart(id: string): PartRecord {
  const p = (name: string, x: number, y: number, z: number) => ({
    id: `${id}-${name}`,
    position: { x, y, z } satisfies Vec3,
  })
  const a = p('a', -1, -1, 0.04)
  const b = p('b', 0, -1, 0.54)
  const c = p('c', 0, 1, 0.54)
  const d = p('d', -1, 1, 0.04)
  const e = p('e', 1, -1, 0.04)
  const f = p('f', 1, 1, 0.04)
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      { id: `${id}-left`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [90, 90, 200, 255], textureId: null, slot: null, uvs: null },
      { id: `${id}-right`, vertexIds: [b.id, e.id, f.id, c.id], baseColor: [90, 200, 90, 255], textureId: null, slot: null, uvs: null },
    ],
  }
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function buildMultiPageDocument(): ProjectDocument {
  const receivers = Array.from({ length: MULTI_PAGES }, (_, i) => `receiver-${i}`)
  return createProject({
    id: 'normal-bake-benchmark-multipage',
    name: 'Normal bake benchmark multipage',
    parts: [
      ...receivers.map((id, i) => quadPart(id, `page-${i}`)),
      ridgePart('source'),
    ],
    textures: receivers.map((id, i) => greyPage(`page-${i}`, id)),
  })
}

interface PlannedSelection {
  sourcePartIds: readonly string[]
  receiverPartIds?: readonly string[]
  receiverFaceIds?: readonly string[]
  projectionDistance: number
  supersample: number
  gutter: number
}

/**
 * Capture the real kernel request the public planner would send to the
 * worker. The stub `runBake` only records that request; no baking or
 * worker evidence is derived from this stub.
 */
async function capturePlannedRequest(
  document: ProjectDocument,
  selection: PlannedSelection,
): Promise<NormalBakeKernelRequest> {
  const holder: { request: NormalBakeKernelRequest | null } = { request: null }
  const result = await prepareNormalBakeCandidate({
    document,
    sourcePartIds: selection.sourcePartIds,
    receiverPartIds: selection.receiverPartIds,
    receiverFaceIds: selection.receiverFaceIds,
    projectionDistance: selection.projectionDistance,
    supersample: selection.supersample,
    gutter: selection.gutter,
    runBake: (request) => {
      holder.request = request
      return {
        promise: Promise.resolve({ ok: false, code: 'invalid-input', message: 'request capture' }),
        cancel: () => {},
      }
    },
  })
  expect(result.ok).toBe(false)
  if (holder.request === null) throw new Error('planner did not issue a normal bake request')
  return holder.request
}

async function bundleEntry(entryRelativePath: string): Promise<string> {
  const built = await esbuildBuild({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    write: false,
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  if (code === undefined) throw new Error(`esbuild produced no output for ${entryRelativePath}`)
  return code
}

/** Production worker module bundle adapted to node:worker_threads. */
function productionWorkerSource(bundle: string): string {
  return `const { parentPort } = require('node:worker_threads');
globalThis.self = {
  addEventListener(type, listener) {
    if (type === 'message') parentPort.on('message', (data) => listener({ data }));
  },
  postMessage(message, transfer) {
    parentPort.postMessage(message, Array.isArray(transfer) ? transfer : []);
  },
};
${bundle}
`
}

interface FixtureWorkerResponse {
  result: NormalBakeKernelResult
  counters: NormalBakeQueryCounters
  kernelMs: number
}

interface FixtureWorkerRun {
  ms: number
  kernelMs: number
  result: NormalBakeKernelResult
  counters: NormalBakeQueryCounters
  terminated: boolean
  exitCode: number
}

async function runFixtureWorker(
  fixtureBundle: string,
  request: NormalBakeKernelRequest,
  cacheSpatialBuckets: boolean,
): Promise<FixtureWorkerRun> {
  const payload = cloneKernelRequest(request)
  const worker = new Worker(fixtureBundle, { eval: true })
  const exited = new Promise<number>((resolve) => {
    worker.once('exit', (code) => resolve(code))
  })
  const started = performance.now()
  const response = await new Promise<FixtureWorkerResponse>((resolve, reject) => {
    worker.once('message', (message: FixtureWorkerResponse) => resolve(message))
    worker.once('error', (error) => reject(error))
    worker.postMessage(
      { request: payload, cacheSpatialBuckets },
      transferListForRequest(payload),
    )
  })
  const ms = performance.now() - started
  await worker.terminate()
  const exitCode = await exited
  return {
    ms,
    kernelMs: response.kernelMs,
    result: response.result,
    counters: response.counters,
    terminated: true,
    exitCode,
  }
}

interface FixtureWorkerOutcome {
  coldMs: number
  coldKernelMs: number
  timesMs: number[]
  kernelTimesMs: number[]
  medianMs: number
  kernelMedianMs: number
  digest: string
  counters: NormalBakeQueryCounters
  result: NormalBakeKernelResult
  terminatedEveryRun: boolean
  exitCodes: number[]
}

async function measureFixtureWorker(
  fixtureBundle: string,
  request: NormalBakeKernelRequest,
  cacheSpatialBuckets: boolean,
): Promise<FixtureWorkerOutcome> {
  const cold = await runFixtureWorker(fixtureBundle, request, cacheSpatialBuckets)
  const digest = digestKernelResult(cold.result)
  const timesMs: number[] = []
  const kernelTimesMs: number[] = []
  const exitCodes = [cold.exitCode]
  let last = cold
  let terminatedEveryRun = cold.terminated
  for (let rep = 0; rep < WARM_REPS; rep += 1) {
    const run = await runFixtureWorker(fixtureBundle, request, cacheSpatialBuckets)
    expect(digestKernelResult(run.result)).toBe(digest)
    expect(run.counters).toEqual(cold.counters)
    terminatedEveryRun = terminatedEveryRun && run.terminated
    exitCodes.push(run.exitCode)
    timesMs.push(run.ms)
    kernelTimesMs.push(run.kernelMs)
    last = run
  }
  return {
    coldMs: cold.ms,
    coldKernelMs: cold.kernelMs,
    timesMs,
    kernelTimesMs,
    medianMs: median(timesMs),
    kernelMedianMs: median(kernelTimesMs),
    digest,
    counters: last.counters,
    result: last.result,
    terminatedEveryRun,
    exitCodes,
  }
}

interface ProductionWorkerRun {
  ms: number
  result: NormalBakeKernelResult
  terminated: boolean
  terminatedCount: number
}

async function runProductionWorkerModule(
  workerSource: string,
  request: NormalBakeKernelRequest,
): Promise<ProductionWorkerRun> {
  const terminations: Array<Promise<unknown>> = []
  let terminatedCount = 0
  const workerFactory = (): NormalBakeWorkerLike => {
    const worker = new Worker(workerSource, { eval: true })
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
    const exited = new Promise<number>((resolve) => {
      worker.once('exit', (code) => resolve(code))
    })
    return {
      postMessage(message, transfer) {
        worker.postMessage(message, transfer as unknown as ArrayBuffer[] | undefined)
      },
      terminate() {
        terminatedCount += 1
        const terminated = worker.terminate()
        terminations.push(Promise.all([terminated, exited]))
      },
      addEventListener(type, listener) {
        const set = listeners.get(type)
        if (set !== undefined) set.add(listener)
      },
      removeEventListener(type, listener) {
        const set = listeners.get(type)
        if (set !== undefined) set.delete(listener)
      },
    }
  }
  const started = performance.now()
  const handle = runNormalBake(cloneKernelRequest(request), {
    workerFactory,
    timeoutMs: 120_000,
  })
  const result = await handle.promise
  const ms = performance.now() - started
  await Promise.all(terminations)
  return { ms, result, terminated: terminatedCount === 1, terminatedCount }
}

interface ProductionWorkerOutcome {
  coldMs: number
  timesMs: number[]
  medianMs: number
  digest: string
  result: NormalBakeKernelResult
  terminatedEveryRun: boolean
  terminatedCount: number
}

async function measureProductionWorkerModule(
  workerSource: string,
  request: NormalBakeKernelRequest,
): Promise<ProductionWorkerOutcome> {
  const cold = await runProductionWorkerModule(workerSource, request)
  const digest = digestKernelResult(cold.result)
  const timesMs: number[] = []
  let last = cold
  let terminatedEveryRun = cold.terminated
  let terminatedCount = cold.terminatedCount
  for (let rep = 0; rep < WARM_REPS; rep += 1) {
    const run = await runProductionWorkerModule(workerSource, request)
    expect(digestKernelResult(run.result)).toBe(digest)
    terminatedEveryRun = terminatedEveryRun && run.terminated
    terminatedCount += run.terminatedCount
    timesMs.push(run.ms)
    last = run
  }
  return {
    coldMs: cold.ms,
    timesMs,
    medianMs: median(timesMs),
    digest,
    result: last.result,
    terminatedEveryRun,
    terminatedCount,
  }
}

function round(value: number, digits = 3): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

interface PairSummary {
  digestMatch: boolean
  cold: { uncachedMs: number; cachedMs: number }
  warmMedian: { uncachedMs: number; cachedMs: number; speedup: number }
  warmTimesMs: { uncached: number[]; cached: number[] }
  counters: {
    uncached: NormalBakeQueryCounters
    cached: NormalBakeQueryCounters
    gridBucketLookupReduction: number
    queries: number
    narrowRayTestsMatch: boolean
    candidateVisitsMatch: boolean
    largeTriangleCandidatesMatch: boolean
  }
}

function summarizePair(
  uncached: {
    coldMs: number
    timesMs: number[]
    medianMs: number
    digest: string
    counters: NormalBakeQueryCounters
  },
  cached: {
    coldMs: number
    timesMs: number[]
    medianMs: number
    digest: string
    counters: NormalBakeQueryCounters
  },
): PairSummary {
  return {
    digestMatch: cached.digest === uncached.digest,
    cold: {
      uncachedMs: round(uncached.coldMs),
      cachedMs: round(cached.coldMs),
    },
    warmMedian: {
      uncachedMs: round(uncached.medianMs),
      cachedMs: round(cached.medianMs),
      speedup: round(uncached.medianMs / cached.medianMs),
    },
    warmTimesMs: {
      uncached: uncached.timesMs.map((t) => round(t)),
      cached: cached.timesMs.map((t) => round(t)),
    },
    counters: {
      uncached: { ...uncached.counters },
      cached: { ...cached.counters },
      gridBucketLookupReduction: round(
        (1 - cached.counters.gridBucketLookups / uncached.counters.gridBucketLookups) * 100,
      ),
      queries: uncached.counters.queries,
      narrowRayTestsMatch:
        cached.counters.narrowRayTests === uncached.counters.narrowRayTests,
      candidateVisitsMatch:
        cached.counters.candidateVisits === uncached.counters.candidateVisits,
      largeTriangleCandidatesMatch:
        cached.counters.largeTriangleCandidates === uncached.counters.largeTriangleCandidates,
    },
  }
}

function describeRequestPages(
  request: NormalBakeKernelRequest,
  result: NormalBakeKernelResult,
): Array<Record<string, unknown>> {
  const statsById = result.ok
    ? new Map(result.pages.map((page) => [page.textureId, page.stats] as const))
    : new Map()
  return request.pages.map((page) => ({
    textureId: page.textureId,
    width: page.width,
    height: page.height,
    receiverTriangles: page.triangles.length / NORMAL_BAKE_RECEIVER_STRIDE,
    stats: statsById.get(page.textureId) ?? null,
  }))
}

describe.skipIf(!ENABLED)('normal bake spatial bucket benchmark (lowpoly-modler-a8h.4)', () => {
  it('records cold/warm evidence for ridge, synthetic multipage, real multipage, and real worker execution', async () => {
    const singlePage = SIZES.map((size) => {
      const request = singlePageRequest(size)
      const uncached = measureKernel(request, false)
      const cached = measureKernel(request, true)
      assertCounterParity(cached.counters, uncached.counters)
      expect(cached.digest).toBe(uncached.digest)
      expect(cached.result.ok).toBe(true)
      return {
        size,
        page: `${size}x${size}`,
        supersample: SUPERSAMPLE,
        projectionDistance: PROJECTION_DISTANCE,
        warmReps: WARM_REPS,
        ...summarizePair(uncached, cached),
      }
    })

    // Preserve synthetic multi-page direct-kernel evidence (no fake worker).
    const syntheticMultiRequest = await capturePlannedRequest(buildMultiPageDocument(), {
      sourcePartIds: ['source'],
      receiverPartIds: Array.from({ length: MULTI_PAGES }, (_, i) => `receiver-${i}`),
      projectionDistance: PROJECTION_DISTANCE,
      supersample: SUPERSAMPLE,
      gutter: 0,
    })
    const syntheticUncached = measureKernel(syntheticMultiRequest, false)
    const syntheticCached = measureKernel(syntheticMultiRequest, true)
    assertCounterParity(syntheticCached.counters, syntheticUncached.counters)
    expect(syntheticCached.digest).toBe(syntheticUncached.digest)
    expect(syntheticCached.result.ok).toBe(true)

    // Real checked-in multi-page workload: Manta Frigate hull pages.
    const fixtureBytes = readFileSync(path.join(ROOT, REAL_FIXTURE_REL))
    const fixtureSha256 = createHash('sha256').update(fixtureBytes).digest('hex')
    const fixtureDocument = decodeProjectArchive(fixtureBytes)
    const receiverPart = fixtureDocument.parts.find((part) => part.id === REAL_RECEIVER_PART_ID)
    if (receiverPart === undefined) throw new Error(`missing fixture receiver part ${REAL_RECEIVER_PART_ID}`)
    const selectedPageSet = new Set<string>(REAL_RECEIVER_PAGES)
    const realReceiverFaceIds: string[] = []
    const receiverFacesByPage: Record<string, number> = {}
    for (const face of receiverPart.mesh.faces) {
      if (face.uvs === null || face.textureId === null || !selectedPageSet.has(face.textureId)) continue
      realReceiverFaceIds.push(face.id)
      receiverFacesByPage[face.textureId] = (receiverFacesByPage[face.textureId] ?? 0) + 1
    }
    const missingSources = REAL_SOURCE_PART_IDS.filter(
      (id) => !fixtureDocument.parts.some((part) => part.id === id),
    )
    if (missingSources.length > 0) throw new Error(`missing fixture source parts: ${missingSources.join(', ')}`)
    const realRequest = await capturePlannedRequest(fixtureDocument, {
      sourcePartIds: REAL_SOURCE_PART_IDS,
      receiverFaceIds: realReceiverFaceIds,
      projectionDistance: REAL_PROJECTION_DISTANCE,
      supersample: REAL_SUPERSAMPLE,
      gutter: REAL_GUTTER,
    })

    const realDirectUncached = measureKernel(realRequest, false)
    const realDirectCached = measureKernel(realRequest, true)
    assertCounterParity(realDirectCached.counters, realDirectUncached.counters)
    expect(realDirectCached.digest).toBe(realDirectUncached.digest)
    expect(realDirectCached.result.ok).toBe(true)
    if (!realDirectCached.result.ok) throw new Error('real multipage direct bake failed')
    expect(realDirectCached.result.pages.length).toBeGreaterThanOrEqual(2)

    // Real worker execution: node:worker_threads running esbuild bundles of
    // (a) the test fixture hosting the actual production kernel with cache
    // toggle + counters and (b) the actual production worker module.
    const fixtureWorkerBundle = await bundleEntry('src/paint/normalBakeKernel.workerThreadFixture.ts')
    const productionWorkerBundle = productionWorkerSource(
      await bundleEntry('src/paint/normalBakeKernel.worker.ts'),
    )
    const realWorkerUncached = await measureFixtureWorker(fixtureWorkerBundle, realRequest, false)
    const realWorkerCached = await measureFixtureWorker(fixtureWorkerBundle, realRequest, true)
    assertCounterParity(realWorkerCached.counters, realWorkerUncached.counters)
    expect(realWorkerCached.digest).toBe(realWorkerUncached.digest)
    expect(realWorkerCached.terminatedEveryRun).toBe(true)
    expect(realWorkerUncached.terminatedEveryRun).toBe(true)
    expect(realWorkerUncached.counters).toEqual(realDirectUncached.counters)
    expect(realWorkerCached.counters).toEqual(realDirectCached.counters)
    expect(realWorkerCached.result.ok).toBe(true)

    const realProductionWorker = await measureProductionWorkerModule(productionWorkerBundle, realRequest)
    expect(realProductionWorker.digest).toBe(realDirectCached.digest)
    expect(realProductionWorker.terminatedEveryRun).toBe(true)
    expect(realProductionWorker.result.ok).toBe(true)

    // Error parity: planner-valid real request mutated to an invalid
    // projection distance, compared direct cached/uncached + real worker.
    const errorRequest = cloneKernelRequest(realRequest)
    errorRequest.projectionDistance = 0
    const errorUncached = timedKernel(errorRequest, false)
    const errorCached = timedKernel(errorRequest, true)
    const errorWorker = await runFixtureWorker(fixtureWorkerBundle, errorRequest, true)
    const errorDigests = {
      uncached: digestKernelResult(errorUncached.result),
      cached: digestKernelResult(errorCached.result),
      worker: digestKernelResult(errorWorker.result),
    }
    const errorParity =
      errorDigests.uncached === errorDigests.cached &&
      errorDigests.cached === errorDigests.worker &&
      !errorWorker.result.ok &&
      errorWorker.result.code === 'invalid-input'
    expect(errorParity).toBe(true)

    const singleDigestMatch = singlePage.every((entry) => entry.digestMatch === true)
    const syntheticDigestMatch =
      syntheticCached.digest === syntheticUncached.digest
    const realDirectDigestMatch =
      realDirectCached.digest === realDirectUncached.digest
    const realWorkerDigestMatch =
      realWorkerCached.digest === realWorkerUncached.digest
    const realWorkerMatchesDirectDigest =
      realWorkerCached.digest === realDirectCached.digest &&
      realWorkerUncached.digest === realDirectUncached.digest
    const realWorkerCountersMatchDirect =
      JSON.stringify(realWorkerCached.counters) === JSON.stringify(realDirectCached.counters) &&
      JSON.stringify(realWorkerUncached.counters) === JSON.stringify(realDirectUncached.counters)
    const realProductionMatchesDirectDigest =
      realProductionWorker.digest === realDirectCached.digest
    const workerTerminatedEveryRun =
      realWorkerCached.terminatedEveryRun &&
      realWorkerUncached.terminatedEveryRun &&
      realProductionWorker.terminatedEveryRun

    const evidence = {
      bead: 'lowpoly-modler-a8h.4',
      generatedAt: new Date().toISOString(),
      host: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cpuCount: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
      },
      baselineReference: 'docs/planning/2026-12-18-editor-performance/research/baseline.txt',
      fixture: {
        realWorkload: {
          path: REAL_FIXTURE_REL,
          sha256: fixtureSha256,
          byteLength: fixtureBytes.length,
          projectName: fixtureDocument.name,
          partCount: fixtureDocument.parts.length,
          faceCount: fixtureDocument.parts.reduce((sum, part) => sum + part.mesh.faces.length, 0),
          textureCount: fixtureDocument.textures.length,
          sourcePartIds: [...REAL_SOURCE_PART_IDS],
          sourceTriangles: realRequest.sourcePositions.length / 9,
          receiverPartId: REAL_RECEIVER_PART_ID,
          receiverFaceCount: realReceiverFaceIds.length,
          receiverFacesBySourcePage: receiverFacesByPage,
          selectedSourcePages: [...REAL_RECEIVER_PAGES],
          requestPages: describeRequestPages(realRequest, realDirectCached.result),
          supersample: REAL_SUPERSAMPLE,
          gutter: REAL_GUTTER,
          projectionDistance: REAL_PROJECTION_DISTANCE,
        },
        singlePage:
          '4-triangle 45-degree ridge source, 2-triangle full-coverage receiver quad, reportSourceUsage=true',
        syntheticMultiPage: `${MULTI_PAGES} x ${MULTI_PAGE_SIZE}x${MULTI_PAGE_SIZE} synthetic receiver quads, planner-captured request; direct kernel only`,
        supersample: SUPERSAMPLE,
        projectionDistance: PROJECTION_DISTANCE,
        warmReps: WARM_REPS,
        coldDefinition:
          'first timed invocation of each variant in this process; warm reps follow',
        uncachedDefinition:
          'cacheSpatialBuckets=false: fresh grid lookup per query; all narrow-phase/visited/large/tie/source-usage stages identical',
      },
      singlePageRidge: singlePage,
      syntheticMultiPage: {
        pages: MULTI_PAGES,
        pageSize: MULTI_PAGE_SIZE,
        descriptor: 'synthetic multi-page ridge receivers; direct kernel only (no worker claim)',
        directKernel: summarizePair(syntheticUncached, syntheticCached),
      },
      realMultiPageWorkload: {
        directKernel: summarizePair(realDirectUncached, realDirectCached),
        workerThreads: {
          executionLayer: {
            host: 'node:worker_threads (Node.js, not browser/DOM worker)',
            fixtureWorker:
              'esbuild CJS bundle of src/paint/normalBakeKernel.workerThreadFixture.ts hosting the actual production bakeNormalsKernel; fresh Worker per invocation, transferList buffers, terminate + await exit',
            productionWorkerModule:
              'esbuild CJS bundle of src/paint/normalBakeKernel.worker.ts adapted to node:worker_threads parentPort, driven by production runNormalBake/NormalBakeWorkerLike adapter; fresh Worker per invocation, real message transfer + terminate',
          },
          fixtureKernelWorker: {
            ...summarizePair(realWorkerUncached, realWorkerCached),
            coldKernelMs: {
              uncachedMs: round(realWorkerUncached.coldKernelMs),
              cachedMs: round(realWorkerCached.coldKernelMs),
            },
            warmKernelMedianMs: {
              uncachedMs: round(realWorkerUncached.kernelMedianMs),
              cachedMs: round(realWorkerCached.kernelMedianMs),
            },
            warmKernelTimesMs: {
              uncached: realWorkerUncached.kernelTimesMs.map((t) => round(t)),
              cached: realWorkerCached.kernelTimesMs.map((t) => round(t)),
            },
            terminatedEveryRun:
              realWorkerCached.terminatedEveryRun && realWorkerUncached.terminatedEveryRun,
            exitCodes: {
              uncached: realWorkerUncached.exitCodes,
              cached: realWorkerCached.exitCodes,
            },
          },
          productionWorkerModule: {
            coldMs: round(realProductionWorker.coldMs),
            warmTimesMs: realProductionWorker.timesMs.map((t) => round(t)),
            warmMedianMs: round(realProductionWorker.medianMs),
            digestMatchesDirectCached: realProductionMatchesDirectDigest,
            terminatedEveryRun: realProductionWorker.terminatedEveryRun,
            terminatedCount: realProductionWorker.terminatedCount,
          },
          fixtureDigestMatchesDirect: realWorkerMatchesDirectDigest,
          fixtureCountersMatchDirect: realWorkerCountersMatchDirect,
        },
        errorParity: {
          case: 'real request with projectionDistance=0',
          code: errorWorker.result.ok ? null : errorWorker.result.code,
          digests: errorDigests,
          match: errorParity,
        },
      },
      verification: {
        singlePageDigestMatch: singleDigestMatch,
        syntheticMultiPageDigestMatch: syntheticDigestMatch,
        realDirectDigestMatch,
        realWorkerFixtureDigestMatch: realWorkerDigestMatch,
        realWorkerFixtureMatchesDirectDigest: realWorkerMatchesDirectDigest,
        realWorkerFixtureCountersMatchDirect: realWorkerCountersMatchDirect,
        realProductionWorkerMatchesDirectDigest: realProductionMatchesDirectDigest,
        realErrorParity: errorParity,
        workerTerminatedEveryRun,
        cachedGridLookupsReduced:
          singlePage.every(
            (entry) =>
              entry.counters.cached.gridBucketLookups < entry.counters.uncached.gridBucketLookups,
          ) &&
          syntheticCached.counters.gridBucketLookups < syntheticUncached.counters.gridBucketLookups &&
          realDirectCached.counters.gridBucketLookups < realDirectUncached.counters.gridBucketLookups &&
          realWorkerCached.counters.gridBucketLookups < realWorkerUncached.counters.gridBucketLookups,
      },
    }

    expect(evidence.verification.singlePageDigestMatch).toBe(true)
    expect(evidence.verification.syntheticMultiPageDigestMatch).toBe(true)
    expect(evidence.verification.realDirectDigestMatch).toBe(true)
    expect(evidence.verification.realWorkerFixtureDigestMatch).toBe(true)
    expect(evidence.verification.realWorkerFixtureMatchesDirectDigest).toBe(true)
    expect(evidence.verification.realWorkerFixtureCountersMatchDirect).toBe(true)
    expect(evidence.verification.realProductionWorkerMatchesDirectDigest).toBe(true)
    expect(evidence.verification.realErrorParity).toBe(true)
    expect(evidence.verification.workerTerminatedEveryRun).toBe(true)
    expect(evidence.verification.cachedGridLookupsReduced).toBe(true)

    mkdirSync(EVIDENCE_DIR, { recursive: true })
    const jsonPath = path.join(EVIDENCE_DIR, 'normal-bake-bucket-cache-benchmark.json')
    writeFileSync(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`)

    const lines: string[] = []
    lines.push('lowpoly-modler-a8h.4 normal bake spatial bucket reuse benchmark')
    lines.push(`node ${evidence.host.node} ${evidence.host.platform}/${evidence.host.arch} ${evidence.host.cpu}`)
    lines.push('')
    for (const entry of singlePage) {
      const counters = entry.counters
      const warm = entry.warmMedian
      const cold = entry.cold
      lines.push(
        `ridge ${entry.size}: digestMatch=${String(entry.digestMatch)} ` +
          `cold uncached=${cold.uncachedMs}ms cached=${cold.cachedMs}ms ` +
          `warmMedian uncached=${warm.uncachedMs}ms cached=${warm.cachedMs}ms speedup=${warm.speedup}x ` +
          `gridLookups uncached=${counters.uncached.gridBucketLookups} cached=${counters.cached.gridBucketLookups} ` +
          `reduction=${counters.gridBucketLookupReduction}% ` +
          `queries=${counters.uncached.queries} narrowRays=${counters.uncached.narrowRayTests}`,
      )
    }
    const synthetic = evidence.syntheticMultiPage.directKernel
    lines.push('')
    lines.push(
      `synthetic multipage ${MULTI_PAGES}x${MULTI_PAGE_SIZE} direct kernel: digestMatch=${String(synthetic.digestMatch)} ` +
        `warmMedian uncached=${synthetic.warmMedian.uncachedMs}ms cached=${synthetic.warmMedian.cachedMs}ms speedup=${synthetic.warmMedian.speedup}x ` +
        `gridLookups uncached=${synthetic.counters.uncached.gridBucketLookups} cached=${synthetic.counters.cached.gridBucketLookups} ` +
        `reduction=${synthetic.counters.gridBucketLookupReduction}%`,
    )
    const real = evidence.realMultiPageWorkload
    const realFixture = evidence.fixture.realWorkload
    lines.push('')
    lines.push(
      `real fixture ${realFixture.path} sha256=${realFixture.sha256} bytes=${realFixture.byteLength} ` +
        `sources=${realFixture.sourcePartIds.length} (${realFixture.sourceTriangles} tris) ` +
        `receiver=${realFixture.receiverPartId} (${realFixture.receiverFaceCount} faces) ` +
        `pages=${realFixture.requestPages.map((p) => `${String(p.textureId)}:${String(p.width)}x${String(p.height)}:${String(p.receiverTriangles)}tris`).join(',')} ` +
        `supersample=${realFixture.supersample} projectionDistance=${realFixture.projectionDistance} gutter=${realFixture.gutter}`,
    )
    const realDirect = real.directKernel
    lines.push(
      `real multipage direct kernel: digestMatch=${String(realDirect.digestMatch)} ` +
        `cold uncached=${realDirect.cold.uncachedMs}ms cached=${realDirect.cold.cachedMs}ms ` +
        `warmMedian uncached=${realDirect.warmMedian.uncachedMs}ms cached=${realDirect.warmMedian.cachedMs}ms speedup=${realDirect.warmMedian.speedup}x ` +
        `gridLookups uncached=${realDirect.counters.uncached.gridBucketLookups} cached=${realDirect.counters.cached.gridBucketLookups} ` +
        `reduction=${realDirect.counters.gridBucketLookupReduction}% queries=${realDirect.counters.queries} ` +
        `narrowRays=${realDirect.counters.uncached.narrowRayTests}`,
    )
    const realWorker = real.workerThreads.fixtureKernelWorker
    lines.push(
      `real multipage node:worker_threads fixture kernel worker (production kernel bundle): digestMatch=${String(realWorker.digestMatch)} ` +
        `directDigestMatch=${String(real.workerThreads.fixtureDigestMatchesDirect)} ` +
        `directCountersMatch=${String(real.workerThreads.fixtureCountersMatchDirect)} ` +
        `cold roundTrip uncached=${realWorker.cold.uncachedMs}ms cached=${realWorker.cold.cachedMs}ms ` +
        `warmMedian roundTrip uncached=${realWorker.warmMedian.uncachedMs}ms cached=${realWorker.warmMedian.cachedMs}ms speedup=${realWorker.warmMedian.speedup}x ` +
        `warmMedian kernel uncached=${realWorker.warmKernelMedianMs.uncachedMs}ms cached=${realWorker.warmKernelMedianMs.cachedMs}ms ` +
        `gridLookups uncached=${realWorker.counters.uncached.gridBucketLookups} cached=${realWorker.counters.cached.gridBucketLookups} ` +
        `reduction=${realWorker.counters.gridBucketLookupReduction}% terminatedEveryRun=${String(realWorker.terminatedEveryRun)}`,
    )
    const prodWorker = real.workerThreads.productionWorkerModule
    lines.push(
      `real multipage node:worker_threads production worker module bundle (normalBakeKernel.worker.ts): ` +
        `digestMatchesDirectCached=${String(prodWorker.digestMatchesDirectCached)} ` +
        `cold=${prodWorker.coldMs}ms warmMedian=${prodWorker.warmMedianMs}ms ` +
        `terminatedEveryRun=${String(prodWorker.terminatedEveryRun)} terminatedCount=${prodWorker.terminatedCount}`,
    )
    lines.push(
      `error parity: case=${real.errorParity.case} code=${String(real.errorParity.code)} ` +
        `digestsMatch=${String(real.errorParity.match)} cached=${real.errorParity.digests.cached} ` +
        `uncached=${real.errorParity.digests.uncached} worker=${real.errorParity.digests.worker}`,
    )
    lines.push('')
    lines.push(`evidence json: ${path.relative(ROOT, jsonPath)}`)
    const txtPath = path.join(EVIDENCE_DIR, 'normal-bake-bucket-cache-benchmark.txt')
    writeFileSync(txtPath, `${lines.join('\n')}\n`)
  }, 900_000)
})
