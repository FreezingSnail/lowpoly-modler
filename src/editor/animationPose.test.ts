import { describe, expect, it } from 'vitest'
import type {
  AnimationClip,
  CameraAnimationTrack,
  CameraPoseKey,
  PoseKey,
} from './animationTypes'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  evaluateLoopClosure,
  localPosesEqual,
  resolveCameraTracks,
  resolveClipTracks,
  sampleCameraPose,
  sampleClipCamera,
  sampleClipPose,
  type LocalPose,
} from './animationPose'
import { createClipEdit, setKeyEdit } from './animationEdits'
import { EditorSession } from './session'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function key(
  frame: number,
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): PoseKey {
  return {
    frame,
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  }
}

function documentWithRest(
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): ProjectDocument {
  const group = createGroup({ id: 'group-root', name: 'Root' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { ...position },
      rotation: { ...rotation },
      ...(scale === undefined ? {} : { scale: { ...scale } }),
    },
  })

  return createProject({ groups: [group], parts: [part] })
}

function clipWith(
  keys: PoseKey[],
  endFrame = 24,
  nodeId = 'part-door',
): AnimationClip {
  return {
    id: 'clip-open',
    name: 'Open',
    endFrame,
    loop: false,
    tracks: [{ nodeId, keys }],
  }
}

function expectVecClose(actual: Vec3, expected: Vec3): void {
  expect(actual.x).toBeCloseTo(expected.x, 10)
  expect(actual.y).toBeCloseTo(expected.y, 10)
  expect(actual.z).toBeCloseTo(expected.z, 10)
}

/** Compare orientations, treating q and -q as the same rotation. */
function expectRotationClose(
  actual: Quaternion,
  expected: Quaternion,
): void {
  const dot =
    actual.x * expected.x +
    actual.y * expected.y +
    actual.z * expected.z +
    actual.w * expected.w
  const sign = dot < 0 ? -1 : 1
  expect(actual.x).toBeCloseTo(expected.x * sign, 10)
  expect(actual.y).toBeCloseTo(expected.y * sign, 10)
  expect(actual.z).toBeCloseTo(expected.z * sign, 10)
  expect(actual.w).toBeCloseTo(expected.w * sign, 10)
}

function requirePose(
  poses: ReadonlyMap<string, LocalPose>,
  nodeId: string,
): LocalPose {
  const pose = poses.get(nodeId)
  if (pose === undefined) {
    throw new Error(`missing sampled pose for ${nodeId}`)
  }
  return pose
}

