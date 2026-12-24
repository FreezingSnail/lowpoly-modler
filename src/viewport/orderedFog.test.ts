import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ORDERED_FOG,
  ORDERED_FOG_BAYER_4X4,
  ORDERED_FOG_CELL_PHASE,
  ORDERED_FOG_GLSL,
  ORDERED_FOG_MAX_TAU,
  ORDERED_FOG_PROPERTY_DESCRIPTORS,
  ORDERED_FOG_SHADER_MARKER,
  ORDERED_FOG_UNBOUNDED_FAR,
  RETRO_ORDERED_FOG_PRESET,
  applyOrderedFogAtSurfacePoint,
  applyOrderedFogComposite,
  applyOrderedFogToBackground,
  applyOrderedFogToSurface,
  cloneOrderedFogRecord,
  createOrderedFogPropertyRegistry,
  evaluateOrderedFogRay,
  mergeOrderedFogOverlay,
  orderedFogBayerThreshold,
  orderedFogColor,
  orderedFogFootprintFade,
  orderedFogHeightDensityAt,
  orderedFogHeightOpticalDepth,
  orderedFogMixedCoverage,
  orderedFogOrderedCoverage,
  orderedFogScreenCell,
  orderedFogShaderBudget,
  orderedFogSummary,
  orderedFogUniformPack,
  orderedFogUniformTileMeanCoverage,
  orderedFogVisibleInterval,
  orderedFogWorldCell,
  orderedFogWorldProjectedCoordinates,
  resolveOrderedFog,
  type OrderedFogRecord,
  type ResolvedOrderedFog,
} from './orderedFog'
import {
  BAYER_4X4,
  bayer4x4Threshold,
} from './ditheredLighting'
import {
  CINEMATIC_PROPERTY_REGISTRY,
  createCinematicPropertyRegistry,
} from './cinematicTone'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { createProject } from '../editor/document'
import {
  resolvePropertyTracks,
  samplePropertyTracks,
} from '../editor/propertyLanes'
import type { PropertyLane } from '../editor/animationTypes'

const base = resolveOrderedFog({})!
const cam = { x: 0, y: 0, z: 0 }
const forward = { x: 0, y: 0, z: 1 }

function fogAt(record: OrderedFogRecord): ResolvedOrderedFog {
  return resolveOrderedFog(record)!
}

describe('resolveOrderedFog (R06 opt-in)', () => {
  it('absent or disabled resolves null (legacy path)', () => {
    expect(resolveOrderedFog(undefined)).toBeNull()
    expect(resolveOrderedFog(null)).toBeNull()
    expect(resolveOrderedFog({ enabled: false })).toBeNull()
    expect(resolveOrderedFog({ enabled: false, density: 1 })).toBeNull()
  })

  it('present record resolves with documented defaults', () => {
    expect(base).toEqual(DEFAULT_ORDERED_FOG)
    expect(orderedFogSummary(null)).toBeNull()
    expect(orderedFogSummary(base)).toEqual({
      ...DEFAULT_ORDERED_FOG,
      tintLinear: [...DEFAULT_ORDERED_FOG.tintLinear],
    })
  })

  it('clamps every field; non-finite falls back per field', () => {
    const fog = fogAt({
      density: 99,
      heightDensity: -1,
      clearDistance: -5,
      farDistance: 40,
      skyDistance: 0,
      levels: 3.6,
      orderedStrength: 7,
      cellPx: 99,
      worldCellSize: 0,
      anchor: 'world',
      tint: [300, -5, Number.NaN],
      scattering: 99,
      referenceHeight: Number.POSITIVE_INFINITY,
      heightScale: -2,
      driftX: 999,
      driftY: Number.NaN,
      alphaPolicy: 'coverage',
      backgroundPolicy: 'sky',
    })
    expect(fog.density).toBe(4)
    expect(fog.heightDensity).toBe(0)
    expect(fog.clearDistance).toBe(0)
    expect(fog.farDistance).toBe(40)
    expect(fog.skyDistance).toBe(40) // non-positive authored sky falls back to farDistance
    expect(fog.levels).toBe(4)
    expect(fog.orderedStrength).toBe(1)
    expect(fog.cellPx).toBe(16)
    expect(fog.worldCellSize).toBe(1 / 64)
    expect(fog.anchor).toBe('world')
    expect(fog.tintLinear[0]).toBe(1)
    expect(fog.tintLinear[1]).toBe(0)
    expect(fog.tintLinear[2]).toBeCloseTo(
      // NaN byte falls back to 128
      DEFAULT_ORDERED_FOG.tintLinear[2]!,
      12,
    )
    expect(fog.scattering).toBe(4)
    expect(fog.referenceHeight).toBe(0)
    expect(fog.heightScale).toBe(5)
    expect(fog.driftX).toBe(100)
    expect(fog.driftY).toBe(0)
    expect(fog.alphaPolicy).toBe('coverage')
    expect(fog.backgroundPolicy).toBe('sky')
  })

  it('coupled clear/far pair can never invert (animated crossing clamps)', () => {
    const crossed = fogAt({ clearDistance: 30, farDistance: 10 })
    expect(crossed.farDistance).toBe(30)
    // Equal bounds = zero-length interval = no fog at any depth.
    const ray = evaluateOrderedFogRay({
      fog: crossed, camera: cam, direction: forward, depth: 100,
    })
    expect(ray.interval.length).toBe(0)
    expect(ray.transmittance).toBe(1)
  })

  it('sky distance defaults to far, else 100', () => {
    expect(fogAt({ farDistance: 25 }).skyDistance).toBe(25)
    expect(fogAt({}).skyDistance).toBe(100)
    expect(fogAt({ skyDistance: 7 }).skyDistance).toBe(7)
  })

  it('does not mutate the authored record; clone is deep', () => {
    const record: OrderedFogRecord = { density: 0.2, tint: [10, 20, 30] }
    resolveOrderedFog(record)
    expect(record).toEqual({ density: 0.2, tint: [10, 20, 30] })
    const cloned = cloneOrderedFogRecord(record)
    expect(cloned).toEqual(record)
    expect(cloned.tint).not.toBe(record.tint)
  })

  it('retro preset matches the shipped recipe', () => {
    const retro = fogAt(RETRO_ORDERED_FOG_PRESET)
    expect(retro.levels).toBe(4)
    expect(retro.cellPx).toBe(2)
    expect(retro.orderedStrength).toBe(0.9)
    expect(retro.anchor).toBe('screen')
    expect(retro.backgroundPolicy).toBe('clear')
    expect(retro.alphaPolicy).toBe('preserve')
    // Neutral desaturated tint: all channels equal.
    expect(retro.tintLinear[0]).toBe(retro.tintLinear[1])
    expect(retro.tintLinear[1]).toBe(retro.tintLinear[2])
  })
})

