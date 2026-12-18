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
  GIF_FRAME_STEPS,
  MAX_GIF_DIMENSION,
  MAX_GIF_PIXELS_PER_FRAME,
  gifDelaySchedule,
  gifExportFileName,
  gifSampleDelays,
  gifSampleFrames,
  normalizeGifDimensions,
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
