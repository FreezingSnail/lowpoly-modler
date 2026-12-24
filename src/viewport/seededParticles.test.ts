import { describe, expect, it } from 'vitest'
import {
  MAX_LIVE_SEEDED_PARTICLES,
  SEEDED_PARTICLE_BUDGET_EXCEEDED,
  SEEDED_PARTICLE_EMITTER_TRUNCATED,
  MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY,
  SEEDED_PARTICLE_EMPTY_DEPTH,
  SEEDED_PARTICLE_GLSL,
  SEEDED_PARTICLE_PRESETS,
  SEEDED_PARTICLE_SHADER_MARKER,
  cloneSeededParticlesConfig,
  createSeededParticlePropertyRegistry,
  evaluateSeededParticlePool,
  mergeSeededParticleOverlay,
  resolveSeededParticlePlan,
  seededEmitterSalt,
  seededParticleAlphaCurve,
  seededParticleAnalyticMaxLive,
  seededParticleBirthIndexRange,
  seededParticleCameraDistance,
  seededParticleCompositeOverPremultiplied,
  seededParticleDisplacement,
  seededParticleExportLossReport,
  seededParticleExportWarningLines,
  seededParticleId,
  seededParticleKey,
  seededParticleMinFootprintDepth,
  seededParticleNearFade,
  seededParticleOrderedAlpha,
  seededParticlePoolSummary,
  seededParticlePositionRelativeToCamera,
  seededParticleSizeAt,
  seededParticleSoftFade,
  seededParticleUint32,
  seededParticleUnit,
  seededParticleUnknownEmitterIds,
  seededParticleVelocityAt,
  seededParticlesShaderBudget,
  seededParticlesSummary,
  type SeededParticlesConfig,
} from './seededParticles'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  orderedFogMixedCoverage,
  resolveOrderedFog,
} from './orderedFog'
import { createLocalFogPropertyRegistry } from './localFogVolumes'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import type { SampledPropertyOverlay } from '../editor/propertyLanes'

const baseEmitter = {
  id: 'dust-1',
  shape: 'point' as const,
  position: { x: 0, y: 1, z: 0 },
  spawnRate: 8,
  lifetimeSeconds: 2,
  lifetimeJitter: 0,
  velocity: { x: 0.1, y: 0, z: 0 },
  velocityJitter: 0,
  drag: 0,
  startSize: 0.05,
  endSize: 0.1,
  sizeJitter: 0,
  peakAlpha: 0.8,
  alphaFadeIn: 0,
  alphaFadeOut: 0,
  seed: 42,
}

function planFor(config: SeededParticlesConfig) {
  const resolved = resolveSeededParticlePlan(config)
  expect(resolved.plan).not.toBeNull()
  return resolved
}

describe('seeded particle deterministic hashes and identity', () => {
  it('draws are pure functions of (seed, salt, birth, draw) in [0,1)', () => {
    const salt = seededEmitterSalt('dust-1')
    for (let k = 0; k < 20; k++) {
      for (let d = 0; d < 12; d++) {
        const u = seededParticleUnit(42, salt, k, d)
        expect(u).toBeGreaterThanOrEqual(0)
        expect(u).toBeLessThan(1)
        expect(u).toBe(seededParticleUnit(42, salt, k, d))
      }
    }
    // Different births / draws / seeds give different streams.
    expect(seededParticleUint32(42, salt, 3, 0)).not.toBe(seededParticleUint32(42, salt, 4, 0))
    expect(seededParticleUint32(42, salt, 3, 0)).not.toBe(seededParticleUint32(42, salt, 3, 1))
    expect(seededParticleUint32(42, salt, 3, 0)).not.toBe(seededParticleUint32(43, salt, 3, 0))
    expect(seededEmitterSalt('dust-1')).not.toBe(seededEmitterSalt('dust-2'))
  })

  it('particle ids and keys are time-free (retime keeps identity)', () => {
    expect(seededParticleId('dust-1', 7)).toBe('dust-1:7')
    const salt = seededEmitterSalt('dust-1')
    const key = seededParticleKey(42, salt, 7)
    expect(key).toBe(seededParticleKey(42, salt, 7))
    expect(key).not.toBe(seededParticleKey(42, salt, 8))

    // Same emitter at a shifted startTime: evaluated at the equivalent
    // age, ids/keys/positions match; only birthTime moves.
    const a = planFor({ emitters: [{ ...baseEmitter }] }).plan!
    const b = planFor({ emitters: [{ ...baseEmitter, startTimeSeconds: 10 }] }).plan!
    // Binary-exact sample times so the shifted ages are bit-identical.
    const poolA = evaluateSeededParticlePool({ plan: a, timeSeconds: 1.25 })
    const poolB = evaluateSeededParticlePool({ plan: b, timeSeconds: 11.25 })
    expect(poolB.particles.map((p) => p.particleId)).toEqual(poolA.particles.map((p) => p.particleId))
    expect(poolB.particles.map((p) => p.particleKey)).toEqual(poolA.particles.map((p) => p.particleKey))
    expect(poolB.particles.map((p) => p.worldPosition)).toEqual(poolA.particles.map((p) => p.worldPosition))
    expect(poolB.particles[0]!.birthTimeSeconds).toBeCloseTo(poolA.particles[0]!.birthTimeSeconds + 10, 9)
  })
})

