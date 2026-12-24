import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import {
  createAnimatedClips,
  projectClipTimingMetadata,
} from './projectAnimationExport'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 } as const

function clipWithKeys(
  id: string,
  endFrame: number,
  keyFrames: readonly number[],
  overrides: Partial<AnimationClip> = {},
): AnimationClip {
  return {
    id,
    name: id,
    endFrame,
    loop: false,
    tracks: [
      {
        nodeId: 'part-box',
        keys: keyFrames.map((frame) => ({
          frame,
          position: { x: frame, y: 0, z: 0 },
          rotation: { ...IDENTITY },
        })),
      },
    ],
    ...overrides,
  }
}

function documentWith(clips: AnimationClip[]): ProjectDocument {
  return createProject({
    name: 'Clock Project',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips,
  })
}

describe('createAnimatedClips authored-rate conversion (M01)', () => {
  it('keeps legacy no-fps clip key times byte-identical to the 24 fps base', () => {
    const document = documentWith([
      clipWithKeys('legacy', 24, [0, 12, 24]),
    ])
    const [converted] = createAnimatedClips(document)
    expect(converted.tracks[0].keys.map((key) => key.time)).toEqual([0, 0.5, 1])
  })

  it('converts key times at the clip authored rate (648@24 and 1620@60 both end at 27 s)', () => {
    const document = documentWith([
      clipWithKeys('at-24', 648, [0, 648]),
      clipWithKeys('at-60', 1620, [0, 810, 1620], { fps: 60 }),
      clipWithKeys('at-30', 30, [0, 30], { fps: 30 }),
      clipWithKeys('at-48', 48, [0, 48], { fps: 48 }),
    ])
    const converted = createAnimatedClips(document)
    const byName = new Map(converted.map((entry) => [entry.name, entry]))
    expect(byName.get('at-24')?.tracks[0].keys.map((key) => key.time)).toEqual([0, 27])
    expect(byName.get('at-60')?.tracks[0].keys.map((key) => key.time)).toEqual([0, 13.5, 27])
    expect(byName.get('at-30')?.tracks[0].keys.map((key) => key.time)).toEqual([0, 1])
    expect(byName.get('at-48')?.tracks[0].keys.map((key) => key.time)).toEqual([0, 1])
  })

  it('rejects an invalid stored clip fps instead of converting at 24', () => {
    const document = documentWith([
      clipWithKeys('bad', 24, [0, 24], { fps: 25 as never }),
    ])
    expect(() => createAnimatedClips(document)).toThrow(/clip fps must be one of/)
    expect(() => projectClipTimingMetadata(document)).toThrow(/clip fps must be one of/)
  })
})

describe('projectClipTimingMetadata (M01 read-only)', () => {
  it('reports authored rate, duration and Float32 quantization per clip', () => {
    const document = documentWith([
      clipWithKeys('legacy', 648, [0, 648]),
      clipWithKeys('fast', 1620, [0, 1620], { fps: 60 }),
      { id: 'empty', name: 'Empty', endFrame: 48, loop: true, tracks: [], fps: 48 },
    ])
    const timings = projectClipTimingMetadata(document)
    expect(timings.map((timing) => timing.clipId)).toEqual(['legacy', 'fast', 'empty'])

    const [legacy, fast, empty] = timings
    expect(legacy).toMatchObject({
      authoredFps: 24, endFrame: 648, durationSeconds: 27, loop: false,
    })
    expect(fast).toMatchObject({
      authoredFps: 60, endFrame: 1620, durationSeconds: 27, loop: false,
    })
    expect(empty).toMatchObject({
      authoredFps: 48, endFrame: 48, durationSeconds: 1, loop: true,
      keyTimeFloat32MaxErrorSeconds: null,
    })
    // Float32 timestamp quantization is measured and reported (>= 0, and
    // tiny for these exact-second key times); it is never hidden.
    for (const timing of [legacy, fast]) {
      expect(timing.keyTimeFloat32MaxErrorSeconds).not.toBeNull()
      expect(timing.keyTimeFloat32MaxErrorSeconds!).toBeGreaterThanOrEqual(0)
      expect(timing.keyTimeFloat32MaxErrorSeconds!).toBeLessThan(1e-6)
    }
  })

  it('honors the clipIds filter like createAnimatedClips', () => {
    const document = documentWith([
      clipWithKeys('legacy', 24, [0, 24]),
      clipWithKeys('fast', 60, [0, 60], { fps: 60 }),
    ])
    const timings = projectClipTimingMetadata(document, {
      clipIds: new Set(['fast']),
    })
    expect(timings).toHaveLength(1)
    expect(timings[0].clipId).toBe('fast')
    expect(timings[0].authoredFps).toBe(60)
  })
})

describe('createAnimatedClips layered clips (M06 repair)', () => {
  it('exports composed layered poses at baked key times', () => {
    const clip: AnimationClip = {
      ...clipWithKeys('layered', 24, [0, 24]),
      layers: [
        {
          id: 'layer-lift',
          name: 'Lift',
          mode: 'override',
          weight: 0.5,
          tracks: [
            {
              nodeId: 'part-box',
              keys: [
                { frame: 0, position: { x: 0, y: 4, z: 0 }, rotation: { ...IDENTITY } },
                { frame: 24, position: { x: 0, y: 4, z: 0 }, rotation: { ...IDENTITY } },
              ],
            },
          ],
        },
      ],
    }
    const document = documentWith([clip])
    const [converted] = createAnimatedClips(document)
    expect(converted.name).toBe('layered')
    const keys = converted.tracks[0].keys
    // Baked at every integer frame: 25 keys, times 0..1s at 24fps.
    expect(keys).toHaveLength(25)
    expect(keys[0].time).toBe(0)
    expect(keys[24].time).toBe(1)
    // Midpoint: base (12,0,0) pulled halfway to layer (0,4,0) = (6,2,0).
    expect(keys[12].position.x).toBeCloseTo(6, 9)
    expect(keys[12].position.y).toBeCloseTo(2, 9)
    // No scale authored anywhere: no scale channel shipped.
    expect(keys[12].scale).toBeUndefined()
  })

  it('includes layer-only clips (no base tracks) in the export', () => {
    const document = documentWith([
      { id: 'empty', name: 'Empty', endFrame: 24, loop: false, tracks: [] },
      {
        id: 'layer-only',
        name: 'LayerOnly',
        endFrame: 24,
        loop: false,
        tracks: [],
        layers: [
          {
            id: 'layer-move',
            name: 'Move',
            mode: 'override',
            weight: 1,
            tracks: [
              {
                nodeId: 'part-box',
                keys: [
                  { frame: 0, position: { x: 8, y: 0, z: 0 }, rotation: { ...IDENTITY } },
                  { frame: 24, position: { x: 8, y: 0, z: 0 }, rotation: { ...IDENTITY } },
                ],
              },
            ],
          },
        ],
      },
    ])
    const converted = createAnimatedClips(document)
    expect(converted.map((entry) => entry.name)).toEqual(['LayerOnly'])
    expect(converted[0].tracks[0].nodeId).toBe('part-box')
    expect(converted[0].tracks[0].keys[0].position.x).toBe(8)
    expect(converted[0].tracks[0].keys).toHaveLength(25)
  })
})
