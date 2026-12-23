import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'
import { EditorSession } from '../../../src/editor/session.ts'
import { packAutomaticMotionReviewDocument, reviewMotion } from '../../../src/editor/automaticMotionReview.ts'
import { createLiveEditorApi } from '../../../src/scripting/liveEditorApi.ts'
import { AnimationWorkspaceController } from '../../../src/ui/animationWorkspace.ts'
import { AnimationTimelineController } from '../../../src/ui/animationTimelineController.ts'
import { DocumentScene } from '../../../src/viewport/sceneObjects.ts'
import { ModelDisplayController } from '../../../src/viewport/modelDisplay.ts'
import { TextureKeyResolver, evaluateTextureKeys } from '../../../src/editor/textureKeys.ts'
import { runwayFixture, reviewQuery } from './fixture.mjs'
import { paintWorkload } from './paint.mjs'
import { compareReports, distribution } from './metrics.mjs'
import { mixedFixture } from './mixed.mjs'
import { POSE_SERIES_DEFAULTS, runPoseSeries } from './pose-series.mjs'

const { values } = parseArgs({ options: {
  out: { type: 'string' }, baseline: { type: 'string' }, json: { type: 'boolean' },
} })
const baseline = values.baseline && JSON.parse(readFileSync(values.baseline, 'utf8'))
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