describe('seeded particle pool evaluation', () => {
  it('reproduces the pool deep-equal under sequential, reverse and direct seeks', () => {
    const plan = planFor({
      emitters: [
        { ...baseEmitter, preset: undefined, shape: 'sphere', radius: 1.5, velocityJitter: 0.3, drag: 0.4, lifetimeJitter: 0.4, wobbleAmplitude: 0.1 },
        { id: 'exhaust-1', preset: 'exhaust', position: { x: 2, y: 0, z: 0 } },
      ],
    }).plan!
    const times = [0, 0.37, 1.2, 2.9]
    const forward = times.map((t) => evaluateSeededParticlePool({ plan, timeSeconds: t }))
    // Reverse scrub.
    const reverse = [...times].reverse().map((t) => evaluateSeededParticlePool({ plan, timeSeconds: t }))
    reverse.reverse()
    for (let i = 0; i < times.length; i++) {
      expect(reverse[i]!.particles).toEqual(forward[i]!.particles)
    }
    // Direct seek, interleaved with other times, many repeats.
    for (let round = 0; round < 25; round++) {
      evaluateSeededParticlePool({ plan, timeSeconds: 99 })
      const direct = evaluateSeededParticlePool({ plan, timeSeconds: 1.2 })
      expect(direct.particles).toEqual(forward[2]!.particles)
    }
    expect(forward[2]!.liveCount).toBeGreaterThan(0)
    // Birth indices ascend within each emitter (authored emitter order).
    const perEmitter = new Map<string, number[]>()
    for (const p of forward[2]!.particles) {
      const list = perEmitter.get(p.emitterId) ?? []
      list.push(p.birthIndex)
      perEmitter.set(p.emitterId, list)
    }
    for (const list of perEmitter.values()) {
      expect(list).toEqual([...list].sort((x, y) => x - y))
    }
  })

  it('cutoff: disabled and rate-0 emitters emit zero', () => {
    const disabled = resolveSeededParticlePlan({
      emitters: [{ ...baseEmitter, enabled: false }],
    })
    expect(disabled.plan).toBeNull()
    expect(disabled.report.dropped).toEqual([{ id: 'dust-1', reason: 'emitter disabled' }])

    const zeroRate = planFor({ emitters: [{ ...baseEmitter, spawnRate: 0 }] }).plan!
    const pool = evaluateSeededParticlePool({ plan: zeroRate, timeSeconds: 1 })
    expect(pool.liveCount).toBe(0)
    expect(zeroRate.emitters[0]!.liveAllowance).toBe(0)

    const zeroLife = planFor({ emitters: [{ ...baseEmitter, lifetimeSeconds: 0 }] }).plan!
    expect(evaluateSeededParticlePool({ plan: zeroLife, timeSeconds: 1 }).liveCount).toBe(0)

    expect(evaluateSeededParticlePool({ plan: null, timeSeconds: 1 }).particles).toEqual([])
    expect(evaluateSeededParticlePool({ plan: zeroRate, timeSeconds: -5 }).liveCount).toBe(0)
  })

  it('parent motion: births happen at the pose at birth time, then travel in world', () => {
    const plan = planFor({
      emitters: [
        {
          ...baseEmitter,
          id: 'jet',
          parentId: 'ship',
          velocity: { x: 0, y: 0, z: 0 },
          spawnRate: 2,
          lifetimeSeconds: 10,
        },
      ],
    }).plan!
    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds: 3,
      getEmitterPoseAt: (_emitter, at) => ({ position: { x: at * 2, y: 0, z: 0 } }),
    })
    const byBirth = new Map(pool.particles.map((p) => [p.birthIndex, p]))
    // Born at t=1 at x=2 (pose then); zero velocity means it stays there
    // even though the emitter has since moved to x=6.
    expect(byBirth.get(2)!.worldPosition[0]).toBeCloseTo(2, 9)
    expect(byBirth.get(4)!.worldPosition[0]).toBeCloseTo(4, 9)
    expect(byBirth.get(6)!.worldPosition[0]).toBeCloseTo(6, 9)

    // Rotation: a parent yaw of +90° about Y maps local +X to world −Z.
    const rotated = evaluateSeededParticlePool({
      plan,
      timeSeconds: 0.5,
      getEmitterPoseAt: () => ({
        position: { x: 0, y: 0, z: 0 },
        quaternion: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      }),
    })
    const p = rotated.particles.find((q) => q.birthIndex === 1)!
    // Audit (B2 repair): this emitter's position (0,1,0) lies ON the
    // yaw axis, so the pre-fix composition (rotating position+offset
    // by the composed quaternion) accidentally also gave (0,1,0).
    // The assertion is correct under both formulas; the discriminating
    // cases are the B2 regression tests below. Velocity is zero here.
    expect(p.worldPosition).toEqual([expect.closeTo(0, 9), expect.closeTo(1, 9), expect.closeTo(0, 9)])
  })

  it('parent rotation turns spawn velocity (local −Z exhaust follows facing)', () => {
    const plan = planFor({
      emitters: [
        {
          id: 'exhaust-1',
          preset: 'exhaust',
          velocityJitter: 0,
          lifetimeJitter: 0,
          wobbleAmplitude: 0,
          spawnRate: 1,
          lifetimeSeconds: 5,
          drag: 0,
          acceleration: { x: 0, y: 0, z: 0 },
        },
      ],
    }).plan!
    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      // 180° about Y: local −Z (jet) now points world +Z.
      getEmitterPoseAt: () => ({
        position: { x: 0, y: 0, z: 0 },
        quaternion: { x: 0, y: 1, z: 0, w: 0 },
      }),
    })
    const born0 = pool.particles.find((p) => p.birthIndex === 0)!
    expect(born0.velocity[2]).toBeGreaterThan(0)
    expect(born0.worldPosition[2]).toBeGreaterThan(0)
  })

  // B2 regression: emitter origin is a parent-space point (R02 socket
  // rule: placed by the pose alone). The emitter's OWN rotation orients
  // its spawn volume and velocity; it must never swing its origin.
  it('B2(i): own rotation + nonzero position — spawn stays at position, velocity turns', () => {
    const plan = planFor({
      emitters: [
        {
          ...baseEmitter,
          id: 'rotated-origin',
          position: { x: 10, y: 0, z: 0 },
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, // rotY90
          velocity: { x: 0, y: 0, z: -2 },
        },
      ],
    }).plan!
    // No pose provider: spawn (point shape, offset 0) is exactly the
    // authored position — NOT R_y90·(10,0,0) = (0,0,-10) (pre-fix bug).
    const atBirth = evaluateSeededParticlePool({ plan, timeSeconds: 0 })
    const born0 = atBirth.particles.find((p) => p.birthIndex === 0)!
    expect(born0.worldPosition[0]).toBeCloseTo(10, 9)
    expect(born0.worldPosition[1]).toBeCloseTo(0, 9)
    expect(born0.worldPosition[2]).toBeCloseTo(0, 9)
    // Velocity DOES turn with the emitter: local −Z under rotY90 → −X.
    expect(born0.velocity[0]).toBeCloseTo(-2, 9)
    expect(born0.velocity[2]).toBeCloseTo(0, 9)
    // And it travels from the un-rotated origin.
    const later = evaluateSeededParticlePool({ plan, timeSeconds: 1 })
    const aged = later.particles.find((p) => p.birthIndex === 0)!
    expect(aged.worldPosition[0]).toBeCloseTo(8, 9)
    expect(aged.worldPosition[2]).toBeCloseTo(0, 9)
  })

  it('B2(ii): parent × emitter composed rotations with nonzero position', () => {
    const plan = planFor({
      emitters: [
        {
          ...baseEmitter,
          id: 'composed',
          parentId: 'ship',
          position: { x: 10, y: 0, z: 0 },
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, // own rotY90
          velocity: { x: 0, y: 0, z: -2 },
          seed: 7,
          shape: 'sphere',
          radius: 2,
        },
      ],
    }).plan!
    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds: 0,
      getEmitterPoseAt: () => ({
        position: { x: 100, y: 0, z: 0 },
        quaternion: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, // parent rotY90
      }),
    })
    const born0 = pool.particles.find((p) => p.birthIndex === 0)!
    // Origin: posePos + R_pose·(10,0,0) = (100,0,0) + (0,0,-10).
    // (Own rotation alone must not swing it further.)
    // Spawn offset: seeded sphere offset rotated by the COMPOSED
    // rotY180 ((x,y,z) → (−x,y,−z)), recomputed from the public draws.
    const salt = seededEmitterSalt('composed')
    const u0 = seededParticleUnit(7, salt, 0, 0)
    const u1 = seededParticleUnit(7, salt, 0, 1)
    const u2 = seededParticleUnit(7, salt, 0, 2)
    const z = 2 * u0 - 1
    const phi = 2 * Math.PI * u1
    const rr = Math.sqrt(Math.max(0, 1 - z * z))
    const rad = 2 * Math.cbrt(u2)
    const offset = [rr * Math.cos(phi) * rad, rr * Math.sin(phi) * rad, z * rad]
    expect(born0.worldPosition[0]).toBeCloseTo(100 - offset[0]!, 9)
    expect(born0.worldPosition[1]).toBeCloseTo(offset[1]!, 9)
    expect(born0.worldPosition[2]).toBeCloseTo(-10 - offset[2]!, 9)
    // Velocity: composed rotY180 turns local −Z to world +Z (pose-only
    // rotY90 would give −X; own-only likewise — composition is pinned).
    expect(born0.velocity[0]).toBeCloseTo(0, 9)
    expect(born0.velocity[2]).toBeCloseTo(2, 9)
  })

  it('B2(iii): poseScale scales origin offset, spawn offset and velocity — not sprite size', () => {
    const plan = planFor({
      emitters: [
        {
          ...baseEmitter,
          id: 'scaled',
          parentId: 'ship',
          position: { x: 10, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: -2 },
          seed: 7,
          shape: 'sphere',
          radius: 1,
        },
      ],
    }).plan!
    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds: 0,
      getEmitterPoseAt: () => ({
        position: { x: 1, y: 2, z: 3 },
        scale: 3,
      }),
    })
    const born0 = pool.particles.find((p) => p.birthIndex === 0)!
    // Origin offset scaled: (1,2,3) + 3·(10,0,0) = (31,2,3); spawn
    // offset likewise ×3 (identity rotations, seed-recomputed draws).
    const salt = seededEmitterSalt('scaled')
    const u0 = seededParticleUnit(7, salt, 0, 0)
    const u1 = seededParticleUnit(7, salt, 0, 1)
    const u2 = seededParticleUnit(7, salt, 0, 2)
    const z = 2 * u0 - 1
    const phi = 2 * Math.PI * u1
    const rr = Math.sqrt(Math.max(0, 1 - z * z))
    const rad = Math.cbrt(u2)
    expect(born0.worldPosition[0]).toBeCloseTo(31 + 3 * rr * Math.cos(phi) * rad, 9)
    expect(born0.worldPosition[1]).toBeCloseTo(2 + 3 * rr * Math.sin(phi) * rad, 9)
    expect(born0.worldPosition[2]).toBeCloseTo(3 + 3 * z * rad, 9)
    // Velocity scaled ×3 …
    expect(born0.velocity[2]).toBeCloseTo(-6, 9)
    // … but sprite size is authored world meters, NOT pose-scaled:
    // age 0 → startSize 0.05 (baseEmitter, jitter 0), not 0.15.
    expect(born0.sizeMeters).toBeCloseTo(0.05, 12)
  })

  it('drag + acceleration are the closed-form integral', () => {
    const v0: [number, number, number] = [2, 0, 0]
    const a: [number, number, number] = [0, 1, 0]
    const disp = seededParticleDisplacement(v0, a, 0.5, 2)
    // k = (1−e^−1)/0.5; x = 2k, y = (2−k)/0.5.
    const k = (1 - Math.exp(-1)) / 0.5
    expect(disp[0]).toBeCloseTo(2 * k, 12)
    expect(disp[1]).toBeCloseTo((2 - k) / 0.5, 12)
    // No-drag limit.
    expect(seededParticleDisplacement(v0, a, 0, 2)).toEqual([4, 2, 0])
    // Velocity decays toward the terminal a/d.
    const v = seededParticleVelocityAt(v0, a, 0.5, 10)
    expect(v[0]).toBeLessThan(0.05)
    expect(v[1]).toBeCloseTo(2, 1)
    expect(seededParticleDisplacement(v0, a, 1, 0)).toEqual([0, 0, 0])
  })

  it('alpha/size curves hit their endpoints', () => {
    expect(seededParticleAlphaCurve(0, 0.15, 0.25)).toBe(0)
    expect(seededParticleAlphaCurve(0.5, 0.15, 0.25)).toBe(1)
    expect(seededParticleAlphaCurve(1, 0.15, 0.25)).toBe(0)
    expect(seededParticleAlphaCurve(0, 0, 0)).toBe(1)
    expect(seededParticleSizeAt(0.1, 0.3, 0, 1)).toBeCloseTo(0.1, 12)
    expect(seededParticleSizeAt(0.1, 0.3, 1, 1)).toBeCloseTo(0.3, 12)
    expect(seededParticleSizeAt(0.1, 0.3, 0.5, 2)).toBeCloseTo(0.4, 12)
  })

  it('camera parallax: world pool is camera-independent, camera-relative values differ', () => {
    const plan = planFor({ emitters: [{ ...baseEmitter, velocityJitter: 0.4 }] }).plan!
    const camA = { x: 0, y: 0, z: 0 }
    const camB = { x: 10, y: 3, z: -2 }
    const a = evaluateSeededParticlePool({ plan, timeSeconds: 1.1, cameraPosition: camA })
    const b = evaluateSeededParticlePool({ plan, timeSeconds: 1.1, cameraPosition: camB })
    expect(b.particles.map((p) => p.worldPosition)).toEqual(a.particles.map((p) => p.worldPosition))
    expect(a.liveCount).toBeGreaterThan(0)
    const p0 = a.particles[0]!
    expect(seededParticlePositionRelativeToCamera(p0.worldPosition, camA)).toEqual(p0.worldPosition)
    expect(seededParticlePositionRelativeToCamera(p0.worldPosition, camB)).not.toEqual(p0.worldPosition)
    expect(seededParticleCameraDistance(p0.worldPosition, camB)).not.toBe(
      seededParticleCameraDistance(p0.worldPosition, camA),
    )
    expect(seededParticleCameraDistance(p0.worldPosition, camA)).toBeCloseTo(
      Math.hypot(p0.worldPosition[0], p0.worldPosition[1] - 0, p0.worldPosition[2]),
      12,
    )
  })
})

