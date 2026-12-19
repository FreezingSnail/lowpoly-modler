/**
 * Native Rust normal-bake desktop comparison mode (lowpoly-modler-a8h.13).
 *
 * Runs inside the packaged Tauri webview (test-only comparison entry gated by
 * `VITE_NORMAL_BAKE_NATIVE=1`; the packaged test build enables the native
 * `normal-bake-native` feature and web-target Wasm comparison assets). It packs
 * the same A4 jobs for the web
 * TypeScript worker, the A11 Wasm worker and the native raw-IPC executor,
 * compares exact result digests, records end-to-end and phase timings, and
 * demonstrates cancelling a packed multi-page job mid-flight. Cancellation,
 * timeout, teardown and generation-change paths are exercised from this page
 * through the real `normalBakeJobs`/native client contract without publishing
 * partial state or persistent jobs.
 */
import {
  NORMAL_BAKE_RECEIVER_STRIDE,
  runNormalBake,
  type NormalBakeExecutor,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeWorkerDiagnostics,
} from '../../../src/paint/normalBakeKernel'
import { NativeNormalBakeClient } from '../../../src/desktop/normalBakeNative'
import {
  prepareNormalBakeCandidate,
  type NormalBakeCandidateInput,
} from '../../../src/editor/normalBakeAction'
import { decodeProjectArchive } from '../../../src/storage/projectArchive'
import type { ProjectDocument } from '../../../src/editor/document'

interface MemoryMarker {
  workload: string
  executor: 'typescript' | 'wasm' | 'native'
  run: 'cold' | 'warm'
  runIndex: number
  startedAtEpochMs: number
  endedAtEpochMs: number
}

declare global {
  interface Window {
    __NATIVE_BAKE_FIXTURE_B64__?: string
    __NATIVE_BAKE_MEMORY_MARKERS__?: MemoryMarker[]
    __NATIVE_BAKE_REPORT__?: Record<string, unknown>
    __NATIVE_BAKE_DONE__?: boolean
  }
}

type V3 = [number, number, number]

const AUTO = new URLSearchParams(location.search).get('auto') === '1'
const WARM_REPS = Number(new URLSearchParams(location.search).get('reps') ?? 5)
const EXECUTORS = ['typescript', 'wasm', 'native'] as const

