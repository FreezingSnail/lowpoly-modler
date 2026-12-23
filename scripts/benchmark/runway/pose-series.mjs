// Held vs advancing pose series (lowpoly-modler-3xrf, wave 9 n14l gap).
// Offline (Node, no WebGL): for one fixture, run a held series (same frame
// 24.5 every tick — the unchanged-chain path g1-probe used to measure) and an
// advancing series (frame (tick % 192) / 2 — the real playback shape), each
// on a fresh DocumentScene synced once. Tracks are pre-resolved once and
// every pose is sampled outside the timers, so applyPose and visibleBounds
// are timed separately and sampling cost never enters either span.
// Deterministic evidence per series: changed/unchanged tick counts (from
// world-matrix snapshots taken outside the timers), parity against a full
// structural sync at checkpoints (same doc + pose on a separate oracle
// scene), stable geometry/material/object identities, and structural-sync
// counts (initial sync + a separately timed repeat-sync loop; oracle parity
// syncs are counted apart and never charged to the subject scene).
import assert from 'node:assert/strict'
import { DocumentScene } from '../../../src/viewport/sceneObjects.ts'
import { resolveClipTracks, sampleClipPose } from '../../../src/editor/animationPose.ts'
import { distribution } from './metrics.mjs'

export const POSE_SERIES_DEFAULTS = {
  warmTicks: 192,
  measuredTicks: 960,
  structuralRepeats: 15,
  checkpointEvery: 192,
}
export const POSE_TICK_CYCLE = 192
export const POSE_HELD_FRAME = 24.5

export function poseFrameAt(mode, tick) {
  assert(mode === 'held' || mode === 'advancing', 'Unknown pose series mode ' + mode)
  assert(Number.isSafeInteger(tick) && tick >= 0, 'Invalid pose tick ' + tick)
  return mode === 'held' ? POSE_HELD_FRAME : (tick % POSE_TICK_CYCLE) / 2
}

function matrixSnapshot(scene, doc) {
  const snapshot = new Map()
  for (const part of doc.parts) {
    const object = scene.getPartObject(part.id)
    snapshot.set(part.id, object === undefined ? null : [...object.object.matrix.elements])
  }
  return snapshot
}

function countChangedParts(before, after) {
  let changed = 0
  for (const [partId, elements] of after) {
    const prev = before.get(partId)
    if (prev === null || elements === null) {
      if (prev !== elements) changed += 1
      continue
    }
    if (elements.some((value, i) => value !== prev[i])) changed += 1
  }
  return changed
}

function identitySnapshot(scene, doc) {
  const snapshot = new Map()
  for (const part of doc.parts) {
    const object = scene.getPartObject(part.id)
    snapshot.set(part.id, object === undefined ? null : {
      object: object.object,
      geometry: object.derived.geometry,
      materials: [...object.materials],
    })
  }
  return snapshot
}

function countIdentityMismatches(before, after) {
  let mismatches = 0
  for (const [partId, entry] of after) {
    const prev = before.get(partId)
    if (prev === null || entry === null || prev.object !== entry.object
      || prev.geometry !== entry.geometry
      || prev.materials.length !== entry.materials.length
      || prev.materials.some((m, i) => m !== entry.materials[i])) {
      mismatches += 1
    }
  }
  return mismatches
}

/**
 * Run one held/advancing series on a fresh scene. `onSample(name, elapsedMs)`
 * receives applyPose/visibleBounds samples when recording is wanted (run.mjs
 * maps); pass null to only collect the returned report. Throws on parity or
 * identity failure — a benchmark that silently kept wrong matrices would be
 * worse than no series at all.
 */
