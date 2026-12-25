/**
 * A8 visual-review evidence tests (bead lowpoly-modler-5pss.4.8).
 *
 * All fixtures are plain data and isolated synthetic RGBA arrays. No live
 * Modler scene, renderer, PNG, export or file is touched.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

import { ORDERED_FOG_BAYER_4X4 } from '../viewport/orderedFog'
import {
  analyzeVisualReviewEvidence,
  assertVisualReviewEvidenceFresh,
  DEFAULT_VISUAL_REVIEW_THRESHOLDS,
  MAX_VISUAL_REVIEW_TARGETS_PER_VIEW,
  MAX_VISUAL_REVIEW_VIEWS,
  VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR,
  partitionVisibilityChecks,
  visualReviewLuminance,
  visualReviewMaskDigest,
  VisualReviewEvidenceError,
  type VisualReviewException,
  type VisualReviewPixelFrame,
  type VisualReviewVisibilityCheck,
  type VisualReviewVisibilityEvidence,
} from './visualReviewEvidence'

// ---------------------------------------------------------------------------
// Small deterministic pixel/mask fixture helpers
// ---------------------------------------------------------------------------

type RGBA = [number, number, number, number]

function rgbaOf(width: number, height: number, fill: RGBA): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = fill[0]
    rgba[i * 4 + 1] = fill[1]
    rgba[i * 4 + 2] = fill[2]
    rgba[i * 4 + 3] = fill[3]
  }
  return rgba
}

function paintRect(
  rgba: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fill: RGBA,
): void {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const o = (y * width + x) * 4
      rgba[o] = fill[0]
      rgba[o + 1] = fill[1]
      rgba[o + 2] = fill[2]
      rgba[o + 3] = fill[3]
    }
  }
}

function rectMask(width: number, height: number, x0: number, y0: number, x1: number, y1: number): Uint8Array {
  const mask = new Uint8Array(width * height)
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) mask[y * width + x] = 1
  }
  return mask
}

function identityDigest(width: number, height: number): string {
  return visualReviewMaskDigest(new Uint8Array(width * height).fill(1))
}

function bayerLevel(x: number, y: number, phase = 0): number {
  return ORDERED_FOG_BAYER_4X4[(((y % 4) + 4) % 4) * 4 + (((x + phase) % 4) + 4) % 4]! / 15
}

/** review_model visibility evidence mirroring the Rust compact tool contract. */
function visibilityFixture(): VisualReviewVisibilityEvidence {
  return {
    requested: true,
    sampleWidth: 256,
    sampleHeight: 256,
    distinctViews: 1,
    posePasses: 1,
    checks: [
      {
        index: 0,
        view: 'three-quarter',
        clipId: 'storyboard',
        frame: 12,
        sampleWidth: 256,
        sampleHeight: 256,
        maskEvidence: 'present',
        compositionAvailable: true,
        targets: [
          {
            id: 'hero',
            visiblePixels: 1800,
            silhouettePixels: 2400,
            visibilityRatio: 0.75,
            approximate: false,
            status: 'partial',
            composition: {
              status: 'measured',
              occupiedFrameFraction: 2400 / 65536,
              visibleFrameFraction: 1800 / 65536,
              visibleFraction: 0.75,
              silhouettePixels: 2400,
              visiblePixels: 1800,
              silhouetteMaskDigest: 'aaaaaaaaaaaaaaaa',
              visibleMaskDigest: 'aaaaaaaaaaaaaaab',
              contrast: { status: 'measured', meanAbsoluteDelta: 0.42, edgeSamples: 120, unknownBackgroundEdges: 0 },
              flags: [],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'occluded-relay',
            visiblePixels: 0,
            silhouettePixels: 400,
            visibilityRatio: 0,
            approximate: false,
            status: 'occluded',
            caveats: [],
            composition: {
              status: 'occluded',
              occupiedFrameFraction: 400 / 65536,
              visibleFrameFraction: 0,
              visibleFraction: 0,
              silhouettePixels: 400,
              visiblePixels: 0,
              silhouetteMaskDigest: 'bbbbbbbbbbbbbbbb',
              visibleMaskDigest: 'bbbbbbbbbbbbbbbb',
              contrast: { status: 'unmeasured', meanAbsoluteDelta: null, reason: 'no-visible-silhouette-edge' },
              flags: ['occluded'],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'offscreen-camera',
            visiblePixels: 0,
            silhouettePixels: 0,
            visibilityRatio: null,
            approximate: false,
            status: 'unmeasurable',
            composition: {
              status: 'unmeasurable',
              occupiedBounds: null,
              edgeMargins: null,
              occupiedFrameFraction: 0,
              visibleFrameFraction: 0,
              visibleFraction: null,
              silhouettePixels: 0,
              visiblePixels: 0,
              silhouetteMaskDigest: null,
              visibleMaskDigest: null,
              contrast: { status: 'unmeasured', meanAbsoluteDelta: null, reason: 'zero-silhouette' },
              flags: ['unmeasurable'],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'thin-light',
            visiblePixels: 1,
            silhouettePixels: 2,
            visibilityRatio: 0.5,
            approximate: true,
            status: 'partial',
            caveats: ['subpixel-target'],
            composition: {
              status: 'measured',
              occupiedFrameFraction: 2 / 65536,
              visibleFraction: 0.5,
              silhouettePixels: 2,
              visiblePixels: 1,
              silhouetteMaskDigest: 'cccccccccccccccc',
              visibleMaskDigest: 'cccccccccccccccd',
              contrast: { status: 'measured', meanAbsoluteDelta: 0.6, edgeSamples: 4, unknownBackgroundEdges: 0 },
              flags: ['subpixel-mask'],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'glass',
            visiblePixels: 120,
            silhouettePixels: 150,
            visibilityRatio: 0.8,
            approximate: true,
            status: 'partial',
            composition: {
              status: 'measured',
              occupiedFrameFraction: 150 / 65536,
              visibleFraction: 0.8,
              silhouettePixels: 150,
              visiblePixels: 120,
              silhouetteMaskDigest: 'dddddddddddddddd',
              visibleMaskDigest: 'ddddddddddddddde',
              contrast: { status: 'measured', meanAbsoluteDelta: 0.35, edgeSamples: 24, unknownBackgroundEdges: 0 },
              flags: ['transparent'],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'dark-stern',
            visiblePixels: 400,
            silhouettePixels: 400,
            visibilityRatio: 1,
            approximate: false,
            status: 'visible',
            composition: {
              status: 'measured',
              occupiedFrameFraction: 400 / 65536,
              visibleFraction: 1,
              silhouettePixels: 400,
              visiblePixels: 400,
              silhouetteMaskDigest: 'eeeeeeeeeeeeeeee',
              visibleMaskDigest: 'eeeeeeeeeeeeeeee',
              contrast: { status: 'measured', meanAbsoluteDelta: 0.03, edgeSamples: 48, unknownBackgroundEdges: 0 },
              flags: [],
              clipping: { clipped: false, edges: [] },
            },
          },
          {
            id: 'cropped-bow',
            visiblePixels: 400,
            silhouettePixels: 400,
            visibilityRatio: 1,
            approximate: false,
            status: 'partial',
            composition: {
              status: 'clipped',
              occupiedFrameFraction: 400 / 65536,
              visibleFraction: 1,
              silhouettePixels: 400,
              visiblePixels: 400,
              silhouetteMaskDigest: 'ffffffffffffffff',
              visibleMaskDigest: 'ffffffffffffffff',
              contrast: { status: 'measured', meanAbsoluteDelta: 0.35, edgeSamples: 48, unknownBackgroundEdges: 0 },
              flags: ['clipped', 'deliberate-crop'],
              clipping: { clipped: true, edges: ['left'], deliberateCrop: true },
            },
          },
        ],
      },
    ],
  }
}

function classification(report: ReturnType<typeof analyzeVisualReviewEvidence>, targetId: string) {
  return report.targetMeasurements.find((row) => row.targetId === targetId)
}

function findingsWith(
  report: ReturnType<typeof analyzeVisualReviewEvidence>,
  code: string,
) {
  return report.findings.filter((finding) => finding.code === code)
}

// ---------------------------------------------------------------------------
// 1. review_model visibility evidence lane
// ---------------------------------------------------------------------------

describe('A8 review_model visibility-check evidence', () => {
  it('measures occupancy, visible fraction, separation and mask digests; separates uncertainty from fail', () => {
    const report = analyzeVisualReviewEvidence({
      baseRevision: 7,
      visibility: visibilityFixture(),
      labels: { 'view:three-quarter': 'Scan beat' },
    })

    const hero = classification(report, 'hero')!
    expect(hero.classification).toBe('visible')
    expect(hero.occupancy).toBeCloseTo(2400 / 65536, 6)
    expect(hero.visibleFraction).toBe(0.75)
    expect(hero.localSeparation).toBe(0.42)
    expect(hero.maskDigest).toBe('aaaaaaaaaaaaaaaa')
    expect(findingsWith(report, 'target-visible').some((f) => f.verdict === 'pass')).toBe(true)

    const occluded = classification(report, 'occluded-relay')!
    expect(occluded.classification).toBe('occluded')
    expect(findingsWith(report, 'occluded-target')[0]).toMatchObject({
      severity: 'warn',
      verdict: 'fail',
      ownerSuggestion: 'reviewer',
      maskDigest: 'bbbbbbbbbbbbbbbb',
    })

    const offscreen = classification(report, 'offscreen-camera')!
    expect(offscreen.classification).toBe('offscreen')
    expect(offscreen.localSeparation).toBeNull()
    expect(findingsWith(report, 'offscreen-zero-silhouette')[0]).toMatchObject({
      severity: 'unknown',
      verdict: 'unknown',
      ownerSuggestion: 'reviewer',
    })
    expect(findingsWith(report, 'offscreen-zero-silhouette')[0].reason).toContain('not evidence of occlusion')

    const thin = classification(report, 'thin-light')!
    expect(thin.classification).toBe('subpixel')
    expect(findingsWith(report, 'subpixel-uncertain')[0]).toMatchObject({
      severity: 'unknown',
      verdict: 'unknown',
    })
    expect(findingsWith(report, 'subpixel-uncertain')[0].threshold).toMatchObject({
      name: 'subpixelSilhouetteMax',
      value: DEFAULT_VISUAL_REVIEW_THRESHOLDS.subpixelSilhouetteMax,
    })

    const glass = classification(report, 'glass')!
    expect(glass.classification).toBe('alpha-uncertain')
    expect(findingsWith(report, 'alpha-uncertain')[0].verdict).toBe('unknown')

    const stern = classification(report, 'dark-stern')!
    expect(stern.classification).toBe('low-separation')
    expect(findingsWith(report, 'low-local-separation')[0]).toMatchObject({
      verdict: 'fail',
      severity: 'warn',
      ownerSuggestion: 'reviewer',
    })
    expect(findingsWith(report, 'low-local-separation')[0].threshold).toMatchObject({
      name: 'minLocalSeparation',
      value: 0.05,
    })

    expect(findingsWith(report, 'frame-edge-clip')).toHaveLength(0)
    expect(report.deliberateCrops).toEqual([
      expect.objectContaining({ targetId: 'cropped-bow', source: 'native-composition', edges: ['left'] }),
    ])
    expect(report.masks.evidence).toBe('partial') // offscreen target has no mask by construction
    expect(report.masks.rows).toHaveLength(7)
    expect(report.masks.rows.filter((row) => row.status === 'present')).toHaveLength(6)
    expect(report.worstFrames.some((row) => row.code === 'low-local-separation' && row.value === 0.03)).toBe(true)
    expect(report.status).toBe('incomplete') // unknown categories remain explicit, never a blanket pass
    expect(report.labels).toEqual({ 'view:three-quarter': 'Scan beat' })
    expect(report.renderCalls).toBe(0)
    expect(report.filesCreated).toBe(0)
    expect(report.claimedAdvertisedQuery).toBeNull()
    expect(report.capabilityMatrix).toContainEqual(
      expect.objectContaining({ name: 'gpuPixelParity', status: 'UNAVAILABLE' }),
    )
  })

  it('applies intentional-darkness exceptions without hiding raw measurements or laundering unknown evidence', () => {
    const exceptions: readonly VisualReviewException[] = [
      { kind: 'intentional-darkness', targetIds: ['dark-stern'], reason: 'authored pre-beam darkness' },
    ]
    const report = analyzeVisualReviewEvidence({
      baseRevision: 7,
      visibility: visibilityFixture(),
      exceptions,
    })
    const intentional = findingsWith(report, 'intentional-darkness')
    expect(intentional).toHaveLength(1)
    expect(intentional[0]).toMatchObject({
      verdict: 'intentional',
      severity: 'info',
      ownerSuggestion: 'reviewer',
      exceptionApplied: true,
      maskDigest: 'eeeeeeeeeeeeeeee',
    })
    expect(intentional[0].measurement.localSeparation).toBe(0.03)
    expect(findingsWith(report, 'low-local-separation')).toHaveLength(0)
    expect(findingsWith(report, 'offscreen-zero-silhouette')[0].verdict).toBe('unknown')
    expect(report.exceptionsApplied).toEqual([
      expect.objectContaining({ kind: 'intentional-darkness', appliedToFindings: 1 }),
    ])
  })

  it('reports incomplete when masks or render support are missing, never a pass', () => {
    const missing: VisualReviewVisibilityEvidence = {
      ...visibilityFixture(),
      checks: [
        {
          view: 'front',
          frame: 0,
          maskEvidence: 'missing',
          compositionAvailable: false,
          targets: [
            {
              id: 'hero',
              visiblePixels: 1800,
              silhouettePixels: 2400,
              visibilityRatio: 0.75,
              approximate: false,
              status: 'partial',
              maskEvidence: 'missing',
              composition: null,
            },
          ],
        },
      ],
    }
    const report = analyzeVisualReviewEvidence({ baseRevision: 7, visibility: missing })
    expect(classification(report, 'hero')?.classification).toBe('incomplete')
    expect(findingsWith(report, 'incomplete-mask-evidence')[0].verdict).toBe('incomplete')
    expect(report.findings.some((f) => f.verdict === 'pass')).toBe(false)
    expect(report.coverage.unavailableChecks).toBe(1)
    expect(report.masks.evidence).not.toBe('present')
  })

  it('enforces bounded review_model groups and partitions oversized checks', () => {
    const checks: VisualReviewVisibilityCheck[] = []
    for (let v = 0; v < 4; v += 1) {
      for (let t = 0; t < MAX_VISUAL_REVIEW_TARGETS_PER_VIEW + 4; t += 1) {
        checks.push({
          view: `view-${v}`,
          frame: t,
          maskEvidence: 'missing',
          targets: [
            { id: `target-${t}`, visiblePixels: 0, silhouettePixels: 0, visibilityRatio: null },
          ],
        })
      }
    }
    expect(() =>
      analyzeVisualReviewEvidence({ baseRevision: 1, visibility: { checks } }),
    ).toThrowError(VisualReviewEvidenceError)

    const batches = partitionVisibilityChecks(checks)
    expect(batches.length).toBeGreaterThan(1)
    for (const batch of batches) {
      const views = new Set(batch.checks.map((check) => check.view))
      const targetsPerView = new Map<string, Set<string>>()
      for (const check of batch.checks) {
        const set = targetsPerView.get(check.view!) ?? new Set<string>()
        for (const target of check.targets) set.add(target.id)
        targetsPerView.set(check.view!, set)
      }
      expect(views.size).toBeLessThanOrEqual(MAX_VISUAL_REVIEW_VIEWS)
      for (const set of targetsPerView.values()) {
        expect(set.size).toBeLessThanOrEqual(MAX_VISUAL_REVIEW_TARGETS_PER_VIEW)
      }
      expect(() =>
        analyzeVisualReviewEvidence({ baseRevision: 1, visibility: { checks: batch.checks } }),
      ).not.toThrow()
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Isolated synthetic pixel arrays: exposure, background, masks
// ---------------------------------------------------------------------------

describe('A8 synthetic pixel luminance and mask evidence', () => {
  it('separates an empty black background from an underexposed hero and honors intentional darkness', () => {
    const w = 32
    const h = 32
    const silhouette = rectMask(w, h, 8, 8, 24, 24)
    const empty: VisualReviewPixelFrame = {
      frameId: 'opening-empty',
      width: w,
      height: h,
      rgba: rgbaOf(w, h, [0, 0, 0, 255]),
      frame: 0,
      knownBackground: true,
    }
    const heroRgba = rgbaOf(w, h, [8, 8, 8, 255])
    paintRect(heroRgba, w, 8, 8, 24, 24, [3, 3, 3, 255])
    const darkHero: VisualReviewPixelFrame = {
      frameId: 'opening',
      width: w,
      height: h,
      rgba: heroRgba,
      frame: 1,
      knownBackground: true,
      targetMasks: { hero: { silhouette, visible: silhouette, digest: identityDigest(w, h) } },
    }

    const raw = analyzeVisualReviewEvidence({ baseRevision: 3, frames: [empty, darkHero] })
    expect(findingsWith(raw, 'empty-black-background')).toHaveLength(1)
    expect(findingsWith(raw, 'empty-black-background')[0].verdict).toBe('pass')
    expect(findingsWith(raw, 'underexposed-hero')).toHaveLength(1)
    const underexposed = findingsWith(raw, 'underexposed-hero')[0]
    expect(underexposed).toMatchObject({
      severity: 'fail',
      verdict: 'fail',
      ownerSuggestion: 'surface',
      maskDigest: identityDigest(w, h),
    })
    expect(underexposed.threshold).toMatchObject({ name: 'minLocalSeparation', value: 0.05 })
    expect(underexposed.measurement.shadowFraction).toBe(1)
    expect(classification(raw, 'hero')).toMatchObject({
      occupancy: 0.25,
      visibleFraction: 1,
      highlightFraction: 0,
      shadowFraction: 1,
      meanLuminance: 0.011765,
      classification: 'underexposed',
    })

    const intentional = analyzeVisualReviewEvidence({
      baseRevision: 3,
      frames: [empty, darkHero],
      exceptions: [
        { kind: 'intentional-darkness', targetIds: ['hero'], frameIds: ['opening'], reason: 'intentionally black opening' },
      ],
    })
    expect(findingsWith(intentional, 'underexposed-hero')).toHaveLength(0)
    expect(findingsWith(intentional, 'intentional-darkness')[0]).toMatchObject({
      verdict: 'intentional',
      ownerSuggestion: 'reviewer',
      exceptionApplied: true,
    })
    expect(findingsWith(intentional, 'intentional-darkness')[0].measurement.shadowFraction).toBe(1)
    expect(classification(intentional, 'hero')?.classification).toBe('underexposed')
  })

  it('detects emissive clipping while keeping thin lights, alpha and offscreen targets uncertain', () => {
    const w = 16
    const h = 16
    const rgba = rgbaOf(w, h, [20, 20, 20, 255])
    paintRect(rgba, w, 4, 4, 12, 12, [255, 255, 255, 255])
    const emitter = rectMask(w, h, 4, 4, 12, 12)
    const thin = new Uint8Array(w * h)
    thin[0] = 1
    thin[1] = 1
    const glass = rectMask(w, h, 1, 1, 3, 3)
    const hidden = rectMask(w, h, 4, 4, 8, 8)
    const alphaMask = rectMask(w, h, 12, 12, 14, 14)
    const frame: VisualReviewPixelFrame = {
      frameId: 'relay-lit',
      width: w,
      height: h,
      rgba,
      frame: 42,
      knownBackground: true,
      targetMasks: {
        emitter: { silhouette: emitter, visible: emitter, digest: visualReviewMaskDigest(emitter) },
        'thin-light': { silhouette: thin, visible: thin, digest: visualReviewMaskDigest(thin) },
        glass: { silhouette: glass, visible: glass, approximate: true, digest: visualReviewMaskDigest(glass) },
        'hidden-relay': {
          silhouette: hidden,
          visible: new Uint8Array(w * h),
          digest: visualReviewMaskDigest(hidden),
        },
        'alpha-covered': {
          silhouette: alphaMask,
          visible: alphaMask,
          alphaForegroundMask: paintSingle(alphaMask),
          digest: visualReviewMaskDigest(alphaMask),
        },
        offscreen: { silhouette: new Uint8Array(w * h) },
      },
    }

    const report = analyzeVisualReviewEvidence({ baseRevision: 11, frames: [frame] })
    const clipping = findingsWith(report, 'emissive-highlight-clipping')[0]
    expect(clipping).toMatchObject({
      severity: 'fail',
      verdict: 'fail',
      ownerSuggestion: 'surface',
    })
    expect(clipping.threshold).toMatchObject({ name: 'highlightLuminance', value: 0.98 })
    expect(clipping.measurement.highlightFraction).toBe(1)
    expect(classification(report, 'emitter')?.classification).toBe('highlight-clipped')

    expect(classification(report, 'thin-light')?.classification).toBe('subpixel')
    expect(findingsWith(report, 'subpixel-uncertain')[0].verdict).toBe('unknown')
    expect(classification(report, 'glass')?.classification).toBe('alpha-uncertain')
    expect(classification(report, 'alpha-covered')?.classification).toBe('alpha-uncertain')
    expect(classification(report, 'offscreen')?.classification).toBe('offscreen')
    expect(classification(report, 'hidden-relay')?.classification).toBe('occluded')
    expect(findingsWith(report, 'occluded-target')[0].verdict).toBe('fail')
    expect(findingsWith(report, 'offscreen-zero-silhouette')[0].verdict).toBe('unknown')
    expect(report.worstFrames.some((row) => row.code === 'emissive-highlight-clipping')).toBe(true)
    expect(report.masks.rows.length).toBe(6)
  })

  it('leaves separation unknown on transparent background instead of failing darkness', () => {
    const w = 16
    const h = 16
    const rgba = rgbaOf(w, h, [0, 0, 0, 0])
    paintRect(rgba, w, 4, 4, 12, 12, [200, 200, 200, 255])
    const mask = rectMask(w, h, 4, 4, 12, 12)
    const report = analyzeVisualReviewEvidence({
      baseRevision: 4,
      frames: [
        {
          frameId: 'unknown-bg',
          width: w,
          height: h,
          rgba,
          targetMasks: { plate: { silhouette: mask, visible: mask, digest: visualReviewMaskDigest(mask) } },
        },
      ],
    })
    expect(classification(report, 'plate')?.classification).toBe('incomplete')
    expect(classification(report, 'plate')?.caveats).toContain('unknown-background')
    expect(findingsWith(report, 'separation-unmeasured')[0].verdict).toBe('unknown')
    expect(report.findings.some((f) => f.verdict === 'fail')).toBe(false)
  })
})

function paintSingle(mask: Uint8Array): Uint8Array {
  const copy = new Uint8Array(mask.length)
  for (let i = 0; i < mask.length; i += 1) if (mask[i]) { copy[i] = 1; break }
  return copy
}

// ---------------------------------------------------------------------------
// 3. Ordered fog: dither pattern vs exposure pumping, seeks, holds, patches
// ---------------------------------------------------------------------------

function orderedFogFrame(
  frameId: string,
  options: {
    readonly width?: number
    readonly height?: number
    readonly phase?: number
    readonly offset?: number
    readonly gradient?: number
    readonly poseKey?: string
    readonly acquisition?: 'seek' | 'hold' | 'sequence'
    readonly frame?: number
    readonly newlyVisibleMask?: Uint8Array
    readonly intendedFlashMask?: Uint8Array
  } = {},
): VisualReviewPixelFrame {
  const w = options.width ?? 32
  const h = options.height ?? 32
  const mask = rectMask(w, h, 4, 4, 28, 28)
  const rgba = rgbaOf(w, h, [40, 40, 40, 255])
  for (let y = 4; y < 28; y += 1) {
    for (let x = 4; x < 28; x += 1) {
      const bayer = bayerLevel(x, y, options.phase ?? 0)
      const gradient = (options.gradient ?? 0) * x
      // Bayer-selected levels: 0.25 / 0.55 over a 4x4 tile, mean 0.40.
      const luma = 0.4 + (bayer >= 0.5 ? 0.15 : -0.15) + gradient + (options.offset ?? 0)
      const o = (y * w + x) * 4
      const v = Math.round(Math.min(1, Math.max(0, luma)) * 255)
      rgba[o] = v
      rgba[o + 1] = v
      rgba[o + 2] = v
      rgba[o + 3] = 255
    }
  }
  return {
    frameId,
    width: w,
    height: h,
    rgba,
    frame: options.frame,
    poseKey: options.poseKey,
    acquisition: options.acquisition,
    knownBackground: true,
    targetMasks: { hull: { silhouette: mask, visible: mask, digest: visualReviewMaskDigest(mask) } },
    newlyVisibleMask: options.newlyVisibleMask,
    intendedFlashMask: options.intendedFlashMask,
    ditherTile: 4,
  }
}

describe('A8 ordered-fog temporal continuity', () => {
  it('separates a Bayer dither phase shift from exposure pumping across fixed-pose seeks and holds', () => {
    const a = orderedFogFrame('seek-a', { poseKey: 'static-fog', acquisition: 'seek', frame: 10, phase: 0 })
    const b = orderedFogFrame('seek-b', { poseKey: 'static-fog', acquisition: 'seek', frame: 10, phase: 1 })
    const hold1 = orderedFogFrame('hold-1', { poseKey: 'hold-fog', acquisition: 'hold', frame: 11, phase: 0 })
    const hold2 = orderedFogFrame('hold-2', { poseKey: 'hold-fog', acquisition: 'hold', frame: 12, phase: 0 })
    const pumped = orderedFogFrame('pumped', { poseKey: 'hold-fog', acquisition: 'hold', frame: 13, phase: 0, offset: 0.1 })

    const report = analyzeVisualReviewEvidence({
      baseRevision: 9,
      frames: [a, b, hold1, hold2, pumped],
      poseGroups: [
        { poseKey: 'static-fog', frameIds: ['seek-a', 'seek-b'], kind: 'seek-repeat', targetIds: ['hull'] },
        { poseKey: 'hold-fog', frameIds: ['hold-1', 'hold-2'], kind: 'stationary-hold', targetIds: ['hull'] },
        { poseKey: 'hold-fog', frameIds: ['hold-2', 'pumped'], kind: 'stationary-hold', targetIds: ['hull'] },
      ],
      exceptions: [{ kind: 'intentional-darkness', targetIds: ['hull'], reason: 'dark fog opening' }],
    })

    const seek = report.continuity.find((row) => row.kind === 'seek-parity')!
    expect(seek.verdict).toBe('stable-pattern')
    expect(seek.meanRawDelta!).toBeGreaterThan(DEFAULT_VISUAL_REVIEW_THRESHOLDS.maxRawPixelDelta)
    expect(seek.meanTileDelta!).toBeLessThanOrEqual(DEFAULT_VISUAL_REVIEW_THRESHOLDS.maxPerCellLuminanceDelta)
    expect(findingsWith(report, 'stable-dither-pattern')).toHaveLength(1)
    expect(findingsWith(report, 'stable-dither-pattern')[0].ownerSuggestion).toBe('reviewer')

    const hold = report.continuity.find((row) => row.id.includes('hold-1->hold-2'))!
    expect(hold.verdict).toBe('pass')
    expect(hold.meanTileDelta).toBe(0)

    const pumping = findingsWith(report, 'exposure-pumping')
    expect(pumping).toHaveLength(1)
    expect(pumping[0]).toMatchObject({ severity: 'fail', verdict: 'fail', ownerSuggestion: 'surface' })
    expect(pumping[0].measurement.meanTileDelta).toBeCloseTo(0.1, 2)
    expect(report.worstFrames.some((row) => row.code === 'exposure-pumping' && row.frameId === 'pumped')).toBe(true)
  })

  it('compensates adjacent-frame motion on stable patches and masks newly visible pixels', () => {
    // Spatially varying gradient so a static comparison misreads translation as pumping.
    const p0 = orderedFogFrame('p0', { phase: 0, gradient: 0.012, frame: 0 })
    const baseP1 = orderedFogFrame('p1', { phase: 0, gradient: 0.012, frame: 1 })
    const translatedRgba = new Uint8Array(baseP1.rgba)
    // Build p1 as p0 translated by +4 px in x using the same gradient function.
    for (let y = 4; y < 28; y += 1) {
      for (let x = 4; x < 28; x += 1) {
        const sourceX = x - 4
        const bayer = bayerLevel(sourceX, y, 0)
        const luma = 0.4 + (bayer >= 0.5 ? 0.15 : -0.15) + 0.012 * sourceX
        const o = (y * 32 + x) * 4
        const v = Math.round(Math.min(1, Math.max(0, luma)) * 255)
        translatedRgba[o] = v
        translatedRgba[o + 1] = v
        translatedRgba[o + 2] = v
      }
    }
    const p1: VisualReviewPixelFrame = {
      ...baseP1,
      rgba: translatedRgba,
      newlyVisibleMask: rectMask(32, 32, 4, 4, 8, 28),
    }

    const report = analyzeVisualReviewEvidence({
      baseRevision: 12,
      frames: [p0, p1],
      motionPatches: [
        {
          fromFrameId: 'p0',
          toFrameId: 'p1',
          dx: 4,
          dy: 0,
          region: { x: 8, y: 4, width: 16, height: 24 },
        },
        { fromFrameId: 'p0', toFrameId: 'p1', dx: 0, dy: 0, targetIds: ['hull'] },
      ],
    })
    const compensated = report.continuity.find((row) => row.id.includes('4,0'))!
    expect(compensated.verdict).toBe('pass')
    expect(compensated.stablePixels).toBeGreaterThan(16)
    expect(compensated.excludedPixels.newlyVisible).toBe(0) // excluded by region
    const uncompensated = report.continuity.find((row) => row.id.includes('0,0'))!
    expect(uncompensated.excludedPixels.newlyVisible).toBeGreaterThan(0)
    expect(uncompensated.verdict).toBe('exposure-pumping')
  })

  it('flags a one-frame flash and honors a declared intended flash without false pumping', () => {
    const f0 = orderedFogFrame('f0', { poseKey: 'fog', frame: 0, phase: 0 })
    const f1 = orderedFogFrame('f1', { poseKey: 'fog', frame: 1, phase: 0, offset: 0.3 })
    const f2 = orderedFogFrame('f2', { poseKey: 'fog', frame: 2, phase: 0 })
    const raw = analyzeVisualReviewEvidence({
      baseRevision: 2,
      frames: [f0, f1, f2],
      exceptions: [{ kind: 'intentional-darkness', targetIds: ['hull'], reason: 'dark fog' }],
    })
    const flash = findingsWith(raw, 'one-frame-flash')[0]
    expect(flash).toMatchObject({ severity: 'fail', verdict: 'fail', ownerSuggestion: 'reviewer', worstFrameId: 'f1' })
    expect(flash.measurement.jump).toBeGreaterThan(0.15)

    const allPixels = new Uint8Array(32 * 32).fill(1)
    const withFlashMask: VisualReviewPixelFrame = { ...f1, intendedFlashMask: allPixels }
    const declared = analyzeVisualReviewEvidence({
      baseRevision: 2,
      frames: [f0, withFlashMask, f2],
      exceptions: [
        { kind: 'intentional-darkness', targetIds: ['hull'], reason: 'dark fog' },
        { kind: 'intended-flash', frameIds: ['f1'], reason: 'authored reactor pulse' },
      ],
    })
    expect(findingsWith(declared, 'intended-flash')[0]).toMatchObject({
      verdict: 'intentional',
      ownerSuggestion: 'reviewer',
      exceptionApplied: true,
    })
    expect(findingsWith(declared, 'one-frame-flash')).toHaveLength(0)
    expect(findingsWith(declared, 'exposure-pumping')).toHaveLength(0)
    expect(declared.continuity.every((row) => row.excludedPixels.intendedFlash > 0)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 4. Incomplete capability matrix, interruption, cancellation, revision pin
// ---------------------------------------------------------------------------

describe('A8 incomplete evidence, cancellation and revision pin', () => {
  it('reports unavailable renderer as incomplete with no pass claims', () => {
    const clean: VisualReviewVisibilityEvidence = {
      checks: [
        {
          view: 'front',
          frame: 0,
          maskEvidence: 'present',
          compositionAvailable: true,
          targets: [
            {
              id: 'hero',
              visiblePixels: 400,
              silhouettePixels: 400,
              visibilityRatio: 1,
              composition: {
                silhouetteMaskDigest: '1111111111111111',
                visibleMaskDigest: '1111111111111111',
                visibleFraction: 1,
                contrast: { status: 'measured', meanAbsoluteDelta: 0.4 },
                flags: [],
                clipping: { clipped: false },
              },
            },
          ],
        },
      ],
    }
    const report = analyzeVisualReviewEvidence({
      baseRevision: 5,
      visibility: clean,
      rendererAvailable: false,
      requestImages: true,
    })
    expect(report.status).toBe('incomplete')
    expect(report.findings.some((f) => f.verdict === 'pass')).toBe(false)
    expect(report.coverage.incompleteReasons).toContain('renderer-unavailable')
    expect(report.capabilityMatrix).toContainEqual(
      expect.objectContaining({ name: 'rendererAvailable', status: 'UNAVAILABLE' }),
    )
    expect(report.capabilityMatrix).toContainEqual(
      expect.objectContaining({ name: 'gpuPixelParity', status: 'UNAVAILABLE' }),
    )
    expect(report.renderCalls).toBe(0)
    expect(report.filesCreated).toBe(0)
  })

  it('reports interrupted batches as incomplete, preserving sampled rows', () => {
    const report = analyzeVisualReviewEvidence({
      baseRevision: 5,
      visibility: visibilityFixture(),
      interruptedBatches: ['visibility-checks-page-2'],
    })
    expect(report.status).toBe('incomplete')
    expect(report.coverage.interruptedBatches).toBe(1)
    expect(findingsWith(report, 'interrupted-batch')).toHaveLength(1)
    expect(report.findings.some((f) => f.verdict === 'pass')).toBe(false)
    expect(classification(report, 'hero')?.localSeparation).toBe(0.42)
    expect(report.masks.evidence).toBe('unavailable')
  })

  it('fails closed on pre-aborted, mid-run interrupted and stale-revision inputs', () => {
    const controller = new AbortController()
    controller.abort()
    const aborted = analyzeVisualReviewEvidence(
      { baseRevision: 7, visibility: visibilityFixture() },
      { signal: controller.signal },
    )
    expect(aborted.status).toBe('cancelled')
    expect(aborted.cancelled).toBe(true)
    expect(aborted.findings).toHaveLength(0)
    expect(aborted.coverage.incompleteReasons).toContain('cancelled:abort-signal')
    expect(() => assertVisualReviewEvidenceFresh(aborted)).toThrowError(expect.objectContaining({ code: 'cancelled' }))

    const midController = new AbortController()
    const mid = analyzeVisualReviewEvidence(
      { baseRevision: 7, visibility: visibilityFixture() },
      {
        signal: midController.signal,
        onCheckMeasured: () => midController.abort(),
      },
    )
    expect(mid.status).toBe('cancelled')
    expect(mid.findings).toHaveLength(0)
    expect(mid.coverage.incompleteReasons).toContain('cancelled:interrupted-during-analysis')

    const stale = analyzeVisualReviewEvidence(
      { baseRevision: 7, visibility: visibilityFixture() },
      { currentRevision: () => 8 },
    )
    expect(stale.status).toBe('stale-revision')
    expect(stale.staleRevision).toBe(true)
    expect(stale.findings).toHaveLength(0)
    expect(() => assertVisualReviewEvidenceFresh(stale)).toThrowError(
      expect.objectContaining({ code: 'stale-revision' }),
    )
  })

  it('validates luminance math and mask digests against known values', () => {
    expect(visualReviewLuminance(255, 255, 255)).toBeCloseTo(1, 6)
    expect(visualReviewLuminance(0, 0, 0)).toBe(0)
    expect(visualReviewLuminance(200, 100, 50)).toBeCloseTo((0.2126 * 200 + 0.7152 * 100 + 0.0722 * 50) / 255, 6)
    expect(visualReviewMaskDigest(new Uint8Array([1, 0, 1]))).toMatch(/^[0-9a-f]{16}$/)
    expect(visualReviewMaskDigest(new Uint8Array([1, 0, 1]))).not.toBe(
      visualReviewMaskDigest(new Uint8Array([1, 1, 0])),
    )
    expect(() => analyzeVisualReviewEvidence({ baseRevision: -1 })).toThrowError(
      expect.objectContaining({ code: 'invalid-input' }),
    )
  })

  it('is a pure data-only module with no renderer, PNG or file-writer symbols', () => {
    const source = readFileSync(new URL('./visualReviewEvidence.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/turntableRenderer|renderScenePng|WebGLRenderer|encodePng|writeFile|EditorSession/)
    expect(source).toContain("gpuPixelParity: 'UNAVAILABLE'")
  })
})

// ---------------------------------------------------------------------------
// 5. Repair controls (non-blocking reviewer findings)
// ---------------------------------------------------------------------------

describe('A8 repair controls', () => {
  it('reports incomplete for RGBA frames with known non-black background and no targetMasks', () => {
    const w = 16
    const h = 16
    const frame: VisualReviewPixelFrame = {
      frameId: 'unmasked-lit',
      width: w,
      height: h,
      rgba: rgbaOf(w, h, [120, 120, 120, 255]),
      frame: 4,
      knownBackground: true,
    }
    const report = analyzeVisualReviewEvidence({ baseRevision: 6, frames: [frame] })
    expect(report.status).toBe('incomplete')
    expect(findingsWith(report, 'incomplete-mask-evidence')).toHaveLength(1)
    expect(findingsWith(report, 'incomplete-mask-evidence')[0]).toMatchObject({
      verdict: 'incomplete',
      severity: 'unknown',
      ownerSuggestion: 'reviewer',
    })
    expect(report.findings.some((f) => f.verdict === 'pass')).toBe(false)
    expect(report.masks.evidence).toBe('missing')
    expect(report.masks.rows).toEqual([
      expect.objectContaining({ frameId: 'unmasked-lit', targetId: '*', status: 'missing' }),
    ])
  })

  it('excludes unknown-background pixels on knownBackground:false frames so continuity never passes', () => {
    const a: VisualReviewPixelFrame = {
      ...orderedFogFrame('unknown-a', { poseKey: 'fog', frame: 0 }),
      knownBackground: false,
    }
    const b: VisualReviewPixelFrame = {
      ...orderedFogFrame('unknown-b', { poseKey: 'fog', frame: 1 }),
      knownBackground: false,
    }
    const report = analyzeVisualReviewEvidence({
      baseRevision: 6,
      frames: [a, b],
      poseGroups: [{ poseKey: 'fog', frameIds: ['unknown-a', 'unknown-b'], targetIds: ['hull'] }],
    })
    expect(report.status).toBe('incomplete')
    expect(report.continuity).toHaveLength(1)
    expect(report.continuity[0].verdict).toBe('incomplete')
    expect(report.continuity[0].stablePixels).toBe(0)
    expect(report.continuity[0].excludedPixels.unstable).toBe(32 * 32)
    expect(report.coverage.incompleteReasons.some((reason) => reason.startsWith('unknown-background:'))).toBe(true)
  })

  it('deterministically splits one oversized 20-target check into ≤16-target batches', () => {
    const targets = Array.from({ length: 20 }, (_, index) => ({
      id: `relay-${index}`,
      visiblePixels: 0,
      silhouettePixels: 0,
      visibilityRatio: null,
    }))
    const checks: VisualReviewVisibilityCheck[] = [
      { view: 'three-quarter', frame: 0, maskEvidence: 'missing', targets },
    ]
    const batches = partitionVisibilityChecks(checks)
    expect(batches.length).toBe(2)
    expect(batches[0].checks[0].targets.map((t) => t.id)).toEqual(targets.slice(0, 16).map((t) => t.id))
    expect(batches[1].checks[0].targets.map((t) => t.id)).toEqual(targets.slice(16).map((t) => t.id))
    expect(batches.every((batch) => batch.splitCheckIndexes.includes(0))).toBe(true)
    const seen: string[] = []
    for (const batch of batches) {
      const report = analyzeVisualReviewEvidence({ baseRevision: 1, visibility: { checks: batch.checks } })
      expect(report.status).toBe('incomplete') // uncertainty reported, never a pass
      expect(report.targetMeasurements).toHaveLength(batch.checks[0].targets.length)
      seen.push(...report.targetMeasurements.map((row) => row.targetId))
    }
    expect(seen).toEqual(targets.map((t) => t.id))
  })

  it('records the 1.5x max-tile guard and aligns targetsUnknown with unknown verdicts', () => {
    const a = orderedFogFrame('hold-a', { poseKey: 'hold', frame: 0 })
    const b = orderedFogFrame('hold-b', { poseKey: 'hold', frame: 1, offset: 0.1 })
    const continuityReport = analyzeVisualReviewEvidence({
      baseRevision: 6,
      frames: [a, b],
      poseGroups: [{ poseKey: 'hold', frameIds: ['hold-a', 'hold-b'], targetIds: ['hull'] }],
      exceptions: [{ kind: 'intentional-darkness', targetIds: ['hull'], reason: 'dark fog' }],
    })
    const pumping = findingsWith(continuityReport, 'exposure-pumping')[0]
    expect(pumping.measurement.tileGuardFactor).toBe(VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR)
    expect(pumping.measurement.maxTileTolerance).toBeCloseTo(
      DEFAULT_VISUAL_REVIEW_THRESHOLDS.maxPerCellLuminanceDelta * VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR,
      6,
    )
    expect(pumping.reason).toContain('tile guard')

    const visibility = visibilityFixture()
    const report = analyzeVisualReviewEvidence({ baseRevision: 7, visibility })
    // offscreen, subpixel, alpha-uncertain = 3 unknown verdicts;
    // hero, occluded-relay, dark-stern, cropped-bow = 4 measured verdicts.
    expect(report.targetMeasurements).toHaveLength(7)
    expect(report.coverage.targetsUnknown).toBe(
      report.targetMeasurements.filter((row) => row.verdict === 'unknown' || row.verdict === 'incomplete').length,
    )
    expect(report.coverage.targetsUnknown).toBe(3)
    expect(report.coverage.targetsMeasured).toBe(4)
    expect(report.targetMeasurements.find((row) => row.targetId === 'thin-light')?.verdict).toBe('unknown')
    expect(report.targetMeasurements.find((row) => row.targetId === 'glass')?.verdict).toBe('unknown')
    expect(report.targetMeasurements.find((row) => row.targetId === 'hero')?.verdict).toBe('pass')
  })
})