describe('visible interval: near/far limits', () => {
  const fog = fogAt({ density: 0.1, clearDistance: 5, farDistance: 25 })

  it('depth at or before clear produces no fog', () => {
    for (const depth of [0, 2, 5]) {
      expect(orderedFogVisibleInterval(fog, depth).length).toBe(0)
      const ray = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth })
      expect(ray.transmittance).toBe(1)
      expect(ray.continuousCoverage).toBe(0)
    }
  })

  it('constant density gives T = exp(-density * length) inside the interval', () => {
    const at15 = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth: 15 })
    expect(at15.interval).toEqual({ start: 5, end: 15, length: 10, isSky: false })
    expect(at15.distanceOpticalDepth).toBeCloseTo(1, 12)
    expect(at15.transmittance).toBeCloseTo(Math.exp(-1), 12)
    expect(at15.continuousCoverage).toBeCloseTo(1 - Math.exp(-1), 12)
  })

  it('depth beyond far saturates exactly at the far value', () => {
    const atFar = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth: 25 })
    for (const depth of [26, 100, 10000]) {
      const ray = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth })
      expect(ray.interval.length).toBe(20)
      expect(ray.transmittance).toBe(atFar.transmittance)
      expect(ray.opticalDepth).toBe(atFar.opticalDepth)
    }
  })

  it('unbounded far keeps growing with depth', () => {
    const unbounded = fogAt({ density: 0.1 })
    const near = evaluateOrderedFogRay({ fog: unbounded, camera: cam, direction: forward, depth: 10 })
    const far = evaluateOrderedFogRay({ fog: unbounded, camera: cam, direction: forward, depth: 20 })
    expect(far.transmittance).toBeLessThan(near.transmittance)
    expect(unbounded.farDistance).toBeNull()
    expect(orderedFogUniformPack(unbounded).paramsA[3]).toBe(ORDERED_FOG_UNBOUNDED_FAR)
  })

  it('empty depth under clear policy is a zero-length sky interval', () => {
    const interval = orderedFogVisibleInterval(fog, null)
    expect(interval).toEqual({ start: 5, end: 5, length: 0, isSky: true })
    const ray = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth: null })
    expect(ray.transmittance).toBe(1)
  })

  it('empty depth under sky policy evaluates at skyDistance', () => {
    const sky = fogAt({ density: 0.1, clearDistance: 5, skyDistance: 15, backgroundPolicy: 'sky' })
    const interval = orderedFogVisibleInterval(sky, null)
    expect(interval).toEqual({ start: 5, end: 15, length: 10, isSky: true })
    const ray = evaluateOrderedFogRay({ fog: sky, camera: cam, direction: forward, depth: null })
    expect(ray.transmittance).toBeCloseTo(Math.exp(-1), 12)
  })

  it('optical depth is bounded at the tau cap', () => {
    const dense = fogAt({ density: 4, clearDistance: 0 })
    const ray = evaluateOrderedFogRay({ fog: dense, camera: cam, direction: forward, depth: 100 })
    expect(ray.opticalDepth).toBe(ORDERED_FOG_MAX_TAU)
    expect(ray.transmittance).toBeCloseTo(Math.exp(-16), 15)
    expect(ray.transmittance).toBeGreaterThan(0)
  })

  it('coverage is monotonic in depth and saturates, never inverted', () => {
    let previous = -Infinity
    for (let depth = 0; depth <= 60; depth += 2) {
      const coverage = evaluateOrderedFogRay({ fog, camera: cam, direction: forward, depth })
        .continuousCoverage
      expect(coverage).toBeGreaterThanOrEqual(previous)
      expect(coverage).toBeLessThanOrEqual(1)
      previous = coverage
    }
  })
})

