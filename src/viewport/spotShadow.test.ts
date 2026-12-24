import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  MAX_SHADOWED_SPOT_LIGHTS,
  SPOT_SHADOW_ATLAS_SIZE,
  SPOT_SHADOW_GLSL,
  SPOT_SHADOW_MAP_UNAVAILABLE,
  SPOT_SHADOW_PCF_TAPS,
  SPOT_SHADOW_SHADER_MARKER,
  SPOT_SHADOW_TYPED_DIFFUSE_ANCHOR,
  SPOT_SHADOW_TYPED_SPECULAR_ANCHOR,
  applySpotShadowToTypedGlsl,
  boxSpotShadowTriangles,
  computeSpotShadowBias,
  createSpotShadowAtlas,
  evaluateSpotShadowScattering,
  hashSpotShadowTriangles,
  invalidateSpotShadowAtlas,
  renderSpotShadowDepth,
  resolveSpotShadowPlan,
  sampleSpotShadowVisibility,
  shadowFlagsFromEvaluatedRig,
  shadowFlagsFromRecords,
  spotShadowAtlasToTexture,
  spotShadowCacheKey,
  spotShadowLampFromLocal,
  spotShadowLightBasis,
  spotShadowShaderBudget,
  spotShadowVisibilityForPlan,
  trianglesFromBufferGeometry,
  updateSpotShadowAtlasTexture,
  type SpotShadowCaster,
  type SpotShadowLamp,
  type SpotShadowSamplingParams,
} from './spotShadow'
import { TYPED_LIGHT_MAIN_GLSL, type ResolvedTypedLocalLight } from './typedLightShading'
import type { TypedLightRecord } from '../editor/typedLights'

const DEG = Math.PI / 180

