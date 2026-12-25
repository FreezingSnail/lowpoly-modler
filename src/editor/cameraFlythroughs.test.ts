import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Vec3,
} from './document'
import type { CameraPoseKey } from './animationTypes'
import {
  applyCameraBezierFlythrough,
  applyCameraBezierFlythroughEdit,
  applyCameraFollowPreset,
  applyCameraFollowPresetEdit,
  applyCameraSplineFlythrough,
  applyCameraSplineFlythroughEdit,
  planCameraBezierFlythrough,
  planCameraFollowPreset,
  planCameraSplineFlythrough,
  sampleCameraFlythroughPath,
  MAX_CAMERA_FLYTHROUGH_CONTROL_POINTS,
  MAX_CAMERA_FLYTHROUGH_KEYS,
  type CameraBezierFlythroughRequest,
  type CameraFollowPresetRequest,
  type CameraSplineFlythroughRequest,
} from './cameraFlythroughs'
import {
  bezierRouteArcLength,
  createBezierPathRecord,
  linearBezierDistanceCurve,
} from './bezierRoutes'
import {
  resolveCameraTracks,
  sampleCameraTrack,
} from './animationPose'
import {
  moveCameraKeyEdit,
  setCameraKey,
} from './animationEdits'
import { EditorSession } from './session'
import {
  parseProjectManifest,
  serializeProjectManifest,
} from '../storage/projectManifest'

function cameraDocument(options: {
  locked?: boolean
  withSub?: boolean
  fps?: 24 | 30 | 48 | 60
} = {}): ProjectDocument {
  const sub = createGroup({
    id: 'group-sub',
    name: 'Submarine',
    transform: createIdentityTransform(),
  })
  return createProject({
    groups: options.withSub === true ? [sub] : [],
    parts: [
      createPart({
        id: 'part-arch',
        name: 'Cave arch',
        transform: {
          ...createIdentityTransform(),
          position: { x: 0, y: 2, z: 0 },
        },
      }),
    ],
    cameras: [
      {
        id: 'camera-hero',
        name: 'Hero',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
        shift: { x: 0.1, y: -0.05 },
        ...(options.locked === true ? { locked: true } : {}),
      },
      {
        id: 'camera-ortho',
        name: 'Plan view',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'orthographic',
        orthoHeight: 6,
      },
    ],
    clips: [
      {
        id: 'clip-camera',
        name: 'Camera clip',
        endFrame: 192,
        ...(options.fps === undefined ? {} : { fps: options.fps }),
        loop: false,
        tracks: [],
      },
    ],
  })
}

function cameraKeys(
  document: ProjectDocument,
  cameraId = 'camera-hero',
): CameraPoseKey[] {
  return (
    document.clips[0].cameraTracks?.find(
      (track) => track.cameraId === cameraId,
    )?.keys ?? []
  )
}

function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function dotQ(
  a: { x: number; y: number; z: number; w: number },
  b: { x: number; y: number; z: number; w: number },
): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

const OPEN_PATH: Vec3[] = [
  { x: 0, y: 0, z: 0 },
  { x: 4, y: 2, z: 0 },
  { x: 8, y: 2, z: 2 },
  { x: 12, y: 0, z: 0 },
]

function flythroughRequest(
  points: readonly Vec3[],
  overrides: Partial<CameraSplineFlythroughRequest> = {},
): CameraSplineFlythroughRequest {
  return {
    points,
    startFrame: 0,
    endFrame: 48,
    maxFrameStep: 12,
    ...overrides,
  }
}

