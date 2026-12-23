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
  // Pose-series deterministic counts are workload-derived: a baseline whose
  // counts differ was measured against different work, not a faster machine.
  // Absent on both sides pre-dates schema 4 series metrics (but schema must
  // already match, so only same-schema reports reach here).
  if (before.poseSeries !== undefined || after.poseSeries !== undefined) {
    assert.deepEqual(before.poseSeries?.counts, after.poseSeries?.counts,
      'Incompatible poseSeries counts')
    assert.deepEqual(before.poseSeries?.sequence, after.poseSeries?.sequence,
      'Incompatible poseSeries sequence')
  }
  const names = Object.keys(after.metrics).sort()
  assert.deepEqual(Object.keys(before.metrics).sort(), names, 'Mismatched metric names')
  const regressions = []
  const warnings = []
  const changes = {}
  for (const name of names) {
    const a = before.metrics[name]
    const b = after.metrics[name]
    for (const result of [a, b]) {
      assert.deepEqual(distribution(result.samplesMs), result, 'Invalid summary for ' + name)
    }
    assert.equal(a.n, b.n, 'Mismatched sample count for ' + name)
    const medianDeltaMs = b.medianMs - a.medianMs
    const p95DeltaMs = b.p95Ms - a.p95Ms
    changes[name] = {
      medianDeltaMs, p95DeltaMs,
      medianRelative: a.medianMs > 0 ? medianDeltaMs / a.medianMs : null,
      p95Relative: a.p95Ms > 0 ? p95DeltaMs / a.p95Ms : null,
    }
    // Regression: median up >25% relative AND >0.05 ms absolute. The 0.05 ms
    // floor (down from the pre-schema-4 0.2 ms) keeps timer noise from
    // failing tiny operations without missing a >25% slowdown of a sub-ms
    // median (e.g. 0.4 -> 0.56 ms). Warnings (never the exit gate) flag
    // p95-only drift and sub-floor relative moves so repeated same-machine
    // runs can confirm them; see README.
    if (medianDeltaMs > 0.05 && a.medianMs > 0 && medianDeltaMs / a.medianMs > 0.25) {
      regressions.push(name)
    } else if (p95DeltaMs > 0.05 && a.p95Ms > 0 && p95DeltaMs / a.p95Ms > 0.25) {
      warnings.push(name)
    } else if (medianDeltaMs > 0 && a.medianMs > 0 && medianDeltaMs / a.medianMs > 0.25) {
      warnings.push(name)
    }
  }
  return { changes, regressions, warnings }
}

export const windowMs = 2000

// F1 diagnostic trace (disposable runner only; never inferred GPU time).
// Canonical stage order = ACTUAL mark execution order in Viewport/App:
//   advance (App RAF tick) → publish (workspace publish listener) →
//   commit (layout effect) → structuralSync → poseSync → bounds (last mark
//   wins; structural effect marks it, pose effect overwrites) → edges →
//   helpers → rig → request (last mark wins; every effect's requestRender
//   overwrites) → drawStart → drawReturn (flushFrame).
// Validation must read spans in THIS order, not object insertion order:
// overwritten spans (bounds/request) carry their last-mark timestamps.
export const DIAG_STAGE_ORDER = [
  'advance', 'publish', 'commit', 'structuralSync', 'poseSync', 'bounds',
  'edges', 'helpers', 'rig', 'request', 'drawStart', 'drawReturn',
]
const DIAG_PAIRS = {
  advanceToPublish: ['advance', 'publish'],
  publishToCommit: ['publish', 'commit'],
  commitToDrawStart: ['commit', 'drawStart'],
  drawSubmit: ['drawStart', 'drawReturn'],
  advanceToDrawReturn: ['advance', 'drawReturn'],
  publishToDrawReturn: ['publish', 'drawReturn'],
}

export function validateDiagnosticTrace(trace) {
  assert(trace && typeof trace === 'object', 'Missing diagnostic trace')
  assert(typeof trace.enabled === 'boolean' && Array.isArray(trace.entries), 'Invalid diagnostic trace')
  assert(trace.reactSelfAvailability === 'absent-in-production', 'React self-time must be marked absent in production')
  for (const entry of trace.entries) {
    assert(entry && typeof entry === 'object' && entry.spans && typeof entry.spans === 'object', 'Invalid diagnostic entry')
    assert(!('reactSelf' in entry.spans), 'React self-time unavailable in production path')
    let last = -Infinity
    for (const span of DIAG_STAGE_ORDER) {
      const at = entry.spans[span]
      if (at === undefined) continue
      assert(Number.isFinite(at) && at >= 0, 'Invalid diagnostic span timestamp')
      assert(at >= last, 'Non-monotonic diagnostic window for ' + span)
      last = at
    }
    for (const [span, at] of Object.entries(entry.spans)) {
      assert(Number.isFinite(at) && at >= 0, 'Invalid diagnostic span timestamp for ' + span)
    }
  }
  assert(trace.entries.length <= (trace.capacity ?? 256), 'Diagnostic ring exceeds capacity')
  return trace
}