describe('resolveClipTracks and sampleClipPose', () => {
  it('adds rest at zero, interpolates linearly and holds the last pose at the end', () => {
    const document = documentWithRest({ x: 1, y: 2, z: 3 })
    const clip = clipWith([
      key(6, { x: 3, y: 2, z: 3 }),
      key(12, { x: 5, y: 2, z: 3 }),
    ])

    const tracks = resolveClipTracks(document, clip)
    expect(tracks).toHaveLength(1)
    expect(tracks[0].keys.map((stored) => stored.frame)).toEqual([0, 6, 12, 24])

    const zero = requirePose(sampleClipPose(tracks, 0), 'part-door')
    expectVecClose(zero.position, { x: 1, y: 2, z: 3 })

    const fractional = requirePose(sampleClipPose(tracks, 2.5), 'part-door')
    expectVecClose(fractional.position, { x: 1 + (2 * 2.5) / 6, y: 2, z: 3 })

    const middle = requirePose(sampleClipPose(tracks, 9), 'part-door')
    expectVecClose(middle.position, { x: 4, y: 2, z: 3 })

    const authored = requirePose(sampleClipPose(tracks, 12), 'part-door')
    expectVecClose(authored.position, { x: 5, y: 2, z: 3 })

    const held = requirePose(sampleClipPose(tracks, 18.5), 'part-door')
    expectVecClose(held.position, { x: 5, y: 2, z: 3 })
    expectVecClose(
      requirePose(sampleClipPose(tracks, 24), 'part-door').position,
      { x: 5, y: 2, z: 3 },
    )
  })

  it('starts a single key after zero at rest and holds it through the end', () => {
    const document = documentWithRest({ x: 2, y: 0, z: 0 })
    const clip = clipWith([key(12, { x: 6, y: 0, z: 0 })])

    const tracks = resolveClipTracks(document, clip)
    expectVecClose(
      requirePose(sampleClipPose(tracks, 0), 'part-door').position,
      { x: 2, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 6), 'part-door').position,
      { x: 4, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 12), 'part-door').position,
      { x: 6, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 24), 'part-door').position,
      { x: 6, y: 0, z: 0 },
    )
  })

  it('keeps an authored frame-zero pose instead of the rest transform', () => {
    const document = documentWithRest({ x: 100, y: 0, z: 0 })
    const clip = clipWith([
      key(0, { x: 9, y: 0, z: 0 }),
      key(12, { x: 3, y: 0, z: 0 }),
    ])

    const tracks = resolveClipTracks(document, clip)
    expect(tracks[0].keys[0].frame).toBe(0)
    expectVecClose(
      requirePose(sampleClipPose(tracks, 0), 'part-door').position,
      { x: 9, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 6), 'part-door').position,
      { x: 6, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 24), 'part-door').position,
      { x: 3, y: 0, z: 0 },
    )
  })

  it('takes the shortest path for sign-equivalent rotations', () => {
    const document = documentWithRest()
    const quarterTurn = rotationY(90)
    const negated = {
      x: -quarterTurn.x,
      y: -quarterTurn.y,
      z: -quarterTurn.z,
      w: -quarterTurn.w,
    }
    const clip = clipWith([key(0, undefined, IDENTITY), key(24, undefined, negated)])

    const tracks = resolveClipTracks(document, clip)
    const first = tracks[0].keys[0].rotation
    const last = tracks[0].keys[tracks[0].keys.length - 1].rotation
    expect(
      first.x * last.x +
        first.y * last.y +
        first.z * last.z +
        first.w * last.w,
    ).toBeGreaterThan(0)

    const halfway = requirePose(sampleClipPose(tracks, 12), 'part-door')
    expectRotationClose(halfway.rotation, rotationY(45))
  })

  it('follows a full turn through intermediate keys instead of collapsing it', () => {
    const document = documentWithRest()
    const clip = clipWith(
      [
        key(0, undefined, rotationY(0)),
        key(8, undefined, rotationY(90)),
        key(16, undefined, rotationY(180)),
        key(24, undefined, rotationY(270)),
        key(32, undefined, rotationY(360)),
      ],
      32,
    )

    const tracks = resolveClipTracks(document, clip)
    expectRotationClose(
      requirePose(sampleClipPose(tracks, 4), 'part-door').rotation,
      rotationY(45),
    )
    expectRotationClose(
      requirePose(sampleClipPose(tracks, 12), 'part-door').rotation,
      rotationY(135),
    )
    expectRotationClose(
      requirePose(sampleClipPose(tracks, 20), 'part-door').rotation,
      rotationY(225),
    )
    expectRotationClose(
      requirePose(sampleClipPose(tracks, 28), 'part-door').rotation,
      rotationY(315),
    )
    expectRotationClose(
      requirePose(sampleClipPose(tracks, 32), 'part-door').rotation,
      rotationY(360),
    )
  })

  it('leaves nodes without keys out of the pose map', () => {
    const document = documentWithRest({ x: 4, y: 0, z: 0 })
    const clip: AnimationClip = {
      id: 'clip-empty',
      name: 'Empty',
      endFrame: 24,
      loop: false,
      tracks: [],
    }

    const tracks = resolveClipTracks(document, clip)
    const poses = sampleClipPose(tracks, 12)

    expect(tracks).toEqual([])
    expect(poses.size).toBe(0)
  })

  it('clamps outside the explicit boundaries and accepts fractional frames', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = clipWith([key(12, { x: 5, y: 0, z: 0 })])

    const tracks = resolveClipTracks(document, clip)
    expectVecClose(
      requirePose(sampleClipPose(tracks, -4), 'part-door').position,
      { x: 1, y: 0, z: 0 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 40.25), 'part-door').position,
      { x: 5, y: 0, z: 0 },
    )
  })

  it('inherits the node rest scale for keys without scale', () => {
    const restScale = { x: 2, y: 3, z: 4 }
    const document = documentWithRest(undefined, undefined, restScale)
    const clip = clipWith([
      key(6, { x: 0, y: 1, z: 0 }),
      key(12, { x: 0, y: 2, z: 0 }),
    ])

    const tracks = resolveClipTracks(document, clip)
    for (const stored of tracks[0].keys) {
      expect(stored.scale).toBeDefined()
      expectVecClose(stored.scale as Vec3, restScale)
    }

    for (const frame of [0, 6, 9, 24]) {
      expectVecClose(
        requirePose(sampleClipPose(tracks, frame), 'part-door').scale as Vec3,
        restScale,
      )
    }
  })

  it('lerps authored key scale component-wise without changing rotation or position semantics', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 }, undefined, {
      x: 9,
      y: 9,
      z: 9,
    })
    const clip = clipWith([
      key(0, { x: 1, y: 0, z: 0 }, IDENTITY, { x: 1, y: 1, z: 1 }),
      key(24, { x: 5, y: 0, z: 0 }, rotationY(90), { x: 3, y: 5, z: 9 }),
    ])

    const tracks = resolveClipTracks(document, clip)

    const zero = requirePose(sampleClipPose(tracks, 0), 'part-door')
    expectVecClose(zero.position, { x: 1, y: 0, z: 0 })
    expectVecClose(zero.scale as Vec3, { x: 1, y: 1, z: 1 })

    const six = requirePose(sampleClipPose(tracks, 6), 'part-door')
    expectVecClose(six.position, { x: 2, y: 0, z: 0 })
    expectVecClose(six.scale as Vec3, { x: 1.5, y: 2, z: 3 })

    const twelve = requirePose(sampleClipPose(tracks, 12), 'part-door')
    expectVecClose(twelve.position, { x: 3, y: 0, z: 0 })
    expectVecClose(twelve.scale as Vec3, { x: 2, y: 3, z: 5 })
    expectRotationClose(twelve.rotation, rotationY(45))

    const end = requirePose(sampleClipPose(tracks, 24), 'part-door')
    expectVecClose(end.position, { x: 5, y: 0, z: 0 })
    expectVecClose(end.scale as Vec3, { x: 3, y: 5, z: 9 })
  })

  it('holds authored scale after the last key and uses rest scale before a late first key', () => {
    const document = documentWithRest(undefined, undefined, { x: 4, y: 4, z: 4 })
    const clip = clipWith([
      key(12, { x: 0, y: 0, z: 0 }, IDENTITY, { x: 2, y: 2, z: 2 }),
    ])

    const tracks = resolveClipTracks(document, clip)

    expectVecClose(
      requirePose(sampleClipPose(tracks, 0), 'part-door').scale as Vec3,
      { x: 4, y: 4, z: 4 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 6), 'part-door').scale as Vec3,
      { x: 3, y: 3, z: 3 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 12), 'part-door').scale as Vec3,
      { x: 2, y: 2, z: 2 },
    )
    expectVecClose(
      requirePose(sampleClipPose(tracks, 24), 'part-door').scale as Vec3,
      { x: 2, y: 2, z: 2 },
    )
  })

  it('does not mutate authored clips and never publishes a session revision', () => {
    const document = documentWithRest({ x: 0.5, y: 0, z: 0 })
    const session = new EditorSession(document)
    expect(
      session.apply(
        createClipEdit({ id: 'clip-open', name: 'Open', endFrame: 24 }),
      ),
    ).toBe(true)
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', key(12, { x: 2, y: 0, z: 0 })),
      ),
    ).toBe(true)

    const clip = session.document.clips[0]
    const before = structuredClone(clip)
    const revision = session.revision
    const snapshot = session.document

    const tracks = resolveClipTracks(snapshot, clip)
    for (let frame = 0; frame <= 24; frame += 0.25) {
      sampleClipPose(tracks, frame)
    }

    expect(session.revision).toBe(revision)
    expect(session.document).toBe(snapshot)
    expect(clip).toEqual(before)
  })
})

