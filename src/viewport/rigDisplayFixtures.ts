/**
 * Deterministic rig display fixtures shared by overlay, tree, policy and
 * display-isolation work (lowpoly-modler-vxdf.6/.16/.17/.20).
 *
 * Every builder returns a fresh, structurally valid `ProjectDocument` with
 * stable ids; mutating one fixture result never affects another call.
 */

import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'

const IDENTITY_ROTATION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

/** Stable ids shared by tests and downstream viewport/UI consumers. */
export const RIG_DISPLAY_FIXTURE_IDS = {
  branchingCharacter: {
    rootGroupId: 'rig-character',
    clipIds: ['character-wave', 'character-idle'] as const,
    animationClipId: 'character-wave',
    idleClipId: 'character-idle',
    branchJointId: 'character-spine',
    coincidentJointId: 'character-hand-left',
    coincidentParentJointId: 'character-elbow-left',
    animatedPartJointId: 'character-hand-mesh-right',
    looseGeometryId: 'character-loose-prop',
    terminalJointIds: [
      'character-hand-left',
      'character-hand-mesh-right',
    ] as const,
  },
  mechanicalArm: {
    rootGroupId: 'rig-arm',
    clipIds: ['arm-reach', 'arm-idle'] as const,
    animationClipId: 'arm-reach',
    idleClipId: 'arm-idle',
    branchJointId: 'arm-wrist',
    animatedPartJointId: 'arm-tool-tip',
    terminalJointIds: [
      'arm-finger-upper',
      'arm-finger-lower',
      'arm-tool-tip',
    ] as const,
  },
  unrigged: {
    partIds: ['prop-block-a', 'prop-block-b'] as const,
  },
} as const

function vec(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function makeGroup(
  id: string,
  name: string,
  parentGroupId: string | null,
  position: Vec3 = vec(0, 0, 0),
): ReturnType<typeof createGroup> {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: transform({ position }),
  })
}

function makePart(
  id: string,
  name: string,
  parentGroupId: string | null,
  position: Vec3,
  scale: Vec3,
): ReturnType<typeof createPart> {
  return createPart({
    id,
    name,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: transform({ position, scale }),
  })
}

function poseKey(
  frame: number,
  position: Vec3,
  rotation: Quaternion = IDENTITY_ROTATION,
): PoseKey {
  return {
    frame,
    position: { ...position },
    rotation: { ...rotation },
  }
}

function clip(
  id: string,
  name: string,
  tracks: AnimationClip['tracks'],
): AnimationClip {
  return { id, name, endFrame: 24, loop: false, tracks }
}

/**
 * Branching character: root -> hips -> spine -> two shoulders, each with an
 * elbow and hand. The left hand starts coincident with its elbow (no
 * zero-length segment), the right hand owns an explicitly animated mesh part,
 * and one loose prop sits outside the hierarchy.
 */
export function createRigDisplayBranchingCharacterDocument(): ProjectDocument {
  const groups = [
    makeGroup('rig-character', 'Character Rig', null),
    makeGroup('character-hips', 'Hips', 'rig-character', vec(0, 1, 0)),
    makeGroup('character-spine', 'Spine', 'character-hips', vec(0, 0.6, 0)),
    makeGroup(
      'character-shoulder-left',
      'Left Shoulder',
      'character-spine',
      vec(-0.5, 0.4, 0),
    ),
    makeGroup(
      'character-shoulder-right',
      'Right Shoulder',
      'character-spine',
      vec(0.5, 0.4, 0),
    ),
    makeGroup(
      'character-elbow-left',
      'Left Elbow',
      'character-shoulder-left',
      vec(-0.4, -0.1, 0),
    ),
    makeGroup(
      'character-elbow-right',
      'Right Elbow',
      'character-shoulder-right',
      vec(0.4, -0.1, 0),
    ),
    // Coincident pivot with its parent elbow: keeps its id, draws no segment.
    makeGroup(
      'character-hand-left',
      'Left Hand',
      'character-elbow-left',
      vec(0, 0, 0),
    ),
    makeGroup(
      'character-hand-right',
      'Right Hand',
      'character-elbow-right',
      vec(0, -0.35, 0),
    ),
  ]
  const parts = [
    makePart(
      'character-torso-mesh',
      'Torso',
      'character-spine',
      vec(0, 0.2, 0),
      vec(0.6, 0.8, 0.3),
    ),
    makePart(
      'character-pad-left',
      'Left Shoulder Pad',
      'character-shoulder-left',
      vec(-0.1, 0.1, 0),
      vec(0.2, 0.2, 0.2),
    ),
    makePart(
      'character-pad-right',
      'Right Shoulder Pad',
      'character-shoulder-right',
      vec(0.1, 0.1, 0),
      vec(0.2, 0.2, 0.2),
    ),
    makePart(
      'character-forearm-left',
      'Left Forearm',
      'character-elbow-left',
      vec(-0.2, -0.05, 0),
      vec(0.35, 0.15, 0.15),
    ),
    makePart(
      'character-forearm-right',
      'Right Forearm',
      'character-elbow-right',
      vec(0.2, -0.05, 0),
      vec(0.35, 0.15, 0.15),
    ),
    makePart(
      'character-hand-mesh-left',
      'Left Hand Mesh',
      'character-hand-left',
      vec(0, 0, 0.05),
      vec(0.18, 0.25, 0.18),
    ),
    makePart(
      'character-hand-mesh-right',
      'Right Hand Mesh',
      'character-hand-right',
      vec(0, -0.1, 0),
      vec(0.18, 0.25, 0.18),
    ),
    makePart(
      'character-loose-prop',
      'Loose Prop',
      null,
      vec(1.6, 0.4, 0),
      vec(0.3, 0.3, 0.3),
    ),
  ]
  const clips = [
    clip('character-wave', 'Wave', [
      {
        nodeId: 'character-shoulder-left',
        keys: [
          poseKey(0, vec(-0.5, 0.4, 0)),
          poseKey(12, vec(-0.5, 0.7, 0)),
          poseKey(24, vec(-0.5, 0.4, 0)),
        ],
      },
      {
        nodeId: 'character-hand-mesh-right',
        keys: [
          poseKey(0, vec(0, -0.1, 0)),
          poseKey(12, vec(0, -0.1, 0.3)),
          poseKey(24, vec(0, -0.1, 0)),
        ],
      },
    ]),
    clip('character-idle', 'Idle', [
      {
        nodeId: 'character-spine',
        keys: [
          poseKey(0, vec(0, 0.6, 0)),
          poseKey(12, vec(0, 0.8, 0)),
          poseKey(24, vec(0, 0.6, 0)),
        ],
      },
    ]),
  ]
  const project = createProject({
    id: 'fixture-rig-character',
    name: 'Rig display branching character',
    groups,
    parts,
    clips,
  })
  return captureSharedRig(project, 'rig-character', 'character')
}

