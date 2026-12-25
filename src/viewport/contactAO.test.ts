import { describe, expect, it } from 'vitest'
import {
  BAKE_STALE_GEOMETRY,
  BAKE_STATIC_ONLY,
  BAKE_STATIC_ONLY_ANIMATED,
  CONTACT_AO_CAMERA_INVALID,
  CONTACT_AO_CENTER_EMPTY,
  CONTACT_AO_DEPTH_UNAVAILABLE,
  CONTACT_AO_EMPTY_DEPTH,
  CONTACT_AO_GRID_INVALID,
  CONTACT_AO_LIGHT_AZIMUTH_DEGENERATE,
  CONTACT_AO_NORMALS_UNAVAILABLE,
  CONTACT_AO_SCREEN_UNSUPPORTED,
  CONTACT_AO_SOURCE_UNAVAILABLE,
  CONTACT_AO_GLSL,
  CONTACT_AO_SHADER_MARKER,
  DEFAULT_CONTACT_AO,
  applyContactAO,
  applyVertexOcclusionBake,
  bakeVertexOcclusion,
  cloneContactAORecord,
  composeAmbientOcclusionFactor,
  computeContactAOField,
  computeContactAOPixel,
  computeContactShadowField,
  contactAOCliffRejectingUpsample,
  contactAODecodeNormal,
  contactAOEncodeNormal,
  contactAOGridFromGpuBuffers,
  contactAOHalfResolution,
  contactAOParamsUniformA,
  contactAOParamsUniformB,
  contactAOScreenAOMirror,
  contactAOShaderBudget,
  contactAOSummary,
  contactAOMaterialOverridesFromOverlay,
  contactShadowPixel,
  createContactAOPropertyRegistry,
  depth01FromMeters,
  effectiveVertexOcclusionFactor,
  effectiveVertexOcclusionFactorForGeometry,
  applyContactAOToTypedGlsl,
  contactAOExportWarningLines,
  createMergedContactAOPropertyRegistry,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  hashVertexOcclusionGeometry,
  interpolateBakedOcclusionFactor,
  linearizeDepthGrid,
  linearizeDepthMeters,
  mergeContactAOOverlay,
  removeVertexOcclusionBake,
  resolveContactAO,
  validateVertexOcclusionBake,
  vertexOcclusionBakeSummary,
  vertexOcclusionVersionKey,
  type ContactAOCameraParams,
  type ContactAODepthGrid,
  type ContactAORecord,
  type ResolvedContactAO,
  type VertexOcclusionGeometry,
} from './contactAO'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import type { SampledPropertyOverlay } from '../editor/propertyLanes'

// ---------------------------------------------------------------------------
// Fixtures: 33x33 grids, ortho camera at 32 px/m (wpp = 1/32 m), radius
// 0.25 m = 8 px, 4 steps per direction (samples at 2/4/6/8 px).
// ---------------------------------------------------------------------------

const W = 33
const H = 33
const CX = 16
const CY = 16

const orthoCamera: ContactAOCameraParams = {
  nearMeters: 0.1,
  farMeters: 100,
  projection: 'orthographic',
  orthoPixelsPerMeter: 32,
}

function resolved(overrides: ContactAORecord = {}): ResolvedContactAO {
  return resolveContactAO({ radiusMeters: 0.25, contactRadiusMeters: 0.25, ...overrides }).plan!
    .resolved
}

function gridFrom(
  depthFn: (x: number, y: number) => number,
  options: { normals?: boolean } = {},
): ContactAODepthGrid {
  const depthMeters = new Float64Array(W * H)
  const normalsViewForward = options.normals === false ? undefined : new Float64Array(W * H * 3)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      depthMeters[y * W + x] = depthFn(x, y)
      if (normalsViewForward !== undefined) {
        const base = (y * W + x) * 3
        normalsViewForward[base] = 0
        normalsViewForward[base + 1] = 0
        normalsViewForward[base + 2] = -1
      }
    }
  }
  return {
    width: W,
    height: H,
    depthMeters,
    ...(normalsViewForward === undefined ? {} : { normalsViewForward }),
  }
}

/** Symmetric valley: center recessed (farther) by up to 0.32 m. */
const grooveDepth = (x: number): number => 5 + Math.max(0, 8 - Math.abs(x - CX)) * 0.04
const openDepth = (): number => 5

