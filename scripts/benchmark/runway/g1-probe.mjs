// G1 Node-side sceneObjects harness (lowpoly-modler-ncvw.7). Real
// DocumentScene construction in Node (no WebGL): sync cost, pose-apply cost,
// submission counts, instance eligibility and fallback reasons for a fixture.
// These are CPU numbers only; GPU time is never inferred from them.
import { runwayFixture } from './fixture.mjs'
import { mixedFixture, mixedSummary } from './mixed.mjs'
import { DocumentScene } from '../../../src/viewport/sceneObjects.ts'
import { resolveClipTracks, sampleClipPose } from '../../../src/editor/animationPose.ts'
import { distribution } from './metrics.mjs'
import { POSE_SERIES_DEFAULTS, runPoseSeries } from './pose-series.mjs'

const REPEATS = Number(process.env.G1_REPEATS ?? 15)
// Pose-series sizing (3xrf): defaults are the wave-9 shape (192 warm +
// 960 measured ticks); tests shrink via env to keep CI deterministic-fast.
const poseSeriesOpts = {
  warmTicks: Number(process.env.G1_POSE_WARM_TICKS ?? POSE_SERIES_DEFAULTS.warmTicks),
  measuredTicks: Number(process.env.G1_POSE_MEASURED_TICKS ?? POSE_SERIES_DEFAULTS.measuredTicks),
  structuralRepeats: Number(process.env.G1_STRUCTURAL_REPEATS ?? POSE_SERIES_DEFAULTS.structuralRepeats),
  checkpointEvery: Number(process.env.G1_POSE_CHECKPOINT_EVERY ?? POSE_SERIES_DEFAULTS.checkpointEvery),
}

function poseAt(doc, frame) {
  const clip = doc.clips[0]
  return sampleClipPose(resolveClipTracks(doc, clip), frame)
}

function measure(label, doc) {
  const scene = new DocumentScene()
  const t0 = performance.now()
  scene.sync(doc)
  const firstSyncMs = performance.now() - t0
  const warm = []
  for (let i = 0; i < 3; i++) {
    const a = performance.now(); scene.sync(doc); warm.push(performance.now() - a)
  }
  const syncSamples = []
  for (let i = 0; i < REPEATS; i++) {
    const a = performance.now(); scene.sync(doc); syncSamples.push(performance.now() - a)
  }
  // Legacy pose-only path: same held pose (24.5) every repeat — exercises
  // the unchanged-chain path only. Retained for output compatibility; the
  // held/advancing split below (poseSeries) is the 3xrf coverage.
  const pose = poseAt(doc, 24.5)
  const poseSamples = []
  try {
    for (let i = 0; i < 3; i++) scene.applyPose(doc, pose)
    for (let i = 0; i < REPEATS; i++) {
      const a = performance.now(); scene.applyPose(doc, pose); poseSamples.push(performance.now() - a)
    }
  } catch (e) {
    poseSamples.length = 0
  }
  const batching = scene.renderBatchingReport()
  const batches = scene.instanceBatchViews()
  const instancedParts = batches.reduce((n, b) => n + b.instanceCount, 0)
  const instancedTriangles = batches.reduce((n, b) => n + b.triangleCount * b.instanceCount, 0)
  let ordinaryTriangles = 0
  let transparentParts = 0
  let transparentRenderOrders = []
  for (const part of doc.parts) {
    const object = scene.getPartObject(part.id)
    if (object === undefined) continue
    if (scene.instanceSlotForPart(part.id) === null) ordinaryTriangles += object.derived.triangles.length
    const mats = object.materials ?? []
    if (mats.some((m) => m && m.transparent)) {
      transparentParts += 1
      transparentRenderOrders.push(object.object.renderOrder ?? 0)
    }
  }
  // Transparent render order: catalogue (partId, renderOrder) in document order
  // for transparent parts; Three sorts transparent objects back-to-front itself.
  const transparentOrder = doc.parts.filter((p) => {
    const o = scene.getPartObject(p.id)
    return o !== undefined && (o.materials ?? []).some((m) => m && m.transparent)
  }).map((p) => p.id)
  const result = {
    label, firstSyncMs,
    sync: distribution(syncSamples),
    poseApply: poseSamples.length ? distribution(poseSamples) : { unavailable: true },
    batching,
    submissions: scene.renderSubmissionCount(),
    instanceBatches: batches.length,
    batchSizes: batches.map((b) => b.instanceCount).sort((x, y) => y - x),
    instancedParts, fallbackPartsBySlot: doc.parts.length - instancedParts,
    instancedTriangles, ordinaryTriangles,
    canonicalTriangles: batching.canonicalTriangles,
    transparentParts, transparentRenderOrdersUnique: [...new Set(transparentRenderOrders)],
    transparentOrderFirst5: transparentOrder.slice(0, 5),
    transparentOrderCount: transparentOrder.length,
  }
  scene.dispose()
  return result
}

const control = measure('control', runwayFixture())
const mixedDoc = mixedFixture()
const mixed = measure('mixed', mixedDoc)
// 3xrf: held (frame 24.5, unchanged-chain path) vs advancing ((tick%192)/2,
// real playback) series for both fixtures, applyPose/visibleBounds split,
// structural sync timed separately, full-sync parity at checkpoints and
// stable geometry/material identities (asserted inside runPoseSeries).
// Fresh fixtures per series: pose application never mutates the document,
// but a fresh doc keeps each series independent of the legacy measure above.
const poseSeries = {
  control: {
    held: runPoseSeries(runwayFixture(), { label: 'control', mode: 'held', ...poseSeriesOpts }),
    advancing: runPoseSeries(runwayFixture(), { label: 'control', mode: 'advancing', ...poseSeriesOpts }),
  },
  mixed: {
    held: runPoseSeries(mixedFixture(), { label: 'mixed', mode: 'held', ...poseSeriesOpts }),
    advancing: runPoseSeries(mixedFixture(), { label: 'mixed', mode: 'advancing', ...poseSeriesOpts }),
  },
}
const out = {
  host: { platform: process.platform, arch: process.arch, node: process.version, cpu: (await import('node:os')).cpus()[0]?.model },
  repeats: REPEATS,
  mixedSummary: mixedSummary(mixedDoc),
  control, mixed,
  poseSeries,
}
console.log(JSON.stringify(out, null, 2))
