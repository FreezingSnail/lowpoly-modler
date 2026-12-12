import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import {
  MAX_GIF_FRAMES,
  MAX_GIF_PIXEL_FRAMES,
  gifDelaySchedule,
  gifExportFileName,
  gifSampleFrames,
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

  it('refuses oversized frame counts before allocation', () => {
    const document = documentWith([
      clip({ endFrame: MAX_GIF_FRAMES + 10, loop: false }),
    ])
    expect(() => planGifExport(document, 'clip-walk')).toThrow(
      new RegExp(`${MAX_GIF_FRAMES}-frame GIF limit`),
    )
  })

  it('refuses pixel-frame budgets over the hard limit', () => {
    // 1024x1024 with 30 play-once frames is 31M pixel-frames > 16M budget,
    // while still under the frame-count limit.
    const document = documentWith([clip({ endFrame: 29, loop: false })])
    expect(() =>
      planGifExport(document, 'clip-walk', { size: 1024 }),
    ).toThrow(/pixel-frames/)
    expect(MAX_GIF_PIXEL_FRAMES).toBeGreaterThan(0)
  })

  it('does not mutate the document transform of the part', () => {
    const document = documentWith([clip()])
    const before = JSON.stringify(document.parts[0].position)
    planGifExport(document, 'clip-walk')
    expect(JSON.stringify(document.parts[0].position)).toBe(before)
    void createIdentityTransform
  })
})
