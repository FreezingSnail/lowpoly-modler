import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import {
  DEFAULT_GIF_EXPORT_SIZE,
  DEFAULT_GIF_FRAME_STEP,
  GIF_EXPORT_PRESETS,
  GIF_EXPORT_SIZES,
  GIF_FPS_PRESETS,
  GIF_FRAME_STEPS,
  GIF_PALETTE_BUDGETS,
  GIF_SPEED_PRESETS,
  gifPaletteColorCount,
  MAX_GIF_DIMENSION,
  MAX_GIF_PIXELS_PER_FRAME,
  gifDelaySchedule,
  gifEffectiveFps,
  gifExportFileName,
  gifFpsPresetsForSourceRate,
  gifFrameStepForFps,
  gifFpsForFrameStep,
  gifSampleDelays,
  gifSampleFrames,
  gifSampleSchedule,
  gifScheduleDelays,
  normalizeGifCadence,
  normalizeGifDimensions,
  normalizeGifRange,
  normalizeGifSpeed,
  planGifExport,
} from './gifPlan'

function clip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-walk',
    name: 'Walk Cycle',
    endFrame: 24,
    loop: true,
    tracks: [
      {
        nodeId: 'part-box',
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            frame: 24,
            position: { x: 2, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
    ...overrides,
  }
}

function documentWith(clips: AnimationClip[]): ProjectDocument {
  return createProject({
    name: 'My Project',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips,
  })
}

describe('gifSampleFrames', () => {
  it('samples 0..endFrame-1 for repeating output without the loop endpoint', () => {
    const frames = gifSampleFrames(clip(), true)
    expect(frames).toHaveLength(24)
    expect(frames[0]).toBe(0)
    expect(frames[23]).toBe(23)
    expect(frames).not.toContain(24)
  })

  it('samples 0..endFrame inclusive for play-once output', () => {
    const frames = gifSampleFrames(clip(), false)
    expect(frames).toHaveLength(25)
    expect(frames[24]).toBe(24)
  })

  it('rejects an invalid end frame', () => {
    expect(() => gifSampleFrames(clip({ endFrame: 0 }), true)).toThrow(
      /invalid end frame/,
    )
  })

  it('steps through sampled frames and keeps the loop endpoint out', () => {
    const frames = gifSampleFrames(clip(), true, 8)
    expect(frames).toEqual([0, 8, 16])
    expect(frames).not.toContain(24)
  })

  it('appends the terminal endFrame for play-once when the step misses it', () => {
    expect(gifSampleFrames(clip(), false, 8)).toEqual([0, 8, 16, 24])
    expect(gifSampleFrames(clip({ endFrame: 25 }), false, 8)).toEqual([
      0, 8, 16, 24, 25,
    ])
    // Lands on the terminal frame: no duplicate.
    expect(gifSampleFrames(clip({ endFrame: 32 }), false, 8)).toEqual([
      0, 8, 16, 24, 32,
    ])
  })

  it('defaults to every frame and exposes the preset steps', () => {
    expect(DEFAULT_GIF_FRAME_STEP).toBe(1)
    expect(GIF_FRAME_STEPS).toEqual([1, 2, 3, 4, 6, 8, 12, 24])
    expect(gifSampleFrames(clip(), true)).toEqual(
      gifSampleFrames(clip(), true, 1),
    )
  })

  it('rejects non-positive and fractional steps', () => {
    for (const step of [0, -1, 1.5]) {
      expect(() => gifSampleFrames(clip(), true, step)).toThrow(
        /frame step must be a positive integer/,
      )
    }
  })
})

describe('gifSampleDelays', () => {
  it('sums to the full clip duration for a stepped loop', () => {
    // endFrame 25 loop, step 8: frames 0,8,16,24 held through frame 25.
    const delays = gifSampleDelays([0, 8, 16, 24], 25)
    expect(delays).toEqual([33, 34, 33, 4])
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(104)
  })

  it('matches the unstepped schedule for every frame', () => {
    const frames = gifSampleFrames(clip(), true)
    const delays = gifSampleDelays(frames, clip().endFrame)
    expect(delays).toEqual(gifDelaySchedule(frames.length))
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(100)
  })

  it('keeps a stepped play-once total at the authored duration', () => {
    const frames = gifSampleFrames(clip({ endFrame: 25 }), false, 8)
    const delays = gifSampleDelays(frames, 26)
    expect(frames).toEqual([0, 8, 16, 24, 25])
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(108)
  })

  it('rejects empty or out-of-range sample frames', () => {
    expect(() => gifSampleDelays([], 24)).toThrow(/must not be empty/)
    expect(() => gifSampleDelays([0, 24], 24)).toThrow(/invalid/)
    expect(() => gifSampleDelays([8, 0], 24)).toThrow(/invalid/)
  })
})

describe('gifDelaySchedule', () => {
  it('distributes 4/5 cs delays at 24 fps with an exact total', () => {
    const delays = gifDelaySchedule(24)
    expect(delays).toHaveLength(24)
    expect(new Set(delays)).toEqual(new Set([4, 5]))
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(100)
  })

  it('keeps cumulative totals exact for other frame counts', () => {
    for (const count of [1, 2, 3, 7, 25, 60, 241]) {
      const delays = gifDelaySchedule(count)
      const expected = Math.round((count * 100) / 24)
      expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(expected)
    }
  })
})

describe('gifExportFileName', () => {
  it('joins sanitized project and clip names with a .gif suffix', () => {
    expect(gifExportFileName('My Project', 'Walk Cycle')).toBe(
      'My Project-Walk Cycle.gif',
    )
  })

  it('sanitizes path and reserved characters in both names', () => {
    expect(gifExportFileName('a/b:c', 'd*e?f')).toBe('a-b-c-d-e-f.gif')
  })

  it('falls back when a name has no usable base', () => {
    expect(gifExportFileName('   ', '...')).toBe('project-clip.gif')
  })
})

describe('planGifExport', () => {
  it('plans a repeating 24-frame clip at 512px lasting exactly 1.00 s', () => {
    const plan = planGifExport(documentWith([clip()]), 'clip-walk')
    expect(plan.width).toBe(512)
    expect(plan.height).toBe(512)
    expect(plan.frameCount).toBe(24)
    expect(plan.durationSeconds).toBe(1)
    expect(plan.totalDelayCs).toBe(100)
    expect(plan.repeat).toBe(true)
    expect(plan.background.kind).toBe('transparent')
    expect(plan.filename).toBe('My Project-Walk Cycle.gif')
    expect(plan.sampleFrames[23]).toBe(23)
  })

  it('includes the terminal pose for a play-once clip by default', () => {
    const plan = planGifExport(
      documentWith([clip({ loop: false })]),
      'clip-walk',
    )
    expect(plan.repeat).toBe(false)
    expect(plan.frameCount).toBe(25)
    expect(plan.sampleFrames[24]).toBe(24)
  })

  it('defaults repeat to clip.loop and honors the toggle override', () => {
    const looping = documentWith([clip({ loop: true })])
    expect(planGifExport(looping, 'clip-walk', { repeat: false }).frameCount).toBe(25)
    expect(planGifExport(looping, 'clip-walk', { repeat: false }).repeat).toBe(false)

    const once = documentWith([clip({ loop: false })])
    const overridden = planGifExport(once, 'clip-walk', { repeat: true })
    expect(overridden.repeat).toBe(true)
    expect(overridden.frameCount).toBe(24)
  })

  it('keeps an empty-track clip eligible as a static animation', () => {
    const plan = planGifExport(
      documentWith([clip({ tracks: [], loop: false })]),
      'clip-walk',
    )
    expect(plan.frameCount).toBe(25)
  })

  it('accepts a solid background and validates its channels', () => {
    const document = documentWith([clip()])
    const plan = planGifExport(document, 'clip-walk', {
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    expect(plan.background).toEqual({ kind: 'solid', color: [10, 20, 30] })
    expect(() =>
      planGifExport(document, 'clip-walk', {
        background: { kind: 'solid', color: [10, 20, 300] },
      }),
    ).toThrow(/background color/)
  })

  it('rejects a missing clip before allocating anything', () => {
    expect(() => planGifExport(documentWith([clip()]), 'clip-gone')).toThrow(
      /no longer exists/,
    )
    expect(() => planGifExport(documentWith([]), 'clip-walk')).toThrow(
      /no longer exists/,
    )
  })

  it('rejects an invalid clip whose track cannot resolve', () => {
    const bad = clip({
      tracks: [
        {
          nodeId: 'part-missing',
          keys: [
            {
              frame: 0,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        },
      ],
    })
    expect(() => planGifExport(documentWith([bad]), 'clip-walk')).toThrow(
      /Cannot export clip/,
    )
  })

  it('rejects empty and all-hidden scenes with recovery guidance', () => {
    const empty = createProject({
      name: 'Empty',
      clips: [clip({ tracks: [] })],
    })
    expect(() => planGifExport(empty, 'clip-walk')).toThrow(/no parts/)

    const document = documentWith([clip()])
    expect(() =>
      planGifExport(document, 'clip-walk', {}, new Set(['part-box'])),
    ).toThrow(/All parts are hidden/)
  })

  it('rejects unsupported sizes', () => {
    const document = documentWith([clip()])
    expect(() => planGifExport(document, 'clip-walk', { size: 300 })).toThrow(
      /size must be one of/,
    )
    expect(planGifExport(document, 'clip-walk', { size: 256 }).width).toBe(256)
    const short = documentWith([
      clip({
        endFrame: 4,
        tracks: [
          {
            nodeId: 'part-box',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 4,
                position: { x: 1, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      }),
    ])
    expect(planGifExport(short, 'clip-walk', { size: 1024 }).width).toBe(1024)
  })

  it('accepts a 2880-frame clip at every offered size', () => {
    const document = documentWith([clip({ endFrame: 2880, loop: true })])
    for (const size of [256, 512, 1024] as const) {
      const plan = planGifExport(document, 'clip-walk', { size })
      expect(plan.frameCount).toBe(2880)
      expect(plan.width).toBe(size)
      expect(plan.pixelFrames).toBe(2880 * size * size)
    }
  })

  it('samples every Nth frame while keeping the full clip duration', () => {
    const document = documentWith([clip({ endFrame: 2880, loop: true })])
    const plan = planGifExport(document, 'clip-walk', { frameStep: 8 })
    expect(plan.frameStep).toBe(8)
    expect(plan.frameCount).toBe(360)
    expect(plan.sampleFrames[0]).toBe(0)
    expect(plan.sampleFrames[359]).toBe(2872)
    expect(plan.totalDelayCs).toBe(12000)
    expect(plan.durationSeconds).toBe(120)
  })

  it('quantizes stepped delays so a non-divisible clip keeps its duration', () => {
    const document = documentWith([clip({ endFrame: 25, loop: true })])
    const plan = planGifExport(document, 'clip-walk', { frameStep: 8 })
    expect(plan.sampleFrames).toEqual([0, 8, 16, 24])
    expect(plan.delaysCs).toEqual([33, 34, 33, 4])
    expect(plan.totalDelayCs).toBe(104)
    expect(plan.durationSeconds).toBe(1.04)
  })

  it('rejects invalid frame steps with a readable message', () => {
    const document = documentWith([clip()])
    for (const frameStep of [0, -1, 1.5]) {
      expect(() => planGifExport(document, 'clip-walk', { frameStep })).toThrow(
        /frame step must be a positive integer/,
      )
    }
    expect(planGifExport(document, 'clip-walk', { frameStep: 12 }).frameCount).toBe(2)
  })

  it('plans exports well over the former 16M pixel-frame budget', () => {
    const document = documentWith([clip({ endFrame: 2880, loop: false })])
    const plan = planGifExport(document, 'clip-walk', { size: 1024 })
    expect(plan.frameCount).toBe(2881)
    expect(plan.pixelFrames).toBeGreaterThan(16_000_000)
    expect(plan.delaysCs).toHaveLength(2881)
  })

  it('offers landscape, portrait and existing square presets', () => {
    expect(GIF_EXPORT_SIZES).toEqual([256, 512, 1024])
    expect(DEFAULT_GIF_EXPORT_SIZE).toBe(512)
    expect(MAX_GIF_DIMENSION).toBe(1024)
    expect(MAX_GIF_PIXELS_PER_FRAME).toBe(1_048_576)
    expect(
      GIF_EXPORT_PRESETS.map((preset) => `${preset.width}x${preset.height}`),
    ).toEqual(['960x540', '540x960', '256x256', '512x512', '1024x1024'])
  })

  it('plans landscape and portrait rectangular outputs with exact pixel totals', () => {
    const document = documentWith([clip()])
    const landscape = planGifExport(document, 'clip-walk', {
      width: 960,
      height: 540,
    })
    expect(landscape.width).toBe(960)
    expect(landscape.height).toBe(540)
    expect(landscape.pixelFrames).toBe(24 * 960 * 540)
    expect(landscape.estimatedRgbaBytes).toBe(24 * 960 * 540 * 4)

    const portrait = planGifExport(document, 'clip-walk', {
      width: 540,
      height: 960,
    })
    expect(portrait.width).toBe(540)
    expect(portrait.height).toBe(960)
    expect(portrait.pixelFrames).toBe(24 * 540 * 960)
  })

  it('keeps legacy square size compatibility and rejects conflicting settings', () => {
    const document = documentWith([clip()])
    const legacy = planGifExport(document, 'clip-walk', { size: 256 })
    const explicit = planGifExport(document, 'clip-walk', {
      width: 256,
      height: 256,
    })
    expect(legacy.width).toBe(256)
    expect(legacy.height).toBe(256)
    expect(explicit.width).toBe(256)
    expect(explicit.height).toBe(256)
    expect(
      planGifExport(document, 'clip-walk', {
        size: 256,
        width: 256,
        height: 256,
      }).width,
    ).toBe(256)

    expect(() =>
      planGifExport(document, 'clip-walk', {
        size: 512,
        width: 960,
        height: 540,
      }),
    ).toThrow(/conflict/i)
    expect(() =>
      planGifExport(document, 'clip-walk', { width: 512 }),
    ).toThrow(/width and height/i)
    expect(() =>
      planGifExport(document, 'clip-walk', { height: 512 }),
    ).toThrow(/width and height/i)
  })

  it('validates integer sides, positive bounds, overflow and maximum dimensions', () => {
    const document = documentWith([clip()])
    for (const width of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        planGifExport(document, 'clip-walk', { width, height: 512 }),
      ).toThrow(/width must be a positive integer/i)
    }
    for (const height of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        planGifExport(document, 'clip-walk', { width: 512, height }),
      ).toThrow(/height must be a positive integer/i)
    }
    expect(() =>
      planGifExport(document, 'clip-walk', { width: 1025, height: 512 }),
    ).toThrow(/width must be a positive integer/i)
    expect(() =>
      planGifExport(document, 'clip-walk', { width: 1024, height: 1025 }),
    ).toThrow(/height must be a positive integer/i)
    expect(() =>
      planGifExport(document, 'clip-walk', { width: 2048, height: 2048 }),
    ).toThrow(/1024|limit/i)

    const maximum = planGifExport(document, 'clip-walk', {
      width: 1024,
      height: 1024,
    })
    expect(maximum.width).toBe(1024)
    expect(maximum.height).toBe(1024)
    expect(maximum.pixelFrames).toBe(24 * 1_048_576)
    const minimum = planGifExport(document, 'clip-walk', {
      width: 1,
      height: 1,
    })
    expect(minimum.pixelFrames).toBe(24)
  })

  it('normalizes explicit and legacy dimensions through one helper', () => {
    expect(normalizeGifDimensions({})).toEqual({ width: 512, height: 512 })
    expect(normalizeGifDimensions({ size: 1024 })).toEqual({
      width: 1024,
      height: 1024,
    })
    expect(normalizeGifDimensions({ width: 960, height: 540 })).toEqual({
      width: 960,
      height: 540,
    })
  })

  it('does not mutate the document transform of the part', () => {
    const document = documentWith([clip()])
    const before = JSON.stringify(document.parts[0].position)
    planGifExport(document, 'clip-walk')
    expect(JSON.stringify(document.parts[0].position)).toBe(before)
    void createIdentityTransform
  })
})

describe('gif cadence, range, speed and direction schedule', () => {
  it('maps supported FPS presets to divisors of 24 and equivalent frame steps', () => {
    expect(GIF_FPS_PRESETS).toEqual([24, 12, 8, 6, 4, 3, 2, 1])
    expect(GIF_FPS_PRESETS.map((fps) => gifFrameStepForFps(fps))).toEqual([
      1, 2, 3, 4, 6, 8, 12, 24,
    ])
    for (const step of GIF_FRAME_STEPS) {
      expect(gifFrameStepForFps(gifFpsForFrameStep(step))).toBe(step)
    }
    expect(normalizeGifCadence({})).toEqual({ frameStep: 1, fps: 24 })
    expect(normalizeGifCadence({ fps: 12 })).toEqual({ frameStep: 2, fps: 12 })
    expect(normalizeGifCadence({ frameStep: 4 })).toEqual({
      frameStep: 4,
      fps: 6,
    })
    expect(normalizeGifCadence({ fps: 12, frameStep: 2 })).toEqual({
      frameStep: 2,
      fps: 12,
    })
    expect(() => normalizeGifCadence({ fps: 5 })).toThrow(/divisors of 24/)
    expect(() => normalizeGifCadence({ fps: 12, frameStep: 3 })).toThrow(
      /conflict/,
    )
    expect(() => gifFrameStepForFps(0)).toThrow(/divisors of 24/)
    expect(() => gifFpsForFrameStep(0)).toThrow(/positive integer/)
    expect(gifEffectiveFps(1, 0.25)).toBeCloseTo(6, 12)
    expect(gifEffectiveFps(1, 2)).toBe(48)
    expect(gifEffectiveFps(2, 2)).toBe(24)
  })

  it('plans FPS presets through the same schedule as frame steps', () => {
    const document = documentWith([clip()])
    const byFps = planGifExport(document, 'clip-walk', { fps: 12 })
    const byStep = planGifExport(document, 'clip-walk', { frameStep: 2 })
    expect(byFps.fps).toBe(12)
    expect(byFps.frameStep).toBe(2)
    expect(byFps.sampleFrames).toEqual(byStep.sampleFrames)
    expect(byFps.delaysCs).toEqual(byStep.delaysCs)
    expect(byFps.totalDelayCs).toBe(100)
    expect(byFps.effectiveFps).toBe(12)
    expect(() =>
      planGifExport(document, 'clip-walk', { fps: 12, frameStep: 3 }),
    ).toThrow(/conflict/)
  })

  it('normalizes and rejects invalid trimmed ranges', () => {
    const document = documentWith([clip({ endFrame: 24 })])
    expect(normalizeGifRange(document.clips[0])).toEqual({
      startFrame: 0,
      endFrame: 24,
    })
    expect(
      normalizeGifRange(document.clips[0], { startFrame: 4, endFrame: 12 }),
    ).toEqual({ startFrame: 4, endFrame: 12 })
    for (const settings of [
      { startFrame: -1, endFrame: 12 },
      { startFrame: 12, endFrame: 12 },
      { startFrame: 13, endFrame: 12 },
      { startFrame: 0, endFrame: 25 },
      { startFrame: 1.5, endFrame: 12 },
      { startFrame: 0, endFrame: 2.5 },
      { startFrame: Number.NaN, endFrame: 12 },
      { startFrame: 0, endFrame: Number.NaN },
    ]) {
      expect(() => planGifExport(document, 'clip-walk', settings)).toThrow(
        /range/,
      )
    }
  })

  it('keeps forward holds per uneven source interval and appends one-shot end', () => {
    const document = documentWith([clip({ endFrame: 24 })])
    const repeat = planGifExport(document, 'clip-walk', {
      startFrame: 2,
      endFrame: 16,
      frameStep: 5,
      repeat: true,
    })
    expect(repeat.sampleFrames).toEqual([2, 7, 12])
    expect(repeat.holdsTicks).toEqual([5, 5, 4])
    expect(repeat.schedule.samples.map((sample) => sample.startTicks)).toEqual([
      0, 5, 10,
    ])
    expect(repeat.schedule.clock.totalTicks).toBe(14)
    expect(repeat.schedule.clock.durationSeconds).toBeCloseTo(14 / 24, 12)
    expect(repeat.delaysCs).toEqual([21, 21, 16])
    expect(repeat.totalDelayCs).toBe(58)

    const once = planGifExport(document, 'clip-walk', {
      startFrame: 2,
      endFrame: 16,
      frameStep: 5,
      repeat: false,
    })
    expect(once.sampleFrames).toEqual([2, 7, 12, 16])
    expect(once.holdsTicks).toEqual([5, 5, 4, 1])
    expect(once.schedule.clock.totalTicks).toBe(15)
    expect(once.delaysCs.reduce((sum, delay) => sum + delay, 0)).toBe(63)
  })

  it('reverses ordered samples with their holds while presentation time rises', () => {
    const document = documentWith([clip({ endFrame: 25 })])
    const plan = planGifExport(document, 'clip-walk', {
      endFrame: 25,
      frameStep: 8,
      direction: 'reverse',
      repeat: true,
    })
    expect(plan.sampleFrames).toEqual([24, 16, 8, 0])
    expect(plan.holdsTicks).toEqual([1, 8, 8, 8])
    expect(plan.schedule.samples.map((sample) => sample.startTicks)).toEqual([
      0, 1, 9, 17,
    ])
    expect(plan.schedule.clock.totalTicks).toBe(25)
    expect(plan.delaysCs).toEqual([4, 34, 33, 33])
    expect(plan.totalDelayCs).toBe(104)

    const once = planGifExport(document, 'clip-walk', {
      endFrame: 25,
      frameStep: 8,
      direction: 'reverse',
      repeat: false,
    })
    expect(once.sampleFrames).toEqual([25, 24, 16, 8, 0])
    expect(once.holdsTicks).toEqual([1, 1, 8, 8, 8])
    expect(once.schedule.clock.totalTicks).toBe(26)
    expect(once.totalDelayCs).toBe(108)
  })

  it('walks a repeating 0–4 bounce without doubled turn frames over eight ticks', () => {
    const document = documentWith([clip({ endFrame: 4, loop: true, tracks: [] })])
    const plan = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 4,
      frameStep: 1,
      direction: 'bounce',
      repeat: true,
    })
    expect(plan.sampleFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1])
    expect(plan.holdsTicks).toEqual([1, 1, 1, 1, 1, 1, 1, 1])
    expect(plan.schedule.clock.totalTicks).toBe(8)
    expect(plan.schedule.clock.durationSeconds).toBeCloseTo(8 / 24, 12)
    expect(plan.delaysCs).toEqual([4, 4, 5, 4, 4, 4, 4, 4])
    expect(plan.totalDelayCs).toBe(33)
    // No adjacent duplicate turns; the turn endpoint appears once.
    for (let index = 1; index < plan.sampleFrames.length; index += 1) {
      expect(plan.sampleFrames[index]).not.toBe(plan.sampleFrames[index - 1])
    }
    expect(plan.sampleFrames.filter((frame) => frame === 4)).toHaveLength(1)
    expect(plan.sampleFrames.filter((frame) => frame === 0)).toHaveLength(1)

    const once = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 4,
      frameStep: 1,
      direction: 'bounce',
      repeat: false,
    })
    expect(once.sampleFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1, 0])
    expect(once.holdsTicks).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1])
    expect(once.schedule.clock.totalTicks).toBe(9)
    expect(once.totalDelayCs).toBe(38)
  })

  it('bounces two poses with no duplicate adjacent turnaround frames', () => {
    const document = documentWith([clip({ endFrame: 2, loop: true, tracks: [] })])
    const plan = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 1,
      frameStep: 1,
      direction: 'bounce',
      repeat: true,
    })
    expect(plan.sampleFrames).toEqual([0, 1])
    expect(plan.holdsTicks).toEqual([1, 1])
    expect(plan.schedule.clock.totalTicks).toBe(2)

    const once = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 1,
      frameStep: 1,
      direction: 'bounce',
      repeat: false,
    })
    expect(once.sampleFrames).toEqual([0, 1, 0])
    expect(once.holdsTicks).toEqual([1, 1, 1])
    expect(once.schedule.clock.totalTicks).toBe(3)

    const uneven = planGifExport(document, 'clip-walk', {
      startFrame: 0,
      endFrame: 2,
      frameStep: 2,
      direction: 'bounce',
      repeat: true,
    })
    expect(uneven.sampleFrames).toEqual([0, 2])
    expect(uneven.holdsTicks).toEqual([2, 2])
    expect(uneven.schedule.clock.totalTicks).toBe(4)
  })

  it('scales presentation time rationally at 0.25× and 2× independent of step', () => {
    const document = documentWith([clip({ endFrame: 24, loop: true })])
    const quarter = planGifExport(document, 'clip-walk', {
      speed: 0.25,
      frameStep: 1,
    })
    expect(quarter.speed).toBeCloseTo(0.25, 12)
    expect(quarter.schedule.clock.speedNumerator).toBe(1)
    expect(quarter.schedule.clock.speedDenominator).toBe(4)
    expect(quarter.schedule.clock.ticksPerSecond).toBeCloseTo(6, 12)
    expect(quarter.schedule.clock.durationSeconds).toBeCloseTo(4, 12)
    expect(quarter.durationSeconds).toBe(4)
    expect(quarter.totalDelayCs).toBe(400)
    expect(quarter.delaysCs).toHaveLength(24)
    expect(quarter.effectiveFps).toBeCloseTo(6, 12)
    expect(quarter.delaysCs.reduce((sum, delay) => sum + delay, 0)).toBe(400)

    const double = planGifExport(document, 'clip-walk', {
      speed: 2,
      frameStep: 1,
    })
    expect(double.schedule.clock.speedNumerator).toBe(2)
    expect(double.schedule.clock.speedDenominator).toBe(1)
    expect(double.schedule.clock.durationSeconds).toBeCloseTo(0.5, 12)
    expect(double.durationSeconds).toBe(0.5)
    expect(double.totalDelayCs).toBe(50)
    expect(double.delaysCs).toHaveLength(24)
    expect(double.effectiveFps).toBe(48)
    expect(new Set(double.delaysCs)).toEqual(new Set([2, 3]))
    expect(double.delaysCs.reduce((sum, delay) => sum + delay, 0)).toBe(50)

    const quarterStepped = planGifExport(document, 'clip-walk', {
      speed: 0.25,
      frameStep: 2,
    })
    const doubleStepped = planGifExport(document, 'clip-walk', {
      speed: 2,
      frameStep: 2,
    })
    expect(quarterStepped.frameCount).toBe(12)
    expect(quarterStepped.totalDelayCs).toBe(quarter.totalDelayCs)
    expect(quarterStepped.durationSeconds).toBe(quarter.durationSeconds)
    expect(doubleStepped.frameCount).toBe(12)
    expect(doubleStepped.totalDelayCs).toBe(double.totalDelayCs)
    expect(doubleStepped.durationSeconds).toBe(double.durationSeconds)

    expect(() => normalizeGifSpeed(0.2)).toThrow(/speed/)
    expect(() => normalizeGifSpeed(2.5)).toThrow(/speed/)
    expect(() => normalizeGifSpeed(Number.NaN)).toThrow(/speed/)
    expect(() => normalizeGifSpeed(0)).toThrow(/speed/)
  })

  it('rejects unrepresentable or overflowing delays explicitly', () => {
    const tooFast = {
      samples: [
        {
          sourceFrame: 0,
          startTicks: 0,
          holdTicks: 1,
          startSeconds: 0,
          durationSeconds: 0,
        },
      ],
      clock: {
        sourceTicksPerSecond: 24,
        speedNumerator: 1000,
        speedDenominator: 1,
        speed: 1000,
        ticksPerSecond: 24000,
        totalTicks: 1,
        durationSeconds: 1 / 24000,
      },
    }
    expect(() => gifScheduleDelays(tooFast)).toThrow(/unrepresentable/)

    const document = documentWith([clip({ endFrame: 400_000, loop: true })])
    expect(() =>
      planGifExport(document, 'clip-walk', {
        startFrame: 0,
        endFrame: 400_000,
        frameStep: 200_000,
        speed: 0.25,
      }),
    ).toThrow(/exceeds the 65535 cs GIF limit/)
  })

  it('exposes a format-neutral schedule matching legacy full-clip timing', () => {
    const document = documentWith([clip()])
    const schedule = gifSampleSchedule(document.clips[0], { repeat: true })
    expect(schedule.sourceFrames).toEqual(gifSampleFrames(clip(), true))
    expect(schedule.holdsTicks).toEqual(new Array(24).fill(1))
    expect(schedule.samples[0]).toMatchObject({
      sourceFrame: 0,
      startTicks: 0,
      holdTicks: 1,
    })
    expect(schedule.clock.sourceTicksPerSecond).toBe(24)
    expect(schedule.clock.durationSeconds).toBeCloseTo(1, 12)
    expect(new Set(GIF_SPEED_PRESETS)).toEqual(
      new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]),
    )
    for (let index = 1; index < schedule.samples.length; index += 1) {
      expect(schedule.samples[index].startTicks).toBeGreaterThan(
        schedule.samples[index - 1].startTicks,
      )
    }
  })
})

