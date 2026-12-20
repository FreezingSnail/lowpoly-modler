import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import { sampleClipPose, resolveClipTracks } from '../editor/animationPose'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { gifSampleSchedule, planGifExport } from './gifPlan'
import {
  cameraCutAtFrame,
  resolveShotSourceCamera,
  shotSourceKey,
  validateClipCameraCuts,
} from './shotResolution'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function camera(
  id: string,
  name: string,
  position: { x: number; y: number; z: number },
  overrides: Partial<NamedCameraRecord> = {},
): NamedCameraRecord {
  return {
    id,
    name,
    position,
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    ...overrides,
  }
}

function sequenceFixture(options: {
  readonly cuts?: AnimationClip['cameraCuts']
  readonly endFrame?: number
} = {}): {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly cameras: readonly NamedCameraRecord[]
} {
  const endFrame = options.endFrame ?? 192
  const cameras = [
    camera('camera-wide', 'Wide', { x: -3, y: 2, z: 10 }, { fovDegrees: 40 }),
    camera('camera-escort', 'Escort', { x: 3, y: 1.5, z: 8 }, { fovDegrees: 50 }),
    camera(
      'camera-dock',
      'Dock',
      { x: 0, y: 0.25, z: -6 },
      { fovDegrees: 60, locked: true },
    ),
  ]
  const clip: AnimationClip = {
    id: 'clip-sequence',
    name: 'Sequence',
    endFrame,
    loop: true,
    tracks: [
      {
        nodeId: 'part-subject',
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
          { frame: endFrame, position: { x: 4, y: 0, z: 0 }, rotation: { ...IDENTITY } },
        ],
      },
    ],
    cameraTracks: [
      {
        cameraId: 'camera-escort',
        keys: [
          {
            frame: 48,
            eye: { x: 2, y: 1, z: 8 },
            rotation: { ...IDENTITY },
            focus: 8,
            fovDegrees: 50,
          },
          {
            frame: 144,
            eye: { x: 4, y: 1, z: 8 },
            rotation: { ...IDENTITY },
            focus: 8,
            fovDegrees: 50,
          },
        ],
      },
    ],
    ...(options.cuts === undefined
      ? {}
      : { cameraCuts: options.cuts }),
  }
  const part = createPart({
    id: 'part-subject',
    name: 'Subject',
    mesh: createBoxMesh({ idPrefix: 'subject' }),
    transform: createIdentityTransform(),
  })
  const document = createProject({
    name: 'Sequence test',
    parts: [part],
    cameras: [...cameras],
    clips: [clip],
  })
  return { document, clip, cameras }
}

function sequenceContext(document: ProjectDocument) {
  return {
    document,
    width: 256,
    height: 256,
  }
}