describe('resolveContactAO tiers and fallback diagnostics', () => {
  it('absent/disabled resolves null (legacy), summary null', () => {
    expect(resolveContactAO(undefined).plan).toBeNull()
    expect(resolveContactAO(null).plan).toBeNull()
    expect(resolveContactAO({ enabled: false }).plan).toBeNull()
    expect(contactAOSummary(null)).toBeNull()
  })

  it('defaults: half-res tier named, defaults applied per field', () => {
    const { plan } = resolveContactAO({})
    expect(plan).not.toBeNull()
    expect(plan!.tier).toBe('contact-ao-half-res')
    expect(plan!.resolved).toEqual(DEFAULT_CONTACT_AO)
    expect(plan!.diagnostics).toEqual([])
    const summary = contactAOSummary(plan)!
    expect(summary.tier).toBe('contact-ao-half-res')
    expect(summary.radiusMeters).toBe(0.5)
    expect(contactAOParamsUniformA(plan!.resolved)).toEqual([0.5, 0.2, 0.05, 0.35])
    expect(contactAOParamsUniformB(plan!.resolved)).toEqual([1, 1, 0.05, 3])
  })

  it('resolutionScale 1 names the full tier', () => {
    expect(resolveContactAO({ resolutionScale: 1 }).plan!.tier).toBe('contact-ao-full')
  })

  it('depth unavailable falls back to baked-only, then unavailable', () => {
    const baked = resolveContactAO({}, { depthAvailable: false, bakeAvailable: true })
    expect(baked.plan!.tier).toBe('contact-ao-baked-only')
    expect(baked.plan!.diagnostics).toContain(CONTACT_AO_DEPTH_UNAVAILABLE)
    const none = resolveContactAO({}, { depthAvailable: false })
    expect(none.plan!.tier).toBe('contact-ao-unavailable')
    expect(none.plan!.diagnostics).toContain(CONTACT_AO_DEPTH_UNAVAILABLE)
  })

  it('screen unsupported is named and falls back without dropping the record', () => {
    const { plan } = resolveContactAO({}, { screenAOAvailable: false })
    expect(plan!.tier).toBe('contact-ao-unavailable')
    expect(plan!.diagnostics).toContain(CONTACT_AO_SCREEN_UNSUPPORTED)
    const withBake = resolveContactAO({}, { screenAOAvailable: false, bakeAvailable: true })
    expect(withBake.plan!.tier).toBe('contact-ao-baked-only')
    expect(withBake.plan!.diagnostics).toContain(CONTACT_AO_SCREEN_UNSUPPORTED)
  })

  it('F3: bakeAvailable:false wins over bakeEnabled (never baked-only, source-unavailable)', () => {
    // Screen off + bake enabled, but host explicitly has no bake.
    const off = resolveContactAO(
      { screenEnabled: false, contactEnabled: false, bakeEnabled: true },
      { bakeAvailable: false },
    )
    expect(off.plan!.tier).toBe('contact-ao-unavailable')
    expect(off.plan!.diagnostics).toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
    // Depth unavailable + bake enabled + bake explicitly unavailable.
    const depth = resolveContactAO(
      { bakeEnabled: true },
      { depthAvailable: false, bakeAvailable: false },
    )
    expect(depth.plan!.tier).toBe('contact-ao-unavailable')
    expect(depth.plan!.diagnostics).toContain(CONTACT_AO_DEPTH_UNAVAILABLE)
    expect(depth.plan!.diagnostics).toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
    // Screen unsupported + bake explicitly unavailable.
    const screen = resolveContactAO(
      { bakeEnabled: true },
      { screenAOAvailable: false, bakeAvailable: false },
    )
    expect(screen.plan!.tier).toBe('contact-ao-unavailable')
    expect(screen.plan!.diagnostics).toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
    // bakeAvailable:true still earns baked-only (explicit wins only when false).
    const capable = resolveContactAO(
      { bakeEnabled: true },
      { depthAvailable: false, bakeAvailable: true },
    )
    expect(capable.plan!.tier).toBe('contact-ao-baked-only')
    expect(capable.plan!.diagnostics).not.toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
  })

  it('screen off + bake on is baked-only; neither names source-unavailable', () => {
    expect(
      resolveContactAO({ screenEnabled: false, contactEnabled: false, bakeEnabled: true }).plan!
        .tier,
    ).toBe('contact-ao-baked-only')
    const none = resolveContactAO({ screenEnabled: false, contactEnabled: false })
    expect(none.plan!.tier).toBe('contact-ao-unavailable')
    expect(none.plan!.diagnostics).toContain(CONTACT_AO_SOURCE_UNAVAILABLE)
  })

  it('missing normals capability is diagnosed (facing fallback)', () => {
    const { plan } = resolveContactAO({}, { normalsAvailable: false })
    expect(plan!.diagnostics).toContain(CONTACT_AO_NORMALS_UNAVAILABLE)
  })

  it('clamps fields and rounds integer lanes', () => {
    const { plan, report } = resolveContactAO({
      radiusMeters: 99,
      aoStrength: 2,
      directionCount: 3.4,
      stepsPerDirection: 20,
      resolutionScale: 5,
      horizonBias: Number.NaN,
    })
    expect(plan!.resolved.radiusMeters).toBe(5)
    expect(plan!.resolved.aoStrength).toBe(1)
    expect(plan!.resolved.directionCount).toBe(4)
    expect(plan!.resolved.stepsPerDirection).toBe(8)
    expect(plan!.resolved.resolutionScale).toBe(1)
    expect(plan!.resolved.horizonBias).toBe(DEFAULT_CONTACT_AO.horizonBias)
    expect(plan!.tier).toBe('contact-ao-full')
    expect(report.warnings.length).toBeGreaterThan(0)
  })

  it('clone copies present fields only', () => {
    expect(cloneContactAORecord({ radiusMeters: 0.3 })).toEqual({ radiusMeters: 0.3 })
    expect(cloneContactAORecord({})).toEqual({})
  })
})

describe('depth linearization (near/far consistency)', () => {
  it('perspective endpoints and ortho affine mapping', () => {
    expect(linearizeDepthMeters(0, 0.1, 50, 'perspective')).toBeCloseTo(0.1, 12)
    expect(linearizeDepthMeters(1, 0.1, 50, 'perspective')).toBeCloseTo(50, 12)
    expect(linearizeDepthMeters(0.5, 0.1, 50, 'orthographic')).toBeCloseTo(25.05, 12)
  })

  it('depth01 round-trips meters for both projections', () => {
    for (const projection of ['perspective', 'orthographic'] as const) {
      for (const z of [0.2, 1, 5.32, 40]) {
        const raw = depth01FromMeters(z, 0.1, 50, projection)
        expect(linearizeDepthMeters(raw, 0.1, 50, projection)).toBeCloseTo(z, 9)
      }
    }
  })

  it('same physical groove under different near/far encodes to the same AO field', () => {
    const meters = gridFrom((x) => grooveDepth(x)).depthMeters
    const encode = (near: number, far: number, projection: 'perspective' | 'orthographic') =>
      Array.from(meters, (z) => depth01FromMeters(z, near, far, projection))
    const camA: ContactAOCameraParams = {
      nearMeters: 0.1,
      farMeters: 50,
      projection: 'perspective',
      focalPixelsY: 64,
    }
    const camB: ContactAOCameraParams = { ...camA, nearMeters: 1, farMeters: 200 }
    const gridA = linearizeDepthGrid(encode(0.1, 50, 'perspective'), W, H, camA)
    const gridB = linearizeDepthGrid(encode(1, 200, 'perspective'), W, H, camB)
    for (let i = 0; i < W * H; i++) {
      expect(Math.abs(gridA.depthMeters[i]! - gridB.depthMeters[i]!)).toBeLessThan(1e-9)
    }
    const fieldA = computeContactAOField(gridA, resolved(), camA).factors
    const fieldB = computeContactAOField(gridB, resolved(), camB).factors
    let maxDiff = 0
    for (let i = 0; i < W * H; i++) maxDiff = Math.max(maxDiff, Math.abs(fieldA[i]! - fieldB[i]!))
    expect(maxDiff).toBeLessThan(1e-6)
    // Orthographic at matched center scale (ppm = focal / centerDepth):
    // a different projection path, same physical scene, close factors.
    const camO: ContactAOCameraParams = {
      nearMeters: 0.5,
      farMeters: 80,
      projection: 'orthographic',
      orthoPixelsPerMeter: 64 / grooveDepth(CX),
    }
    const gridO = linearizeDepthGrid(encode(0.5, 80, 'orthographic'), W, H, camO)
    const fieldO = computeContactAOField(gridO, resolved(), camO).factors
    let maxOrthoDiff = 0
    for (let i = 0; i < W * H; i++) {
      maxOrthoDiff = Math.max(maxOrthoDiff, Math.abs(fieldA[i]! - fieldO[i]!))
    }
    expect(maxOrthoDiff).toBeLessThan(0.06)
  })
})