describe('palette budget, ordered dither and alpha policy plan settings', () => {
  it('defaults to the legacy high palette, no dither and binary alpha', () => {
    const plan = planGifExport(documentWith([clip()]), 'clip-walk')
    expect(plan.paletteBudget).toBe('high')
    expect(plan.paletteColors).toBe(256)
    expect(plan.dither).toBe(false)
    expect(plan.alphaPolicy).toBe('binary')
    expect(plan.background).toEqual({ kind: 'transparent' })
    expect(GIF_PALETTE_BUDGETS.map((budget) => [budget.id, budget.colors])).toEqual([
      ['low', 32],
      ['high', 256],
    ])
    expect(gifPaletteColorCount('low')).toBe(32)
    expect(gifPaletteColorCount('high')).toBe(256)
  })

  it('carries low/high palette budgets and dithering through the plan', () => {
    const document = documentWith([clip()])
    const low = planGifExport(document, 'clip-walk', {
      paletteBudget: 'low',
      dither: true,
    })
    expect(low.paletteBudget).toBe('low')
    expect(low.paletteColors).toBe(32)
    expect(low.dither).toBe(true)
    const high = planGifExport(document, 'clip-walk', {
      paletteBudget: 'high',
      dither: false,
    })
    expect(high.paletteColors).toBe(256)
    expect(high.dither).toBe(false)
    expect(() =>
      planGifExport(document, 'clip-walk', {
        paletteBudget: 'medium' as 'low',
      }),
    ).toThrow(/palette budget/)
  })

  it('validates explicit alpha policy against the chosen background', () => {
    const document = documentWith([clip()])
    const solid = {
      kind: 'solid' as const,
      color: [1, 2, 3] as const,
    }
    const composite = planGifExport(document, 'clip-walk', {
      background: solid,
    })
    expect(composite.alphaPolicy).toBe('composite')
    const explicitComposite = planGifExport(document, 'clip-walk', {
      background: solid,
      alphaPolicy: 'composite',
    })
    expect(explicitComposite.alphaPolicy).toBe('composite')
    const explicitBinary = planGifExport(document, 'clip-walk', {
      alphaPolicy: 'binary',
    })
    expect(explicitBinary.alphaPolicy).toBe('binary')
    expect(explicitBinary.background).toEqual({ kind: 'transparent' })

    expect(() =>
      planGifExport(document, 'clip-walk', {
        background: solid,
        alphaPolicy: 'binary',
      }),
    ).toThrow(/conflicts/)
    expect(() =>
      planGifExport(document, 'clip-walk', {
        background: { kind: 'transparent' },
        alphaPolicy: 'composite',
      }),
    ).toThrow(/conflicts/)
    expect(() =>
      planGifExport(document, 'clip-walk', { alphaPolicy: 'composite' }),
    ).toThrow(/solid background/)
    expect(() =>
      planGifExport(document, 'clip-walk', {
        alphaPolicy: 'other' as 'binary',
      }),
    ).toThrow(/alpha policy/)
  })
})

