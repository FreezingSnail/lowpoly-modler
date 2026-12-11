/**
 * Deterministic fixtures for the editor-to-Godot animation workflows
 * (lowpoly-modler-kbu.6).
 *
 * Two editable projects cover every workflow in the detailed design:
 *
 * - `createShowcaseDocument` — ordinary (non-rig) animation exported as one
 *   bundled model GLB: a chest whose lid swings about an off-centre hinge
 *   pivot, a rigid robot whose nested leg pivots and body are keyed in one
 *   walk clip, and a whole-object bob-and-spin group.
 * - `createCarDocument` — a Shared Rig (`car`) with a wheel and a door
 *   pivot. Variant `a` is the master; variant `b` keeps every control's rest
 *   transform but changes the meshes (cylinder wheel, resized/renamed door,
 *   extra spoiler), so one animation-library GLB must play on both.
 * - `createCarDslCommands` — the same car authored through the edit DSL in
 *   one mixed batch (groups, group pivots, parts, rig capture, clips, keys).
 *   The vitest suite applies it through the live editor API and compares the
 *   resulting revision-pinned exports against the programmatic car.
 *
 * Pivot compensation note: a group's stored `position` is its carrier
 * origin. When a pivot `p` is set, the editor compensates the position by
 * `+p` (identity rotation/scale here) so the contents keep their world
 * placement. The programmatic documents below store the compensated
 * positions directly; the DSL batch creates each group at the uncompensated
 * position and then sends `set-group-pivot`, landing on the same values.
 * Every clip key therefore uses the compensated carrier position.
 *
 * All clips run at the editor's fixed 24 fps with frames `0..24`, i.e. a
 * 1.000 s duration in exported GLBs and in Godot.
 */

import {
  createGroup,
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'

/** Conformance tolerances from the detailed design (§ Godot). */
export const GODOT_WORKFLOW_TOLERANCES = {
  metres: 0.001,
  degrees: 0.1,
  seconds: 0.001,
  scale: 0.001,
} as const

export const SHOWCASE_CLIP_NAMES = {
  chest: 'ChestOpen',
  walk: 'Walk',
  bob: 'BobSpin',
} as const

export const CAR_CLIP_NAMES = {
  drive: 'Drive',
  door: 'DoorOpen',
} as const

export const CAR_CLIP_IDS = {
  drive: 'clip-drive',
  door: 'clip-door-open',
} as const

/** Canonical exported carrier paths of the `car` shared rig, in tree order. */
export const CAR_RIG_PATHS = [
  'car_Rig/car_Pivot',
  'car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot',
  'car_Rig/car_Pivot/car_Contents/driver_door_Pivot',
] as const

export const CAR_PIVOT_NAMES = [
  'car_Pivot',
  'front_left_wheel_Pivot',
  'driver_door_Pivot',
] as const

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function rotX(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) }
}

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function rotZ(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) }
}

function tf(
  position: Vec3,
  overrides: Partial<Omit<Transform, 'position'>> = {},
): Transform {
  return { ...createIdentityTransform(), position: { ...position }, ...overrides }
}

interface KeySpec {
  frame: number
  position: Vec3
  rotation: Quaternion
}

function keys(specs: readonly KeySpec[]) {
  return specs.map((spec) => ({
    frame: spec.frame,
    position: { ...spec.position },
    rotation: { ...spec.rotation },
  }))
}

// ---------------------------------------------------------------------------
// Showcase: chest hinge + rigid robot walk + whole-object bob and spin.
// ---------------------------------------------------------------------------

export const SHOWCASE_NODE_IDS = {
  chest: 'g-chest',
  lid: 'g-chest-lid',
  robot: 'g-robot',
  robotBody: 'g-robot-body',
  thighL: 'g-thigh-l',
  shinL: 'g-shin-l',
  thighR: 'g-thigh-r',
  shinR: 'g-shin-r',
  bobber: 'g-bobber',
} as const