function spotSlot(overrides: Partial<ResolvedTypedLocalLight> = {}): ResolvedTypedLocalLight {
  return {
    id: 'scan',
    kind: 'spot',
    color: [1, 1, 1],
    position: [0, 6, 8],
    direction: [0, -0.6, -0.8],
    right: [0, 0, 0],
    up: [0, 0, 0],
    intensity: 3,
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
    id: 'scan',
    kind: 'spot',
    parentNodeId: null,
    position: { x: 0, y: 6, z: 8 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true,
    intensity: 3,
    color: [255, 255, 255],
    range: 30,
    innerAngleDegrees: 15,
    outerAngleDegrees: 30,
    shadowEnabled: true,
    ...overrides,
  } as TypedLightRecord
}

function caster(id: string, center: [number, number, number], half: [number, number, number]): SpotShadowCaster {
  return { id, triangles: boxSpotShadowTriangles(center, half) }
}

/** Stepped hull: lower deck top y=0 (x -4..4), raised step top y=1 (x -4..1). */
function hullCasters(): SpotShadowCaster[] {
  return [
    caster('hull-lower', [0, -1, 0], [4, 1, 4]),
    caster('hull-step', [-1.5, 0.5, 0], [2.5, 0.5, 4]),
  ]
}

/** Occluder centred on the lamp→(2.5,0,0) ray, or moved aside. */
function occluderCasters(moved: boolean): SpotShadowCaster {
  return caster('occluder', moved ? [4.25, 3, 4] : [1.25, 3, 4], [0.8, 0.8, 0.8])
}

function planFor(size = 128) {
  const { plan } = resolveSpotShadowPlan([spotSlot()], [spotRecord()], { atlasSize: size })
  if (plan === null) throw new Error('expected a shadow plan')
  return plan
}

const lowerPoint = { position: { x: 2.5, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } }
const stepPoint = { position: { x: -2, y: 1, z: 0 }, normal: { x: 0, y: 1, z: 0 } }

describe('spot shadow plan (R08 budget + selection)', () => {
  it('selects the first shadow-casting spot and reports over-budget spots', () => {
    const first = spotSlot({ id: 'scan-a' })
    const second = spotSlot({ id: 'scan-b', position: [5, 6, 8] })
    const { plan, report } = resolveSpotShadowPlan(
      [first, second],
      [spotRecord({ id: 'scan-a' }), spotRecord({ id: 'scan-b', position: { x: 5, y: 6, z: 8 } })],
    )
    expect(plan?.lightId).toBe('scan-a')
    expect(plan?.slotIndex).toBe(0)
    expect(report.candidateCount).toBe(2)
    expect(report.droppedOverBudget).toEqual([
      expect.objectContaining({ id: 'scan-b', reason: expect.stringContaining('budget') }),
    ])
    expect(MAX_SHADOWED_SPOT_LIGHTS).toBe(1)
  })

  it('no shadow flags, zero weight, and non-spot lamps cast nothing (legacy)', () => {
    expect(resolveSpotShadowPlan([spotSlot()], []).plan).toBeNull()
    expect(resolveSpotShadowPlan([spotSlot()], [spotRecord({ shadowEnabled: false })]).plan).toBeNull()
    expect(resolveSpotShadowPlan([spotSlot()], [spotRecord({ shadowWeight: 0 })]).plan).toBeNull()
    const point: ResolvedTypedLocalLight = {
      ...spotSlot({ id: 'pt', kind: 'point' }),
      innerAngleRadians: undefined, outerAngleRadians: undefined, cosInner: undefined, cosOuter: undefined,
    }
    const { plan, report } = resolveSpotShadowPlan(
      [point],
      [{ ...spotRecord({ id: 'pt' }), kind: 'point' } as TypedLightRecord],
    )
    expect(plan).toBeNull()
    expect(report.skipped).toEqual([expect.objectContaining({ id: 'pt', reason: expect.stringContaining('spot') })])
  })

  it('clamps atlas size and spot budget to the bounded ceilings with warnings', () => {
    const { plan, report } = resolveSpotShadowPlan([spotSlot()], [spotRecord()], {
      atlasSize: 2048,
      maxShadowedSpots: 4,
    })
    expect(plan?.atlasSize).toBe(SPOT_SHADOW_ATLAS_SIZE)
    expect(report.warnings.some((w) => w.includes('512'))).toBe(true)
    expect(report.warnings.some((w) => w.includes('budget'))).toBe(true)
    const budget = spotShadowShaderBudget()
    expect(budget.maxShadowedSpots).toBe(1)
    expect(budget.atlasTexels).toBe(512 * 512)
  })

  it('carries strength from shadowWeight and defaults softness', () => {
    const { plan } = resolveSpotShadowPlan([spotSlot()], [spotRecord({ shadowWeight: 0.5 })])
    expect(plan?.sampling.strength).toBe(0.5)
    expect(plan?.sampling.softness).toBeCloseTo(0.35, 12)
    expect(plan?.sampling.radiusTexels).toBeCloseTo(0.35 * 4, 12)
    expect(plan?.lamp.nearMeters).toBeGreaterThan(0)
    expect(plan?.lamp.nearMeters).toBeLessThan(plan!.lamp.range)
  })

  it('evaluated-rig flags honour worldPoseResolved (unresolved parents never cast)', () => {
    const rig = {
      lights: [
        { id: 'ok', worldPoseResolved: true, record: { shadowEnabled: true, shadowWeight: 0.75 } },
        { id: 'bad', worldPoseResolved: false, record: { shadowEnabled: true } },
      ],
    }
    const flags = shadowFlagsFromEvaluatedRig(rig)
    expect(flags.get('ok')).toEqual({ shadowEnabled: true, shadowWeight: 0.75 })
    expect(flags.has('bad')).toBe(false)
    const { plan } = resolveSpotShadowPlan(
      [spotSlot({ id: 'ok' }), spotSlot({ id: 'bad' })],
      flags,
    )
    expect(plan?.lightId).toBe('ok')
    expect(plan?.slotIndex).toBe(0)
    expect(shadowFlagsFromRecords([spotRecord()]).get('scan')).toEqual({ shadowEnabled: true })
  })

  it('lamp descriptor comes from the resolved slot (world pose already applied)', () => {
    const lamp = spotShadowLampFromLocal(spotSlot())
    expect(lamp.position).toEqual([0, 6, 8])
    expect(lamp.direction).toEqual([0, -0.6, -0.8])
    expect(lamp.outerAngleRadians).toBeCloseTo(30 * DEG, 12)
    expect(lamp.range).toBe(30)
  })
})

describe('light basis (CPU/GLSL shared construction)', () => {
  it('is orthonormal for axial, polar and diagonal forwards', () => {
    for (const fwd of [[0, 0, -1], [0, -1, 0], [0, 1, 0], [1, 0, 0], [0.577, 0.577, 0.577]] as const) {
      const { forward, right, up } = spotShadowLightBasis([...fwd] as [number, number, number])
      const len = (v: readonly number[]) => Math.hypot(...v)
      const dot = (a: readonly number[], b: readonly number[]) =>
        a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
      expect(len(forward)).toBeCloseTo(1, 9)
      expect(len(right)).toBeCloseTo(1, 9)
      expect(len(up)).toBeCloseTo(1, 9)
      expect(dot(forward, right)).toBeCloseTo(0, 9)
      expect(dot(forward, up)).toBeCloseTo(0, 9)
      expect(dot(right, up)).toBeCloseTo(0, 9)
    }
  })

  it('is deterministic across calls', () => {
    const a = spotShadowLightBasis([0.3, -0.8, 0.52])
    const b = spotShadowLightBasis([0.3, -0.8, 0.52])
    expect(a).toEqual(b)
  })
})

describe('bias formula', () => {
  const sampling: Pick<SpotShadowSamplingParams, 'biasScale' | 'normalBiasScale' | 'baseBiasMeters'> = {
    biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0,
  }

  it('grows toward grazing angles and with texel size', () => {
    const frontal = computeSpotShadowBias({ forwardDepthMeters: 10, tanOuter: Math.tan(30 * DEG), atlasSize: 128, ndl: 1, sampling })
    const grazing = computeSpotShadowBias({ forwardDepthMeters: 10, tanOuter: Math.tan(30 * DEG), atlasSize: 128, ndl: 0, sampling })
    expect(grazing.normalBiasMeters).toBeGreaterThan(frontal.normalBiasMeters)
    expect(grazing.depthBiasMeters).toBeGreaterThan(frontal.depthBiasMeters)
    expect(frontal.texelWorldMeters).toBeCloseTo((2 * 10 * Math.tan(30 * DEG)) / 128, 12)
    expect(frontal.depthBiasMeters).toBeCloseTo(frontal.texelWorldMeters * 0.5, 12)
    const far = computeSpotShadowBias({ forwardDepthMeters: 20, tanOuter: Math.tan(30 * DEG), atlasSize: 128, ndl: 1, sampling })
    expect(far.texelWorldMeters).toBeCloseTo(2 * frontal.texelWorldMeters, 12)
  })

  it('zero scales produce zero bias (acne control)', () => {
    const bias = computeSpotShadowBias({
      forwardDepthMeters: 10, tanOuter: 0.6, atlasSize: 64, ndl: 0.2,
      sampling: { biasScale: 0, normalBiasScale: 0, baseBiasMeters: 0 },
    })
    expect(bias.normalBiasMeters).toBe(0)
    expect(bias.depthBiasMeters).toBe(0)
  })
})

describe('depth render: moving occluder on a stepped hull', () => {
  it('blocks the lower deck point, leaves the raised step lit, then clears when moved', () => {
    const plan = planFor(128)
    const atlas = createSpotShadowAtlas(plan.atlasSize)
    const casters = [...hullCasters(), occluderCasters(false)]
    const first = renderSpotShadowDepth(atlas, plan.lamp, casters)
    expect(first.rendered).toBe(true)
    expect(atlas.renderCount).toBe(1)

    const blocked = spotShadowVisibilityForPlan(atlas, plan, lowerPoint)
    expect(blocked.rawVisibility).toBeLessThan(0.1)
    expect(blocked.visibility).toBeLessThan(0.1)
    expect(blocked.diagnostic).toBeUndefined()
    // Raised step is outside the occluder's shadow: different energy on the two faces.
    const step = spotShadowVisibilityForPlan(atlas, plan, stepPoint)
    expect(step.visibility).toBeGreaterThan(0.9)

    // Move the occluder aside: the same deck point lights up.
    const moved = renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(true)])
    expect(moved.rendered).toBe(true)
    expect(atlas.renderCount).toBe(2)
    expect(spotShadowVisibilityForPlan(atlas, plan, lowerPoint).visibility).toBeGreaterThan(0.9)
  })

  it('renders the bounded 512² atlas by default and blocks at full size', () => {
    const { plan } = resolveSpotShadowPlan([spotSlot()], [spotRecord()])
    expect(plan?.atlasSize).toBe(512)
    const atlas = createSpotShadowAtlas()
    expect(atlas.size).toBe(512)
    expect(atlas.depth.length).toBe(512 * 512)
    renderSpotShadowDepth(atlas, plan!.lamp, [...hullCasters(), occluderCasters(false)])
    expect(spotShadowVisibilityForPlan(atlas, plan!, lowerPoint).visibility).toBeLessThan(0.1)
  })

  it('no self-shadow acne on the hull faces (bias on), acne appears with bias off', () => {
    const plan = planFor(64)
    const atlas = createSpotShadowAtlas(64)
    renderSpotShadowDepth(atlas, plan.lamp, hullCasters())
    const points: Array<{ position: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number } }> = []
    // Exposed lower deck at y=0, clear of the raised step's own shadow
    // (which falls near x≈1.2): x ≥ 2.0 keeps margin from that boundary.
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 9; j++) {
        points.push({
          position: { x: 2.0 + i * 0.37, y: 0, z: -3.6 + j * 0.79 },
          normal: { x: 0, y: 1, z: 0 },
        })
      }
    }
    // … and the raised step top at y=1 (x -4..1).
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 9; j++) {
        points.push({
          position: { x: -3.7 + i * 0.61, y: 1, z: -3.6 + j * 0.79 },
          normal: { x: 0, y: 1, z: 0 },
        })
      }
    }
    for (const point of points) {
      expect(spotShadowVisibilityForPlan(atlas, plan, point).visibility).toBe(1)
    }
    const unbiased: SpotShadowSamplingParams = { ...plan.sampling, biasScale: 0, normalBiasScale: 0, baseBiasMeters: 0 }
    const acne = points.some(
      (point) => sampleSpotShadowVisibility(atlas, plan.lamp, point, unbiased).visibility < 1,
    )
    expect(acne).toBe(true)
  })
})

