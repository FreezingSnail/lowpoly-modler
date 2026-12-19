/**
 * Offline Rust/Wasm normal-bake comparison harness (lowpoly-modler-a8h.13).
 *
 * Demo UI: pick the TypeScript or Wasm executor in a comparison build, bake
 * the same pages offline, cancel another job, and inspect result digests,
 * parity, and phase timings. Automated runs also measure cold/warm end-to-end
 * time, JS<->Wasm copies, Wasm linear memory and error parity across the
 * ridge, overlap, source-usage, real multi-page, malformed and budget
 * fixtures. Hot-path memory markers let the runner sample OS peak working
 * memory separately from terminal JS heap and Wasm linear memory. No
 * full-scene serialization; the production executor stays the TypeScript
 * kernel unless explicitly selected.
 */
import {
  NORMAL_BAKE_RECEIVER_STRIDE,
  runNormalBake,
  type NormalBakeExecutor,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeWorkerDiagnostics,
} from '../../../src/paint/normalBakeKernel'
import { loadNormalBakeWasm } from '../../../src/paint/normalBakeWasm'
import {
  prepareNormalBakeCandidate,
  type NormalBakeCandidateInput,
} from '../../../src/editor/normalBakeAction'
import { decodeProjectArchive } from '../../../src/storage/projectArchive'
import type { ProjectDocument } from '../../../src/editor/document'

interface MemoryMarker {
  workload: string
  executor: NormalBakeExecutor
  run: 'cold' | 'warm'
  runIndex: number
  startedAtEpochMs: number
  endedAtEpochMs: number
}

declare global {
  interface Window {
    __BAKE_FIXTURE_B64__?: string
    __BAKE_MEMORY_MARKERS__?: MemoryMarker[]
  }
}

type V3 = [number, number, number]

const AUTO = new URLSearchParams(location.search).get('auto') === '1'
const WARM_REPS = 5

interface RunRecord {
  executor: NormalBakeExecutor
  result: NormalBakeKernelResult
  digest: string
  diagnostics: NormalBakeWorkerDiagnostics | null
  elapsedMs: number
}

interface WorkloadRecord {
  id: string
  description: string
  pages: number
  sourceTriangles: number
  receiverTriangles: number
  requestBytes: number
  outputPixelsBytes: number
  parity: {
    digestsMatch: boolean
    resultsMatch: boolean
    tsDigest: string
    wasmDigest: string
  }
  typescript: {
    coldMs: number
    warmTimesMs: number[]
    warmMedianMs: number
    warmMinMs: number
    warmMaxMs: number
    diagnosticsWarm: NormalBakeWorkerDiagnostics[]
  }
  wasm: {
    coldMs: number
    warmTimesMs: number[]
    warmMedianMs: number
    warmMinMs: number
    warmMaxMs: number
    diagnosticsWarm: NormalBakeWorkerDiagnostics[]
    copyInBytesMedian: number
    copyOutBytesMedian: number
    wasmMemoryBytesMax: number
  }
}

