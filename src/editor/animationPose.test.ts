import { describe, expect, it } from 'vitest'
import type { AnimationClip, PoseKey } from './animationTypes'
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
  resolveClipTracks,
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