describe('camera spline flythrough planner (FL8.13)', () => {
  it('rejects repeated control points, non-finite points, bad counts and closed duplicates', () => {
    const document = cameraDocument()
    const repeated = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
    ]
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(repeated),
      ),
    ).toThrow(/repeats control point 1 after point 0/)
    const closedRepeat = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 0, z: 0 },
    ]
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(closedRepeat, { closed: true }),
      ),
    ).toThrow(/closed paths must not repeat the first point/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest([
          { x: 0, y: 0, z: 0 },
          { x: Number.NaN, y: 0, z: 0 },
        ]),
      ),
    ).toThrow(/finite x, y, z/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest([{ x: 0, y: 0, z: 0 }]),
      ),
    ).toThrow(/at least 2 control points/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(
          [
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
          ],
          { closed: true },
        ),
      ),
    ).toThrow(/at least 3 control points/)
    const tooMany = Array.from(
      { length: MAX_CAMERA_FLYTHROUGH_CONTROL_POINTS + 1 },
      (_, index) => ({ x: index, y: 0, z: 0 }),
    )
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(tooMany),
      ),
    ).toThrow(/at most 32 control points/)
  })

  it('preserves open endpoints exactly and bakes deterministic ordinary keys', () => {
    const document = cameraDocument()
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, { maxFrameStep: 12 }),
    )
    expect(plan.range).toEqual({ startFrame: 0, endFrame: 48 })
    expect(plan.keys.length).toBeGreaterThanOrEqual(2)
    expect(plan.keys[0].frame).toBe(0)
    expect(plan.keys[plan.keys.length - 1].frame).toBe(48)
    expect(plan.keys[0].eye).toEqual(OPEN_PATH[0])
    expect(plan.keys[plan.keys.length - 1].eye).toEqual(
      OPEN_PATH[OPEN_PATH.length - 1],
    )
    expect(plan.closure.closed).toBe(false)
    expect(plan.keys.every((key) => key.fovDegrees === 50)).toBe(true)
    expect(plan.keys.every((key) => key.shift?.x === 0.1)).toBe(true)
    expect(plan.keys.every((key) => key.focus > 0)).toBe(true)
    const preview = sampleCameraFlythroughPath(OPEN_PATH, false, 32)
    expect(preview.path[0]).toEqual(OPEN_PATH[0])
    expect(preview.path[preview.path.length - 1]).toEqual(
      OPEN_PATH[OPEN_PATH.length - 1],
    )
    expect(preview.arcLength).toBeGreaterThan(12)
    expect(plan.arcLength).toBeCloseTo(preview.arcLength, 9)
    // Deterministic bake: repeat plan and JSON must match exactly.
    const again = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, { maxFrameStep: 12 }),
    )
    expect(again).toEqual(plan)
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan))
    const applied = applyCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, { maxFrameStep: 12 }),
    )
    expect(cameraKeys(applied)).toEqual(plan.keys)
    expect(validateProjectDocument(applied)).toEqual([])
    expect(document.clips[0]).not.toHaveProperty('cameraTracks')
  })

  it('closes a loop with exact endpoints and matching closed tangents', () => {
    const loop: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 4, y: 0, z: 0 },
      { x: 4, y: 0, z: 4 },
      { x: 0, y: 0, z: 4 },
    ]
    const document = cameraDocument()
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(loop, {
        closed: true,
        endFrame: 96,
        maxFrameStep: 8,
      }),
    )
    expect(plan.closed).toBe(true)
    expect(plan.closure.closed).toBe(true)
    expect(plan.keys[0].eye).toEqual(plan.keys[plan.keys.length - 1].eye)
    expect(dotQ(plan.keys[0].rotation, plan.keys[plan.keys.length - 1].rotation)).toBeCloseTo(1, 12)
    expect(plan.keys[0].focus).toBe(plan.keys[plan.keys.length - 1].focus)
    // Closed preview repeats its start point at the end; short steps around
    // the seam keep a single consistent tangent direction.
    const preview = sampleCameraFlythroughPath(loop, true, 64)
    expect(preview.path[0]).toEqual(loop[0])
    expect(preview.path[preview.path.length - 1]).toEqual(loop[0])
    const beforeSeam = preview.path[preview.path.length - 2]
    const nearStart = preview.path[1]
    const seamIncoming = {
      x: preview.path[0].x - beforeSeam.x,
      y: preview.path[0].y - beforeSeam.y,
      z: preview.path[0].z - beforeSeam.z,
    }
    const seamOutgoing = {
      x: nearStart.x - preview.path[0].x,
      y: nearStart.y - preview.path[0].y,
      z: nearStart.z - preview.path[0].z,
    }
    const cos =
      (seamIncoming.x * seamOutgoing.x
        + seamIncoming.y * seamOutgoing.y
        + seamIncoming.z * seamOutgoing.z)
      / (Math.hypot(seamIncoming.x, seamIncoming.y, seamIncoming.z)
        * Math.hypot(seamOutgoing.x, seamOutgoing.y, seamOutgoing.z))
    expect(cos).toBeGreaterThan(0.9)
    // Closed interior points keep smooth directions too (no cusp at seam keys).
    const keys = plan.keys
    const startOut = {
      x: keys[1].eye.x - keys[0].eye.x,
      y: keys[1].eye.y - keys[0].eye.y,
      z: keys[1].eye.z - keys[0].eye.z,
    }
    const endIn = {
      x: keys[keys.length - 1].eye.x - keys[keys.length - 2].eye.x,
      y: keys[keys.length - 1].eye.y - keys[keys.length - 2].eye.y,
      z: keys[keys.length - 1].eye.z - keys[keys.length - 2].eye.z,
    }
    const forwardCos =
      (startOut.x * endIn.x + startOut.y * endIn.y + startOut.z * endIn.z)
      / (Math.hypot(startOut.x, startOut.y, startOut.z)
        * Math.hypot(endIn.x, endIn.y, endIn.z))
    expect(forwardCos).toBeGreaterThan(0.5)
  })

  it('samples uneven control spacing by approximate arc length', () => {
    const uneven: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0.2, y: 0, z: 0 },
      { x: 20, y: 0, z: 0 },
      { x: 20.2, y: 0, z: 0 },
    ]
    const document = cameraDocument()
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(uneven, {
        startFrame: 0,
        endFrame: 120,
        maxFrameStep: 10,
      }),
    )
    expect(plan.keys.length).toBe(13)
    const gaps: number[] = []
    for (let index = 1; index < plan.keys.length; index += 1) {
      gaps.push(dist(plan.keys[index - 1].eye, plan.keys[index].eye))
    }
    const average = gaps.reduce((sum, value) => sum + value, 0) / gaps.length
    for (const gap of gaps) {
      expect(gap).toBeGreaterThan(average * 0.65)
      expect(gap).toBeLessThan(average * 1.35)
    }
    // The midpoint arc sample sits near the geometric middle, not the parameter middle.
    const mid = plan.keys[Math.floor(plan.keys.length / 2)].eye
    expect(mid.x).toBeGreaterThan(6)
    expect(mid.x).toBeLessThan(14)
  })

  it('handles tight turns with bounded short arcs and rejects excessive key demand', () => {
    const hairpin: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 3, y: 0, z: 0 },
      { x: 3.4, y: 0, z: 0.5 },
      { x: 3, y: 0, z: 1 },
      { x: 0, y: 0, z: 1 },
    ]
    const document = cameraDocument()
    const tight = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(hairpin, {
        startFrame: 0,
        endFrame: 48,
        maxFrameStep: 4,
        maxRotationStepDegrees: 45,
      }),
    )
    expect(tight.keys.length).toBeGreaterThan(13)
    expect(tight.closure.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-6)
    expect(tight.keys.every((key) =>
      [key.eye.x, key.eye.y, key.eye.z, key.focus].every(Number.isFinite),
    )).toBe(true)

    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, {
          startFrame: 0,
          endFrame: 192,
          maxFrameStep: 1,
        }),
      ),
    ).toThrow(
      new RegExp(`would generate 193 keys \\(max ${MAX_CAMERA_FLYTHROUGH_KEYS}\\)`),
    )
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, { startFrame: 10, endFrame: 10 }),
      ),
    ).toThrow(/too few frames/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, { startFrame: 0, endFrame: 300 }),
      ),
    ).toThrow(/outside clip/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, { maxFrameStep: 0 }),
      ),
    ).toThrow(/maxFrameStep/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, { maxRotationStepDegrees: 200 }),
      ),
    ).toThrow(/maxRotationStepDegrees/)
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, {
          startFrame: 0,
          endFrame: 4,
          maxRotationStepDegrees: 1,
        }),
      ),
    ).toThrow(/cannot sample/)
  })

  it('stabilizes up for near-vertical motion and supports fixed aim targets', () => {
    const vertical: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 4, z: 0 },
      { x: 0.01, y: 8, z: 0 },
      { x: 0, y: 12, z: 0 },
    ]
    const document = cameraDocument()
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(vertical, {
        startFrame: 0,
        endFrame: 48,
        maxFrameStep: 6,
        maxRotationStepDegrees: 80,
      }),
    )
    expect(plan.keys.length).toBeGreaterThan(2)
    for (const key of plan.keys) {
      expect(
        [key.eye.x, key.eye.y, key.eye.z, key.rotation.x, key.rotation.y, key.rotation.z, key.rotation.w, key.focus]
          .every(Number.isFinite),
      ).toBe(true)
      expect(
        Math.hypot(
          key.rotation.x,
          key.rotation.y,
          key.rotation.z,
          key.rotation.w,
        ),
      ).toBeCloseTo(1, 12)
    }
    const aimed = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, {
        target: { x: 4, y: 0, z: 4 },
      }),
    )
    expect(aimed.lookMode).toBe('target')
    expect(aimed.target).toEqual({ x: 4, y: 0, z: 4 })
    expect(aimed.keys[0].focus).toBeCloseTo(
      dist(OPEN_PATH[0], { x: 4, y: 0, z: 4 }),
      9,
    )
    expect(() =>
      planCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH, { target: OPEN_PATH[0] }),
      ),
    ).toThrow(/aim direction is zero/)
  })

  it('rejects locked cameras and preserves orthographic lens fields', () => {
    const locked = cameraDocument({ locked: true })
    expect(() =>
      planCameraSplineFlythrough(
        locked,
        'clip-camera',
        'camera-hero',
        flythroughRequest(OPEN_PATH),
      ),
    ).toThrow(/locked/i)
    const document = cameraDocument()
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-ortho',
      flythroughRequest(OPEN_PATH),
    )
    expect(plan.keys.every((key) => key.orthoHeight === 6)).toBe(true)
    expect(plan.keys.every((key) => key.fovDegrees === undefined)).toBe(true)
  })

  it('previews conflicts, cancels unconfirmed replacement and preserves outside keys', () => {
    let document = cameraDocument()
    const base = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, { startFrame: 0, endFrame: 8 }),
    ).keys[0]
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...base,
      frame: 12,
    })
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...base,
      frame: 24,
    })
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...base,
      frame: 180,
    })
    const outside = cameraKeys(document).find((key) => key.frame === 12)!
    const request = flythroughRequest(OPEN_PATH, {
      startFrame: 24,
      endFrame: 144,
      maxFrameStep: 12,
    })
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      request,
    )
    expect(plan.replacement.conflicts).toEqual([24])
    expect(plan.replacement.preservedFrames).toEqual([12, 180])
    expect(plan.replacement.requiresConfirmation).toBe(true)
    expect(() =>
      applyCameraSplineFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        request,
      ),
    ).toThrow(/confirm replacement/)
    expect(cameraKeys(document).map((key) => key.frame)).toEqual([12, 24, 180])
    const after = applyCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      request,
      { confirmReplace: true },
    )
    expect(after).not.toBe(document)
    expect(cameraKeys(after).map((key) => key.frame)).toEqual([
      12,
      ...plan.keyFrames,
      180,
    ])
    expect(cameraKeys(after).find((key) => key.frame === 12)).toBe(outside)
    expect(validateProjectDocument(after)).toEqual([])
  })

  it('commits one undo step and survives editing an intermediate key', () => {
    let document = cameraDocument()
    const request = flythroughRequest(OPEN_PATH, {
      startFrame: 24,
      endFrame: 144,
      maxFrameStep: 12,
    })
    const session = new EditorSession(document)
    expect(
      session.apply(
        applyCameraSplineFlythroughEdit('clip-camera', 'camera-hero', request),
      ),
    ).toBe(true)
    const plan = planCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      request,
    )
    const beforeEdit = session.document
    const intermediate = plan.keyFrames[2]
    expect(
      session.apply(
        moveCameraKeyEdit(
          'clip-camera',
          'camera-hero',
          intermediate,
          intermediate + 1,
        ),
      ),
    ).toBe(true)
    expect(
      cameraKeys(session.document).some((key) => key.frame === intermediate),
    ).toBe(false)
    expect(session.undo()).toBe(true)
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual(
      plan.keyFrames,
    )
    expect(session.undo()).toBe(true)
    expect(cameraKeys(session.document)).toEqual([])
    expect(session.document).toBe(document)
    void beforeEdit
    void request
  })

  it('round-trips the generated camera keys through save/load validation', () => {
    const document = cameraDocument()
    const applied = applyCameraSplineFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      flythroughRequest(OPEN_PATH, { maxFrameStep: 12 }),
    )
    const manifest = serializeProjectManifest(applied)
    const cloned = JSON.parse(JSON.stringify(manifest))
    const parsed = parseProjectManifest(cloned, () => new Uint8Array(4))
    expect(cameraKeys(parsed)).toEqual(cameraKeys(applied))
    expect(validateProjectDocument(parsed)).toEqual([])
    // Sampled evaluation matches the baseline document exactly.
    const baselineTrack = resolveCameraTracks(applied, applied.clips[0])[0]
    const parsedTrack = resolveCameraTracks(parsed, parsed.clips[0])[0]
    for (const frame of [0, 12, 24, 36, 48]) {
      const expected = sampleCameraTrack(baselineTrack, 'camera-hero', frame)
      const actual = sampleCameraTrack(parsedTrack, 'camera-hero', frame)
      expect(actual.eye).toEqual(expected.eye)
      expect(actual.rotation).toEqual(expected.rotation)
      expect(actual.focus).toBe(expected.focus)
      expect(actual.fovDegrees).toBe(expected.fovDegrees)
    }
  })
})