describe('height fog integration', () => {
  const fog = fogAt({
    density: 0,
    heightDensity: 0.2,
    referenceHeight: 2,
    heightScale: 3,
    clearDistance: 0,
  })

  function quadrature(cameraY: number, dirY: number, t0: number, t1: number): number {
    // Independent Simpson integration of the density profile.
    const steps = 4000
    const h = (t1 - t0) / steps
    let sum = 0
    for (let i = 0; i <= steps; i++) {
      const t = t0 + i * h
      const w = i === 0 || i === steps ? 1 : i % 2 === 1 ? 4 : 2
      sum += w * orderedFogHeightDensityAt(fog, cameraY + dirY * t)
    }
    return (sum * h) / 3
  }

  it('density profile: full at/below reference, exponential above', () => {
    expect(orderedFogHeightDensityAt(fog, 0)).toBeCloseTo(0.2, 12)
    expect(orderedFogHeightDensityAt(fog, 2)).toBeCloseTo(0.2, 12)
    expect(orderedFogHeightDensityAt(fog, 5)).toBeCloseTo(0.2 * Math.exp(-1), 12)
    expect(orderedFogHeightDensityAt(fog, 11)).toBeCloseTo(0.2 * Math.exp(-3), 12)
  })

  it('horizontal-ray limit above the layer uses the constant local density', () => {
    const tau = orderedFogHeightOpticalDepth(fog, 5, 0, 0, 10)
    expect(tau).toBeCloseTo(0.2 * Math.exp(-1) * 10, 12)
    const laid = orderedFogHeightOpticalDepth(fog, 0, 0, 0, 10)
    expect(laid).toBeCloseTo(2, 12)
  })

  it('analytic integral matches quadrature: up, down-crossing, down', () => {
    const cases: Array<[number, number]> = [
      [0, 0.6], // rising through/above the reference
      [8, -0.8], // falling from above, crossing the reference inside
      [10, -1], // falling, crossing late
      [0.5, -0.5], // entirely below the reference
      [6, 1], // entirely above, rising
    ]
    for (const [cameraY, dirY] of cases) {
      const analytic = orderedFogHeightOpticalDepth(fog, cameraY, dirY, 0, 12)
      // Simpson over the derivative kink at the reference crossing:
      // agreement to ~1e-7 is quadrature-limited, not analytic error.
      expect(analytic).toBeCloseTo(quadrature(cameraY, dirY, 0, 12), 6)
    }
  })

  it('near-horizontal rays converge on the horizontal limit (no blow-up)', () => {
    const horizontal = orderedFogHeightOpticalDepth(fog, 4, 0, 0, 10)
    for (const dirY of [1e-9, -1e-9, 1e-6, -1e-6]) {
      const tau = orderedFogHeightOpticalDepth(fog, 4, dirY, 0, 10)
      expect(Number.isFinite(tau)).toBe(true)
      expect(tau).toBeCloseTo(horizontal, 4)
    }
  })

  it('distance and height optical depths add before the cap', () => {
    const both = fogAt({ density: 0.1, heightDensity: 0.2, referenceHeight: 0, heightScale: 5 })
    const ray = evaluateOrderedFogRay({
      fog: both, camera: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, depth: 10,
    })
    // Horizontal ray at the reference height: height tau = 0.2 * 10.
    expect(ray.heightOpticalDepth).toBeCloseTo(2, 12)
    expect(ray.distanceOpticalDepth).toBeCloseTo(1, 12)
    expect(ray.transmittance).toBeCloseTo(Math.exp(-3), 12)
  })
})