/**
 * Live-path summary: NEVER throws on a bad window. Invalid/non-monotonic
 * pairs are excluded and counted (missingCount = absent span endpoints,
 * invalidCount = present but non-finite or end < start). Strict rejection
 * remains available via validateDiagnosticTrace for explicit tests.
 */
export function summarizeDiagnosticTrace(trace) {
  const entries = Array.isArray(trace?.entries) ? trace.entries : []
  let invalidEntries = 0
  const durations = {}
  for (const [name, [a, b]] of Object.entries(DIAG_PAIRS)) {
    const values = []; let missingCount = 0; let invalidCount = 0
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !entry.spans || typeof entry.spans !== 'object') {
        invalidCount += 1; continue
      }
      const av = entry.spans[a]; const bv = entry.spans[b]
      if (av === undefined || bv === undefined) missingCount += 1
      else if (!Number.isFinite(av) || !Number.isFinite(bv) || bv < av) invalidCount += 1
      else values.push(bv - av)
    }
    durations[name] = values.length
      ? { n: values.length, medianMs: distribution(values).medianMs, p95Ms: distribution(values).p95Ms, missingCount, invalidCount }
      : { n: 0, medianMs: null, p95Ms: null, missingCount, invalidCount }
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !entry.spans || typeof entry.spans !== 'object') invalidEntries += 1
  }
  // Dominant over disjoint stage pairs only; composites
  // (advanceToDrawReturn/publishToDrawReturn) overlap stages and trivially win.
  const stageNames = ['advanceToPublish', 'publishToCommit', 'commitToDrawStart', 'drawSubmit']
  const dominant = stageNames
    .map(name => [name, durations[name]])
    .filter(([, v]) => v.medianMs !== null)
    .sort((x, y) => y[1].medianMs - x[1].medianMs)[0]
  return {
    enabled: trace?.enabled ?? false, counters: trace?.counters ?? null,
    entryCount: entries.length,
    invalidEntries,
    completedCount: entries.filter(e => e?.completed).length,
    unrelatedCount: entries.filter(e => e?.unrelated).length,
    durations,
    dominantSpan: dominant ? dominant[0] : null,
    reactSelfAvailability: trace?.reactSelfAvailability ?? 'absent-in-production',
  }
}

/** Bound diagnostics overhead from on/off run counters (same workload). */
export function diagnosticsOverhead(baseline, instrumented) {
  assert(baseline && instrumented, 'Missing overhead comparison')
  for (const run of [baseline, instrumented]) {
    assert(Number.isFinite(run.completedCount) && run.completedCount > 0, 'Invalid completed count')
    assert(Number.isFinite(run.medianMs) && run.medianMs >= 0, 'Invalid median')
  }
  return {
    baselineCompleted: baseline.completedCount,
    instrumentedCompleted: instrumented.completedCount,
    medianDeltaMs: instrumented.medianMs - baseline.medianMs,
    // Explicitly a bound, not a claim of zero cost.
    withinNoise: Math.abs(instrumented.medianMs - baseline.medianMs) <= Math.max(0.2, baseline.medianMs * 0.25),
  }
}

/**
 * On/off overhead bound from real snapshots: a disabled snapshot proves
 * marks were attempted and counted with zero entries stored; the enabled
 * trace proves the same marks recorded. Two-run median comparison uses
 * diagnosticsOverhead with MODLER_PERF_BASELINE_REPORT (see README).
 */
export function diagnosticSnapshotOverhead(disabledSnapshot, enabledTrace) {
  assert(disabledSnapshot?.enabled === false, 'Baseline snapshot must be disabled')
  assert(enabledTrace?.enabled === true, 'Instrumented trace must be enabled')
  const off = disabledSnapshot.counters ?? {}
  const on = enabledTrace.counters ?? {}
  return {
    offPathMarksAttempted: off.disabledMarkCount ?? 0,
    offPathEntriesStored: disabledSnapshot.entries?.length ?? null,
    onPathPublishCount: on.publishCount ?? null,
    onPathCompletedCount: on.completedCount ?? null,
    note: 'Disabled marks are counted scalar increments only; enabled run stores bounded entries.',
  }
}

export function buildIdentity(input) {
  const required = ['host', 'userAgent', 'viewport', 'fixture']
  for (const key of required) assert(input && input[key] !== undefined && input[key] !== null, 'Missing build identity: ' + key)
  assert(Number.isFinite(input.dpr) && input.dpr > 0, 'Invalid DPR')
  return {
    dirtyChanges: input.dirtyChanges ?? 'unknown',
    host: input.host, browserOrWebview: input.browserOrWebview ?? input.userAgent,
    userAgent: input.userAgent,
    viewport: input.viewport, dpr: input.dpr,
    display: input.display ?? null,
    // Rendered part count (dataset.partCount), not a selection measure.
    selectionPartCount: input.selectionPartCount ?? input.selection ?? null,
    selection: input.selection ?? null,
    overlays: input.overlays ?? null,
    timeline: input.timeline ?? null,
    fixture: input.fixture,
  }
}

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
