import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import type { AnimationClip, CameraPoseKey } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import { gifSampleSchedule, type GifSampleSchedule } from './gifPlan'
import {
  DEFAULT_SHOT_SEAM_TOLERANCES,
  planShotSeamReport,
  type ShotSeamReport,
} from './shotSeam'
import type { ShotSource } from './shotResolution'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function transform(
  position: { x: number; y: number; z: number },
  scale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 },
): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    scale: { ...scale },
  }
}

function rotationZ(degrees: number) {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) }
}

function key(
  frame: number,
  overrides: Partial<CameraPoseKey> = {},
): CameraPoseKey {
  return {
    frame,
    eye: { x: 0, y: 0, z: 5 },
    rotation: IDENTITY,
    focus: 5,
    fovDegrees: 45,
    ...overrides,
  }
}

function cameraRecord(
  overrides: Partial<NamedCameraRecord> = {},
): NamedCameraRecord {
  return {
    id: 'camera-a',
    name: 'Camera A',
    position: { x: 0, y: 0, z: 5 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    near: 0.1,
    far: 100,
    ...overrides,
  }
}

function fixture(
  keys: readonly CameraPoseKey[],
  options: {
    readonly endFrame?: number
    readonly loop?: boolean
    readonly parts?: ProjectDocument['parts']
    readonly camera?: NamedCameraRecord
  } = {},
): {
  document: ProjectDocument
  clip: AnimationClip
  schedule: GifSampleSchedule
  source: ShotSource
} {
  const endFrame = options.endFrame ?? 192
  const clip: AnimationClip = {
    id: 'clip-seam',
    name: 'Seam Test',
    endFrame,
    loop: options.loop ?? true,
    tracks: [],
    cameraTracks: [{ cameraId: 'camera-a', keys: [...keys] }],
  }
  const parts =
    options.parts ??
    [
      createPart({
        id: 'part-subject',
        name: 'Subject',
        transform: transform({ x: 0, y: 0, z: 0 }),
        mesh: createBoxMesh({ idPrefix: 'subject' }),
      }),
    ]
  const document: ProjectDocument = {
    ...createProject({
      name: 'Seam Test',
      parts,
      clips: [clip],
    }),
    cameras: [options.camera ?? cameraRecord()],
  }
  const schedule = gifSampleSchedule(clip, {
    repeat: clip.loop,
    startFrame: 0,
    endFrame: clip.endFrame,
    frameStep: 1,
    direction: 'forward',
  })
  const source: ShotSource = {
    kind: 'camera',
    cameraId: 'camera-a',
    animated: true,
  }
  return { document, clip, schedule, source }
}

function seamReport(
  fixtureValue: ReturnType<typeof fixture>,
  options: Omit<
    Parameters<typeof planShotSeamReport>[0],
    'document' | 'clip' | 'source' | 'schedule' | 'width' | 'height'
  > = {},
): ShotSeamReport {
  return planShotSeamReport({
    document: fixtureValue.document,
    clip: fixtureValue.clip,
    source: fixtureValue.source,
    schedule: fixtureValue.schedule,
    width: 256,
    height: 256,
    ...options,
  })
}

describe('shot seam report (FL8.14)', () => {
  it('reports a seamless drift with closed endpoints and matching motion', () => {
    const keys = [0, 48, 96, 144, 192].map((frame, index) =>
      key(frame, { rotation: rotationZ(index * 90) }),
    )
    const value = fixture(keys)
    const report = seamReport(value)

    expect(report.available).toBe(true)
    expect(report.seamKind).toBe('loop')
    expect(report.advisory).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.boundaryDisplayed).toBe(false)
    expect(report.boundaryOmitted).toBe(true)
    expect(report.scheduleSampleCount).toBe(192)
    expect(report.samples.lastDisplayed?.sourceFrame).toBe(191)
    expect(report.samples.boundary?.sourceFrame).toBe(192)
    expect(report.samples.firstDisplayed?.sourceFrame).toBe(0)
    expect(report.samples.boundary?.displayed).toBe(false)
    expect(report.samples.lastDisplayed?.sampleId).toBe(
      'camera:camera-a:animated@frame:191',
    )
    expect(report.samples.boundary?.sampleId).toBe(
      'camera:camera-a:animated@frame:192',
    )
    expect(report.samples.firstDisplayed?.sampleId).toBe(
      'camera:camera-a:animated@frame:0',
    )
    expect(report.startToBoundary?.eyeDistance).toBeLessThan(1e-9)
    expect(report.startToBoundary?.rotationDegrees).toBeLessThan(1e-6)
    expect(report.startToBoundary?.lens.changed).toBe(false)
    expect(report.startToBoundary?.projectedTarget.pixels).not.toBeNull()
    expect(report.startToBoundary?.projectedTarget.pixels ?? 0).toBeLessThan(1e-6)
    expect(report.motion?.eyeVelocityJump ?? 0).toBeLessThan(1e-9)
    expect(report.motion?.angularVelocityJump ?? 0).toBeLessThan(1e-4)
    expect(report.motion?.wrap?.elapsedSeconds).toBeCloseTo(1 / 24, 12)
  })

  it('flags equal endpoints with mismatched tangents as a velocity jump', () => {
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(96, { eye: { x: 2, y: 0, z: 5 } }),
      key(192, { eye: { x: 0, y: 0, z: 5 } }),
    ]
    const report = seamReport(fixture(keys))

    expect(report.seamKind).toBe('loop')
    expect(report.startToBoundary?.eyeDistance).toBeLessThan(1e-9)
    expect(report.startToBoundary?.rotationDegrees).toBeLessThan(1e-6)
    expect(report.startToBoundary?.lens.changed).toBe(false)
    expect(report.motion?.eyeVelocityJump ?? 0).toBeGreaterThan(0.5)
    expect(report.issues.map((issue) => issue.code)).toEqual(['velocity-jump'])
    expect(report.issues[0].advisory).toBe(true)
    expect(report.issues[0].measured ?? 0).toBeGreaterThan(
      DEFAULT_SHOT_SEAM_TOLERANCES.velocityMetersPerSecond,
    )
    expect(report.issues[0].tolerance).toBe(
      DEFAULT_SHOT_SEAM_TOLERANCES.velocityMetersPerSecond,
    )
  })

  it('identifies a lens discontinuity separately from a velocity jump', () => {
    const lensKeys = [
      key(0, { fovDegrees: 40 }),
      key(192, { fovDegrees: 50 }),
    ]
    const lensReport = seamReport(fixture(lensKeys))

    expect(lensReport.startToBoundary?.eyeDistance).toBeLessThan(1e-9)
    expect(lensReport.startToBoundary?.rotationDegrees).toBeLessThan(1e-6)
    expect(lensReport.startToBoundary?.lens.changed).toBe(true)
    expect(lensReport.startToBoundary?.lens.fovDegreesDelta).toBeCloseTo(10, 9)
    expect(lensReport.issues.map((issue) => issue.code)).toEqual([
      'lens-discontinuity',
    ])
    expect(lensReport.issues[0].measured).toBeCloseTo(10, 9)
    expect(lensReport.issues[0].tolerance).toBe(
      DEFAULT_SHOT_SEAM_TOLERANCES.lensFovDegrees,
    )

    const motionKeys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(96, { eye: { x: 2, y: 0, z: 5 } }),
      key(192, { eye: { x: 0, y: 0, z: 5 } }),
    ]
    const motionReport = seamReport(fixture(motionKeys))
    expect(motionReport.issues.map((issue) => issue.code)).toEqual([
      'velocity-jump',
    ])
    expect(motionReport.issues.some((issue) => issue.code === 'lens-discontinuity')).toBe(
      false,
    )
  })

  it('treats q and negative q as the same loop rotation', () => {
    const keys = [
      key(0, { rotation: { x: 0, y: 0, z: 0, w: 1 } }),
      key(192, { rotation: { x: 0, y: 0, z: 0, w: -1 } }),
    ]
    const report = seamReport(fixture(keys))

    expect(report.startToBoundary?.rotationDegrees).toBeLessThan(1e-6)
    expect(report.issues.some((issue) => issue.code === 'camera-rotation-jump')).toBe(
      false,
    )
    expect(report.issues.some((issue) => issue.code === 'velocity-jump')).toBe(
      false,
    )
    expect(report.issues).toEqual([])
  })

  it('measures uneven steps in output time so matching velocities do not jump', () => {
    const endFrame = 12
    const keys = [0, 3, 6, 9, 12].map((frame, index) =>
      key(frame, { rotation: rotationZ(index * 90) }),
    )
    const value = fixture(keys, { endFrame })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame,
      frameStep: 5,
      direction: 'forward',
    })
    expect(schedule.sourceFrames).toEqual([0, 5, 10])
    expect(schedule.holdsTicks).toEqual([5, 5, 2])
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
    })

    expect(report.seamKind).toBe('loop')
    expect(report.boundaryDisplayed).toBe(false)
    expect(report.boundaryOmitted).toBe(true)
    expect(report.samples.lastDisplayed?.sourceFrame).toBe(10)
    expect(report.samples.boundary?.sourceFrame).toBe(12)
    expect(report.samples.firstDisplayed?.sourceFrame).toBe(0)
    expect(report.motion?.incoming?.elapsedSeconds).toBeCloseTo(5 / 24, 12)
    expect(report.motion?.outgoing?.elapsedSeconds).toBeCloseTo(5 / 24, 12)
    expect(report.motion?.wrap?.elapsedSeconds).toBeCloseTo(2 / 24, 12)
    expect(report.motion?.angularVelocityJump ?? 0).toBeLessThan(1e-3)
    expect(report.issues).toEqual([])
  })

  it('reports reverse playback with the same seamless motion in presentation order', () => {
    const endFrame = 12
    const keys = [0, 3, 6, 9, 12].map((frame, index) =>
      key(frame, { rotation: rotationZ(index * 90) }),
    )
    const value = fixture(keys, { endFrame })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame,
      frameStep: 1,
      direction: 'reverse',
    })
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
    })

    expect(schedule.sourceFrames[0]).toBe(11)
    expect(schedule.sourceFrames[11]).toBe(0)
    expect(report.seamKind).toBe('loop')
    expect(report.samples.firstDisplayed?.sourceFrame).toBe(11)
    expect(report.samples.lastDisplayed?.sourceFrame).toBe(0)
    expect(report.samples.boundary?.sourceFrame).toBe(12)
    expect(report.boundaryDisplayed).toBe(false)
    expect(report.startToBoundary?.rotationDegrees).toBeLessThan(1e-6)
    expect(report.motion?.angularVelocityJump ?? 0).toBeLessThan(1e-3)
    expect(report.issues).toEqual([])
  })

  it('separates ping-pong turns from velocity jumps and missing coverage', () => {
    const endFrame = 4
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(4, { eye: { x: 4, y: 0, z: 5 } }),
    ]
    const value = fixture(keys, { endFrame })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame,
      frameStep: 1,
      direction: 'bounce',
    })
    expect(schedule.sourceFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1])
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
    })

    expect(report.seamKind).toBe('ping-pong-turn')
    expect(report.samples.firstDisplayed?.sourceFrame).toBe(0)
    expect(report.samples.lastDisplayed?.sourceFrame).toBe(1)
    expect(report.samples.boundary?.sourceFrame).toBe(4)
    expect(report.boundaryDisplayed).toBe(true)
    expect(report.motion?.eyeVelocityJump ?? 0).toBeGreaterThan(0.1)
    expect(report.issues.map((issue) => issue.code)).toEqual(['ping-pong-turn'])
    expect(report.issues.some((issue) => issue.code === 'velocity-jump')).toBe(
      false,
    )
  })

  it('separates deliberate cuts from missing coverage', () => {
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(96, { eye: { x: 2, y: 0, z: 5 } }),
      key(192, { eye: { x: 0, y: 0, z: 5 } }),
    ]
    const value = fixture(keys)
    const report = seamReport(value, { cuts: [192] })

    expect(report.seamKind).toBe('deliberate-cut')
    expect(report.issues.map((issue) => issue.code)).toEqual(['deliberate-cut'])
    expect(report.issues.some((issue) => issue.code === 'velocity-jump')).toBe(
      false,
    )
    expect(report.issues.some((issue) => issue.code === 'missing-coverage')).toBe(
      false,
    )
  })

  it('reports missing coverage for an occluded target without fabricating displacement', () => {
    const parts = [
      createPart({
        id: 'part-target',
        name: 'Target',
        transform: transform({ x: 0, y: 0, z: 0 }),
        mesh: createBoxMesh({ idPrefix: 'target' }),
      }),
      createPart({
        id: 'part-blocker',
        name: 'Blocker',
        transform: transform({ x: 0, y: 0, z: 2 }, { x: 2, y: 2, z: 2 }),
        mesh: createBoxMesh({ idPrefix: 'blocker' }),
      }),
    ]
    const keys = [key(0), key(8)]
    const value = fixture(keys, { endFrame: 8, parts })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 8,
      frameStep: 1,
      direction: 'forward',
    })
    const target = { kind: 'part' as const, partId: 'part-target' }
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
      target,
    })

    expect(report.seamKind).toBe('missing-coverage')
    expect(report.available).toBe(true)
    expect(report.samples.boundary?.projectedTarget.state).toBe('occluded-target')
    expect(report.samples.boundary?.projectedTarget.available).toBe(false)
    expect(report.startToBoundary?.projectedTarget.pixels).toBeNull()
    expect(report.startToBoundary?.projectedTarget.unavailableReason).toBe(
      'occluded-target',
    )
    expect(report.issues.map((issue) => issue.code)).toEqual(['missing-coverage'])
    expect(report.issues[0].detail).toContain('occluded-target')
    // Camera pose itself still closes seamlessly; only coverage is missing.
    expect(report.startToBoundary?.eyeDistance).toBeLessThan(1e-9)
    expect(report.issues.some((issue) => issue.code === 'velocity-jump')).toBe(
      false,
    )

    // A hidden blocker does not occlude the target.
    const visible = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
      target,
      hiddenPartIds: new Set(['part-blocker']),
    })
    expect(visible.seamKind).toBe('loop')
    expect(visible.samples.boundary?.projectedTarget.state).toBe('available')
    expect(visible.startToBoundary?.projectedTarget.pixels ?? 1).toBeLessThan(1e-6)
    expect(visible.issues).toEqual([])
  })

  it('reports one-shot ranges without inventing a loop seam or frame', () => {
    const endFrame = 8
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(8, { eye: { x: 4, y: 0, z: 5 } }),
    ]
    const value = fixture(keys, { endFrame, loop: false })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: false,
      startFrame: 0,
      endFrame,
      frameStep: 3,
      direction: 'forward',
    })
    expect(schedule.sourceFrames).toEqual([0, 3, 6, 8])
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
    })

    expect(report.seamKind).toBe('one-shot')
    expect(report.repeat).toBe(false)
    expect(report.boundaryDisplayed).toBe(true)
    expect(report.boundaryOmitted).toBe(false)
    expect(report.samples.lastDisplayed?.sourceFrame).toBe(8)
    expect(report.samples.lastDisplayed?.displayed).toBe(true)
    expect(report.samples.boundary?.sampleIndex).toBe(3)
    expect(report.samples.firstDisplayed?.sourceFrame).toBe(0)
    expect(report.issues).toEqual([])
    expect(report.scheduleSampleCount).toBe(schedule.sourceFrames.length)
  })

  it('never adds an output frame, mutates inputs or repairs a seam', () => {
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(96, { eye: { x: 2, y: 0, z: 5 } }),
      key(192, { eye: { x: 0, y: 0, z: 5 } }),
    ]
    const value = fixture(keys)
    const before = JSON.stringify({
      document: value.document,
      clip: value.clip,
      schedule: value.schedule,
    })
    const framesBefore = [...value.schedule.sourceFrames]
    const report = seamReport(value)

    expect(report.issues.map((issue) => issue.code)).toEqual(['velocity-jump'])
    expect(report.scheduleSampleCount).toBe(192)
    expect(value.schedule.sourceFrames).toEqual(framesBefore)
    expect(value.schedule.sourceFrames).toHaveLength(192)
    expect(value.schedule.sourceFrames).not.toContain(192)
    expect(JSON.stringify({
      document: value.document,
      clip: value.clip,
      schedule: value.schedule,
    })).toBe(before)
    // Deterministic repeat of the same read-only report.
    expect(seamReport(value)).toEqual(report)
    // The open seam still exists unchanged; no automatic close-loop repair.
    expect(value.clip.cameraTracks?.[0].keys[0].eye).toEqual({ x: 0, y: 0, z: 5 })
    expect(value.clip.cameraTracks?.[0].keys[2].eye).toEqual({ x: 0, y: 0, z: 5 })
  })

  it('reports missing coverage when no seam motion samples exist', () => {
    const value = fixture([key(0), key(1)], { endFrame: 1 })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 1,
      frameStep: 24,
      direction: 'forward',
    })
    expect(schedule.sourceFrames).toEqual([0])
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: value.source,
      schedule,
      width: 256,
      height: 256,
    })
    expect(report.seamKind).toBe('missing-coverage')
    expect(report.issues.map((issue) => issue.code)).toEqual(['missing-coverage'])
  })

  it('reports legacy fit framing as unavailable without reading another camera', () => {
    const value = fixture([key(0), key(8)], { endFrame: 8 })
    const schedule = gifSampleSchedule(value.clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 8,
      frameStep: 1,
      direction: 'forward',
    })
    const report = planShotSeamReport({
      document: value.document,
      clip: value.clip,
      source: { kind: 'fit' },
      schedule,
      width: 256,
      height: 256,
    })
    expect(report.available).toBe(false)
    expect(report.seamKind).toBe('missing-coverage')
    expect(report.issues.map((issue) => issue.code)).toEqual(['missing-coverage'])
    expect(report.tolerances).toEqual(DEFAULT_SHOT_SEAM_TOLERANCES)
  })
})

