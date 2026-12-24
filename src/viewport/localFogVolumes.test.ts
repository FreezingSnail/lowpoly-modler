import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  LOCAL_FOG_ANALYTIC_FALLBACK,
  LOCAL_FOG_BUDGET_EXCEEDED,
  LOCAL_FOG_GLSL,
  LOCAL_FOG_LAMP_CONTEXT_MISSING,
  LOCAL_FOG_MAX_SAMPLES_PER_RAY,
  LOCAL_FOG_SHADER_MARKER,
  MAX_LOCAL_FOG_VOLUMES,
  applyLocalFogAtSurfacePoint,
  applyLocalFogComposite,
  applyLocalFogToSurface,
  buildLocalFogLampContext,
  MERGED_LOCAL_FOG_PROPERTY_REGISTRY,
  cloneLocalFogVolumesConfig,
  createLocalFogPropertyRegistry,
  createMergedLocalFogPropertyRegistry,
  evaluateLocalFogRay,
  localFogDensityAt,
  localFogEdgeFactor,
  localFogLampContexts,
  localFogNoise01,
  localFogPointInsideVolume,
  localFogShaderBudget,
  localFogSummary,
  localFogUniformPack,
  localFogUnknownVolumeIds,
  localFogVolumeRayInterval,
  mergeLocalFogOverlay,
  resolveLocalFogPlan,
  type LocalFogVolumeRecord,
  type LocalFogVolumesConfig,
  type ResolvedLocalFogPlan,
} from './localFogVolumes'
import {
  SPOT_SHADOW_MAP_UNAVAILABLE,
  boxSpotShadowTriangles,
  createSpotShadowAtlas,
  renderSpotShadowDepth,
  resolveSpotShadowPlan,
  spotShadowLampFromLocal,
} from './spotShadow'
import type { ResolvedTypedLocalLight } from './typedLightShading'
import type { TypedLightRecord } from '../editor/typedLights'
import {
  createDitheredLightingMaterial,
  createDitheredLightingState,
  resolveLightingRig,
} from './ditheredLighting'
import { resolveOrderedFog } from './orderedFog'
import { createCinematicPropertyRegistry, CINEMATIC_PROPERTY_REGISTRY } from './cinematicTone'
import { createOrderedFogPropertyRegistry, MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY } from './orderedFog'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { createProject } from '../editor/document'
import {
  propertyDescriptorFor,
  resolvePropertyTracks,
  samplePropertyTracks,
} from '../editor/propertyLanes'
import type { PropertyLane } from '../editor/animationTypes'

const DEG = Math.PI / 180
const cam = { x: -5, y: 0, z: 0 }
const plusX = { x: 1, y: 0, z: 0 }

function hardSphere(overrides: Partial<LocalFogVolumeRecord> = {}): LocalFogVolumeRecord {
  return {
    id: 'bank-1',
    kind: 'sphere',
    center: { x: 0, y: 0, z: 0 },
    radius: 2,
    density: 0.1,
    softness: 0,
    noiseAmount: 0,
    tint: [255, 255, 255],
    scattering: 1,
    ...overrides,
  }
}

function planOf(
  config: LocalFogVolumesConfig,
  lamps: readonly ResolvedTypedLocalLight[] = [],
): ResolvedLocalFogPlan {
  const { plan } = resolveLocalFogPlan(config, lamps)
  if (plan === null) throw new Error('expected a local fog plan')
  return plan
}

function spotSlot(overrides: Partial<ResolvedTypedLocalLight> = {}): ResolvedTypedLocalLight {
  return {
    id: 'beam',
    kind: 'spot',
    color: [1, 0.8, 0.5],
    position: [0, 0, 10],
    direction: [0, 0, -1],
    right: [0, 0, 0],
    up: [0, 0, 0],
    intensity: 2,
    range: 30,
    innerAngleRadians: 15 * DEG,
    outerAngleRadians: 30 * DEG,
    cosInner: Math.cos(15 * DEG),
    cosOuter: Math.cos(30 * DEG),
    parentNodeId: null,
    parented: false,
    ...overrides,
  }
}

