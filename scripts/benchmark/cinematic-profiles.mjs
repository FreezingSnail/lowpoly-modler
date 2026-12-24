/**
 * R11 cinematic art-profile performance gate harness (headless, CPU only).
 *
 * Run: node --import tsx scripts/benchmark/cinematic-profiles.mjs [--out <path>] [--samples N] [--warmup N]
 * (tsx import mirrors the runway/procedural benchmark pattern in this repo.)
 *
 * It measures, on THIS host, the CPU/headless costs that exist today:
 * profile planning (fresh first application against the legacy base
 * fixture — patch + next document + document validation, as a production
 * apply would pay; never the already-applied no-op re-plan), aggregated
 * resolved-pass diagnostics, and the pure CPU mirror evaluations
 * (ordered-fog rays, local-fog rays, seeded-particle pool, contact-AO
 * field) for synthetic dressed fixtures. Percentiles reuse the runway
 * harness distribution helper (nearest-rank median/p95).
 *
 * Everything GPU is recorded as explicitly unavailable with a reason —
 * this harness has no WebGL context, so shader compilation and GPU frame
 * time at 720p are NOT measured. The 16.7 ms @ 1280x720 figure from
 * rendering.md is carried as `target-not-claim`; CPU numbers are never
 * upgraded into a GPU frame-time claim. Host-parity gaps that gate this
 * bead (particle depth target 3.23, contact-AO GPU 3.26) are OPEN beads
 * and appear in the matrix as unavailable, with no silent passes.
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { parseArgs } from 'node:util'
import { createGroup, createPart, createProject } from '../../src/editor/document.ts'
import { createSphereMesh } from '../../src/editor/primitives.ts'
import {
  ART_PROFILES,
  planArtProfile,
  summarizeArtProfile,
} from '../../src/viewport/artProfiles.ts'
import {
  evaluateSeededParticlePool,
  resolveSeededParticlePlan,
} from '../../src/viewport/seededParticles.ts'
import {
  evaluateLocalFogRay,
  resolveLocalFogPlan,
} from '../../src/viewport/localFogVolumes.ts'
import { computeContactAOField, resolveContactAO } from '../../src/viewport/contactAO.ts'
import { evaluateOrderedFogRay, resolveOrderedFog } from '../../src/viewport/orderedFog.ts'
import { distribution } from './runway/metrics.mjs'

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    samples: { type: 'string', default: '25' },
    warmup: { type: 'string', default: '5' },
  },
})
const SAMPLES = Math.max(3, Math.floor(Number(values.samples)) || 25)
const WARMUP = Math.max(0, Math.floor(Number(values.warmup)) || 0)
const TARGET_MS_720P = 16.7

function dressedFixture(id, partCount, segments) {
  const groups = [createGroup({ id: `${id}-root`, name: 'Root' })]
  const parts = Array.from({ length: partCount }, (_, i) => {
    const partId = `${id}-p${i}`
    const part = createPart({
      id: partId,
      name: `Part ${i}`,
      parentGroupId: `${id}-root`,
      mesh: createSphereMesh({ idPrefix: partId, segments }),
    })
    part.position = { x: (i % 16) * 1.5, y: Math.floor(i / 16) * 1.5, z: (i % 5) * 0.7 }
    return part
  })
  return createProject({
    id,
    name: `${id} synthetic dressed fixture`,
    groups,
    parts,
    presentation: {
      background: [10, 10, 12],
      ambient: { color: [180, 180, 190], intensity: 0.35 },
      pointLights: [
        { id: 'bench-point', color: [255, 190, 110], position: { x: 2, y: 2, z: 2 }, intensity: 2, range: 12 },
      ],
    },
  })
}

function appliedDocument(base, profileId) {
  if (profileId === null) return base
  const plan = planArtProfile(base, profileId)
  assert.equal(plan.ok, true, `profile ${profileId} applies: ${plan.refusals.join('; ')}`)
  return plan.nextDocument
}

/** Worst-case dense presentation (not a shipped profile): every ceiling maxed. */
function denseMaxedDocument(base) {
  return {
    ...base,
    presentation: {
      ...base.presentation,
      cinematicTone: { bands: 16, strength: 0.8, exposure: 1.2, anchor: 'screen' },
      orderedFog: {
        density: 0.08, heightDensity: 0.05, clearDistance: 2, farDistance: 60,
        levels: 8, orderedStrength: 0.9, cellPx: 2, tint: [128, 128, 128],
        backgroundPolicy: 'clear',
      },
      localFogVolumes: {
        tier: 'marched', maxSamplesPerRay: 8, levels: 8, orderedStrength: 0.9,
        volumes: [
          { id: 'dense-bank-a', kind: 'box', center: { x: 0, y: 1, z: -2 }, halfExtents: { x: 5, y: 1, z: 4 }, density: 0.15, noiseAmount: 0.4 },
          { id: 'dense-bank-b', kind: 'sphere', center: { x: 4, y: 1.5, z: -5 }, radius: 3.5, density: 0.12, noiseAmount: 0.4 },
          { id: 'dense-shaft', kind: 'cone', apex: { x: 2, y: 4, z: 1 }, direction: { x: -0.1, y: -1, z: -0.1 }, outerAngleDegrees: 22, range: 7, density: 0.08, noiseAmount: 0.3 },
          { id: 'dense-bank-c', kind: 'sphere', center: { x: -4, y: 1, z: -3 }, radius: 3, density: 0.1, noiseAmount: 0.4 },
        ],
      },
      seededParticles: {
        maxLiveParticles: 1024, levels: 8, orderedStrength: 0.9,
        emitters: [
          { id: 'dense-dust', preset: 'dust', shape: 'sphere', radius: 5, position: { x: 0, y: 1.5, z: -2 }, spawnRate: 64, lifetimeSeconds: 8, peakAlpha: 0.35, softDistance: 0.4, seed: 9101 },
          { id: 'dense-exhaust', preset: 'exhaust', position: { x: 3, y: 2, z: 0 }, spawnRate: 128, lifetimeSeconds: 2, peakAlpha: 0.45, softDistance: 0.3, seed: 9102 },
          { id: 'dense-haze', preset: 'haze', position: { x: -2, y: 1.5, z: -3 }, spawnRate: 24, lifetimeSeconds: 6, peakAlpha: 0.22, softDistance: 0.7, seed: 9103 },
        ],
      },
      contactAO: {
        screenEnabled: true, contactEnabled: true, bakeEnabled: true,
        radiusMeters: 0.8, contactRadiusMeters: 0.3, directionCount: 16,
        stepsPerDirection: 8, resolutionScale: 0.5,
      },
      glow: true,
    },
  }
}