describe('grazing angles', () => {
  function grazingSetup() {
    const slot = spotSlot({
      id: 'graze',
      position: [0, 1.2, 10],
      direction: [0, -0.085, -0.996],
      outerAngleRadians: 35 * DEG,
      cosOuter: Math.cos(35 * DEG),
      range: 40,
    })
    const { plan } = resolveSpotShadowPlan([slot], [spotRecord({ id: 'graze', position: { x: 0, y: 1.2, z: 10 }, range: 40 })], { atlasSize: 128 })
    if (plan === null) throw new Error('expected plan')
    // Normalise the hand-written direction the way the resolver would.
    const len = Math.hypot(0, -0.085, -0.996)
    const lamp: SpotShadowLamp = { ...plan.lamp, direction: [0, -0.085 / len, -0.996 / len] }
    return { ...plan, lamp }
  }

  it('a grazing receiver is shadowed correctly and self-shadows nowhere else', () => {
    const plan = grazingSetup()
    const deck = caster('deck', [0, -0.5, -2], [6, 0.5, 6])
    const occluder = caster('rib', [0, 0.6, 4], [1.2, 0.6, 1.2])
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, plan.lamp, [deck, occluder])

    const blocked = spotShadowVisibilityForPlan(atlas, plan, {
      position: { x: 0, y: 0, z: -2 }, normal: { x: 0, y: 1, z: 0 },
    })
    expect(blocked.visibility).toBeLessThan(0.1)
    const lit = spotShadowVisibilityForPlan(atlas, plan, {
      position: { x: 3.5, y: 0, z: -2 }, normal: { x: 0, y: 1, z: 0 },
    })
    expect(lit.visibility).toBeGreaterThan(0.9)

    // At this near-horizontal angle the rib's shadow stretches far
    // along -z: (±3.6, -6) rays enter through the rib's front face and
    // are genuinely blocked, while (±4.6, *) columns miss it entirely.
    for (const x of [-3.6, 3.6]) {
      const deep = spotShadowVisibilityForPlan(atlas, plan, {
        position: { x, y: 0, z: -6 }, normal: { x: 0, y: 1, z: 0 },
      })
      expect(deep.visibility).toBeLessThan(0.1)
    }
    // The grazing deck itself shows no acne away from the occluder.
    for (const x of [-4.6, 4.6]) {
      for (let j = 0; j < 7; j++) {
        const point = { position: { x, y: 0, z: -6 + j * 1.3 }, normal: { x: 0, y: 1, z: 0 } }
        expect(spotShadowVisibilityForPlan(atlas, plan, point).visibility).toBe(1)
      }
    }
  })
})