function spotRecord(overrides: Partial<TypedLightRecord> = {}): TypedLightRecord {
  return {
    id: 'beam',
    kind: 'spot',
    parentNodeId: null,
    position: { x: 0, y: 0, z: 10 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true,
    intensity: 2,
    color: [255, 204, 128],
    range: 30,
    innerAngleDegrees: 15,
    outerAngleDegrees: 30,
    shadowEnabled: true,
    ...overrides,
  } as TypedLightRecord
}

const sampling = {
  strength: 1,
  softness: 0,
  radiusTexels: 0,
  biasScale: 1,
  normalBiasScale: 1,
  baseBiasMeters: 0,
} as const

function shaftPlan(extra: Partial<LocalFogVolumeRecord> = {}): ResolvedLocalFogPlan {
  return planOf(
    {
      volumes: [
        {
          id: 'shaft-1',
          kind: 'cone',
          lightId: 'beam',
          density: 0.1,
          softness: 0,
          noiseAmount: 0,
          ...extra,
        },
      ],
    },
    [spotSlot()],
  )
}

describe('resolveLocalFogPlan (R07 opt-in + budget)', () => {
  it('absent or disabled resolves null (legacy path)', () => {
    expect(resolveLocalFogPlan(undefined).plan).toBeNull()
    expect(resolveLocalFogPlan(null).plan).toBeNull()
    expect(resolveLocalFogPlan({ enabled: false, volumes: [hardSphere()] }).plan).toBeNull()
    expect(resolveLocalFogPlan({ volumes: [] }).plan).toBeNull()
    expect(localFogSummary(null)).toBeNull()
  })

  it('resolves defaults and clamps per field without mutating input', () => {
    const record = hardSphere({ density: 99, softness: -1, scattering: 99, noiseScale: 0 })
    const { plan } = resolveLocalFogPlan({ volumes: [record], maxSamplesPerRay: 99 })
    expect(plan?.maxSamplesPerRay).toBe(LOCAL_FOG_MAX_SAMPLES_PER_RAY)
    expect(plan?.volumes[0]).toMatchObject({ density: 4, softness: 0, scattering: 4, noiseScale: 1.5 })
    expect(record.density).toBe(99)
    expect(planOf({ volumes: [hardSphere()] }).tier).toBe('marched')
  })

  it('drops invalid/disabled/duplicate volumes with report reasons', () => {
    const { plan, report } = resolveLocalFogPlan({
      volumes: [
        hardSphere({ id: 'off', enabled: false }),
        hardSphere({ id: 'bad-center', center: { x: Number.NaN, y: 0, z: 0 } }),
        hardSphere({ id: 'bad-radius', radius: 0 }),
        hardSphere({ id: 'dup' }),
        hardSphere({ id: 'dup' }),
        { id: 'bad-kind', kind: 'torus' } as unknown as LocalFogVolumeRecord,
        { id: 'bad-cone', kind: 'cone', apex: { x: 0, y: 0, z: 0 } },
      ],
    })
    expect(plan?.volumes.map((v) => v.id)).toEqual(['dup'])
    expect(report.requestedCount).toBe(7)
    expect(report.acceptedCount).toBe(1)
    expect(report.dropped.map((d) => d.id)).toEqual([
      'off',
      'bad-center',
      'bad-radius',
      'dup',
      'bad-kind',
      'bad-cone',
    ])
    expect(report.dropped[0]?.reason).toContain('disabled')
  })

  it('enforces the four-volume ceiling with explicit drops', () => {
    const volumes = [1, 2, 3, 4, 5].map((n) => hardSphere({ id: `bank-${n}` }))
    const { plan, report } = resolveLocalFogPlan({ volumes })
    expect(MAX_LOCAL_FOG_VOLUMES).toBe(4)
    expect(plan?.volumes).toHaveLength(4)
    expect(report.dropped).toEqual([
      expect.objectContaining({ id: 'bank-5', reason: expect.stringContaining('budget') }),
    ])
    expect(report.diagnostics).toContain(LOCAL_FOG_BUDGET_EXCEEDED)
  })

  it('shaft resolves geometry from the evaluated spot; unresolved lamps drop', () => {
    const plan = shaftPlan({ range: 100 })
    const shaft = plan.volumes[0]!
    expect(shaft.lampDerived).toBe(true)
    expect(shaft.center).toEqual([0, 0, 10])
    expect(shaft.direction).toEqual([0, 0, -1])
    expect(shaft.range).toBe(30) // clamped to lamp range
    expect(shaft.tintFromLamp).toBe(true)
    expect(shaft.tintLinear).toEqual([1, 0.8, 0.5])
    expect(plan.report.warnings.some((w) => w.includes('clamped'))).toBe(true)

    const truncated = shaftPlan({ range: 12 }).volumes[0]!
    expect(truncated.range).toBe(12)

    const missing = resolveLocalFogPlan({
      volumes: [{ id: 'shaft-x', kind: 'cone', lightId: 'nope' }],
    })
    expect(missing.plan).toBeNull()
    expect(missing.report.dropped[0]?.reason).toContain('unresolved')

    const point: ResolvedTypedLocalLight = {
      ...spotSlot({ id: 'pt', kind: 'point' }),
      innerAngleRadians: undefined,
      outerAngleRadians: undefined,
      cosInner: undefined,
      cosOuter: undefined,
    }
    const nonSpot = resolveLocalFogPlan(
      { volumes: [{ id: 'shaft-y', kind: 'cone', lightId: 'pt' }] },
      [point],
    )
    expect(nonSpot.plan).toBeNull()
    expect(nonSpot.report.dropped[0]?.reason).toContain('not a spot')
  })

  it('clone is deep; summary is bounded and complete', () => {
    const config: LocalFogVolumesConfig = { volumes: [hardSphere()], maxSamplesPerRay: 6 }
    const cloned = cloneLocalFogVolumesConfig(config)
    expect(cloned).toEqual(config)
    expect(cloned.volumes![0]).not.toBe(config.volumes![0])
    const summary = localFogSummary(planOf(config))!
    expect(summary).toMatchObject({
      active: true,
      volumeCount: 1,
      maxVolumes: 4,
      maxSamplesPerRay: 6,
      tier: 'marched',
    })
    expect(summary.volumes).toEqual([
      expect.objectContaining({ id: 'bank-1', kind: 'sphere', radius: 2, shaft: false }),
    ])
  })
})

describe('ray intervals: clipping, inside camera, all kinds', () => {
  const sphere = planOf({ volumes: [hardSphere()] }).volumes[0]!

  it('sphere hit, miss, and depth/clear clipping', () => {
    expect(localFogVolumeRayInterval(sphere, cam, plusX)).toEqual({
      start: 3,
      end: 7,
      length: 4,
    })
    expect(localFogVolumeRayInterval(sphere, cam, { x: 0, y: 1, z: 0 })).toBeNull()
    // Opaque depth inside the volume clips the exit exactly.
    expect(localFogVolumeRayInterval(sphere, cam, plusX, 0, 5)).toEqual({
      start: 3,
      end: 5,
      length: 2,
    })
    // Depth before entry: no interval.
    expect(localFogVolumeRayInterval(sphere, cam, plusX, 0, 2)).toBeNull()
    // Clear distance inside the volume clamps the entry.
    expect(localFogVolumeRayInterval(sphere, cam, plusX, 4, 100)).toEqual({
      start: 4,
      end: 7,
      length: 3,
    })
  })

  it('camera inside the volume clamps entry to zero (never negative)', () => {
    const inside = localFogVolumeRayInterval(sphere, { x: 0, y: 0, z: 0 }, plusX)
    expect(inside).toEqual({ start: 0, end: 2, length: 2 })
    const ray = evaluateLocalFogRay({
      plan: planOf({ volumes: [hardSphere()] }),
      camera: { x: 0, y: 0, z: 0 },
      direction: plusX,
      depth: 50,
    })
    expect(ray.segments[0]).toMatchObject({ start: 0, end: 2, length: 2 })
    expect(ray.summedOpticalDepth).toBeCloseTo(0.2, 12) // density 0.1 × radius 2
    expect(localFogPointInsideVolume(sphere, { x: 0, y: 0, z: 0 })).toBe(true)
    expect(localFogPointInsideVolume(sphere, { x: 3, y: 0, z: 0 })).toBe(false)
  })

  it('oriented box: 45° Y-rotation widens the X extent to √2·half', () => {
    const box = planOf({
      volumes: [
        {
          id: 'box-1',
          kind: 'box',
          center: { x: 0, y: 0, z: 0 },
          halfExtents: { x: 1, y: 1, z: 1 },
          rotation: { x: 0, y: Math.sin(Math.PI / 8), z: 0, w: Math.cos(Math.PI / 8) },
          density: 0.1,
          softness: 0,
          noiseAmount: 0,
        },
      ],
    }).volumes[0]!
    const iv = localFogVolumeRayInterval(box, { x: -3, y: 0, z: 0 }, plusX)!
    expect(iv.start).toBeCloseTo(3 - Math.SQRT2, 12)
    expect(iv.end).toBeCloseTo(3 + Math.SQRT2, 12)
    // Axis-aligned control: extent is exactly the half-extent.
    const flat = planOf({
      volumes: [
        {
          id: 'box-0',
          kind: 'box',
          center: { x: 0, y: 0, z: 0 },
          halfExtents: { x: 1, y: 1, z: 1 },
          density: 0.1,
          softness: 0,
          noiseAmount: 0,
        },
      ],
    }).volumes[0]!
    expect(localFogVolumeRayInterval(flat, { x: -3, y: 0, z: 0 }, plusX)).toEqual({
      start: 2,
      end: 4,
      length: 2,
    })
    // Ray parallel to a face outside the slab misses.
    expect(localFogVolumeRayInterval(flat, { x: -3, y: 2, z: 0 }, plusX)).toBeNull()
  })

  it('standalone cone: axial ray spans apex→cap; off-axis beyond the cap misses', () => {
    const cone = planOf({
      volumes: [
        {
          id: 'cone-1',
          kind: 'cone',
          apex: { x: 0, y: 0, z: 5 },
          direction: { x: 0, y: 0, z: -2 },
          outerAngleDegrees: 30,
          range: 10,
          density: 0.1,
          softness: 0,
          noiseAmount: 0,
        },
      ],
    }).volumes[0]!
    expect(cone.direction).toEqual([0, 0, -1]) // normalised at resolve
    const iv = localFogVolumeRayInterval(cone, { x: 0, y: 0, z: 10 }, { x: 0, y: 0, z: -1 })!
    expect(iv.start).toBeCloseTo(5, 12)
    expect(iv.end).toBeCloseTo(15, 12)
    // Parallel ray at x=8: cone radius at the cap is 10·tan30 ≈ 5.77 < 8.
    expect(
      localFogVolumeRayInterval(cone, { x: 8, y: 0, z: 10 }, { x: 0, y: 0, z: -1 }),
    ).toBeNull()
    // Camera inside the cone (mid-axis): entry clamps to zero.
    const inside = localFogVolumeRayInterval(
      cone,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -1 },
    )!
    expect(inside.start).toBe(0)
    expect(inside.end).toBeCloseTo(5, 12)
  })
})

