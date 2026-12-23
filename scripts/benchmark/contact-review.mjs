// Run from repository root: node --import tsx scripts/benchmark/contact-review.mjs
// Synthetic worker-job benchmark. No editor or scene connection is used.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contactReviewFixtures } from './contact-review-fixtures.ts'
import { packAutomaticMotionReviewDocument, reviewMotion } from '../../src/editor/automaticMotionReview.ts'
import { resolveClipTracks, sampleClipPose } from '../../src/editor/animationPose.ts'
import { buildGroupLookup, createNodeWorldMatrix } from '../../src/scene/sceneMath.ts'
import { createSurfaceGeometryNode, measureSurfacePair, surfaceAabbDistanceSq, surfaceTrianglesFor } from '../../src/editor/surfaceDistance.ts'

const WARM_RUNS = 5
const workerUrl = new URL('./contact-review-worker.mjs', import.meta.url)
const wasmWorkerUrl = new URL('./contact-review-wasm-worker.mjs', import.meta.url)

function packKernelInput(document, spec) {
  const clip = document.clips.find((candidate) => candidate.id === spec.clipId)
  const parts = document.parts.filter((part) => spec.partIds.includes(part.id)).sort((a, b) => a.id.localeCompare(b.id))
  const groupLookup = buildGroupLookup(document)
  const resolvedTracks = resolveClipTracks(document, clip)
  const frames = []
  for (let frame = spec.start; frame <= spec.end; frame += spec.step) frames.push(frame)
  if (frames.at(-1) !== spec.end) frames.push(spec.end)
  const records = []
  const values = [frames.length, spec.triangleBudget]
  const tolerance = spec.tolerance ?? 0
  for (const frame of frames) {
    const poses = sampleClipPose(resolvedTracks, frame)
    const geometry = parts.map((part) => createSurfaceGeometryNode(part.mesh, createNodeWorldMatrix(part, document, poses, groupLookup)))
    values.push(geometry.length)
    for (const node of geometry) {
      const triangles = surfaceTrianglesFor(node)
      values.push(triangles.length)
      for (const triangle of triangles) values.push(triangle.a.x, triangle.a.y, triangle.a.z, triangle.b.x, triangle.b.y, triangle.b.z, triangle.c.x, triangle.c.y, triangle.c.z)
    }
    const candidates = []
    for (let i = 0; i < parts.length; i += 1) for (let j = i + 1; j < parts.length; j += 1) {
      if (surfaceAabbDistanceSq(geometry[i].bounds, geometry[j].bounds) > tolerance * tolerance) continue
      candidates.push([i, j])
      const row = records.find((item) => item.ids[0] === parts[i].id && item.ids[1] === parts[j].id)
      if (row) row.frames.push(frame)
      else records.push({ ids: [parts[i].id, parts[j].id], frames: [frame] })
    }
    values.push(candidates.length)
    for (const [i, j] of candidates) values.push(i, j, tolerance)
  }
  return { input: Float64Array.from(values), records, frames }
}

function typescriptKernelOracle(document, spec, records, frames) {
  const clip = document.clips.find((candidate) => candidate.id === spec.clipId)
  const parts = document.parts.filter((part) => spec.partIds.includes(part.id)).sort((a, b) => a.id.localeCompare(b.id))
  const groups = buildGroupLookup(document)
  const tracks = resolveClipTracks(document, clip)
  const budget = { remaining: spec.triangleBudget }
  const output = []
  for (const frame of frames) {
    const poses = sampleClipPose(tracks, frame)
    const geometry = parts.map((part) => createSurfaceGeometryNode(part.mesh, createNodeWorldMatrix(part, document, poses, groups)))
    for (const record of records.filter((candidate) => candidate.frames.includes(frame))) {
      const ai = parts.findIndex((part) => part.id === record.ids[0])
      const bi = parts.findIndex((part) => part.id === record.ids[1])
      const before = budget.remaining
      const measurement = measureSurfacePair(geometry[ai], geometry[bi], budget, { detectIntersection: true, initialBestSq: spec.tolerance ? Infinity : 0 })
      output.push({ ids: record.ids, frame, hit: measurement.intersectionPoint !== null, near: (spec.tolerance ?? 0) > 0 && measurement.complete && measurement.distanceSq <= (spec.tolerance ?? 0) ** 2, partial: !measurement.complete || budget.remaining === 0 })
      if (!measurement.complete || budget.remaining === 0) return { output, partial: true, triangleChecks: spec.triangleBudget - budget.remaining }
      if (before === budget.remaining) throw new Error('Kernel oracle did not consume a triangle check')
    }
  }
  return { output, partial: false, triangleChecks: spec.triangleBudget - budget.remaining }
}

