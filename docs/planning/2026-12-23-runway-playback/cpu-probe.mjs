// Run from the repo root with node --import tsx docs/planning/2026-12-23-runway-playback/cpu-probe.mjs
// Synthetic counts only. No editor connection, scene capture, WebGL or file writes.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { runwayFixture } from '../../../scripts/benchmark/runway/fixture.mjs'
import { clipPoseOverrides, resolveClipTracks, sampleClipPose } from '../../../src/editor/animationPose.ts'
import { packAutomaticMotionReviewDocument, reviewMotion } from '../../../src/editor/automaticMotionReview.ts'
import { AnimationTimelineController } from '../../../src/ui/animationTimelineController.ts'
import { DocumentScene } from '../../../src/viewport/sceneObjects.ts'
import { ModelDisplayController } from '../../../src/viewport/modelDisplay.ts'

const doc = runwayFixture({ camera: false })
const { groups, parts, clips: [clip] } = doc
const resolved = resolveClipTracks(doc, clip)
const poses = Array.from({ length: 97 }, (_, frame) => sampleClipPose(resolved, frame))
const timeline = new AnimationTimelineController({
  document: doc, activeClip: clip, playing: true, frame: 0,
  selectedNodeId: null, selectedNodeEditable: false,
})
console.log({
  node: process.version, parts: parts.length, groups: groups.length,
  faces: parts.reduce((n, part) => n + part.mesh.faces.length, 0),
  tracks: clip.tracks.length, keys: clip.tracks.reduce((n, track) => n + track.keys.length, 0),
})

function report(name, times) {
  times.sort((a, b) => a - b)
  const median = times[Math.floor(times.length / 2)]
  console.log(name, 'median ms', median.toFixed(3), 'samples', times.length)
}

function measure(name, fn, samples = 97, iterations = 1) {
  const times = []
  for (let i = -Math.min(samples, 10); i < samples; i++) {
    const start = performance.now()
    for (let j = 0; j < iterations; j++) fn(Math.abs(i * iterations + j) % 97)
    if (i >= 0) times.push((performance.now() - start) / iterations)
  }
  report(name, times)
}

measure('Sample already resolved tracks', frame => sampleClipPose(resolved, frame), 97, 100)
measure('Resolve each sample (uncached control)', frame => clipPoseOverrides(doc, clip, frame))
measure('Timeline data getters for one dock update', () => {
  // Panel attributes, transport and tracks. Excludes React reconciliation.
  void timeline.loopState
  void timeline.loopClosure
  void timeline.rows
  void timeline.loopClosure
  void timeline.loopOpen
  void timeline.rows
})
const scene = new DocumentScene()
const display = new ModelDisplayController({ meshMode: 'solid' })
try {
  scene.sync(doc)
  measure('Scene applyPose and bounds', frame => {
    scene.applyPose(doc, poses[frame])
    scene.visibleBounds()
  })
  measure('Solid display sync', frame => display.sync(doc, { poseOverrides: poses[frame] }))
  console.log('Edge entries in Solid', display.entryCount)
} finally {
  display.dispose()
  scene.dispose()
}

// Keep every pivot, rest transform and key, but send mesh data only for the
// requested parts. This experiment covers explicit part IDs, no group queries.
const spec = { clipId: clip.id, start: 0, end: 96, step: 1, partIds: parts.slice(-24).map(p => p.id) }
const scoped = packAutomaticMotionReviewDocument(doc, spec)
const reference = reviewMotion(doc, spec)
assert.deepEqual(reviewMotion(scoped, spec), reference)
assert.equal(reference.sampledFrameCount, 97)
assert.equal(reference.partial, false)
assert.ok(reference.pairs.length > 0)
console.log('Matching review results', reference.pairs.length, 'pairs, partial', reference.partial)
measure('Production pack requested review document', () => packAutomaticMotionReviewDocument(doc, spec), 15)
measure('Automatic review of 24 parts across 97 frames', () => reviewMotion(scoped, spec), 5)

// Reuse one Node worker so that startup and application logic do not enter
// the transport measurement. Never detach buffers owned by an editor.
const worker = new Worker(`
  const { parentPort } = require('node:worker_threads')
  parentPort.on('message', ({ document }) => parentPort.postMessage(document.parts.length))
`, { eval: true, execArgv: [] })
try {
  await once(worker, 'online')
  const timings = { full: [], scoped: [] }
  for (let i = -3; i < 15; i++) {
    for (const [name, document] of [['full', doc], ['scoped', scoped]]) {
      const ack = once(worker, 'message')
      const start = performance.now()
      worker.postMessage({ document, spec })
      const posted = performance.now()
      const [length] = await ack
      assert.equal(length, parts.length)
      if (i >= 0) timings[name].push(posted - start)
    }
  }
  report('Caller time posting full document', timings.full)
  report('Caller time posting scoped document', timings.scoped)
} finally {
  await worker.terminate()
}
