import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { decodeProjectArchive, encodeProjectArchive } from '../../../src/storage/projectArchive.ts'
import { runwayFixture } from './fixture.mjs'
import { compareReports, distribution, playbackSample } from './metrics.mjs'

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
    expect(report.metrics['paint.apply'].n).toBe(20)
    expect(report.metrics['review.post'].n).toBe(7)
    expect(report.metrics['review.roundTrip'].n).toBe(7)
    expect(compareReports(report, report).regressions).toEqual([])
  }, 65000)
  it('retains the dense workload through the editor archive path', () => {
    const doc = decodeProjectArchive(encodeProjectArchive(runwayFixture()))
    expect(doc.parts).toHaveLength(305)
    expect(doc.groups).toHaveLength(27)
    expect(doc.clips[0].tracks.flatMap(t => t.keys)).toHaveLength(2326)
    expect(doc.clips[0].cameraTracks[0].keys).toHaveLength(1)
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
})