/**
 * Mechanical arm chain: base -> elbow -> wrist with two gripper fingers and
 * an explicitly animated tool-tip mesh part. A decorative bolt is not a bone.
 */
export function createRigDisplayMechanicalArmDocument(): ProjectDocument {
  const groups = [
    makeGroup('rig-arm', 'Mechanical Arm Rig', null),
    makeGroup('arm-base', 'Arm Base', 'rig-arm', vec(0, 0.2, 0)),
    makeGroup('arm-elbow', 'Arm Elbow', 'arm-base', vec(0, 0.8, 0)),
    makeGroup('arm-wrist', 'Arm Wrist', 'arm-elbow', vec(0.8, 0, 0)),
    makeGroup(
      'arm-finger-upper',
      'Upper Finger',
      'arm-wrist',
      vec(0.25, 0.12, 0),
    ),
    makeGroup(
      'arm-finger-lower',
      'Lower Finger',
      'arm-wrist',
      vec(0.25, -0.12, 0),
    ),
  ]
  const parts = [
    makePart(
      'arm-pedestal',
      'Pedestal',
      'arm-base',
      vec(0, 0.05, 0),
      vec(0.4, 0.2, 0.4),
    ),
    makePart(
      'arm-upper-beam',
      'Upper Beam',
      'arm-elbow',
      vec(0, 0.3, 0),
      vec(0.25, 0.7, 0.25),
    ),
    makePart(
      'arm-forearm-beam',
      'Forearm Beam',
      'arm-wrist',
      vec(0.3, 0, 0),
      vec(0.5, 0.15, 0.15),
    ),
    makePart(
      'arm-gripper-upper',
      'Upper Gripper',
      'arm-finger-upper',
      vec(0.1, 0, 0),
      vec(0.25, 0.1, 0.15),
    ),
    makePart(
      'arm-gripper-lower',
      'Lower Gripper',
      'arm-finger-lower',
      vec(0.1, 0, 0),
      vec(0.25, 0.1, 0.15),
    ),
    makePart(
      'arm-tool-tip',
      'Tool Tip',
      'arm-wrist',
      vec(0.65, 0, 0),
      vec(0.15, 0.15, 0.15),
    ),
    makePart(
      'arm-decor-bolt',
      'Decorative Bolt',
      'arm-wrist',
      vec(0.1, 0.1, 0),
      vec(0.08, 0.08, 0.08),
    ),
  ]
  const clips = [
    clip('arm-reach', 'Reach', [
      {
        nodeId: 'arm-elbow',
        keys: [
          poseKey(0, vec(0, 0.8, 0)),
          poseKey(12, vec(0, 0.9, 0)),
          poseKey(24, vec(0, 0.8, 0)),
        ],
      },
      {
        nodeId: 'arm-tool-tip',
        keys: [
          poseKey(0, vec(0.65, 0, 0)),
          poseKey(12, vec(0.8, 0, 0.2)),
          poseKey(24, vec(0.65, 0, 0)),
        ],
      },
    ]),
    clip('arm-idle', 'Arm Idle', [
      {
        nodeId: 'arm-wrist',
        keys: [
          poseKey(0, vec(0.8, 0, 0)),
          poseKey(12, vec(0.85, 0, 0)),
          poseKey(24, vec(0.8, 0, 0)),
        ],
      },
    ]),
  ]
  const project = createProject({
    id: 'fixture-rig-arm',
    name: 'Rig display mechanical arm',
    groups,
    parts,
    clips,
  })
  return captureSharedRig(project, 'rig-arm', 'arm')
}

/** Unrigged model: two loose mesh parts, no groups, clips or Shared Rig. */
export function createRigDisplayUnriggedDocument(): ProjectDocument {
  return createProject({
    id: 'fixture-rig-unrigged',
    name: 'Rig display unrigged prop',
    parts: [
      makePart(
        'prop-block-a',
        'Block A',
        null,
        vec(-0.6, 0.5, 0),
        vec(0.8, 1, 0.8),
      ),
      makePart(
        'prop-block-b',
        'Block B',
        null,
        vec(0.6, 0.5, 0),
        vec(0.8, 1, 0.8),
      ),
    ],
  })
}
