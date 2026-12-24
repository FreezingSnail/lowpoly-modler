import { describe, expect, it } from 'vitest'
import {
  QUATERNION_UNIT_TOLERANCE,
  cloneAnimationClips,
  validateAnimationClips,
} from './animationClipValidation'
import type { AnimationClip, CameraPoseKey, PoseKey } from './animationTypes'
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

describe('camera animation tracks (FL8.10)', () => {
  const CAMERAS = [
    { id: 'camera-hero', name: 'Hero', projection: 'perspective', fovDegrees: 50 },
    { id: 'camera-ortho', name: 'Ortho', projection: 'orthographic', orthoHeight: 6 },
    { id: 'part-door', name: 'Node-named camera', projection: 'perspective', fovDegrees: 40 },
  ]

  function cameraKey(
    frame: number,
    overrides: Partial<CameraPoseKey> = {},
  ): CameraPoseKey {
    return {
      frame,
      eye: { x: 0, y: 2, z: 10 },
      rotation: { ...IDENTITY },
      focus: 10,
      fovDegrees: 50,
      ...overrides,
    }
  }

  function cameraClip(
    cameraTracks: unknown,
    overrides: Partial<AnimationClip> = {},
  ): unknown {
    return {
      id: 'clip-camera',
      name: 'Camera clip',
      endFrame: 24,
      loop: false,
      tracks: [],
      cameraTracks,
      ...overrides,
    }
  }

  function cameraIssues(value: unknown) {
    return validateAnimationClips(value, NODE_IDS, 'clips', CAMERAS)
  }

  it('accepts full camera keys and keeps node and camera id namespaces separate', () => {
    const value = [
      clip({
        tracks: [{ nodeId: 'part-door', keys: [key(0), key(24)] }],
        cameraTracks: [
          {
            cameraId: 'part-door',
            keys: [
              cameraKey(0, {
                shift: { x: 0.1, y: -0.05 },
                hold: 2,
                easing: 'eased',
              }),
              cameraKey(24, { fovDegrees: 70 }),
            ],
          },
          {
            cameraId: 'camera-ortho',
            keys: [
              cameraKey(0, {
                fovDegrees: undefined,
                orthoHeight: 6,
              }),
            ],
          },
        ],
      }),
    ]

    expect(cameraIssues(value)).toEqual([])
  })

  it('rejects unknown, duplicate and non-matching camera tracks', () => {
    const unknown = cameraIssues([
      cameraClip([{ cameraId: 'missing-camera', keys: [cameraKey(0)] }]),
    ])
    expect(unknown).toContainEqual({
      path: 'clips[0].cameraTracks[0].cameraId',
      message: 'references unknown camera "missing-camera"',
    })

    const duplicate = cameraIssues([
      cameraClip([
        { cameraId: 'camera-hero', keys: [cameraKey(0)] },
        { cameraId: 'camera-hero', keys: [cameraKey(12)] },
      ]),
    ])
    expect(duplicate).toContainEqual({
      path: 'clips[0].cameraTracks[1].cameraId',
      message: 'duplicate track for camera "camera-hero"',
    })
  })

  it('rejects lens/projection mismatches and malformed key fields', () => {
    const orthoFov = cameraIssues([
      cameraClip([
        {
          cameraId: 'camera-ortho',
          keys: [cameraKey(0, { fovDegrees: 50, orthoHeight: 6 })],
        },
      ]),
    ])
    expect(orthoFov).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[0].fovDegrees',
      message: 'fovDegrees is incompatible with orthographic projection',
    })

    const perspectiveOrtho = cameraIssues([
      cameraClip([
        {
          cameraId: 'camera-hero',
          keys: [cameraKey(0, { fovDegrees: 50, orthoHeight: 6 })],
        },
      ]),
    ])
    expect(perspectiveOrtho).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[0].orthoHeight',
      message: 'orthoHeight is incompatible with perspective projection',
    })

    const missingLens = cameraIssues([
      cameraClip([
        {
          cameraId: 'camera-hero',
          keys: [cameraKey(0, { fovDegrees: undefined })],
        },
      ]),
    ])
    expect(missingLens).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[0].fovDegrees',
      message: 'expected a fovDegrees lens for perspective projection',
    })

    const cases: Array<{ override: Record<string, unknown>; path: string }> = [
      { override: { eye: { x: 0, y: 1 } }, path: 'clips[0].cameraTracks[0].keys[0].eye.z' },
      { override: { rotation: { x: 0, y: 0, z: 0, w: 0 } }, path: 'clips[0].cameraTracks[0].keys[0].rotation' },
      { override: { focus: 0 }, path: 'clips[0].cameraTracks[0].keys[0].focus' },
      { override: { focus: Number.POSITIVE_INFINITY }, path: 'clips[0].cameraTracks[0].keys[0].focus' },
      { override: { fovDegrees: 180 }, path: 'clips[0].cameraTracks[0].keys[0].fovDegrees' },
      { override: { shift: { x: 1, y: Number.NaN } }, path: 'clips[0].cameraTracks[0].keys[0].shift' },
      { override: { shift: { x: 1, y: 2, z: 3 } }, path: 'clips[0].cameraTracks[0].keys[0].shift' },
      { override: { hold: -1 }, path: 'clips[0].cameraTracks[0].keys[0].hold' },
      { override: { easing: 'bounce' }, path: 'clips[0].cameraTracks[0].keys[0].easing' },
    ]
    for (const testCase of cases) {
      const issues = cameraIssues([
        cameraClip([
          {
            cameraId: 'camera-hero',
            keys: [cameraKey(0, testCase.override as Partial<CameraPoseKey>)],
          },
        ]),
      ])
      expect(issues.map((issue) => issue.path)).toContain(testCase.path)
    }
  })

  it('rejects duplicate, out-of-order, out-of-range and empty camera keys', () => {
    const duplicate = cameraIssues([
      cameraClip([
        { cameraId: 'camera-hero', keys: [cameraKey(0), cameraKey(12), cameraKey(12)] },
      ]),
    ])
    expect(duplicate).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[2].frame',
      message: 'duplicate frame 12',
    })

    const order = cameraIssues([
      cameraClip([
        { cameraId: 'camera-hero', keys: [cameraKey(0), cameraKey(12), cameraKey(6)] },
      ]),
    ])
    expect(order).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[2].frame',
      message: 'expected frames in ascending order',
    })

    const range = cameraIssues([
      cameraClip([
        { cameraId: 'camera-hero', keys: [cameraKey(0), cameraKey(30)] },
      ]),
    ])
    expect(range).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[1].frame',
      message: 'frame 30 exceeds the clip end frame 24',
    })

    const empty = cameraIssues([
      cameraClip([{ cameraId: 'camera-hero', keys: [] }]),
    ])
    expect(empty).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys',
      message: 'expected at least one camera pose key',
    })
  })

  it('rejects dangling and projection-incompatible camera tracks after camera removal or replacement', () => {
    const clipValue = [
      cameraClip([
        { cameraId: 'camera-hero', keys: [cameraKey(0)] },
      ]),
    ]
    const withoutHero = CAMERAS.filter((camera) => camera.id !== 'camera-hero')
    expect(
      validateAnimationClips(clipValue, NODE_IDS, 'clips', withoutHero),
    ).toContainEqual({
      path: 'clips[0].cameraTracks[0].cameraId',
      message: 'references unknown camera "camera-hero"',
    })

    const replacedProjection = CAMERAS.map((camera) =>
      camera.id === 'camera-hero'
        ? { id: camera.id, name: camera.name, projection: 'orthographic', orthoHeight: 6 }
        : camera,
    )
    expect(
      validateAnimationClips(clipValue, NODE_IDS, 'clips', replacedProjection),
    ).toContainEqual({
      path: 'clips[0].cameraTracks[0].keys[0].fovDegrees',
      message: 'fovDegrees is incompatible with orthographic projection',
    })

    const sameProjection = CAMERAS.map((camera) =>
      camera.id === 'camera-hero'
        ? { id: camera.id, name: camera.name, projection: 'perspective', fovDegrees: 70 }
        : camera,
    )
    expect(
      validateAnimationClips(clipValue, NODE_IDS, 'clips', sameProjection),
    ).toEqual([])
  })

  it('clones camera tracks deeply without sharing vectors or shift objects', () => {
    const source: AnimationClip[] = [
      {
        ...clip(),
        cameraTracks: [
          {
            cameraId: 'camera-hero',
            keys: [
              {
                frame: 0,
                eye: { x: 1, y: 2, z: 3 },
                rotation: { ...IDENTITY },
                focus: 9,
                fovDegrees: 55,
                shift: { x: 0.25, y: -0.1 },
                hold: 3,
                easing: 'eased',
              },
            ],
          },
        ],
      },
    ]
    const cloned = cloneAnimationClips(source)
    expect(cloned).toEqual(source)
    expect(cloned[0].cameraTracks).not.toBe(source[0].cameraTracks)
    expect(cloned[0].cameraTracks![0]).not.toBe(source[0].cameraTracks![0])
    expect(cloned[0].cameraTracks![0].keys).not.toBe(source[0].cameraTracks![0].keys)
    expect(cloned[0].cameraTracks![0].keys[0].eye).not.toBe(
      source[0].cameraTracks![0].keys[0].eye,
    )
    expect(cloned[0].cameraTracks![0].keys[0].rotation).not.toBe(
      source[0].cameraTracks![0].keys[0].rotation,
    )
    expect(cloned[0].cameraTracks![0].keys[0].shift).not.toBe(
      source[0].cameraTracks![0].keys[0].shift,
    )
  })
})

