/**
 * M11 headless CPU benchmark (`lowpoly-modler-5pss.1.11`).
 *
 * Run: node --import tsx scripts/benchmark/cinematic-motion.mjs [--out <path>] [--baseline <path>] [--json]
 *
 * Measures cold seek, warmed sequential playback and sampled delivery for the
 * SAME deterministic discovery sequence used by
 * `src/editor/cinematicGateM11.test.ts` (generated fixture, no artist data).
 * Percentiles reuse the Runway harness `distribution` helper, and median/p95
 * figures are compared against the checked-in Runway baseline when supplied.
 *
 * CPU-only: no WebGL context, no RAF presentation clock, no live editor and
 * no binary GIF/PNG/GLB render job. Desktop/host 60 Hz presentation is
 * recorded explicitly UNAVAILABLE; CPU tick cost is never upgraded into a
 * measured 60 fps claim.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'
import { EditorSession } from '../../src/editor/session.ts'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'
import { clipPoseOverrides, documentClipCameraOptions } from '../../src/editor/animationPose.ts'
import { evaluateClipLightRig } from '../../src/editor/lightEvaluation.ts'
import { sampleShotCameraRig } from '../../src/editor/cameraRigs.ts'
import { AnimationWorkspaceController } from '../../src/ui/animationWorkspace.ts'
import { AnimationTimelineController } from '../../src/ui/animationTimelineController.ts'
import { DocumentScene } from '../../src/viewport/sceneObjects.ts'
import { ModelDisplayController } from '../../src/viewport/modelDisplay.ts'
import { createNodeWorldMatrix } from '../../src/scene/sceneMath.ts'
import { createM11BaseDocument, m11AuthoringBatches, m11SampleFrames, M11_CLIP_ID, M11_FPS, M11_LIGHT_ID } from '../../src/editor/cinematicGateM11Fixture.test.ts'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive.ts'
import { planGifExport } from '../../src/export/gifPlan.ts'
import { createAnimatedClips } from '../../src/export/projectAnimationExport.ts'
import { analyzeShotRange } from '../../src/scripting/shotAnalysis.ts'
import { distribution } from './runway/metrics.mjs'

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    baseline: { type: 'string' },
    samples: { type: 'string', default: '24' },
    warmup: { type: 'string', default: '4' },
    json: { type: 'boolean' },
  },
})
const SAMPLES = Math.max(4, Math.min(64, Math.floor(Number(values.samples)) || 24))
const WARMUP = Math.max(0, Math.min(16, Math.floor(Number(values.warmup)) || 4))
const FPS_60_MS = 1000 / 60

const samples = new Map()
let recording = false
function record(name, start) {
  if (!recording) return
  const elapsed = performance.now() - start
  if (!samples.has(name)) samples.set(name, [])
  samples.get(name).push(elapsed)
}
function time(name, fn) {
  const start = performance.now()
  const result = fn()
  record(name, start)
  return result
}

// --- Author the same sequence through native edit batches -------------------
const session = new EditorSession(createM11BaseDocument())
const api = createLiveEditorApi({ session })
const workload = {
  parts: session.document.parts.length,
  groups: session.document.groups.length,
  faces: session.document.parts.reduce((n, p) => n + p.mesh.faces.length, 0),
  batches: 0,
  batchCommands: 0,
  authoredKeyFrames: 0,
  propertyKeys: 0,
}
for (const batch of m11AuthoringBatches()) {
  const result = api.execute({
    dslVersion: 1,
    baseRevision: session.revision,
    label: batch.label,
    commands: [...batch.commands],
  })
  assert.equal(result.ok, true, `authoring batch rejected: ${JSON.stringify(result.issues ?? [])}`)
  workload.batches++
  workload.batchCommands += batch.commands.length
}
const doc = session.committedDocument
const clip = doc.clips.find((c) => c.id === M11_CLIP_ID)
assert(clip, 'authored clip missing')
workload.authoredKeyFrames = clip.tracks.flatMap((t) => t.keys).length
  + (clip.cameraTracks ?? []).flatMap((t) => t.keys).length
workload.propertyKeys = (clip.propertyTracks ?? []).reduce((n, lane) => n + lane.keys.length, 0)
workload.cuts = clip.cameraCuts?.length ?? 0
workload.markers = clip.markers?.length ?? 0
workload.routes = doc.bezierRoutes?.length ?? 0
workload.constraints = doc.pathConstraints?.length ?? 0
workload.cameraRigs = doc.cameraRigs?.length ?? 0

// --- Cold seek (first direct evaluation of a distant frame) -----------------
const frames = m11SampleFrames(clip.endFrame, 5)
const archive = decodeProjectArchive(encodeProjectArchive(doc))
const workspace = new AnimationWorkspaceController()
workspace.syncDocument(doc, session.revision)
workspace.setActive(true)
workspace.setActiveClip(M11_CLIP_ID)
const scene = new DocumentScene()
const display = new ModelDisplayController()
const props = {
  document: doc, activeClip: clip, playing: false, frame: 0,
  selectedNodeId: null, selectedNodeEditable: false,
}
const timeline = new AnimationTimelineController(props)
const rows = timeline.rows
const closure = timeline.loopClosure

// Deterministic pseudo-random seek order (same LCG as the qualification gate).
function shuffledIndices(count) {
  let seed = 0x5eed1234
  const order = Array.from({ length: count }, (_, i) => i)
  for (let i = order.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = seed % (i + 1)
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return order
}

let coldSeekMs = 0
try {
  scene.sync(doc)
  // Cold direct seek: first evaluation of the composed plan at a mid-scan frame.
  recording = false
  const coldStart = performance.now()
  const coldPose = clipPoseOverrides(doc, clip, 116)
  const coldLight = evaluateClipLightRig(doc, clip, 116)
  const coldCamera = sampleShotCameraRig(doc, clip, 116, documentClipCameraOptions(doc, clip))
  coldSeekMs = performance.now() - coldStart
  assert.equal(coldPose.size > 0, true)
  assert.equal(coldLight.lights.some((l) => l.id === M11_LIGHT_ID), true)
  assert.equal(coldCamera.cameraId, 'cam-m11-discovery')

  // Warm random seeks: integer and fractional frames, direct seek vs workspace.
  const seekOrder = shuffledIndices(frames.length)
  for (let rep = -WARMUP; rep < SAMPLES; rep++) {
    for (const index of seekOrder) {
      const frame = frames[index]
      recording = rep >= 0
      const start = performance.now()
      time('seek.cpuPose', () => clipPoseOverrides(doc, clip, frame))
      time('seek.light', () => evaluateClipLightRig(doc, clip, frame))
      time('seek.camera', () => sampleShotCameraRig(doc, clip, frame, documentClipCameraOptions(doc, clip)))
      time('seek.workspace', () => {
        workspace.setFrame(0)
        workspace.play()
        workspace.advance(frame / M11_FPS)
        void workspace.getSnapshot().poseOverrides
      })
      time('seek.worldMatrix', () => createNodeWorldMatrix(
        doc.parts.find((p) => p.id === 'craft-m11-hull'), doc,
        clipPoseOverrides(doc, clip, frame),
      ))
      record('seek.total', start)
    }
  }

  // Warm sequential playback ticks (Runway-comparable spans).
  for (let rep = -WARMUP; rep < SAMPLES; rep++) {
    recording = rep >= 0
    workspace.setFrame(0)
    workspace.play()
    for (let i = -4; i < clip.endFrame; i++) {
      recording = rep >= 0 && i >= 0
      const start = performance.now()
      time('playback.advance', () => workspace.advance(1 / 60))
      const snapshot = workspace.getSnapshot()
      time('playback.timeline', () => {
        timeline.syncProps({ ...props, frame: snapshot.frame })
        void timeline.loopState
        void timeline.playheadPct
      })
      assert.equal(timeline.rows, rows, 'playback rebuilt timeline rows')
      assert.equal(timeline.loopClosure, closure, 'playback recomputed closure')
      time('playback.poseApply', () => scene.applyPose(doc, snapshot.poseOverrides))
      time('playback.visibleBounds', () => scene.visibleBounds())
      time('playback.display', () => display.sync(doc, { meshMode: 'solid', poseOverrides: snapshot.poseOverrides }))
      time('playback.composed', () => {
        void clipPoseOverrides(doc, clip, snapshot.frame)
        void evaluateClipLightRig(doc, clip, snapshot.frame)
        void sampleShotCameraRig(doc, clip, snapshot.frame, documentClipCameraOptions(doc, clip))
      })
      record('playback.cpuTick', start)
    }
  }

  // Archive round-trip and sampled delivery planning.
  recording = true
  for (let rep = -1; rep < 6; rep++) {
    recording = rep >= 0
    time('archive.roundTrip', () => decodeProjectArchive(encodeProjectArchive(doc)))
    time('delivery.gifPlan', () => planGifExport(doc, M11_CLIP_ID, { frameStep: 1 }))
    time('delivery.glb', () => createAnimatedClips(doc, { clipIds: new Set([M11_CLIP_ID]) }))
    if (rep >= 0 || WARMUP === 0) {
      time('delivery.shotAnalysis', () => analyzeShotRange(doc, {
        baseRevision: session.revision,
        clipId: M11_CLIP_ID,
        source: { kind: 'sequence' },
        subjectIds: ['grp-m11-craft', 'plate-m11-scan'],
        maxSamples: 48,
      }))
    }
  }
} finally {
  display.dispose()
  scene.dispose()
}

// --- Worker / motion-analysis path (production worker entry) ---------------
class ReviewWorker {
  static constructions = 0
  listeners = new Map()
  onmessage = null
  onerror = null
  onmessageerror = null
  worker
  constructor(url) {
    assert(url.pathname.endsWith('/motionReview.worker.ts'))
    ReviewWorker.constructions++
    this.worker = new Worker(new URL('./runway/worker.mjs', import.meta.url), {
      execArgv: ['--import', 'tsx'],
    })
    this.worker.on('error', (error) => {
      this.dispatch('error', error)
      this.onerror?.(error)
    })
    this.worker.on('message', (data) => {
      this.dispatch('message', { data })
      this.onmessage?.({ data })
    })
    this.worker.on('messageerror', (error) => {
      this.dispatch('messageerror', error)
      this.onmessageerror?.(error)
    })
  }
  dispatch(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
  postMessage(message) { this.worker.postMessage(message) }
  terminate() { this.listeners.clear(); void this.worker.terminate() }
}
const originalWorker = globalThis.Worker
const motionQuery = {
  kind: 'motion-analysis',
  clipId: M11_CLIP_ID,
  frameRange: { start: 0, end: 96, step: 6 },
  targetIds: ['relay-m11-01', 'relay-m11-02', 'plate-m11-scan'],
  autoPairs: true,
}
try {
  globalThis.Worker = ReviewWorker
  for (let i = -1; i < 5; i++) {
    recording = true
    const phase = i < 0 ? 'worker.cold' : 'worker.warm'
    const start = performance.now()
    const result = await api.inspectDetailsAsync(motionQuery, { signal: AbortSignal.timeout(20000) })
    record(phase + '.roundTrip', start)
    assert.equal(result.status, 'complete')
    assert.equal(result.evaluatedFrameCount, 17)
  }
  assert.equal(ReviewWorker.constructions, 1, 'pooled worker reused')
} finally {
  api.disposeMotionReviewWorker?.()
  if (originalWorker === undefined) delete globalThis.Worker
  else globalThis.Worker = originalWorker
}
assert.equal(session.revision, workload.batches, 'benchmark made no document edits after authoring')

const metrics = Object.fromEntries([...samples].map(([key, times]) => [key, distribution(times)]))
const cpuTick = metrics['playback.cpuTick']
const dropped60HzCpuEstimate = cpuTick.samplesMs.filter((ms) => ms > FPS_60_MS).length

const baseline = values.baseline ? JSON.parse(readFileSync(values.baseline, 'utf8')) : null
let runwayComparison = null
if (baseline) {
  const pairs = [
    ['playback.advance', 'solid.advance'],
    ['playback.timeline', 'solid.timeline'],
    ['playback.poseApply', 'solid.poseApply'],
    ['playback.visibleBounds', 'solid.visibleBounds'],
    ['playback.cpuTick', 'solid.cpuTick'],
    ['worker.cold.roundTrip', 'review.cold.roundTrip'],
    ['worker.warm.roundTrip', 'review.warm.roundTrip'],
  ]
  const analogous = Object.fromEntries(pairs
    .filter(([m11, runway]) => metrics[m11] && baseline.metrics[runway])
    .map(([m11, runway]) => [m11, {
      runwayMetric: runway,
      runwayMedianMs: baseline.metrics[runway].medianMs,
      runwayP95Ms: baseline.metrics[runway].p95Ms,
      m11MedianMs: metrics[m11].medianMs,
      m11P95Ms: metrics[m11].p95Ms,
      medianRatio: metrics[m11].medianMs / baseline.metrics[runway].medianMs,
    }]))
  runwayComparison = {
    baselineSchema: baseline.schema ?? null,
    baselineEnvironment: baseline.environment ?? null,
    sameHardware: JSON.stringify(baseline.environment?.cpu) === JSON.stringify(cpus()[0]?.model),
    workloadNote: 'Runway is a 305-part/2326-key fixture; M11 is a smaller motion+cue fixture with composed path/rig/light evaluation. Ratios are contextual, not equivalence regressions.',
    analogous,
  }
}

const report = {
  schema: 1,
  bead: 'lowpoly-modler-5pss.1.11',
  sequence: 'M11 deterministic discovery (generated fixture, native batches)',
  workload,
  environment: {
    node: process.version,
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    cpu: cpus()[0]?.model,
    cpuCount: cpus().length,
    totalMemoryGiB: Number((totalmem() / 1024 ** 3).toFixed(2)),
  },
  coldSeekMs,
  presentation: {
    budget60HzMs: FPS_60_MS,
    cpuTicksOver60HzBudget: dropped60HzCpuEstimate,
    measuredCpuTicks: cpuTick.n,
    droppedPresentationFrames: 'UNAVAILABLE',
    measuredPresentationFps: 'UNAVAILABLE',
    reason: 'CPU-only headless run: no WebGL host, RAF clock or display presentation.',
  },
  desktopHost: {
    status: 'UNAVAILABLE',
    reason: 'No live desktop/host editor attached; no artist-data render or export jobs were triggered.',
  },
  runwayComparison,
  metrics,
}
const json = JSON.stringify(report, null, 2)
if (values.out) writeFileSync(values.out, json + '\n', { flag: 'wx' })
if (values.json) console.log(json)
else {
  console.log('M11 headless CPU benchmark (median / p95 ms). Excludes React, GPU and presentation clock.')
  console.table(Object.fromEntries(Object.entries(report.metrics).map(([key, v]) => [
    key, { n: v.n, median: v.medianMs.toFixed(4), p95: v.p95Ms.toFixed(4) },
  ])))
  console.log('coldSeekMs:', coldSeekMs.toFixed(4), 'cpuTicks>16.67ms:', dropped60HzCpuEstimate, '/', cpuTick.n)
  console.log('desktopHost: UNAVAILABLE · droppedPresentationFrames: UNAVAILABLE')
  if (runwayComparison) {
    console.log('Runway baseline analogous pairs (median ratio):')
    console.table(Object.fromEntries(Object.entries(runwayComparison.analogous).map(([k, v]) => [
      k, { runway: v.runwayMetric, runwayMedian: v.runwayMedianMs.toFixed(4), m11Median: v.m11MedianMs.toFixed(4), ratio: v.medianRatio.toFixed(2) },
    ])))
  }
}