describe('noise density, drift and edge softness', () => {
  it('hard uniform bank: density is exactly the authored value inside, 0 outside', () => {
    const v = planOf({ volumes: [hardSphere()] }).volumes[0]!
    expect(localFogDensityAt(v, { x: 0, y: 0, z: 0 })).toBeCloseTo(0.1, 15)
    expect(localFogDensityAt(v, { x: 5, y: 0, z: 0 })).toBe(0)
  })

  it('noise is deterministic, in range, and moves only with explicit drift×time', () => {
    const point = { x: 0.7, y: -1.2, z: 2.3 }
    const at = (t: number, drift: readonly [number, number, number]) =>
      localFogNoise01({ point, timeSeconds: t, drift, noiseScale: 1.5 })
    expect(at(1.5, [0.5, 0, 0])).toBe(at(1.5, [0.5, 0, 0])) // bit-identical repeat
    expect(at(0, [0.5, 0, 0])).toBe(at(99, [0, 0, 0])) // no drift ⇒ time cannot move it
    // Drift sweeps the lattice: some sampled point must change.
    let changed = false
    for (let i = 0; i < 40; i++) {
      const p = { x: i * 0.37, y: i * -0.11, z: i * 0.53 }
      const a = localFogNoise01({ point: p, timeSeconds: 0, drift: [1, 0.25, 0], noiseScale: 1.5 })
      const b = localFogNoise01({ point: p, timeSeconds: 2, drift: [1, 0.25, 0], noiseScale: 1.5 })
      expect(a).toBeGreaterThanOrEqual(0)
      expect(b).toBeLessThanOrEqual(1)
      if (a !== b) changed = true
    }
    expect(changed).toBe(true)
  })

  it('softness tapers the edge: centre full, near-boundary reduced, outside zero', () => {
    const v = planOf({ volumes: [hardSphere({ softness: 0.5 })] }).volumes[0]!
    expect(localFogEdgeFactor(v, { x: 0, y: 0, z: 0 })).toBe(1)
    const nearEdge = localFogEdgeFactor(v, { x: 1.8, y: 0, z: 0 }) // q = 0.9
    expect(nearEdge).toBeGreaterThan(0)
    expect(nearEdge).toBeLessThan(0.2)
    expect(localFogEdgeFactor(v, { x: 2, y: 0, z: 0 })).toBe(0)
    expect(localFogEdgeFactor(v, { x: 3, y: 0, z: 0 })).toBe(0)
  })
})