const checks: string[] = []
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${label}`)
  checks.push(label)
}

function finish(status: 'pass' | 'fail', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail)
  }
  document.body.dataset.result = status
  document.title = `Native normal bake compare ${status}`
  window.__NATIVE_BAKE_REPORT__ = { status, detail }
  window.__NATIVE_BAKE_DONE__ = true
}

function packTriangle(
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
  const triangles = [
    packTriangle([corners[0]!, corners[1]!, corners[2]!], [n, n, n], [uvs[0]!, uvs[1]!, uvs[2]!], faceOrdinal),
    packTriangle([corners[0]!, corners[2]!, corners[3]!], [n, n, n], [uvs[0]!, uvs[2]!, uvs[3]!], faceOrdinal),
  ]
  return new Float32Array(triangles.flat())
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

function ridgeRequest(size: number): NormalBakeKernelRequest {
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
  }
}

function cloneRequest(request: NormalBakeKernelRequest): NormalBakeKernelRequest {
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
    .map((byte) => byte.toString(16).padStart(2, '0'))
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
    combined.set(new Uint8Array(page.buffer, page.byteOffset, page.byteLength), offset)
    offset += page.byteLength
  }
  return sha256Hex(combined)
}

function round(value: number, digits = 3): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function readFixture(): Uint8Array | null {
  let b64 = window.__NATIVE_BAKE_FIXTURE_B64__
  if (typeof b64 !== 'string' || b64.length === 0) {
    try {
      b64 = sessionStorage.getItem('__NATIVE_BAKE_FIXTURE_B64__') ?? undefined
    } catch {
      b64 = undefined
    }
  }
  if (typeof b64 !== 'string' || b64.length === 0) return null
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function captureRealRequest(): Promise<NormalBakeKernelRequest | null> {
  const bytes = readFixture()
  if (bytes === null) return null
  const document: ProjectDocument = decodeProjectArchive(bytes)
  const receiverPart = document.parts.find((part) => part.id === 'arcing-hull')
  if (receiverPart === undefined) return null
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
  if (result.ok || captured === null) return null
  return captured
}

interface RunRecord {
  executor: NormalBakeExecutor
  result: NormalBakeKernelResult
  digest: string
  diagnostics: NormalBakeWorkerDiagnostics | null
  elapsedMs: number
  inputBytes: number
  outputPixelsBytes: number
}

async function bakeWith(
  request: NormalBakeKernelRequest,
  executor: NormalBakeExecutor,
): Promise<RunRecord> {
  let diagnostics: NormalBakeWorkerDiagnostics | null = null
  const started = performance.now()
  let result: NormalBakeKernelResult
  if (executor === 'native') {
    const client = new NativeNormalBakeClient()
    const handle = client.run(cloneRequest(request), {
      onDiagnostics: (value) => {
        diagnostics = value
      },
    })
    result = await handle.promise
    client.teardown()
  } else {
    const handle = runNormalBake(cloneRequest(request), {
      executor,
      onDiagnostics: (value) => {
        diagnostics = value
      },
    })
    result = await handle.promise
  }
  const elapsedMs = performance.now() - started
  return {
    executor,
    result,
    digest: await digestResult(result),
    diagnostics,
    elapsedMs,
    inputBytes: requestBytes(request),
    outputPixelsBytes: resultPixelsBytes(result),
  }
}

interface WorkloadRecord {
  id: string
  description: string
  pages: number
  sourceTriangles: number
  receiverTriangles: number
  requestBytes: number
  outputPixelsBytes: number
  parity: Record<string, unknown>
  executors: Record<string, unknown>
}

async function measureWorkload(
  id: string,
  description: string,
  build: () => Promise<NormalBakeKernelRequest>,
  reps = WARM_REPS,
): Promise<WorkloadRecord> {
  const template = await build()
  const runs: Record<string, RunRecord[]> = { typescript: [], wasm: [], native: [] }
  window.__NATIVE_BAKE_MEMORY_MARKERS__ ??= []
  for (const executor of EXECUTORS) {
    for (let index = 0; index < reps + 1; index += 1) {
      const marker: MemoryMarker = {
        workload: id,
        executor,
        run: index === 0 ? 'cold' : 'warm',
        runIndex: index,
        startedAtEpochMs: Date.now(),
        endedAtEpochMs: Date.now(),
      }
      window.__NATIVE_BAKE_MEMORY_MARKERS__.push(marker)
      try {
        runs[executor]!.push(await bakeWith(template, executor))
      } finally {
        marker.endedAtEpochMs = Date.now()
      }
    }
  }
  const ts = runs.typescript!
  const wasm = runs.wasm!
  const native = runs.native!
  const tsDigest = ts[0]!.digest
  const wasmDigest = wasm[0]!.digest
  const nativeDigest = native[0]!.digest
  const digestsMatch =
    ts.every((run) => run.digest === tsDigest) &&
    wasm.every((run) => run.digest === wasmDigest) &&
    native.every((run) => run.digest === nativeDigest) &&
    tsDigest === wasmDigest &&
    tsDigest === nativeDigest
  check(digestsMatch, `${id}: TypeScript, Wasm and native result digests match`)
  check(
    wasm.every((run) => run.result.ok === ts[0]!.result.ok),
    `${id}: Wasm result ok matches TypeScript`,
  )
  check(
    native.every((run) => run.result.ok === ts[0]!.result.ok),
    `${id}: native result ok matches TypeScript`,
  )
  const wasmDiag = wasm
    .map((run) => run.diagnostics)
    .filter((value): value is NormalBakeWorkerDiagnostics => value !== null)
  check(
    wasmDiag.length === wasm.length && wasmDiag.every((value) => value.executor === 'wasm'),
    `${id}: Wasm executor ran without fallback`,
  )
  const nativeDiag = native
    .map((run) => run.diagnostics)
    .filter((value): value is NormalBakeWorkerDiagnostics => value !== null)
  check(
    nativeDiag.length === native.length && nativeDiag.every((value) => value.executor === 'native'),
    `${id}: native executor reported diagnostics`,
  )
  const summarize = (list: RunRecord[]) => {
    const warm = list.slice(1)
    const warmTimes = warm.map((run) => round(run.elapsedMs))
    const cold = list[0]!
    const diags = warm
      .map((run) => run.diagnostics)
      .filter((value): value is NormalBakeWorkerDiagnostics => value !== null)
    return {
      coldMs: round(cold.elapsedMs),
      warmTimesMs: warmTimes,
      warmMedianMs: round(median(warmTimes)),
      warmMinMs: round(Math.min(...warmTimes)),
      warmMaxMs: round(Math.max(...warmTimes)),
      diagnosticsWarm: diags,
      copyInBytesMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.copyInBytes ?? 0))),
      copyOutBytesMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.copyOutBytes ?? 0))),
      packMsMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.packMs ?? 0))),
      ipcMsMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.ipcMs ?? 0))),
      kernelMsMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.bakeMs ?? d.kernelMs ?? 0))),
      unpackMsMedian: diags.length === 0 ? null : round(median(diags.map((d) => d.unpackMs ?? 0))),
      transportInBytesMedian:
        diags.length === 0 ? null : round(median(diags.map((d) => d.transportInBytes ?? 0))),
      transportOutBytesMedian:
        diags.length === 0 ? null : round(median(diags.map((d) => d.transportOutBytes ?? 0))),
      wasmMemoryBytesMax:
        diags.length === 0
          ? null
          : Math.max(...diags.map((d) => d.wasmMemoryBytes ?? 0)),
    }
  }
  const tsSummary = summarize(ts)
  const wasmSummary = summarize(wasm)
  const nativeSummary = summarize(native)
  const tsMedian = tsSummary.warmMedianMs
  const nativeMedian = nativeSummary.warmMedianMs
  const wasmMedian = wasmSummary.warmMedianMs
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
      tsDigest,
      wasmDigest,
      nativeDigest,
    },
    executors: {
      typescript: tsSummary,
      wasm: wasmSummary,
      native: nativeSummary,
      comparison: {
        nativeVsTypescriptWarmLowerPercent:
          tsMedian > 0 ? round(((tsMedian - nativeMedian) / tsMedian) * 100) : null,
        wasmVsTypescriptWarmLowerPercent:
          tsMedian > 0 ? round(((tsMedian - wasmMedian) / tsMedian) * 100) : null,
        nativeVsWasmWarmLowerPercent:
          wasmMedian > 0 ? round(((wasmMedian - nativeMedian) / wasmMedian) * 100) : null,
      },
    },
  }
}

async function exerciseLifecycle(request: NormalBakeKernelRequest): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const rows: Record<string, unknown> = {}

  // Cancel mid-job + late reply rejection.
  {
    const client = new NativeNormalBakeClient()
    const started = performance.now()
    const handle = client.run(cloneRequest(request))
    await sleep(15)
    const cancelAt = performance.now()
    handle.cancel()
    const result = await handle.promise
    const cancelLatencyMs = performance.now() - cancelAt
    check(!result.ok && result.code === 'cancelled', 'native cancel resolves typed cancelled')
    check(client.pendingCount() === 0, 'native cancel releases pending state')
    await sleep(150)
    check(client.pendingCount() === 0, 'native late reply after cancel publishes nothing')
    rows.cancel = {
      code: result.ok ? null : result.code,
      elapsedMs: round(performance.now() - started),
      cancelLatencyMs: round(cancelLatencyMs),
      pendingAfterLateWait: client.pendingCount(),
    }
    client.teardown()
  }

  // Timeout + cancel command + late reply rejection.
  {
    const client = new NativeNormalBakeClient()
    const started = performance.now()
    const handle = client.run(cloneRequest(request), { timeoutMs: 5 })
    const result = await handle.promise
    check(!result.ok && result.code === 'timeout', 'native timeout resolves typed timeout')
    check(client.pendingCount() === 0, 'native timeout releases pending state')
    await sleep(150)
    check(client.pendingCount() === 0, 'native late reply after timeout publishes nothing')
    rows.timeout = {
      code: result.ok ? null : result.code,
      elapsedMs: round(performance.now() - started),
      pendingAfterLateWait: client.pendingCount(),
    }
    client.teardown()
  }

  // Teardown cancels every pending job and rejects new starts.
  {
    const client = new NativeNormalBakeClient()
    const first = client.run(cloneRequest(request))
    const second = client.run(cloneRequest(request))
    await sleep(5)
    check(client.pendingCount() === 2, 'native teardown sees both pending jobs')
    const teardownAt = performance.now()
    client.teardown()
    const [firstResult, secondResult] = await Promise.all([first.promise, second.promise])
    check(
      !firstResult.ok && firstResult.code === 'cancelled' && !secondResult.ok && secondResult.code === 'cancelled',
      'native teardown resolves pending jobs cancelled',
    )
    check(client.pendingCount() === 0, 'native teardown clears pending state')
    const after = await client.run(cloneRequest(request)).promise
    check(!after.ok && after.code === 'cancelled', 'native teardown refuses new starts')
    rows.teardown = {
      firstCode: firstResult.ok ? null : firstResult.code,
      secondCode: secondResult.ok ? null : secondResult.code,
      afterCode: after.ok ? null : after.code,
      teardownMs: round(performance.now() - teardownAt),
      pending: client.pendingCount(),
    }
  }

  // Generation change while baking rejects a late success as stale.
  {
    const client = new NativeNormalBakeClient()
    let generation = 1
    const handle = client.run(cloneRequest(request), {
      generation: 1,
      currentGeneration: () => generation,
    })
    generation = 2
    const result = await handle.promise
    check(!result.ok && result.code === 'stale', 'native generation change rejects stale result')
    check(client.pendingCount() === 0, 'native generation change clears pending state')
    await sleep(100)
    check(client.pendingCount() === 0, 'native generation change ignores late reply')
    rows.generation = {
      code: result.ok ? null : result.code,
      pending: client.pendingCount(),
    }
    client.teardown()
  }

  return rows
}

const ui = {
  workload: document.getElementById('workload') as HTMLSelectElement | null,
  bakeNative: document.getElementById('bake-native') as HTMLButtonElement | null,
  bakeTs: document.getElementById('bake-ts') as HTMLButtonElement | null,
  cancelNative: document.getElementById('cancel-native') as HTMLButtonElement | null,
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
      : `pack ${round(diag.packMs ?? 0)} / ipc ${round(diag.ipcMs ?? 0)} / kernel ${round(diag.bakeMs ?? diag.kernelMs ?? 0)} / unpack ${round(diag.unpackMs ?? 0)}`,
    diag?.transportInBytes === undefined
      ? `${run.inputBytes} in / ${run.outputPixelsBytes} out`
      : `${diag.transportInBytes} in / ${diag.transportOutBytes} out`,
  ]
  for (const cell of cells) {
    const td = document.createElement('td')
    td.textContent = cell
    tr.appendChild(td)
  }
  ui.rows.appendChild(tr)
}

function manualWorkload(): Promise<NormalBakeKernelRequest> {
  const id = ui.workload?.value ?? 'ridge-512'
  if (id === 'real-multipage') {
    return captureRealRequest().then((request) => request ?? ridgeRequest(512))
  }
  if (id === 'ridge-1024') return Promise.resolve(ridgeRequest(1024))
  if (id === 'ridge-256') return Promise.resolve(ridgeRequest(256))
  return Promise.resolve(ridgeRequest(512))
}

if (ui.bakeNative !== null) {
  ui.bakeNative.addEventListener('click', () => {
    if (ui.status !== null) ui.status.textContent = 'Baking native...'
    void manualWorkload()
      .then((request) => bakeWith(request, 'native'))
      .then(
        (run) => {
          displayRow(ui.workload?.value ?? 'manual', run)
          if (ui.status !== null) {
            ui.status.textContent = `native digest ${run.digest.slice(0, 16)} — ${round(run.elapsedMs)} ms`
          }
        },
        (error) => {
          if (ui.status !== null) ui.status.textContent = `Native bake failed: ${String(error)}`
        },
      )
  })
}
if (ui.bakeTs !== null) {
  ui.bakeTs.addEventListener('click', () => {
    if (ui.status !== null) ui.status.textContent = 'Baking TypeScript reference...'
    void manualWorkload()
      .then((request) => bakeWith(request, 'typescript'))
      .then(
        (run) => {
          displayRow(ui.workload?.value ?? 'manual', run)
          if (ui.status !== null) {
            ui.status.textContent = `TypeScript digest ${run.digest.slice(0, 16)} — ${round(run.elapsedMs)} ms`
          }
        },
        (error) => {
          if (ui.status !== null) ui.status.textContent = `TypeScript bake failed: ${String(error)}`
        },
      )
  })
}
if (ui.cancelNative !== null) {
  ui.cancelNative.addEventListener('click', () => {
    void manualWorkload().then(async (request) => {
      const client = new NativeNormalBakeClient()
      if (ui.status !== null) ui.status.textContent = 'Cancelling native mid-job...'
      const handle = client.run(cloneRequest(request))
      await new Promise((resolve) => setTimeout(resolve, 15))
      handle.cancel()
      const result = await handle.promise
      client.teardown()
      if (ui.status !== null) {
        ui.status.textContent = `Native cancel: ${result.ok ? 'completed' : result.code} · pending ${client.pendingCount()}`
      }
    })
  })
}

async function runAuto(): Promise<void> {
  try {
    const startedAt = performance.now()
    const realRequest = await captureRealRequest()
    const workloads: WorkloadRecord[] = []
    workloads.push(
      await measureWorkload(
        'real-multipage',
        realRequest === null
          ? 'synthetic fallback (fixture not staged)'
          : 'Manta Frigate arcing-hull dorsal+ventral pages (real project archive)',
        async () => {
          if (realRequest !== null) return realRequest
          const source = ridgeSource()
          const pages = [0, 1].map((index) => ({
            textureId: `page-${index}`,
            width: 512,
            height: 512,
            triangles: quadReceiver([0, 0, 1, 1], index),
          }))
          return {
            type: 'geometry-normal-bake',
            requestId: 1,
            projectionDistance: 0.6,
            supersample: 2,
            gutter: 0,
            sourcePositions: source.positions,
            sourceNormals: source.normals,
            pages,
          }
        },
      ),
    )
    workloads.push(
      await measureWorkload(
        'ridge-512',
        '4-triangle 45-degree ridge source, full-page 512x512 receiver',
        async () => ridgeRequest(512),
      ),
    )
    workloads.push(
      await measureWorkload(
        'ridge-1024',
        '4-triangle 45-degree ridge source, full-page 1024x1024 receiver',
        async () => ridgeRequest(1024),
      ),
    )
    workloads.push(
      await measureWorkload(
        'ridge-256',
        '4-triangle 45-degree ridge source, full-page 256x256 receiver (small control)',
        async () => ridgeRequest(256),
      ),
    )
    for (const workload of workloads) {
      displayRow(workload.id, {
        executor: 'native',
        result: { ok: true },
        digest: String((workload.parity as { nativeDigest?: string }).nativeDigest ?? ''),
        diagnostics: null,
        elapsedMs: Number((workload.executors.native as { warmMedianMs?: number }).warmMedianMs ?? 0),
        inputBytes: workload.requestBytes,
        outputPixelsBytes: workload.outputPixelsBytes,
      } as RunRecord)
    }
    const lifecycle = await exerciseLifecycle(ridgeRequest(1024))
    check(realRequest !== null, 'real multi-page fixture was staged for the desktop comparison')

    const memory = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
    const report = {
      schema: 'normal-bake-native-desktop-compare/v1',
      checks,
      elapsedMs: round(performance.now() - startedAt),
      protocol: location.protocol,
      origin: location.origin,
      host: {
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency,
        jsHeapBytes: memory?.usedJSHeapSize ?? null,
        jsHeapNote:
          'end-of-run performance.memory.usedJSHeapSize when exposed; OS peak working set is sampled separately by the runner',
      },
      warmReps: WARM_REPS,
      coldDefinition:
        'first worker/native invocation of each executor for that workload (fresh worker per job; fresh native client per job)',
      warmDefinition: `next ${WARM_REPS} worker/native invocations`,
      workloads,
      lifecycle,
      fixtureStaged: realRequest !== null,
    }
    if (ui.status !== null) {
      ui.status.textContent = `Desktop comparison complete: ${checks.length} checks passed in ${report.elapsedMs} ms`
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
  ui.status.textContent = 'Desktop comparison ready: choose a workload and executor, or cancel a native job.'
}
