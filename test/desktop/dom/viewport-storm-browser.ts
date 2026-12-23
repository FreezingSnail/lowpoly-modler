import * as THREE from 'three'
import { resolveClipTracks, sampleClipPose } from '../../../src/editor/animationPose'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import { createViewportStormFixture, type StormLane, type StormWorkload } from '../../../src/viewport/viewportStormBenchmark'

declare global { interface Window { __stormReport?: unknown } }

const WARMUP = 30
const DURATION_MS = 1200
const cases: Array<{ name: string; workload: StormWorkload; lanes?: StormLane[] }> = [
  { name: 'static-baseline', workload: 'static' },
  { name: 'normal-playback', workload: 'normal-playback' },
  { name: 'waves-only', workload: 'many-moving-parts', lanes: ['wave'] },
  { name: 'particles-only', workload: 'many-moving-parts', lanes: ['particle'] },
  { name: 'sails-only', workload: 'many-moving-parts', lanes: ['sail'] },
  { name: 'all-lanes', workload: 'many-moving-parts' },
  { name: 'high-key-count', workload: 'high-key-count' },
]

function waitFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve))
}

async function runCase(test: typeof cases[number]) {
  const fixture = createViewportStormFixture({ workload: test.workload, enabledLanes: test.lanes })
  const sceneModel = new DocumentScene({ instanceBatching: true })
  sceneModel.sync(fixture.document)
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x18222e)
  scene.add(sceneModel.root)
  scene.add(new THREE.HemisphereLight(0xffffff, 0x435065, 2))
  const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 1000)
  camera.position.set(16, 12, 20)
  camera.lookAt(0, 0, 0)
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'low-power' })
  renderer.setSize(innerWidth, innerHeight)
  renderer.setPixelRatio(1)
  renderer.info.autoReset = true
  document.body.replaceChildren(renderer.domElement)
  const resolved = fixture.clip ? resolveClipTracks(fixture.document, fixture.clip) : []
  let frameIndex = 0
  let renderCount = 0
  let previous = 0
  const intervals: number[] = []
  const calls: number[] = []
  const triangles: number[] = []
  const cpuFrameWork: number[] = []
  let started = 0
  while (true) {
    await waitFrame()
    const recorderStart = performance.now()
    renderCount += 1
    if (fixture.clip) {
      frameIndex = (frameIndex + 1) % fixture.clip.endFrame
      sceneModel.applyPose(fixture.document, sampleClipPose(resolved, frameIndex))
    }
    renderer.render(scene, camera)
    const recorderEnd = performance.now()
    if (renderCount === WARMUP) started = recorderEnd
    if (renderCount > WARMUP) {
      if (previous > 0) intervals.push(recorderEnd - previous)
      calls.push(renderer.info.render.calls)
      triangles.push(renderer.info.render.triangles)
      cpuFrameWork.push(recorderEnd - recorderStart)
    }
    previous = recorderEnd
    if (renderCount > WARMUP && recorderEnd - started >= DURATION_MS && intervals.length >= 3) break
  }
  const elapsed = intervals.reduce((sum, value) => sum + value, 0)
  const sorted = [...intervals].sort((a, b) => a - b)
  const rank = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null
  const avg = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  const report = {
    name: test.name,
    workload: test.workload,
    enabledLanes: test.lanes ?? ['wave', 'particle', 'sail'],
    sampleCount: intervals.length,
    completedFrameHz: intervals.length && elapsed ? 1000 * intervals.length / elapsed : null,
    medianIntervalMs: rank(0.5), p95IntervalMs: rank(0.95), maxIntervalMs: sorted.at(-1) ?? null,
    meanCalls: avg(calls), meanTriangles: avg(triangles), meanCpuFrameWorkMs: avg(cpuFrameWork),
    instrumentationOverheadMs: null,
    sceneCounts: { parts: fixture.document.parts.length, tracks: fixture.clip?.tracks.length ?? 0,
      keys: fixture.clip?.tracks.reduce((sum, track) => sum + track.keys.length, 0) ?? 0 },
  }
  renderer.dispose()
  sceneModel.dispose()
  return report
}

async function main() {
  const results = []
  for (const test of cases) results.push(await runCase(test))
  window.__stormReport = {
    kind: 'viewport-storm-host-run', version: 1,
    host: {
      label: 'headless Chromium with SwiftShader', renderer: 'Three.js WebGLRenderer', software: true,
      userAgent: navigator.userAgent, viewport: `${innerWidth}x${innerHeight}@1`,
    },
    settings: { warmupFrames: WARMUP, measuredDurationMs: DURATION_MS, phaseOrder: cases.map((test) => test.name) },
    metricsScope: 'completed requestAnimationFrame + renderer.render submissions; CPU/SwiftShader host only; no GPU timer and no presentation claim',
    results,
  }
  document.body.innerHTML = `<pre>${JSON.stringify(window.__stormReport, null, 2)}</pre>`
}
void main()