describe('sequence shot source (FL8.19)', () => {
  it('uses the last cut at or before the source frame, including exact cuts and steps across them', () => {
    const { document, clip } = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
        { frame: 144, cameraId: 'camera-dock' },
      ],
    })
    const source = { kind: 'sequence' as const }
    const resolve = (frame: number | undefined) =>
      resolveShotSourceCamera(source, {
        ...sequenceContext(document),
        clip,
        ...(frame === undefined ? {} : { frame }),
      })

    expect(shotSourceKey(source)).toBe('sequence')
    expect(resolve(0)!.cameraId).toBe('camera-wide')
    expect(resolve(47)!.cameraId).toBe('camera-wide')
    // Exact cut frames and the step across each cut switch instantly.
    expect(resolve(48)!.cameraId).toBe('camera-escort')
    expect(resolve(47)!.position).toEqual(resolve(47)!.position)
    const beforeCut = resolve(47)!
    const atCut = resolve(48)!
    const previous = resolve(0)!
    expect(beforeCut.cameraId).toBe(previous.cameraId)
    expect(beforeCut.position).toEqual(previous.position)
    expect(atCut.position.x).toBeCloseTo(2, 10)
    expect(resolve(143)!.cameraId).toBe('camera-escort')
    expect(resolve(143)!.position.x).toBeCloseTo(2 + 2 * (95 / 96), 10)
    expect(resolve(144)!.cameraId).toBe('camera-dock')
    expect(resolve(144)!.position).toEqual({ x: 0, y: 0.25, z: -6 })
    expect(resolve(192)!.cameraId).toBe('camera-dock')
  })

  it('selects by source frame in reverse and repeat schedules and preserves the chosen animated lane', () => {
    const { document, clip } = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
        { frame: 144, cameraId: 'camera-dock' },
      ],
    })
    const source = { kind: 'sequence' as const }
    const resolve = (frame: number) =>
      resolveShotSourceCamera(source, { ...sequenceContext(document), clip, frame })!

    // Every source frame is looked up independently of presentation order.
    const reverse = gifSampleSchedule(clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 192,
      frameStep: 48,
      direction: 'reverse',
    })
    expect(reverse.sourceFrames).toEqual([144, 96, 48, 0])
    expect(reverse.sourceFrames.map((frame) => resolve(frame).cameraId)).toEqual([
      'camera-dock',
      'camera-escort',
      'camera-escort',
      'camera-wide',
    ])
    const bounce = gifSampleSchedule(clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 192,
      frameStep: 48,
      direction: 'bounce',
    })
    expect(bounce.sourceFrames).toEqual([0, 48, 96, 144, 192, 144, 96, 48])
    expect(bounce.sourceFrames.map((frame) => resolve(frame).cameraId)).toEqual([
      'camera-wide',
      'camera-escort',
      'camera-escort',
      'camera-dock',
      'camera-dock',
      'camera-dock',
      'camera-escort',
      'camera-escort',
    ])
    // Repeating forward returns the frame-zero cut's camera again.
    expect(resolve(0).cameraId).toBe('camera-wide')
    expect(resolve(191).cameraId).toBe('camera-dock')
    // The selected camera's clip lane is sampled per source frame.
    expect(resolve(48).position.x).toBeCloseTo(2, 10)
    expect(resolve(96).position.x).toBeCloseTo(3, 10)
    expect(resolve(143).position.x).toBeCloseTo(2 + 2 * (95 / 96), 10)
    // Non-selected cameras' records stay untouched.
    expect(document.cameras?.[1].position).toEqual({ x: 3, y: 1.5, z: 8 })
  })

  it('ignores cuts for explicit camera overrides and does not mutate locked camera records', () => {
    const { document, clip } = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
        { frame: 144, cameraId: 'camera-dock' },
      ],
    })
    const dockBefore = JSON.stringify(document.cameras?.[2])
    const explicit = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'camera-wide' },
      { ...sequenceContext(document), clip, frame: 144 },
    )!
    expect(explicit.cameraId).toBe('camera-wide')
    expect(explicit.position).toEqual({ x: -3, y: 2, z: 10 })
    expect(JSON.stringify(document.cameras?.[2])).toBe(dockBefore)
    expect(document.cameras?.[2].locked).toBe(true)

    // Locked cameras remain valid cut selections and are never edited.
    const sequenceDock = resolveShotSourceCamera(
      { kind: 'sequence' },
      { ...sequenceContext(document), clip, frame: 150 },
    )!
    expect(sequenceDock.cameraId).toBe('camera-dock')
    expect(JSON.stringify(document.cameras?.[2])).toBe(dockBefore)
  })

  it('leaves continuous node motion and clip authoring data unchanged', () => {
    const { document, clip } = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 96, cameraId: 'camera-escort' },
      ],
    })
    const before = JSON.stringify({ document, clip })
    const tracks = resolveClipTracks(document, clip)
    const beforePose = sampleClipPose(tracks, 96).get('part-subject')!
    resolveShotSourceCamera(
      { kind: 'sequence' },
      { ...sequenceContext(document), clip, frame: 96 },
    )
    const afterPose = sampleClipPose(tracks, 96).get('part-subject')!
    expect(afterPose.position.x).toBeCloseTo(2, 12)
    expect(afterPose.position.x).toBe(beforePose.position.x)
    expect(JSON.stringify({ document, clip })).toBe(before)
  })

  it('validates cuts and rejects missing clip/frame/cut data before resolution', () => {
    const { document, clip } = sequenceFixture({ cuts: [] })
    const source = { kind: 'sequence' as const }
    expect(() =>
      resolveShotSourceCamera(source, { ...sequenceContext(document), frame: 0 }),
    ).toThrow(/requires a committed clip/)
    expect(() =>
      resolveShotSourceCamera(source, { ...sequenceContext(document), clip }),
    ).toThrow(/finite source frame/)
    expect(() =>
      resolveShotSourceCamera(source, {
        ...sequenceContext(document),
        clip,
        frame: 0,
      }),
    ).toThrow(/requires camera cuts/)

    const valid = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
      ],
    })
    expect(validateClipCameraCuts(valid.document, valid.clip)).toEqual(
      valid.clip.cameraCuts,
    )
    expect(cameraCutAtFrame(valid.clip, valid.clip.cameraCuts!, 47).cameraId).toBe(
      'camera-wide',
    )
    expect(() => cameraCutAtFrame(valid.clip, valid.clip.cameraCuts!, -1)).toThrow(
      /non-negative/,
    )

    const invalidCases: Array<[AnimationClip['cameraCuts'], RegExp]> = [
      [[{ frame: 4, cameraId: 'camera-wide' }], /start with a cut at frame 0/],
      [
        [
          { frame: 0, cameraId: 'camera-wide' },
          { frame: 0, cameraId: 'camera-escort' },
        ],
        /repeat frame 0/,
      ],
      [
        [
          { frame: 0, cameraId: 'camera-wide' },
          { frame: 48, cameraId: 'camera-escort' },
          { frame: 24, cameraId: 'camera-wide' },
        ],
        /ascending/,
      ],
      [[{ frame: 0, cameraId: 'missing-camera' }], /unknown camera/],
      [[{ frame: 200, cameraId: 'camera-wide' }], /outside clip/],
    ]
    for (const [cuts, pattern] of invalidCases) {
      expect(() =>
        resolveShotSourceCamera(
          source,
          { ...sequenceContext(valid.document), clip: { ...valid.clip, cameraCuts: cuts }, frame: 0 },
        ),
      ).toThrow(pattern)
    }
  })

  it('validates sequence sources in planGifExport before allocation', () => {
    const { document, clip } = sequenceFixture({
      cuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
      ],
    })
    expect(() =>
      planGifExport(
        document,
        clip.id,
        { width: 256, height: 256, source: { kind: 'sequence' } },
        new Set(),
      ),
    ).not.toThrow()

    const noCuts = {
      ...document,
      clips: [{ ...clip, cameraCuts: [] }],
    }
    expect(() =>
      planGifExport(noCuts, clip.id, {
        width: 256,
        height: 256,
        source: { kind: 'sequence' },
      }),
    ).toThrow(/has no camera cuts/)

    const badCuts = {
      ...document,
      clips: [{
        ...clip,
        cameraCuts: [{ frame: 0, cameraId: 'camera-missing' }],
      }],
    }
    expect(() =>
      planGifExport(badCuts, clip.id, {
        width: 256,
        height: 256,
        source: { kind: 'sequence' },
      }),
    ).toThrow(/unknown camera/)
    // Explicit camera sources still ignore the cut selection.
    expect(() =>
      planGifExport(document, clip.id, {
        width: 256,
        height: 256,
        source: { kind: 'camera', cameraId: 'camera-wide' },
      }),
    ).not.toThrow()
  })
})