describe('alpha cutouts', () => {
  function panelCaster(alphaAt: (u: number, v: number) => number, alphaCutoff = 0.5): SpotShadowCaster {
    const z = 5
    const a = { x: -2, y: -2, z }, b = { x: 2, y: -2, z }, c = { x: 2, y: 2, z }, d = { x: -2, y: 2, z }
    return {
      id: 'panel',
      triangles: [
        { a, b, c, uvA: [0, 0], uvB: [1, 0], uvC: [1, 1] },
        { a, b: c, c: d, uvA: [0, 0], uvB: [1, 1], uvC: [0, 1] },
      ],
      alphaAt,
      alphaCutoff,
      cutoutVersion: 'v1',
    }
  }

  const lamp: SpotShadowLamp = {
    id: 'key', position: [0, 0, 10], direction: [0, 0, -1],
    outerAngleRadians: 30 * DEG, range: 30, nearMeters: 0.05,
  }
  const sampling: SpotShadowSamplingParams = {
    strength: 1, softness: 0, radiusTexels: 0, biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0,
  }
  const holePoint = { position: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 1 } }
  const solidPoint = { position: { x: 2.4, y: 2.4, z: 0 }, normal: { x: 0, y: 0, z: 1 } }

  it('light passes through the cutout hole and is blocked by the solid panel', () => {
    const hole = (u: number, v: number) => (Math.hypot(u - 0.5, v - 0.5) < 0.28 ? 0 : 1)
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, lamp, [{ ...panelCaster(hole), id: 'panel' }])
    expect(sampleSpotShadowVisibility(atlas, lamp, holePoint, sampling).visibility).toBe(1)
    expect(sampleSpotShadowVisibility(atlas, lamp, solidPoint, sampling).visibility).toBeLessThan(0.1)
  })

  it('alpha below cutoff casts nothing; raising it above cutoff casts', () => {
    const faint = () => 0.4
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, lamp, [panelCaster(faint, 0.5)])
    expect(sampleSpotShadowVisibility(atlas, lamp, solidPoint, sampling).visibility).toBe(1)
    // Cutoff change is a different cache key: must re-render.
    const again = renderSpotShadowDepth(atlas, lamp, [panelCaster(faint, 0.3)])
    expect(again.rendered).toBe(true)
    expect(sampleSpotShadowVisibility(atlas, lamp, solidPoint, sampling).visibility).toBeLessThan(0.1)
  })

  it('cutout terraform: a moved hole (cutoutVersion bump) invalidates the atlas', () => {
    const holeAt = (cu: number, cv: number) => (u: number, v: number) =>
      Math.hypot(u - cu, v - cv) < 0.28 ? 0 : 1
    const atlas = createSpotShadowAtlas(128)
    const first = panelCaster(holeAt(0.5, 0.5))
    renderSpotShadowDepth(atlas, lamp, [first])
    expect(sampleSpotShadowVisibility(atlas, lamp, holePoint, sampling).visibility).toBe(1)
    const moved = { ...panelCaster(holeAt(0.15, 0.15)), cutoutVersion: 'v2' }
    const report = renderSpotShadowDepth(atlas, lamp, [moved])
    expect(report.rendered).toBe(true)
    // Hole moved away from the axis: the centre point is now behind solid panel.
    expect(sampleSpotShadowVisibility(atlas, lamp, holePoint, sampling).visibility).toBeLessThan(0.1)
  })
})