function decodeFloatBuffer(buffer) {
  return Float64Array.from({ length: Math.floor(buffer.byteLength / 8) }, (_, index) => buffer.readDoubleLE(index * 8))
}

async function createNativeWorker(binaryPath) {
  const start = performance.now()
  const child = spawn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = Buffer.alloc(0)
  let readyResolve
  let pending = null
  let stderr = ''
  const ready = new Promise((resolve) => { readyResolve = resolve })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    if (readyResolve && buffer.length >= 4) {
      const marker = buffer.readUInt32LE(0)
      buffer = buffer.subarray(4)
      readyResolve(marker === 0x4d524431)
      readyResolve = null
    }
    if (pending && buffer.length >= 4) {
      const count = buffer.readUInt32LE(0)
      const byteCount = count * 8
      if (buffer.length >= 4 + byteCount) {
        const bytes = buffer.subarray(4, 4 + byteCount)
        buffer = buffer.subarray(4 + byteCount)
        const active = pending
        pending = null
        active.resolve(decodeFloatBuffer(bytes))
      }
    }
  })
  await ready
  const startupMs = performance.now() - start
  return {
    startupMs,
    request(input) {
      if (pending) throw new Error('native benchmark worker only supports one in-flight request')
      const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      return new Promise((resolve, reject) => {
        let syncPostMs = 0
        pending = { resolve: (output) => resolve({ output, syncPostMs }), reject }
        const length = Buffer.allocUnsafe(4)
        length.writeUInt32LE(bytes.length)
        const postStart = performance.now()
        child.stdin.write(length)
        child.stdin.write(bytes)
        syncPostMs = performance.now() - postStart
        if (child.exitCode !== null) {
          pending = null
          reject(new Error(`native worker exited: ${stderr}`))
        }
      })
    },
    stop() { child.stdin.end(); child.kill() },
  }
}

function compareKernelOutput(output, oracle, records, frames, label) {
  assert.equal(output[0] !== 0, oracle.partial, `${label}: partial parity`)
  let index = 1
  let row = 0
  for (const frame of frames) for (const record of records.filter((item) => item.frames.includes(frame))) {
    const expected = oracle.output[row++]
    if (expected === undefined) return
    assert.equal(output[index++] !== 0, expected.hit, `${label}: hit parity ${record.ids} frame ${frame}`)
    assert.equal(output[index++] !== 0, expected.near, `${label}: tolerance parity ${record.ids} frame ${frame}`)
  }
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (fraction) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]
  return { samples: sorted.length, medianMs: percentile(0.5), p95Ms: percentile(0.95), rawMs: sorted }
}

async function createWorker() {
  const start = performance.now()
  const worker = new Worker(workerUrl, { execArgv: ['--import', 'tsx'] })
  await once(worker, 'message')
  return { worker, startupMs: performance.now() - start }
}

async function createWasmWorker(wasmPath) {
  const start = performance.now()
  const worker = new Worker(wasmWorkerUrl, { workerData: { wasmPath } })
  await once(worker, 'message')
  return { worker, startupMs: performance.now() - start }
}

let wasmRequestId = 0
function sendWasm(worker, buffer) {
  const id = ++wasmRequestId
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message.id !== id) return
      worker.off('message', onMessage)
      worker.off('exit', onExit)
      message.error ? reject(new Error(message.error)) : resolve(message.output)
    }
    const onExit = (code) => {
      worker.off('message', onMessage)
      reject(new Error(`Wasm worker exited before reply (${code})`))
    }
    worker.on('message', onMessage)
    worker.on('exit', onExit)
    worker.postMessage({ id, buffer }, [buffer])
  })
}

