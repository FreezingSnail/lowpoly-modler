import { describe, expect, it } from 'vitest'
import {
  CINEMATIC_BAYER_4X4,
  CINEMATIC_TONE_GLSL,
  CINEMATIC_TONE_SHADER_MARKER,
  DEFAULT_CINEMATIC_TONE,
  cinematicBandLuminance,
  cinematicBayerThreshold,
  cinematicLuminance,
  cinematicMaterialOverridesFromOverlay,
  cinematicQuantizeIrradiance,
  cinematicRestCell,
  cinematicScreenCell,
  cinematicToneCurve,
  cinematicToneCurveRgb,
  cinematicToneSummary,
  coupleLocalIrradiance,
  coupleLocalSpecular,
  createCinematicPropertyRegistry,
  mergeCinematicToneOverlay,
  resolveCinematicTone,
  shadeCinematicSurface,
  type CinematicToneRecord,
} from './cinematicTone'
import {
  BAYER_4X4,
  bayer4x4Threshold,
  quantizeShadeBand,
  restGrainCell,
  shadeFactorForBand,
} from './ditheredLighting'
import { createProject } from '../editor/document'
import { LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import {
  resolvePropertyTracks,
  samplePropertyTracks,
} from '../editor/propertyLanes'
import type { PropertyLane } from '../editor/animationTypes'

const base = resolveCinematicTone({})!

describe('resolveCinematicTone (R05 opt-in)', () => {
  it('absent or disabled resolves null (legacy path)', () => {
    expect(resolveCinematicTone(undefined)).toBeNull()
    expect(resolveCinematicTone(null)).toBeNull()
    expect(resolveCinematicTone({ enabled: false })).toBeNull()
    expect(resolveCinematicTone({ enabled: false, exposure: 3 })).toBeNull()
  })

  it('present record resolves with documented defaults', () => {
    expect(base).toEqual(DEFAULT_CINEMATIC_TONE)
    expect(cinematicToneSummary(null)).toBeNull()
    expect(cinematicToneSummary(base)).toEqual({ ...DEFAULT_CINEMATIC_TONE })
  })

  it('clamps every field and rounds bands; non-finite falls back per field', () => {
    const tone = resolveCinematicTone({
      blackPoint: 5,
      shadowFloor: -2,
      exposure: 100,
      shoulder: 7,
      bands: 3.6,
      strength: -1,
      cellPx: 99,
      restCellSize: 0,
      anchor: 'screen',
      localCoupling: 'legacy',
    })!
    expect(tone.blackPoint).toBe(0.999)
    expect(tone.shadowFloor).toBe(0)
    expect(tone.exposure).toBe(32)
    expect(tone.shoulder).toBe(1)
    expect(tone.bands).toBe(4)
    expect(tone.strength).toBe(0)
    expect(tone.cellPx).toBe(16)
    expect(tone.restCellSize).toBe(DEFAULT_CINEMATIC_TONE.restCellSize)
    expect(tone.anchor).toBe('screen')
    expect(tone.localCoupling).toBe('legacy')

    const nan = resolveCinematicTone({
      exposure: Number.NaN,
      bands: Number.POSITIVE_INFINITY,
      restCellSize: Number.NaN,
    })!
    expect(nan.exposure).toBe(1)
    expect(nan.bands).toBe(8)
    expect(nan.restCellSize).toBe(1 / 64)
  })

  it('does not mutate the authored record', () => {
    const record: CinematicToneRecord = { exposure: 2, bands: 4 }
    resolveCinematicTone(record)
    expect(record).toEqual({ exposure: 2, bands: 4 })
  })
})

describe('cinematic tone curve', () => {
  it('zero irradiance is exactly the shadow floor (black when floor is 0)', () => {
    expect(cinematicToneCurve(0, base)).toBe(0)
    expect(cinematicToneCurve(0, resolveCinematicTone({ shadowFloor: 0.1 })!)).toBe(0.1)
    // Exposure/black point cannot lift a truly dark input off the floor.
    const crushed = resolveCinematicTone({ exposure: 32, blackPoint: 0.9 })!
    expect(cinematicToneCurve(0, crushed)).toBe(0)
    expect(cinematicToneCurve(-3, crushed)).toBe(0)
    expect(cinematicToneCurve(Number.NaN, crushed)).toBe(0)
  })

  it('is monotonic over a wide irradiance ramp for varied records', () => {
    const records: CinematicToneRecord[] = [
      {},
      { exposure: 0.25, shoulder: 0 },
      { exposure: 4, shoulder: 0.3, blackPoint: 0.2 },
      { exposure: 2, shadowFloor: 0.15, blackPoint: 0.5, shoulder: 1 },
      { exposure: 32, shoulder: 0.05 },
    ]
    for (const record of records) {
      const tone = resolveCinematicTone(record)!
      let previous = -Infinity
      for (let i = 0; i <= 400; i++) {
        const x = (i / 40) ** 1.5 // 0..~31.6, denser in the shadows
        const y = cinematicToneCurve(x, tone)
        expect(y).toBeGreaterThanOrEqual(previous)
        expect(y).toBeLessThanOrEqual(1)
        previous = y
      }
      expect(previous).toBeCloseTo(1, 6)
    }
  })

  it('midtone exposure raises midtones; shoulder compresses highlights', () => {
    const plain = resolveCinematicTone({ shoulder: 0 })!
    const exposed = resolveCinematicTone({ shoulder: 0, exposure: 2 })!
    // Below the knee the curve is the exposure multiplier (pre-normalization 1).
    expect(cinematicToneCurve(0.25, plain)).toBeCloseTo(0.25, 12)
    expect(cinematicToneCurve(0.25, exposed)).toBeCloseTo(0.5, 12)
    // Hard shoulder (0) clips at 1; a soft shoulder (1) stays below the
    // hard clip at the same over-1 input and approaches 1 asymptotically.
    const soft = resolveCinematicTone({ shoulder: 1 })!
    expect(cinematicToneCurve(2, plain)).toBe(1)
    expect(cinematicToneCurve(2, soft)).toBeLessThan(1)
    expect(cinematicToneCurve(2, soft)).toBeCloseTo((1 + (1 - Math.exp(-1))) / 2, 12)
    expect(cinematicToneCurve(50, soft)).toBeGreaterThan(cinematicToneCurve(2, soft))
    expect(cinematicToneCurve(50, soft)).toBeLessThanOrEqual(1)
  })

  it('black point crushes below-threshold input to the floor only', () => {
    const tone = resolveCinematicTone({ blackPoint: 0.25, shoulder: 0 })!
    expect(cinematicToneCurve(0.1, tone)).toBe(0)
    expect(cinematicToneCurve(0.25, tone)).toBe(0)
    expect(cinematicToneCurve(0.5, tone)).toBeGreaterThan(0)
    const floored = resolveCinematicTone({ blackPoint: 0.25, shadowFloor: 0.1, shoulder: 0 })!
    expect(cinematicToneCurve(0.1, floored)).toBe(0.1)
  })
})

describe('cinematic band quantization', () => {
  it('preserves endpoints for every threshold, strength and band count', () => {
    for (const bands of [2, 3, 8, 32]) {
      const tone = resolveCinematicTone({ bands, shadowFloor: 0.05 })!
      for (const strength of [0, 0.5, 1]) {
        const t = resolveCinematicTone({ bands, shadowFloor: 0.05, strength })!
        for (const threshold of [0, 0.03125, 0.5, 0.96875]) {
          expect(cinematicBandLuminance(0.05, threshold, t)).toBe(0.05)
          expect(cinematicBandLuminance(1, threshold, t)).toBe(1)
        }
        void tone
      }
    }
  })

  it('visible dark bands: a fixed-threshold ramp shows exactly the band levels', () => {
    const tone = resolveCinematicTone({ bands: 4, strength: 0, shadowFloor: 0 })!
    // Strength 0 => threshold-independent hard bands at 0, 1/3, 2/3, 1.
    const levels = new Set<number>()
    let previous = -Infinity
    for (let i = 0; i <= 200; i++) {
      const tonedLuma = i / 200
      const quantized = cinematicBandLuminance(tonedLuma, 0.77, tone)
      expect(quantized).toBeGreaterThanOrEqual(previous)
      levels.add(quantized)
      previous = quantized
    }
    expect([...levels].sort((a, b) => a - b)).toEqual([0, 1 / 3, 2 / 3, 1])
    // The darkest band spans a visible step, not a hairline.
    expect(cinematicBandLuminance(0.1, 0.5, tone)).toBe(0)
    expect(cinematicBandLuminance(0.2, 0.5, tone)).toBe(1 / 3)
  })

  it('ordered threshold selects adjacent bands; strength 0 ignores it', () => {
    const tone = resolveCinematicTone({ bands: 4, strength: 1 })!
    // u=0.5 -> floor(1.5 + T): T low => band 1, T high => band 2.
    expect(cinematicBandLuminance(0.5, 0.03, tone)).toBeCloseTo(1 / 3, 12)
    expect(cinematicBandLuminance(0.5, 0.97, tone)).toBeCloseTo(2 / 3, 12)
    const hard = resolveCinematicTone({ bands: 4, strength: 0 })!
    expect(cinematicBandLuminance(0.5, 0.03, hard)).toBeCloseTo(2 / 3, 12)
    expect(cinematicBandLuminance(0.5, 0.97, hard)).toBeCloseTo(2 / 3, 12)
  })

  it('per-material bands/strength override the scene record', () => {
    const tone = resolveCinematicTone({ bands: 8, strength: 1 })!
    const overridden = cinematicBandLuminance(0.5, 0.9, tone, { bands: 2 })
    expect(overridden).toBe(1) // 2 bands: floor(0.5 + 0.9) = 1 -> top
    const hard = cinematicBandLuminance(0.5, 0.9, tone, { strength: 0 })
    // floor(0.5*7 + 0.5) = 4 -> 4/7
    expect(hard).toBeCloseTo(4 / 7, 12)
  })

  it('gray reference ramp through quantize is monotonic and reaches every band', () => {
    const tone = resolveCinematicTone({ bands: 5, strength: 1, exposure: 1.5 })!
    const levels = new Set<number>()
    let previousLuma = -Infinity
    for (let i = 0; i <= 120; i++) {
      const x = i / 20 // irradiance 0..6
      const out = cinematicQuantizeIrradiance([x, x, x], 0.5, tone)
      const luma = cinematicLuminance(out)
      expect(luma).toBeGreaterThanOrEqual(previousLuma - 1e-12)
      levels.add(Math.round(luma * 1e9) / 1e9)
      previousLuma = luma
    }
    expect(levels.size).toBe(5)
    expect(previousLuma).toBeCloseTo(1, 9)
  })

  it('single-channel ramp is monotonic per channel and hue-preserving in ratio', () => {
    const tone = resolveCinematicTone({ bands: 6, strength: 0.75 })!
    let previous = -Infinity
    for (let i = 0; i <= 100; i++) {
      const x = i / 25
      const out = cinematicQuantizeIrradiance([x, 0, 0], 0.4, tone)
      expect(out[0]).toBeGreaterThanOrEqual(previous - 1e-12)
      expect(out[1]).toBe(0)
      expect(out[2]).toBe(0)
      previous = out[0]
    }
    // Colored input keeps its channel ratios (luminance-ratio scaling).
    const colored = cinematicQuantizeIrradiance([0.8, 0.4, 0.2], 0.5, tone)
    const toned = cinematicToneCurveRgb([0.8, 0.4, 0.2], tone)
    expect(colored[0] / toned[0]).toBeCloseTo(colored[1] / toned[1], 9)
    expect(colored[1] / toned[1]).toBeCloseTo(colored[2] / toned[2], 9)
  })

  it('zero irradiance quantizes to exact black when the floor is zero', () => {
    expect(cinematicQuantizeIrradiance([0, 0, 0], 0.9, base)).toEqual([0, 0, 0])
    const floored = resolveCinematicTone({ shadowFloor: 0.2, bands: 4 })!
    // Floor band is preserved: zero irradiance tones to the floor level.
    expect(cinematicQuantizeIrradiance([0, 0, 0], 0.5, floored)).toEqual([0.2, 0.2, 0.2])
  })
})

describe('cinematic cells and anchoring', () => {
  it('Bayer mirror matches the legacy table exactly', () => {
    expect(CINEMATIC_BAYER_4X4).toEqual([...BAYER_4X4])
    for (let y = -2; y < 6; y++) {
      for (let x = -2; x < 6; x++) {
        expect(cinematicBayerThreshold({ x, y })).toBe(bayer4x4Threshold(x, y))
      }
    }
  })

  it('rest cell mirrors restGrainCell plane projection at the 1/64 lattice', () => {
    const positions = [
      { x: 0, y: 0, z: 0 },
      { x: 1.5, y: 2.5, z: 3.5 },
      { x: -0.03125, y: 0.75, z: -2.25 },
      { x: 63 / 64, y: -1 / 64, z: 0.2 },
    ]
    const normals = [
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 1, z: 1 },
      { x: 0, y: 0, z: -2 },
      { x: 0, y: 0, z: 0 },
      { x: Number.NaN, y: 0, z: 0 },
    ]
    for (const position of positions) {
      for (const normal of normals) {
        expect(cinematicRestCell(position, normal, 1 / 64)).toEqual(
          restGrainCell(position, normal),
        )
      }
    }
    // A different lattice size scales cells inversely, origin-anchored.
    expect(
      cinematicRestCell({ x: 0.3, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.25),
    ).toEqual({ x: 1, y: 0 })
    expect(
      cinematicRestCell({ x: -0.1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.25),
    ).toEqual({ x: -1, y: 0 })
  })

  it('screen cell groups logical pixels top-left at cellPx size', () => {
    expect(cinematicScreenCell(0, 0, 2)).toEqual({ x: 0, y: 0 })
    expect(cinematicScreenCell(1.9, 0, 2)).toEqual({ x: 0, y: 0 })
    expect(cinematicScreenCell(2, 3.9, 2)).toEqual({ x: 1, y: 1 })
    expect(cinematicScreenCell(7.5, 7.5, 3)).toEqual({ x: 2, y: 2 })
    // Out-of-range cellPx clamps defensively (100 -> 16).
    expect(cinematicScreenCell(15, 0, 100)).toEqual({ x: 0, y: 0 })
    expect(cinematicScreenCell(16, 0, 100)).toEqual({ x: 1, y: 0 })
  })

  it('no flicker at fixed time: repeated evaluation is bit-identical', () => {
    const input = {
      albedo: [0.6, 0.4, 0.2] as const,
      directionalIrradiance: [0.8, 0.8, 0.8] as const,
      threshold: cinematicBayerThreshold(cinematicRestCell(
        { x: 1.25, y: 0.5, z: 0 }, { x: 0, y: 0, z: 1 }, 1 / 64,
      )),
      tone: base,
    }
    const first = shadeCinematicSurface(input)
    for (let i = 0; i < 50; i++) {
      expect(shadeCinematicSurface(input)).toEqual(first)
      // Rest cells depend only on rest geometry: same point, same cell
      // on every seek — there is no time/random input anywhere.
      expect(cinematicRestCell({ x: 1.25, y: 0.5, z: 0 }, { x: 0, y: 0, z: 1 }, 1 / 64)).toEqual({
        x: 80,
        y: 32,
      })
    }
  })
})

describe('local-light coupling decision (R05 vs legacy/R03)', () => {
  // Legacy band factor for a surface facing away from the key light:
  // lambert 0 quantizes to band 0 => the ambient floor factor.
  const darkSunFactor = shadeFactorForBand(
    quantizeShadeBand(0, 0.5),
    3,
    0.24,
  )
  const point: [number, number, number] = [2, 1, 0.5]

  it('legacy factor at lambert 0 is the 0.24 floor (the historical crush)', () => {
    expect(darkSunFactor).toBeCloseTo(0.24, 12)
  })

  it('independent (default): point pool survives a dark sun band at full strength', () => {
    expect(
      coupleLocalIrradiance({ legacyPoints: point, legacyBandFactor: darkSunFactor, coupling: 'independent' }),
    ).toEqual(point)
  })

  it('legacy: legacy points scale by the band factor; typed locals stay raw', () => {
    const typed: [number, number, number] = [0.25, 0.5, 1]
    const coupled = coupleLocalIrradiance({
      legacyPoints: point,
      typed,
      legacyBandFactor: darkSunFactor,
      coupling: 'legacy',
    })
    expect(coupled[0]).toBeCloseTo(point[0] * 0.24 + typed[0], 12)
    expect(coupled[2]).toBeCloseTo(point[2] * 0.24 + typed[2], 12)
    // Typed-only contribution is identical in both modes (R03 unchanged).
    expect(
      coupleLocalIrradiance({ typed, legacyBandFactor: darkSunFactor, coupling: 'legacy' }),
    ).toEqual(
      coupleLocalIrradiance({ typed, legacyBandFactor: darkSunFactor, coupling: 'independent' }),
    )
  })

  it('demonstrated on a ramp: coupled output is crushed where independent rises', () => {
    const independent = resolveCinematicTone({ bands: 8, localCoupling: 'independent' })!
    const legacy = resolveCinematicTone({ bands: 8, localCoupling: 'legacy' })!
    const shade = (tone: typeof independent, pointScale: number) =>
      shadeCinematicSurface({
        albedo: [1, 1, 1],
        legacyPointIrradiance: [pointScale, pointScale, pointScale],
        legacyBandFactor: darkSunFactor,
        threshold: 0.5,
        tone,
      })[0]
    // At a mid point pool the independent surface is already bright
    // while the legacy-coupled one is crushed by the dark sun band.
    expect(shade(independent, 0.5)).toBeGreaterThan(shade(legacy, 0.5) * 2)
    // Both ramps stay monotonic; independent saturates earlier.
    let prevInd = -Infinity
    let prevLeg = -Infinity
    for (let i = 0; i <= 40; i++) {
      const v = i / 10
      const ind = shade(independent, v)
      const leg = shade(legacy, v)
      expect(ind).toBeGreaterThanOrEqual(prevInd - 1e-12)
      expect(leg).toBeGreaterThanOrEqual(prevLeg - 1e-12)
      expect(ind).toBeGreaterThanOrEqual(leg - 1e-12)
      prevInd = ind
      prevLeg = leg
    }
    expect(prevInd).toBe(1)
    expect(prevLeg).toBeGreaterThan(0)
  })

  it('local-light isolation zeroes points and typed locals, keeps directional', () => {
    expect(
      coupleLocalIrradiance({
        legacyPoints: point,
        typed: [1, 1, 1],
        coupling: 'independent',
        isolated: true,
      }),
    ).toEqual([0, 0, 0])
    const lit = shadeCinematicSurface({
      albedo: [1, 1, 1],
      directionalIrradiance: [0.5, 0.5, 0.5],
      legacyPointIrradiance: [5, 5, 5],
      typedIrradiance: [5, 5, 5],
      threshold: 0.5,
      tone: base,
      material: { localLightIsolation: true },
    })
    const directionalOnly = shadeCinematicSurface({
      albedo: [1, 1, 1],
      directionalIrradiance: [0.5, 0.5, 0.5],
      threshold: 0.5,
      tone: base,
    })
    expect(lit).toEqual(directionalOnly)
  })

  it('isolation gates typed-local specular out, keeps typed-directional (repair)', () => {
    const typedLocal: [number, number, number] = [0.6, 0.3, 0.1]
    const typedDirectional: [number, number, number] = [0.2, 0.4, 0.05]
    const both = coupleLocalSpecular({ typedLocal, typedDirectional })
    expect(both[0]).toBeCloseTo(0.8, 12)
    expect(both[1]).toBeCloseTo(0.7, 12)
    expect(both[2]).toBeCloseTo(0.15, 12)
    expect(coupleLocalSpecular({ typedLocal, typedDirectional, isolated: true })).toEqual(
      typedDirectional,
    )
    expect(coupleLocalSpecular({ typedLocal, isolated: true })).toEqual([0, 0, 0])

    // Black albedo isolates the specular terms exactly; the physical
    // (legacy directional) specular is always kept.
    const physical: [number, number, number] = [0.01, 0.02, 0.03]
    const shared = {
      albedo: [0, 0, 0] as const,
      specular: physical,
      typedLocalSpecular: typedLocal,
      typedDirectionalSpecular: typedDirectional,
      threshold: 0.5,
      tone: base,
    }
    const open = shadeCinematicSurface(shared)
    expect(open[0]).toBeCloseTo(0.81, 12)
    expect(open[1]).toBeCloseTo(0.72, 12)
    expect(open[2]).toBeCloseTo(0.18, 12)
    const isolated = shadeCinematicSurface({
      ...shared,
      material: { localLightIsolation: true },
    })
    expect(isolated[0]).toBeCloseTo(0.21, 12)
    expect(isolated[1]).toBeCloseTo(0.42, 12)
    expect(isolated[2]).toBeCloseTo(0.08, 12)

    // Diffuse isolation is unchanged by the specular split: adding
    // local diffuse under isolation changes nothing.
    const diffuseShared = {
      albedo: [1, 1, 1] as const,
      directionalIrradiance: [0.5, 0.5, 0.5] as const,
      typedLocalSpecular: typedLocal,
      typedDirectionalSpecular: typedDirectional,
      threshold: 0.5,
      tone: base,
      material: { localLightIsolation: true },
    }
    expect(
      shadeCinematicSurface({
        ...diffuseShared,
        legacyPointIrradiance: [5, 5, 5],
        typedIrradiance: [5, 5, 5],
      }),
    ).toEqual(shadeCinematicSurface(diffuseShared))
  })
})

describe('shadeCinematicSurface reference', () => {
  it('zero irradiance + zero floor = exact black for any albedo', () => {
    expect(
      shadeCinematicSurface({ albedo: [1, 0.5, 0.25], threshold: 0.5, tone: base }),
    ).toEqual([0, 0, 0])
  })

  it('shadow floor lifts black by albedo * floor', () => {
    const tone = resolveCinematicTone({ shadowFloor: 0.2, bands: 4 })!
    // Zero irradiance tones to the floor per channel; the floor is the
    // bottom band, so the diffuse term is exactly albedo * floor.
    const out = shadeCinematicSurface({
      albedo: [1, 0.5, 0],
      ambientIrradiance: [0, 0, 0],
      threshold: 0.5,
      tone,
    })
    expect(out[0]).toBeCloseTo(0.2, 12)
    expect(out[1]).toBeCloseTo(0.1, 12)
    expect(out[2]).toBe(0)
  })

  it('emissive bypass: emission ignores exposure/black point by default', () => {
    const tone = resolveCinematicTone({ exposure: 0, blackPoint: 0.9 })!
    const emissive: [number, number, number] = [0.3, 0.6, 0.9]
    const bypassed = shadeCinematicSurface({
      albedo: [1, 1, 1],
      emissive,
      threshold: 0.5,
      tone,
    })
    expect(bypassed).toEqual(emissive)
    // Opting out of bypass routes emission through the continuous curve:
    // exposure 0 crushes it to the (zero) floor.
    const routed = shadeCinematicSurface({
      albedo: [1, 1, 1],
      emissive,
      threshold: 0.5,
      tone,
      material: { emissiveBypass: false },
    })
    expect(routed).toEqual([0, 0, 0])
  })

  it('emissive is independent of all lights (R03 parity)', () => {
    const emissive: [number, number, number] = [0.1, 0.2, 0.3]
    const dark = shadeCinematicSurface({ albedo: [1, 1, 1], emissive, threshold: 0.5, tone: base })
    expect(dark).toEqual(emissive)
    const lit = shadeCinematicSurface({
      albedo: [1, 1, 1],
      emissive,
      directionalIrradiance: [1, 1, 1],
      threshold: 0.5,
      tone: base,
    })
    expect(lit[0]).toBeGreaterThan(emissive[0])
    // Default tone: irradiance 1 -> toned 0.5 -> band 4/7 at threshold 0.5.
    expect(lit[0] - emissive[0]).toBeCloseTo(4 / 7, 9)
  })

  it('preserves texture differences: output ratio equals albedo ratio', () => {
    const a = shadeCinematicSurface({
      albedo: [0.8, 0.4, 0.2],
      directionalIrradiance: [0.7, 0.7, 0.7],
      threshold: 0.5,
      tone: base,
    })
    const b = shadeCinematicSurface({
      albedo: [0.4, 0.2, 0.1],
      directionalIrradiance: [0.7, 0.7, 0.7],
      threshold: 0.5,
      tone: base,
    })
    expect(a[0] / b[0]).toBeCloseTo(2, 12)
    expect(a[2] / b[2]).toBeCloseTo(2, 12)
  })

  it('point response flows through independent accumulation', () => {
    const out = shadeCinematicSurface({
      albedo: [1, 1, 1],
      legacyPointIrradiance: [0.5, 0.25, 0],
      threshold: 0.5,
      tone: resolveCinematicTone({ bands: 16, strength: 0 })!,
    })
    expect(out[0]).toBeGreaterThan(out[1])
    expect(out[1]).toBeGreaterThan(0)
    expect(out[2]).toBe(0)
  })
})

describe('cinematic property lanes', () => {
  const registry = createCinematicPropertyRegistry()

  function lane(
    targetKind: PropertyLane['targetKind'],
    targetId: string,
    property: string,
    keys: PropertyLane['keys'],
  ): PropertyLane {
    return { targetKind, targetId, property, keys }
  }

  it('composes with the R02 light registry without collision', () => {
    expect(() => createCinematicPropertyRegistry(LIGHT_PROPERTY_REGISTRY)).not.toThrow()
    const merged = createCinematicPropertyRegistry(LIGHT_PROPERTY_REGISTRY)
    // R02 exposure and R05 cinematicExposure are distinct lanes.
    expect(merged.size).toBeGreaterThan(registry.size)
  })

  it('samples project and material lanes and merges them onto the record', () => {
    const document = createProject({
      id: 'p-cine',
      name: 'Cine',
      materials: [
        {
          id: 'mat-glow',
          name: 'Glow',
          color: [255, 255, 255, 255],
        },
      ],
    })
    const tracks = resolvePropertyTracks(
      document,
      {
        id: 'clip-1',
        name: 'Clip',
        endFrame: 48,
        tracks: [],
        propertyTracks: [
          lane('project', 'project', 'cinematicEnabled', [
            { frame: 0, value: false },
            { frame: 12, value: true },
          ]),
          lane('project', 'project', 'cinematicExposure', [
            { frame: 0, value: 1 },
            { frame: 24, value: 3 },
          ]),
          lane('project', 'project', 'cinematicAnchor', [
            { frame: 0, value: 'screen' },
          ]),
          lane('material', 'mat-glow', 'cinematicEmissiveBypass', [
            { frame: 0, value: false },
          ]),
          lane('material', 'mat-glow', 'cinematicLocalIsolation', [
            { frame: 0, value: true },
          ]),
        ],
      } as never,
      { registry },
    )
    const early = samplePropertyTracks(tracks, 0)
    expect(mergeCinematicToneOverlay(null, early)).toEqual({
      enabled: false,
      exposure: 1,
      anchor: 'screen',
    })
    expect(resolveCinematicTone(mergeCinematicToneOverlay(null, early))).toBeNull()

    const mid = samplePropertyTracks(tracks, 12)
    const merged = mergeCinematicToneOverlay(null, mid)!
    expect(merged).toMatchObject({ enabled: true, exposure: 2, anchor: 'screen' })
    const resolved = resolveCinematicTone(merged)!
    expect(resolved.exposure).toBe(2)
    expect(resolved.anchor).toBe('screen')

    expect(cinematicMaterialOverridesFromOverlay(mid)).toEqual({
      'mat-glow': { emissiveBypass: false, localLightIsolation: true },
    })

    // Base record is cloned, not mutated; lanes override its fields.
    const authored: CinematicToneRecord = { exposure: 0.5, bands: 3 }
    const overridden = mergeCinematicToneOverlay(authored, mid)!
    expect(authored).toEqual({ exposure: 0.5, bands: 3 })
    expect(overridden.exposure).toBe(2)
    expect(overridden.bands).toBe(3)
  })

  it('no cinematic lanes and no base record stays legacy (null)', () => {
    const empty = samplePropertyTracks([], 0)
    expect(mergeCinematicToneOverlay(undefined, empty)).toBeNull()
    expect(mergeCinematicToneOverlay({ bands: 4 }, empty)).toEqual({ bands: 4 })
    expect(cinematicMaterialOverridesFromOverlay(empty)).toEqual({})
  })
})

describe('cinematic GLSL mirror', () => {
  it('carries the marker, curve, bayer and ratio quantization', () => {
    expect(CINEMATIC_TONE_GLSL).toContain(CINEMATIC_TONE_SHADER_MARKER)
    expect(CINEMATIC_TONE_GLSL).toContain('cinematicToneCurve')
    expect(CINEMATIC_TONE_GLSL).toContain('cinematicToneQuantize')
    expect(CINEMATIC_TONE_GLSL).toContain('cinematicBayer4')
    expect(CINEMATIC_TONE_GLSL).toContain('0.2126, 0.7152, 0.0722')
    expect(CINEMATIC_TONE_GLSL).toContain('exp(-(y - 1.0) / shoulder)')
    const open = (CINEMATIC_TONE_GLSL.match(/\{/g) ?? []).length
    const close = (CINEMATIC_TONE_GLSL.match(/\}/g) ?? []).length
    expect(open).toBe(close)
  })
})