const RAYS = 64
const AO_GRID = { width: 96, height: 54 }
const POOL_TIME_SECONDS = 2.5

function contactAOGrid(width, height) {
  const depthMeters = new Float32Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Synthetic dressed depth: back wall with a nearer block and a thin rail.
      let depth = 14
      if (x > width * 0.35 && x < width * 0.6 && y > height * 0.3 && y < height * 0.75) depth = 6
      if (x === Math.floor(width * 0.7)) depth = 4
      depthMeters[y * width + x] = depth
    }
  }
  return { width, height, depthMeters }
}

function measure(name, fn) {
  for (let i = 0; i < WARMUP; i++) fn()
  if (typeof globalThis.gc === 'function') globalThis.gc()
  const heapBefore = process.memoryUsage().heapUsed
  const samplesMs = []
  const wallStart = performance.now()
  for (let i = 0; i < SAMPLES; i++) {
    const start = performance.now()
    fn()
    samplesMs.push(performance.now() - start)
  }
  const heapAfter = process.memoryUsage().heapUsed
  const totalMs = performance.now() - wallStart
  assert(samplesMs.length >= 3 && samplesMs.every((ms) => Number.isFinite(ms) && ms >= 0))
  return {
    name,
    ...distribution(samplesMs),
    wallMs: Math.round(totalMs * 1000) / 1000,
    // Approximate: heap delta over the sample loop / samples (GC-dependent,
    // clamped at 0; informational only, never a pass/fail gate).
    approxHeapDeltaBytesPerOp: Math.max(0, Math.round((heapAfter - heapBefore) / SAMPLES)),
    allocationNote:
      'approximate heapUsed delta per op over the sample loop; GC-dependent, not a measured allocation count',
  }
}