describe('seeded particle depth fade and soft intersections', () => {
  it('soft fade is monotonic in scene depth with exact endpoints', () => {
    const depths = [0, 2, 4, 4.9, 5, 5.1, 5.3, 6, 20]
    const fades = depths.map((d) => seededParticleSoftFade({ sceneDepth: d, particleDistance: 5, softDistance: 0.3 }))
    for (let i = 1; i < fades.length; i++) expect(fades[i]!).toBeGreaterThanOrEqual(fades[i - 1]!)
    expect(fades[0]).toBe(0)
    expect(fades[4]).toBe(0) // surface exactly at the particle plane
    expect(fades[fades.length - 1]).toBe(1)
    expect(seededParticleSoftFade({ sceneDepth: null, particleDistance: 5, softDistance: 0.3 })).toBe(1)
    // Hard (softDistance 0): behind → 1, at/in front → 0.
    expect(seededParticleSoftFade({ sceneDepth: 5.001, particleDistance: 5, softDistance: 0 })).toBe(1)
    expect(seededParticleSoftFade({ sceneDepth: 5, particleDistance: 5, softDistance: 0 })).toBe(0)
    // Near fade ramp.
    expect(seededParticleNearFade(0, 2)).toBe(0)
    expect(seededParticleNearFade(2, 2)).toBe(1)
    expect(seededParticleNearFade(1, 2)).toBeCloseTo(0.5, 12)
    expect(seededParticleNearFade(0, 0)).toBe(1)
  })

  it('no edge halo: a foreground surface on the centre ray fades the whole particle', () => {
    const plan = planFor({
      emitters: [{ ...baseEmitter, position: { x: 0, y: 1, z: 5 }, velocity: { x: 0, y: 0, z: 0 }, softDistance: 0.3, nearFadeDistance: 0 }],
    }).plan!
    const camera = { x: 0, y: 1, z: 0 }
    // Centre-ray depth just in front of the particle plane: the sprite
    // may extend past the occluder's screen edge, but the uniform
    // per-particle fade zeroes it instead of leaving a halo band.
    const blocked = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      cameraPosition: camera,
      sceneDepthAtCentre: () => 4.9,
    })
    expect(blocked.liveCount).toBeGreaterThan(0)
    for (const p of blocked.particles) {
      expect(p.depthFade).toBe(0)
      expect(p.alphaContinuous).toBe(0)
    }
    // Mid-band depth yields the same uniform factor for every particle
    // at the same distance (no per-corner variation to halo with).
    const mid = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      cameraPosition: camera,
      sceneDepthAtCentre: () => 5.15,
    })
    for (const p of mid.particles) expect(p.depthFade).toBeCloseTo(0.5, 12)
    // Empty depth never fades.
    const empty = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      cameraPosition: camera,
      sceneDepthAtCentre: () => null,
    })
    for (const p of empty.particles) expect(p.depthFade).toBe(1)
  })

  it('without a camera, depth/near fades are skipped (factor 1)', () => {
    const plan = planFor({ emitters: [{ ...baseEmitter, nearFadeDistance: 5 }] }).plan!
    const pool = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      sceneDepthAtCentre: () => 0,
    })
    for (const p of pool.particles) {
      expect(p.depthFade).toBe(1)
      expect(p.nearFade).toBe(1)
    }
  })
})

