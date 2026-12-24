/**
 * S4 performance + leak measurements (opt-in, env-gated).
 *
 * Run: `S4_PERF=1 npx vitest run src/viewport/skinnedEvaluation.perf.test.ts`
 * Quick: `S4_PERF=1 S4_PERF_QUICK=1 npx vitest run ...` (short windows).
 *
 * Default (no env): skipped, so the normal suite stays fast. Results are
 * printed as `S4_PERF_JSON {...}` lines; the recorded run + host/build
 * facts live in
 * docs/planning/2026-12-23-game-assets/research/s4-skin-evaluation-measurements.md
 *
 * Methodology: synthetic joint-chain rigs (8/32/64 joints) × strip meshes
 * (1k/10k/30k vertices), every vertex blended between adjacent joints.
 * Each sample scrubs `DocumentScene.applyPose` with a distinct pose
 * (all joints rotate), so every apply pays palette + frame evaluation.
 * Percentiles are per-apply wall-clock ms in Node (no rendering/GPU;
 * CPU evaluation only — GPU remains deferred, see report).
 */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup, createPart, createProject,
  type PartRecord, type ProjectDocument,
} from '../editor/document'
import { applySkeletalConversion, planSkeletalConversion } from '../editor/skeletalRig'
import { applySkinBindPlan, planSkinBind } from '../editor/partSkin'
import type { SkinVertexWeightRowInput } from '../editor/skinDeformation'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { DocumentScene } from './sceneObjects'
import { ModelEdgeOverlay } from './modelEdgeOverlay'

const ENABLED = process.env.S4_PERF === '1'
const QUICK = process.env.S4_PERF_QUICK === '1'

interface PerfDoc {
  readonly doc: ProjectDocument
  readonly jointGroupIds: readonly string[]
  readonly restPositions: readonly { x: number; y: number; z: number }[]
}

function perfDocument(joints: number, vertices: number, skinned: boolean, influences = 2): PerfDoc {
  const groups = []
  for (let i = 0; i < joints; i += 1) {
    const g = createGroup({
      id: `g-j${i}`, name: `Joint ${i}`,
      parentGroupId: i === 0 ? null : `g-j${i - 1}`,
    })
    g.position = i === 0 ? { x: 0, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }
    g.pivot = { x: 0, y: 0, z: 0 }
    groups.push(g)
  }
  const cols = 8
  const rows = Math.max(2, Math.ceil(vertices / cols))
  const verts: PartRecord['mesh']['vertices'] = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      verts.push({
        id: `v${r}-${c}`,
        position: {
          x: (c - 3.5) * 0.12,
          y: (r / (rows - 1)) * (joints - 1),
          z: 0.04 * Math.sin(c * 1.3),
        },
      })
    }
  }
  const faces: PartRecord['mesh']['faces'] = []
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const a = `v${r}-${c}`, b = `v${r}-${c + 1}`, d = `v${r + 1}-${c}`, e = `v${r + 1}-${c + 1}`
      faces.push({
        id: `f${r}-${c}`, vertexIds: [a, b, e, d],
        baseColor: [190, 160, 140, 255], textureId: null, slot: null, uvs: null,
      })
    }
  }
  // Parent under the root joint (identity at origin, so the bind rest is
  // unchanged) so the rigid path also pays real pose-chain work.
  const part = createPart({
    id: 'part-perf', name: 'Perf strip', parentGroupId: 'g-j0',
    mesh: { vertices: verts, faces },
  })
  let doc = createProject({ groups, parts: [part] })
  doc = {
    ...doc,
    sharedRig: applySkeletalConversion(doc, planSkeletalConversion(doc, { rootGroupId: 'g-j0' })).sharedRig,
  }
  if (skinned) {
    const bindingByGroup = new Map(doc.sharedRig!.controls.map((c) => [c.groupId, c.bindingName] as const))
    const weightRows: SkinVertexWeightRowInput[] = verts.map((v) => {
      const t = Math.min(joints - 1, Math.max(0, v.position.y))
      if (influences === 1) {
        const j = Math.min(joints - 1, Math.round(t))
        return { vertexId: v.id, influences: [{ bindingName: bindingByGroup.get(`g-j${j}`)!, weight: 1 }] }
      }
      const j0 = Math.min(joints - 2, Math.floor(t))
      const frac = t - j0
      const b0 = bindingByGroup.get(`g-j${j0}`)!
      if (influences === 4) {
        // Tent weights over j0-1..j0+2 (clamped), normalised.
        const idx = [j0 - 1, j0, j0 + 1, j0 + 2]
        const raw = idx.map((j) => Math.max(0, 1 - Math.abs(t - j)))
        const sum = raw.reduce((a, b) => a + b, 0) || 1
        const merged = new Map<string, number>()
        idx.forEach((j, i) => {
          const name = bindingByGroup.get(`g-j${Math.min(joints - 1, Math.max(0, j))}`)!
          merged.set(name, (merged.get(name) ?? 0) + raw[i]! / sum)
        })
        return {
          vertexId: v.id,
          influences: [...merged].filter(([, w]) => w > 0).map(([bindingName, weight]) => ({ bindingName, weight })),
        }
      }
      if (frac < 1e-9 || j0 >= joints - 1) {
        return { vertexId: v.id, influences: [{ bindingName: b0, weight: 1 }] }
      }
      if (frac > 1 - 1e-9) {
        return { vertexId: v.id, influences: [{ bindingName: bindingByGroup.get(`g-j${j0 + 1}`)!, weight: 1 }] }
      }
      const b1 = bindingByGroup.get(`g-j${j0 + 1}`)!
      return {
        vertexId: v.id,
        influences: [
          { bindingName: b0, weight: 1 - frac },
          { bindingName: b1, weight: frac },
        ],
      }
    })
    const plan = planSkinBind(doc, 'part-perf', weightRows)
    if (!plan.ok) throw new Error(`perf bind failed: ${plan.errors.join('; ')}`)
    doc = applySkinBindPlan(doc, plan)
  }
  return {
    doc,
    jointGroupIds: groups.map((g) => g.id),
    restPositions: groups.map((g) => ({ ...g.position })),
  }
}