function buildRustKernels() {
  const dir = mkdtempSync(join(tmpdir(), 'modler-contact-review-'))
  const source = new URL('./contact_review_kernel.rs', import.meta.url).pathname
  const nativePath = join(dir, 'contact-review-rust')
  const wasmPath = join(dir, 'contact-review.wasm')
  const started = performance.now()
  const native = spawnSync('rustc', ['-O', source, '-o', nativePath], { encoding: 'utf8' })
  if (native.status !== 0) throw new Error(`native Rust compile failed: ${native.stderr}`)
  const nativeCompileMs = performance.now() - started
  const wasmStart = performance.now()
  const wasm = spawnSync('rustc', ['-O', '--target', 'wasm32-unknown-unknown', '--crate-type', 'cdylib', source, '-o', wasmPath], { encoding: 'utf8' })
  if (wasm.status !== 0) throw new Error(`Wasm Rust compile failed: ${wasm.stderr}`)
  return { dir, nativePath, wasmPath, nativeCompileMs, wasmCompileMs: performance.now() - wasmStart }
}

let requestId = 0
function send(worker, document, spec, injectStale = false) {
  const id = ++requestId
  return new Promise((resolve, reject) => {
    let syncPostMs = 0
    const onMessage = (message) => {
      if (message.id !== id) return // stale replies cannot satisfy another request
      worker.off('message', onMessage)
      worker.off('exit', onExit)
      message.error ? reject(new Error(message.error)) : resolve({ ...message, syncPostMs })
    }
    const onExit = (code) => {
      worker.off('message', onMessage)
      reject(new Error(`worker exited before reply (${code})`))
    }
    worker.on('message', onMessage)
    worker.on('exit', onExit)
    const postStart = performance.now()
    worker.postMessage({ id, document, spec, injectStale })
    syncPostMs = performance.now() - postStart
  })
}