describe('seeded particle bounded populations', () => {
  it('analytic allocation beyond 1024 is refused by name at resolve time', () => {
    const resolved = planFor({
      emitters: [{ ...baseEmitter, spawnRate: 200, lifetimeSeconds: 20, lifetimeJitter: 0 }],
    })
    const emitter = resolved.plan!.emitters[0]!
    expect(emitter.analyticMaxLive).toBe(4001)
    expect(emitter.liveAllowance).toBe(MAX_LIVE_SEEDED_PARTICLES)
    expect(emitter.truncatedAnalyticCount).toBe(4001 - MAX_LIVE_SEEDED_PARTICLES)
    expect(resolved.report.diagnostics).toContain(SEEDED_PARTICLE_BUDGET_EXCEEDED)
    expect(resolved.report.warnings.join(' ')).toContain('budget')

    const pool = evaluateSeededParticlePool({ plan: resolved.plan, timeSeconds: 10 })
    expect(pool.liveCount).toBe(MAX_LIVE_SEEDED_PARTICLES)
    expect(pool.truncatedCount).toBeGreaterThan(0)
    expect(pool.budgetExceeded).toBe(true)
    expect(pool.diagnostics).toContain(SEEDED_PARTICLE_BUDGET_EXCEEDED)
    expect(pool.diagnostics).toContain(SEEDED_PARTICLE_EMITTER_TRUNCATED)
    expect(seededParticlePoolSummary(pool)).toMatchObject({ liveCount: 1024, hardCap: 1024 })
  })

  it('allocation is authored-order: the first emitter wins the budget', () => {
    const resolved = planFor({
      emitters: [
        { ...baseEmitter, id: 'first', spawnRate: 100, lifetimeSeconds: 20, lifetimeJitter: 0 },
        { ...baseEmitter, id: 'second', spawnRate: 100, lifetimeSeconds: 20, lifetimeJitter: 0 },
      ],
    })
    expect(resolved.plan!.emitters[0]!.liveAllowance).toBe(MAX_LIVE_SEEDED_PARTICLES)
    expect(resolved.plan!.emitters[1]!.liveAllowance).toBe(0)
    const pool = evaluateSeededParticlePool({ plan: resolved.plan, timeSeconds: 5 })
    expect(pool.particles.every((p) => p.emitterId === 'first')).toBe(true)
  })

  it('long timelines do not grow the work or the pool (sliding birth window)', () => {
    const emitter = { ...baseEmitter, spawnRate: 10, lifetimeSeconds: 2, lifetimeJitter: 0 }
    const plan = planFor({ emitters: [emitter] }).plan!
    const early = evaluateSeededParticlePool({ plan, timeSeconds: 2 })
    const late = evaluateSeededParticlePool({ plan, timeSeconds: 100000 })
    expect(late.liveCount).toBeLessThanOrEqual(30)
    expect(late.liveCount).toBe(early.liveCount)
    const range = seededParticleBirthIndexRange(plan.emitters[0]!, 100000)!
    expect(range.first).toBeGreaterThan(999000)
    expect(late.particles[0]!.birthIndex).toBeGreaterThanOrEqual(range.first)
    expect(seededParticleAnalyticMaxLive(10, 2)).toBe(21)
    expect(seededParticleAnalyticMaxLive(0, 2)).toBe(0)
  })

  it('a configured maxLiveParticles below the cap is honoured', () => {
    const resolved = planFor({
      maxLiveParticles: 5,
      emitters: [{ ...baseEmitter, spawnRate: 50, lifetimeSeconds: 5, lifetimeJitter: 0 }],
    })
    expect(resolved.plan!.maxLiveParticles).toBe(5)
    const pool = evaluateSeededParticlePool({ plan: resolved.plan, timeSeconds: 3 })
    expect(pool.liveCount).toBeLessThanOrEqual(5)
  })
})