const checks: string[] = []
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${label}`)
  checks.push(label)
}

function finish(status: 'pass' | 'fail' | 'skip', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail)
  }
  document.body.dataset.result = status
  document.title = `Normal bake compare ${status}`
}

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

function ridgeRequest(size: number, overrides: Partial<NormalBakeKernelRequest> = {}): NormalBakeKernelRequest {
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
        textureId: 'ridge-page',
        width: size,
        height: size,
        triangles: quadReceiver([0, 0, 1, 1]),
      },
    ],
    ...overrides,
  }
}

function studRequest(): NormalBakeKernelRequest {
  const source = studSource()
  return ridgeRequest(16, {
    sourcePositions: source.positions,
    sourceNormals: source.normals,
    reportSourceUsage: true,
    pages: [
      {
        textureId: 'stud-page',
        width: 16,
        height: 16,
        triangles: quadReceiver([0.25, 0.25, 0.75, 0.75]),
      },
    ],
  })
}

function overlapRequest(kind: 'equivalent' | 'incompatible'): NormalBakeKernelRequest {
  const base = quadReceiver([0.25, 0.25, 0.75, 0.75], 0)
  const extra =
    kind === 'equivalent'
      ? quadReceiver([0.25, 0.25, 0.75, 0.75], 1)
      : quadReceiver([0.5, 0.25, 0.75, 0.75], 1)
  const merged = new Float32Array(base.length + extra.length)
  merged.set(base, 0)
  merged.set(extra, base.length)
  return ridgeRequest(16, {
    pages: [{ textureId: 'overlap-page', width: 16, height: 16, triangles: merged }],
  })
}

function budgetRequest(): NormalBakeKernelRequest {
  const pages = Array.from({ length: 25 }, (_, i) => ({
    textureId: `page-${i}`,
    width: 1,
    height: 1,
    triangles: quadReceiver([0, 0, 1, 1], i),
  }))
  return ridgeRequest(16, { pages })
}

function cloneRequest(
  request: NormalBakeKernelRequest,
  executor?: NormalBakeExecutor,
): NormalBakeKernelRequest {
  return {
    ...request,
    ...(executor === undefined ? {} : { executor }),
    sourcePositions: request.sourcePositions.slice(),
    sourceNormals: request.sourceNormals.slice(),
    pages: request.pages.map((page) => ({
      ...page,
      triangles: page.triangles.slice(),
    })),
  }
}

function requestBytes(request: NormalBakeKernelRequest): number {
  let bytes = request.sourcePositions.byteLength + request.sourceNormals.byteLength
  for (const page of request.pages) bytes += page.triangles.byteLength
  return bytes
}

function resultPixelsBytes(result: NormalBakeKernelResult): number {
  if (!result.ok) return 0
  return result.pages.reduce((sum, page) => sum + page.pixels.byteLength, 0)
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function digestResult(result: NormalBakeKernelResult): Promise<string> {
  const metadata = result.ok
    ? {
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
          pixelBytes: page.pixels.byteLength,
        })),
      }
    : {
        ok: false,
        code: result.code,
        message: result.message,
        pages: result.pages ?? null,
      }
  const metaBytes = new TextEncoder().encode(JSON.stringify(metadata))
  const pixels = result.ok ? result.pages.map((page) => page.pixels) : []
  const total = metaBytes.length + pixels.reduce((sum, page) => sum + page.byteLength, 0)
  const combined = new Uint8Array(total)
  combined.set(metaBytes, 0)
  let offset = metaBytes.length
  for (const page of pixels) {
    combined.set(
      new Uint8Array(page.buffer, page.byteOffset, page.byteLength),
      offset,
    )
    offset += page.byteLength
  }
  return sha256Hex(combined)
}

async function bakeViaRunNormalBake(
  request: NormalBakeKernelRequest,
  executor: NormalBakeExecutor,
): Promise<RunRecord> {
  let diagnostics: NormalBakeWorkerDiagnostics | null = null
  const started = performance.now()
  const handle = runNormalBake(cloneRequest(request, executor), {
    executor,
    onDiagnostics: (value) => {
      diagnostics = value
    },
  })
  const result = await handle.promise
  const elapsedMs = performance.now() - started
  return {
    executor,
    result,
    digest: await digestResult(result),
    diagnostics,
    elapsedMs,
  }
}

/** Direct worker post (bypasses the pre-worker budget preflight) for error fixtures. */
function postWorkerRaw(
  request: NormalBakeKernelRequest,
  executor: NormalBakeExecutor,
): Promise<{
  result: NormalBakeKernelResult
  digest: string
  diagnostics: NormalBakeWorkerDiagnostics | null
  elapsedMs: number
}> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../../../src/paint/normalBakeKernel.worker.ts', import.meta.url),
      { type: 'module' },
    )
    const started = performance.now()
    const timer = setTimeout(() => {
      worker.terminate()
      reject(new Error('raw worker timed out'))
    }, 120_000)
    worker.addEventListener('message', (event: MessageEvent) => {
      clearTimeout(timer)
      const data = event.data as {
        result: NormalBakeKernelResult
        diagnostics?: NormalBakeWorkerDiagnostics
      }
      worker.terminate()
      void digestResult(data.result).then((digest) => {
        resolve({
          result: data.result,
          digest,
          diagnostics: data.diagnostics ?? null,
          elapsedMs: performance.now() - started,
        })
      }, reject)
    })
    worker.addEventListener('error', (event) => {
      clearTimeout(timer)
      reject(new Error(event.message || 'raw worker error'))
    })
    const payload = cloneRequest(request, executor)
    worker.postMessage(payload, [
      payload.sourcePositions.buffer,
      payload.sourceNormals.buffer,
      ...payload.pages.map((page) => page.triangles.buffer),
    ])
  })
}

async function captureRealRequest(): Promise<NormalBakeKernelRequest> {
  const b64 = window.__BAKE_FIXTURE_B64__
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new Error('staged Manta Frigate fixture is missing')
  }
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const document: ProjectDocument = decodeProjectArchive(bytes)
  const receiverPart = document.parts.find((part) => part.id === 'arcing-hull')
  if (receiverPart === undefined) throw new Error('fixture receiver arcing-hull missing')
  const selected = new Set(['whole-hull-dorsal', 'whole-hull-ventral'])
  const receiverFaceIds: string[] = []
  for (const face of receiverPart.mesh.faces) {
    if (face.uvs === null || face.textureId === null || !selected.has(face.textureId)) continue
    receiverFaceIds.push(face.id)
  }
  let captured: NormalBakeKernelRequest | null = null
  const input: NormalBakeCandidateInput = {
    document,
    sourcePartIds: [
      'deck-microdetail-port-deck-optimized-1',
      'deck-microdetail-starboard-deck-optimized-1',
      'fine-service-hardware-port-deck-optimized-1',
      'ventral-microdetail-port-ventral-optimized-1',
      'ventral-microdetail-starboard-ventral-optimized-1',
      'fine-service-hardware-port-ventral-optimized-1',
    ],
    receiverFaceIds,
    projectionDistance: 1.5,
    supersample: 1,
    gutter: 0,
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
  }
  const result = await prepareNormalBakeCandidate(input)
  if (result.ok || captured === null) {
    throw new Error('planner did not issue the real multi-page bake request')
  }
  return captured
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function round(value: number, digits = 3): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

async function measureWorkload(
  id: string,
  description: string,
  build: () => Promise<NormalBakeKernelRequest> | NormalBakeKernelRequest,
  reps = WARM_REPS,
): Promise<WorkloadRecord> {
  const template = await build()
  const results: Record<NormalBakeExecutor, RunRecord[]> = {
    typescript: [],
    wasm: [],
  }
  window.__BAKE_MEMORY_MARKERS__ ??= []
  for (const executor of ['typescript', 'wasm'] as const) {
    for (let i = 0; i < reps + 1; i += 1) {
      const marker: MemoryMarker = {
        workload: id,
        executor,
        run: i === 0 ? 'cold' : 'warm',
        runIndex: i,
        startedAtEpochMs: Date.now(),
        endedAtEpochMs: Date.now(),
      }
      window.__BAKE_MEMORY_MARKERS__.push(marker)
      try {
        const run = await bakeViaRunNormalBake(template, executor)
        results[executor].push(run)
      } finally {
        marker.endedAtEpochMs = Date.now()
      }
    }
  }
  const ts = results.typescript
  const wasm = results.wasm
  const tsDigest = ts[0]!.digest
  const wasmDigest = wasm[0]!.digest
  const digestsMatch =
    ts.every((run) => run.digest === tsDigest) &&
    wasm.every((run) => run.digest === wasmDigest) &&
    tsDigest === wasmDigest
  check(digestsMatch, `${id}: TypeScript and Wasm result digests match`)
  const wasmRuns = wasm
  const wasmDiagnostics = wasmRuns.map((run) => run.diagnostics).filter((d): d is NormalBakeWorkerDiagnostics => d !== null)
  check(
    wasmDiagnostics.every((d) => d.executor === 'wasm' && d.fallback === undefined),
    `${id}: Wasm executor ran without fallback`,
  )
  const warm = (runs: RunRecord[]) => runs.slice(1).map((run) => run.elapsedMs)
  const tsWarm = warm(ts)
  const wasmWarm = warm(wasm)
  const warmDiag = (runs: RunRecord[]) =>
    runs
      .slice(1)
      .map((run) => run.diagnostics)
      .filter((d): d is NormalBakeWorkerDiagnostics => d !== null)
  const wasmWarmDiag = warmDiag(wasm)
  const copyIn = wasmWarmDiag
    .map((d) => d.copyInBytes)
    .filter((v): v is number => v !== undefined)
  const copyOut = wasmWarmDiag
    .map((d) => d.copyOutBytes)
    .filter((v): v is number => v !== undefined)
  const memory = wasmRuns
    .map((run) => run.diagnostics?.wasmMemoryBytes)
    .filter((v): v is number => v !== undefined)
  return {
    id,
    description,
    pages: template.pages.length,
    sourceTriangles: template.sourcePositions.length / 9,
    receiverTriangles: template.pages.reduce(
      (sum, page) => sum + page.triangles.length / NORMAL_BAKE_RECEIVER_STRIDE,
      0,
    ),
    requestBytes: requestBytes(template),
    outputPixelsBytes: resultPixelsBytes(ts[0]!.result),
    parity: {
      digestsMatch,
      resultsMatch: digestsMatch && ts[0]!.result.ok === wasm[0]!.result.ok,
      tsDigest,
      wasmDigest,
    },
    typescript: {
      coldMs: round(ts[0]!.elapsedMs),
      warmTimesMs: tsWarm.map((v) => round(v)),
      warmMedianMs: round(median(tsWarm)),
      warmMinMs: round(Math.min(...tsWarm)),
      warmMaxMs: round(Math.max(...tsWarm)),
      diagnosticsWarm: warmDiag(ts),
    },
    wasm: {
      coldMs: round(wasm[0]!.elapsedMs),
      warmTimesMs: wasmWarm.map((v) => round(v)),
      warmMedianMs: round(median(wasmWarm)),
      warmMinMs: round(Math.min(...wasmWarm)),
      warmMaxMs: round(Math.max(...wasmWarm)),
      diagnosticsWarm: wasmWarmDiag,
      copyInBytesMedian: round(median(copyIn)),
      copyOutBytesMedian: round(median(copyOut)),
      wasmMemoryBytesMax: memory.length === 0 ? 0 : Math.max(...memory),
    },
  }
}

async function measureErrorParity(
  fixtures: Array<{ id: string; request: NormalBakeKernelRequest; expectedCode: string }>,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for (const fixture of fixtures) {
    const ts = await postWorkerRaw(fixture.request, 'typescript')
    const wasm = await postWorkerRaw(fixture.request, 'wasm')
    const parity =
      ts.digest === wasm.digest &&
      !ts.result.ok &&
      !wasm.result.ok &&
      ts.result.code === wasm.result.code &&
      ts.result.code === fixture.expectedCode
    check(parity, `error parity ${fixture.id} -> ${fixture.expectedCode}`)
    rows.push({
      id: fixture.id,
      expectedCode: fixture.expectedCode,
      parity,
      typescript: {
        ok: ts.result.ok,
        code: ts.result.ok ? null : ts.result.code,
        message: ts.result.ok ? null : ts.result.message,
        digest: ts.digest,
        diagnostics: ts.diagnostics,
      },
      wasm: {
        ok: wasm.result.ok,
        code: wasm.result.ok ? null : wasm.result.code,
        message: wasm.result.ok ? null : wasm.result.message,
        digest: wasm.digest,
        diagnostics: wasm.diagnostics,
      },
    })
  }
  return rows
}

async function cancelJob(executor: NormalBakeExecutor): Promise<Record<string, unknown>> {
  const request = ridgeRequest(1024)
  const started = performance.now()
  let diagnostics: NormalBakeWorkerDiagnostics | null = null
  const handle = runNormalBake(cloneRequest(request, executor), {
    executor,
    onDiagnostics: (value) => {
      diagnostics = value
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  const cancelAt = performance.now()
  handle.cancel()
  const result = await handle.promise
  const elapsedMs = performance.now() - started
  const cancelLatencyMs = performance.now() - cancelAt
  check(!result.ok && result.code === 'cancelled', `${executor} cancel resolves typed cancelled`)
  return {
    executor,
    code: result.ok ? null : result.code,
    message: result.ok ? null : result.message,
    elapsedMs: round(elapsedMs),
    cancelLatencyMs: round(cancelLatencyMs),
    diagnosticsBeforeCancel: diagnostics,
  }
}

const ui = {
  executor: document.getElementById('executor') as HTMLSelectElement | null,
  workload: document.getElementById('workload') as HTMLSelectElement | null,
  bake: document.getElementById('bake') as HTMLButtonElement | null,
  cancel: document.getElementById('cancel') as HTMLButtonElement | null,
  rows: document.getElementById('rows') as HTMLTableSectionElement | null,
  status: document.getElementById('status') as HTMLElement | null,
}

function displayRow(label: string, run: RunRecord): void {
  if (ui.rows === null) return
  const tr = document.createElement('tr')
  const diag = run.diagnostics
  const cells = [
    label,
    run.executor,
    run.digest.slice(0, 16),
    `${round(run.elapsedMs)} ms`,
    diag === null
      ? '-'
      : `init ${round(diag.initMs ?? 0)} / pack ${round(diag.packMs ?? 0)} / bake ${round(diag.bakeMs ?? diag.kernelMs ?? 0)} / unpack ${round(diag.unpackMs ?? 0)}`,
    diag?.wasmMemoryBytes === undefined ? '-' : `${diag.wasmMemoryBytes} B`,
  ]
  for (const cell of cells) {
    const td = document.createElement('td')
    td.textContent = cell
    tr.appendChild(td)
  }
  ui.rows.appendChild(tr)
}

const manualRequests = new Map<string, () => NormalBakeKernelRequest>([
  ['ridge-256', () => ridgeRequest(256)],
  ['stud-source-usage', () => studRequest()],
  ['overlap-equivalent', () => overlapRequest('equivalent')],
  ['overlap-conflict', () => overlapRequest('incompatible')],
])

if (ui.bake !== null && ui.executor !== null && ui.workload !== null) {
  ui.bake.addEventListener('click', () => {
    const executor = ui.executor!.value as NormalBakeExecutor
    const workload = ui.workload!.value
    const build = manualRequests.get(workload) ?? (() => ridgeRequest(256))
    if (ui.status !== null) ui.status.textContent = `Baking ${workload} with ${executor}...`
    void bakeViaRunNormalBake(build(), executor).then(
      (run) => {
        displayRow(workload, run)
        if (ui.status !== null) {
          ui.status.textContent = `${workload} (${executor}) digest ${run.digest.slice(0, 16)} — ${round(run.elapsedMs)} ms`
        }
      },
      (error) => {
        if (ui.status !== null) ui.status.textContent = `Bake failed: ${String(error)}`
      },
    )
  })
}
if (ui.cancel !== null && ui.executor !== null) {
  ui.cancel.addEventListener('click', () => {
    const executor = ui.executor!.value as NormalBakeExecutor
    if (ui.status !== null) ui.status.textContent = `Cancelling a ${executor} job...`
    void cancelJob(executor).then(
      (record) => {
        if (ui.status !== null) ui.status.textContent = `Cancelled ${executor}: ${String(record.code)} in ${String(record.cancelLatencyMs)} ms`
      },
      (error) => {
        if (ui.status !== null) ui.status.textContent = `Cancel failed: ${String(error)}`
      },
    )
  })
}

async function runAuto(): Promise<void> {
  try {
    const startedAt = performance.now()
    const workloads: WorkloadRecord[] = []
    workloads.push(
      await measureWorkload('ridge-256', '4-triangle 45-degree ridge source, full-page 256x256 receiver', () =>
        ridgeRequest(256),
      ),
    )
    workloads.push(
      await measureWorkload('ridge-512', '4-triangle 45-degree ridge source, full-page 512x512 receiver', () =>
        ridgeRequest(512),
      ),
    )
    workloads.push(
      await measureWorkload('ridge-1024', '4-triangle 45-degree ridge source, full-page 1024x1024 receiver', () =>
        ridgeRequest(1024),
      ),
    )
    workloads.push(
      await measureWorkload(
        'real-multipage',
        'Manta Frigate arcing-hull dorsal+ventral pages (6 source parts, real project archive)',
        captureRealRequest,
      ),
    )
    const parityFixtures: Array<{ id: string; request: NormalBakeKernelRequest; expectedCode: string }> = []
    const successFixtures: Array<{ id: string; request: NormalBakeKernelRequest }> = [
      { id: 'source-usage-stud', request: studRequest() },
      { id: 'overlap-equivalent', request: overlapRequest('equivalent') },
      { id: 'gutter-2', request: ridgeRequest(16, { gutter: 2 }) },
    ]
    const successParity: Array<Record<string, unknown>> = []
    for (const fixture of successFixtures) {
      const ts = await postWorkerRaw(fixture.request, 'typescript')
      const wasm = await postWorkerRaw(fixture.request, 'wasm')
      const parity = ts.digest === wasm.digest && ts.result.ok && wasm.result.ok
      check(parity, `${fixture.id}: direct worker result parity`)
      successParity.push({
        id: fixture.id,
        parity,
        typescriptDigest: ts.digest,
        wasmDigest: wasm.digest,
        typescriptDiagnostics: ts.diagnostics,
        wasmDiagnostics: wasm.diagnostics,
      })
    }
    parityFixtures.push(
      { id: 'overlap-conflict', request: overlapRequest('incompatible'), expectedCode: 'conflict' },
      { id: 'malformed-projection-zero', request: ridgeRequest(16, { projectionDistance: 0 }), expectedCode: 'invalid-input' },
      { id: 'budget-pages-25', request: budgetRequest(), expectedCode: 'budget-exceeded' },
    )
    const errorParity = await measureErrorParity(parityFixtures)

    const cancelResults = [
      await cancelJob('typescript'),
      await cancelJob('wasm'),
    ]

    let fallbackRejection: string | null = null
    try {
      await loadNormalBakeWasm({
        baseUrl: '/',
        locationHref: location.href,
        importModule: async () => {
          throw new Error('simulated unavailable module')
        },
      })
    } catch (error) {
      fallbackRejection = error instanceof Error ? error.message : String(error)
    }
    check(fallbackRejection?.includes('simulated unavailable module') === true, 'unavailable module loader rejection recorded')

    const memory = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
    const report = {
      schema: 'normal-bake-compare-harness/v1',
      checks,
      elapsedMs: round(performance.now() - startedAt),
      host: {
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency,
        crossOriginIsolated: globalThis.crossOriginIsolated === true,
        jsHeapBytes: memory?.usedJSHeapSize ?? null,
        jsHeapNote:
          'end-of-harness performance.memory.usedJSHeapSize in the main realm; reported separately from runner-sampled OS peak working memory and per-workload Wasm linear memory',
      },
      warmReps: WARM_REPS,
      coldDefinition:
        'first worker-backed invocation of each executor for that workload in this page (fresh worker per job, local Wasm module loaded per worker)',
      warmDefinition: 'next 5 worker-backed invocations (fresh worker per job)',
      workloads,
      successParity,
      errorParity,
      cancellation: cancelResults,
      fallback: { loaderRejection: fallbackRejection },
    }
    for (const workload of workloads) {
      displayRow(workload.id, {
        executor: 'typescript',
        result: { ok: true },
        digest: workload.parity.tsDigest,
        diagnostics: workload.typescript.diagnosticsWarm[0] ?? null,
        elapsedMs: workload.typescript.warmMedianMs,
      } as unknown as RunRecord)
      displayRow(workload.id, {
        executor: 'wasm',
        result: { ok: true },
        digest: workload.parity.wasmDigest,
        diagnostics: workload.wasm.diagnosticsWarm[0] ?? null,
        elapsedMs: workload.wasm.warmMedianMs,
      } as unknown as RunRecord)
    }
    if (ui.status !== null) {
      ui.status.textContent = `Comparison complete: ${checks.length} checks passed in ${report.elapsedMs} ms`
    }
    finish('pass', report)
  } catch (error) {
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
      checks,
    })
  }
}

if (AUTO) {
  void runAuto()
} else if (ui.status !== null) {
  ui.status.textContent = 'Comparison build ready: choose an executor and workload, or Cancel a running job.'
}