describe('deliberate cut evidence for sequence sources (FL8.19)', () => {
  function sequenceSeam() {
    const keys = [
      key(0, { eye: { x: 0, y: 0, z: 5 } }),
      key(48, { eye: { x: 0, y: 0, z: 5 } }),
      key(96, { eye: { x: 0, y: 0, z: 5 } }),
      key(144, { eye: { x: 0, y: 0, z: 5 } }),
      key(192, { eye: { x: 0, y: 0, z: 5 } }),
    ]
    const value = fixture(keys)
    const clip: AnimationClip = {
      ...value.clip,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-a' },
        { frame: 48, cameraId: 'camera-b' },
        { frame: 144, cameraId: 'camera-c' },
      ],
    }
    const document: ProjectDocument = {
      ...value.document,
      cameras: [
        cameraRecord(),
        cameraRecord({
          id: 'camera-b',
          name: 'Camera B',
          position: { x: 3, y: 0, z: 5 },
        }),
        cameraRecord({
          id: 'camera-c',
          name: 'Camera C',
          position: { x: -3, y: 0, z: 5 },
        }),
      ],
    }
    const schedule = gifSampleSchedule(clip, {
      repeat: true,
      startFrame: 0,
      endFrame: 192,
      frameStep: 1,
      direction: 'forward',
    })
    return { document, clip, schedule }
  }

  it('reports sequence cuts as deliberate transitions, not missing coverage or velocity jumps', () => {
    const { document, clip, schedule } = sequenceSeam()
    const report = planShotSeamReport({
      document,
      clip,
      source: { kind: 'sequence' },
      schedule,
      width: 256,
      height: 256,
    })
    expect(report.available).toBe(true)
    expect(report.sourceId).toBe('sequence')
    expect(report.seamKind).toBe('deliberate-cut')
    expect(report.issues.map((issue) => issue.code)).toEqual(['deliberate-cut'])
    expect(report.issues[0].detail).toContain('0, 48, 144')
    expect(report.issues[0].measured).toBe(3)
    expect(report.issues.some((issue) => issue.code === 'missing-coverage')).toBe(false)
    expect(report.issues.some((issue) => issue.code === 'velocity-jump')).toBe(false)
    expect(report.samples.firstDisplayed?.cameraId).toBe('camera-a')
    expect(report.samples.lastDisplayed?.cameraId).toBe('camera-c')
    expect(report.samples.boundary?.cameraId).toBe('camera-c')
    // Read-only: authored cuts and schedule are unchanged.
    expect(clip.cameraCuts).toHaveLength(3)
    expect(schedule.sourceFrames).toHaveLength(192)
  })

  it('ignores clip cuts for an explicit camera override and keeps loop classification', () => {
    const { document, clip, schedule } = sequenceSeam()
    const report = planShotSeamReport({
      document,
      clip,
      source: { kind: 'camera', cameraId: 'camera-a', animated: true },
      schedule,
      width: 256,
      height: 256,
    })
    expect(report.sourceId).toBe('camera:camera-a:animated')
    expect(report.seamKind).toBe('loop')
    expect(report.issues).toEqual([])
    expect(report.samples.firstDisplayed?.cameraId).toBe('camera-a')
    expect(report.samples.lastDisplayed?.cameraId).toBe('camera-a')
  })
})