describe('SSAO-lite horizon field', () => {
  it('crevice pixel is darker than an open-plane pixel at the same setup', () => {
    const r = resolved()
    const open = computeContactAOPixel(gridFrom(openDepth), CX, CY, r, orthoCamera)
    expect(open.factor).toBe(1)
    expect(open.rawFactor).toBe(1)
    const crevice = computeContactAOPixel(gridFrom((x) => grooveDepth(x)), CX, CY, r, orthoCamera)
    expect(crevice.factor).toBeLessThan(0.95)
    expect(crevice.horizonSin).toBeGreaterThan(0.3)
  })

  it('open plane field is exactly 1 everywhere', () => {
    const field = computeContactAOField(gridFrom(openDepth), resolved(), orthoCamera)
    expect(field.factors.every((f) => f === 1)).toBe(true)
  })

  it('aoStrength 0 returns 1 even in a crevice (strength applied once, by the field)', () => {
    const pixel = computeContactAOPixel(
      gridFrom((x) => grooveDepth(x)),
      CX,
      CY,
      resolved({ aoStrength: 0 }),
      orthoCamera,
    )
    expect(pixel.factor).toBe(1)
    expect(pixel.rawFactor).toBeLessThan(0.95)
  })

  it('silhouette: background pixel beside a foreground box gets no halo (factor 1)', () => {
    const grid = gridFrom((x) => (x < CX ? 3 : 8))
    const r = resolved()
    expect(computeContactAOPixel(grid, CX + 1, CY, r, orthoCamera).factor).toBe(1)
    expect(computeContactAOPixel(grid, CX + 4, CY, r, orthoCamera).factor).toBe(1)
    expect(computeContactAOPixel(grid, CX - 1, CY, r, orthoCamera).factor).toBe(1)
  })

  it('thin rail (1 px wide) is preserved at factor 1', () => {
    const grid = gridFrom((x) => (x === CX ? 3 : 8))
    expect(computeContactAOPixel(grid, CX, CY, resolved(), orthoCamera).factor).toBe(1)
    expect(computeContactAOPixel(grid, CX + 1, CY, resolved(), orthoCamera).factor).toBe(1)
  })

  it('moving geometry: frame A, frame B, frame A again — A fields identical (reverse-seek)', () => {
    const r = resolved()
    const frameA = gridFrom((x) => 5 + Math.max(0, 8 - Math.abs(x - CX)) * 0.04)
    const frameB = gridFrom((x) => 5 + Math.max(0, 8 - Math.abs(x - (CX + 5))) * 0.04)
    const a1 = computeContactAOField(frameA, r, orthoCamera).factors
    const b = computeContactAOField(frameB, r, orthoCamera).factors
    const a2 = computeContactAOField(frameA, r, orthoCamera).factors
    expect(Array.from(a2)).toEqual(Array.from(a1))
    expect(Array.from(b)).not.toEqual(Array.from(a1))
  })

  it('missing normals fall back to facing normals with the named diagnostic', () => {
    const grid = gridFrom((x) => grooveDepth(x), { normals: false })
    const pixel = computeContactAOPixel(grid, CX, CY, resolved(), orthoCamera)
    expect(pixel.diagnostics).toContain(CONTACT_AO_NORMALS_UNAVAILABLE)
    expect(pixel.factor).toBeLessThan(0.95)
    const field = computeContactAOField(grid, resolved(), orthoCamera)
    expect(field.diagnostics).toContain(CONTACT_AO_NORMALS_UNAVAILABLE)
  })

  it('empty center, invalid grid and unprojectable camera return 1 with diagnostics', () => {
    const r = resolved()
    const withHole = gridFrom(openDepth)
    ;(withHole.depthMeters as Float64Array)[CY * W + CX] = Number.NaN
    const empty = computeContactAOPixel(withHole, CX, CY, r, orthoCamera)
    expect(empty.factor).toBe(1)
    expect(empty.diagnostics).toContain(CONTACT_AO_CENTER_EMPTY)

    const bad = computeContactAOPixel(
      { width: W, height: H, depthMeters: new Float64Array(3) },
      CX,
      CY,
      r,
      orthoCamera,
    )
    expect(bad.factor).toBe(1)
    expect(bad.diagnostics).toContain(CONTACT_AO_GRID_INVALID)

    const noCam: ContactAOCameraParams = {
      nearMeters: 0.1,
      farMeters: 100,
      projection: 'perspective',
    }
    const cam = computeContactAOPixel(gridFrom((x) => grooveDepth(x)), CX, CY, r, noCam)
    expect(cam.factor).toBe(1)
    expect(cam.diagnostics).toContain(CONTACT_AO_CAMERA_INVALID)
  })
})

describe('directional contact shadow (affected light only)', () => {
  // Asymmetric ramp in front on the left: depth decreases (closer) to the left.
  const ramp = gridFrom((x) => 5 - Math.max(0, CX - x) * 0.04)
  const r = resolved()

  it('light from the occluder side is contact-shadowed; from the open side is lit', () => {
    const fromLeft = contactShadowPixel(ramp, CX, CY, [-1, 0, -0.3], r, orthoCamera)
    const fromRight = contactShadowPixel(ramp, CX, CY, [1, 0, -0.3], r, orthoCamera)
    expect(fromLeft.factor).toBeLessThan(0.2)
    expect(fromRight.factor).toBe(1)
    expect(fromLeft.lightSin).toBeCloseTo(fromRight.lightSin, 9)
  })

  it('head-on light takes the degenerate-azimuth fallback with its diagnostic', () => {
    const steep = gridFrom((x) => 5 + Math.max(0, 8 - Math.abs(x - CX)) * 0.08)
    const pixel = contactShadowPixel(steep, CX, CY, [0, 0, -1], r, orthoCamera)
    expect(pixel.diagnostics).toContain(CONTACT_AO_LIGHT_AZIMUTH_DEGENERATE)
    expect(pixel.factor).toBeGreaterThan(0.4)
    expect(pixel.factor).toBeLessThan(0.95)
  })

  it('invalid light direction returns lit with the named diagnostic', () => {
    const pixel = contactShadowPixel(ramp, CX, CY, [0, 0, 0], r, orthoCamera)
    expect(pixel.factor).toBe(1)
    expect(pixel.diagnostics).toContain('contact-ao-light-direction-invalid')
  })

  it('contact field matches the pixel rule', () => {
    const field = computeContactShadowField(ramp, [-1, 0, -0.3], r, orthoCamera)
    expect(field.factors[CY * W + CX]).toBeCloseTo(
      contactShadowPixel(ramp, CX, CY, [-1, 0, -0.3], r, orthoCamera).factor,
      6,
    )
  })
})

