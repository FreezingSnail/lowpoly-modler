import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { decodeProjectArchive, encodeProjectArchive } from '../../../src/storage/projectArchive.ts'
import { runwayFixture } from './fixture.mjs'
import { MIXED_CATEGORIES, mixedFixture, mixedSummary } from './mixed.mjs'
import { DocumentScene } from '../../../src/viewport/sceneObjects.ts'
import {
  buildIdentity, compareReports, diagnosticSnapshotOverhead, diagnosticsOverhead, distribution,
  playbackSample, summarizeDiagnosticTrace, validateDiagnosticTrace,
} from './metrics.mjs'

describe('runway performance reports', () => {
  it('runs real workload checks without gating CI on machine speed', () => {
    const report = JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'scripts/benchmark/runway/run.mjs', '--json',
    ], { encoding: 'utf8', timeout: 60000 }))
    expect(report.workload).toMatchObject({
      parts: 305, groups: 27, faces: 19840, tracks: 40, keys: 2326, cameraKeys: 1,
      paint: { shapes: 6734, commands: 27, rasterCopies: 27 },
    })
    for (const mode of ['solid', 'solid-wireframe', 'wireframe']) {
      expect(report.metrics[mode + '.cpuTick'].n).toBe(192)
    }
    expect(report.schema).toBe(3)
    // W1: one construction for the sequential burst, cold n=1, warm reused.
    expect(report.review).toMatchObject({ constructions: 1, freshLeases: 1, idle: 0 })
    expect(report.review.reusedLeases).toBeGreaterThanOrEqual(7)
    expect(report.metrics['review.cold.roundTrip'].n).toBe(1)
    expect(report.metrics['review.cold.caller'].n).toBe(1)
    expect(report.metrics['review.warm.roundTrip'].n).toBe(7)
    expect(report.metrics['review.warm.caller'].n).toBe(7)
    // T1: within the hold only pose syncs advance; structural syncs happen
    // at the real switch and the null reset (initial + 2), matching the
    // no-key control's single initial sync.
    expect(report.textureKeys.keyed).toEqual({ documentSyncCount: 3, poseSyncCount: 80 })
    expect(report.textureKeys.noKeyControl).toEqual({ documentSyncCount: 1, poseSyncCount: 80 })
    expect(report.metrics['textureKeys.keyedResolvePose'].n).toBe(20 * 80)
    expect(report.metrics['paint.apply'].n).toBe(20)
    expect(report.metrics['review.post'].n).toBe(8) // cold + 7 warm posts
    expect(compareReports(report, report).regressions).toEqual([])
  }, 65000)
  it('R1 rig probe: hidden gate builds nothing, prototype parity holds (ncvw.6)', () => {
    const report = JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'scripts/benchmark/runway/rig-probe.mjs', '--json',
    ], { encoding: 'utf8', timeout: 60000, env: { ...process.env, RIG_PROBE_N: '30' } }))
    expect(report.gateSourceProof.gateReturnBeforeBuild).toBe(true)
    const [runway, character] = report.docs
    expect(runway).toMatchObject({ joints: 44, segments: 16 })
    expect(runway.bonesOffCounters).toMatchObject({ builds: 0, overlaySyncs: 0, hiddenReturns: 30 })
    expect(runway.parity.mismatches).toBe(0)
    expect(runway.parity.coincidentSeparatingParity).toBe(true)
    expect(character.parity.mismatches).toBe(0)
    expect(character.coincidentAtRest).toEqual(['character-hand-left'])
    expect(runway.timing.fullBuild.medianMs).toBeGreaterThan(runway.timing.bonesOffGate.p95Ms)
  }, 65000)
  it('retains the dense workload through the editor archive path', () => {
    const doc = decodeProjectArchive(encodeProjectArchive(runwayFixture()))
    expect(doc.parts).toHaveLength(305)
    expect(doc.groups).toHaveLength(27)
    expect(doc.clips[0].tracks.flatMap(t => t.keys)).toHaveLength(2326)
    expect(doc.clips[0].cameraTracks[0].keys).toHaveLength(1)
  })
  it('G1 mixed fixture: equal scale, deterministic ineligibility mix', () => {
    const doc = mixedFixture()
    const summary = mixedSummary(doc)
    expect(summary).toMatchObject({
      parts: 305, faces: 19840, texturedFaces: 15026, transparentParts: 33,
      mirroredParts: 8, distinctMaterialIds: 2, textures: 8, groups: 27,
      keys: 2326, cameraKeys: 1,
    })
    expect(summary.byKind).toEqual(MIXED_CATEGORIES)
    expect(mixedSummary(mixedFixture())).toEqual(summary) // deterministic
    const roundTripped = decodeProjectArchive(encodeProjectArchive(doc))
    expect(mixedSummary(roundTripped)).toEqual(summary)

    // Control: every part instanced (2 batches, 2 submissions).
    const control = new DocumentScene()
    control.sync(runwayFixture())
    expect(control.instanceBatchViews().map(b => b.instanceCount).sort((a, b) => b - a)).toEqual([200, 105])
    expect(control.renderSubmissionCount()).toBe(2)
    control.dispose()

    // Mixed: only the seeded eligible subsets batch (40 sphere8 + 9 box);
    // textured / multi-material / transparent / mirrored / singleton-colour
    // parts stay ordinary. Transparent parts keep document order.
    const scene = new DocumentScene()
    scene.sync(doc)
    const batches = scene.instanceBatchViews()
    expect(batches.map(b => b.instanceCount).sort((a, b) => b - a)).toEqual([40, 9])
    const report = scene.renderBatchingReport()
    expect(report).toMatchObject({
      parts: 305, instanceBatches: 2, groupedParts: 0, identityParts: 290,
      fallbackParts: 15, submissions: 513, rootChildren: 258,
      canonicalTriangles: 35500,
    })
    expect(report.fallbackReasons).toEqual({
      transparent: 0, cutout: 0, 'unsupported-material': 15,
      'coplanar-tie': 0, 'incomplete-spans': 0,
    })
    const instanced = new Set(batches.flatMap(b => b.partIds))
    expect(instanced.size).toBe(49)
    for (const part of doc.parts) {
      const kind = part.name.replace(/^Mixed \d+ /, '')
      if (kind === 'sphere8Eligible' || kind === 'boxEligible') {
        expect(instanced.has(part.id)).toBe(true)
      } else {
        expect(instanced.has(part.id)).toBe(false)
      }
    }
    const transparentOrder = doc.parts
      .filter(p => p.mesh.faces.some(f => f.baseColor[3] < 255)).map(p => p.id)
    expect(transparentOrder).toHaveLength(33)
    const transparentIds = new Set(transparentOrder)
    for (const id of transparentIds) { // transparent parts never instanced/grouped
      expect(instanced.has(id)).toBe(false)
      expect(scene.instanceSlotForPart(id)).toBeNull()
    }
    scene.dispose()
  })
  it('uses nearest ranks, rejects missing or invalid observations and retains order', () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i)
    expect(distribution(values)).toMatchObject({ n: 20, medianMs: 10, p95Ms: 19 })
    expect(values[0]).toBe(20)
    for (const bad of [[], [NaN], [Infinity], [-1], [null]]) expect(() => distribution(bad)).toThrow()
  })
  it('flags sustained slowdowns, ignores small timer noise and rejects mismatched runs', () => {
    const report = value => ({
      schema: 1, environment: { node: '26' }, workload: { parts: 305 },
      metrics: { tick: distribution([value, value, value]) },
    })
    expect(compareReports(report(1), report(1.5)).regressions).toEqual(['tick'])
    expect(compareReports(report(0.01), report(0.05)).regressions).toEqual([])
    for (const patch of [{ schema: 2 }, { environment: {} }, { workload: {} }, { metrics: {} },
      { metrics: { tick: { n: 3, medianMs: null, p95Ms: 0 } } }]) {
      expect(() => compareReports(report(1), { ...report(1), ...patch })).toThrow()
    }
  })
  it('rejects paused, short, repeated and wrong-clip editor windows', () => {
    const observed = {
      status: 'observed', receipt: { frame: 60, animation: { clipId: 'probe' } },
      playback: { status: 'observed', observedDurationMs: 1980, sampleCount: 51,
        completedFrameHz: 25.25, medianIntervalMs: 40, p95IntervalMs: 45 },
    }
    expect(playbackSample(observed, 1).completedFrameHz).toBe(25.25)
    expect(() => playbackSample(observed, 60)).toThrow()
    expect(() => playbackSample({ ...observed, receipt: null }, 1)).toThrow()
    expect(() => playbackSample({ ...observed, receipt: { frame: 60, animation: { clipId: 'other' } } }, 1)).toThrow()
    for (const patch of [{ status: 'unavailable' }, { observedDurationMs: 45 }, { completedFrameHz: null }]) {
      expect(() => playbackSample({ ...observed, playback: { ...observed.playback, ...patch } }, 1)).toThrow()
    }
  })
  it('F1 synthetic trace: one completed frame, one coalesced advance, absent spans', () => {
    const trace = {
      enabled: true, capacity: 256, reactSelfAvailability: 'absent-in-production',
      counters: { advanceCount: 3, publishCount: 3, completedCount: 2, coalescedCount: 1,
        unrelatedRedrawCount: 1, disabledMarkCount: 0, invalidMarkCount: 0, resetCount: 0, droppedCount: 0 },
      entries: [
        { sequence: 2, clipId: 'probe', frame: 23, unrelated: false, completed: true,
          spans: { advance: 2, publish: 3, commit: 5, drawStart: 6, drawReturn: 10 } },
        { sequence: null, clipId: 'probe', frame: 23, unrelated: true, completed: true,
          spans: { drawReturn: 20 } },
      ],
    }
    const summary = summarizeDiagnosticTrace(trace)
    expect(summary.completedCount).toBe(2)
    expect(summary.unrelatedCount).toBe(1)
    expect(summary.counters.coalescedCount).toBe(1)
    expect(summary.durations.publishToCommit).toMatchObject({ n: 1, medianMs: 2, p95Ms: 2, missingCount: 1 })
    expect(summary.durations.drawSubmit).toMatchObject({ n: 1, medianMs: 4, missingCount: 1 })
    expect(summary.dominantSpan).toBe('drawSubmit')
    // Round-2 live failure: edges landing between drawStart/drawReturn and
    // overwritten bounds/request must NOT throw in the live summary path.
    const realOrder = {
      enabled: true, capacity: 256, reactSelfAvailability: 'absent-in-production',
      counters: { coalescedCount: 0 },
      entries: [
        { sequence: 1, clipId: 'probe', frame: 5, publishKind: 'advance', unrelated: false, completed: true,
          spans: { advance: 0, publish: 1, commit: 2, structuralSync: 3, poseSync: 4, bounds: 9, edges: 12, helpers: 7, rig: 8, request: 13, drawStart: 14, drawReturn: 20 } },
      ],
    }
    // helpers(7) precedes canonical bounds(9) is impossible in real order, so
    // use a backwards publish pair to prove invalid counting instead:
    const badPair = { ...realOrder, entries: [{ ...realOrder.entries[0],
      spans: { ...realOrder.entries[0].spans, publish: 30 } }] }
    const badSummary = summarizeDiagnosticTrace(badPair) // must not throw
    expect(badSummary.durations.publishToCommit.invalidCount).toBe(1)
    expect(badSummary.durations.publishToCommit.medianMs).toBeNull()
    expect(badSummary.durations.drawSubmit).toMatchObject({ n: 1, invalidCount: 0 })
    const good = { ...realOrder, entries: [{ ...realOrder.entries[0],
      spans: { advance: 0, publish: 1, commit: 2, structuralSync: 3, poseSync: 4, bounds: 5, edges: 6, helpers: 7, rig: 8, request: 9, drawStart: 10, drawReturn: 16 } }] }
    expect(validateDiagnosticTrace(good)).toBe(good)
    expect(summarizeDiagnosticTrace(good).durations.drawSubmit).toMatchObject({ n: 1, medianMs: 6, invalidCount: 0, missingCount: 0 })
    expect(summary.reactSelfAvailability).toBe('absent-in-production')
    // Invalid windows / fabricated react time / unbounded ring are rejected.
    expect(() => validateDiagnosticTrace({ ...trace, entries: [
      { sequence: 1, completed: true, unrelated: false, spans: { publish: 10, commit: 5 } }] })).toThrow()
    expect(() => validateDiagnosticTrace({ ...trace, entries: [
      { sequence: 1, completed: true, unrelated: false, spans: { reactSelf: 1 } }] })).toThrow()
    expect(() => validateDiagnosticTrace({ ...trace, capacity: 1 })).toThrow()
    expect(() => validateDiagnosticTrace({ ...trace, reactSelfAvailability: 'present' })).toThrow()
    // Live path never throws: strict rejection is validate-only.
    expect(() => validateDiagnosticTrace(null)).toThrow()
    expect(summarizeDiagnosticTrace(null)).toMatchObject({ enabled: false, entryCount: 0, dominantSpan: null })
  })
  it('F1 bounds diagnostics overhead and records build identity', () => {
    expect(diagnosticsOverhead(
      { completedCount: 100, medianMs: 10 }, { completedCount: 99, medianMs: 10.1 },
    )).toMatchObject({ baselineCompleted: 100, instrumentedCompleted: 99, withinNoise: true })
    expect(diagnosticsOverhead(
      { completedCount: 100, medianMs: 10 }, { completedCount: 40, medianMs: 20 },
    ).withinNoise).toBe(false)
    expect(() => diagnosticsOverhead(
      { completedCount: 0, medianMs: 10 }, { completedCount: 1, medianMs: 10 })).toThrow()
    const traceLike = { enabled: true, counters: { publishCount: 1, completedCount: 1 } }
    const identity = buildIdentity({
      dirtyChanges: '3 files', host: 'web', userAgent: 'UA',
      viewport: { width: 840, height: 558 }, dpr: 2, display: 'solid',
      selection: '305', overlays: 'grid', timeline: '0..96', fixture: 'runway-synthetic-305',
    })
    expect(identity).toMatchObject({ host: 'web', dpr: 2, fixture: 'runway-synthetic-305' })
    expect(() => buildIdentity({ host: 'web', dpr: 0 })).toThrow()
    expect(identity.selectionPartCount).toBe('305')
    const overhead = diagnosticSnapshotOverhead(
      { enabled: false, entries: [], counters: { disabledMarkCount: 7 } },
      { enabled: true, counters: { publishCount: 10, completedCount: 9 } },
    )
    expect(overhead).toMatchObject({ offPathMarksAttempted: 7, offPathEntriesStored: 0, onPathCompletedCount: 9 })
    expect(() => diagnosticSnapshotOverhead({ enabled: true, entries: [], counters: {} }, traceLike)).toThrow()
  })
})