describe('cache invalidation (never stale, including reverse seeks)', () => {
  it('reuses depth for identical inputs and re-renders on caster/lamp/version changes', () => {
    const plan = planFor(128)
    const atlas = createSpotShadowAtlas(128)
    const base = [...hullCasters(), occluderCasters(false)]
    renderSpotShadowDepth(atlas, plan.lamp, base)
    const cached = renderSpotShadowDepth(atlas, plan.lamp, base)
    expect(cached.cached).toBe(true)
    expect(atlas.renderCount).toBe(1)

    // Sampling-only change (softness): depth must still hit the cache.
    const soft = renderSpotShadowDepth(atlas, plan.lamp, base)
    expect(soft.cached).toBe(true)

    // Caster moved.
    renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(true)])
    expect(atlas.renderCount).toBe(2)
    // Version bump with identical geometry.
    const versioned = base.map((c) => (c.id === 'occluder' ? { ...c, version: 'v2' } : c))
    renderSpotShadowDepth(atlas, plan.lamp, versioned)
    expect(atlas.renderCount).toBe(3)
    // Lamp moved.
    const movedLamp: SpotShadowLamp = { ...plan.lamp, position: [1, 6, 8] }
    renderSpotShadowDepth(atlas, movedLamp, versioned)
    expect(atlas.renderCount).toBe(4)
    // Explicit invalidation.
    invalidateSpotShadowAtlas(atlas, 'test-invalidate')
    const forced = renderSpotShadowDepth(atlas, movedLamp, versioned)
    expect(forced.rendered).toBe(true)
    expect(atlas.renderCount).toBe(5)
    // Excluded caster changes the key; castShadow:false does not.
    const excluded = renderSpotShadowDepth(atlas, movedLamp, versioned, { excludedCasterIds: ['occluder'] })
    expect(excluded.rendered).toBe(true)
    // Dropping the exclusion is itself a key change (re-render), then a
    // castShadow:false caster neither renders nor disturbs the key.
    const backAgain = renderSpotShadowDepth(atlas, movedLamp, versioned)
    expect(backAgain.rendered).toBe(true)
    const ghost = [...versioned, { ...caster('ghost', [0, 3, 4], [1, 1, 1]), castShadow: false }]
    expect(renderSpotShadowDepth(atlas, movedLamp, ghost).cached).toBe(true)
  })

  it('reverse seek restores the earlier frame visibility (no stale atlas)', () => {
    const plan = planFor(128)
    const atlas = createSpotShadowAtlas(128)
    // Frame A: occluder blocking. Frame B: moved away. Seek back to A.
    renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(false)])
    const frameA = spotShadowVisibilityForPlan(atlas, plan, lowerPoint).visibility
    renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(true)])
    const frameB = spotShadowVisibilityForPlan(atlas, plan, lowerPoint).visibility
    const back = renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(false)])
    const frameAAfterSeek = spotShadowVisibilityForPlan(atlas, plan, lowerPoint).visibility
    expect(frameA).toBeLessThan(0.1)
    expect(frameB).toBeGreaterThan(0.9)
    expect(back.rendered).toBe(true)
    expect(frameAAfterSeek).toBe(frameA)
  })

  it('key covers lamp, casters and cutout state but not sampling parameters', () => {
    const plan = planFor(128)
    const a = spotShadowCacheKey(plan.lamp, hullCasters(), 128)
    const b = spotShadowCacheKey(plan.lamp, hullCasters(), 128)
    expect(a).toBe(b)
    const movedLamp = { ...plan.lamp, position: [0.5, 6, 8] as [number, number, number] }
    expect(spotShadowCacheKey(movedLamp, hullCasters(), 128)).not.toBe(a)
    expect(spotShadowCacheKey(plan.lamp, [...hullCasters(), occluderCasters(false)], 128)).not.toBe(a)
    expect(hashSpotShadowTriangles(boxSpotShadowTriangles([0, 0, 0], [1, 1, 1]))).not.toBe(
      hashSpotShadowTriangles(boxSpotShadowTriangles([0.1, 0, 0], [1, 1, 1])),
    )
    expect(hashSpotShadowTriangles(boxSpotShadowTriangles([0, 0, 0], [1, 1, 1]))).toBe(
      hashSpotShadowTriangles(boxSpotShadowTriangles([0, 0, 0], [1, 1, 1])),
    )
  })
})