describe('ray evaluation: analytic exactness, budget, overlaps', () => {
  it('hard uniform sphere: τ = density·length exactly (marched and analytic agree)', () => {
    const plan = planOf({ volumes: [hardSphere()] })
    const marched = evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 100 })
    expect(marched.summedOpticalDepth).toBeCloseTo(0.4, 12)
    expect(marched.transmittance).toBeCloseTo(Math.exp(-0.4), 12)
    expect(marched.continuousCoverage).toBeCloseTo(1 - Math.exp(-0.4), 12)
    // White tint × scattering 1: inscatter saturates at (1 − T) per channel.
    expect(marched.inscattered[0]).toBeCloseTo(1 - Math.exp(-0.4), 12)
    expect(marched.samplesUsed).toBeLessThanOrEqual(LOCAL_FOG_MAX_SAMPLES_PER_RAY)
    expect(marched.samplesUsed).toBeGreaterThan(0)
    expect(marched.analyticIntervals).toBe(0)

    const analytic = evaluateLocalFogRay({
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      tier: 'analytic',
    })
    expect(analytic.summedOpticalDepth).toBeCloseTo(0.4, 12)
    expect(analytic.samplesUsed).toBe(0)
    expect(analytic.diagnostics).toContain(LOCAL_FOG_ANALYTIC_FALLBACK)
    expect(analytic.inscattered[0]).toBeCloseTo(marched.inscattered[0]!, 12)
  })

  it('opaque depth clips extinction; clear distance clips the entry', () => {
    const plan = planOf({ volumes: [hardSphere()] })
    const clipped = evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 5 })
    expect(clipped.segments[0]).toMatchObject({ start: 3, end: 5 })
    expect(clipped.summedOpticalDepth).toBeCloseTo(0.2, 12)
    const cleared = evaluateLocalFogRay({
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      clearDistance: 6,
    })
    expect(cleared.segments[0]).toMatchObject({ start: 6, end: 7 })
    expect(cleared.summedOpticalDepth).toBeCloseTo(0.1, 12)
    const beforeClear = evaluateLocalFogRay({
      plan,
      camera: cam,
      direction: plusX,
      depth: 4,
      clearDistance: 6,
    })
    expect(beforeClear.transmittance).toBe(1)
    expect(beforeClear.inscattered).toEqual([0, 0, 0])
  })

  it('intersecting banks sum extinction in ray order (segments sorted by start)', () => {
    const recordA = hardSphere({ id: 'a', density: 0.1, scattering: 0.5 })
    const recordB = hardSphere({
      id: 'b',
      center: { x: 1.5, y: 0, z: 0 },
      density: 0.2,
      tint: [0, 0, 0],
      scattering: 1,
    })
    const plan = planOf({ volumes: [recordB, recordA] }) // authored B-first on purpose
    const ray = evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 100 })
    expect(ray.segments.map((s) => s.volumeId)).toEqual(['a', 'b']) // ray order, not authored
    // τ = 0.1·4 (A diameter) + 0.2·4 (B diameter) = 1.2 exactly for hard uniform banks.
    expect(ray.summedOpticalDepth).toBeCloseTo(1.2, 12)
    expect(ray.transmittance).toBeCloseTo(Math.exp(-1.2), 12)
    // Inscatter lies strictly between black and the A-only value.
    expect(ray.inscattered[0]).toBeGreaterThan(0)
    expect(ray.inscattered[0]).toBeLessThan(0.5 * (1 - Math.exp(-1.2)))
    expect(ray.samplesUsed).toBeLessThanOrEqual(LOCAL_FOG_MAX_SAMPLES_PER_RAY)
  })

  it('sample budget is a hard per-ray ceiling; overrides clamp into it', () => {
    const volumes = [0, 1, 2, 3].map((n) =>
      hardSphere({ id: `bank-${n}`, center: { x: n * 1.2, y: 0, z: 0 }, noiseAmount: 0.5 }),
    )
    const plan = planOf({ volumes })
    const ray = evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 100 })
    expect(ray.samplesUsed).toBeLessThanOrEqual(8)
    const capped = evaluateLocalFogRay({
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      maxSamplesPerRay: 3,
    })
    expect(capped.samplesUsed).toBeLessThanOrEqual(3)
    const analytic = evaluateLocalFogRay({
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      maxSamplesPerRay: 99,
      tier: 'analytic',
    })
    expect(analytic.samplesUsed).toBe(0)
  })

  it('empty depth integrates the full finite volume (background-ready)', () => {
    const plan = planOf({ volumes: [hardSphere()] })
    const ray = evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: null })
    expect(ray.summedOpticalDepth).toBeCloseTo(0.4, 12)
  })
})