function workloadCases(fixtureLabel, document) {
  const diagnostics = summarizeArtProfile(document)
  const presentation = document.presentation ?? {}
  const cases = []

  cases.push({
    id: `${fixtureLabel}:resolve-diagnostics`,
    kind: 'cpu-headless-resolve',
    counts: { passes: diagnostics.passes.length, activeEffects: diagnostics.activeEffects.length },
    fallbacks: diagnostics.fallbacks,
    run: () => summarizeArtProfile(document),
  })

  const fog = resolveOrderedFog(presentation.orderedFog ?? null)
  if (fog !== null) {
    const rays = Array.from({ length: RAYS }, (_, i) => ({
      camera: { x: -6 + (i % 8) * 1.5, y: 1 + Math.floor(i / 8) * 0.4, z: 10 },
      direction: { x: 0.05 * ((i % 5) - 2), y: -0.02 * (i % 3), z: -1 },
      depth: 18,
    }))
    cases.push({
      id: `${fixtureLabel}:ordered-fog-rays`,
      kind: 'cpu-mirror-evaluation',
      counts: { rays: RAYS },
      fallbacks: [],
      run: () => rays.map((ray) => evaluateOrderedFogRay({ fog, ...ray })),
    })
  }

  const localFog = resolveLocalFogPlan(presentation.localFogVolumes ?? null)
  if (localFog.plan !== null) {
    const rays = Array.from({ length: RAYS }, (_, i) => ({
      camera: { x: -6 + (i % 8) * 1.5, y: 2, z: 10 },
      direction: { x: 0.08 * ((i % 5) - 2), y: -0.12, z: -1 },
      depth: 20,
    }))
    cases.push({
      id: `${fixtureLabel}:local-fog-rays`,
      kind: 'cpu-mirror-evaluation',
      counts: {
        rays: RAYS,
        volumes: localFog.plan.volumes.length,
        maxSamplesPerRay: localFog.plan.maxSamplesPerRay,
        tier: localFog.plan.tier,
      },
      fallbacks: localFog.report.dropped.map((drop) => ({
        effect: 'local-fog-volumes',
        reason: `volume "${drop.id}" dropped: ${drop.reason}`,
      })),
      run: () => rays.map((ray) => evaluateLocalFogRay({ plan: localFog.plan, timeSeconds: POOL_TIME_SECONDS, ...ray })),
    })
  }

  const particles = resolveSeededParticlePlan(presentation.seededParticles ?? null)
  if (particles.plan !== null) {
    let liveCount = -1
    let entryTruncated = -1
    cases.push({
      id: `${fixtureLabel}:seeded-particle-pool`,
      kind: 'cpu-mirror-evaluation',
      counts: {
        emitters: particles.plan.emitters.length,
        maxLiveParticles: particles.plan.maxLiveParticles,
        analyticMaxLiveTotal: particles.plan.emitters.reduce((sum, e) => sum + e.analyticMaxLive, 0),
        liveAllowanceTotal: particles.plan.emitters.reduce((sum, e) => sum + e.liveAllowance, 0),
      },
      fallbacks: [
        ...particles.report.dropped.map((drop) => ({
          effect: 'seeded-particles',
          reason: `emitter "${drop.id}" dropped: ${drop.reason}`,
        })),
        ...particles.report.diagnostics.map((reason) => ({ effect: 'seeded-particles', reason })),
      ],
      run: () => {
        const pool = evaluateSeededParticlePool({ plan: particles.plan, timeSeconds: POOL_TIME_SECONDS })
        liveCount = pool.liveCount
        entryTruncated = pool.truncatedCount
        return pool
      },
      finalize: (entry) => {
        entry.counts.liveCountAtSampleTime = liveCount
        entry.counts.truncatedCount = entryTruncated
      },
    })
  }

  const contact = resolveContactAO(presentation.contactAO ?? null)
  if (contact.plan !== null && contact.plan.resolved.screenEnabled) {
    const grid = contactAOGrid(AO_GRID.width, AO_GRID.height)
    const camera = { nearMeters: 0.1, farMeters: 100, projection: 'perspective', focalPixelsY: 420 }
    cases.push({
      id: `${fixtureLabel}:contact-ao-field`,
      kind: 'cpu-mirror-evaluation',
      counts: {
        gridWidth: AO_GRID.width,
        gridHeight: AO_GRID.height,
        tier: contact.plan.tier,
        directionCount: contact.plan.resolved.directionCount,
        stepsPerDirection: contact.plan.resolved.stepsPerDirection,
      },
      fallbacks: contact.report.diagnostics.map((reason) => ({ effect: 'contact-ao', reason })),
      run: () => computeContactAOField(grid, contact.plan.resolved, camera),
    })
  }

  return { diagnostics, cases }
}