const doc = runwayFixture()
const clip = doc.clips[0]
const paint = paintWorkload()
const workload = {
  parts: doc.parts.length, groups: doc.groups.length,
  faces: doc.parts.reduce((n, p) => n + p.mesh.faces.length, 0),
  tracks: clip.tracks.length, keys: clip.tracks.flatMap(t => t.keys).length,
  cameraKeys: clip.cameraTracks[0].keys.length, paint: paint.counts,
}
const workspace = new AnimationWorkspaceController()
workspace.syncDocument(doc, 0)
workspace.setActive(true)
workspace.setActiveClip(clip.id)
workspace.play()
const props = {
  document: doc, activeClip: clip, playing: true, frame: 0,
  selectedNodeId: null, selectedNodeEditable: false,
}
const timeline = new AnimationTimelineController(props)
const rows = timeline.rows
const closure = timeline.loopClosure
assert.equal(rows.flatMap(r => r.frames).length, 2327)
assert.equal(closure.closed, true)
const scene = new DocumentScene()
const display = new ModelDisplayController()
let textureKeysReport = null
let poseSeriesReport = null
try {
  scene.sync(doc)
  for (const meshMode of ['solid', 'solid-wireframe', 'wireframe']) {
    // Advance through fractional ticks. Keep the same phase across modes.
    workspace.setFrame(0)
    workspace.play()
    const prefix = meshMode + '.'
    for (let i = -24; i < 192; i++) {
      recording = i >= 0
      const start = performance.now()
      time(prefix + 'advance', () => workspace.advance(1 / 48))
      const { frame, poseOverrides } = workspace.getSnapshot()
      time(prefix + 'timeline', () => {
        timeline.syncProps({ ...props, frame })
        void timeline.loopState
        void timeline.playheadPct
        void timeline.rows
      })
      // 3xrf: applyPose and visibleBounds timed as separate spans (the
      // combined poseAndBounds metric was retired with schema 4).
      time(prefix + 'poseApply', () => scene.applyPose(doc, poseOverrides))
      time(prefix + 'visibleBounds', () => scene.visibleBounds())
      time(prefix + 'display', () => display.sync(doc, { meshMode, poseOverrides }))
      record(prefix + 'cpuTick', start)
      assert.equal(frame, ((i + 25) % 192) / 2)
      assert.equal(poseOverrides.size, 40)
      assert.equal(timeline.rows, rows, 'Stable playback rebuilt timeline rows')
      assert.equal(timeline.loopClosure, closure, 'Stable playback recomputed closure')
      assert.equal(display.entryCount, meshMode === 'solid' ? 0 : 305)
    }
  }
  // T1 held-variant case: one held page, a repeated same-variant key at
  // frame 10, a real switch at 20 and a null reset at 30 (80 fractional
  // ticks at 0.5 steps). A structural (document) sync is charged only when
  // the resolved view identity changes — mirroring the viewport effect —
  // while every tick charges a pose sync. The no-key control resolves the
  // same ticks against a clip without texture keys (always the original).
  const page = (id, value) => ({ id, ownerPartId: 'p0', width: 4, height: 4, pixels: new Uint8Array(4 * 4 * 4).fill(value) })
  const heldDoc = {
    ...doc,
    textures: [page('held', 10), page('held-a', 20), page('held-b', 30)],
    clips: [{ ...clip, textureKeys: [
      { textureId: 'held', variantId: 'held-a', frame: 0 },
      { textureId: 'held', variantId: 'held-a', frame: 10 },
      { textureId: 'held', variantId: 'held-b', frame: 20 },
      { textureId: 'held', variantId: null, frame: 30 },
    ] }],
  }
  const frames = Array.from({ length: 80 }, (_, i) => i / 2)
  const runHeldCase = (label, docForCase) => {
    const caseClip = docForCase.clips[0]
    const resolver = new TextureKeyResolver()
    let prevView
    let documentSyncCount = 0
    let poseSyncCount = 0
    for (const frame of frames) {
      time(label, () => {
        const view = resolver.resolve(docForCase, caseClip, frame)
        if (view !== prevView) { scene.sync(view); documentSyncCount++; prevView = view }
        scene.applyPose(doc, workspace.getSnapshot().poseOverrides)
        poseSyncCount++
      })
    }
    return { documentSyncCount, poseSyncCount }
  }
  const keyed = { label: 'textureKeys.keyedResolvePose', doc: heldDoc }
  const control = { label: 'textureKeys.noKeyResolvePose', doc: { ...heldDoc, clips: [{ ...clip }] } }
  const textureKeyCases = {}
  const expectedCases = {
    keyed: { documentSyncCount: 3, poseSyncCount: 80 },
    noKey: { documentSyncCount: 1, poseSyncCount: 80 },
  }
  for (const name of ['keyed', 'noKey']) {
    const { label, doc: caseDoc } = name === 'keyed' ? keyed : control
    for (let rep = -1; rep < 20; rep++) {
      recording = rep >= 0
      textureKeyCases[name] = runHeldCase(label, caseDoc)
      // Deterministic expectations hold on every rep, recorded or warmup.
      assert.deepEqual(textureKeyCases[name], expectedCases[name], `${name} rep ${rep}`)
    }
  }
  // Pixel parity against the stateless oracle across the whole sequence.
  {
    const resolver = new TextureKeyResolver()
    for (const frame of frames) {
      const view = resolver.resolve(heldDoc, heldDoc.clips[0], frame)
      const oracle = evaluateTextureKeys(heldDoc, heldDoc.clips[0], frame)
      assert.deepEqual(view.textures.map(t => [...t.pixels]), oracle.textures.map(t => [...t.pixels]))
    }
    assert.equal(new TextureKeyResolver().resolve(heldDoc, heldDoc.clips[0], 35), heldDoc)
  }
  textureKeysReport = {
    sequence: { ticks: 80, stepFrames: 0.5, repeatedKeyFrame: 10, switchFrame: 20, resetFrame: 30 },
    keyed: textureKeyCases.keyed,
    noKeyControl: textureKeyCases.noKey,
  }
  // 3xrf pose series: held (24.5) vs advancing ((tick%192)/2) for control
  // and mixed, applyPose/visibleBounds split, structural sync separate.
  // Poses are pre-sampled outside the timers inside runPoseSeries; samples
  // land in the main metrics map via onSample (recording is on here).
  // Deterministic counts (changed ticks, parity, identities) are asserted
  // in the runner and recorded under report.poseSeries for compareReports.
  poseSeriesReport = { sequence: { ...POSE_SERIES_DEFAULTS }, counts: {}, fixtures: {} }
  for (const [fixtureLabel, fixtureDoc] of [
    ['control', runwayFixture()], ['mixed', mixedFixture()],
  ]) {
    poseSeriesReport.fixtures[fixtureLabel] = {}
    for (const mode of ['held', 'advancing']) {
      const series = runPoseSeries(fixtureDoc, {
        label: fixtureLabel, mode,
        onSample: (name, elapsedMs) => { samples.set(name, [...(samples.get(name) ?? []), elapsedMs]) },
      })
      assert.equal(series.counts.identityMismatches, 0)
      assert.equal(series.counts.parityMismatches, 0)
      if (mode === 'held') {
        assert.equal(series.counts.changedTicks, 0, `${fixtureLabel} held pose changed a transform`)
      } else {
        assert.equal(series.counts.changedTicks, series.sequence.measuredTicks,
          `${fixtureLabel} advancing pose left a tick unchanged`)
        assert(series.counts.changedPartTickObservations > 0)
      }
      poseSeriesReport.counts[`${fixtureLabel}.${mode}`] = series.counts
      poseSeriesReport.fixtures[fixtureLabel][mode] = { firstSyncMs: series.firstSyncMs }
    }
  }
} finally {
  display.dispose()
  scene.dispose()
}
for (let i = -3; i < 20; i++) {
  recording = i >= 0
  paint.run(time)
}

const session = new EditorSession(doc)
const api = createLiveEditorApi({ session })
const spec = { clipId: clip.id, partIds: reviewQuery.targetIds, ...reviewQuery.frameRange, maxPairs: 64 }
const reference = reviewMotion(doc, spec)
assert.equal(reference.partial, false)
assert.equal(reference.sampledFrameCount, 97)
assert(reference.pairs.length > 0)
for (let i = -3; i < 20; i++) {
  recording = i >= 0
  const packed = time('review.pack', () => packAutomaticMotionReviewDocument(doc, spec))
  assert.equal(packed.parts.filter(p => p.mesh.faces.length).length, 24)
  assert.deepEqual(time('review.kernel', () => reviewMotion(packed, spec)), reference)
}