describe('spotlight shafts: cone gate, R08 blocking, animated aim', () => {
  const shaftCamera = { x: 0, y: 0, z: 20 }
  const shaftDir = { x: 0, y: 0, z: -1 }

  function blockedSetup() {
    const slot = spotSlot()
    const lamp = spotShadowLampFromLocal(slot)
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, lamp, [
      {
        id: 'blocker',
        triangles: boxSpotShadowTriangles([0, 0, 5], [1, 1, 1]),
      },
    ])
    const ctx = buildLocalFogLampContext(slot, atlas, { ...sampling })
    return { slot, atlas, ctx }
  }

  it('shaft terminates at the occluder (R08 visibility reused, no second query)', () => {
    const { ctx } = blockedSetup()
    const plan = shaftPlan()
    const contexts = new Map([['beam', ctx]])
    const blocked = evaluateLocalFogRay({
      plan,
      camera: shaftCamera,
      direction: shaftDir,
      depth: 45,
      lampContexts: contexts,
    })
    expect(blocked.summedOpticalDepth).toBeGreaterThan(0) // extinction still marches
    const blockedInscatter = blocked.inscattered[0]! + blocked.inscattered[1]! + blocked.inscattered[2]!
    expect(blockedInscatter).toBeGreaterThan(0) // pre-blocker segment still scatters

    // Same ray/depth without the shadow atlas (cone-only fallback) scatters more.
    const clearCtx = buildLocalFogLampContext(spotSlot(), null, { ...sampling })
    const clear = evaluateLocalFogRay({
      plan,
      camera: shaftCamera,
      direction: shaftDir,
      depth: 45,
      lampContexts: new Map([['beam', clearCtx]]),
    })
    const clearInscatter = clear.inscattered[0]! + clear.inscattered[1]! + clear.inscattered[2]!
    expect(blockedInscatter).toBeLessThan(clearInscatter * 0.9)
    expect(clear.diagnostics).toContain(SPOT_SHADOW_MAP_UNAVAILABLE)
    expect(blocked.diagnostics).not.toContain(SPOT_SHADOW_MAP_UNAVAILABLE)
  })

  it('no illumination outside the cone: lamp-lit bank inscatter is exactly 0', () => {
    const slot = spotSlot()
    const plan = planOf(
      {
        volumes: [
          {
            id: 'side-bank',
            kind: 'sphere',
            center: { x: 8, y: 0, z: 0 },
            radius: 1,
            density: 0.2,
            softness: 0,
            noiseAmount: 0,
            lightId: 'beam',
            tint: [255, 255, 255],
            scattering: 1,
          },
        ],
      },
      [slot],
    )
    const ctx = buildLocalFogLampContext(slot, null, { ...sampling })
    const ray = evaluateLocalFogRay({
      plan,
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      depth: 50,
      lampContexts: new Map([['beam', ctx]]),
    })
    expect(ray.summedOpticalDepth).toBeGreaterThan(0) // bank still extincts
    expect(ray.inscattered).toEqual([0, 0, 0]) // but scatters nothing outside the cone
  })

  it('missing lamp context falls back to snapshot cone gating with a diagnostic', () => {
    const plan = shaftPlan()
    const ray = evaluateLocalFogRay({
      plan,
      camera: shaftCamera,
      direction: shaftDir,
      depth: 45,
    })
    expect(ray.diagnostics).toContain(LOCAL_FOG_LAMP_CONTEXT_MISSING)
    expect(ray.inscattered[0]! + ray.inscattered[1]!).toBeGreaterThan(0)
  })

  it('animated aim follows the evaluated slot (geometry, range, intensity)', () => {
    const plan = shaftPlan() // resolved against the -Z slot
    const rayOf = (slot: ResolvedTypedLocalLight) =>
      evaluateLocalFogRay({
        plan,
        camera: shaftCamera,
        direction: shaftDir,
        depth: 45,
        lampContexts: localFogLampContexts([slot], null, { ...sampling }),
      })
    const onAim = rayOf(spotSlot())
    expect(onAim.summedOpticalDepth).toBeGreaterThan(0)
    // Aim swung 90° away: the same camera ray now misses the shaft entirely.
    const swung = rayOf(spotSlot({ direction: [-1, 0, 0] }))
    expect(swung.summedOpticalDepth).toBe(0)
    expect(swung.inscattered).toEqual([0, 0, 0])
    // Shortened range truncates the shaft segment along its axis.
    const short = rayOf(spotSlot({ range: 5 }))
    const shortLen = short.segments.reduce((sum, s) => sum + s.length, 0)
    expect(shortLen).toBeLessThanOrEqual(5 + 1e-9)
    expect(shortLen).toBeGreaterThan(0)
    // Zero intensity (keyed off) keeps extinction but silences inscatter.
    const dark = rayOf(spotSlot({ intensity: 0 }))
    expect(dark.summedOpticalDepth).toBeGreaterThan(0)
    expect(dark.inscattered).toEqual([0, 0, 0])
  })

  it('contexts helper skips non-spots and keys by light id', () => {
    const map = localFogLampContexts(
      [spotSlot(), { ...spotSlot({ id: 'pt' }), kind: 'point' as const }],
      null,
      { ...sampling },
    )
    expect([...map.keys()]).toEqual(['beam'])
  })

  it('plan sampling path: shadow plan sampling drives the gate (strength respected)', () => {
    const { plan: shadowPlan } = resolveSpotShadowPlan(
      [spotSlot()],
      [spotRecord({ shadowWeight: 0 })],
      { atlasSize: 128 },
    )
    expect(shadowPlan).toBeNull() // weight 0 never casts; gate falls back cone-only
    const weak = resolveSpotShadowPlan([spotSlot()], [spotRecord({ shadowWeight: 0.25 })], {
      atlasSize: 128,
    }).plan!
    const { ctx } = blockedSetup()
    const weakCtx = buildLocalFogLampContext(ctx.slot, ctx.atlas, weak.sampling)
    const plan = shaftPlan()
    const full = evaluateLocalFogRay({
      plan,
      camera: shaftCamera,
      direction: shaftDir,
      depth: 45,
      lampContexts: new Map([['beam', ctx]]),
    })
    const weakened = evaluateLocalFogRay({
      plan,
      camera: shaftCamera,
      direction: shaftDir,
      depth: 45,
      lampContexts: new Map([['beam', weakCtx]]),
    })
    const sum = (r: typeof full) => r.inscattered[0]! + r.inscattered[1]! + r.inscattered[2]!
    // Weaker shadow weight lets some blocked light back through.
    expect(sum(weakened)).toBeGreaterThan(sum(full))
  })
})

describe('determinism: repeat seeks bit-identical, no frame noise', () => {
  it('noisy drifted shaft scene repeats exactly, interleaved or not', () => {
    const slot = spotSlot()
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, spotShadowLampFromLocal(slot), [
      { id: 'blocker', triangles: boxSpotShadowTriangles([0, 0, 5], [1, 1, 1]) },
    ])
    const ctx = buildLocalFogLampContext(slot, atlas, { ...sampling })
    const plan = planOf(
      {
        volumes: [
          {
            id: 'shaft-1',
            kind: 'cone',
            lightId: 'beam',
            density: 0.12,
            softness: 0.3,
            noiseAmount: 0.6,
            noiseScale: 1.2,
          },
          hardSphere({ id: 'bank-1', noiseAmount: 0.5, driftX: 0.4 }),
        ],
      },
      [slot],
    )
    const input = {
      plan,
      camera: { x: 0, y: 0, z: 20 },
      direction: { x: 0, y: 0, z: -1 },
      depth: 45,
      timeSeconds: 1.25,
      lampContexts: new Map([['beam', ctx]]),
    }
    const first = evaluateLocalFogRay(input)
    // Interleave unrelated evaluations at other times/aims.
    evaluateLocalFogRay({ ...input, timeSeconds: 9 })
    evaluateLocalFogRay({ ...input, direction: { x: 1, y: 0, z: 0 } })
    for (let i = 0; i < 50; i++) {
      expect(evaluateLocalFogRay(input)).toEqual(first)
    }
    // Explicit time travel changes the drifted pattern (deterministically).
    const later = evaluateLocalFogRay({ ...input, timeSeconds: 2.25 })
    expect(later.inscattered).not.toEqual(first.inscattered)
    expect(evaluateLocalFogRay({ ...input, timeSeconds: 1.25 })).toEqual(first)
  })

  it('reverse seek restores the earlier aim result bit-for-bit', () => {
    const plan = shaftPlan()
    const rayOf = (slot: ResolvedTypedLocalLight) =>
      evaluateLocalFogRay({
        plan,
        camera: { x: 0, y: 0, z: 20 },
        direction: { x: 0, y: 0, z: -1 },
        depth: 45,
        lampContexts: localFogLampContexts([slot], null, { ...sampling }),
      })
    const a = rayOf(spotSlot())
    rayOf(spotSlot({ direction: [-1, 0, 0] }))
    expect(rayOf(spotSlot())).toEqual(a)
  })
})