async function runFixture(fixture) {
  const { name, document, spec } = fixture
  const packTimes = []
  const tsTimes = []
  const workerTimes = []
  const workerReviewTimes = []
  const postTimes = []
  const exactTimes = []
  const exactRatios = []
  const nativeTimes = []
  const nativePackTimes = []
  const nativePostTimes = []
  const wasmTimes = []
  const wasmPackTimes = []
  const wasmPostTimes = []
  let exactPairCount = 0
  let triangleChecks = 0
  const expected = reviewMotion(document, spec)
  let packed = packAutomaticMotionReviewDocument(document, spec)
  const beforeHeap = process.memoryUsage().heapUsed
  const { worker, startupMs } = await createWorker()
  const wasm = await createWasmWorker(rustKernels.wasmPath)
  const nativeWorker = await createNativeWorker(rustKernels.nativePath)
  try {
    const firstPackStart = performance.now()
    packed = packAutomaticMotionReviewDocument(document, spec)
    const firstPackMs = performance.now() - firstPackStart
    const coldStart = performance.now()
    const coldReply = await send(worker, packed, spec)
    const coldTotalMs = performance.now() - coldStart + firstPackMs
    assert.deepEqual(coldReply.result, expected, `${name}: worker output parity`)
    const cold = { startupMs, packMs: firstPackMs, postMs: coldReply.syncPostMs ?? null, workerReviewMs: coldReply.reviewMs, totalMs: coldTotalMs }

    const nativeInputStart = performance.now()
    let nativeJob = packKernelInput(document, spec)
    const nativePackMs = performance.now() - nativeInputStart
    const nativeStart = performance.now()
    let nativeReply = await nativeWorker.request(nativeJob.input)
    let nativeOutput = nativeReply.output
    const nativeColdTotalMs = performance.now() - nativeStart + nativePackMs
    const oracle = typescriptKernelOracle(document, spec, nativeJob.records, nativeJob.frames)
    compareKernelOutput(nativeOutput, oracle, nativeJob.records, nativeJob.frames, `${name} native Rust cold`)
    const nativeCold = { startupMs: nativeWorker.startupMs, packMs: nativePackMs, postMs: nativeReply.syncPostMs, bytes: nativeJob.input.byteLength, totalMs: nativeColdTotalMs }

    const wasmStart = performance.now()
    const wasmInputStart = performance.now()
    let wasmJob = packKernelInput(document, spec)
    const wasmPackMs = performance.now() - wasmInputStart
    const wasmPostStart = performance.now()
    const wasmInputBytes = wasmJob.input.byteLength
    const wasmPending = sendWasm(wasm.worker, wasmJob.input.buffer)
    const wasmPostMs = performance.now() - wasmPostStart
    const wasmOutBuffer = await wasmPending
    const wasmColdTotalMs = performance.now() - wasmStart
    const wasmOutput = decodeFloatBuffer(Buffer.from(wasmOutBuffer))
    const wasmOracle = typescriptKernelOracle(document, spec, wasmJob.records, wasmJob.frames)
    compareKernelOutput(wasmOutput, wasmOracle, wasmJob.records, wasmJob.frames, `${name} Rust/Wasm cold`)
    const wasmCold = { startupMs: wasm.startupMs, packMs: wasmPackMs, postMs: wasmPostMs, bytes: wasmInputBytes, totalMs: wasmColdTotalMs }

    for (let index = 0; index < WARM_RUNS; index += 1) {
      const packStart = performance.now()
      const job = packAutomaticMotionReviewDocument(document, spec)
      packTimes.push(performance.now() - packStart)
      const totalStart = performance.now()
      const reply = await send(worker, job, spec)
      const totalMs = performance.now() - totalStart + packTimes.at(-1)
      assert.deepEqual(reply.result, expected, `${name}: warm worker output parity`)
      workerTimes.push(totalMs)
      workerReviewTimes.push(reply.reviewMs)
      postTimes.push(reply.syncPostMs ?? 0)
      const tsStart = performance.now()
      const diagnostics = { exactPairMs: 0, exactPairCount: 0, triangleChecks: 0 }
      const direct = reviewMotion(job, spec, diagnostics)
      const directMs = performance.now() - tsStart
      tsTimes.push(directMs)
      exactTimes.push(diagnostics.exactPairMs)
      exactRatios.push(diagnostics.exactPairMs / directMs)
      exactPairCount = diagnostics.exactPairCount
      triangleChecks = diagnostics.triangleChecks
      assert.deepEqual(direct, expected, `${name}: direct packed output parity`)

      const nativePackStart = performance.now()
      nativeJob = packKernelInput(document, spec)
      nativePackTimes.push(performance.now() - nativePackStart)
      const nativeStart = performance.now()
      nativeReply = await nativeWorker.request(nativeJob.input)
      nativeOutput = nativeReply.output
      nativeTimes.push(performance.now() - nativeStart + nativePackTimes.at(-1))
      nativePostTimes.push(nativeReply.syncPostMs)
      compareKernelOutput(nativeOutput, oracle, nativeJob.records, nativeJob.frames, `${name} native Rust warm`)

      const wasmPackStart = performance.now()
      wasmJob = packKernelInput(document, spec)
      wasmPackTimes.push(performance.now() - wasmPackStart)
      const wasmStartWarm = performance.now()
      const wasmPostWarm = performance.now()
      const wasmWarmPending = sendWasm(wasm.worker, wasmJob.input.buffer)
      wasmPostTimes.push(performance.now() - wasmPostWarm)
      const wasmWarmBuffer = await wasmWarmPending
      const wasmWarmOutput = decodeFloatBuffer(Buffer.from(wasmWarmBuffer))
      wasmTimes.push(performance.now() - wasmStartWarm + wasmPackTimes.at(-1))
      compareKernelOutput(wasmWarmOutput, oracle, wasmJob.records, wasmJob.frames, `${name} Rust/Wasm warm`)
    }

    const staleCheck = await send(worker, document, spec, true)
    assert.deepEqual(staleCheck.result, expected, `${name}: stale worker reply ignored`)

    const afterHeap = process.memoryUsage().heapUsed
    const directPackedReview = stats(tsTimes)
    return {
      name,
      parts: document.parts.length,
      inputTriangles: document.parts.reduce((sum, part) => sum + part.mesh.faces.reduce((faceSum, face) => faceSum + Math.max(0, face.vertexIds.length - 2), 0), 0),
      kernelJobBytes: nativeJob.input.byteLength,
      samples: expected.sampledFrameCount,
      pairs: expected.pairs.length,
      partial: expected.partial,
      exactStage: {
        exactPairMedianMs: stats(exactTimes).medianMs,
        exactPairP95Ms: stats(exactTimes).p95Ms,
        exactPairCount,
        triangleChecks,
        medianSameRunSharePercent: Number((100 * stats(exactRatios).medianMs).toFixed(1)),
      },
      packedGeometryParts: packed.parts.filter((part) => part.mesh.faces.length > 0).length,
      cold,
      nativeCold,
      wasmCold,
      warm: {
        packedJobTotal: stats(workerTimes),
        workerReviewOnly: stats(workerReviewTimes),
        synchronousPost: stats(postTimes),
        directPackedReview,
        pack: stats(packTimes),
        nativeRustPackedJob: stats(nativeTimes),
        nativeRustPack: stats(nativePackTimes),
        nativeRustPost: stats(nativePostTimes),
        wasmWorkerPackedJob: stats(wasmTimes),
        wasmWorkerPack: stats(wasmPackTimes),
        wasmWorkerPost: stats(wasmPostTimes),
      },
      heapDeltaBytes: afterHeap - beforeHeap,
      rssBytes: process.memoryUsage().rss,
    }
  } finally {
    await worker.terminate()
    await wasm.worker.terminate()
    nativeWorker.stop()
  }
}