describe('seeded particle presets', () => {
  it('dust/exhaust/haze resolve to distinct editable parameter sets', () => {
    for (const kind of ['dust', 'exhaust', 'haze'] as const) {
      const resolved = planFor({ emitters: [{ id: `${kind}-1`, preset: kind }] })
      const emitter = resolved.plan!.emitters[0]!
      expect(emitter.preset).toBe(kind)
      expect(emitter.spawnRate).toBe(SEEDED_PARTICLE_PRESETS[kind].spawnRate)
      expect(emitter.lifetimeSeconds).toBe(SEEDED_PARTICLE_PRESETS[kind].lifetimeSeconds)
    }
    const dust = planFor({ emitters: [{ id: 'd', preset: 'dust' }] }).plan!.emitters[0]!
    const exhaust = planFor({ emitters: [{ id: 'e', preset: 'exhaust' }] }).plan!.emitters[0]!
    const haze = planFor({ emitters: [{ id: 'h', preset: 'haze' }] }).plan!.emitters[0]!
    expect(dust.shape).toBe('sphere')
    expect(exhaust.velocity[2]).toBeLessThan(0) // local −Z jet
    expect(haze.shape).toBe('box')
    expect(haze.emissiveIntensity).toBeGreaterThan(1)
    expect(dust.peakAlpha).not.toBe(exhaust.peakAlpha)
    const pool = evaluateSeededParticlePool({
      plan: planFor({ emitters: [{ id: 'e2', preset: 'exhaust' }] }).plan,
      timeSeconds: 0.5,
    })
    expect(pool.liveCount).toBeGreaterThan(0)
  })

  it('authored fields override preset defaults field-by-field', () => {
    const emitter = planFor({
      emitters: [{ id: 'h', preset: 'haze', spawnRate: 3, peakAlpha: 0.9 }],
    }).plan!.emitters[0]!
    expect(emitter.spawnRate).toBe(3)
    expect(emitter.peakAlpha).toBe(0.9)
    expect(emitter.lifetimeSeconds).toBe(SEEDED_PARTICLE_PRESETS.haze.lifetimeSeconds)
  })

  it('invalid emitters drop with reasons; summary is bounded', () => {
    const resolved = resolveSeededParticlePlan({
      emitters: [
        { ...baseEmitter },
        { ...baseEmitter }, // duplicate id
        { id: '  ' },
        { id: 'bad-shape', shape: 'cone' as never },
        { id: 'bad-preset', preset: 'smoke' as never },
        { id: 'bad-box', shape: 'box', halfExtents: { x: 0, y: 1, z: 1 } },
      ],
    })
    expect(resolved.plan!.emitters.map((e) => e.id)).toEqual(['dust-1'])
    expect(resolved.report.dropped.map((d) => d.id)).toEqual([
      'dust-1',
      '(missing)',
      'bad-shape',
      'bad-preset',
      'bad-box',
    ])
    const summary = seededParticlesSummary(resolved.plan)!
    expect(summary).toMatchObject({ active: true, emitterCount: 1, hardCap: 1024 })
    expect(seededParticlesSummary(null)).toBeNull()
  })

  it('clone deep-copies the config', () => {
    const config: SeededParticlesConfig = { emitters: [{ ...baseEmitter, velocity: { x: 1, y: 2, z: 3 } }] }
    const cloned = cloneSeededParticlesConfig(config)
    expect(cloned).toEqual(config)
    expect(cloned.emitters![0]!.velocity).not.toBe(config.emitters![0]!.velocity)
  })
})