describe('surface composition: R06-consistent ordered coverage', () => {
  it('zero fog returns the scene verbatim; saturated fog returns the inscatter', () => {
    const plan = planOf({ volumes: [hardSphere({ density: 0 })] })
    const clear = applyLocalFogToSurface({
      sceneRgb: [0.8, 0.4, 0.2],
      alpha: 1,
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      threshold: 0.31,
    })
    expect(clear.rgb).toEqual([0.8, 0.4, 0.2])
    expect(clear.coverage).toBe(0)

    const dense = planOf({ volumes: [hardSphere({ density: 4 })] })
    const saturated = applyLocalFogToSurface({
      sceneRgb: [0.8, 0.4, 0.2],
      alpha: 1,
      plan: dense,
      camera: cam,
      direction: plusX,
      depth: 100,
      threshold: 0.31,
    })
    expect(saturated.coverage).toBeGreaterThan(0.999999) // τ=16 ⇒ a = 1−e⁻¹⁶ ≈ 1
    expect(saturated.rgb[0]).toBeCloseTo(saturated.rgb[1]!, 6) // white tint channels equal (scene residual ~1e-8)
    expect(saturated.rgb[0]!).toBeGreaterThan(0.9)
  })

  it('alpha preserved; premultiplied edges scale linearly', () => {
    const plan = planOf({ volumes: [hardSphere()] })
    const base = {
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      threshold: 0.42,
    }
    const full = applyLocalFogComposite({
      sceneRgb: [1, 1, 1],
      alpha: 1,
      ray: evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 100 }),
      threshold: 0.42,
    })
    const half = applyLocalFogComposite({
      sceneRgb: [1, 1, 1],
      alpha: 0.5,
      ray: evaluateLocalFogRay({ plan, camera: cam, direction: plusX, depth: 100 }),
      threshold: 0.42,
    })
    expect(half.alpha).toBe(0.5)
    expect(half.premultiplied[0]).toBeCloseTo(full.premultiplied[0]! * 0.5, 12)
    expect(applyLocalFogToSurface({ sceneRgb: [1, 1, 1], alpha: 0.5, ...base }).alpha).toBe(0.5)
  })

  it('R06 record supplies levels/strength when present (consistent coverage)', () => {
    const plan = planOf({ volumes: [hardSphere()], levels: 4, orderedStrength: 0 })
    const fog = resolveOrderedFog({ levels: 2, orderedStrength: 1 })!
    const withFog = applyLocalFogToSurface({
      sceneRgb: [1, 1, 1],
      alpha: 1,
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      threshold: 0.42,
      fog,
    })
    const without = applyLocalFogToSurface({
      sceneRgb: [1, 1, 1],
      alpha: 1,
      plan,
      camera: cam,
      direction: plusX,
      depth: 100,
      threshold: 0.42,
    })
    // Plan strength 0 ⇒ purely continuous coverage; R06 strength 1 ⇒ ordered levels.
    expect(without.coverage).toBe(without.continuousCoverage)
    expect(withFog.coverage).toBeLessThanOrEqual(1)
    expect(withFog.coverage).not.toBe(without.coverage)
    // Surface-point convenience agrees with the explicit ray form.
    const atPoint = applyLocalFogAtSurfacePoint({
      sceneRgb: [1, 1, 1],
      alpha: 1,
      plan,
      camera: cam,
      surfaceWorldPosition: { x: 10, y: 0, z: 0 },
      threshold: 0.42,
    })
    expect(atPoint.continuousCoverage).toBe(without.continuousCoverage)
  })
})

describe('local-fog property lanes (vfx per-volume + project globals)', () => {
  function lane(
    targetKind: PropertyLane['targetKind'],
    targetId: string,
    property: string,
    keys: PropertyLane['keys'],
  ): PropertyLane {
    return { targetKind, targetId, property, keys }
  }

  it('composes with R06/R05/R02 registries without collision', () => {
    expect(() => createLocalFogPropertyRegistry(MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)).not.toThrow()
    expect(() => createLocalFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY)).not.toThrow()
    expect(() =>
      createLocalFogPropertyRegistry(CINEMATIC_PROPERTY_REGISTRY),
    ).not.toThrow()
    expect(() =>
      createLocalFogPropertyRegistry(createCinematicPropertyRegistry()),
    ).not.toThrow()
    expect(() =>
      createLocalFogPropertyRegistry(createOrderedFogPropertyRegistry()),
    ).not.toThrow()
  })

  it('samples, merges range/softness/enabled, and drives resolution', () => {
    const registry = createLocalFogPropertyRegistry()
    const document = createProject({
      id: 'p-local-fog',
      name: 'LocalFog',
      materials: [{ id: 'mat-1', name: 'M', color: [255, 255, 255, 255] }],
    })
    // Any vfx id resolves at the lane layer; unknown-to-config ids are
    // then ignored at merge time (asserted below via the ghost lane).
    const isShaft = (kind: string) => kind === 'vfx'
    const base: LocalFogVolumesConfig = {
      volumes: [
        { id: 'shaft-1', kind: 'cone', lightId: 'beam', density: 0.1, range: 20, softness: 0.25 },
      ],
    }
    const tracks = resolvePropertyTracks(
      document,
      {
        id: 'clip-1',
        name: 'Clip',
        endFrame: 48,
        tracks: [],
        propertyTracks: [
          lane('vfx', 'shaft-1', 'localFogRange', [
            { frame: 0, value: 20 },
            { frame: 24, value: 8 },
          ]),
          lane('vfx', 'shaft-1', 'localFogSoftness', [{ frame: 0, value: 0.6 }]),
          lane('vfx', 'shaft-1', 'localFogDensity', [{ frame: 0, value: 0.3 }]),
          lane('vfx', 'ghost', 'localFogEnabled', [{ frame: 0, value: false }]),
          lane('project', 'project', 'localFogTier', [{ frame: 0, value: 'analytic' }]),
        ],
      } as never,
      { registry, targetExists: isShaft },
    )
    const early = samplePropertyTracks(tracks, 0)
    const mergedEarly = mergeLocalFogOverlay(base, early)!
    expect(mergedEarly.volumes![0]).toMatchObject({ range: 20, softness: 0.6, density: 0.3 })
    expect(mergedEarly.tier).toBe('analytic')
    expect(base.volumes![0]).toMatchObject({ range: 20, density: 0.1 }) // base untouched
    expect(localFogUnknownVolumeIds(base, early)).toEqual(['ghost'])

    const mid = samplePropertyTracks(tracks, 24)
    const merged = mergeLocalFogOverlay(base, mid)!
    expect(merged.volumes![0]!.range).toBe(8) // keyed range truncation follows the lane
    const resolved = resolveLocalFogPlan(merged, [spotSlot()])
    expect(resolved.plan?.volumes[0]).toMatchObject({ range: 8, density: 0.3, softness: 0.6 })
    expect(resolved.plan?.tier).toBe('analytic')

    // Disabling the only volume leaves no plan (legacy).
    const offTracks = resolvePropertyTracks(
      document,
      {
        id: 'clip-2',
        name: 'Clip2',
        endFrame: 48,
        tracks: [],
        propertyTracks: [
          lane('vfx', 'shaft-1', 'localFogEnabled', [{ frame: 0, value: false }]),
        ],
      } as never,
      { registry, targetExists: isShaft },
    )
    const offMerged = mergeLocalFogOverlay(base, samplePropertyTracks(offTracks, 0))!
    expect(resolveLocalFogPlan(offMerged, [spotSlot()]).plan).toBeNull()

    // No lanes + no base stays legacy null.
    expect(mergeLocalFogOverlay(null, samplePropertyTracks([], 0))).toBeNull()
  })
})