describe('evaluateLoopClosure', () => {
  function loopingClip(keys: PoseKey[], endFrame = 24): AnimationClip {
    return { ...clipWith(keys, endFrame), loop: true }
  }

  it('reports a closed loop for matching position, rotation and scale', () => {
    const document = documentWithRest({ x: 1, y: 2, z: 3 })
    const clip = loopingClip([
      key(0, { x: 1, y: 2, z: 3 }, IDENTITY, { x: 1, y: 1, z: 1 }),
      key(12, { x: 4, y: 2, z: 3 }, rotationY(180), { x: 2, y: 2, z: 2 }),
      key(24, { x: 1, y: 2, z: 3 }, rotationY(360), { x: 1, y: 1, z: 1 }),
    ])

    const report = evaluateLoopClosure(document, clip)

    expect(report).toEqual({ loop: true, closed: true, mismatches: [] })
  })

  it('names an open position seam on a looping clip', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = loopingClip([
      key(0, { x: 1, y: 0, z: 0 }),
      key(24, { x: 3, y: 0, z: 0 }),
    ])

    expect(evaluateLoopClosure(document, clip)).toEqual({
      loop: true,
      closed: false,
      mismatches: [
        {
          nodeId: 'part-door',
          nodeName: 'Door',
          position: true,
          rotation: false,
          scale: false,
        },
      ],
    })
  })

  it('detects an open rotation seam', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = loopingClip([
      key(0, { x: 1, y: 0, z: 0 }, IDENTITY),
      key(24, { x: 1, y: 0, z: 0 }, rotationY(90)),
    ])

    const report = evaluateLoopClosure(document, clip)

    expect(report.closed).toBe(false)
    expect(report.mismatches[0]).toMatchObject({
      nodeId: 'part-door',
      nodeName: 'Door',
      position: false,
      rotation: true,
      scale: false,
    })
  })

  it('detects an open scale seam', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = loopingClip([
      key(0, { x: 1, y: 0, z: 0 }, IDENTITY, { x: 1, y: 1, z: 1 }),
      key(24, { x: 1, y: 0, z: 0 }, IDENTITY, { x: 2, y: 1, z: 1 }),
    ])

    const report = evaluateLoopClosure(document, clip)

    expect(report.closed).toBe(false)
    expect(report.mismatches[0]).toMatchObject({
      position: false,
      rotation: false,
      scale: true,
    })
  })

  it('compares the held final pose when the end frame has no key', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = loopingClip([
      key(0, { x: 1, y: 0, z: 0 }),
      key(12, { x: 2, y: 0, z: 0 }),
    ])

    const report = evaluateLoopClosure(document, clip)

    expect(report.closed).toBe(false)
    expect(report.mismatches[0]).toMatchObject({
      nodeId: 'part-door',
      position: true,
    })
  })

  it('uses the rest pose for a missing frame-zero key', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = loopingClip([
      key(12, { x: 2, y: 0, z: 0 }),
      key(24, { x: 2, y: 0, z: 0 }),
    ])

    const report = evaluateLoopClosure(document, clip)

    expect(report.closed).toBe(false)
    expect(report.mismatches[0]).toMatchObject({
      nodeId: 'part-door',
      position: true,
      rotation: false,
      scale: false,
    })

    const restClosed = loopingClip([
      key(12, { x: 1, y: 0, z: 0 }),
      key(24, { x: 1, y: 0, z: 0 }),
    ])
    expect(evaluateLoopClosure(document, restClosed)).toEqual({
      loop: true,
      closed: true,
      mismatches: [],
    })
  })

  it('leaves non-loop clips measurable without reporting loop playback', () => {
    const document = documentWithRest({ x: 1, y: 0, z: 0 })
    const clip = clipWith([
      key(0, { x: 1, y: 0, z: 0 }),
      key(24, { x: 2, y: 0, z: 0 }),
    ])

    expect(evaluateLoopClosure(document, clip)).toMatchObject({
      loop: false,
      closed: false,
    })
  })
})

