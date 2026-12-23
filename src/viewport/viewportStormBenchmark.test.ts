import { describe, expect, it } from 'vitest'
import { createViewportStormFixture, createStormBenchmarkReport } from './viewportStormBenchmark'

describe('viewport storm benchmark fixtures and report', () => {
  it('builds deterministic static, normal, dense and high-key workloads with lane toggles', () => {
    const first = createViewportStormFixture({ workload: 'normal-playback', enabledLanes: ['wave'] })
    const second = createViewportStormFixture({ workload: 'normal-playback', enabledLanes: ['wave'] })
    expect(first).toEqual(second)
    const keys = first.clip!.tracks[0].keys
    expect(keys[0].position).toEqual(keys.at(-1)?.position)
    expect(keys[1].position.y).not.toBeCloseTo(keys[0].position.y)
    expect(keys[1].position.x).toBe(first.document.parts[0].position.x)
    expect(first.document.parts).toHaveLength(18)
    expect(first.clip?.tracks.map((track) => track.nodeId)).toEqual(['wave-000'])
    expect(createViewportStormFixture({ workload: 'static' }).clip).toBeNull()
    expect(createViewportStormFixture({ workload: 'many-moving-parts' }).document.parts).toHaveLength(144)
    expect(createViewportStormFixture({ workload: 'high-key-count' }).clip?.tracks[0]?.keys).toHaveLength(240)
    expect(createViewportStormFixture({ workload: 'normal-playback', enabledLanes: [] }).clip?.tracks).toHaveLength(0)
  })

  it('reports exact cadence summaries and explicitly labels incomplete host data', () => {
    const incomplete = createStormBenchmarkReport({ workload: 'static', warmupFrames: 30, requestedDurationMs: 2000 })
    expect(incomplete).toMatchObject({
      status: 'incomplete', host: { label: null, renderer: null, software: null },
      metrics: { completedFrameHz: null, instrumentationOverheadMs: null },
    })
    expect(incomplete.unavailable).toEqual(expect.arrayContaining(['host label', 'renderer identity', 'instrumentation overhead']))
    const measured = createStormBenchmarkReport({
      workload: 'normal-playback', warmupFrames: 30, requestedDurationMs: 2000,
      samples: [16, 17, 100, 16].map((intervalMs) => ({ intervalMs, calls: 5, triangles: 20 })),
      hostLabel: 'CI SwiftShader', renderer: 'WebGL', software: true, instrumentationOverheadMs: 0.2,
    })
    expect(measured).toMatchObject({
      status: 'complete', metrics: {
        medianIntervalMs: 16, p95IntervalMs: 100, maxIntervalMs: 100,
        completedFrameHz: 1000 / 37.25, meanCalls: 5, meanTriangles: 20,
      },
    })
    expect(JSON.stringify(measured)).not.toContain('GPU time')
  })
})