describe('uniform packing, GLSL mirror, rig/state wiring', () => {
  it('packs a plan and inactive defaults; budget matches the ceiling contract', () => {
    const plan = shaftPlan()
    const pack = localFogUniformPack(plan, { lampSlotByLightId: new Map([['beam', 0]]) })
    expect(pack.active).toBe(1)
    expect(pack.count).toBe(1)
    expect(pack.paramsA).toEqual([8, 0, 4, 0.9])
    expect(pack.centerDensity[0]).toEqual([0, 0, 10, 0.1])
    expect(pack.shape[0]).toEqual([30, Math.cos(30 * DEG), Math.tan(30 * DEG), 0])
    expect(pack.tintKind[0]![3]).toBe(3) // cone kind code
    expect(pack.noiseLampSlot[0]).toEqual([1.5, 0, 1, 0]) // shaft fixture sets noiseAmount 0
    expect(pack.lampPosition[0]).toEqual([0, 0, 10])
    const inactive = localFogUniformPack(null)
    expect(inactive.active).toBe(0)
    expect(inactive.count).toBe(0)
    expect(inactive.quat[0]).toEqual([0, 0, 0, 1])
    expect(localFogShaderBudget()).toEqual({
      uniformVectors: 41,
      maxVolumes: 4,
      maxSamplesPerRay: 8,
    })
  })

  it('GLSL carries marker, interval/march/fallback/gate functions, balanced braces', () => {
    expect(LOCAL_FOG_GLSL).toContain(LOCAL_FOG_SHADER_MARKER)
    expect(LOCAL_FOG_GLSL).toContain('localFogEvaluateRay(')
    expect(LOCAL_FOG_GLSL).toContain('localFogConeInterval(')
    expect(LOCAL_FOG_GLSL).toContain('localFogDensityAt(')
    expect(LOCAL_FOG_GLSL).toContain('localFogNoise01(')
    expect(LOCAL_FOG_GLSL).toContain('typedSpotCone(')
    expect(LOCAL_FOG_GLSL).toContain('spotShadowVisibilityForSlot(')
    expect(LOCAL_FOG_GLSL).toContain('for (int k = 0; k < 8; k++)')
    expect(LOCAL_FOG_GLSL).toContain('Analytic fallback')
    const open = (LOCAL_FOG_GLSL.match(/\{/g) ?? []).length
    const close = (LOCAL_FOG_GLSL.match(/\}/g) ?? []).length
    expect(open).toBe(close)
  })

  it('legacy rigs resolve no local fog; rig option resolves shafts from typed records', () => {
    expect(resolveLightingRig(undefined).localFog ?? null).toBeNull()
    const rig = resolveLightingRig(undefined, {
      typedLights: [spotRecord()],
      localFog: { volumes: [{ id: 'shaft-1', kind: 'cone', lightId: 'beam', density: 0.1 }] },
    })
    expect(rig.localFog?.volumes[0]).toMatchObject({
      id: 'shaft-1',
      lampDerived: true,
      center: [0, 0, 10],
    })
    const legacy = resolveLightingRig(undefined, { typedLights: [spotRecord()] })
    expect(legacy.localFog ?? null).toBeNull()
  })

  it('state: inactive defaults, setRig packing/clearing, rig-less setters sanitize', () => {
    const lighting = createDitheredLightingState(true)
    expect(lighting.uLocalFogActive.value).toBe(0)
    expect(lighting.uLocalFogScreenHeight.value).toBe(0)
    expect(lighting.uLocalFogPixelRatio.value).toBe(1)
    expect(lighting.uLocalFogTime.value).toBe(0)

    const rig = resolveLightingRig(undefined, {
      typedLights: [spotRecord()],
      localFog: { volumes: [{ id: 'shaft-1', kind: 'cone', lightId: 'beam', density: 0.1 }] },
    })
    lighting.setRig(rig)
    expect(lighting.uLocalFogActive.value).toBe(1)
    expect(lighting.uLocalFogCount.value).toBe(1)
    expect(lighting.uLocalFogCenterDensity.value[0]!.w).toBeCloseTo(0.1, 12)
    expect(lighting.uLocalFogNoiseLampSlot.value[0]!.w).toBe(0) // typed slot 0
    // Frame state survives rig changes (host state, not rig state).
    lighting.setLocalFogScreenHeight(720)
    lighting.setLocalFogPixelRatio(2)
    lighting.setLocalFogTime(2.5)
    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uLocalFogActive.value).toBe(0)
    expect(lighting.uLocalFogScreenHeight.value).toBe(720)
    expect(lighting.uLocalFogPixelRatio.value).toBe(2)
    expect(lighting.uLocalFogTime.value).toBe(2.5)

    // Rig-less setter resolves configs against supplied lamps and sanitizes.
    lighting.setLocalFog(
      { volumes: [{ id: 'shaft-1', kind: 'cone', lightId: 'beam', density: 0.2 }] },
      [spotSlot()],
    )
    expect(lighting.uLocalFogActive.value).toBe(1)
    expect(lighting.uLocalFogCenterDensity.value[0]!.w).toBeCloseTo(0.2, 12)
    lighting.setLocalFogTime(Number.NaN)
    expect(lighting.uLocalFogTime.value).toBe(0)
    lighting.setLocalFogPixelRatio(0)
    expect(lighting.uLocalFogPixelRatio.value).toBe(1)
    lighting.setLocalFog(null)
    expect(lighting.uLocalFogActive.value).toBe(0)
  })

  it('materials share local-fog uniforms; shader carries the gated branch after R06', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(
      resolveLightingRig(undefined, {
        typedLights: [spotRecord()],
        localFog: { volumes: [{ id: 'shaft-1', kind: 'cone', lightId: 'beam' }] },
      }),
    )
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    expect(material.uniforms.uLocalFogActive.value).toBe(lighting.uLocalFogActive.value)
    expect(material.uniforms.uLocalFogCenterDensity.value).toBe(
      lighting.uLocalFogCenterDensity.value,
    )
    const fragment = material.fragmentShader
    expect(fragment).toContain('uniform float uLocalFogActive;')
    expect(fragment).toContain('uniform vec4 uLocalFogCenterDensity[4];')
    expect(fragment).toContain(LOCAL_FOG_SHADER_MARKER)
    expect(fragment).toContain('if (uLocalFogActive > 0.5)')
    expect(fragment).toContain('localFogEvaluateRay(')
    expect(fragment).toContain('orderedFogMixedCoverage(')
    // Helper defined before main; branch before final output, after R06.
    expect(fragment.indexOf('vec4 localFogEvaluateRay(')).toBeLessThan(fragment.indexOf('void main()'))
    const branchAt = fragment.indexOf('if (uLocalFogActive > 0.5)')
    const outAt = fragment.indexOf('gl_FragColor = vec4(litFinalColor, effAlpha);')
    expect(branchAt).toBeGreaterThan(fragment.indexOf('void main()'))
    expect(branchAt).toBeLessThan(outAt)
    expect(fragment.indexOf('if (uOrderedFogActive > 0.5)')).toBeLessThan(branchAt)
    // Legacy final colour/out lines verbatim (inactive path).
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    expect(fragment).toContain('gl_FragColor = vec4(litFinalColor, effAlpha);')
  })
})

