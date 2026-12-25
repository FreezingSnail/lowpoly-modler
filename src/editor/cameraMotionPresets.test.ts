import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Vec3,
} from './document'
import type { CameraPoseKey } from './animationTypes'
import {
  applyCameraMotionPreset,
  applyCameraMotionPresetEdit,
  cameraMotionPresetLabel,
  defaultCameraMotionAxis,
  planCameraMotionPreset,
  type CameraMotionPresetRequest,
} from './cameraMotionPresets'
import {
  resolveCameraTracks,
  sampleCameraTrack,
} from './animationPose'
import {
  moveCameraKeyEdit,
  replaceCameraKeysInRange,
  setCameraKey,
} from './animationEdits'
import { EditorSession } from './session'

function cameraDocument(options: { locked?: boolean; fps?: 24 | 30 | 48 | 60 } = {}): ProjectDocument {
  return createProject({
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
        loop: true,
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

function angleAroundY(eye: Vec3, pivot: Vec3): number {
  return Math.atan2(eye.x - pivot.x, eye.z - pivot.z)
}

function angleDegreesDelta(left: number, right: number): number {
  let delta = right - left
  while (delta > Math.PI) delta -= 2 * Math.PI
  while (delta < -Math.PI) delta += 2 * Math.PI
  return Math.abs((delta * 180) / Math.PI)
}

function rotationDot(
  left: { x: number; y: number; z: number; w: number },
  right: { x: number; y: number; z: number; w: number },
): number {
  return (
    Math.abs(
      left.x * right.x
      + left.y * right.y
      + left.z * right.z
      + left.w * right.w,
    )
  )
}

const baseRequest: CameraMotionPresetRequest = {
  kind: 'orbit',
  startFrame: 0,
  endFrame: 192,
  amplitude: 10,
  pivot: { x: 0, y: 0, z: 0 },
  loop: true,
  sweepDegrees: 360,
}

describe('camera motion preset generators (FL8.12)', () => {
  it('generates ordinary editable perspective keys for dolly, truck and crane', () => {
    const document = cameraDocument()
    const dolly = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
      kind: 'dolly',
      startFrame: 0,
      endFrame: 24,
      amplitude: 2,
    })
    expect(dolly.keyFrames).toEqual([0, 24])
    expect(dolly.keys).toHaveLength(2)
    // Base eye (0,2,10) looks toward origin: dolly advances 2 m along view.
    const viewLength = Math.hypot(0, 2, 10)
    expect(dolly.keys[0].eye).toEqual({ x: 0, y: 2, z: 10 })
    expect(dolly.keys[1].eye.x).toBeCloseTo(0, 12)
    expect(dolly.keys[1].eye.y).toBeCloseTo(2 - (2 * 2) / viewLength, 12)
    expect(dolly.keys[1].eye.z).toBeCloseTo(10 - (2 * 10) / viewLength, 12)
    expect(dolly.keys[1].rotation).toEqual(dolly.keys[0].rotation)
    expect(dolly.keys[1].focus).toBeCloseTo(dolly.keys[0].focus, 12)
    expect(dolly.keys.every((key) => key.fovDegrees === 50)).toBe(true)
    expect(dolly.keys.every((key) => key.shift?.x === 0.1)).toBe(true)
    expect(dolly.replacement.requiresConfirmation).toBe(false)
    expect(dolly.closure.closed).toBe(false)

    const truck = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
      kind: 'truck',
      startFrame: 0,
      endFrame: 24,
      amplitude: 1.5,
    })
    // Looking down -Z from +Z, camera right is +X.
    expect(truck.keys[1].eye).toEqual({ x: 1.5, y: 2, z: 10 })
    expect(truck.axis).toBe('right')
    expect(defaultCameraMotionAxis('dolly')).toBe('forward')
    expect(defaultCameraMotionAxis('crane')).toBe('y')

    const crane = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
      kind: 'crane',
      startFrame: 0,
      endFrame: 24,
      amplitude: 3,
      axis: 'z',
      easing: 'eased',
    })
    expect(crane.keys[1].eye).toEqual({ x: 0, y: 2, z: 13 })
    expect(crane.keys[0].easing).toBe('eased')
    expect(crane.keys[1].easing).toBe('eased')
    expect(cameraMotionPresetLabel('crane')).toBe('Crane')

    const applied = applyCameraMotionPreset(
      document,
      'clip-camera',
      'camera-hero',
      {
        kind: 'dolly',
        startFrame: 0,
        endFrame: 24,
        amplitude: 2,
      },
    )
    expect(cameraKeys(applied)).toHaveLength(2)
    expect(validateProjectDocument(applied)).toEqual([])
  })

  it('preserves orthographic lens fields and rejects zero radii/amplitudes', () => {
    const document = cameraDocument()
    const ortho = planCameraMotionPreset(
      document,
      'clip-camera',
      'camera-ortho',
      {
        kind: 'orbit',
        startFrame: 0,
        endFrame: 96,
        amplitude: 5,
        pivot: { x: 0, y: 0, z: 0 },
        loop: true,
        sweepDegrees: 360,
      },
    )
    expect(ortho.keys.every((key) => key.orthoHeight === 6)).toBe(true)
    expect(ortho.keys.every((key) => key.fovDegrees === undefined)).toBe(true)
    const applied = applyCameraMotionPreset(
      document,
      'clip-camera',
      'camera-ortho',
      {
        kind: 'orbit',
        startFrame: 0,
        endFrame: 96,
        amplitude: 5,
        pivot: { x: 0, y: 0, z: 0 },
        loop: true,
        sweepDegrees: 360,
      },
    )
    expect(validateProjectDocument(applied)).toEqual([])

    for (const kind of ['dolly', 'truck', 'orbit', 'crane', 'drift'] as const) {
      expect(() =>
        planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
          kind,
          startFrame: 0,
          endFrame: 24,
          amplitude: 0,
          ...(kind === 'orbit' || kind === 'drift' ? { loop: true } : {}),
        }),
      ).toThrow(/greater than zero/)
      expect(() =>
        planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
          kind,
          startFrame: 0,
          endFrame: 24,
          amplitude: -1,
        }),
      ).toThrow(/greater than zero/)
    }
  })

  it('rejects too few frames, tiny spans and requests that exceed the key budget', () => {
    const document = cameraDocument()
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 12,
        endFrame: 12,
      }),
    ).toThrow(/too few frames/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 10,
        endFrame: 8,
      }),
    ).toThrow(/end at or after/)
    // 360 degrees at 45 degree arcs needs eight frame steps.
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 0,
        endFrame: 4,
      }),
    ).toThrow(/too few frames/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 0,
        endFrame: 300,
      }),
    ).toThrow(/outside clip/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 0,
        endFrame: 192,
        maxFrameStep: 1,
      }),
    ).toThrow(/would generate 193 keys/)
  })

  it('splits a 360-degree orbit into short quaternion arcs and closes exactly', () => {
    const document = cameraDocument()
    const plan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', baseRequest)
    expect(plan.keyFrames).toEqual([0, 24, 48, 72, 96, 120, 144, 168, 192])
    expect(plan.closure.closed).toBe(true)
    expect(plan.closure.positionDelta).toBe(0)
    expect(plan.closure.rotationDeltaDegrees).toBe(0)
    expect(plan.closure.maxRotationStepDegrees).toBeCloseTo(45, 9)
    expect(plan.closure.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
    const first = plan.keys[0]
    const last = plan.keys[plan.keys.length - 1]
    expect(last.eye).toEqual(first.eye)
    expect(last.rotation).toEqual(first.rotation)
    expect(last.focus).toBe(first.focus)
    // Quarter turn around +Y from radial +Z lands at +X, keeping axial y=2.
    const quarter = plan.keys[2]
    expect(quarter.eye.x).toBeCloseTo(10, 9)
    expect(quarter.eye.y).toBeCloseTo(2, 9)
    expect(quarter.eye.z).toBeCloseTo(0, 9)
    // Every key keeps the requested radius and looks at the pivot.
    for (const key of plan.keys) {
      expect(Math.hypot(key.eye.x, key.eye.z)).toBeCloseTo(10, 9)
      expect(key.eye.y).toBeCloseTo(2, 9)
      expect(key.focus).toBeCloseTo(Math.hypot(key.eye.x, key.eye.y, key.eye.z), 9)
    }
    // Sampling stays on the orbit (never collapses to the pivot) and
    // completes the revolution with matching boundary position.
    const track = resolveCameraTracks(document, {
      ...document.clips[0],
      cameraTracks: [{ cameraId: 'camera-hero', keys: [...plan.keys] }],
    })[0]
    const start = sampleCameraTrack(track, 'camera-hero', 0)
    const end = sampleCameraTrack(track, 'camera-hero', 192)
    expect(end.eye.x).toBeCloseTo(start.eye.x, 12)
    expect(end.eye.y).toBeCloseTo(start.eye.y, 12)
    expect(end.eye.z).toBeCloseTo(start.eye.z, 12)
    expect(rotationDot(start.rotation, end.rotation)).toBeCloseTo(1, 12)
    const atMid = sampleCameraTrack(track, 'camera-hero', 96)
    expect(atMid.eye.x).toBeCloseTo(0, 9)
    expect(atMid.eye.z).toBeCloseTo(-10, 9)

    // Two turns still split into bounded short quaternion arcs and close.
    const twoTurns = planCameraMotionPreset(
      document,
      'clip-camera',
      'camera-hero',
      {
        ...baseRequest,
        sweepDegrees: 720,
        maxRotationStepDegrees: 60,
      },
    )
    expect(twoTurns.keyFrames).toEqual([
      0, 16, 32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192,
    ])
    expect(twoTurns.closure.maxRotationStepDegrees).toBeCloseTo(60, 9)
    expect(twoTurns.closure.maxRotationStepDegrees).toBeLessThanOrEqual(60 + 1e-9)
    expect(twoTurns.closure.closed).toBe(true)
    expect(twoTurns.keys[twoTurns.keys.length - 1].eye).toEqual(
      twoTurns.keys[0].eye,
    )
  })

  it('keeps boundary angular velocity matched across the orbit loop seam', () => {
    const document = cameraDocument()
    const plan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', baseRequest)
    const track = resolveCameraTracks(document, {
      ...document.clips[0],
      cameraTracks: [{ cameraId: 'camera-hero', keys: [...plan.keys] }],
    })[0]
    const pivot = { x: 0, y: 0, z: 0 }
    const sampleAngles = [0, 1, 2, 190, 191, 192].map((frame) => ({
      frame,
      angle: angleAroundY(
        sampleCameraTrack(track, 'camera-hero', frame).eye,
        pivot,
      ),
    }))
    const delta = (fromFrame: number, toFrame: number): number => {
      const left = sampleAngles.find((entry) => entry.frame === fromFrame)!
      const right = sampleAngles.find((entry) => entry.frame === toFrame)!
      return angleDegreesDelta(left.angle, right.angle)
    }
    const startVelocity = delta(0, 1)
    const beforeBoundaryVelocity = delta(191, 192)
    const interiorVelocity = delta(1, 2)
    expect(startVelocity).toBeGreaterThan(0)
    expect(beforeBoundaryVelocity).toBeCloseTo(startVelocity, 6)
    expect(interiorVelocity).toBeCloseTo(startVelocity, 0)
    // Total sampled sweep across the clip is one full turn.
    const total = angleDegreesDelta(
      sampleAngles.find((entry) => entry.frame === 0)!.angle,
      sampleAngles.find((entry) => entry.frame === 192)!.angle,
    )
    expect(total).toBeCloseTo(0, 9)
    const midQuarter = sampleCameraTrack(track, 'camera-hero', 48)
    expect(angleDegreesDelta(
      sampleAngles.find((entry) => entry.frame === 0)!.angle,
      angleAroundY(midQuarter.eye, pivot),
    )).toBeCloseTo(90, 6)
  })

  it('uses periodic drift closure and short sampled arcs around the pivot', () => {
    const document = cameraDocument()
    const request: CameraMotionPresetRequest = {
      kind: 'drift',
      startFrame: 0,
      endFrame: 192,
      amplitude: 10,
      pivot: { x: 0, y: 0, z: 0 },
      loop: true,
      sweepDegrees: 360,
    }
    const plan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', request)
    expect(plan.closure.closed).toBe(true)
    expect(plan.closure.positionDelta).toBe(0)
    expect(plan.closure.rotationDeltaDegrees).toBe(0)
    expect(plan.closure.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
    const first = plan.keys[0]
    const last = plan.keys[plan.keys.length - 1]
    expect(last).toEqual({ ...first, frame: 192 })
    // Drift bobs along the axis and breathes radius, yet closes its loop.
    const bob = plan.keys.some((key) => Math.abs(key.eye.y - 2) > 0.5)
    expect(bob).toBe(true)
    const radii = plan.keys.map((key) => Math.hypot(key.eye.x, key.eye.z))
    expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(0.5)
    const track = resolveCameraTracks(document, {
      ...document.clips[0],
      cameraTracks: [{ cameraId: 'camera-hero', keys: [...plan.keys] }],
    })[0]
    const start = sampleCameraTrack(track, 'camera-hero', 0)
    const end = sampleCameraTrack(track, 'camera-hero', 192)
    expect(end.eye).toEqual(start.eye)
    expect(rotationDot(start.rotation, end.rotation)).toBeCloseTo(1, 12)
    // Open drift without loop intent does not claim closure.
    const partial = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
      ...request,
      loop: false,
      sweepDegrees: 90,
    })
    expect(partial.closure.closed).toBe(false)
  })

  it('rejects loop intent on linear moves, bad sweeps and invalid options', () => {
    const document = cameraDocument()
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        kind: 'dolly',
        startFrame: 0,
        endFrame: 24,
        amplitude: 1,
        loop: true,
      }),
    ).toThrow(/Loop intent/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        sweepDegrees: 90,
      }),
    ).toThrow(/integer multiple of 360/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        loop: false,
        sweepDegrees: 0,
      }),
    ).toThrow(/sweepDegrees/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        axis: 'forward',
      }),
    ).toThrow(/world rotation axis/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        maxRotationStepDegrees: 200,
      }),
    ).toThrow(/maxRotationStepDegrees/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        axis: 'diagonal' as never,
      }),
    ).toThrow(/Unknown camera motion axis/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        kind: 'zoom' as never,
      }),
    ).toThrow(/Unknown camera motion preset/)
    expect(() =>
      planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        easing: 'ease-in' as never,
      }),
    ).toThrow(/easing/)
  })

  it('rejects a locked camera before generating or applying keys', () => {
    const locked = cameraDocument({ locked: true })
    expect(() =>
      planCameraMotionPreset(locked, 'clip-camera', 'camera-hero', baseRequest),
    ).toThrow(/locked/i)
    expect(() =>
      applyCameraMotionPreset(locked, 'clip-camera', 'camera-hero', baseRequest),
    ).toThrow(/locked/i)
    expect(cameraKeys(locked)).toEqual([])
    expect(locked.clips[0]).not.toHaveProperty('cameraTracks')
  })

  it('reports conflicts, cancels unconfirmed collisions and preserves keys outside the range', () => {
    let document = cameraDocument()
    const outsideEarly = { frame: 12, x: -1 }
    const outsideLate = { frame: 180, x: 5 }
    const insideA = { frame: 48, x: 2 }
    const insideB = { frame: 96, x: 3 }
    for (const entry of [outsideEarly, insideA, insideB, outsideLate]) {
      const anchor = cameraKeys(document)[0]
      document = setCameraKey(document, 'clip-camera', 'camera-hero', {
        frame: entry.frame,
        eye: { x: entry.x, y: 2, z: 10 },
        rotation: anchor?.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
        focus: 10,
        fovDegrees: 50,
      })
    }
    // Provide a real base rotation so keys are valid.
    const basePlan = planCameraMotionPreset(cameraDocument(), 'clip-camera', 'camera-hero', {
      ...baseRequest,
      startFrame: 0,
      endFrame: 8,
      maxRotationStepDegrees: 180,
      maxFrameStep: 1,
    })
    const baseRotation = basePlan.keys[0].rotation
    document = cameraDocument()
    for (const entry of [outsideEarly, insideA, insideB, outsideLate]) {
      document = setCameraKey(document, 'clip-camera', 'camera-hero', {
        frame: entry.frame,
        eye: { x: entry.x, y: 2, z: 10 },
        rotation: baseRotation,
        focus: 10,
        fovDegrees: 50,
      })
    }
    const beforeKeys = cameraKeys(document)
    const outsideEarlyKey = beforeKeys.find((key) => key.frame === 12)!
    const outsideLateKey = beforeKeys.find((key) => key.frame === 180)!

    const request: CameraMotionPresetRequest = {
      ...baseRequest,
      startFrame: 24,
      endFrame: 144,
    }
    const plan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', request)
    expect(plan.replacement.conflicts).toEqual([48, 96])
    expect(plan.replacement.preservedFrames).toEqual([12, 180])
    expect(plan.replacement.existingKeyFrames).toEqual([12, 48, 96, 180])
    expect(plan.replacement.requiresConfirmation).toBe(true)
    expect(plan.replacement.startFrame).toBe(24)
    expect(plan.replacement.endFrame).toBe(144)

    expect(() =>
      applyCameraMotionPreset(document, 'clip-camera', 'camera-hero', request),
    ).toThrow(/confirm replacement/)
    expect(cameraKeys(document).map((key) => key.frame)).toEqual([12, 48, 96, 180])

    const cancelled = cameraDocument()
    expect(() =>
      applyCameraMotionPreset(cancelled, 'clip-camera', 'camera-hero', request),
    ).not.toThrow()
    const after = applyCameraMotionPreset(
      document,
      'clip-camera',
      'camera-hero',
      request,
      { confirmReplace: true },
    )
    expect(after).not.toBe(document)
    const afterKeys = cameraKeys(after)
    expect(afterKeys.map((key) => key.frame)).toEqual([
      12,
      ...plan.keyFrames,
      180,
    ])
    // Keys outside the inclusive replacement range retain identity/content.
    expect(afterKeys.find((key) => key.frame === 12)).toBe(outsideEarlyKey)
    expect(afterKeys.find((key) => key.frame === 180)).toBe(outsideLateKey)
    for (const replacedFrame of [48, 96]) {
      if (!plan.keyFrames.includes(replacedFrame)) {
        expect(afterKeys.some((key) => key.frame === replacedFrame)).toBe(false)
      }
    }
    expect(plan.keyFrames.every((frame) =>
      afterKeys.some((key) => key.frame === frame),
    )).toBe(true)
    expect(validateProjectDocument(after)).toEqual([])
    // Existing range keys are all replaced, not appended to.
    expect(otherCameraTrackUntouched(after, document)).toBe(true)
  })

  it('is deterministic/repeatable and re-applying the same preset is a no-op', () => {
    const document = cameraDocument()
    const firstPlan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', baseRequest)
    const secondPlan = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', baseRequest)
    expect(secondPlan).toEqual(firstPlan)
    expect(JSON.stringify(secondPlan)).toBe(JSON.stringify(firstPlan))
    const once = applyCameraMotionPreset(document, 'clip-camera', 'camera-hero', baseRequest)
    const again = applyCameraMotionPreset(
      once,
      'clip-camera',
      'camera-hero',
      baseRequest,
      { confirmReplace: true },
    )
    expect(again).toBe(once)
    expect(JSON.stringify(applyCameraMotionPreset(
      document,
      'clip-camera',
      'camera-hero',
      baseRequest,
    ))).toBe(JSON.stringify(once))
    // Preset application does not mutate the input snapshot.
    expect(document.clips[0]).not.toHaveProperty('cameraTracks')
    const session = new EditorSession(document)
    expect(
      session.apply(
        applyCameraMotionPresetEdit('clip-camera', 'camera-hero', baseRequest),
      ),
    ).toBe(true)
    const revision = session.revision
    expect(
      session.apply(
        applyCameraMotionPresetEdit('clip-camera', 'camera-hero', baseRequest, {
          confirmReplace: true,
        }),
      ),
    ).toBe(false)
    expect(session.revision).toBe(revision)
  })

  it('commits in one undo step and undoes after editing an intermediate key', () => {
    let document = cameraDocument()
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      frame: 12,
      eye: { x: -1, y: 2, z: 10 },
      rotation: planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
        ...baseRequest,
        startFrame: 0,
        endFrame: 8,
        maxRotationStepDegrees: 180,
      }).keys[0].rotation,
      focus: 10,
      fovDegrees: 50,
    })
    const session = new EditorSession(document)
    const before = session.document
    const beforeRevision = session.revision
    expect(
      session.apply(
        applyCameraMotionPresetEdit('clip-camera', 'camera-hero', {
          ...baseRequest,
          startFrame: 24,
          endFrame: 144,
        }),
      ),
    ).toBe(true)
    expect(session.revision).toBe(beforeRevision + 1)
    const generatedFrames = planCameraMotionPreset(
      document,
      'clip-camera',
      'camera-hero',
      { ...baseRequest, startFrame: 24, endFrame: 144 },
    ).keyFrames
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual([
      12,
      ...generatedFrames,
    ])

    const intermediateFrame = generatedFrames[2]
    expect(
      session.apply(
        moveCameraKeyEdit('clip-camera', 'camera-hero', intermediateFrame, intermediateFrame + 1),
      ),
    ).toBe(true)
    expect(cameraKeys(session.document).some((key) => key.frame === intermediateFrame)).toBe(false)
    expect(cameraKeys(session.document).some((key) => key.frame === intermediateFrame + 1)).toBe(true)

    expect(session.undo()).toBe(true)
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual([
      12,
      ...generatedFrames,
    ])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(cameraKeys(session.document).map((key) => key.frame)).toEqual([12])
  })

  it('replaceCameraKeysInRange validates batches atomically and preserves camera track order', () => {
    let document = cameraDocument()
    const base = planCameraMotionPreset(document, 'clip-camera', 'camera-hero', {
      ...baseRequest,
      startFrame: 0,
      endFrame: 8,
      maxRotationStepDegrees: 180,
    }).keys[0]
    document = setCameraKey(document, 'clip-camera', 'camera-ortho', {
      frame: 0,
      eye: { x: 0, y: 0, z: 10 },
      rotation: base.rotation,
      focus: 10,
      orthoHeight: 6,
    })
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...base,
      frame: 0,
    })
    document = setCameraKey(document, 'clip-camera', 'camera-hero', {
      ...base,
      frame: 48,
    })
    const before = document
    expect(() =>
      replaceCameraKeysInRange(document, 'clip-camera', 'camera-hero', 10, 20, [
        { ...base, frame: 5 },
      ]),
    ).toThrow(/outside replacement range/)
    expect(() =>
      replaceCameraKeysInRange(document, 'clip-camera', 'camera-hero', 10, 20, [
        { ...base, frame: 12 },
        { ...base, frame: 12 },
      ]),
    ).toThrow(/repeat frame 12/)
    expect(() =>
      replaceCameraKeysInRange(document, 'clip-camera', 'camera-hero', 10, 20, []),
    ).toThrow(/empty key set/)
    expect(() =>
      replaceCameraKeysInRange(document, 'clip-camera', 'camera-hero', 10, 200, [
        { ...base, frame: 12 },
      ]),
    ).toThrow(/ends at 192/)
    expect(document).toBe(before)

    const replaced = replaceCameraKeysInRange(
      document,
      'clip-camera',
      'camera-hero',
      10,
      20,
      [{ ...base, frame: 12 }, { ...base, frame: 20 }],
    )
    expect(cameraKeys(replaced).map((key) => key.frame)).toEqual([0, 12, 20, 48])
    expect(
      replaced.clips[0].cameraTracks?.map((track) => track.cameraId),
    ).toEqual(['camera-ortho', 'camera-hero'])
    const unchanged = replaceCameraKeysInRange(
      replaced,
      'clip-camera',
      'camera-hero',
      10,
      20,
      [{ ...base, frame: 12 }, { ...base, frame: 20 }],
    )
    expect(unchanged).toBe(replaced)
  })
})