describe('exact PCF / strength behaviour on a hand-filled atlas', () => {
  function handAtlas(): { atlas: ReturnType<typeof createSpotShadowAtlas>; lamp: SpotShadowLamp } {
    const atlas = createSpotShadowAtlas(32)
    for (let ty = 0; ty < 32; ty++) {
      for (let tx = 0; tx < 32; tx++) {
        atlas.depth[ty * 32 + tx] = tx < 16 ? 0.25 : 1
      }
    }
    atlas.lightId = 'hand'
    atlas.key = 'hand-key'
    atlas.valid = true
    const lamp: SpotShadowLamp = {
      id: 'hand', position: [0, 0, 0], direction: [0, 0, -1],
      outerAngleRadians: 45 * DEG, range: 10, nearMeters: 0.05,
    }
    return { atlas, lamp }
  }
  const fragment = { position: { x: 0, y: 0, z: -5 }, normal: { x: 0, y: 0, z: 1 } }
  const base: SpotShadowSamplingParams = {
    strength: 1, softness: 0, radiusTexels: 0, biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0,
  }

  it('hard taps sample the centre texel only; soft taps straddle the edge', () => {
    const { atlas, lamp } = handAtlas()
    const hard = sampleSpotShadowVisibility(atlas, lamp, fragment, base)
    expect(hard.rawVisibility).toBe(1) // centre texel tx=16 stores far depth
    const soft = sampleSpotShadowVisibility(atlas, lamp, fragment, { ...base, softness: 1, radiusTexels: 4 })
    // 3 of 9 taps (dx=-1 column) land on stored 0.25 and occlude.
    expect(soft.rawVisibility).toBeCloseTo(1 - 3 / 9, 12)
    expect(SPOT_SHADOW_PCF_TAPS).toHaveLength(9)
  })

  it('strength blends raw visibility toward fully lit', () => {
    const { atlas, lamp } = handAtlas()
    const half = sampleSpotShadowVisibility(atlas, lamp, fragment, {
      ...base, softness: 1, radiusTexels: 4, strength: 0.5,
    })
    expect(half.visibility).toBeCloseTo(1 + ((1 - 3 / 9) - 1) * 0.5, 12)
    const none = sampleSpotShadowVisibility(atlas, lamp, fragment, {
      ...base, softness: 1, radiusTexels: 4, strength: 0,
    })
    expect(none.visibility).toBe(1)
  })

  it('outside frustum / behind lamp / beyond range samples lit without diagnostic', () => {
    const { atlas, lamp } = handAtlas()
    const behind = sampleSpotShadowVisibility(atlas, lamp, { position: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: -1 } }, base)
    expect(behind).toEqual({ visibility: 1, rawVisibility: 1 })
    const far = sampleSpotShadowVisibility(atlas, lamp, { position: { x: 0, y: 0, z: -50 }, normal: { x: 0, y: 0, z: 1 } }, base)
    expect(far.visibility).toBe(1)
    const wide = sampleSpotShadowVisibility(atlas, lamp, { position: { x: 9, y: 0, z: -5 }, normal: { x: 0, y: 0, z: 1 } }, base)
    expect(wide.visibility).toBe(1)
  })
})