function overridesFor(perf: PerfDoc, s: number): PoseOverrideMap {
  const map = new Map<string, { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } }>()
  perf.jointGroupIds.forEach((id, i) => {
    const angle = 0.18 * Math.sin(s * Math.PI * 2 + i * 0.35)
    map.set(id, {
      position: { ...perf.restPositions[i]! },
      rotation: { x: 0, y: 0, z: Math.sin(angle / 2), w: Math.cos(angle / 2) },
    })
  })
  return map
}

function percentiles(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p * sorted.length) / 100))] ?? 0
  const mean = samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length)
  return {
    count: samples.length,
    p50Ms: Number(at(50).toFixed(3)),
    p95Ms: Number(at(95).toFixed(3)),
    p99Ms: Number(at(99).toFixed(3)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    meanMs: Number(mean.toFixed(3)),
    over33ms: samples.filter((v) => v > 33.333).length,
  }
}

function heapMb(): number {
  const h = (process as { memoryUsage?: () => { heapUsed: number } }).memoryUsage?.().heapUsed
  return h === undefined ? -1 : h / (1024 * 1024)
}

function logPerf(payload: Record<string, unknown>): void {
  process.stdout.write(`S4_PERF_JSON ${JSON.stringify(payload)}\n`)
}

describe.skipIf(!ENABLED)('S4 skin evaluation performance (recorded)', () => {
  it('matrix 8/32/64 joints x 1k/10k/30k vertices: per-apply percentiles + palette counts', () => {
    const frames = QUICK ? 20 : 60
    for (const joints of [8, 32, 64]) {
      for (const vertexTarget of [1000, 10000, 30000]) {
        const perf = perfDocument(joints, vertexTarget, true)
        const scene = new DocumentScene({ instanceBatching: false })
        scene.sync(perf.doc, overridesFor(perf, 0))
        const before = scene.skinEvaluationReport()
        const samples: number[] = []
        for (let k = 1; k <= frames; k += 1) {
          const t0 = performance.now()
          scene.applyPose(perf.doc, overridesFor(perf, k / frames))
          samples.push(performance.now() - t0)
        }
        const after = scene.skinEvaluationReport()
        const stats = percentiles(samples)
        logPerf({
          kind: 'matrix', joints, vertices: perf.doc.parts[0]!.mesh.vertices.length,
          frames, ...stats,
          paletteDelta: after.paletteComputations - before.paletteComputations,
          cacheEntries: after.entries, hits: after.hits - before.hits,
          misses: after.misses - before.misses, heapMb: Number(heapMb().toFixed(2)),
        })
        expect(stats.count).toBe(frames)
        expect(after.paletteComputations - before.paletteComputations).toBeLessThanOrEqual(frames)
        expect(after.entries).toBeLessThanOrEqual(64)
        scene.dispose()
      }
    }
  }, 900000)

  it('rigid comparison + long windows (5s warmup, 3x20s) + pick cost at 32 joints x 10k', () => {
    const perf = perfDocument(32, 10000, true)
    const rigidPerf = perfDocument(32, 10000, false)
    const scene = new DocumentScene({ instanceBatching: false })
    scene.sync(perf.doc, overridesFor(perf, 0))

    // Rigid/static path: same mesh, no skin, same pose stream, time-boxed.
    const rigidScene = new DocumentScene({ instanceBatching: false })
    rigidScene.sync(rigidPerf.doc, overridesFor(rigidPerf, 0))
    const rigidSamples: number[] = []
    const rigidDeadline = performance.now() + (QUICK ? 1000 : 5000)
    let rk = 0
    while (performance.now() < rigidDeadline) {
      rk += 1
      const t0 = performance.now()
      rigidScene.applyPose(rigidPerf.doc, overridesFor(rigidPerf, rk * 0.01))
      rigidSamples.push(performance.now() - t0)
    }
    logPerf({ kind: 'rigid-timeboxed', joints: 32, vertices: 10000, windowMs: QUICK ? 1000 : 5000, ...percentiles(rigidSamples) })
    rigidScene.dispose()

    const warmupMs = QUICK ? 500 : 5000
    const windowMs = QUICK ? 2000 : 20000
    let k = 0
    const scrubOnce = (samples: number[]): void => {
      k += 1
      const t0 = performance.now()
      scene.applyPose(perf.doc, overridesFor(perf, k * 0.013))
      samples.push(performance.now() - t0)
    }
    const warmup: number[] = []
    const warmupEnd = performance.now() + warmupMs
    while (performance.now() < warmupEnd) scrubOnce(warmup)
    logPerf({ kind: 'warmup', windowMs: warmupMs, ...percentiles(warmup), heapMb: Number(heapMb().toFixed(2)) })

    for (let w = 0; w < 3; w += 1) {
      const samples: number[] = []
      const heapBefore = heapMb()
      const end = performance.now() + windowMs
      while (performance.now() < end) scrubOnce(samples)
      logPerf({
        kind: 'window', window: w, windowMs, ...percentiles(samples),
        heapDeltaMb: Number((heapMb() - heapBefore).toFixed(2)),
        heapMb: Number(heapMb().toFixed(2)),
        cacheEntries: scene.skinEvaluationReport().entries,
      })
      expect(samples.length).toBeGreaterThan(10)
    }

    // Pick cost at the bent sample: raycast + scene.readHit.
    const frame = scene.getEvaluatedSkinFrame('part-perf')!
    const mid = frame.sourceWorld.get('v10-3')!
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(mid.x, mid.y, -50), new THREE.Vector3(0, 0, 1),
    )
    scene.root.updateMatrixWorld(true)
    const pickSamples: number[] = []
    for (let i = 0; i < (QUICK ? 20 : 100); i += 1) {
      const t0 = performance.now()
      const hits = raycaster.intersectObjects(scene.root.children, false)
      if (hits.length > 0) scene.readHit(hits[0]!)
      pickSamples.push(performance.now() - t0)
    }
    logPerf({ kind: 'pick', joints: 32, vertices: 10000, ...percentiles(pickSamples) })
    scene.dispose()
  }, 900000)

  it('influence variants 1/2/4 (8 joints x ~1k vertices): cost + emitted corner counts', () => {
    const frames = QUICK ? 10 : 20
    for (const influences of [1, 2, 4]) {
      const perf = perfDocument(8, 1000, true, influences)
      const scene = new DocumentScene({ instanceBatching: false })
      scene.sync(perf.doc, overridesFor(perf, 0))
      const before = scene.skinEvaluationReport()
      const samples: number[] = []
      for (let k = 1; k <= frames; k += 1) {
        const t0 = performance.now()
        scene.applyPose(perf.doc, overridesFor(perf, k / frames))
        samples.push(performance.now() - t0)
      }
      const after = scene.skinEvaluationReport()
      const frame = scene.getEvaluatedSkinFrame('part-perf')!
      const partObject = scene.getPartObject('part-perf')!
      logPerf({
        kind: 'influences', joints: 8, vertices: perf.doc.parts[0]!.mesh.vertices.length,
        influences, frames, ...percentiles(samples),
        paletteDelta: after.paletteComputations - before.paletteComputations,
        emittedCorners: frame.positionsLocal.length / 3,
        emittedTriangles: partObject.derived.triangles.length,
        sourceVertices: frame.sourceWorld.size,
        faces: perf.doc.parts[0]!.mesh.faces.length,
      })
      expect(frame.positionsLocal.length / 3).toBe(partObject.derived.triangles.length * 3)
      scene.dispose()
    }
  }, 300000)

  it('leak: 50 swap/scrub/dispose cycles, no monotonic cache/geometry growth', () => {
    const a = perfDocument(8, 1000, true)
    const b = perfDocument(8, 1000, true)
    const entryHistory: number[] = []
    const liveHistory: Array<{ geometries: number; materials: number; skeletons: number }> = []
    const countLive = (roots: readonly THREE.Object3D[]) => {
      const geometries = new Set<object>()
      const materials = new Set<object>()
      let skeletons = 0
      for (const root of roots) {
        root.traverse((o) => {
          const geo = (o as { geometry?: object }).geometry
          if (geo !== undefined) geometries.add(geo)
          const mat = (o as { material?: object | object[] }).material
          if (Array.isArray(mat)) mat.forEach((m) => materials.add(m))
          else if (mat !== undefined) materials.add(mat)
          const skel = (o as { skeleton?: object | null }).skeleton
          if (skel != null) skeletons += 1
        })
      }
      return { geometries: geometries.size, materials: materials.size, skeletons }
    }
    let geometryIdentity: unknown = null
    let bufferIdentity: unknown = null
    for (let i = 0; i < 50; i += 1) {
      const perf = i % 2 === 0 ? a : b
      const scene = new DocumentScene({ instanceBatching: false })
      scene.sync(perf.doc, overridesFor(perf, i * 0.07))
      const overlay = new ModelEdgeOverlay({ skinProvider: scene.skinEvaluationProvider })
      overlay.sync(perf.doc, { poseOverrides: overridesFor(perf, i * 0.11) })
      overlay.sync(perf.doc, { poseOverrides: overridesFor(perf, i * 0.13 + 0.5) })
      expect(overlay.entryCount).toBe(1)
      let lineGeometry: unknown
      let lineBuffer: unknown
      overlay.root.traverse((o) => {
        const geo = (o as { geometry?: THREE.BufferGeometry }).geometry
        if (geo !== undefined && lineGeometry === undefined) {
          lineGeometry = geo
          lineBuffer = (geo.getAttribute('instanceStart') as THREE.InterleavedBufferAttribute | undefined)?.data.array
        }
      })
      if (geometryIdentity === null) {
        geometryIdentity = lineGeometry
        bufferIdentity = lineBuffer
      }
      const entries = scene.skinEvaluationReport().entries
      expect(entries).toBeLessThanOrEqual(64)
      entryHistory.push(entries)
      const liveBeforeDispose = countLive([scene.root, overlay.root])
      liveHistory.push(liveBeforeDispose)
      overlay.dispose()
      expect(overlay.entryCount).toBe(0)
      const liveOverlayAfterDispose = countLive([overlay.root])
      expect(liveOverlayAfterDispose.geometries).toBe(0)
      expect(liveOverlayAfterDispose.materials).toBe(0)
      scene.dispose()
      expect(scene.skinEvaluationReport().entries).toBe(0)
      const liveSceneAfterDispose = countLive([scene.root])
      expect(liveSceneAfterDispose.geometries).toBe(0)
    }
    const maxLive = (k: 'geometries' | 'materials' | 'skeletons') =>
      Math.max(...liveHistory.map((h) => h[k]))
    logPerf({
      kind: 'leak', cycles: 50,
      maxCacheEntries: Math.max(...entryHistory),
      firstCycleEntries: entryHistory[0], lastCycleEntries: entryHistory[entryHistory.length - 1],
      liveGeometriesFirst: liveHistory[0]!.geometries, liveGeometriesLast: liveHistory[liveHistory.length - 1]!.geometries,
      liveGeometriesMax: maxLive('geometries'),
      liveMaterialsFirst: liveHistory[0]!.materials, liveMaterialsLast: liveHistory[liveHistory.length - 1]!.materials,
      liveMaterialsMax: maxLive('materials'),
      liveSkeletonsMax: maxLive('skeletons'),
      heapMb: Number(heapMb().toFixed(2)),
    })
    // Live reachable resources per fresh cycle are stable (no accumulation
    // across cycles): last cycle must not exceed the first cycle's footprint.
    expect(liveHistory[liveHistory.length - 1]!.geometries).toBeLessThanOrEqual(liveHistory[0]!.geometries)
    expect(liveHistory[liveHistory.length - 1]!.materials).toBeLessThanOrEqual(liveHistory[0]!.materials)
    expect(Math.max(...entryHistory)).toBeLessThanOrEqual(64)
    expect(geometryIdentity).not.toBeNull()
    expect(bufferIdentity).not.toBeNull()
  }, 900000)
})