describe('ordered coverage (u = a(N-1), Bayer upper-neighbour)', () => {
  it('endpoints hold for every threshold and level count', () => {
    for (const levels of [2, 3, 4, 8, 32]) {
      for (const threshold of [0, 0.03125, 0.5, 0.96875]) {
        expect(orderedFogOrderedCoverage(0, levels, threshold)).toBe(0)
        expect(orderedFogOrderedCoverage(1, levels, threshold)).toBe(1)
        expect(orderedFogMixedCoverage(0, levels, threshold, 1)).toBe(0)
        expect(orderedFogMixedCoverage(1, levels, threshold, 1)).toBe(1)
      }
    }
  })

  it('fraction above the centered threshold selects the upper neighbour', () => {
    // N=4, a=0.5 -> u=1.5: frac 0.5 rounds up only past threshold 0.5.
    expect(orderedFogOrderedCoverage(0.5, 4, 0.46875)).toBeCloseTo(2 / 3, 12)
    expect(orderedFogOrderedCoverage(0.5, 4, 0.53125)).toBeCloseTo(1 / 3, 12)
    // Exactly at the fraction does not round up (strictly exceeds).
    expect(orderedFogOrderedCoverage(0.5, 4, 0.5)).toBeCloseTo(1 / 3, 12)
    // Strength 0 ignores the threshold entirely (pure continuous).
    expect(orderedFogMixedCoverage(0.5, 4, 0.97, 0)).toBe(0.5)
  })

  it('ordered output only ever takes the N discrete levels', () => {
    const levels = new Set<number>()
    for (let i = 0; i <= 200; i++) {
      levels.add(orderedFogOrderedCoverage(i / 200, 8, 0.37))
    }
    expect([...levels].sort((a, b) => a - b)).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map((k) => k / 7),
    )
  })

  it('uniform 4x4 tile matches target within one neighbour increment / 16', () => {
    for (const levels of [4, 8, 2]) {
      const bound = 1 / (levels - 1) / 16 + 1e-12
      for (let i = 0; i <= 100; i++) {
        const a = i / 100
        const mean = orderedFogUniformTileMeanCoverage(a, levels, 1)
        expect(Math.abs(mean - a)).toBeLessThanOrEqual(bound)
        // Mixed coverage only shrinks the tile error.
        const mixed = orderedFogUniformTileMeanCoverage(a, levels, 0.9)
        expect(Math.abs(mixed - a)).toBeLessThanOrEqual(bound)
      }
    }
  })

  it('mixed coverage is monotonic in a for a fixed threshold', () => {
    let previous = -Infinity
    for (let i = 0; i <= 200; i++) {
      const mixed = orderedFogMixedCoverage(i / 200, 4, 0.4, 0.9)
      expect(mixed).toBeGreaterThanOrEqual(previous - 1e-12)
      previous = mixed
    }
    expect(previous).toBe(1)
  })

  it('Bayer mirror matches the legacy table exactly', () => {
    expect(ORDERED_FOG_BAYER_4X4).toEqual([...BAYER_4X4])
    for (let y = -2; y < 6; y++) {
      for (let x = -2; x < 6; x++) {
        expect(orderedFogBayerThreshold({ x, y })).toBe(bayer4x4Threshold(x, y))
      }
    }
    expect(ORDERED_FOG_CELL_PHASE).toEqual({ x: 1, y: 2 })
  })
})