describe('seeded particle ordered coverage and compositing (R06 reuse)', () => {
  it('alphaOrdered matches orderedFogMixedCoverage, with R06 levels winning', () => {
    expect(seededParticleOrderedAlpha(0.37, 4, 0.42, 0.9)).toBe(orderedFogMixedCoverage(0.37, 4, 0.42, 0.9))
    const plan = planFor({ emitters: [{ ...baseEmitter }], levels: 4, orderedStrength: 0.9 }).plan!
    const fog = resolveOrderedFog({ levels: 8, orderedStrength: 1 })!
    const withFog = evaluateSeededParticlePool({
      plan,
      timeSeconds: 1,
      orderedThresholdAt: () => 0.42,
      orderedFog: fog,
    })
    const p = withFog.particles[0]!
    expect(p.alphaOrdered).toBe(orderedFogMixedCoverage(p.alphaContinuous, 8, 0.42, 1))
    // Without a threshold source the ordered alpha is the continuous alpha.
    const plain = evaluateSeededParticlePool({ plan, timeSeconds: 1 })
    for (let i = 0; i < plain.particles.length; i++) {
      expect(plain.particles[i]!.alphaOrdered).toBe(plain.particles[i]!.alphaContinuous)
    }
  })

  it('composites premultiplied-over with exact endpoints and fog attenuation', () => {
    const scene = { scenePremultipliedRgb: [0.2, 0.2, 0.2] as const, sceneAlpha: 1 }
    const clear = seededParticleCompositeOverPremultiplied({
      ...scene,
      particleColorLinear: [1, 0, 0],
      alphaOrdered: 0,
    })
    expect(clear).toEqual({ rgb: [0.2, 0.2, 0.2], alpha: 1 })
    const full = seededParticleCompositeOverPremultiplied({
      ...scene,
      particleColorLinear: [1, 0, 0],
      alphaOrdered: 1,
    })
    expect(full.rgb[0]).toBeCloseTo(1, 12)
    const fogged = seededParticleCompositeOverPremultiplied({
      scenePremultipliedRgb: [0, 0, 0],
      sceneAlpha: 0,
      particleColorLinear: [0, 1, 0],
      alphaOrdered: 0.5,
      fogTransmittance: 0.25,
    })
    expect(fogged.rgb[1]).toBeCloseTo(0.125, 12)
    expect(fogged.alpha).toBeCloseTo(0.5, 12)
  })
})