describe('camera cuts (FL8.19)', () => {
  const CAMERAS = [
    { id: 'camera-wide', name: 'Wide', projection: 'perspective', fovDegrees: 45 },
    { id: 'camera-escort', name: 'Escort', projection: 'perspective', fovDegrees: 50 },
  ]

  function cutClip(cameraCuts: unknown, endFrame = 24): unknown {
    return {
      id: 'clip-cuts',
      name: 'Cut clip',
      endFrame,
      loop: false,
      tracks: [],
      cameraCuts,
    }
  }

  function cutIssues(cameraCuts: unknown, endFrame = 24) {
    return validateAnimationClips([cutClip(cameraCuts, endFrame)], NODE_IDS, 'clips', CAMERAS)
  }

  it('accepts an omitted, empty or sorted distinct cut lane starting at frame zero', () => {
    expect(validateAnimationClips([cutClip(undefined)], NODE_IDS, 'clips', CAMERAS)).toEqual([])
    expect(cutIssues([])).toEqual([])
    expect(
      cutIssues([
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
        { frame: 24, cameraId: 'camera-wide' },
      ]),
    ).toEqual([])
  })

  it('rejects unknown cameras, non-zero starts, duplicates, unsorted and out-of-range cuts', () => {
    expect(cutIssues([{ frame: 0, cameraId: 'camera-missing' }])).toContainEqual({
      path: 'clips[0].cameraCuts[0].cameraId',
      message: 'references unknown camera "camera-missing"',
    })
    expect(cutIssues([{ frame: 4, cameraId: 'camera-wide' }])).toContainEqual({
      path: 'clips[0].cameraCuts[0].frame',
      message: 'first camera cut must be at frame 0',
    })
    expect(
      cutIssues([
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
        { frame: 12, cameraId: 'camera-wide' },
      ]),
    ).toContainEqual({
      path: 'clips[0].cameraCuts[2].frame',
      message: 'duplicate camera cut frame 12',
    })
    expect(
      cutIssues([
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
        { frame: 6, cameraId: 'camera-wide' },
      ]),
    ).toContainEqual({
      path: 'clips[0].cameraCuts[2].frame',
      message: 'expected camera cuts in ascending frame order',
    })
    expect(
      cutIssues([
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 30, cameraId: 'camera-escort' },
      ]),
    ).toContainEqual({
      path: 'clips[0].cameraCuts[1].frame',
      message: 'frame 30 exceeds the clip end frame 24',
    })
    expect(cutIssues(
      [{ frame: 0, cameraId: 'camera-wide' }, { frame: 2.5, cameraId: 'camera-escort' }],
    )).toContainEqual({
      path: 'clips[0].cameraCuts[1].frame',
      message: 'expected a non-negative integer frame',
    })
  })

  it('clones cuts deeply and omits an empty cut lane', () => {
    const source: AnimationClip[] = [{
      id: 'clip-cuts',
      name: 'Cut clip',
      endFrame: 24,
      loop: false,
      tracks: [],
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
      ],
    }]
    const cloned = cloneAnimationClips(source)
    expect(cloned).toEqual(source)
    expect(cloned[0].cameraCuts).not.toBe(source[0].cameraCuts)
    expect(cloned[0].cameraCuts![0]).not.toBe(source[0].cameraCuts![0])
    const emptied = cloneAnimationClips([{ ...source[0], cameraCuts: [] }])
    expect(emptied[0]).not.toHaveProperty('cameraCuts')
    expect(cloned[0].cameraCuts![0]).toEqual({ frame: 0, cameraId: 'camera-wide' })
  })

  it('accepts unique shot ids/names/groups (M05) and repeated cameras', () => {
    expect(cutIssues([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 12, cameraId: 'camera-escort', id: 'shot-push' },
      { frame: 24, cameraId: 'camera-wide', id: 'shot-return', name: 'Return' },
    ])).toEqual([])
  })

  it('rejects duplicate shot ids and blank shot metadata', () => {
    expect(cutIssues([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open' },
      { frame: 12, cameraId: 'camera-escort', id: 'shot-open' },
    ])).toContainEqual({
      path: 'clips[0].cameraCuts[1].id',
      message: 'duplicate shot id "shot-open"',
    })
    expect(cutIssues([
      { frame: 0, cameraId: 'camera-wide', id: '' },
    ])).toContainEqual({
      path: 'clips[0].cameraCuts[0].id',
      message: 'expected a non-empty shot id',
    })
    expect(cutIssues([
      { frame: 0, cameraId: 'camera-wide', name: '  ' },
    ])).toContainEqual({
      path: 'clips[0].cameraCuts[0].name',
      message: 'expected a non-empty shot name',
    })
    expect(cutIssues([
      { frame: 0, cameraId: 'camera-wide', groupId: 7 },
    ])).toContainEqual({
      path: 'clips[0].cameraCuts[0].groupId',
      message: 'expected a non-empty shot group id',
    })
  })

  it('clones shot metadata deeply and omits it for legacy cuts', () => {
    const source: AnimationClip[] = [{
      id: 'clip-cuts',
      name: 'Cut clip',
      endFrame: 24,
      loop: false,
      tracks: [],
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
        { frame: 12, cameraId: 'camera-escort' },
      ],
    }]
    const cloned = cloneAnimationClips(source)
    expect(cloned).toEqual(source)
    expect(cloned[0].cameraCuts![0]).not.toBe(source[0].cameraCuts![0])
    expect(cloned[0].cameraCuts![1]).toEqual({ frame: 12, cameraId: 'camera-escort' })
    expect(Object.keys(cloned[0].cameraCuts![1])).toEqual(['frame', 'cameraId'])
  })
})