describe('cells: screen/world anchoring, DPR, aspect, drift', () => {
  it('screen cell groups logical pixels top-left at cellPx and adds the phase', () => {
    expect(orderedFogScreenCell({ logicalPixelX: 0, logicalPixelYTopLeft: 0, cellPx: 2 }))
      .toEqual({ x: ORDERED_FOG_CELL_PHASE.x, y: ORDERED_FOG_CELL_PHASE.y })
    expect(orderedFogScreenCell({ logicalPixelX: 1.9, logicalPixelYTopLeft: 3.9, cellPx: 2 }))
      .toEqual({ x: 1, y: 3 })
    expect(orderedFogScreenCell({ logicalPixelX: 2, logicalPixelYTopLeft: 4, cellPx: 2 }))
      .toEqual({ x: 2, y: 4 })
  })

  it('DPR: same logical pixel from device pixels agrees at DPR 1 and 2', () => {
    const cellAt = (deviceX: number, deviceY: number, pixelRatio: number) =>
      orderedFogScreenCell({
        logicalPixelX: deviceX / pixelRatio,
        logicalPixelYTopLeft: deviceY / pixelRatio,
        cellPx: 2,
      })
    expect(cellAt(10, 20, 1)).toEqual(cellAt(20, 40, 2))
    expect(cellAt(10, 20, 1)).toEqual(cellAt(15, 30, 1.5))
    // Threshold therefore identical too (pattern stable across DPR).
    expect(
      orderedFogBayerThreshold(cellAt(10, 20, 1)),
    ).toBe(orderedFogBayerThreshold(cellAt(20, 40, 2)))
  })

  it('aspect: same logical coordinates give the same cell in any viewport', () => {
    const wide = orderedFogScreenCell({ logicalPixelX: 300, logicalPixelYTopLeft: 40, cellPx: 2 })
    const tall = orderedFogScreenCell({ logicalPixelX: 300, logicalPixelYTopLeft: 40, cellPx: 2 })
    expect(wide).toEqual(tall)
    // A point exists in both aspects at the same logical cell; the
    // pattern is never stretched by the framebuffer aspect.
    expect(wide).toEqual({ x: 151, y: 22 })
  })

  it('drift uses explicit timeline time only (seek-stable)', () => {
    const at = (timeSeconds: number) =>
      orderedFogScreenCell({
        logicalPixelX: 10, logicalPixelYTopLeft: 10, cellPx: 2,
        driftX: 4, driftY: -2, timeSeconds,
      })
    expect(at(0)).toEqual({ x: 6, y: 7 })
    // Repeating the same explicit time reproduces the cell exactly,
    // regardless of intervening samples at other times.
    at(3); at(1.5)
    expect(at(3)).toEqual(at(3))
    expect(at(3)).not.toEqual(at(0))
    // No drift configured: time cannot move the pattern.
    expect(
      orderedFogScreenCell({ logicalPixelX: 10, logicalPixelYTopLeft: 10, cellPx: 2, timeSeconds: 99 }),
    ).toEqual(at(0))
  })

  it('world cell mirrors dominant-plane projection and is camera independent', () => {
    const point = { x: 1.25, y: 0.5, z: -2 }
    const normalZ = { x: 0, y: 0, z: 1 }
    expect(orderedFogWorldProjectedCoordinates(point, normalZ)).toEqual({ x: 1.25, y: 0.5 })
    expect(orderedFogWorldProjectedCoordinates(point, { x: 2, y: 1, z: 0 })).toEqual({ x: -2, y: 0.5 })
    expect(orderedFogWorldProjectedCoordinates(point, { x: 0, y: 3, z: 1 })).toEqual({ x: 1.25, y: -2 })
    expect(orderedFogWorldProjectedCoordinates(point, { x: 0, y: 0, z: 0 })).toEqual({ x: 1.25, y: 0.5 })
    const cell = orderedFogWorldCell({
      worldPosition: point, worldNormal: normalZ, worldCellSize: 0.25,
    })
    expect(cell).toEqual({ x: 6, y: 4 }) // floor(1.25/0.25)+1, floor(0.5/0.25)+2
    // Camera translation cannot enter: the cell function takes no
    // camera, and the same world point re-evaluated keeps its cell.
    expect(orderedFogWorldCell({
      worldPosition: point, worldNormal: normalZ, worldCellSize: 0.25,
    })).toEqual(cell)
  })

  it('world footprint fade: fully ordered at >=2px/cell, continuous at <=1', () => {
    expect(orderedFogFootprintFade(0.25, 0.125)).toBe(1)
    expect(orderedFogFootprintFade(0.25, 0.25)).toBe(0)
    expect(orderedFogFootprintFade(0.25, 0)).toBe(1)
    expect(orderedFogFootprintFade(0.25, Number.NaN)).toBe(1)
    const mid = orderedFogFootprintFade(0.25, 0.25 / 1.5)
    expect(mid).toBeGreaterThan(0)
    expect(mid).toBeLessThan(1)
  })
})