describe('R07 wiring seams (3.20): merged registry, range increase, hand-built clamp', () => {
  it('merged local-fog registry carries fog + local-fog lanes (composition seam)', () => {
    expect(() => createMergedLocalFogPropertyRegistry()).not.toThrow()
    const registry = MERGED_LOCAL_FOG_PROPERTY_REGISTRY
    expect(propertyDescriptorFor('vfx', 'localFogDensity', registry)).toBeDefined()
    expect(propertyDescriptorFor('vfx', 'localFogRange', registry)).toBeDefined()
    expect(propertyDescriptorFor('project', 'localFogTier', registry)).toBeDefined()
    expect(propertyDescriptorFor('project', 'localFogMaxSamples', registry)).toBeDefined()
    // R06 fog lanes ride the same merged registry (sceneRender pattern).
    expect(propertyDescriptorFor('project', 'fogDensity', registry)).toBeDefined()
  })

  it('range increase re-resolves: context slot range extends a snapshot-range shaft, authored truncation stays', () => {
    const camera = { x: 0, y: 0, z: 20 }
    const direction = { x: 0, y: 0, z: -1 }
    const totalLength = (plan: ResolvedLocalFogPlan, slot: ResolvedTypedLocalLight) =>
      evaluateLocalFogRay({
        plan,
        camera,
        direction,
        depth: 45,
        lampContexts: localFogLampContexts([slot], null, { ...sampling }),
      }).segments.reduce((sum, s) => sum + s.length, 0)

    // Resolved against a 10 m lamp with no authored override: the
    // plan snapshot range is 10, but a later 30 m slot must extend it.
    const snapshotPlan = planOf(
      {
        volumes: [
          {
            id: 'shaft-1',
            kind: 'cone',
            lightId: 'beam',
            density: 0.1,
            softness: 0,
            noiseAmount: 0,
          },
        ],
      },
      [spotSlot({ range: 10 })],
    )
    expect(snapshotPlan.volumes[0]!.range).toBe(10)
    expect(totalLength(snapshotPlan, spotSlot({ range: 10 }))).toBeCloseTo(10, 9)
    expect(totalLength(snapshotPlan, spotSlot({ range: 30 }))).toBeCloseTo(30, 9)

    // An authored truncation below the snapshot lamp range stays a
    // truncation even when the live lamp range grows past it.
    const truncatedPlan = planOf(
      {
        volumes: [
          {
            id: 'shaft-1',
            kind: 'cone',
            lightId: 'beam',
            density: 0.1,
            softness: 0,
            noiseAmount: 0,
            range: 8,
          },
        ],
      },
      [spotSlot({ range: 30 })],
    )
    expect(truncatedPlan.volumes[0]!.range).toBe(8)
    expect(totalLength(truncatedPlan, spotSlot({ range: 60 }))).toBeCloseTo(8, 9)
    // ...and a live range shrink still clamps the truncation.
    expect(totalLength(truncatedPlan, spotSlot({ range: 5 }))).toBeCloseTo(5, 9)
  })

  it('hand-built plan passthrough clamps samples/levels/strength in the lighting writer', () => {
    const lighting = createDitheredLightingState(true)
    const handBuilt: ResolvedLocalFogPlan = {
      ...shaftPlan(),
      maxSamplesPerRay: 99,
      levels: 99,
      orderedStrength: 7,
    }
    // Resolved-plan passthrough (setLocalFog discriminator path).
    lighting.setLocalFog(handBuilt)
    expect(lighting.uLocalFogParamsA.value.x).toBe(8)
    expect(lighting.uLocalFogParamsA.value.z).toBe(32)
    expect(lighting.uLocalFogParamsA.value.w).toBe(1)

    // Rig passthrough (setRig) clamps the same way.
    lighting.setLocalFog(null)
    lighting.setRig({ ...resolveLightingRig(undefined), localFog: handBuilt })
    expect(lighting.uLocalFogParamsA.value.x).toBe(8)
    expect(lighting.uLocalFogParamsA.value.z).toBe(32)
    expect(lighting.uLocalFogParamsA.value.w).toBe(1)

    // Non-finite hand-built values read as the library defaults.
    lighting.setLocalFog({
      ...shaftPlan(),
      maxSamplesPerRay: Number.NaN,
      levels: Number.NaN,
      orderedStrength: Number.NaN,
    })
    expect(lighting.uLocalFogParamsA.value.x).toBe(8)
    expect(lighting.uLocalFogParamsA.value.z).toBe(4)
    expect(lighting.uLocalFogParamsA.value.w).toBe(0.9)
  })
})