// Prove the parity comparator catches bounded-work drift.
const control = contactReviewFixtures[0]
const controlResult = reviewMotion(control.document, control.spec)
assert.notDeepEqual(reviewMotion(control.document, { ...control.spec, triangleBudget: 0 }), controlResult)

const reports = []
const rustKernels = buildRustKernels()
for (const fixture of contactReviewFixtures) reports.push(await runFixture(fixture))
const shellResult = reviewMotion(contactReviewFixtures[1].document, contactReviewFixtures[1].spec)
assert.ok(shellResult.pairs.length > 1, 'shell fixture must exercise pair ordering')
assert.throws(() => assert.deepEqual({ ...shellResult, pairs: [...shellResult.pairs].reverse() }, shellResult))

// Worker error + fallback parity: invalid jobs reject, and caller can use the
// existing TypeScript path without altering editor dispatch.
{
  const { worker } = await createWorker()
  try {
    await assert.rejects(send(worker, control.document, { ...control.spec, clipId: 'missing-clip' }))
    assert.deepEqual(reviewMotion(control.document, control.spec), controlResult)
  } finally {
    await worker.terminate()
  }
}

// Force cancellation on a substantial job and reject any later reply by ID.
{
  const { worker } = await createWorker()
  const pending = send(worker, contactReviewFixtures[2].document, contactReviewFixtures[2].spec)
  await worker.terminate()
  await assert.rejects(pending)
}
{
  const { worker } = await createWasmWorker(rustKernels.wasmPath)
  const payload = packKernelInput(contactReviewFixtures[2].document, contactReviewFixtures[2].spec)
  const pending = sendWasm(worker, payload.input.buffer)
  await worker.terminate()
  await assert.rejects(pending)
}

rmSync(rustKernels.dir, { recursive: true, force: true })
console.log(JSON.stringify({ node: process.version, warmRuns: WARM_RUNS, rustKernels: { nativeCompileMs: rustKernels.nativeCompileMs, wasmCompileMs: rustKernels.wasmCompileMs }, reports,
  memory: { processHighWaterRssRaw: process.resourceUsage().maxRSS, unit: 'Node platform maxRSS unit' },
  workerErrorFallback: 'passed', cancelTermination: 'passed', parityMutationChecks: 'passed',
  uiMainThreadStalls: 'not measurable in Node; sync post duration is reported' }, null, 2))
console.error('CONTACT_REVIEW_SUMMARY ' + JSON.stringify(reports.map((report) => ({
  name: report.name,
  exactShare: report.exactStage.medianSameRunSharePercent,
  ts: [report.warm.directPackedReview.medianMs, report.warm.directPackedReview.p95Ms],
  tsWorker: [report.warm.packedJobTotal.medianMs, report.warm.packedJobTotal.p95Ms],
  nativeRust: [report.warm.nativeRustPackedJob.medianMs, report.warm.nativeRustPackedJob.p95Ms],
  wasmWorker: [report.warm.wasmWorkerPackedJob.medianMs, report.warm.wasmWorkerPackedJob.p95Ms],
  nativePack: report.warm.nativeRustPack.medianMs,
  nativePost: report.warm.nativeRustPost.medianMs,
  wasmPack: report.warm.wasmWorkerPack.medianMs,
  startupMs: [report.cold.startupMs, report.nativeCold.startupMs, report.wasmCold.startupMs],
}))))