describe('surface composition and alpha policies', () => {
  const fog = fogAt({
    density: 10, // saturated coverage 1 at any depth > 0 (tau capped)
    tint: [255, 255, 255],
    scattering: 0.5,
    alphaPolicy: 'preserve',
  })
  const grey = orderedFogColor(fog)
  expect(grey).toEqual([0.5, 0.5, 0.5])

  it('opaque surface at full coverage becomes the fog colour (both policies)', () => {
    for (const alphaPolicy of ['preserve', 'coverage'] as const) {
      const f = fogAt({ density: 4, tint: [255, 255, 255], scattering: 0.5, alphaPolicy })
      const out = applyOrderedFogComposite({
        sceneRgb: [1, 0, 0], alpha: 1, fog: f, coverage: 1,
      })
      expect(out.rgb).toEqual([0.5, 0.5, 0.5])
      expect(out.alpha).toBe(1)
    }
  })

  it('partial coverage blends scene toward tinted scattering', () => {
    const out = applyOrderedFogComposite({
      sceneRgb: [1, 0, 0], alpha: 1, fog, coverage: 0.25,
    })
    expect(out.rgb[0]).toBeCloseTo(0.75 + 0.5 * 0.25, 12)
    expect(out.rgb[1]).toBeCloseTo(0.125, 12)
    expect(out.alpha).toBe(1)
  })

  it("preserve: alpha never invented; fog-only pixel stays transparent", () => {
    const out = applyOrderedFogComposite({
      sceneRgb: [0.2, 0.4, 0.6], alpha: 0.5, fog, coverage: 1,
    })
    expect(out.alpha).toBe(0.5)
    expect(out.rgb).toEqual([0.5, 0.5, 0.5])
    const hole = applyOrderedFogComposite({
      sceneRgb: [0.2, 0.4, 0.6], alpha: 0, fog, coverage: 1,
    })
    expect(hole.alpha).toBe(0)
    expect(hole.premultiplied).toEqual([0, 0, 0])
    // Straight RGB on a fog-only pixel is defined as the fog colour.
    expect(hole.rgb).toEqual([0.5, 0.5, 0.5])
  })

  it("coverage: fog is an over-layer; fog-only alpha equals coverage", () => {
    const f = fogAt({ density: 0.1, tint: [255, 255, 255], scattering: 0.5, alphaPolicy: 'coverage' })
    const hole = applyOrderedFogComposite({
      sceneRgb: [0.2, 0.4, 0.6], alpha: 0, fog: f, coverage: 0.4,
    })
    expect(hole.alpha).toBeCloseTo(0.4, 12)
    expect(hole.premultiplied).toEqual([0.2, 0.2, 0.2])
    expect(hole.rgb).toEqual([0.5, 0.5, 0.5])
    const partial = applyOrderedFogComposite({
      sceneRgb: [1, 0, 0], alpha: 0.5, fog: f, coverage: 0.4,
    })
    expect(partial.alpha).toBeCloseTo(0.4 + 0.5 * 0.6, 12)
  })

  it('premultiplied edges scale linearly under preserve', () => {
    const full = applyOrderedFogComposite({
      sceneRgb: [1, 1, 1], alpha: 1, fog, coverage: 0.5,
    })
    const half = applyOrderedFogComposite({
      sceneRgb: [1, 1, 1], alpha: 0.5, fog, coverage: 0.5,
    })
    // Half-coverage edge premultiplied output is exactly half the
    // full-coverage one: edges cannot gain or lose coverage.
    expect(half.premultiplied[0]).toBeCloseTo(full.premultiplied[0] * 0.5, 12)
    expect(half.alpha).toBe(0.5)
    const premultIn = applyOrderedFogComposite({
      sceneRgb: [0.5, 0.5, 0.5], alpha: 0.5, fog, coverage: 0.5, premultiplied: true,
    })
    expect(premultIn.premultiplied).toEqual(half.premultiplied)
  })

  it('zero coverage returns the scene colour and alpha untouched', () => {
    const out = applyOrderedFogComposite({
      sceneRgb: [0.3, 0.6, 0.9], alpha: 0.75, fog, coverage: 0,
    })
    expect(out.rgb).toEqual([0.3, 0.6, 0.9])
    expect(out.alpha).toBe(0.75)
  })

  it('black tint / zero scattering fades distant surfaces to exact black', () => {
    const blackFog = fogAt({ density: 4, tint: [0, 0, 0], scattering: 1 })
    expect(orderedFogColor(blackFog)).toEqual([0, 0, 0])
    const out = applyOrderedFogComposite({
      sceneRgb: [1, 1, 1], alpha: 1, fog: blackFog, coverage: 1,
    })
    expect(out.rgb).toEqual([0, 0, 0])
    const noScatter = fogAt({ density: 4, tint: [255, 255, 255], scattering: 0 })
    const out2 = applyOrderedFogComposite({
      sceneRgb: [1, 1, 1], alpha: 1, fog: noScatter, coverage: 1,
    })
    expect(out2.rgb).toEqual([0, 0, 0])
  })
})

describe('background policy: black preservation and sky', () => {
  const threshold = 0.46875

  it('clear policy returns black opaque and transparent clears exactly', () => {
    const f = fogAt({ density: 0.5, backgroundPolicy: 'clear', tint: [255, 255, 255] })
    const black = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0], clearAlpha: 1, fog: f,
      camera: cam, direction: forward, threshold,
    })
    expect(black.rgb).toEqual([0, 0, 0])
    expect(black.alpha).toBe(1)
    expect(black.coverage).toBe(0)
    const transparent = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0], clearAlpha: 0, fog: f,
      camera: cam, direction: forward, threshold,
    })
    expect(transparent.rgb).toEqual([0, 0, 0])
    expect(transparent.alpha).toBe(0)
    expect(transparent.premultiplied).toEqual([0, 0, 0])
  })

  it('sky policy fogs empty depth over an opaque black clear', () => {
    const f = fogAt({
      density: 0.1, skyDistance: 10, backgroundPolicy: 'sky',
      tint: [255, 255, 255], scattering: 1, orderedStrength: 0, levels: 4,
    })
    const out = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0], clearAlpha: 1, fog: f,
      camera: cam, direction: forward, threshold,
    })
    const expected = 1 - Math.exp(-1)
    expect(out.coverage).toBeCloseTo(expected, 12)
    expect(out.alpha).toBe(1)
    expect(out.rgb[0]).toBeCloseTo(expected, 12)
  })

  it('sky policy over a transparent clear gives fog-only alpha = coverage', () => {
    const f = fogAt({
      density: 0.1, skyDistance: 10, backgroundPolicy: 'sky',
      tint: [255, 255, 255], scattering: 0.5, orderedStrength: 0, levels: 4,
    })
    const out = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0], clearAlpha: 0, fog: f,
      camera: cam, direction: forward, threshold,
    })
    const expected = 1 - Math.exp(-1)
    expect(out.alpha).toBeCloseTo(expected, 12)
    expect(out.premultiplied[0]).toBeCloseTo(0.5 * expected, 12)
    expect(out.rgb).toEqual([0.5, 0.5, 0.5])
  })
})

