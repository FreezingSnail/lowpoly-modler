import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimationClip } from '../editor/animationTypes'

export type StormLane = 'wave' | 'particle' | 'sail'
export type StormWorkload = 'static' | 'normal-playback' | 'many-moving-parts' | 'high-key-count'

export interface StormFixtureOptions {
  workload: StormWorkload
  enabledLanes?: readonly StormLane[]
}

export interface StormBenchmarkSample {
  intervalMs: number
  calls: number
  triangles: number
}

export interface StormBenchmarkReport {
  kind: 'viewport-storm-benchmark'
  version: 1
  status: 'complete' | 'incomplete'
  provenance: { source: 'generated-fixture'; workload: StormWorkload; enabledLanes: StormLane[] }
  settings: { warmupFrames: number; requestedDurationMs: number; sampleCount: number }
  host: { label: string | null; renderer: string | null; software: boolean | null }
  metrics: {
    completedFrameHz: number | null
    medianIntervalMs: number | null
    p95IntervalMs: number | null
    maxIntervalMs: number | null
    meanCalls: number | null
    meanTriangles: number | null
    instrumentationOverheadMs: number | null
  }
  unavailable: string[]
  reproduction: string
}

const LANES: readonly StormLane[] = ['wave', 'particle', 'sail']
const identity = { x: 0, y: 0, z: 0, w: 1 } as const

/** Deterministic disposable scene. Lanes can be enabled one at a time. */
export function createViewportStormFixture(options: StormFixtureOptions): { document: ProjectDocument; clip: AnimationClip | null } {
  const enabled = new Set(options.enabledLanes ?? LANES)
  const groups = LANES.map((lane) => createGroup({ id: `storm-${lane}`, name: `${lane} lane` }))
  const partCounts: Record<StormLane, number> = options.workload === 'many-moving-parts'
    ? { wave: 64, particle: 48, sail: 32 }
    : { wave: 8, particle: 6, sail: 4 }
  const parts = LANES.flatMap((lane) => Array.from({ length: partCounts[lane] }, (_, index) =>
    createPart({
      id: `${lane}-${String(index).padStart(3, '0')}`,
      name: `${lane} ${index + 1}`,
      parentGroupId: `storm-${lane}`,
      transform: {
        position: { x: (index % 12) - 6, y: LANES.indexOf(lane) - 1, z: Math.floor(index / 12) - 4 },
        rotation: { ...identity }, scale: { x: 0.35, y: 0.35, z: 0.35 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: `${lane}-${index}` }),
    }),
  ))
  const document = createProject({ id: 'viewport-storm-generated', name: 'Generated viewport storm benchmark', groups, parts })
  if (options.workload === 'static') return { document, clip: null }
  const normal = options.workload === 'normal-playback'
  const keyCount = options.workload === 'high-key-count' ? 240 : 5
  const tracks = parts.flatMap((part, i) => {
    const lane = LANES.find(name => part.parentGroupId === 'storm-' + name)
    if (!lane || !enabled.has(lane) || (normal && !part.id.endsWith('-000'))) return []
    const phase = i * 0.37
    return [{
      nodeId: part.id,
      keys: Array.from({ length: keyCount }, (_, index) => {
        const frame = Math.round(index * 240 / (keyCount - 1))
        const y = part.position.y + Math.sin(phase + (frame % 240) * Math.PI / 120) * 0.25
        return { frame, position: { ...part.position, y }, rotation: { ...identity } }
      }),
    }]
  })
  return {
    document,
    clip: { id: 'storm-loop', name: options.workload, endFrame: 240, loop: true, tracks },
  }
}

/** Build a report without inferring GPU time; absent host values remain null. */
export function createStormBenchmarkReport(input: {
  workload: StormWorkload
  enabledLanes?: readonly StormLane[]
  warmupFrames: number
  requestedDurationMs: number
  samples?: readonly StormBenchmarkSample[]
  hostLabel?: string
  renderer?: string
  software?: boolean
  instrumentationOverheadMs?: number
}): StormBenchmarkReport {
  const samples = input.samples ?? []
  const sorted = samples.map((sample) => sample.intervalMs).filter(Number.isFinite).sort((a, b) => a - b)
  const percentile = (p: number): number | null => sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null
  const sum = (field: 'calls' | 'triangles'): number | null => samples.length
    ? samples.reduce((total, sample) => total + sample[field], 0) / samples.length
    : null
  const duration = sorted.reduce((total, interval) => total + interval, 0)
  const unavailable = [
    ...(samples.length < 3 ? ['completed-frame cadence requires at least three intervals'] : []),
    ...(input.hostLabel ? [] : ['host label']),
    ...(input.renderer ? [] : ['renderer identity']),
    ...(input.software === undefined ? ['software or hardware classification'] : []),
    ...(input.instrumentationOverheadMs === undefined ? ['instrumentation overhead'] : []),
  ]
  return {
    kind: 'viewport-storm-benchmark', version: 1,
    status: unavailable.length ? 'incomplete' : 'complete',
    provenance: { source: 'generated-fixture', workload: input.workload, enabledLanes: [...(input.enabledLanes ?? LANES)] },
    settings: { warmupFrames: input.warmupFrames, requestedDurationMs: input.requestedDurationMs, sampleCount: samples.length },
    host: { label: input.hostLabel ?? null, renderer: input.renderer ?? null, software: input.software ?? null },
    metrics: {
      completedFrameHz: sorted.length >= 3 && duration > 0 ? 1000 * sorted.length / duration : null,
      medianIntervalMs: percentile(0.5), p95IntervalMs: percentile(0.95),
      maxIntervalMs: sorted.at(-1) ?? null, meanCalls: sum('calls'), meanTriangles: sum('triangles'),
      instrumentationOverheadMs: input.instrumentationOverheadMs ?? null,
    },
    unavailable,
    reproduction: 'npx vitest run src/viewport/viewportStormBenchmark.test.ts (fixture and report contract only; no host measurements)',
  }
}

export const STORM_LANES = LANES
