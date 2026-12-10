import { describe, expect, it } from 'vitest'
import {
  QUATERNION_UNIT_TOLERANCE,
  cloneAnimationClips,
  validateAnimationClips,
} from './animationClipValidation'
import type { AnimationClip, PoseKey } from './animationTypes'
import { ANIMATION_FPS } from './animationTypes'

const NODE_IDS = new Set(['group-root', 'part-door'])
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function key(frame: number, overrides: Partial<PoseKey> = {}): PoseKey {
  return {
    frame,
    position: { x: frame / 10, y: 0, z: 0 },
    rotation: { ...IDENTITY },
    ...overrides,
  }
}

function clip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-open',
    name: 'Open door',
    endFrame: 24,
    loop: false,
    tracks: [{ nodeId: 'part-door', keys: [key(0), key(24)] }],
    ...overrides,
  }
}

function issuesFor(value: unknown) {
  return validateAnimationClips(value, NODE_IDS)
}

function pathsFor(value: unknown): string[] {
  return issuesFor(value).map((issue) => issue.path)
}

describe('validateAnimationClips', () => {
  it('uses the shared 24 fps time base', () => {
    expect(ANIMATION_FPS).toBe(24)
  })

  it('accepts an empty clip list and a clip with no tracks', () => {
    expect(issuesFor([])).toEqual([])
    expect(issuesFor([clip({ tracks: [] })])).toEqual([])
  })

  it('accepts sorted distinct keys on existing groups and parts', () => {
    const value: AnimationClip[] = [
      clip({
        tracks: [
          { nodeId: 'group-root', keys: [key(0), key(12), key(24)] },
          { nodeId: 'part-door', keys: [key(24, { rotation: { x: 0, y: 0.7071067811865475, z: 0, w: 0.7071067811865476 } })] },
        ],
      }),
    ]

    expect(issuesFor(value)).toEqual([])
  })

  it('rejects a track whose target node is missing', () => {
    const issues = issuesFor([
      clip({ tracks: [{ nodeId: 'part-missing', keys: [key(0)] }] }),
    ])

    expect(issues).toContainEqual({
      path: 'clips[0].tracks[0].nodeId',
      message: 'references unknown node "part-missing"',
    })
  })

  it('rejects duplicate clip ids and duplicate channels in one clip', () => {
    const value = [
      clip(),
      clip({
        id: 'clip-open',
        tracks: [
          { nodeId: 'part-door', keys: [key(0)] },
          { nodeId: 'part-door', keys: [key(24)] },
        ],
      }),
    ]

    expect(pathsFor(value)).toEqual(
      expect.arrayContaining([
        'clips[1].id',
        'clips[1].tracks[1].nodeId',
      ]),
    )
    expect(issuesFor(value).map((issue) => issue.message)).toEqual(
      expect.arrayContaining([
        'duplicate clip id "clip-open"',
        'duplicate track for node "part-door"',
      ]),
    )
  })

  it('rejects duplicate frames within a track', () => {
    const issues = issuesFor([
      clip({ tracks: [{ nodeId: 'part-door', keys: [key(0), key(12), key(12)] }] }),
    ])

    expect(issues).toContainEqual({
      path: 'clips[0].tracks[0].keys[2].frame',
      message: 'duplicate frame 12',
    })
  })

  it('rejects frames outside the clip or out of order', () => {
    const issues = issuesFor([
      clip({
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0), key(30), key(12)],
          },
        ],
      }),
    ])

    expect(pathsFor([clip({ tracks: [{ nodeId: 'part-door', keys: [key(0), key(30)] }] })])).toContain(
      'clips[0].tracks[0].keys[1].frame',
    )
    expect(issues).toContainEqual({
      path: 'clips[0].tracks[0].keys[1].frame',
      message: 'frame 30 exceeds the clip end frame 24',
    })
    expect(issues).toContainEqual({
      path: 'clips[0].tracks[0].keys[2].frame',
      message: 'expected frames in ascending order',
    })
  })

  it('rejects negative and fractional frames', () => {
    const issues = issuesFor([
      clip({
        tracks: [
          { nodeId: 'part-door', keys: [key(-1), key(2.5)] },
        ],
      }),
    ])

    expect(pathsFor([
      clip({ tracks: [{ nodeId: 'part-door', keys: [key(-1), key(2.5)] }] }),
    ])).toEqual([
      'clips[0].tracks[0].keys[0].frame',
      'clips[0].tracks[0].keys[1].frame',
    ])
    expect(issues.map((issue) => issue.message)).toEqual([
      'expected a non-negative integer frame',
      'expected a non-negative integer frame',
    ])
  })

  it('rejects non-finite positions and invalid rotations', () => {
    const issues = issuesFor([
      clip({
        tracks: [
          {
            nodeId: 'part-door',
            keys: [
              key(0, {
                position: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 },
              }),
              key(1, { rotation: { x: 0, y: 0, z: 0, w: 0 } }),
              key(2, { rotation: { x: 0, y: 0, z: 0, w: 2 } }),
            ],
          },
        ],
      }),
    ])

    expect(pathsFor([
      clip({
        tracks: [
          {
            nodeId: 'part-door',
            keys: [
              key(0, {
                position: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 },
              }),
            ],
          },
        ],
      }),
    ])).toEqual(['clips[0].tracks[0].keys[0].position.x'])
    expect(issues.map((issue) => issue.message)).toEqual(
      expect.arrayContaining([
        'expected a nonzero normalized quaternion',
        'expected a normalized quaternion',
      ]),
    )
  })

  it('accepts a rotation within the unit-length tolerance and rejects beyond it', () => {
    const near = { x: 0, y: 0, z: 0, w: 1 + QUATERNION_UNIT_TOLERANCE / 2 }
    const far = { x: 0, y: 0, z: 0, w: 1 + QUATERNION_UNIT_TOLERANCE * 2 }

    expect(issuesFor([clip({ tracks: [{ nodeId: 'part-door', keys: [key(0, { rotation: near })] }] })])).toEqual([])
    expect(issuesFor([clip({ tracks: [{ nodeId: 'part-door', keys: [key(0, { rotation: far })] }] })])).toHaveLength(1)
  })

  it('accepts an optional finite key scale', () => {
    const scaled = key(0, { scale: { x: 1, y: 2, z: 0.5 } })
    expect(issuesFor([clip({ tracks: [{ nodeId: 'part-door', keys: [scaled] }] })])).toEqual([])
    expect(issuesFor([clip({ tracks: [{ nodeId: 'part-door', keys: [key(0)] }] })])).toEqual([])
  })

  it('rejects a malformed or non-finite key scale', () => {
    const cases: Array<{ label: string; scale: unknown; path: string }> = [
      { label: 'not an object', scale: 2, path: 'clips[0].tracks[0].keys[0].scale' },
      {
        label: 'missing component',
        scale: { x: 1, y: 1 },
        path: 'clips[0].tracks[0].keys[0].scale.z',
      },
      {
        label: 'non-finite component',
        scale: { x: 1, y: Number.POSITIVE_INFINITY, z: 1 },
        path: 'clips[0].tracks[0].keys[0].scale.y',
      },
    ]

    for (const testCase of cases) {
      const issues = issuesFor([
        clip({
          tracks: [
            {
              nodeId: 'part-door',
              keys: [key(0, { scale: testCase.scale as PoseKey['scale'] })],
            },
          ],
        }),
      ])
      expect(issues.map((issue) => issue.path)).toContain(testCase.path)
    }
  })

  it('rejects malformed clip records before using them', () => {
    expect(issuesFor([{}]).length).toBeGreaterThan(0)
    expect(issuesFor([clip({ id: '', name: '' })])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'clips[0].id' }),
        expect.objectContaining({ path: 'clips[0].name' }),
      ]),
    )
    expect(issuesFor([clip({ endFrame: 0, loop: 'yes' as unknown as boolean })])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'clips[0].endFrame' }),
        expect.objectContaining({ path: 'clips[0].loop' }),
      ]),
    )
    expect(issuesFor([clip({ tracks: [{ nodeId: 'part-door', keys: [] }] })])).toContainEqual({
      path: 'clips[0].tracks[0].keys',
      message: 'expected at least one pose key',
    })
  })
})

describe('cloneAnimationClips', () => {
  it('copies records without sharing arrays or vectors', () => {
    const source = [clip()]
    const cloned = cloneAnimationClips(source)

    expect(cloned).toEqual(source)
    expect(cloned).not.toBe(source)
    expect(cloned[0]).not.toBe(source[0])
    expect(cloned[0].tracks).not.toBe(source[0].tracks)
    expect(cloned[0].tracks[0].keys).not.toBe(source[0].tracks[0].keys)
    expect(cloned[0].tracks[0].keys[0].position).not.toBe(
      source[0].tracks[0].keys[0].position,
    )
    expect(cloned[0].tracks[0].keys[0].rotation).not.toBe(
      source[0].tracks[0].keys[0].rotation,
    )
  })

  it('copies key scale without sharing the vector', () => {
    const source = [
      clip({
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { scale: { x: 1, y: 2, z: 3 } })],
          },
        ],
      }),
    ]
    const cloned = cloneAnimationClips(source)

    expect(cloned).toEqual(source)
    expect(cloned[0].tracks[0].keys[0].scale).not.toBe(
      source[0].tracks[0].keys[0].scale,
    )
  })
})