// Node adapter scoped to this CLI. Exercise inspectDetailsAsync, the actual
// worker entry, response validation and merge. W1: the pool constructs one
// worker for the cold job, retains it idle between sequential jobs, and
// serves every later job warm. Construction/reuse counts are in `report.review`.
class ReviewWorker {
  static constructions = 0
  constructor(url) {
    assert(url.pathname.endsWith('/motionReview.worker.ts'))
    ReviewWorker.constructions++
    this.listeners = new Map()
    this.onmessage = null
    this.onerror = null
    this.onmessageerror = null
    this.worker = new Worker(new URL('./worker.mjs', import.meta.url), { execArgv: ['--import', 'tsx'] })
    this.worker.on('error', error => {
      console.error(error)
      this.dispatch('error', error)
      this.onerror?.(error)
    })
    this.worker.on('message', data => {
      this.dispatch('message', { data })
      this.onmessage?.({ data })
    })
    this.worker.on('messageerror', error => {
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
  postMessage(message) {
    time('review.post', () => this.worker.postMessage(message))
  }
  terminate() {
    this.listeners.clear()
    void this.worker.terminate()
  }
}
const original = globalThis.Worker
let reviewStats = null
try {
  globalThis.Worker = ReviewWorker
  for (let i = -1; i < 7; i++) {
    recording = true
    // i=-1: the single cold job (constructs the one pooled worker), recorded
    // alone as review.cold.* (n=1: median=p95=that sample). i>=0: warm jobs
    // reusing the retained idle worker, recorded as review.warm.*.
    const phase = i < 0 ? 'review.cold' : 'review.warm'
    const start = performance.now()
    const job = api.inspectDetailsAsync(reviewQuery, { signal: AbortSignal.timeout(15000) })
    record(phase + '.caller', start)
    const result = await job
    record(phase + '.roundTrip', start)
    assert.equal(result.status, 'complete')
    assert.equal(result.evaluatedFrameCount, 97)
    const { pairs, ...rest } = result.automatic
    const plain = pairs.map(({ preview, sheet, ...pair }) => pair)
    assert.deepEqual({ ...rest, pairs: plain }, reference)
  }
  const burst = api.motionReviewStats()
  // Sequential burst: exactly one construction, every later job reused.
  assert.equal(burst.constructions, 1, 'expected one pooled worker construction')
  assert.equal(ReviewWorker.constructions, 1)
  assert.equal(burst.freshLeases, 1)
  assert(burst.reusedLeases >= 7, 'expected warm reuses')
} finally {
  // Release the pooled idle worker and its timer so the process exits cleanly.
  api.disposeMotionReviewWorker?.()
  reviewStats = api.motionReviewStats() // post-teardown: idle must be 0
  if (original === undefined) delete globalThis.Worker
  else globalThis.Worker = original
}
assert.equal(api.motionReviewStats().idle, 0, 'no worker retained after teardown')
assert.equal(session.revision, 0)
const report = {
  // Schema 4 (3xrf): poseAndBounds split into *.poseApply/*.visibleBounds,
  // plus held/advancing poseSeries metrics for control and mixed
  // (<fixture>.poseSeries.<mode>.applyPose|visibleBounds|structuralSync,
  // n=measuredTicks except structuralSync) and the `poseSeries` counts
  // section. Schema-3 baselines are rejected by compareReports (metric
  // names/sample counts differ); regenerate a schema-4 baseline on the
  // same machine (see README). Schema 3 (W1) split review timings into
  // review.cold.*/review.warm.*; schema 2 added the `textureKeys` section.
  schema: 4, workload, textureKeys: textureKeysReport, poseSeries: poseSeriesReport,
  review: reviewStats,
  environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model },
  head: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null,
  metrics: Object.fromEntries([...samples].map(([key, times]) => [key, distribution(times)])),
}
if (baseline) report.comparison = compareReports(baseline, report)
const json = JSON.stringify(report, null, 2)
if (values.out) writeFileSync(values.out, json + '\n', { flag: 'wx' })
if (values.json) console.log(json)
else {
  console.log('Runway CPU benchmark in milliseconds. Excludes React, browser layout and GPU.')
  console.table(Object.fromEntries(Object.entries(report.metrics).map(([key, v]) => [
    key, { samples: v.n, median: v.medianMs.toFixed(4), p95: v.p95Ms.toFixed(4) },
  ])))
  if (report.comparison) console.log('Median regressions', report.comparison.regressions)
  if (report.comparison?.warnings?.length) console.log('Relative-drift warnings (repeat to confirm)', report.comparison.warnings)
}
if (report.comparison?.regressions.length) process.exitCode = 1
