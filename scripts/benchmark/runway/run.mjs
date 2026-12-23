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
import { runwayFixture, reviewQuery } from './fixture.mjs'
import { paintWorkload } from './paint.mjs'
import { compareReports, distribution } from './metrics.mjs'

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
      time(prefix + 'poseAndBounds', () => {
        scene.applyPose(doc, poseOverrides)
        scene.visibleBounds()
      })
      time(prefix + 'display', () => display.sync(doc, { meshMode, poseOverrides }))
      record(prefix + 'cpuTick', start)
      assert.equal(frame, ((i + 25) % 192) / 2)
      assert.equal(poseOverrides.size, 40)
      assert.equal(timeline.rows, rows, 'Stable playback rebuilt timeline rows')
      assert.equal(timeline.loopClosure, closure, 'Stable playback recomputed closure')
      assert.equal(display.entryCount, meshMode === 'solid' ? 0 : 305)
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
// worker entry, response validation and merge, including worker startup.
class ReviewWorker {
  constructor(url) {
    assert(url.pathname.endsWith('/motionReview.worker.ts'))
    this.worker = new Worker(new URL('./worker.mjs', import.meta.url), { execArgv: ['--import', 'tsx'] })
    this.worker.on('error', error => {
      console.error(error)
      this.onerror(error)
    })
    this.worker.on('message', data => this.onmessage({ data }))
    this.worker.on('messageerror', error => this.onmessageerror(error))
  }
  postMessage(message) {
    time('review.post', () => this.worker.postMessage(message))
  }
  terminate() { void this.worker.terminate() }
}
const original = globalThis.Worker
try {
  globalThis.Worker = ReviewWorker
  for (let i = -1; i < 7; i++) {
    recording = i >= 0
    const start = performance.now()
    const job = api.inspectDetailsAsync(reviewQuery, { signal: AbortSignal.timeout(15000) })
    record('review.caller', start)
    const result = await job
    record('review.roundTrip', start)
    assert.equal(result.status, 'complete')
    assert.equal(result.evaluatedFrameCount, 97)
    const { pairs, ...rest } = result.automatic
    const plain = pairs.map(({ preview, sheet, ...pair }) => pair)
    assert.deepEqual({ ...rest, pairs: plain }, reference)
  }
} finally {
  if (original === undefined) delete globalThis.Worker
  else globalThis.Worker = original
}
assert.equal(session.revision, 0)
const report = {
  schema: 1, workload,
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
}
if (report.comparison?.regressions.length) process.exitCode = 1