describe('applyContactAO composition (no double darkening, emissive exclusion)', () => {
  const withAmbientHalf = resolveContactAO({ ambientStrength: 0.5 }).plan!.resolved

  it('screen and baked aliases compose by minimum, never by product', () => {
    // 0.6 screen and 0.6 baked at ambientStrength 1 must stay 0.6, not 0.36.
    const full = resolveContactAO({}).plan!.resolved
    expect(composeAmbientOcclusionFactor(0.6, 0.6, full)).toBeCloseTo(0.6, 12)
    expect(composeAmbientOcclusionFactor(0.6, 0.6, full)).not.toBeCloseTo(0.36, 6)
    // At ambientStrength 0.5 each alias weights to 0.8; min stays 0.8 (naive would be 0.64).
    expect(composeAmbientOcclusionFactor(0.6, 0.6, withAmbientHalf)).toBeCloseTo(0.8, 12)
    expect(composeAmbientOcclusionFactor(undefined, undefined, full)).toBe(1)
    expect(composeAmbientOcclusionFactor(0.6, 0.6, null)).toBe(1)
  })

  it('ambient modulated, affected light only, emissive/specular verbatim', () => {
    const out = applyContactAO({
      ambient: [2, 2, 2],
      directLights: [
        { id: 'lamp-a', irradiance: [1, 1, 1], contactFactor: 0.2 },
        { id: 'lamp-b', irradiance: [1, 1, 1] },
      ],
      emissive: [1, 0.5, 0.25],
      specular: [0.1, 0.2, 0.3],
      ssaoFactor: 0.6,
      bakedFactor: 0.6,
      resolved: withAmbientHalf,
    })
    expect(out.ambientFactor).toBeCloseTo(0.8, 12)
    expect(out.ambient).toEqual([1.6, 1.6, 1.6])
    for (const channel of out.directLights[0]!.irradiance) expect(channel).toBeCloseTo(0.2, 12)
    expect(out.directLights[1]!.irradiance).toEqual([1, 1, 1])
    expect(out.emissive).toEqual([1, 0.5, 0.25])
    expect(out.specular).toEqual([0.1, 0.2, 0.3])
  })

  it('SSAO alone never touches direct terms or emissive', () => {
    const out = applyContactAO({
      ambient: [1, 1, 1],
      directIrradiance: [0.9, 0.8, 0.7],
      emissive: [3, 3, 3],
      ssaoFactor: 0.1,
      resolved: resolveContactAO({}).plan!.resolved,
    })
    expect(out.ambientFactor).toBeCloseTo(0.1, 12)
    expect(out.directIrradiance).toEqual([0.9, 0.8, 0.7])
    expect(out.emissive).toEqual([3, 3, 3])
  })

  it('aggregate contact factor applies to the aggregate direct term', () => {
    const out = applyContactAO({
      ambient: [1, 1, 1],
      directIrradiance: [1, 1, 1],
      contactFactor: 0.25,
      resolved: resolveContactAO({}).plan!.resolved,
    })
    expect(out.directIrradiance).toEqual([0.25, 0.25, 0.25])
    expect(out.ambient).toEqual([1, 1, 1])
  })

  it('legacy (resolved null) and material opt-out are verbatim', () => {
    const input = {
      ambient: [1, 2, 3] as const,
      directIrradiance: [4, 5, 6] as const,
      emissive: [7, 8, 9] as const,
      ssaoFactor: 0.1,
      contactFactor: 0.1,
    }
    const legacy = applyContactAO({ ...input, resolved: null })
    expect(legacy.ambientFactor).toBe(1)
    expect(legacy.ambient).toEqual([1, 2, 3])
    expect(legacy.directIrradiance).toEqual([4, 5, 6])
    expect(legacy.emissive).toEqual([7, 8, 9])

    const optedOut = applyContactAO({
      ...input,
      resolved: resolveContactAO({}).plan!.resolved,
      material: { enabled: false },
    })
    expect(optedOut.ambientFactor).toBe(1)
    expect(optedOut.directIrradiance).toEqual([4, 5, 6])
  })

  it('F1: per-source enable gating — disabled source contributes factor 1', () => {
    // Screen off, bake on: a supplied ssaoFactor is ignored exactly.
    const screenOff = resolveContactAO({ screenEnabled: false, bakeEnabled: true }).plan!.resolved
    expect(composeAmbientOcclusionFactor(0.1, 0.6, screenOff)).toBeCloseTo(0.6, 12)
    const outOff = applyContactAO({
      ambient: [1, 1, 1],
      ssaoFactor: 0.1,
      bakedFactor: 0.6,
      resolved: screenOff,
    })
    expect(outOff.ambientFactor).toBeCloseTo(0.6, 12)
    expect(outOff.ambient).toEqual([0.6, 0.6, 0.6])
    // Bake off, screen on: a supplied bakedFactor is ignored exactly.
    const bakeOff = resolveContactAO({ bakeEnabled: false }).plan!.resolved
    expect(composeAmbientOcclusionFactor(0.6, 0.1, bakeOff)).toBeCloseTo(0.6, 12)
    const outOn = applyContactAO({
      ambient: [1, 1, 1],
      ssaoFactor: 0.6,
      bakedFactor: 0.1,
      resolved: bakeOff,
    })
    expect(outOn.ambientFactor).toBeCloseTo(0.6, 12)
    // Both off: factor exactly 1 even with both factors supplied.
    const bothOff = resolveContactAO({ screenEnabled: false, bakeEnabled: false }).plan!.resolved
    expect(composeAmbientOcclusionFactor(0.1, 0.1, bothOff)).toBe(1)
    expect(
      applyContactAO({ ambient: [2, 2, 2], ssaoFactor: 0.1, bakedFactor: 0.1, resolved: bothOff })
        .ambient,
    ).toEqual([2, 2, 2])
    // Both on: min rule as before.
    const bothOn = resolveContactAO({ bakeEnabled: true }).plan!.resolved
    expect(composeAmbientOcclusionFactor(0.7, 0.6, bothOn)).toBeCloseTo(0.6, 12)
  })

  it('F2: both-present aggregate is verbatim (per-light terms own contact, no double-darken)', () => {
    const out = applyContactAO({
      ambient: [1, 1, 1],
      directIrradiance: [1, 1, 1],
      directLights: [{ id: 'lamp-a', irradiance: [1, 1, 1], contactFactor: 0.2 }],
      contactFactor: 0.2,
      resolved: resolveContactAO({}).plan!.resolved,
    })
    // Per-light term scaled once...
    for (const channel of out.directLights[0]!.irradiance) expect(channel).toBeCloseTo(0.2, 12)
    // ...aggregate NOT scaled again (would double-count the same energy).
    expect(out.directIrradiance).toEqual([1, 1, 1])
  })

  it('material ambient weight gates the screen alias; contact weight scales contact', () => {
    const r = resolveContactAO({}).plan!.resolved
    const out = applyContactAO({
      ambient: [1, 1, 1],
      directIrradiance: [1, 1, 1],
      contactFactor: 0.2,
      ssaoFactor: 0.2,
      resolved: r,
      material: { ambientWeight: 0, contactWeight: 0.5 },
    })
    expect(out.ambientFactor).toBe(1)
    // mix(1, 0.2, 0.5) = 0.6 on the affected direct term only.
    expect(out.directIrradiance[0]).toBeCloseTo(0.6, 12)
  })
})

// ---------------------------------------------------------------------------
// Vertex occlusion bake
// ---------------------------------------------------------------------------

function planeGeometry(extra: Partial<VertexOcclusionGeometry> = {}): VertexOcclusionGeometry {
  const positions: number[] = []
  const normals: number[] = []
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 5; col++) {
      positions.push((col - 2) * 0.1, 0, (row - 2) * 0.1)
      normals.push(0, 1, 0)
    }
  }
  return { positions, normals, versionKey: 'plane-v1', geometryId: 'plane', ...extra }
}