/** Compensated carrier positions the showcase keys are authored against. */
export const SHOWCASE_REST = {
  lid: { x: 0, y: 0.9, z: 0 },
  robotBody: { x: 0, y: 1.2, z: 0 },
  thighL: { x: 0.2, y: -0.2, z: 0 },
  shinL: { x: 0, y: -0.6, z: 0 },
  thighR: { x: -0.2, y: -0.2, z: 0 },
  shinR: { x: 0, y: -0.6, z: 0 },
  bobber: { x: -2.5, y: 0.5, z: 0 },
} as const

export function createShowcaseDocument(): ProjectDocument {
  const ids = SHOWCASE_NODE_IDS
  const groups = [
    createGroup({
      id: ids.chest,
      name: 'Chest',
      transform: tf({ x: 0, y: 0.4, z: 0 }),
    }),
    createGroup({
      id: ids.lid,
      name: 'Chest Lid',
      parentGroupId: ids.chest,
      transform: tf(SHOWCASE_REST.lid, { pivot: { x: -0.5, y: 0, z: 0 } }),
    }),
    createGroup({
      id: ids.robot,
      name: 'Robot',
      transform: tf({ x: 2.5, y: 0, z: 0 }),
    }),
    createGroup({
      id: ids.robotBody,
      name: 'Robot Body',
      parentGroupId: ids.robot,
      transform: tf(SHOWCASE_REST.robotBody),
    }),
    createGroup({
      id: ids.thighL,
      name: 'Left Thigh',
      parentGroupId: ids.robotBody,
      transform: tf(SHOWCASE_REST.thighL, { pivot: { x: 0, y: 0.3, z: 0 } }),
    }),
    createGroup({
      id: ids.shinL,
      name: 'Left Shin',
      parentGroupId: ids.thighL,
      transform: tf(SHOWCASE_REST.shinL, { pivot: { x: 0, y: 0.15, z: 0 } }),
    }),
    createGroup({
      id: ids.thighR,
      name: 'Right Thigh',
      parentGroupId: ids.robotBody,
      transform: tf(SHOWCASE_REST.thighR, { pivot: { x: 0, y: 0.3, z: 0 } }),
    }),
    createGroup({
      id: ids.shinR,
      name: 'Right Shin',
      parentGroupId: ids.thighR,
      transform: tf(SHOWCASE_REST.shinR, { pivot: { x: 0, y: 0.15, z: 0 } }),
    }),
    createGroup({
      id: ids.bobber,
      name: 'Bobber',
      transform: tf(SHOWCASE_REST.bobber),
    }),
  ]

  const box = (
    id: string,
    name: string,
    parentGroupId: string,
    position: Vec3,
    scale?: Vec3,
  ) =>
    createPrimitivePart({
      id,
      name,
      kind: 'box',
      parentGroupId,
      transform: tf(position, scale === undefined ? {} : { scale: { ...scale } }),
    })

  const parts = [
    box('part-chest-base', 'Chest Base', ids.chest, { x: 0, y: 0.25, z: 0 }, {
      x: 1.2, y: 0.5, z: 0.8,
    }),
    // The lid panel centre sits 0.5 m from the lid group origin; the group
    // pivot (-0.5, 0, 0) puts the hinge on the panel's back edge.
    box('part-chest-lid', 'Chest Lid Panel', ids.lid, { x: 0.5, y: 0.05, z: 0 }, {
      x: 1.2, y: 0.1, z: 0.8,
    }),
    box('part-robot-torso', 'Robot Torso', ids.robotBody, { x: 0, y: 0.3, z: 0 }),
    box('part-thigh-l', 'Left Thigh Panel', ids.thighL, { x: 0, y: -0.3, z: 0 }),
    box('part-shin-l', 'Left Shin Panel', ids.shinL, { x: 0, y: -0.25, z: 0 }),
    box('part-thigh-r', 'Right Thigh Panel', ids.thighR, { x: 0, y: -0.3, z: 0 }),
    box('part-shin-r', 'Right Shin Panel', ids.shinR, { x: 0, y: -0.25, z: 0 }),
    box('part-bobber-cube', 'Bobber Cube', ids.bobber, { x: 0, y: 0, z: 0 }, {
      x: 0.6, y: 0.6, z: 0.6,
    }),
  ]

  const lidPos = SHOWCASE_REST.lid
  const bodyPos = SHOWCASE_REST.robotBody
  const bobPos = SHOWCASE_REST.bobber

  return createProject({
    id: 'project-godot-showcase',
    name: 'Godot Showcase',
    groups,
    parts,
    clips: [
      {
        id: 'clip-chest-open',
        name: SHOWCASE_CLIP_NAMES.chest,
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: ids.lid,
            keys: keys([
              { frame: 0, position: lidPos, rotation: IDENTITY },
              { frame: 24, position: lidPos, rotation: rotY(-70) },
            ]),
          },
        ],
      },
      {
        id: 'clip-walk',
        name: SHOWCASE_CLIP_NAMES.walk,
        endFrame: 24,
        loop: true,
        tracks: [
          {
            nodeId: ids.robotBody,
            keys: keys([
              { frame: 0, position: bodyPos, rotation: IDENTITY },
              { frame: 12, position: { ...bodyPos, y: bodyPos.y + 0.08 }, rotation: IDENTITY },
              { frame: 24, position: bodyPos, rotation: IDENTITY },
            ]),
          },
          {
            nodeId: ids.thighL,
            keys: keys([
              { frame: 0, position: SHOWCASE_REST.thighL, rotation: rotX(-25) },
              { frame: 12, position: SHOWCASE_REST.thighL, rotation: rotX(25) },
              { frame: 24, position: SHOWCASE_REST.thighL, rotation: rotX(-25) },
            ]),
          },
          {
            nodeId: ids.shinL,
            keys: keys([
              { frame: 0, position: SHOWCASE_REST.shinL, rotation: IDENTITY },
              { frame: 12, position: SHOWCASE_REST.shinL, rotation: rotX(35) },
              { frame: 24, position: SHOWCASE_REST.shinL, rotation: IDENTITY },
            ]),
          },
          {
            nodeId: ids.thighR,
            keys: keys([
              { frame: 0, position: SHOWCASE_REST.thighR, rotation: rotX(25) },
              { frame: 12, position: SHOWCASE_REST.thighR, rotation: rotX(-25) },
              { frame: 24, position: SHOWCASE_REST.thighR, rotation: rotX(25) },
            ]),
          },
          {
            nodeId: ids.shinR,
            keys: keys([
              { frame: 0, position: SHOWCASE_REST.shinR, rotation: rotX(35) },
              { frame: 12, position: SHOWCASE_REST.shinR, rotation: IDENTITY },
              { frame: 24, position: SHOWCASE_REST.shinR, rotation: rotX(35) },
            ]),
          },
        ],
      },
      {
        id: 'clip-bob-spin',
        name: SHOWCASE_CLIP_NAMES.bob,
        endFrame: 24,
        loop: true,
        tracks: [
          {
            nodeId: ids.bobber,
            // Intermediate orientation keys: a 0-to-360 pair alone would
            // describe no rotation, so each quarter turn is keyed.
            keys: keys([
              { frame: 0, position: bobPos, rotation: rotY(0) },
              { frame: 6, position: { ...bobPos, y: bobPos.y + 0.15 }, rotation: rotY(90) },
              { frame: 12, position: bobPos, rotation: rotY(180) },
              { frame: 18, position: { ...bobPos, y: bobPos.y + 0.15 }, rotation: rotY(270) },
              { frame: 24, position: bobPos, rotation: rotY(360) },
            ]),
          },
        ],
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// Car: one Shared Rig, two differently meshed model variants, one library.
// ---------------------------------------------------------------------------

export const CAR_REST = {
  car: { x: 1.5, y: 0, z: 0 },
  wheel: { x: 0.8, y: 0.55, z: 0.9 },
  door: { x: -0.3, y: 0.6, z: 1.25 },
} as const

export function createCarDocument(variant: 'a' | 'b'): ProjectDocument {
  const s = variant === 'b' ? '-b' : ''
  const car = `g-car${s}`
  const wheel = `g-wheel${s}`
  const door = `g-door${s}`

  const groups = [
    createGroup({
      id: car,
      name: 'Car',
      transform: tf(CAR_REST.car, { pivot: { x: 0.5, y: 0, z: 0 } }),
    }),
    createGroup({
      id: wheel,
      name: 'Front Left Wheel',
      parentGroupId: car,
      transform: tf(CAR_REST.wheel, { pivot: { x: 0, y: 0.15, z: 0 } }),
    }),
    createGroup({
      id: door,
      name: 'Driver Door',
      parentGroupId: car,
      transform: tf(CAR_REST.door, { pivot: { x: 0, y: 0, z: 0.25 } }),
    }),
  ]

  const bodyPart = createPrimitivePart({
    id: `part-car-body${s}`,
    name: variant === 'b' ? 'Car Body Mesh B' : 'Car Body Mesh',
    kind: 'box',
    parentGroupId: car,
    transform: tf(
      { x: 0, y: 0.3, z: 0 },
      variant === 'b' ? { scale: { x: 2.4, y: 0.7, z: 1.4 } } : { scale: { x: 2, y: 0.6, z: 1.2 } },
    ),
  })

  const wheelPart =
    variant === 'b'
      ? createPrimitivePart({
          id: `part-wheel${s}`,
          name: 'Wheel Mesh B',
          kind: 'cylinder',
          parentGroupId: wheel,
          transform: tf({ x: 0, y: 0, z: 0 }, {
            rotation: rotX(90),
            scale: { x: 0.8, y: 0.35, z: 0.8 },
          }),
        })
      : createPrimitivePart({
          id: `part-wheel${s}`,
          name: 'Wheel Mesh',
          kind: 'box',
          parentGroupId: wheel,
          transform: tf({ x: 0, y: 0, z: 0 }),
        })

  const doorPart = createPrimitivePart({
    id: `part-door${s}`,
    name: variant === 'b' ? 'Door Panel B' : 'Door Mesh',
    kind: 'box',
    parentGroupId: door,
    transform: tf(
      { x: 0.35, y: 0, z: 0 },
      variant === 'b' ? { scale: { x: 1.4, y: 1.2, z: 0.5 } } : {},
    ),
  })

  const parts = [bodyPart, wheelPart, doorPart]
  if (variant === 'b') {
    parts.push(
      createPrimitivePart({
        id: `part-spoiler${s}`,
        name: 'Spoiler',
        kind: 'box',
        parentGroupId: car,
        transform: tf({ x: -0.9, y: 0.8, z: 0 }, { scale: { x: 0.3, y: 0.1, z: 1 } }),
      }),
    )
  }

  const drive = CAR_CLIP_IDS.drive
  const doorClip = CAR_CLIP_IDS.door
  const built = createProject({
    id: `project-car-${variant}`,
    name: 'Car',
    groups,
    parts,
    clips: [
      {
        id: drive,
        name: CAR_CLIP_NAMES.drive,
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: car,
            keys: keys([
              { frame: 0, position: CAR_REST.car, rotation: IDENTITY },
              { frame: 12, position: { ...CAR_REST.car, y: 0.1 }, rotation: IDENTITY },
              { frame: 24, position: CAR_REST.car, rotation: IDENTITY },
            ]),
          },
          {
            nodeId: wheel,
            keys: keys([
              { frame: 0, position: CAR_REST.wheel, rotation: rotZ(0) },
              { frame: 12, position: CAR_REST.wheel, rotation: rotZ(180) },
              { frame: 24, position: CAR_REST.wheel, rotation: rotZ(360) },
            ]),
          },
          {
            nodeId: door,
            keys: keys([
              { frame: 0, position: CAR_REST.door, rotation: IDENTITY },
              { frame: 24, position: CAR_REST.door, rotation: rotY(-45) },
            ]),
          },
        ],
      },
      {
        id: doorClip,
        name: CAR_CLIP_NAMES.door,
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: door,
            keys: keys([
              { frame: 0, position: CAR_REST.door, rotation: IDENTITY },
              { frame: 24, position: CAR_REST.door, rotation: rotY(-60) },
            ]),
          },
        ],
      },
    ],
  })

  return captureSharedRig(built, car, 'car')
}