describe('1.12 authored-fps duration in camera motion presets', () => {
  it('reports durationSeconds from the clip authored rate, not a constant 24', () => {
    const request: CameraMotionPresetRequest = {
      kind: 'dolly',
      startFrame: 0,
      endFrame: 48,
      amplitude: 2,
      easing: 'eased',
    }
    expect(planCameraMotionPreset(cameraDocument(), 'clip-camera', 'camera-hero', request).durationSeconds).toBe(2)
    expect(planCameraMotionPreset(cameraDocument({ fps: 60 }), 'clip-camera', 'camera-hero', request).durationSeconds).toBeCloseTo(0.8, 12)
    expect(planCameraMotionPreset(cameraDocument({ fps: 30 }), 'clip-camera', 'camera-hero', request).durationSeconds).toBeCloseTo(1.6, 12)
  })
})

function otherCameraTrackUntouched(
  after: ProjectDocument,
  before: ProjectDocument,
): boolean {
  const afterOther = after.clips[0].cameraTracks?.find(
    (track) => track.cameraId === 'camera-ortho',
  )
  const beforeOther = before.clips[0].cameraTracks?.find(
    (track) => track.cameraId === 'camera-ortho',
  )
  return JSON.stringify(afterOther) === JSON.stringify(beforeOther)
}