/** V-groove along z: center column (x=0) is the valley bottom. */
function grooveGeometry(extra: Partial<VertexOcclusionGeometry> = {}): VertexOcclusionGeometry {
  const positions: number[] = []
  const normals: number[] = []
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 5; col++) {
      const x = (col - 2) * 0.1
      positions.push(x, Math.abs(x), (row - 2) * 0.1)
      normals.push(0, 1, 0)
    }
  }
  return { positions, normals, versionKey: 'groove-v1', geometryId: 'groove', ...extra }
}

const CENTER = 2 * 5 + 2

describe('vertex occlusion bake', () => {
  it('open plane bakes factor 1; groove center is occluded', () => {
    const open = bakeVertexOcclusion(planeGeometry())
    expect(open.factors[CENTER]).toBe(1)
    const groove = bakeVertexOcclusion(grooveGeometry())
    expect(groove.factors[CENTER]).toBeCloseTo(1 - (Math.SQRT1_2 - 0.05), 6)
    expect(groove.factors[CENTER]).toBeLessThan(open.factors[CENTER]!)
    // F4: the stored key folds the caller token AND the content hash.
    expect(groove.versionKey).toBe(vertexOcclusionVersionKey(grooveGeometry()))
    expect(groove.versionKey.startsWith('groove-v1|hash:')).toBe(true)
    const summary = vertexOcclusionBakeSummary(groove)!
    expect(summary.vertexCount).toBe(25)
    expect(summary.minFactor).toBeLessThan(0.5)
  })

  it('radius and crevice strength control the bake (strength applied once)', () => {
    expect(bakeVertexOcclusion(grooveGeometry(), { radiusMeters: 0.05 }).factors[CENTER]).toBe(1)
    expect(bakeVertexOcclusion(grooveGeometry(), { creviceStrength: 0 }).factors[CENTER]).toBe(1)
    const half = bakeVertexOcclusion(grooveGeometry(), { creviceStrength: 0.5 }).factors[CENTER]!
    expect(half).toBeGreaterThan(0.6)
    expect(half).toBeLessThan(1)
    // Full-strength factor is not re-multiplied by strength here:
    // strength 1 is exactly the raw occlusion mapping.
    const full = bakeVertexOcclusion(grooveGeometry()).factors[CENTER]!
    expect(half).toBeCloseTo(1 - 0.5 * (1 - full), 6)
  })

  it('normals are computed from faces when absent (open quad stays 1)', () => {
    const quad: VertexOcclusionGeometry = {
      positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
      indices: [0, 2, 1, 0, 3, 2],
      versionKey: 'quad-v1',
    }
    const bake = bakeVertexOcclusion(quad)
    expect(Array.from(bake.factors)).toEqual([1, 1, 1, 1])
  })

  it('geometry change invalidates via version key and via content hash', () => {
    const bake = bakeVertexOcclusion(grooveGeometry())
    const currentKey = vertexOcclusionVersionKey(grooveGeometry())
    expect(validateVertexOcclusionBake(bake, currentKey).valid).toBe(true)
    const stale = validateVertexOcclusionBake(bake, 'groove-v2')
    expect(stale.valid).toBe(false)
    expect(stale.diagnostics).toContain(BAKE_STALE_GEOMETRY)
    const effective = effectiveVertexOcclusionFactor(bake, CENTER, 'groove-v2')
    expect(effective.factor).toBe(1)
    expect(effective.diagnostic).toBe(BAKE_STALE_GEOMETRY)

    const moved = grooveGeometry()
    ;(moved.positions as number[])[0] = 99
    // F4: the explicit token alone never validates moved geometry —
    // the recomputed key folds in the content hash, so it changes.
    expect(vertexOcclusionVersionKey(moved)).not.toBe(bake.versionKey)
    expect(vertexOcclusionVersionKey(moved).startsWith('groove-v1|hash:')).toBe(true)
    const unkeyedA = { positions: grooveGeometry().positions }
    const unkeyedB = { positions: moved.positions }
    expect(hashVertexOcclusionGeometry(unkeyedA.positions)).not.toBe(
      hashVertexOcclusionGeometry(unkeyedB.positions),
    )
    expect(vertexOcclusionVersionKey(unkeyedA)).not.toBe(vertexOcclusionVersionKey(unkeyedB))
  })

  it('F4 consume-time recompute: geometry overload never trusts the stored key alone', () => {
    const bake = bakeVertexOcclusion(grooveGeometry())
    // Same geometry -> valid via the geometry overload.
    expect(validateVertexOcclusionBake(bake, grooveGeometry()).valid).toBe(true)
    expect(
      effectiveVertexOcclusionFactorForGeometry(bake, CENTER, grooveGeometry()).factor,
    ).toBeCloseTo(bake.factors[CENTER]!, 12)
    // Positions moved under the SAME explicit versionKey token: the
    // recomputed hash-folded key differs, so the bake is stale.
    const tampered = grooveGeometry()
    ;(tampered.positions as number[])[0] = 99
    expect(tampered.versionKey).toBe('groove-v1')
    const consumed = effectiveVertexOcclusionFactorForGeometry(bake, CENTER, tampered)
    expect(consumed.factor).toBe(1)
    expect(consumed.diagnostic).toBe(BAKE_STALE_GEOMETRY)
    // Per-frame animatedDeforming threads through the geometry overload:
    // geometry flag default, explicit per-frame override wins both ways.
    const animatedGeom = grooveGeometry({ animated: true })
    const deforming = effectiveVertexOcclusionFactorForGeometry(bake, CENTER, animatedGeom)
    expect(deforming.factor).toBe(1)
    expect(deforming.diagnostic).toBe(BAKE_STATIC_ONLY_ANIMATED)
    const overriddenOff = effectiveVertexOcclusionFactorForGeometry(
      bake,
      CENTER,
      animatedGeom,
      { animatedDeforming: false },
    )
    expect(overriddenOff.factor).toBeCloseTo(bake.factors[CENTER]!, 12)
    const overriddenOn = effectiveVertexOcclusionFactor(
      bake,
      CENTER,
      grooveGeometry(),
      { animatedDeforming: true },
    )
    expect(overriddenOn.factor).toBe(1)
    expect(overriddenOn.diagnostic).toBe(BAKE_STATIC_ONLY_ANIMATED)
  })

  it('static-only diagnostics: animated bake and animated deform both invalidate', () => {
    const animatedBake = bakeVertexOcclusion(grooveGeometry({ animated: true }))
    expect(animatedBake.diagnostics).toContain(BAKE_STATIC_ONLY)
    expect(animatedBake.animatedAtBake).toBe(true)
    expect(
      validateVertexOcclusionBake(
        animatedBake,
        vertexOcclusionVersionKey(grooveGeometry({ animated: true })),
      ).diagnostics,
    ).toContain(BAKE_STATIC_ONLY_ANIMATED)

    const bake = bakeVertexOcclusion(grooveGeometry())
    const currentKey = vertexOcclusionVersionKey(grooveGeometry())
    const deforming = effectiveVertexOcclusionFactor(bake, CENTER, currentKey, {
      animatedDeforming: true,
    })
    expect(deforming.factor).toBe(1)
    expect(deforming.diagnostic).toBe(BAKE_STATIC_ONLY_ANIMATED)
    const ok = effectiveVertexOcclusionFactor(bake, CENTER, currentKey)
    expect(ok.factor).toBeCloseTo(bake.factors[CENTER]!, 12)
    expect(ok.diagnostic).toBeUndefined()
  })

  it('apply/remove are pure undo-shaped transitions; remove restores factor 1', () => {
    const bake = bakeVertexOcclusion(grooveGeometry())
    const state0 = { bake: null }
    const state1 = applyVertexOcclusionBake(state0, bake)
    expect(state0.bake).toBeNull() // previous state untouched (undo ref)
    expect(state1.bake).toBe(bake)
    expect(
      effectiveVertexOcclusionFactorForGeometry(state1.bake, CENTER, grooveGeometry()).factor,
    ).toBeLessThan(1)
    const state2 = removeVertexOcclusionBake(state1)
    expect(state2.bake).toBeNull()
    expect(state1.bake).toBe(bake) // removal did not mutate its input
    expect(
      effectiveVertexOcclusionFactorForGeometry(state2.bake, CENTER, grooveGeometry()).factor,
    ).toBe(1)
  })

  it('barycentric interpolation of baked factors', () => {
    expect(interpolateBakedOcclusionFactor([0.4, 1], [0.25, 0.75])).toBeCloseTo(0.85, 12)
    expect(interpolateBakedOcclusionFactor([0.4], [0])).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Property lanes
// ---------------------------------------------------------------------------

function overlay(entries: SampledPropertyOverlay['values']): SampledPropertyOverlay {
  return { frame: 0, values: entries }
}

describe('contact AO property lanes', () => {
  it('composes with the R02 light registry without collision', () => {
    expect(() => createContactAOPropertyRegistry(LIGHT_PROPERTY_REGISTRY)).not.toThrow()
    const merged = createContactAOPropertyRegistry(LIGHT_PROPERTY_REGISTRY)
    expect(merged.size).toBeGreaterThan(createContactAOPropertyRegistry().size)
    expect(merged.has(JSON.stringify(['project', 'contactAORadiusMeters']))).toBe(true)
    expect(merged.has(JSON.stringify(['project', 'exposure']))).toBe(true)
  })

  it('merges project lanes onto a cloned base record; disabled lane disables', () => {
    const base: ContactAORecord = { radiusMeters: 0.3, aoStrength: 0.4 }
    const merged = mergeContactAOOverlay(
      base,
      overlay([
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'contactAORadiusMeters',
          value: 0.9,
          overlayDestination: 'contactAORadiusMeters',
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'contactAOAmbientStrength',
          value: 0.5,
          overlayDestination: 'contactAOAmbientStrength',
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'contactAODirectionCount',
          value: 12,
          overlayDestination: 'contactAODirectionCount',
        },
      ]),
    )!
    expect(base).toEqual({ radiusMeters: 0.3, aoStrength: 0.4 })
    expect(merged.radiusMeters).toBe(0.9)
    expect(merged.ambientStrength).toBe(0.5)
    expect(merged.aoStrength).toBe(0.4)
    expect(merged.directionCount).toBe(12)

    const disabled = mergeContactAOOverlay(
      null,
      overlay([
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'contactAOEnabled',
          value: false,
          overlayDestination: 'contactAOEnabled',
        },
      ]),
    )!
    expect(resolveContactAO(disabled).plan).toBeNull()
  })

  it('no lanes and no base stays null; material overrides harvest by id', () => {
    expect(mergeContactAOOverlay(undefined, overlay([]))).toBeNull()
    expect(mergeContactAOOverlay({ aoStrength: 0.2 }, overlay([]))).toEqual({ aoStrength: 0.2 })
    const overrides = contactAOMaterialOverridesFromOverlay(
      overlay([
        {
          targetKind: 'material',
          targetId: 'mat-1',
          property: 'contactAOMaterialAmbientWeight',
          value: 0.25,
          overlayDestination: 'materialContactAOAmbientWeight',
        },
        {
          targetKind: 'material',
          targetId: 'mat-1',
          property: 'contactAOMaterialEnabled',
          value: true,
          overlayDestination: 'materialContactAOEnabled',
        },
        {
          targetKind: 'material',
          targetId: 'mat-2',
          property: 'contactAOMaterialBakeWeight',
          value: 0.75,
          overlayDestination: 'materialContactAOBakeWeight',
        },
      ]),
    )
    expect(overrides).toEqual({
      'mat-1': { ambientWeight: 0.25, enabled: true },
      'mat-2': { bakeWeight: 0.75 },
    })
  })
})

describe('contact AO GLSL mirror', () => {
  it('carries marker, linearization, compose-minimum and horizon walk', () => {
    expect(CONTACT_AO_GLSL).toContain(CONTACT_AO_SHADER_MARKER)
    expect(CONTACT_AO_GLSL).toContain('contactAOLinearDepth')
    expect(CONTACT_AO_GLSL).toContain('contactAOScreenAO')
    expect(CONTACT_AO_GLSL).toContain('contactAOComposeAmbientFactor')
    expect(CONTACT_AO_GLSL).toContain('contactAOContactVisibility')
    // Single-application rule in shader form: minimum, never product.
    expect(CONTACT_AO_GLSL).toContain('min(screenApplied, bakedApplied)')
    expect(CONTACT_AO_GLSL).not.toContain('screenApplied * bakedApplied')
    // F1 GLSL mirror flags: disabled source aliases to exactly 1.0.
    expect(CONTACT_AO_GLSL).toContain('screenEnabled > 0.5')
    expect(CONTACT_AO_GLSL).toContain('bakedEnabled > 0.5')
    expect(CONTACT_AO_GLSL).toContain('contactAOSlotFactor')
    expect(CONTACT_AO_GLSL).toContain('contactAODirectionalFactor')
    const open = (CONTACT_AO_GLSL.match(/\{/g) ?? []).length
    const close = (CONTACT_AO_GLSL.match(/\}/g) ?? []).length
    expect(open).toBe(close)
  })
})

describe('merged contact AO registry + export warning (R09 wiring)', () => {
  it('composes on the merged seeded registry without collision', () => {
    expect(() => createMergedContactAOPropertyRegistry()).not.toThrow()
    expect(MERGED_CONTACT_AO_PROPERTY_REGISTRY.has(JSON.stringify(['project', 'contactAORadiusMeters']))).toBe(true)
    expect(MERGED_CONTACT_AO_PROPERTY_REGISTRY.has(JSON.stringify(['material', 'contactAOMaterialAmbientWeight']))).toBe(true)
    expect(MERGED_CONTACT_AO_PROPERTY_REGISTRY.has(JSON.stringify(['vfx', 'seededParticleSpawnRate']))).toBe(true)
    expect(MERGED_CONTACT_AO_PROPERTY_REGISTRY.has(JSON.stringify(['vfx', 'localFogDensity']))).toBe(true)
  })

  it('export warning lines: active plan loses the effect, null loses nothing', () => {
    expect(contactAOExportWarningLines(null)).toEqual([])
    const lines = contactAOExportWarningLines(resolveContactAO({}).plan)
    expect(lines).toEqual([
      'Contact shadows / ambient occlusion / baked vertex occlusion are native-only and are not exported; recreate the horizon AO and contact response in the runtime renderer.',
    ])
  })
})

describe('applyContactAOToTypedGlsl (typed-loop insertion)', () => {
  const sample = [
    'typedLightVec += color * (intensity * attenuation * ndl);',
    'typedLightVec += color * (intensity * attenuation * cone * ndl * spotShadowVis);',
    'typedLightVec += dOut;',
    'typedLightVec += dOut;',
    'typedLightVec += uTypedDirColors[i] * (intensity * ndl);',
    'typedSpecVec += specColor * (sp * uMetallic * 1.2) * color * (intensity * attenuation * cone * spotShadowVis);',
  ].join('\n')

  it('multiplies diffuse accumulations per slot; specular verbatim', () => {
    const { glsl, applied } = applyContactAOToTypedGlsl(sample)
    expect(applied).toBe(true)
    expect(glsl).toContain('ndl * contactAOSlotFactor(i));')
    expect(glsl).toContain('cone * ndl * spotShadowVis * contactAOSlotFactor(i));')
    expect(glsl.match(/dOut \* contactAOSlotFactor\(i\)/g)).toHaveLength(2)
    expect(glsl).toContain('ndl * contactAODirectionalFactor());')
    // Specular line untouched.
    expect(glsl).toContain(
      'typedSpecVec += specColor * (sp * uMetallic * 1.2) * color * (intensity * attenuation * cone * spotShadowVis);',
    )
    expect(glsl).not.toContain('typedLightVec += dOut;')
  })

  it('accepts the pre-shadow spot form and rejects missing anchors unchanged', () => {
    const preShadow = sample.replace(' * spotShadowVis', '')
    expect(applyContactAOToTypedGlsl(preShadow).applied).toBe(true)
    const broken = sample.replace('typedLightVec += dOut;', 'gone;')
    const rejected = applyContactAOToTypedGlsl(broken)
    expect(rejected.applied).toBe(false)
    expect(rejected.glsl).toBe(broken)
  })
})

describe('half-res GPU depth/normal target helpers + GLSL mirror parity (3.26)', () => {
  const w = 8
  const h = 6
  const near = 0.1
  const far = 100
  const camera: ContactAOCameraParams = {
    nearMeters: near,
    farMeters: far,
    projection: 'perspective',
    focalPixelsY: 100,
    principalPointX: (w - 1) / 2,
    principalPointY: (h - 1) / 2,
  }
  const resolved: ResolvedContactAO = {
    ...DEFAULT_CONTACT_AO,
    radiusMeters: 0.08,
    contactRadiusMeters: 0.08,
  }

  // GL bottom-up raw depth01 + n*0.5+0.5 normal buffers from top-left arrays.
  const encodeGpuBuffers = (
    depthTop: Float64Array,
    normalsTop?: Float32Array,
  ): { readonly raw: Float64Array; readonly encoded?: Float32Array } => {
    const raw = new Float64Array(w * h).fill(1)
    const encoded =
      normalsTop !== undefined && normalsTop.length >= w * h * 3
        ? new Float32Array(w * h * 3)
        : undefined
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = y * w + x
        const dst = (h - 1 - y) * w + x
        const d = depthTop[src] ?? Number.NaN
        raw[dst] =
          Number.isFinite(d) && d >= 0
            ? depth01FromMeters(d, near, far, 'perspective')
            : 1
        if (encoded !== undefined && normalsTop !== undefined) {
          const packed = contactAOEncodeNormal(
            normalsTop[src * 3]!,
            normalsTop[src * 3 + 1]!,
            normalsTop[src * 3 + 2]!,
          )
          encoded[dst * 3] = packed[0]
          encoded[dst * 3 + 1] = packed[1]
          encoded[dst * 3 + 2] = packed[2]
        }
      }
    }
    return { raw, encoded }
  }

  const flipBottomUp = (factors: Float32Array): Float32Array => {
    const out = new Float32Array(factors.length)
    for (let y = 0; y < h; y++) {
      out.set(factors.subarray((h - 1 - y) * w, (h - y) * w), y * w)
    }
    return out
  }

  it('sizes half-res targets by ceiling scale and encodes/decodes view-forward normals', () => {
    expect(CONTACT_AO_EMPTY_DEPTH).toBe(-1)
    expect(contactAOHalfResolution(801, 501)).toEqual({ width: 401, height: 251 })
    expect(contactAOHalfResolution(800, 600)).toEqual({ width: 400, height: 300 })
    expect(contactAOHalfResolution(800, 600, 0.05)).toEqual({ width: 80, height: 60 })
    expect(contactAOHalfResolution(0, 0, 2)).toEqual({ width: 1, height: 1 })

    expect(contactAOEncodeNormal(0, 0, -1)).toEqual([0.5, 0.5, 0])
    expect(contactAODecodeNormal(0.5, 0.5, 0, false)).toEqual([0, 0, -1])
    // Byte quantization of an UnsignedByte normal target stays close to facing.
    const decoded = contactAODecodeNormal(0.5, 0.5, 0)
    expect(decoded[2]).toBeCloseTo(-1, 4)
    // Backface normal (z > 0) negates deterministically.
    const backface = contactAODecodeNormal(0.5, 0.5, 1, false)
    expect(backface[0]).toBeCloseTo(0, 6)
    expect(backface[1]).toBeCloseTo(0, 6)
    expect(backface[2]).toBeCloseTo(-1, 6)
    // Zero / short vector falls back to camera-facing normal.
    expect(contactAODecodeNormal(0.5, 0.5, 0.5, false)).toEqual([0, 0, -1])
  })

  it('matches CPU computeContactAOField on synthetic depth+normal GPU buffers (default 8x4)', () => {
    const depth = new Float64Array(w * h).fill(2)
    const normals = new Float32Array(w * h * 3)
    for (let i = 0; i < w * h; i++) {
      normals[i * 3 + 2] = -1
    }
    // Open plane: every factor is exactly 1 on both paths.
    const open = encodeGpuBuffers(depth, normals)
    const openGrid = contactAOGridFromGpuBuffers(open.raw, open.encoded, w, h, camera)
    const openCpu = computeContactAOField(openGrid, resolved, camera)
    const openGpu = contactAOScreenAOMirror({
      ...camera,
      rawDepth01: open.raw,
      encodedNormals: open.encoded,
      width: w,
      height: h,
      resolved,
    })
    expect([...openCpu.factors]).toEqual(new Array(w * h).fill(1))
    for (const a of flipBottomUp(openGpu.factors)) expect(a).toBeCloseTo(1, 6)

    // Smooth concave groove (0.06 m per pixel < cliff allowance): crevice darkens.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        depth[y * w + x] = 2 - 0.06 * Math.min(Math.abs(y - 2), 3)
      }
    }
    const crevice = encodeGpuBuffers(depth, normals)
    const creviceGrid = contactAOGridFromGpuBuffers(
      crevice.raw,
      crevice.encoded,
      w,
      h,
      camera,
    )
    const cpu = computeContactAOField(creviceGrid, resolved, camera)
    const gpu = flipBottomUp(
      contactAOScreenAOMirror({
        ...camera,
        rawDepth01: crevice.raw,
        encodedNormals: crevice.encoded,
        width: w,
        height: h,
        resolved,
      }).factors,
    )
    expect(cpu.factors[2 * w + 4]!).toBeLessThan(0.95)
    expect(cpu.factors[2 * w + 4]!).toBeGreaterThan(0)
    for (let i = 0; i < cpu.factors.length; i++) {
      expect(gpu[i]).toBeCloseTo(cpu.factors[i]!, 5)
    }
  })

  it('preserves the silhouette cliff rule and facing-normal fallback on both paths', () => {
    const depth = new Float64Array(w * h).fill(2)
    for (let y = 0; y < h; y++) {
      for (let x = 4; x < w; x++) depth[y * w + x] = 7
    }
    const normals = new Float32Array(w * h * 3)
    for (let i = 0; i < w * h; i++) normals[i * 3 + 2] = -1
    const cliff = encodeGpuBuffers(depth, normals)
    const cpu = computeContactAOField(
      contactAOGridFromGpuBuffers(cliff.raw, cliff.encoded, w, h, camera),
      resolved,
      camera,
    )
    const gpu = flipBottomUp(
      contactAOScreenAOMirror({
        ...camera,
        rawDepth01: cliff.raw,
        encodedNormals: cliff.encoded,
        width: w,
        height: h,
        resolved,
      }).factors,
    )
    // No halo on the shallow side adjacent to the 5 m depth cliff.
    expect(cpu.factors[2 * w + 3]).toBe(1)
    expect(gpu[2 * w + 3]).toBeCloseTo(1, 6)
    for (let i = 0; i < cpu.factors.length; i++) {
      expect(gpu[i]).toBeCloseTo(cpu.factors[i]!, 5)
    }

    // Missing normal target -> facing-normal fallback (diagnosed on CPU).
    const noNormals = encodeGpuBuffers(new Float64Array(w * h).fill(2))
    const fallbackGrid = contactAOGridFromGpuBuffers(
      noNormals.raw,
      noNormals.encoded,
      w,
      h,
      camera,
    )
    expect(fallbackGrid.normalsViewForward).toBeUndefined()
    expect(
      computeContactAOField(fallbackGrid, resolved, camera).diagnostics,
    ).toContain(CONTACT_AO_NORMALS_UNAVAILABLE)
    // Empty raw depth (1) linearizes to NaN -> factor exactly 1.
    const empty = new Float64Array(w * h).fill(1)
    for (const f of contactAOScreenAOMirror({
      ...camera,
      rawDepth01: empty,
      width: w,
      height: h,
      resolved,
    }).factors) {
      expect(f).toBe(1)
    }
  })

  it('cliff-rejecting upsample never bleeds AO across a silhouette', () => {
    const halfW = 4
    const halfH = 3
    const targetW = 8
    const targetH = 6
    const factors = new Float32Array(halfW * halfH)
    const depth = new Float64Array(halfW * halfH).fill(2)
    for (let y = 0; y < halfH; y++) {
      for (let x = 0; x < halfW; x++) {
        factors[y * halfW + x] = x < 2 ? 1 : 0.4
        if (x >= 2) depth[y * halfW + x] = 7
      }
    }
    const up = contactAOCliffRejectingUpsample({
      factors,
      depthMeters: depth,
      width: halfW,
      height: halfH,
      targetWidth: targetW,
      targetHeight: targetH,
      camera: { ...camera, principalPointX: (targetW - 1) / 2, principalPointY: (targetH - 1) / 2 },
      resolved,
    })
    // Shallow side stays exactly 1 (no dark bleed from the cliff neighbor).
    for (let y = 0; y < targetH; y++) {
      for (let x = 0; x < 4; x++) expect(up[y * targetW + x]).toBe(1)
      for (let x = 4; x < targetW; x++) expect(up[y * targetW + x]).toBeCloseTo(0.4, 5)
    }
    // With no depth cliff, bilinear weights do blend across the boundary.
    const safe = contactAOCliffRejectingUpsample({
      factors,
      depthMeters: new Float64Array(halfW * halfH).fill(2),
      width: halfW,
      height: halfH,
      targetWidth: targetW,
      targetHeight: targetH,
      camera: { ...camera, principalPointX: (targetW - 1) / 2, principalPointY: (targetH - 1) / 2 },
      resolved,
    })
    expect(safe.some((v) => v > 0.4 && v < 1)).toBe(true)
  })

  it('pins the compile-able GLSL walk, top-left UV rule and single-application min', () => {
    expect(contactAOShaderBudget()).toEqual({
      uniformVectors: 6,
      samplers: 3,
      maxDirections: 16,
      maxSteps: 8,
    })
    expect(CONTACT_AO_GLSL).toContain('vec2 texUv = vec2(uv.x, 1.0 - uv.y);')
    expect(CONTACT_AO_GLSL).toContain('float contactAOScreenAO(')
    expect(CONTACT_AO_GLSL).toContain('for (int dirIndex = 0; dirIndex < 8; dirIndex++)')
    expect(CONTACT_AO_GLSL).toContain('for (int step = 1; step <= 4; step++)')
    expect(CONTACT_AO_GLSL).toContain('floor(centerPixel + dir * distPx + 0.5)')
    expect(CONTACT_AO_GLSL).toContain('abs(sampleDepth - prevDepth) > allowance')
    expect(CONTACT_AO_GLSL).toContain('sqrt(max(0.0, 1.0 - adjusted * adjusted))')
    expect(CONTACT_AO_GLSL).toContain('mix(1.0, raw, clamp(aoStrength, 0.0, 1.0))')
    expect(CONTACT_AO_GLSL).toContain('min(screenApplied, bakedApplied)')
    expect(CONTACT_AO_GLSL).not.toContain('screenApplied * bakedApplied')
    // F1 per-source gating and min-not-product stay intact with GPU screen factors.
    expect(composeAmbientOcclusionFactor(0.6, 0.6, resolved)).toBeCloseTo(0.6, 6)
    expect(
      composeAmbientOcclusionFactor(0.1, 0.6, {
        ...resolved,
        screenEnabled: false,
        bakeEnabled: true,
      }),
    ).toBeCloseTo(0.6, 6)
    expect(
      composeAmbientOcclusionFactor(0.6, 0.1, {
        ...resolved,
        screenEnabled: true,
        bakeEnabled: false,
      }),
    ).toBeCloseTo(0.6, 6)
  })
})
