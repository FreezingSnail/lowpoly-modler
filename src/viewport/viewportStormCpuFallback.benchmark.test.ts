import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { DocumentScene } from './sceneObjects'
import { createViewportStormFixture } from './viewportStormBenchmark'

const enabled = process.env.LOWPOLY_STORM_CPU === '1'
const WARMUP = 30
const SAMPLES = 300
const VARIANTS = [
  { name: 'static-baseline', workload: 'static' as const },
  { name: 'normal-playback', workload: 'normal-playback' as const },
  { name: 'waves-only', workload: 'many-moving-parts' as const, lanes: ['wave'] as const },
  { name: 'particles-only', workload: 'many-moving-parts' as const, lanes: ['particle'] as const },
  { name: 'sails-only', workload: 'many-moving-parts' as const, lanes: ['sail'] as const },
  { name: 'all-lanes', workload: 'many-moving-parts' as const },
  { name: 'high-key-count', workload: 'high-key-count' as const },
]
const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null

describe.skipIf(!enabled)('generated viewport storm CPU fallback benchmark', () => {
  it('records comparable update costs and explicit unavailable renderer metrics', () => {
    const results = VARIANTS.map((variant) => {
      const fixture = createViewportStormFixture({ workload: variant.workload, enabledLanes: variant.lanes })
      const model = new DocumentScene({ instanceBatching: true })
      model.sync(fixture.document)
      const tracks = fixture.clip ? resolveClipTracks(fixture.document, fixture.clip) : []
      const timings: number[] = []
      for (let index = 0; index < WARMUP + SAMPLES; index += 1) {
        const frame = fixture.clip ? (index % fixture.clip.endFrame) : 0
        const pose = sampleClipPose(tracks, frame)
        const start = performance.now()
        model.applyPose(fixture.document, pose)
        const elapsed = performance.now() - start
        if (index >= WARMUP) timings.push(elapsed)
      }
      model.dispose()
      const sorted = [...timings].sort((a, b) => a - b)
      return {
        name: variant.name, parts: fixture.document.parts.length,
        tracks: fixture.clip?.tracks.length ?? 0,
        keys: fixture.clip?.tracks.reduce((sum, track) => sum + track.keys.length, 0) ?? 0,
        poseUpdateMs: {
          median: percentile(sorted, 0.5), p95: percentile(sorted, 0.95),
          max: sorted.at(-1) ?? null,
          mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
        },
      }
    })
    const report = {
      kind: 'viewport-storm-cpu-fallback', version: 1,
      host: { platform: process.platform, arch: process.arch, node: process.version },
      workload: { warmupFrames: WARMUP, measuredUpdates: SAMPLES, source: 'generated deterministic project fixture' },
      variants: results,
      rendererMetrics: { status: 'unavailable', reason: 'CPU-only fixture. Browser attempts are recorded separately by desktop:test:viewport-storm.' },
      instrumentationOverhead: { status: 'unavailable', reason: 'no paired uninstrumented browser pass' },
      interpretation: 'CPU DocumentScene pose-update costs only; not render cadence, draw submissions, GPU time or monitor presentation.',
      reproduction: 'LOWPOLY_STORM_CPU=1 npx vitest run src/viewport/viewportStormCpuFallback.benchmark.test.ts',
    }
    const outputDirectory = path.resolve('evidence/lowpoly-modler-f9o3.5')
    mkdirSync(outputDirectory, { recursive: true })
    writeFileSync(path.join(outputDirectory, 'viewport-storm-cpu-fallback.json'), `${JSON.stringify(report, null, 2)}\n`)
    expect(results).toHaveLength(7)
    expect(results.every((result) => result.poseUpdateMs.median !== null)).toBe(true)
  }, 30000)
})