describe('graceful fallback (no shadow map → unshadowed + diagnostic)', () => {
  it('unrendered, null, and foreign-owned atlases all fall back lit', () => {
    const plan = planFor(128)
    const fresh = createSpotShadowAtlas(128)
    expect(spotShadowVisibilityForPlan(fresh, plan, lowerPoint)).toEqual({
      visibility: 1, rawVisibility: 1, diagnostic: SPOT_SHADOW_MAP_UNAVAILABLE,
    })
    expect(spotShadowVisibilityForPlan(null, plan, lowerPoint).diagnostic).toBe(SPOT_SHADOW_MAP_UNAVAILABLE)

    renderSpotShadowDepth(fresh, plan.lamp, hullCasters())
    const otherLamp: SpotShadowLamp = { ...plan.lamp, id: 'someone-else' }
    expect(sampleSpotShadowVisibility(fresh, otherLamp, lowerPoint, plan.sampling).diagnostic)
      .toBe(SPOT_SHADOW_MAP_UNAVAILABLE)
    invalidateSpotShadowAtlas(fresh)
    expect(spotShadowVisibilityForPlan(fresh, plan, lowerPoint).diagnostic).toBe(SPOT_SHADOW_MAP_UNAVAILABLE)

    // Atlas rendered at the wrong size for the plan: fall back, never mis-sample.
    const wrongSize = createSpotShadowAtlas(64)
    renderSpotShadowDepth(wrongSize, plan.lamp, hullCasters())
    expect(spotShadowVisibilityForPlan(wrongSize, plan, lowerPoint).diagnostic)
      .toBe(SPOT_SHADOW_MAP_UNAVAILABLE)
  })

  it('fixture geometry inside the near plane casts nothing (no apex acne source)', () => {
    const plan = planFor(128)
    const atlas = createSpotShadowAtlas(128)
    // A housing box around the apex, entirely within nearMeters of the lamp.
    const housing = caster('fixture', plan.lamp.position, [0.02, 0.02, 0.02])
    renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), housing])
    expect(spotShadowVisibilityForPlan(atlas, plan, lowerPoint).visibility).toBe(1)
    expect(spotShadowVisibilityForPlan(atlas, plan, stepPoint).visibility).toBe(1)
  })

  it('degenerate cone renders empty and samples lit', () => {
    const slot = spotSlot({ outerAngleRadians: 0, cosOuter: 1 })
    const { plan } = resolveSpotShadowPlan([slot], [spotRecord()], { atlasSize: 64 })
    const atlas = createSpotShadowAtlas(64)
    const report = renderSpotShadowDepth(atlas, plan!.lamp, hullCasters())
    expect(report.diagnostics).toContain('degenerate-cone')
    expect(spotShadowVisibilityForPlan(atlas, plan!, lowerPoint)).toEqual({ visibility: 1, rawVisibility: 1 })
  })
})

describe('scattering reuse (depth-blocked cone, CPU level — R06 fog pending)', () => {
  const lamp: SpotShadowLamp = {
    id: 'beam', position: [0, 0, 10], direction: [0, 0, -1],
    outerAngleRadians: 30 * DEG, range: 30, nearMeters: 0.05,
  }
  const sampling: SpotShadowSamplingParams = {
    strength: 1, softness: 0, radiusTexels: 0, biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0,
  }
  const cone = { cosInner: Math.cos(15 * DEG), cosOuter: Math.cos(30 * DEG) }

  it('scattering stops behind the occluder and continues before it', () => {
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, lamp, [caster('blocker', [0, 0, 5], [1, 1, 1])])
    const before = evaluateSpotShadowScattering(atlas, lamp, { point: { x: 0, y: 0, z: 7 }, ...cone, sampling })
    expect(before.visibility).toBe(1)
    expect(before.factor).toBeGreaterThan(0.9)
    const behind = evaluateSpotShadowScattering(atlas, lamp, { point: { x: 0, y: 0, z: 0 }, ...cone, sampling })
    expect(behind.visibility).toBeLessThan(0.1)
    expect(behind.factor).toBeLessThan(0.1)
    const outside = evaluateSpotShadowScattering(atlas, lamp, { point: { x: 8, y: 0, z: 0 }, ...cone, sampling })
    expect(outside.coneWeight).toBe(0)
    expect(outside.factor).toBe(0)
  })

  it('without an atlas the cone still scatters, with the fallback diagnostic', () => {
    const result = evaluateSpotShadowScattering(null, lamp, { point: { x: 0, y: 0, z: 0 }, ...cone, sampling })
    expect(result.visibility).toBe(1)
    expect(result.diagnostic).toBe(SPOT_SHADOW_MAP_UNAVAILABLE)
    expect(result.factor).toBeCloseTo(result.coneWeight, 12)
    const dense = evaluateSpotShadowScattering(null, lamp, { point: { x: 0, y: 0, z: 0 }, ...cone, density: 0.1, sampling })
    expect(dense.factor).toBeCloseTo(Math.exp(-0.1 * 10), 12)
  })
})