describe('seeded particle export loss (pure data)', () => {
  it('reports a must-lose entry for an active plan and nothing when inactive', () => {
    const plan = planFor({
      emitters: [
        { id: 'dust-1', preset: 'dust' },
        { id: 'exhaust-1', preset: 'exhaust' },
      ],
    }).plan!
    const losses = seededParticleExportLossReport(plan)
    expect(losses).toHaveLength(1)
    expect(losses[0]).toMatchObject({
      effect: 'seeded-particles',
      disposition: 'must-lose',
      reason: 'native-only-seeded-particles',
      emitterIds: ['dust-1', 'exhaust-1'],
    })
    expect(losses[0]!.message).toContain('not exported')
    expect(seededParticleExportWarningLines(plan)).toEqual([losses[0]!.message])
    expect(seededParticleExportLossReport(null)).toEqual([])
    expect(seededParticleExportWarningLines(null)).toEqual([])
  })
})

describe('seeded particle property lanes', () => {
  it('composes with R02/R05/R06/R07 registries without collision', () => {
    expect(() => createSeededParticlePropertyRegistry(MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)).not.toThrow()
    expect(() => createSeededParticlePropertyRegistry(LIGHT_PROPERTY_REGISTRY)).not.toThrow()
    expect(() =>
      createSeededParticlePropertyRegistry(createLocalFogPropertyRegistry(MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)),
    ).not.toThrow()
    const merged = createSeededParticlePropertyRegistry(
      createLocalFogPropertyRegistry(MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY),
    )
    expect(merged.has(JSON.stringify(['vfx', 'seededParticleSpawnRate']))).toBe(true)
    expect(merged.has(JSON.stringify(['project', 'seededParticlesEnabled']))).toBe(true)
  })

  it('merges per-emitter and project lanes onto a cloned config; unknown ids reported', () => {
    const base: SeededParticlesConfig = { emitters: [{ ...baseEmitter, spawnRate: 8 }] }
    const overlay: SampledPropertyOverlay = {
      frame: 12,
      values: [
        { targetKind: 'vfx', targetId: 'dust-1', property: 'seededParticleSpawnRate', value: 3, overlayDestination: 'seededParticleEmitterSpawnRate' },
        { targetKind: 'vfx', targetId: 'dust-1', property: 'seededParticleAlpha', value: 0.25, overlayDestination: 'seededParticleEmitterAlpha' },
        { targetKind: 'vfx', targetId: 'ghost', property: 'seededParticleEnabled', value: false, overlayDestination: 'seededParticleEmitterEnabled' },
        { targetKind: 'project', targetId: 'project', property: 'seededParticlesMaxLive', value: 64, overlayDestination: 'seededParticlesMaxLive' },
      ],
    }
    const merged = mergeSeededParticleOverlay(base, overlay)!
    expect(merged.emitters![0]).toMatchObject({ spawnRate: 3, peakAlpha: 0.25 })
    expect(merged.maxLiveParticles).toBe(64)
    expect(base.emitters![0]!.spawnRate).toBe(8) // base untouched
    expect(seededParticleUnknownEmitterIds(base, overlay)).toEqual(['ghost'])
    expect(mergeSeededParticleOverlay(null, { frame: 0, values: [] })).toBeNull()
    // Merged config resolves and emits fewer particles than the base at high rate.
    const resolved = resolveSeededParticlePlan(merged)
    expect(resolved.plan!.emitters[0]!.spawnRate).toBe(3)
  })
})