const followRequest: CameraFollowPresetRequest = {
  startFrame: 0,
  endFrame: 48,
  attachment: {
    nodeId: 'group-sub',
    space: 'local',
    offset: { x: 0, y: 2, z: 8 },
  },
  maxFrameStep: 12,
}

describe('camera follow preset planner (FL8.13)', () => {
  it('follows a moving target through ride and aim bindings deterministically', () => {
    const base = cameraDocument({ withSub: true })
    const sub = base.groups.find((group) => group.id === 'group-sub')!
    const clip = base.clips[0]
    const document: ProjectDocument = {
      ...base,
      clips: [
        {
          ...clip,
          tracks: [
            {
              nodeId: 'group-sub',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
                {
                  frame: 48,
                  position: { x: 24, y: 3, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    }
    void sub
    const plan = planCameraFollowPreset(
      document,
      'clip-camera',
      'camera-hero',
      followRequest,
    )
    expect(plan.kind).toBe('follow')
    expect(plan.keyFrames).toEqual([0, 12, 24, 36, 48])
    expect(plan.attachmentNodeId).toBe('group-sub')
    expect(plan.aimNodeId).toBe('group-sub')
    // At frame 0 the sub is at origin: eye = local offset, aim at sub origin.
    expect(plan.keys[0].eye).toEqual({ x: 0, y: 2, z: 8 })
    expect(plan.target).toEqual({ x: 0, y: 0, z: 0 })
    expect(plan.distance).toBeCloseTo(Math.hypot(2, 8), 9)
    // At frame 48 the sub has translated to (24,3,0): eye tracks it exactly.
    expect(plan.keys[4].eye).toEqual({ x: 24, y: 5, z: 8 })
    for (const key of plan.keys) {
      const t = key.frame / 48
      expect(key.eye.x).toBeCloseTo(0 + 24 * t, 9)
      expect(key.eye.y).toBeCloseTo(2 + 3 * t, 9)
      expect(key.eye.z).toBeCloseTo(8, 9)
      // Aim at sub origin (eye - local offset) along the key focus vector.
      expect(key.focus).toBeCloseTo(Math.hypot(2, 8), 9)
      expect(key.fovDegrees).toBe(50)
      expect(key.shift?.x).toBe(0.1)
    }
    // Deterministic JSON and no binding added for follow plan sampling.
    const again = planCameraFollowPreset(
      document,
      'clip-camera',
      'camera-hero',
      followRequest,
    )
    expect(again).toEqual(plan)
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan))
    const applied = applyCameraFollowPreset(
      document,
      'clip-camera',
      'camera-hero',
      followRequest,
    )
    expect(cameraKeys(applied)).toEqual(plan.keys)
    expect(
      applied.cameras?.find((camera) => camera.id === 'camera-hero')?.binding,
    ).toBeUndefined()
    expect(validateProjectDocument(applied)).toEqual([])
  })

  it('derives omitted ride/aim offsets from the current world pose and supports local rotation', () => {
    const base = cameraDocument({ withSub: true })
    const document: ProjectDocument = {
      ...base,
      groups: base.groups.map((group) =>
        group.id === 'group-sub'
          ? { ...group, position: { x: 5, y: 0, z: 0 } }
          : group,
      ),
    }
    // Camera at (0,2,10) looking at (0,0,0). Ride offset derived in world space
    // and aim offset derived toward the current target preserves the pose at
    // frame 0 with the sub at (5,0,0).
    const derived = planCameraFollowPreset(
      document,
      'clip-camera',
      'camera-hero',
      {
        startFrame: 0,
        endFrame: 48,
        attachment: { nodeId: 'group-sub', space: 'world' },
        aim: { nodeId: 'group-sub', space: 'world' },
        maxFrameStep: 24,
      },
    )
    expect(derived.keys[0].eye.x).toBeCloseTo(0, 9)
    expect(derived.keys[0].eye.y).toBeCloseTo(2, 9)
    expect(derived.keys[0].eye.z).toBeCloseTo(10, 9)
    expect(derived.attachmentOffset).toEqual({ x: -5, y: 2, z: 10 })
    expect(derived.aimOffset.x).toBeCloseTo(-5, 9)
    expect(derived.aimOffset.y).toBeCloseTo(0, 9)
    expect(derived.aimOffset.z).toBeCloseTo(0, 9)

    // Local ride offset rotates with the moving sub around its origin.
    const rotating: ProjectDocument = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'group-sub'
          ? { ...group, position: { x: 0, y: 0, z: 0 } }
          : group,
      ),
      clips: [
        {
          ...base.clips[0],
          tracks: [
            {
              nodeId: 'group-sub',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
                {
                  frame: 48,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: {
                    x: 0,
                    y: Math.SQRT1_2,
                    z: 0,
                    w: Math.SQRT1_2,
                  },
                },
              ],
            },
          ],
        },
      ],
    }
    const plan = planCameraFollowPreset(
      rotating,
      'clip-camera',
      'camera-hero',
      followRequest,
    )
    // 90 degrees around +Y maps local (0,2,8) to (8,2,0) at frame 48.
    expect(plan.keys[4].eye.x).toBeCloseTo(8, 9)
    expect(plan.keys[4].eye.y).toBeCloseTo(2, 9)
    expect(plan.keys[4].eye.z).toBeCloseTo(0, 9)
  })

  it('rejects bound cameras, locked cameras, unknown nodes and bad options', () => {
    const document = cameraDocument({ withSub: true })
    const locked = cameraDocument({ locked: true, withSub: true })
    expect(() =>
      planCameraFollowPreset(
        locked,
        'clip-camera',
        'camera-hero',
        followRequest,
      ),
    ).toThrow(/locked/i)
    expect(() =>
      planCameraFollowPreset(document, 'clip-camera', 'camera-hero', {
        ...followRequest,
        attachment: { nodeId: 'missing-node' },
      }),
    ).toThrow(/unknown node "missing-node"/)
    expect(() =>
      planCameraFollowPreset(document, 'clip-camera', 'camera-hero', {
        ...followRequest,
        aim: { nodeId: 'missing-aim' },
      }),
    ).toThrow(/unknown node "missing-aim"/)
    expect(() =>
      planCameraFollowPreset(document, 'clip-camera', 'camera-hero', {
        ...followRequest,
        startFrame: 10,
        endFrame: 10,
      }),
    ).toThrow(/too few frames/)
    expect(() =>
      planCameraFollowPreset(document, 'clip-camera', 'camera-hero', {
        ...followRequest,
        rollDegrees: Number.NaN,
      }),
    ).toThrow(/rollDegrees/)
    expect(() =>
      planCameraFollowPreset(document, 'clip-camera', 'camera-hero', {
        ...followRequest,
        endFrame: 192,
        maxFrameStep: 1,
      }),
    ).toThrow(/would generate 193 keys/)
    const bound: ProjectDocument = {
      ...document,
      cameras: (document.cameras ?? []).map((camera) =>
        camera.id === 'camera-hero'
          ? {
              ...camera,
              binding: {
                attachment: {
                  nodeId: 'group-sub',
                  offset: { x: 0, y: 0, z: 0 },
                  space: 'local' as const,
                },
              },
            }
          : camera,
      ),
    }
    expect(() =>
      planCameraFollowPreset(bound, 'clip-camera', 'camera-hero', followRequest),
    ).toThrow(/already has a ride\/aim binding/)
  })

  it('reuses conflict preview, preserves outside keys and commits one undo step', () => {
    const base = cameraDocument({ withSub: true })
    const document = setCameraKey(base, 'clip-camera', 'camera-hero', {
      frame: 0,
      eye: { x: 9, y: 9, z: 9 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      focus: 10,
      fovDegrees: 50,
    })
    const request: CameraFollowPresetRequest = {
      ...followRequest,
      startFrame: 24,
      endFrame: 96,
      maxFrameStep: 24,
    }
    const plan = planCameraFollowPreset(
      document,
      'clip-camera',
      'camera-hero',
      request,
    )
    expect(plan.replacement.preservedFrames).toEqual([0])
    expect(plan.replacement.conflicts).toEqual([])
    const withConflict = setCameraKey(
      document,
      'clip-camera',
      'camera-hero',
      { ...plan.keys[0], frame: 48 },
    )
    expect(
      planCameraFollowPreset(
        withConflict,
        'clip-camera',
        'camera-hero',
        request,
      ).replacement.conflicts,
    ).toEqual([48])
    expect(() =>
      applyCameraFollowPreset(
        withConflict,
        'clip-camera',
        'camera-hero',
        request,
      ),
    ).toThrow(/confirm replacement/)
    const session = new EditorSession(document)
    expect(
      session.apply(
        applyCameraFollowPresetEdit('clip-camera', 'camera-hero', request),
      ),
    ).toBe(true)
    const expectedFrames = [0, ...plan.keyFrames]
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual(
      expectedFrames,
    )
    expect(session.undo()).toBe(true)
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual([0])
    expect(session.document).toBe(document)
  })
})

const BEZIER_LOOP_POINTS: Vec3[] = [
  { x: 0, y: 0, z: 0 },
  { x: 4, y: 1, z: 0 },
  { x: 4, y: 0, z: 4 },
  { x: 0, y: 1, z: 4 },
]

describe('camera bezier flythrough planner (M08 adapter)', () => {
  function bezierFlythroughRequest(
    overrides: Partial<CameraBezierFlythroughRequest> = {},
  ): CameraBezierFlythroughRequest {
    const route = createBezierPathRecord({
      id: 'route-fly',
      name: 'Fly route',
      points: OPEN_PATH,
    })
    return {
      route,
      distanceCurve: linearBezierDistanceCurve(bezierRouteArcLength(route), 2),
      startFrame: 0,
      endFrame: 48,
      maxFrameStep: 12,
      toleranceMeters: 0.05,
      ...overrides,
    }
  }

  it('bakes a Bezier route to deterministic keys with exact endpoints', () => {
    const document = cameraDocument()
    const plan = planCameraBezierFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      bezierFlythroughRequest(),
    )
    expect(plan.kind).toBe('bezier-flythrough')
    expect(plan.routeId).toBe('route-fly')
    expect(plan.keys[0].eye).toEqual(OPEN_PATH[0])
    expect(plan.keys[plan.keys.length - 1].eye).toEqual(
      OPEN_PATH[OPEN_PATH.length - 1],
    )
    expect(plan.arcLength).toBeCloseTo(
      bezierRouteArcLength(
        createBezierPathRecord({ id: 'route-fly', name: 'Fly route', points: OPEN_PATH }),
      ),
      9,
    )
    expect(plan.maxDeviationMeters).toBeLessThanOrEqual(0.05 + 1e-12)
    expect(plan.durationSeconds).toBe(2)
    expect(plan.fps).toBe(24)
    expect(plan.keys.every((key) => key.fovDegrees === 50)).toBe(true)
    const again = planCameraBezierFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      bezierFlythroughRequest(),
    )
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan))
    const applied = applyCameraBezierFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      bezierFlythroughRequest(),
    )
    expect(cameraKeys(applied)).toEqual(plan.keys)
    expect(validateProjectDocument(applied)).toEqual([])
  })

  it('uses the authored clip rate for duration (120 frames at 60 fps = 2 s)', () => {
    const base = cameraDocument()
    const document: ProjectDocument = {
      ...base,
      clips: [{ ...base.clips[0], endFrame: 240, fps: 60 }],
    }
    const route = createBezierPathRecord({
      id: 'route-60',
      name: 'Sixty',
      points: OPEN_PATH,
    })
    const plan = planCameraBezierFlythrough(document, 'clip-camera', 'camera-hero', {
      route,
      distanceCurve: linearBezierDistanceCurve(bezierRouteArcLength(route), 2),
      startFrame: 0,
      endFrame: 120,
      maxFrameStep: 24,
      toleranceMeters: 0.1,
    })
    expect(plan.fps).toBe(60)
    expect(plan.durationSeconds).toBe(2)
    expect(plan.durationFrames).toBe(120)
  })

  it('closes a full-loop traversal and commits one undo step', () => {
    const route = createBezierPathRecord({
      id: 'route-loop',
      name: 'Loop',
      closed: true,
      points: BEZIER_LOOP_POINTS,
    })
    const document = cameraDocument()
    const request: CameraBezierFlythroughRequest = {
      route,
      distanceCurve: linearBezierDistanceCurve(bezierRouteArcLength(route), 4),
      startFrame: 0,
      endFrame: 96,
      maxFrameStep: 12,
      toleranceMeters: 0.05,
    }
    const plan = planCameraBezierFlythrough(document, 'clip-camera', 'camera-hero', request)
    expect(plan.closed).toBe(true)
    expect(plan.closure.closed).toBe(true)
    expect(plan.keys[0].eye).toEqual(plan.keys[plan.keys.length - 1].eye)
    const session = new EditorSession(document)
    expect(
      session.apply(
        applyCameraBezierFlythroughEdit('clip-camera', 'camera-hero', request),
      ),
    ).toBe(true)
    // Frames and eyes are exact; session storage may renormalize quaternions
    // by <1ulp, so rotations are compared by dot product.
    const appliedKeys = cameraKeys(session.document)
    expect(appliedKeys.map((key) => key.frame)).toEqual(plan.keyFrames)
    expect(appliedKeys.map((key) => key.eye)).toEqual(plan.keys.map((key) => key.eye))
    for (let index = 0; index < appliedKeys.length; index += 1) {
      expect(dotQ(appliedKeys[index].rotation, plan.keys[index].rotation)).toBeGreaterThan(0.999999)
    }
    expect(session.undo()).toBe(true)
    expect(cameraKeys(session.document)).toEqual([])
    expect(session.document).toBe(document)
  })

  it('previews conflicts, refuses over-budget bakes and rejects locked cameras', () => {
    const document = cameraDocument()
    const plan = planCameraBezierFlythrough(
      document,
      'clip-camera',
      'camera-hero',
      bezierFlythroughRequest({ startFrame: 24, endFrame: 96 }),
    )
    const withConflict = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...plan.keys[0],
      frame: 48,
    })
    expect(
      planCameraBezierFlythrough(
        withConflict,
        'clip-camera',
        'camera-hero',
        bezierFlythroughRequest({ startFrame: 24, endFrame: 96 }),
      ).replacement.conflicts,
    ).toEqual([48])
    expect(() =>
      applyCameraBezierFlythrough(
        withConflict,
        'clip-camera',
        'camera-hero',
        bezierFlythroughRequest({ startFrame: 24, endFrame: 96 }),
      ),
    ).toThrow(/confirm replacement/)
    expect(() =>
      planCameraBezierFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        bezierFlythroughRequest({
          toleranceMeters: 0.0001,
          maxRotationStepDegrees: 2,
          maxKeys: 4,
        }),
      ),
    ).toThrow(/budget/)
    expect(() =>
      planCameraBezierFlythrough(
        document,
        'clip-camera',
        'camera-hero',
        bezierFlythroughRequest({ maxKeys: MAX_CAMERA_FLYTHROUGH_KEYS + 1 }),
      ),
    ).toThrow(/at most 64/)
    const locked = cameraDocument({ locked: true })
    expect(() =>
      planCameraBezierFlythrough(locked, 'clip-camera', 'camera-hero', bezierFlythroughRequest()),
    ).toThrow(/locked/i)
  })
})

describe('1.12 authored-fps duration in flythrough and follow planners', () => {
  it('derives durationSeconds from the clip authored rate', () => {
    const points = [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 4, y: 2, z: 0 },
    ]
    expect(planCameraSplineFlythrough(cameraDocument(), 'clip-camera', 'camera-hero', flythroughRequest(points)).durationSeconds).toBe(2)
    expect(planCameraSplineFlythrough(cameraDocument({ fps: 60 }), 'clip-camera', 'camera-hero', flythroughRequest(points)).durationSeconds).toBeCloseTo(0.8, 12)

    const followBase = cameraDocument({ withSub: true, fps: 30 })
    expect(planCameraFollowPreset(followBase, 'clip-camera', 'camera-hero', followRequest).durationSeconds).toBeCloseTo(1.6, 12)
    expect(planCameraFollowPreset(cameraDocument({ withSub: true }), 'clip-camera', 'camera-hero', followRequest).durationSeconds).toBe(2)
  })
})