describe('authored clip rate in GIF planning (M01)', () => {
  it('keeps legacy clips at authoredFps 24 with the legacy fps presets', () => {
    expect(gifFpsPresetsForSourceRate(24)).toEqual(GIF_FPS_PRESETS)
    const document = documentWith([clip()])
    const plan = planGifExport(document, 'clip-walk')
    expect(plan.authoredFps).toBe(24)
    expect(plan.requestedOutputFps).toBe(24)
    expect(plan.schedule.clock.sourceTicksPerSecond).toBe(24)
    expect(plan.schedule.authoredFps).toBe(24)
    expect(plan.quantization.uniformRateGuaranteed).toBe(false)
    expect(plan.quantization.exactTotalSeconds).toBe(1)
    expect(plan.quantization.quantizedTotalSeconds).toBe(1)
    expect(plan.quantization.totalErrorSeconds).toBe(0)
    expect(plan.quantization.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-12)
    expect(new Set(plan.delaysCs)).toEqual(new Set([4, 5]))
  })

  it('plans a 60 fps authored clip on its own rate with source-aware presets', () => {
    expect(gifFpsPresetsForSourceRate(60)).toEqual([
      60, 30, 20, 15, 12, 10, 6, 5, 4, 3, 2, 1,
    ])
    expect(gifFrameStepForFps(30, 60)).toBe(2)
    expect(gifFpsForFrameStep(5, 60)).toBe(12)
    expect(gifEffectiveFps(2, 1, 60)).toBe(30)
    expect(normalizeGifCadence({ fps: 30, sourceRate: 60 })).toEqual({
      frameStep: 2,
      fps: 30,
    })
    expect(() => gifFrameStepForFps(24, 60)).toThrow(/divisors of 60 fps/)

    const document = documentWith([
      clip({ endFrame: 60, loop: true, fps: 60, tracks: [] }),
    ])
    const plan = planGifExport(document, 'clip-walk')
    expect(plan.authoredFps).toBe(60)
    expect(plan.requestedOutputFps).toBe(60)
    expect(plan.frameStep).toBe(1)
    expect(plan.frameCount).toBe(60)
    expect(plan.schedule.clock.sourceTicksPerSecond).toBe(60)
    expect(plan.schedule.clock.durationSeconds).toBeCloseTo(1, 12)
    expect(plan.schedule.authoredFps).toBe(60)
    expect(plan.schedule.requestedOutputFps).toBe(60)
    expect(plan.totalDelayCs).toBe(100)
    expect(plan.durationSeconds).toBe(1)
    // 60 fps into centiseconds alternates 1/2 cs: reported, not uniform.
    expect(new Set(plan.delaysCs)).toEqual(new Set([1, 2]))
    expect(plan.quantization.exactTotalSeconds).toBe(1)
    expect(plan.quantization.quantizedTotalSeconds).toBe(1)
    expect(plan.quantization.uniformRateGuaranteed).toBe(false)
    expect(plan.quantization.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-12)

    const byFps = planGifExport(document, 'clip-walk', { fps: 30 })
    expect(byFps.fps).toBe(30)
    expect(byFps.frameStep).toBe(2)
    expect(byFps.requestedOutputFps).toBe(30)
    expect(byFps.frameCount).toBe(30)
    expect(byFps.totalDelayCs).toBe(100)

    // A divisor of 24 that does not divide 60 is rejected honestly.
    expect(() => planGifExport(document, 'clip-walk', { fps: 24 })).toThrow(
      /divisors of 60 fps/,
    )
    expect(() => planGifExport(document, 'clip-walk', { fps: 8 })).toThrow(
      /divisors of 60 fps/,
    )
  })

  it('gives 648 frames at 24 fps and 1620 at 60 fps the same 27 s plan duration', () => {
    const at24 = planGifExport(
      documentWith([clip({ endFrame: 648, loop: true, tracks: [] })]),
      'clip-walk',
    )
    const at60 = planGifExport(
      documentWith([clip({ endFrame: 1620, loop: true, fps: 60, tracks: [] })]),
      'clip-walk',
    )
    expect(at24.frameCount).toBe(648)
    expect(at60.frameCount).toBe(1620)
    expect(at24.totalDelayCs).toBe(2700)
    expect(at60.totalDelayCs).toBe(2700)
    expect(at24.durationSeconds).toBe(27)
    expect(at60.durationSeconds).toBe(27)
    expect(at24.quantization.exactTotalSeconds).toBeCloseTo(27, 12)
    expect(at60.quantization.exactTotalSeconds).toBeCloseTo(27, 12)
    expect(at60.quantization.totalErrorSeconds).toBeCloseTo(0, 12)
  })

  it('keeps half-open looping and terminal hold distinct at 60 fps', () => {
    const document = documentWith([
      clip({ endFrame: 60, loop: true, fps: 60, tracks: [] }),
    ])
    const looping = planGifExport(document, 'clip-walk')
    expect(looping.repeat).toBe(true)
    expect(looping.frameCount).toBe(60)
    expect(looping.sampleFrames).not.toContain(60)

    const once = planGifExport(document, 'clip-walk', { repeat: false })
    expect(once.repeat).toBe(false)
    expect(once.frameCount).toBe(61)
    expect(once.sampleFrames[60]).toBe(60)
    // Terminal sample holds one source tick (1/60 s -> 2 cs quantized total).
    expect(once.holdsTicks[60]).toBe(1)
    expect(once.quantization.exactTotalSeconds).toBeCloseTo(61 / 60, 12)
  })

  it('rejects an invalid authored clip fps instead of planning at 24', () => {
    const document = documentWith([
      clip({ endFrame: 60, loop: true, fps: 25 as never, tracks: [] }),
    ])
    expect(() => planGifExport(document, 'clip-walk')).toThrow(/clip fps must be one of/)
    expect(() => gifSampleSchedule(document.clips[0])).toThrow(/clip fps must be one of/)
  })

  it('reports a non-zero quantization total error for a non-centisecond duration', () => {
    const document = documentWith([clip({ endFrame: 25, loop: true, tracks: [] })])
    const plan = planGifExport(document, 'clip-walk')
    // Exact 25/24 s quantizes to a 104 cs total.
    expect(plan.totalDelayCs).toBe(104)
    expect(plan.durationSeconds).toBe(1.04)
    expect(plan.quantization.exactTotalSeconds).toBeCloseTo(25 / 24, 12)
    expect(plan.quantization.quantizedTotalSeconds).toBe(1.04)
    expect(plan.quantization.totalErrorSeconds).toBeCloseTo(1.04 - 25 / 24, 12)
  })
})