describe('end-to-end surface fog, camera translation and seek parity', () => {
  const fog = fogAt(RETRO_ORDERED_FOG_PRESET)

  it('near surface is unfogged; far surface reaches the plateau', () => {
    const near = applyOrderedFogToSurface({
      sceneRgb: [1, 1, 1], alpha: 1, fog,
      camera: cam, direction: forward, depth: 1, threshold,
    })
    expect(near.coverage).toBe(0)
    expect(near.rgb).toEqual([1, 1, 1])
    const far = applyOrderedFogToSurface({
      sceneRgb: [1, 1, 1], alpha: 1, fog,
      camera: cam, direction: forward, depth: 1000, threshold,
    })
    expect(far.coverage).toBeGreaterThan(0)
    expect(far.rgb[0]).toBeLessThan(1)
    expect(far.rgb[0]).toBeGreaterThan(fog.tintLinear[0]!)
  })

  const threshold = orderedFogBayerThreshold({ x: 5, y: 5 })

  it('camera translation: world cell constant, coverage follows distance only', () => {
    const point = { x: 3, y: 1, z: 20 }
    const cell = orderedFogWorldCell({
      worldPosition: point, worldNormal: { x: 0, y: 0, z: -1 }, worldCellSize: fog.worldCellSize,
    })
    const t = orderedFogBayerThreshold(cell)
    const nearCam = applyOrderedFogAtSurfacePoint({
      sceneRgb: [1, 1, 1], alpha: 1, fog,
      camera: { x: 3, y: 1, z: 0 }, surfaceWorldPosition: point, threshold: t,
    })
    const farCam = applyOrderedFogAtSurfacePoint({
      sceneRgb: [1, 1, 1], alpha: 1, fog,
      camera: { x: 3, y: 1, z: -20 }, surfaceWorldPosition: point, threshold: t,
    })
    // Same world point, same threshold: only the ray distance (and
    // hence continuous coverage) changed — the pattern did not crawl.
    expect(nearCam.continuousCoverage).toBeLessThan(farCam.continuousCoverage)
    expect(orderedFogWorldCell({
      worldPosition: point, worldNormal: { x: 0, y: 0, z: -1 }, worldCellSize: fog.worldCellSize,
    })).toEqual(cell)
  })

  it('repeat-seek parity: identical inputs are bit-identical, interleaved or not', () => {
    const input = {
      sceneRgb: [0.8, 0.5, 0.2] as const, alpha: 0.9, fog,
      camera: { x: 1, y: 2, z: -3 }, surfaceWorldPosition: { x: 4, y: 1, z: 25 },
      threshold,
    }
    const first = applyOrderedFogAtSurfacePoint(input)
    // Interleave unrelated evaluations (other times/depths/params).
    applyOrderedFogAtSurfacePoint({ ...input, threshold: 0.1 })
    evaluateOrderedFogRay({ fog: base, camera: cam, direction: forward, depth: 50 })
    for (let i = 0; i < 50; i++) {
      expect(applyOrderedFogAtSurfacePoint(input)).toEqual(first)
    }
  })

  it('negligible flicker: stationary evaluation never changes', () => {
    const input = {
      sceneRgb: [0.4, 0.4, 0.4] as const, alpha: 1, fog,
      camera: cam, direction: forward, depth: 18, threshold,
    }
    const first = applyOrderedFogToSurface(input)
    for (let i = 0; i < 100; i++) {
      const again = applyOrderedFogToSurface(input)
      expect(again.coverage).toBe(first.coverage)
      expect(again.rgb).toEqual(first.rgb)
    }
  })
})