function main() {
  const startedAt = new Date().toISOString()
  const fixtures = {
    'i0-dressed-synthetic': dressedFixture('i0-dressed-synthetic', 120, 8),
    'i0-dressed-dense-synthetic': dressedFixture('i0-dressed-dense-synthetic', 480, 16),
  }
  const entries = []
  const documents = []

  for (const [fixtureLabel, base] of Object.entries(fixtures)) {
    // Legacy control: no profile applied (byte-identical bypass path).
    documents.push({ fixture: fixtureLabel, profileId: null, document: base, base })
    for (const profile of ART_PROFILES) {
      documents.push({ fixture: fixtureLabel, profileId: profile.id, document: appliedDocument(base, profile.id), base })
    }
  }
  documents.push({
    fixture: 'i0-dressed-dense-synthetic',
    profileId: 'dense-maxed-synthetic (not a shipped profile)',
    document: denseMaxedDocument(fixtures['i0-dressed-dense-synthetic']),
  })

  for (const { fixture, profileId, document, base } of documents) {
    const label = `${fixture}:${profileId ?? 'legacy'}`
    if (!profileId?.startsWith('dense-maxed')) {
      // Fresh application: plan against the legacy BASE fixture (profile
      // not yet applied), so each sample pays the full planner cost
      // (patch + next document + before/after validation) a production
      // first apply would pay. planArtProfile is pure, so re-planning the
      // same base is a fresh apply every sample — never the no-op
      // re-plan path against the already-profiled document.
      entries.push({
        fixture,
        profileId,
        workload: 'plan-apply',
        kind: 'cpu-headless-resolve',
        ...measure(`${label}:plan-apply`, () => {
          if (profileId === null) return planArtProfile(base, null)
          const plan = planArtProfile(base, profileId)
          assert.equal(plan.ok, true, `fresh apply ${profileId}: ${plan.refusals.join('; ')}`)
          return plan
        }),
        counts: {
          parts: document.parts.length,
          inputState: profileId === null ? 'legacy-base (bypass)' : 'fresh legacy base, profile not yet applied',
        },
        fallbacks: [],
      })
    }

    const { diagnostics, cases } = workloadCases(label, document)
    for (const testCase of cases) {
      const entry = {
        fixture,
        profileId,
        workload: testCase.id.slice(label.length + 1),
        kind: testCase.kind,
        counts: testCase.counts,
        fallbacks: testCase.fallbacks,
        diagnostics: diagnostics.diagnostics,
        ...measure(testCase.id, testCase.run),
      }
      if (testCase.finalize) testCase.finalize(entry)
      entries.push(entry)
    }
  }

  const cpuModel = cpus()[0]?.model ?? 'unknown'
  const report = {
    schema: 'cinematic-profiles/1',
    bead: 'lowpoly-modler-5pss.3.11',
    measuredAt: startedAt,
    measurementKind: 'cpu-headless',
    measurementNote:
      'CPU resolve + CPU mirror evaluation in headless Node on this host. NOT GPU frame time; never convert to editor FPS or a 720p GPU claim.',
    target: {
      msPerFrameAt720p: TARGET_MS_720P,
      status: 'target-not-claim',
      note: '16.7 ms @ 1280x720 is a target until measured on a named GPU host (rendering.md). CPU p95 values below are recorded beside it for scale only.',
    },
    environment: {
      platform: platform(),
      osRelease: release(),
      arch: arch(),
      cpuModel,
      cpuCount: cpus().length,
      totalMemoryBytes: totalmem(),
      nodeVersion: process.version,
      samplesPerCase: SAMPLES,
      warmupPerCase: WARMUP,
    },
    fixtures: Object.fromEntries(
      Object.entries(fixtures).map(([id, doc]) => [
        id,
        {
          parts: doc.parts.length,
          faces: doc.parts.reduce((sum, part) => sum + part.mesh.faces.length, 0),
          synthetic: true,
        },
      ]),
    ),
    profiles: ART_PROFILES.map((profile) => ({
      id: profile.id,
      version: profile.version,
      requiredTier: profile.requiredTier,
    })),
    hostParity: [
      {
        capability: 'cpu-resolvers (tone/fog/local-fog/particles/contactAO summaries)',
        status: 'available',
        reason: 'pure libraries exercised headlessly by this harness',
      },
      {
        capability: 'cpu-mirror-evaluation (fog rays, local-fog rays, particle pool, contact-AO field)',
        status: 'available',
        reason: 'pure CPU references measured above; counts recorded per case',
      },
      {
        capability: 'gpu-shader-compile',
        status: 'unavailable',
        reason: 'headless Node harness has no WebGL context; GLSL mirrors are asserted by source tests only (R05-R10 evidence), never compiled here',
      },
      {
        capability: 'gpu-frame-time-720p',
        status: 'unavailable',
        reason: 'no GPU timing in this harness; 16.7 ms @ 1280x720 remains target-not-claim until measured on a named reference host',
      },
      {
        capability: 'particle-depth-target (half-res opaque depth FBO)',
        status: 'unavailable',
        reason: 'bead lowpoly-modler-5pss.3.23 is OPEN; host ships a CPU raycast centre-depth provider only, no GPU parity claim',
      },
      {
        capability: 'contact-ao-gpu (depth/normal targets + shader parity)',
        status: 'unavailable',
        reason: 'bead lowpoly-modler-5pss.3.26 is OPEN; host contact AO is CPU-field only, no GPU parity claim until it lands',
      },
    ],
    entries,
  }

  const json = JSON.stringify(report, null, 2)
  if (values.out) writeFileSync(values.out, `${json}\n`)
  process.stdout.write(`${json}\n`)
}

main()
