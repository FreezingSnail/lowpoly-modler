/**
 * Deterministic animated export fixture for the glTF compatibility gate.
 *
 * The asset is a painted base plus a hinged door. The hinge group has an
 * off-centre pivot and the door part is offset from that pivot, so playback
 * exercises a fixed-offset contents node. Two clips target stable document
 * node ids: one intended loop and one one-shot. The asset root stays still and
 * a parent carriage moves below it.
 */

import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type Face,
  type Mesh,
  type MappedFace,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimatedClip, AnimatedPoseKey } from './exportGlb'

export const ANIMATION_FIXTURE_TEXTURE_ID = 'texture-animated-fixture'
export const ANIMATION_FIXTURE_TEXTURE_SIZE = 8

export const ANIMATION_FIXTURE_NODE_IDS = {
  fixture: 'group-fixture',
  base: 'part-base',
  carriage: 'group-carriage',
  hinge: 'group-hinge',
  door: 'part-door',
} as const

export const ANIMATION_FIXTURE_CLIP_NAMES = {
  loop: 'Hinge Loop',
  swing: 'Hinge Swing',
} as const

export const ANIMATION_FIXTURE_SAMPLE_TIMES = {
  loop: [0, 0.25, 0.5, 1] as const,
  swing: [0, 0.25, 1] as const,
}

/** Contract tolerances used by this small fixture. */
export const ANIMATION_FIXTURE_TOLERANCES = {
  metres: 0.001,
  degrees: 0.1,
  seconds: 0.001,
} as const

const QUAD_UVS = [
  { u: 0, v: 0 },
  { u: 1, v: 0 },
  { u: 1, v: 1 },
  { u: 0, v: 1 },
] as const

/** Distinct 2x2 colour quadrants so UV flips or resampling are visible. */
export function createFixtureTexturePixels(): Uint8Array {
  const size = ANIMATION_FIXTURE_TEXTURE_SIZE
  const pixels = new Uint8Array(size * size * 4)

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4
      const right = x >= size / 2
      const bottom = y >= size / 2
      let color: readonly [number, number, number, number]
      if (!right && !bottom) {
        color = [220, 40, 40, 255]
      } else if (right && !bottom) {
        color = [40, 190, 70, 255]
      } else if (!right && bottom) {
        color = [40, 80, 220, 255]
      } else {
        color = [235, 215, 60, 255]
      }
      pixels.set(color, offset)
    }
  }

  return pixels
}

function paintBox(idPrefix: string): Mesh {
  const mesh = createBoxMesh({ idPrefix })
  const faces = mesh.faces.map((face): Face => {
    if (face.vertexIds.length !== 4) {
      throw new Error('animation fixture expects four-corner box faces')
    }
    const mapped: MappedFace = {
      ...face,
      textureId: ANIMATION_FIXTURE_TEXTURE_ID,
      slot: 0,
      uvs: QUAD_UVS.map((uv) => ({ ...uv })),
    }
    return mapped
  })
  return { vertices: mesh.vertices, faces }
}

function makeTransform(
  position: Vec3,
  overrides: Partial<Omit<Transform, 'position'>> = {},
): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    ...overrides,
  }
}

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

export interface AnimationFixture {
  document: ProjectDocument
  clips: AnimatedClip[]
}

