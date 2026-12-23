// N1 measurement probe (benchmark-only, no production path touched).
// Run: node --import tsx scripts/benchmark/n1-contact-probe.mjs
// For each contact-review fixture: W1 warm-pool end-to-end via the real
// LiveEditorApi.inspectDetailsAsync, decomposed into base inspection,
// packAutomatic, sync post, worker kernel (direct-with-diagnostics proxy),
// exact-pair share, plus the prior packed-world-triangle kernel packing
// cost/bytes that a Rust/Wasm candidate must also pay (m2 architecture).
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { EditorSession } from '../../src/editor/session.ts'
import { packAutomaticMotionReviewDocument, reviewMotion } from '../../src/editor/automaticMotionReview.ts'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'
import { resolveClipTracks, sampleClipPose } from '../../src/editor/animationPose.ts'
import { buildGroupLookup, createNodeWorldMatrix } from '../../src/scene/sceneMath.ts'
import { createSurfaceGeometryNode, surfaceAabbDistanceSq, surfaceTrianglesFor } from '../../src/editor/surfaceDistance.ts'
import { contactReviewFixtures } from './contact-review-fixtures.ts'

const WARM = 7
const stats = (vs) => { const s=[...vs].sort((a,b)=>a-b); const p=(f)=>s[Math.max(0,Math.ceil(f*s.length)-1)]; return {n:s.length,median:+p(.5).toFixed(3),p95:+p(.95).toFixed(3),raw:s.map(v=>+v.toFixed(3))} }

// Identical logic to packKernelInput in contact-review.mjs (prior m2 input).
function packKernelInput(document, spec) {
  const clip = document.clips.find((c) => c.id === spec.clipId)
  const parts = document.parts.filter((p) => spec.partIds.includes(p.id)).sort((a, b) => a.id.localeCompare(b.id))
  const groupLookup = buildGroupLookup(document); const resolvedTracks = resolveClipTracks(document, clip)
  const frames = []; for (let f = spec.start; f <= spec.end; f += spec.step) frames.push(f)
  if (frames.at(-1) !== spec.end) frames.push(spec.end)
  const values = [frames.length, spec.triangleBudget]; const tolerance = spec.tolerance ?? 0
  for (const frame of frames) {
    const poses = sampleClipPose(resolvedTracks, frame)
    const geometry = parts.map((part) => createSurfaceGeometryNode(part.mesh, createNodeWorldMatrix(part, document, poses, groupLookup)))
    values.push(geometry.length)
    for (const node of geometry) { const t = surfaceTrianglesFor(node); values.push(t.length); for (const tri of t) values.push(tri.a.x,tri.a.y,tri.a.z,tri.b.x,tri.b.y,tri.b.z,tri.c.x,tri.c.y,tri.c.z) }
    const candidates = []
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
      if (surfaceAabbDistanceSq(geometry[i].bounds, geometry[j].bounds) > tolerance * tolerance) continue
      candidates.push([i, j]) }
    values.push(candidates.length); for (const [i, j] of candidates) values.push(i, j, tolerance)
  }
  return Float64Array.from(values)
}

let postTimes = []
class ReviewWorker {
  constructor(url) { void url
    this.listeners = new Map(); this.onmessage = null; this.onerror = null; this.onmessageerror = null
    this.worker = new Worker(new URL('./runway/worker.mjs', import.meta.url), { execArgv: ['--import', 'tsx'] })
    this.worker.on('error', (e) => this.dispatch('error', e) || this.onerror?.(e))
    this.worker.on('message', (data) => this.dispatch('message', { data }) || this.onmessage?.({ data }))
    this.worker.on('messageerror', (e) => this.dispatch('messageerror', e) || this.onmessageerror?.(e))
  }
  dispatch(t, e) { for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e) }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn) }
  removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn) }
  postMessage(m) { const s = performance.now(); this.worker.postMessage(m); postTimes.push(performance.now() - s) }
  terminate() { this.listeners.clear(); void this.worker.terminate() }
}

const reports = []
for (const fixture of contactReviewFixtures) {
  const { name, document, spec } = fixture
  const reference = reviewMotion(document, spec)
  // Direct kernel + exact diagnostics on the packed document (worker work).
  const packed = packAutomaticMotionReviewDocument(document, spec)
  const directMs = [], exactMs = [], packAutoMs = [], packKernelMs = []
  let diag = null, kernelBytes = 0
  for (let i = 0; i < WARM; i++) {
    let s = performance.now(); packAutomaticMotionReviewDocument(document, spec); packAutoMs.push(performance.now() - s)
    s = performance.now(); const input = packKernelInput(document, spec); packKernelMs.push(performance.now() - s); kernelBytes = input.byteLength
    diag = { exactPairMs: 0, exactPairCount: 0, triangleChecks: 0 }
    s = performance.now(); assert.deepEqual(reviewMotion(packed, spec, diag), reference); directMs.push(performance.now() - s); exactMs.push(diag.exactPairMs)
  }
  // W1 warm pool end-to-end through the production async inspection path.
  const session = new EditorSession(document); const api = createLiveEditorApi({ session })
  const query = { kind: 'motion-analysis', clipId: spec.clipId, targetIds: spec.partIds, frameRange: { start: spec.start, end: spec.end, step: spec.step }, autoPairs: true, ...(spec.tolerance ? { tolerance: spec.tolerance } : {}) }
  const original = globalThis.Worker; const baseMs = [], callerMs = [], roundMs = []; let cold = null
  try {
    globalThis.Worker = ReviewWorker
    for (let i = 0; i < 3; i++) { const s = performance.now(); api.inspectDetails({ ...query, autoPairs: false }, {}); baseMs.push(performance.now() - s) }
    for (let i = -1; i < WARM; i++) {
      const s = performance.now(); postTimes = []
      const job = api.inspectDetailsAsync(query, { signal: AbortSignal.timeout(15000) })
      const caller = performance.now() - s; const result = await job; const round = performance.now() - s
      assert.equal(result.status, 'complete')
      const { pairs, ...rest } = result.automatic; const plain = pairs.map(({ preview, sheet, ...p }) => p)
      assert.deepEqual({ ...rest, pairs: plain }, reference, `${name}: W1 parity`)
      if (i < 0) cold = { callerMs: +caller.toFixed(3), roundTripMs: +round.toFixed(3), postSyncMs: postTimes.map(v=>+v.toFixed(3)) }
      else { callerMs.push(caller); roundMs.push(round) }
    }
    var statsPool = api.motionReviewStats()
  } finally { api.disposeMotionReviewWorker?.(); if (original === undefined) delete globalThis.Worker; else globalThis.Worker = original }
  const d = stats(directMs), e = stats(exactMs)
  reports.push({ name, samples: reference.sampledFrameCount, pairs: reference.pairs.length, partial: reference.partial,
    triangles: diag.triangleChecks, exactPairs: diag.exactPairCount, kernelJobBytes: kernelBytes,
    direct: d, exact: e, exactShareOfDirectPct: +(100 * e.median / d.median).toFixed(1), nonExactKernelMedian: +(d.median - e.median).toFixed(3),
    packAutomatic: stats(packAutoMs), packKernelWorldTriangles: stats(packKernelMs),
    baseInspectionSync: stats(baseMs), w1Cold: cold, w1WarmCallerSync: stats(callerMs), w1WarmRoundTrip: stats(roundMs),
    pool: statsPool })
  console.error('probe done', name)
}
console.log(JSON.stringify({ node: process.version, head: process.env.N1_HEAD ?? null, warmRuns: WARM, reports }, null, 2))