describe('localPosesEqual', () => {
  const restScale = { x: 1, y: 2, z: 3 }
  const base: LocalPose = {
    position: { x: 1, y: 0, z: 0 },
    rotation: { ...IDENTITY },
    scale: { ...restScale },
  }

  it('treats negated quaternions and omitted scale as the same pose', () => {
    expect(
      localPosesEqual(
        base,
        {
          position: { x: 1, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: -1 },
        },
        restScale,
      ),
    ).toBe(true)
  })

  it('detects position, rotation and scale changes', () => {
    expect(
      localPosesEqual(base, { ...base, position: { x: 2, y: 0, z: 0 } }, restScale),
    ).toBe(false)
    expect(
      localPosesEqual(base, { ...base, rotation: rotationY(90) }, restScale),
    ).toBe(false)
    expect(
      localPosesEqual(
        base,
        { ...base, scale: { x: 9, y: 2, z: 3 } },
        restScale,
      ),
    ).toBe(false)
  })
})

describe('camera animation tracks (FL8.10)', () => {
  function cameraDocument(projection: 'perspective' | 'orthographic' = 'perspective'): ProjectDocument {
    return createProject({
      cameras: [
        {
          id: 'camera-hero',
          name: 'Hero',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection,
          ...(projection === 'perspective'
            ? { fovDegrees: 50 }
            : { orthoHeight: 6 }),
        },
      ],
    })
  }

  function rotationYawPitchRoll(
    yawDegrees: number,
    pitchDegrees: number,
    rollDegrees: number,
  ): Quaternion {
    const half = (degrees: number): number => (degrees * Math.PI) / 180 / 2
    const sy = Math.sin(half(yawDegrees))
    const cy = Math.cos(half(yawDegrees))
    const sp = Math.sin(half(pitchDegrees))
    const cp = Math.cos(half(pitchDegrees))
    const sr = Math.sin(half(rollDegrees))
    const cr = Math.cos(half(rollDegrees))
    const qy = { x: 0, y: sy, z: 0, w: cy }
    const qx = { x: sp, y: 0, z: 0, w: cp }
    const qz = { x: 0, y: 0, z: sr, w: cr }
    const mul = (a: Quaternion, b: Quaternion): Quaternion => ({
      x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    })
    return mul(mul(qy, qx), qz)
  }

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

  function clipWithCamera(
    keys: CameraPoseKey[],
    endFrame = 24,
    cameraTracks: CameraAnimationTrack[] = [{ cameraId: 'camera-hero', keys }],
  ): AnimationClip {
    return {
      id: 'clip-camera',
      name: 'Camera move',
      endFrame,
      loop: false,
      tracks: [],
      cameraTracks,
    }
  }

  it('holds outside the keyed range and interpolates linear eye, focus, lens, shift and rotation', () => {
    const document = cameraDocument()
    const clip = clipWithCamera([
      cameraKey(6, {
        shift: { x: 0, y: 0 },
      }),
      cameraKey(18, {
        eye: { x: 4, y: 4, z: 6 },
        focus: 14,
        fovDegrees: 70,
        shift: { x: 0.2, y: -0.1 },
      }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    expect(tracks).toHaveLength(1)
    expect(tracks[0].projection).toBe('perspective')
    expect(tracks[0].keys.map((key) => key.frame)).toEqual([6, 18])

    const before = sampleCameraPose(tracks, 'camera-hero', 0)!
    expect(before.eye).toEqual({ x: 0, y: 2, z: 10 })
    expect(before.focus).toBe(10)
    expect(before.fovDegrees).toBe(50)

    const after = sampleCameraPose(tracks, 'camera-hero', 24)!
    expect(after.eye).toEqual({ x: 4, y: 4, z: 6 })
    expect(after.focus).toBe(14)
    expect(after.fovDegrees).toBe(70)

    const middle = sampleCameraPose(tracks, 'camera-hero', 12)!
    expect(middle.eye.x).toBeCloseTo(2, 10)
    expect(middle.eye.y).toBeCloseTo(3, 10)
    expect(middle.eye.z).toBeCloseTo(8, 10)
    expect(middle.focus).toBeCloseTo(12, 10)
    expect(middle.fovDegrees).toBeCloseTo(60, 10)
    expect(middle.shift.x).toBeCloseTo(0.1, 10)
    expect(middle.shift.y).toBeCloseTo(-0.05, 10)
    expect(middle.target.x).toBeCloseTo(2, 10)
    expect(middle.target.y).toBeCloseTo(3, 10)
    expect(middle.target.z).toBeCloseTo(-4, 10)
    expect(middle.up.x).toBeCloseTo(0, 10)
    expect(middle.up.y).toBeCloseTo(1, 10)
    expect(middle.up.z).toBeCloseTo(0, 10)
  })

  it('applies outgoing hold before interpolation and eased smoothstep', () => {
    const document = cameraDocument()
    const clip = clipWithCamera([
      cameraKey(0, { hold: 6, easing: 'eased', fovDegrees: 40 }),
      cameraKey(24, { fovDegrees: 80, eye: { x: 8, y: 2, z: 10 } }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    const held = sampleCameraPose(tracks, 'camera-hero', 4)!
    expect(held.eye).toEqual({ x: 0, y: 2, z: 10 })
    expect(held.fovDegrees).toBe(40)

    const midpoint = sampleCameraPose(tracks, 'camera-hero', 15)!
    expect(midpoint.eye.x).toBeCloseTo(4, 10)
    expect(midpoint.fovDegrees).toBeCloseTo(60, 10)

    const quarter = sampleCameraPose(tracks, 'camera-hero', 10.5)!
    expect(quarter.eye.x).toBeCloseTo(8 * 0.15625, 10)
    expect(quarter.fovDegrees).toBeCloseTo(40 + 40 * 0.15625, 10)
  })

  it('clamps an outgoing hold to the next key and supports linear easing', () => {
    const document = cameraDocument()
    const clip = clipWithCamera([
      cameraKey(0, { hold: 99, easing: 'linear', fovDegrees: 40 }),
      cameraKey(12, { fovDegrees: 60, eye: { x: 6, y: 2, z: 10 } }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    const atHold = sampleCameraPose(tracks, 'camera-hero', 12)!
    expect(atHold.eye.x).toBeCloseTo(6, 10)
    expect(atHold.fovDegrees).toBe(60)
    expect(sampleCameraPose(tracks, 'camera-hero', 6)!.eye.x).toBe(0)
  })

  it('uses shortest-arc slerp and converts rolled local up to target/up', () => {
    const document = cameraDocument()
    const end = rotationYawPitchRoll(90, 0, 0)
    const negatedEnd = { x: -end.x, y: -end.y, z: -end.z, w: -end.w }
    const clip = clipWithCamera([
      cameraKey(0, { rotation: { ...IDENTITY } }),
      cameraKey(24, { rotation: negatedEnd }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    const first = tracks[0].keys[0].rotation
    const last = tracks[0].keys[1].rotation
    expect(
      first.x * last.x + first.y * last.y + first.z * last.z + first.w * last.w,
    ).toBeGreaterThan(0)

    const midpoint = sampleCameraPose(tracks, 'camera-hero', 12)!
    const expectedHalf = rotationYawPitchRoll(45, 0, 0)
    const dot =
      midpoint.rotation.x * expectedHalf.x +
      midpoint.rotation.y * expectedHalf.y +
      midpoint.rotation.z * expectedHalf.z +
      midpoint.rotation.w * expectedHalf.w
    expect(Math.abs(dot)).toBeCloseTo(1, 10)

    // A 30-degree roll about local Z rotates +Y to (-sin, cos, 0); at the
    // midpoint the up vector reflects a 15-degree roll while forward stays -Z.
    const rollEnd = rotationYawPitchRoll(0, 0, 30)
    const rollClip = clipWithCamera([
      cameraKey(0, { rotation: { ...IDENTITY } }),
      cameraKey(24, { rotation: rollEnd }),
    ])
    const rolled = sampleCameraPose(resolveCameraTracks(document, rollClip), 'camera-hero', 12)!
    expect(rolled.up.x).toBeCloseTo(-Math.sin((15 * Math.PI) / 180), 10)
    expect(rolled.up.y).toBeCloseTo(Math.cos((15 * Math.PI) / 180), 10)
    expect(rolled.up.z).toBeCloseTo(0, 10)
    expect(rolled.target.x - rolled.eye.x).toBeCloseTo(0, 10)
    expect(rolled.target.y - rolled.eye.y).toBeCloseTo(0, 10)
    expect(rolled.target.z - rolled.eye.z).toBeCloseTo(-rolled.focus, 10)
    expect(
      Math.hypot(rolled.up.x, rolled.up.y, rolled.up.z),
    ).toBeCloseTo(1, 10)
  })

  it('samples out of order identically and returns null for unkeyed cameras', () => {
    const document = cameraDocument()
    const clip = clipWithCamera([
      cameraKey(0, { fovDegrees: 40 }),
      cameraKey(12, { fovDegrees: 60, eye: { x: 4, y: 2, z: 10 } }),
      cameraKey(24, { fovDegrees: 50, eye: { x: 0, y: 2, z: 6 } }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    const ordered = [0, 6, 12, 18, 24].map((frame) =>
      sampleClipCamera(document, clip, 'camera-hero', frame),
    )
    const reversed = [24, 18, 12, 6, 0].map((frame) =>
      sampleClipCamera(document, clip, 'camera-hero', frame),
    )
    expect(reversed.slice().reverse()).toEqual(ordered)
    expect(sampleCameraPose(tracks, 'camera-other', 0)).toBeNull()
    expect(sampleClipCamera(document, clip, 'camera-other', 0)).toBeNull()
  })

  it('supports orthographic lens keys and rejects projection mismatches', () => {
    const document = cameraDocument('orthographic')
    const clip = clipWithCamera([
      cameraKey(0, {
        fovDegrees: undefined,
        orthoHeight: 8,
      }),
      cameraKey(24, {
        fovDegrees: undefined,
        orthoHeight: 4,
      }),
    ])
    const tracks = resolveCameraTracks(document, clip)
    expect(tracks[0].keys[0].orthoHeight).toBe(8)
    const middle = sampleCameraPose(tracks, 'camera-hero', 12)!
    expect(middle.projection).toBe('orthographic')
    expect(middle.orthoHeight).toBeCloseTo(6, 10)
    expect(middle.fovDegrees).toBeNull()

    const mismatch = clipWithCamera([
      cameraKey(0, { fovDegrees: 50, orthoHeight: 8 }),
    ])
    expect(() => resolveCameraTracks(document, mismatch)).toThrow(
      /orthographic.*fovDegrees|fovDegrees.*orthographic/i,
    )
    const perspectiveMismatch = clipWithCamera([
      cameraKey(0, { fovDegrees: undefined, orthoHeight: 8 }),
    ])
    expect(() =>
      resolveCameraTracks(cameraDocument('perspective'), perspectiveMismatch),
    ).toThrow(/perspective.*orthoHeight|orthoHeight.*perspective/i)
  })

  it('rejects empty, duplicate and out-of-range camera keys', () => {
    const document = cameraDocument()
    expect(() =>
      resolveCameraTracks(
        document,
        clipWithCamera([], 24, [{ cameraId: 'camera-hero', keys: [] }]),
      ),
    ).toThrow(/empty camera track/i)
    expect(() =>
      resolveCameraTracks(
        document,
        clipWithCamera([cameraKey(12), cameraKey(12)]),
      ),
    ).toThrow(/repeats frame 12/i)
    expect(() =>
      resolveCameraTracks(document, clipWithCamera([cameraKey(25)])),
    ).toThrow(/outside 0-24/i)
  })
})