export function runPoseSeries(doc, {
  label = 'fixture', mode, warmTicks = POSE_SERIES_DEFAULTS.warmTicks,
  measuredTicks = POSE_SERIES_DEFAULTS.measuredTicks,
  structuralRepeats = POSE_SERIES_DEFAULTS.structuralRepeats,
  checkpointEvery = POSE_SERIES_DEFAULTS.checkpointEvery,
  onSample = null,
} = {}) {
  assert(mode === 'held' || mode === 'advancing', 'runPoseSeries requires held|advancing')
  assert(Number.isSafeInteger(warmTicks) && warmTicks >= 0, 'Invalid warmTicks')
  assert(Number.isSafeInteger(measuredTicks) && measuredTicks > 0, 'Invalid measuredTicks')
  assert(Number.isSafeInteger(structuralRepeats) && structuralRepeats > 0, 'Invalid structuralRepeats')
  assert(Number.isSafeInteger(checkpointEvery) && checkpointEvery > 0, 'Invalid checkpointEvery')
  const clip = doc.clips[0]
  assert(clip, 'Pose series fixture needs a clip')
  // Pre-resolve tracks once; sample every pose (warm + measured) up front so
  // no invocation of sampleClipPose sits inside a timed span.
  const tracks = resolveClipTracks(doc, clip)
  const poses = Array.from({ length: warmTicks + measuredTicks },
    (_, tick) => sampleClipPose(tracks, poseFrameAt(mode, tick)))

  const scene = new DocumentScene()
  const oracle = new DocumentScene()
  try {
    const syncStart = performance.now()
    scene.sync(doc)
    const firstSyncMs = performance.now() - syncStart
    let structuralSyncCount = 1
    const identities = identitySnapshot(scene, doc)

    const applySamples = []
    const boundsSamples = []
    let changedTicks = 0
    let changedPartTickObservations = 0
    let parityCheckpoints = 0
    let parityMismatches = 0
    let maxMatrixDelta = 0
    let maxBoundsDelta = 0
    let paritySyncs = 0
    let previous = matrixSnapshot(scene, doc)

    for (let tick = 0; tick < poses.length; tick++) {
      const measured = tick >= warmTicks
      const a = performance.now()
      scene.applyPose(doc, poses[tick])
      const applyMs = performance.now() - a
      const b = performance.now()
      scene.visibleBounds()
      const boundsMs = performance.now() - b
      const current = matrixSnapshot(scene, doc)
      if (measured) {
        applySamples.push(applyMs)
        boundsSamples.push(boundsMs)
        onSample?.(`${label}.poseSeries.${mode}.applyPose`, applyMs)
        onSample?.(`${label}.poseSeries.${mode}.visibleBounds`, boundsMs)
        const changedParts = countChangedParts(previous, current)
        if (changedParts > 0) changedTicks += 1
        changedPartTickObservations += changedParts
        if ((tick - warmTicks) % checkpointEvery === 0) {
          parityCheckpoints += 1
          oracle.sync(doc, poses[tick])
          paritySyncs += 1
          const expected = matrixSnapshot(oracle, doc)
          const subject = current
          for (const part of doc.parts) {
            const e = expected.get(part.id)
            const s = subject.get(part.id)
            if (e === null || s === null || e.some((v, i) => {
              maxMatrixDelta = Math.max(maxMatrixDelta, Math.abs(v - s[i]))
              return Math.abs(v - s[i]) > 1e-4
            })) parityMismatches += 1
          }
          const expectedBounds = oracle.visibleBounds()
          const actualBounds = scene.visibleBounds()
          const boundsDelta = expectedBounds === null || actualBounds === null
            ? (expectedBounds === actualBounds ? 0 : Infinity)
            : Math.max(
                Math.abs(expectedBounds.min.x - actualBounds.min.x),
                Math.abs(expectedBounds.min.y - actualBounds.min.y),
                Math.abs(expectedBounds.min.z - actualBounds.min.z),
                Math.abs(expectedBounds.max.x - actualBounds.max.x),
                Math.abs(expectedBounds.max.y - actualBounds.max.y),
                Math.abs(expectedBounds.max.z - actualBounds.max.z))
          maxBoundsDelta = Math.max(maxBoundsDelta, boundsDelta)
          if (boundsDelta > 1e-4) parityMismatches += 1
        }
      }
      previous = current
    }

    // Structural sync measured separately, after the pose series: repeat
    // full syncs of the subject at the final pose. Identity reuse is the
    // contract (same doc/render keys), so geometries/materials must not be
    // rebuilt by these syncs.
    const structuralSamples = []
    const lastPose = poses[poses.length - 1]
    for (let i = 0; i < structuralRepeats; i++) {
      const a = performance.now()
      scene.sync(doc, lastPose)
      structuralSamples.push(performance.now() - a)
      structuralSyncCount += 1
      onSample?.(`${label}.poseSeries.${mode}.structuralSync`, structuralSamples[i])
    }

    const identityMismatches = countIdentityMismatches(identities, identitySnapshot(scene, doc))
    assert.equal(identityMismatches, 0,
      `${label} ${mode}: geometry/material identity changed across pose+sync series`)
    assert.equal(parityMismatches, 0,
      `${label} ${mode}: pose result diverged from full-sync parity at checkpoints`)

    return {
      label, mode, firstSyncMs,
      sequence: {
        warmTicks, measuredTicks, checkpointEvery, structuralRepeats,
        heldFrame: POSE_HELD_FRAME, tickCycle: POSE_TICK_CYCLE,
      },
      applyPose: distribution(applySamples),
      visibleBounds: distribution(boundsSamples),
      structuralSync: distribution(structuralSamples),
      counts: {
        parts: doc.parts.length,
        structuralSyncCount,
        paritySyncs,
        poseApplyCount: warmTicks + measuredTicks,
        visibleBoundsCount: warmTicks + measuredTicks,
        changedTicks,
        unchangedTicks: measuredTicks - changedTicks,
        changedPartTickObservations,
        parityCheckpoints,
        parityMismatches,
        maxMatrixDelta,
        maxBoundsDelta,
        identityStableParts: doc.parts.length - identityMismatches,
        identityMismatches,
      },
    }
  } finally {
    oracle.dispose()
    scene.dispose()
  }
}