describe('geometry helpers + texture upload', () => {
  it('box triangles count and vertex placement', () => {
    const tris = boxSpotShadowTriangles([1, 2, 3], [0.5, 0.5, 0.5])
    expect(tris).toHaveLength(12)
    const xs = tris.flatMap((t) => [t.a, t.b, t.c]).map((p) => (p as readonly [number, number, number])[0]!)
    expect(Math.min(...xs)).toBeCloseTo(0.5, 12)
    expect(Math.max(...xs)).toBeCloseTo(1.5, 12)
  })

  it('buffer geometry conversion carries indices, matrices and UVs', () => {
    const geo = new THREE.BoxGeometry(2, 2, 2)
    const tris = trianglesFromBufferGeometry(geo, new THREE.Matrix4().makeTranslation(10, 0, 0))
    expect(tris).toHaveLength(12)
    expect(tris[0]!.uvA).toBeDefined()
    const xs = tris.flatMap((t) => [t.a, t.b, t.c]).map((p) => (p as [number, number, number])[0])
    expect(Math.min(...xs)).toBeCloseTo(9, 9)
    expect(Math.max(...xs)).toBeCloseTo(11, 9)
  })

  it('atlas uploads to a float texture and refreshes after re-render', () => {
    const plan = planFor(64)
    const atlas = createSpotShadowAtlas(64)
    renderSpotShadowDepth(atlas, plan.lamp, hullCasters())
    const texture = spotShadowAtlasToTexture(atlas)
    expect(texture.image.width).toBe(64)
    expect(texture.flipY).toBe(false)
    const before = (texture.image.data as Float32Array)[0]
    renderSpotShadowDepth(atlas, plan.lamp, [...hullCasters(), occluderCasters(false)])
    expect(updateSpotShadowAtlasTexture(texture, atlas)).toBe(true)
    const wrong = new THREE.DataTexture(new Float32Array(4), 2, 2, THREE.RedFormat, THREE.FloatType)
    expect(updateSpotShadowAtlasTexture(wrong, atlas)).toBe(false)
    expect(before).toBeDefined()
  })
})

describe('GLSL mirror + typed-branch wiring', () => {
  it('GLSL carries marker, bias formulas, 3x3 taps and the depth compare', () => {
    expect(SPOT_SHADOW_GLSL).toContain(SPOT_SHADOW_SHADER_MARKER)
    expect(SPOT_SHADOW_GLSL).toContain('spotShadowVisibilityForSlot(')
    expect(SPOT_SHADOW_GLSL).toContain('texture2D(uSpotShadowMap, tapUv).r')
    expect(SPOT_SHADOW_GLSL).toContain('1.0 + 2.0 * slope')
    expect(SPOT_SHADOW_GLSL).toContain('0.5 + 2.0 * slope')
    expect(SPOT_SHADOW_GLSL).toContain('for (int dx = -1; dx <= 1; dx++)')
    expect(SPOT_SHADOW_GLSL).toContain('slot != uSpotShadowSlot')
    // Brace balance smoke check.
    const open = (SPOT_SHADOW_GLSL.match(/\{/g) ?? []).length
    const close = (SPOT_SHADOW_GLSL.match(/\}/g) ?? []).length
    expect(open).toBe(close)
  })

  it('anchors pin the exact typed-spot lines and injection applies to the real GLSL', () => {
    expect(TYPED_LIGHT_MAIN_GLSL).toContain(SPOT_SHADOW_TYPED_DIFFUSE_ANCHOR)
    expect(TYPED_LIGHT_MAIN_GLSL).toContain(SPOT_SHADOW_TYPED_SPECULAR_ANCHOR)
    const { glsl, applied } = applySpotShadowToTypedGlsl(TYPED_LIGHT_MAIN_GLSL)
    expect(applied).toBe(true)
    expect(glsl).toContain('float spotShadowVis = spotShadowVisibilityForSlot(i,')
    expect(glsl).toContain('cone * ndl * spotShadowVis')
    expect(glsl).toContain('cone * spotShadowVis')
    // Untouched kinds keep their exact original lines.
    expect(glsl).toContain('typedLightVec += color * (intensity * attenuation * ndl);')
  })

  it('missing anchors fall back to the unchanged GLSL (unshadowed, never broken)', () => {
    const foreign = 'vec3 typedLightVec = vec3(0.0);'
    const { glsl, applied } = applySpotShadowToTypedGlsl(foreign)
    expect(applied).toBe(false)
    expect(glsl).toBe(foreign)
  })
})