describe('ordered-fog property lanes', () => {
  const registry = createOrderedFogPropertyRegistry()

  function lane(
    targetKind: PropertyLane['targetKind'],
    targetId: string,
    property: string,
    keys: PropertyLane['keys'],
  ): PropertyLane {
    return { targetKind, targetId, property, keys }
  }

  it('composes with R02 and R05 registries without collision', () => {
    expect(() =>
      createOrderedFogPropertyRegistry(CINEMATIC_PROPERTY_REGISTRY),
    ).not.toThrow()
    expect(() =>
      createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    ).not.toThrow()
    const merged = createOrderedFogPropertyRegistry(
      createCinematicPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    )
    expect(merged.size).toBeGreaterThan(registry.size)
    expect(ORDERED_FOG_PROPERTY_DESCRIPTORS).toHaveLength(19)
  })

  it('samples lanes and merges them onto the record (incl. tint bytes)', () => {
    const document = createProject({
      id: 'p-fog',
      name: 'Fog',
      materials: [{ id: 'mat-1', name: 'M', color: [255, 255, 255, 255] }],
    })
    const tracks = resolvePropertyTracks(
      document,
      {
        id: 'clip-1',
        name: 'Clip',
        endFrame: 48,
        tracks: [],
        propertyTracks: [
          lane('project', 'project', 'fogEnabled', [
            { frame: 0, value: false },
            { frame: 12, value: true },
          ]),
          lane('project', 'project', 'fogDensity', [
            { frame: 0, value: 0.05 },
            { frame: 24, value: 0.15 },
          ]),
          lane('project', 'project', 'fogTint', [
            { frame: 0, value: [1, 0.5, 0] },
          ]),
          lane('project', 'project', 'fogAnchor', [
            { frame: 0, value: 'world' },
          ]),
          lane('project', 'project', 'fogBackgroundPolicy', [
            { frame: 0, value: 'sky' },
          ]),
          lane('project', 'project', 'fogClearDistance', [
            { frame: 0, value: 30 },
          ]),
          lane('project', 'project', 'fogFarDistance', [
            { frame: 0, value: 10 },
          ]),
        ],
      } as never,
      { registry },
    )
    const early = samplePropertyTracks(tracks, 0)
    const mergedEarly = mergeOrderedFogOverlay(null, early)!
    expect(mergedEarly).toMatchObject({
      enabled: false,
      density: 0.05,
      anchor: 'world',
      backgroundPolicy: 'sky',
      tint: [255, 128, 0],
    })
    expect(resolveOrderedFog(mergeOrderedFogOverlay(null, early))).toBeNull()

    const mid = samplePropertyTracks(tracks, 24)
    const merged = mergeOrderedFogOverlay(null, mid)!
    expect(merged.density).toBeCloseTo(0.15, 12)
    const resolved = resolveOrderedFog(merged)!
    // Sampled clear(30)/far(10) crossing clamps at resolve time.
    expect(resolved.clearDistance).toBe(30)
    expect(resolved.farDistance).toBe(30)
    expect(resolved.tintLinear[0]).toBe(1)
    expect(resolved.tintLinear[2]).toBe(0)

    // Out-of-order repeat seek reproduces the same overlay exactly.
    samplePropertyTracks(tracks, 0)
    expect(samplePropertyTracks(tracks, 24)).toEqual(mid)

    const authored: OrderedFogRecord = { density: 0.5, levels: 3 }
    const overridden = mergeOrderedFogOverlay(authored, mid)!
    expect(authored).toEqual({ density: 0.5, levels: 3 })
    expect(overridden.levels).toBe(3)
    expect(overridden.density).toBeCloseTo(0.15, 12)
  })

  it('no fog lanes and no base record stays legacy (null)', () => {
    const empty = samplePropertyTracks([], 0)
    expect(mergeOrderedFogOverlay(undefined, empty)).toBeNull()
    expect(mergeOrderedFogOverlay({ levels: 4 }, empty)).toEqual({ levels: 4 })
  })
})

describe('uniform packing and GLSL mirror', () => {
  it('packs a resolved record and inactive defaults', () => {
    const fog = fogAt({
      density: 0.1, heightDensity: 0.2, clearDistance: 3, farDistance: 30,
      levels: 6, orderedStrength: 0.5, cellPx: 3, worldCellSize: 0.5,
      anchor: 'world', tint: [255, 0, 0], scattering: 2,
      referenceHeight: 1, heightScale: 4, driftX: 1, driftY: -1,
      alphaPolicy: 'coverage', backgroundPolicy: 'sky',
    })
    const pack = orderedFogUniformPack(fog)
    expect(pack.active).toBe(1)
    expect(pack.tint).toEqual([2, 0, 0])
    expect(pack.paramsA).toEqual([0.1, 0.2, 3, 30])
    expect(pack.paramsB).toEqual([6, 0.5, 3, 0.5])
    expect(pack.paramsC).toEqual([1, 4, 2, 30])
    expect(pack.drift).toEqual([1, -1])
    expect(pack.anchor).toBe(1)
    expect(pack.alphaPolicy).toBe(1)
    expect(pack.backgroundPolicy).toBe(1)
    const inactive = orderedFogUniformPack(null)
    expect(inactive.active).toBe(0)
    expect(inactive.paramsA[3]).toBe(ORDERED_FOG_UNBOUNDED_FAR)
    expect(orderedFogShaderBudget()).toEqual({ uniformVectors: 4, maxTau: 16 })
  })

  it('carries the marker, interval/height/ordered/composite functions', () => {
    expect(ORDERED_FOG_GLSL).toContain(ORDERED_FOG_SHADER_MARKER)
    expect(ORDERED_FOG_GLSL).toContain('orderedFogEvaluate(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogHeightSegment(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogOrderedCoverage(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogMixedCoverage(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogCompositePremultiplied(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogBackground(')
    expect(ORDERED_FOG_GLSL).toContain('orderedFogBayer4(')
    expect(ORDERED_FOG_GLSL).toContain('clamp(tauDistance + tauHeight, 0.0, 16.0)')
    expect(ORDERED_FOG_GLSL).toContain('(1.0 - exp(-x)) / x')
    expect(ORDERED_FOG_GLSL).toContain('1.0 - x * 0.5 + x * x / 6.0')
    const open = (ORDERED_FOG_GLSL.match(/\{/g) ?? []).length
    const close = (ORDERED_FOG_GLSL.match(/\}/g) ?? []).length
    expect(open).toBe(close)
  })
})