/** Build the two-part painted fixture and its two in-memory resolved clips. */
export function createAnimationFixture(): AnimationFixture {
  const fixture = createGroup({
    id: ANIMATION_FIXTURE_NODE_IDS.fixture,
    name: 'Fixture',
  })

  const base = createPart({
    id: ANIMATION_FIXTURE_NODE_IDS.base,
    name: 'Base',
    parentGroupId: fixture.id,
    transform: makeTransform({ x: 0, y: 0.5, z: 0 }),
    mesh: paintBox('part-base'),
  })

  const carriage = createGroup({
    id: ANIMATION_FIXTURE_NODE_IDS.carriage,
    name: 'Carriage',
    parentGroupId: fixture.id,
  })

  const hinge = createGroup({
    id: ANIMATION_FIXTURE_NODE_IDS.hinge,
    name: 'Hinge',
    parentGroupId: carriage.id,
    transform: makeTransform(
      { x: 0.5, y: 0.5, z: 0 },
      { pivot: { x: 0.5, y: 0, z: 0 } },
    ),
  })

  const door = createPart({
    id: ANIMATION_FIXTURE_NODE_IDS.door,
    name: 'Door',
    parentGroupId: hinge.id,
    transform: makeTransform({ x: 1, y: 0, z: 0 }),
    mesh: paintBox('part-door'),
  })

  const document = createProject({
    id: 'project-animation-fixture',
    name: 'Animated fixture',
    groups: [fixture, carriage, hinge],
    parts: [base, door],
    textures: [
      {
        id: ANIMATION_FIXTURE_TEXTURE_ID,
        ownerPartId: base.id,
        width: ANIMATION_FIXTURE_TEXTURE_SIZE,
        height: ANIMATION_FIXTURE_TEXTURE_SIZE,
        pixels: createFixtureTexturePixels(),
      },
    ],
  })

  const hingePosition: Vec3 = { x: 0.5, y: 0.5, z: 0 }
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  const key = (time: number, carriageX: number): AnimatedPoseKey => ({
    time,
    position: { x: carriageX, y: 0, z: 0 },
    rotation: { ...identity },
  })

  const hingeKey = (
    time: number,
    hingeDegrees: number,
  ): AnimatedPoseKey => ({
    time,
    position: { ...hingePosition },
    rotation: rotationY(hingeDegrees),
  })

  const swing: AnimatedClip = {
    name: ANIMATION_FIXTURE_CLIP_NAMES.swing,
    tracks: [
      {
        nodeId: carriage.id,
        keys: [key(0, 0), key(1, 0.2)],
      },
      {
        nodeId: hinge.id,
        keys: [hingeKey(0, 0), hingeKey(1, -90)],
      },
    ],
  }

  const loop: AnimatedClip = {
    name: ANIMATION_FIXTURE_CLIP_NAMES.loop,
    tracks: [
      {
        nodeId: carriage.id,
        keys: [key(0, 0), key(0.5, 0.2), key(1, 0)],
      },
      {
        nodeId: hinge.id,
        keys: [hingeKey(0, 0), hingeKey(0.5, -45), hingeKey(1, 0)],
      },
    ],
  }

  return { document, clips: [loop, swing] }
}

export interface FixtureMotionSample {
  clipName: string
  time: number
  carriageX: number
  hingeDegrees: number
  hingeOrigin: Vec3
  doorOrigin: Vec3
  doorRotation: Quaternion
}

interface MotionKey {
  time: number
  carriageX: number
  degrees: number
}

const MOTION_KEYS: Record<string, readonly MotionKey[]> = {
  [ANIMATION_FIXTURE_CLIP_NAMES.swing]: [
    { time: 0, carriageX: 0, degrees: 0 },
    { time: 1, carriageX: 0.2, degrees: -90 },
  ],
  [ANIMATION_FIXTURE_CLIP_NAMES.loop]: [
    { time: 0, carriageX: 0, degrees: 0 },
    { time: 0.5, carriageX: 0.2, degrees: -45 },
    { time: 1, carriageX: 0, degrees: 0 },
  ],
}

/**
 * Analytic expected motion for conformance checks. Position keys interpolate
 * linearly and this fixture's rotations all lie on one axis, so slerp equals
 * degree interpolation.
 */
export function sampleFixtureMotion(
  clipName: string,
  time: number,
): FixtureMotionSample {
  const keys = MOTION_KEYS[clipName]
  if (keys === undefined) {
    throw new Error(`Unknown fixture clip "${clipName}"`)
  }

  const clamped = Math.min(Math.max(time, keys[0].time), keys[keys.length - 1].time)
  let lower = keys[0]
  let upper = keys[keys.length - 1]
  for (let index = 0; index < keys.length - 1; index += 1) {
    if (clamped >= keys[index].time && clamped <= keys[index + 1].time) {
      lower = keys[index]
      upper = keys[index + 1]
      break
    }
  }

  const span = upper.time - lower.time
  const blend = span === 0 ? 0 : (clamped - lower.time) / span
  const carriageX = lower.carriageX + (upper.carriageX - lower.carriageX) * blend
  const degrees = lower.degrees + (upper.degrees - lower.degrees) * blend
  const radians = (degrees * Math.PI) / 180

  return {
    clipName,
    time,
    carriageX,
    hingeDegrees: degrees,
    hingeOrigin: { x: carriageX + 0.5, y: 0.5, z: 0 },
    doorOrigin: {
      x: carriageX + 0.5 + 0.5 * Math.cos(radians),
      y: 0.5,
      z: -0.5 * Math.sin(radians),
    },
    doorRotation: rotationY(degrees),
  }
}
