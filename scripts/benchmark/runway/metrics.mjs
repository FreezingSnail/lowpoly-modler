import assert from 'node:assert/strict'

export function distribution(samples) {
  assert(samples.length > 0 && samples.every(n => Number.isFinite(n) && n >= 0), 'Invalid timing data')
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = fraction => sorted[Math.ceil(fraction * sorted.length) - 1]
  return { n: samples.length, medianMs: rank(0.5), p95Ms: rank(0.95), samplesMs: samples }
}

export function compareReports(before, after) {
  for (const key of ['schema', 'environment', 'workload']) {
    assert.deepEqual(before[key], after[key], 'Incompatible ' + key)
  }
  const names = Object.keys(after.metrics).sort()
  assert.deepEqual(Object.keys(before.metrics).sort(), names, 'Mismatched metric names')
  const regressions = []
  const changes = {}
  for (const name of names) {
    const a = before.metrics[name]
    const b = after.metrics[name]
    for (const result of [a, b]) {
      assert.deepEqual(distribution(result.samplesMs), result, 'Invalid summary for ' + name)
    }
    assert.equal(a.n, b.n, 'Mismatched sample count for ' + name)
    const medianDeltaMs = b.medianMs - a.medianMs
    changes[name] = { medianDeltaMs, p95DeltaMs: b.p95Ms - a.p95Ms }
    // A small absolute allowance keeps timer noise from failing tiny operations.
    if (medianDeltaMs > Math.max(0.2, a.medianMs * 0.25)) regressions.push(name)
  }
  return { changes, regressions }
}

export const windowMs = 2000

export function playbackSample(stats, previousFrame) {
  const { playback, receipt } = stats
  assert(stats.status === 'observed' && receipt?.animation?.clipId === 'probe' &&
    receipt.frame > previousFrame, 'No fresh runway receipt')
  assert(playback?.status === 'observed' && playback.sampleCount >= 3 &&
    playback.observedDurationMs >= windowMs * 0.9, 'Insufficient playback coverage')
  for (const key of ['completedFrameHz', 'medianIntervalMs', 'p95IntervalMs']) {
    assert(Number.isFinite(playback[key]) && playback[key] > 0, 'Invalid ' + key)
  }
  return playback
}