// ---------------------------------------------------------------------------
// The same car authored through the edit DSL (one mixed batch).
// ---------------------------------------------------------------------------

/**
 * One DSL batch that builds {@link createCarDocument} variant `a` from an
 * empty project: create the nested groups, move their pivots, add the mesh
 * parts, capture the shared rig, then create both clips and key the car,
 * wheel and door controls. Group positions given to `create-group` are the
 * uncompensated positions; `set-group-pivot` compensates them onto
 * {@link CAR_REST}.
 */
export function createCarDslCommands(): Record<string, unknown>[] {
  const idn = { x: 0, y: 0, z: 0, w: 1 }
  const key = (
    clipId: string,
    nodeId: string,
    frame: number,
    position: Vec3,
    rotation: Quaternion = idn,
  ) => ({
    type: 'set-key',
    clipId,
    nodeId,
    frame,
    position: { ...position },
    rotation: { ...rotation },
  })

  return [
    {
      type: 'create-group',
      groupId: 'g-car',
      name: 'Car',
      parentGroupId: null,
      position: { x: 1, y: 0, z: 0 },
    },
    {
      type: 'create-group',
      groupId: 'g-wheel',
      name: 'Front Left Wheel',
      parentGroupId: 'g-car',
      position: { x: 0.8, y: 0.4, z: 0.9 },
    },
    {
      type: 'create-group',
      groupId: 'g-door',
      name: 'Driver Door',
      parentGroupId: 'g-car',
      position: { x: -0.3, y: 0.6, z: 1 },
    },
    { type: 'set-group-pivot', groupId: 'g-car', pivot: { x: 0.5, y: 0, z: 0 } },
    { type: 'set-group-pivot', groupId: 'g-wheel', pivot: { x: 0, y: 0.15, z: 0 } },
    { type: 'set-group-pivot', groupId: 'g-door', pivot: { x: 0, y: 0, z: 0.25 } },
    {
      type: 'add-part',
      primitive: 'box',
      position: { x: 0, y: 0.3, z: 0 },
      scale: { x: 2, y: 0.6, z: 1.2 },
      name: 'Car Body Mesh',
      baseColor: [180, 60, 40, 255],
      parentGroupId: 'g-car',
    },
    {
      type: 'add-part',
      primitive: 'box',
      position: { x: 0, y: 0, z: 0 },
      name: 'Wheel Mesh',
      baseColor: [40, 40, 44, 255],
      parentGroupId: 'g-wheel',
    },
    {
      type: 'add-part',
      primitive: 'box',
      position: { x: 0.35, y: 0, z: 0 },
      name: 'Door Mesh',
      baseColor: [60, 120, 200, 255],
      parentGroupId: 'g-door',
    },
    {
      type: 'capture-shared-rig',
      rootGroupId: 'g-car',
      exportNamespace: 'car',
    },
    {
      type: 'create-clip',
      clipId: CAR_CLIP_IDS.drive,
      name: CAR_CLIP_NAMES.drive,
      endFrame: 24,
      loop: false,
    },
    {
      type: 'create-clip',
      clipId: CAR_CLIP_IDS.door,
      name: CAR_CLIP_NAMES.door,
      endFrame: 24,
      loop: false,
    },
    key(CAR_CLIP_IDS.drive, 'g-car', 0, CAR_REST.car),
    key(CAR_CLIP_IDS.drive, 'g-car', 12, { ...CAR_REST.car, y: 0.1 }),
    key(CAR_CLIP_IDS.drive, 'g-car', 24, CAR_REST.car),
    key(CAR_CLIP_IDS.drive, 'g-wheel', 0, CAR_REST.wheel, rotZ(0)),
    key(CAR_CLIP_IDS.drive, 'g-wheel', 12, CAR_REST.wheel, rotZ(180)),
    key(CAR_CLIP_IDS.drive, 'g-wheel', 24, CAR_REST.wheel, rotZ(360)),
    key(CAR_CLIP_IDS.drive, 'g-door', 0, CAR_REST.door),
    key(CAR_CLIP_IDS.drive, 'g-door', 24, CAR_REST.door, rotY(-45)),
    key(CAR_CLIP_IDS.door, 'g-door', 0, CAR_REST.door),
    key(CAR_CLIP_IDS.door, 'g-door', 24, CAR_REST.door, rotY(-60)),
  ]
}