describe('seeded particle GLSL mirror', () => {
  it('carries the marker and the CPU-mirrored fragment helpers', () => {
    expect(SEEDED_PARTICLE_GLSL).toContain(SEEDED_PARTICLE_SHADER_MARKER)
    expect(SEEDED_PARTICLE_GLSL).toContain('seededParticleSoftFade')
    expect(SEEDED_PARTICLE_GLSL).toContain('seededParticleOrderedCoverage')
    expect(SEEDED_PARTICLE_GLSL).toContain('seededParticleCompositeOver')
    expect(seededParticlesShaderBudget()).toEqual({ uniformVectors: 2, maxLiveParticles: 1024 })
    // Brace balance sanity for the snippet.
    const opens = (SEEDED_PARTICLE_GLSL.match(/\{/g) ?? []).length
    const closes = (SEEDED_PARTICLE_GLSL.match(/\}/g) ?? []).length
    expect(opens).toBe(closes)
  })
})

describe('R10 wiring seams (3.22)', () => {
  it('empty-depth sentinel: CPU depth <= 0 fades nothing; GLSL mirrors it', () => {
    expect(SEEDED_PARTICLE_EMPTY_DEPTH).toBe(-1)
    expect(seededParticleSoftFade({ sceneDepth: -1, particleDistance: 5, softDistance: 0.5 })).toBe(1)
    expect(seededParticleSoftFade({ sceneDepth: 0, particleDistance: 5, softDistance: 0.5 })).toBe(0)
    expect(SEEDED_PARTICLE_GLSL).toContain('if (sceneDepth < 0.0)')
    // Integer GLSL levels: rounded, never fractional.
    expect(SEEDED_PARTICLE_GLSL).toContain('floor(levelsIn + 0.5)')
  })

  it('min-footprint depth reduces positive tiles by min, ignoring empties', () => {
    expect(seededParticleMinFootprintDepth([null, 4.5, 3.25, -1])).toBe(3.25)
    expect(seededParticleMinFootprintDepth([null, -1, 0])).toBeNull()
    expect(seededParticleMinFootprintDepth([])).toBeNull()
  })

  it('oldest births retained under overload; newest truncated (named)', () => {
    const { plan } = resolveSeededParticlePlan({
      maxLiveParticles: 3,
      emitters: [{ id: 'jet', spawnRate: 100, lifetimeSeconds: 1, lifetimeJitter: 0, startSize: 0.05 }],
    })
    const pool = evaluateSeededParticlePool({ plan, timeSeconds: 0.1 })
    expect(pool.liveCount).toBe(3)
    expect(pool.truncatedCount).toBeGreaterThan(0)
    expect(pool.budgetExceeded).toBe(true)
    const births = pool.particles.map((p) => p.birthIndex)
    expect(births).toEqual([...births].sort((a, b) => a - b))
    // Retained births are the oldest window births (0,1,2 at t=0.1, rate 100).
    expect(births[0]).toBe(0)
    expect(Math.max(...births)).toBeLessThan(10)
  })

  it('hand-built plan clamps enforced at evaluation (levels/strength/allowance)', () => {
    const { plan } = resolveSeededParticlePlan({
      emitters: [{ id: 'dust-1', spawnRate: 10, lifetimeSeconds: 2, startSize: 0.05 }],
    })
    const handBuilt = {
      ...plan!,
      levels: 99.7,
      orderedStrength: 7,
      maxLiveParticles: 99999,
    }
    const pool = evaluateSeededParticlePool({
      plan: handBuilt,
      timeSeconds: 0.55,
      cameraPosition: { x: 0, y: 0, z: 0 },
      orderedThresholdAt: () => 0.5,
    })
    expect(pool.liveCount).toBeGreaterThan(0)
    expect(pool.liveCount).toBeLessThanOrEqual(1024)
    for (const particle of pool.particles) {
      expect(particle.alphaOrdered).toBe(
        seededParticleOrderedAlpha(particle.alphaContinuous, 32, 0.5, 1),
      )
    }
  })

  it('merged seeded registry composes on the 3.20 merged local-fog registry', () => {
    const registry = MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY
    expect(registry.has(JSON.stringify(['vfx', 'seededParticleSpawnRate']))).toBe(true)
    expect(registry.has(JSON.stringify(['vfx', 'localFogDensity']))).toBe(true)
    expect(registry.has(JSON.stringify(['project', 'seededParticlesMaxLive']))).toBe(true)
    expect(registry.has(JSON.stringify(['project', 'localFogTier']))).toBe(true)
  })

  it('fog transmittance attenuates colour only, never alpha (composite semantics)', () => {
    const result = seededParticleCompositeOverPremultiplied({
      scenePremultipliedRgb: [0.2, 0.2, 0.2],
      sceneAlpha: 1,
      particleColorLinear: [1, 0.5, 0],
      alphaOrdered: 0.5,
      fogTransmittance: 0,
    })
    // Alpha unchanged by fog; colour contribution fully attenuated.
    expect(result.alpha).toBe(1)
    expect(result.rgb).toEqual([0.1, 0.1, 0.1])
  })
})
