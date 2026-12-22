import { describe, expect, it } from 'vitest'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import { createAnimationFixture } from '../editor/animationFixtures'
import { createCharacterFixture } from '../editor/characterFixture'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { reparentNodeEdit } from '../editor/rigEdits'
import { EditorSession } from '../editor/session'
import {
  buildRigDisplay,
  buildRigDisplayForClip,
  findRigJoint,
  findRigSegment,
  RIG_COINCIDENT_EPSILON,
  rigSegmentIdForJoint,
  type RigDisplayModel,
  type RigJoint,
} from './rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
  RIG_DISPLAY_FIXTURE_IDS,
} from './rigDisplayFixtures'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function vec(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function expectVec(actual: Vec3, expected: Vec3, digits = 9): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function expectQuatClose(actual: Quaternion | null, expected: Quaternion): void {
  expect(actual).not.toBeNull()
  if (actual === null) {
    return
  }
  const dot =
    actual.x * expected.x +
    actual.y * expected.y +
    actual.z * expected.z +
    actual.w * expected.w
  const sign = dot < 0 ? -1 : 1
  expect(actual.x).toBeCloseTo(expected.x * sign, 9)
  expect(actual.y).toBeCloseTo(expected.y * sign, 9)
  expect(actual.z).toBeCloseTo(expected.z * sign, 9)
  expect(actual.w).toBeCloseTo(expected.w * sign, 9)
}

function requireJoint(model: RigDisplayModel, jointId: string): RigJoint {
  const joint = findRigJoint(model, jointId)
  if (joint === undefined) {
    throw new Error(`missing joint ${jointId}`)
  }
  return joint
}

function clipWithTracks(
  id: string,
  tracks: AnimationClip['tracks'],
): AnimationClip {
  return { id, name: id, endFrame: 24, loop: false, tracks }
}

function poseKey(frame: number, position: Vec3): PoseKey {
  return { frame, position: { ...position }, rotation: { ...IDENTITY } }
}

describe('unrigged models and fixture validity', () => {
  it('never fabricates joints or segments for an unrigged document', () => {
    const document = createRigDisplayUnriggedDocument()
    expect(validateProjectDocument(document)).toEqual([])

    const model = buildRigDisplay(document)
    expect(model.rootJointIds).toEqual([])
    expect(model.jointIds).toEqual([])
    expect(model.segmentIds).toEqual([])
    expect(model.terminalJointIds).toEqual([])
    expect(model.branchJointIds).toEqual([])
    expect(model.coincidentJointIds).toEqual([])
    expect(model.joints).toEqual([])
    expect(model.segments).toEqual([])
    expect(model.diagnostics).toEqual([])
    expect(model.unassociatedGeometryIds).toEqual([
      ...RIG_DISPLAY_FIXTURE_IDS.unrigged.partIds,
    ])
  })

  it('publishes valid branching-character and mechanical-arm fixtures', () => {
    expect(
      validateProjectDocument(createRigDisplayBranchingCharacterDocument()),
    ).toEqual([])
    expect(
      validateProjectDocument(createRigDisplayMechanicalArmDocument()),
    ).toEqual([])

    const character = createRigDisplayBranchingCharacterDocument()
    const first = buildRigDisplay(character)
    const second = buildRigDisplay(character)
    expect(second).toEqual(first)
    // Deterministic pure output survives repeated calls with fresh fixtures.
    expect(buildRigDisplay(createRigDisplayBranchingCharacterDocument())).toEqual(
      first,
    )
  })
})

describe('branching character rest display', () => {
  const document = createRigDisplayBranchingCharacterDocument()
  const model = buildRigDisplay(document)

  it('lists live group pivots plus explicit targets, roots, branches and terminals', () => {
    expect(model.rootJointIds).toEqual(['rig-character'])
    expect(model.jointIds).toEqual([
      'rig-character',
      'character-hips',
      'character-spine',
      'character-shoulder-left',
      'character-shoulder-right',
      'character-elbow-left',
      'character-elbow-right',
      'character-hand-left',
      'character-hand-right',
      'character-hand-mesh-right',
    ])
    expect(model.terminalJointIds).toEqual([
      'character-hand-left',
      'character-hand-mesh-right',
    ])
    expect(model.branchJointIds).toEqual(['character-spine'])
    expect(model.coincidentJointIds).toEqual(['character-hand-left'])
    expect(model.segments).toHaveLength(8)
    expect(model.segmentIds).toEqual([
      'segment:character-hips',
      'segment:character-spine',
      'segment:character-shoulder-left',
      'segment:character-shoulder-right',
      'segment:character-elbow-left',
      'segment:character-elbow-right',
      'segment:character-hand-right',
      'segment:character-hand-mesh-right',
    ])
    // Decorative mesh children are geometry, never automatic bones.
    for (const partId of [
      'character-torso-mesh',
      'character-pad-left',
      'character-pad-right',
      'character-forearm-left',
      'character-forearm-right',
      'character-hand-mesh-left',
      'character-loose-prop',
    ]) {
      expect(model.jointIds).not.toContain(partId)
    }
  })

  it('retains coincident joint ids without a zero-length segment', () => {
    const hand = requireJoint(model, 'character-hand-left')
    const elbow = requireJoint(model, 'character-elbow-left')
    expect(hand.parentJointId).toBe(elbow.id)
    expect(hand.coincidentWithParent).toBe(true)
    expect(hand.parentSegmentId).toBeNull()
    expect(hand.isTerminal).toBe(true)
    expectVec(hand.worldPosition, vec(-0.9, 1.9, 0))
    expectVec(elbow.worldPosition, hand.worldPosition)

    expect(findRigSegment(model, rigSegmentIdForJoint(hand.id))).toBeUndefined()
    expect(model.diagnostics).toEqual([
      expect.objectContaining({
        kind: 'coincident-pivots',
        severity: 'info',
        nodeId: 'character-hand-left',
        parentJointId: 'character-elbow-left',
      }),
    ])
    for (const segment of model.segments) {
      expect(segment.length).toBeGreaterThan(RIG_COINCIDENT_EPSILON)
    }
  })

  it('owns each link by its child and copies evaluated endpoints', () => {
    const seen = new Set<string>()
    for (const segment of model.segments) {
      expect(seen.has(segment.id)).toBe(false)
      seen.add(segment.id)
      expect(segment.id).toBe(rigSegmentIdForJoint(segment.childJointId))
      expect(segment.ownerJointId).toBe(segment.childJointId)
      const parent = requireJoint(model, segment.parentJointId)
      const child = requireJoint(model, segment.childJointId)
      expect(child.parentJointId).toBe(parent.id)
      expect(child.parentSegmentId).toBe(segment.id)
      expect(child.coincidentWithParent).toBe(false)
      expectVec(segment.from, parent.worldPosition)
      expectVec(segment.to, child.worldPosition)
      expect(segment.length).toBeCloseTo(
        Math.hypot(
          segment.to.x - segment.from.x,
          segment.to.y - segment.from.y,
          segment.to.z - segment.from.z,
        ),
        9,
      )
      expect(segment.length).toBeGreaterThan(0)
    }
    for (const joint of model.joints) {
      if (joint.parentJointId === null) {
        expect(joint.isRoot).toBe(true)
        expect(joint.parentSegmentId).toBeNull()
      } else {
        expect(joint.isRoot).toBe(false)
        const parent = requireJoint(model, joint.parentJointId)
        expect(parent.childJointIds).toContain(joint.id)
      }
    }
  })

  it('associates only directly attached geometry and keeps loose parts selectable', () => {
    const geometry: Record<string, readonly string[]> = {
      'rig-character': [],
      'character-hips': [],
      'character-spine': ['character-torso-mesh'],
      'character-shoulder-left': ['character-pad-left'],
      'character-shoulder-right': ['character-pad-right'],
      'character-elbow-left': ['character-forearm-left'],
      'character-elbow-right': ['character-forearm-right'],
      'character-hand-left': ['character-hand-mesh-left'],
      'character-hand-right': [],
      'character-hand-mesh-right': ['character-hand-mesh-right'],
    }
    for (const [jointId, expected] of Object.entries(geometry)) {
      expect(requireJoint(model, jointId).geometryIds).toEqual(expected)
    }
    expect(model.unassociatedGeometryIds).toEqual(['character-loose-prop'])
  })

  it('records stable bindings, explicit targets and evaluated rest transforms', () => {
    const root = requireJoint(model, 'rig-character')
    expect(root.sources).toEqual(['group-pivot', 'shared-rig'])
    expect(root.bindingName).toBe('character_rig')

    const spine = requireJoint(model, 'character-spine')
    expect(spine.sources).toEqual([
      'group-pivot',
      'shared-rig',
      'animation-target',
    ])
    expect(spine.bindingName).toBe('spine')
    expect(spine.clipIds).toEqual(['character-idle'])
    expectVec(spine.worldPosition, vec(0, 1.6, 0))
    expectQuatClose(spine.worldRotation, IDENTITY)
    expect(spine.worldScale).not.toBeNull()
    expectVec(spine.worldScale ?? vec(NaN, NaN, NaN), vec(1, 1, 1))
    expect(spine.worldMatrix).toHaveLength(16)
    expect(spine.worldMatrix[12]).toBeCloseTo(0, 9)
    expect(spine.worldMatrix[13]).toBeCloseTo(1.6, 9)
    expect(spine.worldMatrix[14]).toBeCloseTo(0, 9)

    const handMesh = requireJoint(model, 'character-hand-mesh-right')
    expect(handMesh.kind).toBe('part')
    expect(handMesh.sources).toEqual(['animation-target'])
    expect(handMesh.bindingName).toBeNull()
    expect(handMesh.clipIds).toEqual(['character-wave'])
    expectVec(handMesh.worldPosition, vec(0.9, 1.45, 0))

    const handLeft = requireJoint(model, 'character-hand-left')
    expect(handLeft.bindingName).toBe('left_hand')
    expectVec(handLeft.worldPosition, vec(-0.9, 1.9, 0))
    expectVec(requireJoint(model, 'character-hand-right').worldPosition, vec(0.9, 1.55, 0))
    expectVec(requireJoint(model, 'character-shoulder-left').worldPosition, vec(-0.5, 2, 0))
  })
})

describe('mechanical arm rest and clip poses', () => {
  const document = createRigDisplayMechanicalArmDocument()
  const rest = buildRigDisplay(document)
  const armReach = document.clips.find((clip) => clip.id === 'arm-reach')!
  const armIdle = document.clips.find((clip) => clip.id === 'arm-idle')!

  it('builds a branched chain with an explicitly animated tool-tip part', () => {
    expect(rest.rootJointIds).toEqual(['rig-arm'])
    expect(rest.jointIds).toEqual([
      'rig-arm',
      'arm-base',
      'arm-elbow',
      'arm-wrist',
      'arm-finger-upper',
      'arm-finger-lower',
      'arm-tool-tip',
    ])
    expect(rest.branchJointIds).toEqual(['arm-wrist'])
    expect(rest.terminalJointIds).toEqual([
      'arm-finger-upper',
      'arm-finger-lower',
      'arm-tool-tip',
    ])
    expect(rest.coincidentJointIds).toEqual([])
    expect(rest.diagnostics).toEqual([])
    expect(rest.segmentIds).toHaveLength(6)
    expect(rest.jointIds).not.toContain('arm-decor-bolt')
    expect(requireJoint(rest, 'arm-wrist').geometryIds).toEqual([
      'arm-forearm-beam',
      'arm-decor-bolt',
    ])
    expect(requireJoint(rest, 'arm-tool-tip').geometryIds).toEqual([
      'arm-tool-tip',
    ])
    expectVec(requireJoint(rest, 'arm-wrist').worldPosition, vec(0.8, 1.0, 0))
    expectVec(requireJoint(rest, 'arm-tool-tip').worldPosition, vec(1.45, 1.0, 0))
    expectVec(requireJoint(rest, 'arm-finger-upper').worldPosition, vec(1.05, 1.12, 0))
  })

  it('evaluates sampled clip poses while keeping ids and links stable', () => {
    const reachPose = buildRigDisplayForClip(document, armReach, 12)
    expect(reachPose.jointIds).toEqual(rest.jointIds)
    expect(reachPose.segmentIds).toEqual(rest.segmentIds)
    expect(reachPose.terminalJointIds).toEqual(rest.terminalJointIds)
    expectVec(requireJoint(reachPose, 'arm-elbow').worldPosition, vec(0, 1.1, 0))
    expectVec(requireJoint(reachPose, 'arm-wrist').worldPosition, vec(0.8, 1.1, 0))
    expectVec(requireJoint(reachPose, 'arm-tool-tip').worldPosition, vec(1.6, 1.1, 0.2))
    expectVec(requireJoint(reachPose, 'arm-finger-upper').worldPosition, vec(1.05, 1.22, 0))
    const toolSegment = findRigSegment(
      reachPose,
      rigSegmentIdForJoint('arm-tool-tip'),
    )!
    expect(toolSegment.ownerJointId).toBe('arm-tool-tip')
    expectVec(toolSegment.from, vec(0.8, 1.1, 0))
    expectVec(toolSegment.to, vec(1.6, 1.1, 0.2))
    expect(toolSegment.length).toBeCloseTo(Math.hypot(0.8, 0, 0.2), 9)
    for (const segment of reachPose.segments) {
      expect(segment.length).toBeGreaterThan(0)
    }

    const idlePose = buildRigDisplayForClip(document, armIdle, 12)
    expect(idlePose.jointIds).toEqual(rest.jointIds)
    expect(idlePose.segmentIds).toEqual(rest.segmentIds)
    expectVec(requireJoint(idlePose, 'arm-wrist').worldPosition, vec(0.85, 1.0, 0))
    expectVec(requireJoint(idlePose, 'arm-tool-tip').worldPosition, vec(1.5, 1.0, 0))
  })

  it('supports fractional frames and staged overrides over sampled poses', () => {
    const half = buildRigDisplayForClip(document, armReach, 6)
    expectVec(requireJoint(half, 'arm-elbow').worldPosition, vec(0, 1.05, 0))
    expectVec(requireJoint(half, 'arm-tool-tip').worldPosition, vec(1.525, 1.05, 0.1))

    const staged = new Map([
      [
        'arm-elbow',
        {
          position: vec(0, 1.2, 0),
          rotation: { ...IDENTITY },
          scale: vec(1, 1, 1),
        },
      ],
    ])
    const stagedPose = buildRigDisplayForClip(document, armReach, 12, {
      poseOverrides: staged,
    })
    // Staged elbow local position is relative to arm-base (world y 0.2), so
    // the world height is 1.4 while the tracked tool-tip offset still samples.
    expectVec(requireJoint(stagedPose, 'arm-elbow').worldPosition, vec(0, 1.4, 0))
    expectVec(requireJoint(stagedPose, 'arm-tool-tip').worldPosition, vec(1.6, 1.4, 0.2))
  })
})

describe('branching character posed frames', () => {
  const document = createRigDisplayBranchingCharacterDocument()
  const rest = buildRigDisplay(document)
  const wave = document.clips.find((clip) => clip.id === 'character-wave')!
  const idle = document.clips.find((clip) => clip.id === 'character-idle')!

  it('rest frame zero matches the rest display and never mutates inputs', () => {
    const documentSnapshot = JSON.stringify(document)
    const clipSnapshot = JSON.stringify(wave)
    const frameZero = buildRigDisplayForClip(document, wave, 0)
    expect(frameZero.jointIds).toEqual(rest.jointIds)
    expect(frameZero.segmentIds).toEqual(rest.segmentIds)
    expect(frameZero.terminalJointIds).toEqual(rest.terminalJointIds)
    for (const joint of rest.joints) {
      expectVec(
        requireJoint(frameZero, joint.id).worldPosition,
        joint.worldPosition,
      )
    }
    expect(JSON.stringify(document)).toBe(documentSnapshot)
    expect(JSON.stringify(wave)).toBe(clipSnapshot)
  })

  it('evaluates ancestor and direct part poses through the hierarchy', () => {
    const posed = buildRigDisplayForClip(document, wave, 12)
    expect(posed.jointIds).toEqual(rest.jointIds)
    expect(posed.segmentIds).toEqual(rest.segmentIds)
    expect(posed.terminalJointIds).toEqual(rest.terminalJointIds)
    expect(posed.coincidentJointIds).toEqual(['character-hand-left'])

    expectVec(requireJoint(posed, 'character-shoulder-left').worldPosition, vec(-0.5, 2.3, 0))
    expectVec(requireJoint(posed, 'character-elbow-left').worldPosition, vec(-0.9, 2.2, 0))
    expectVec(requireJoint(posed, 'character-hand-left').worldPosition, vec(-0.9, 2.2, 0))
    // Unmoving right shoulder chain stays in place; direct part target moves.
    expectVec(requireJoint(posed, 'character-shoulder-right').worldPosition, vec(0.5, 2, 0))
    expectVec(requireJoint(posed, 'character-elbow-right').worldPosition, vec(0.9, 1.9, 0))
    expectVec(requireJoint(posed, 'character-hand-mesh-right').worldPosition, vec(0.9, 1.45, 0.3))
    const handSegment = findRigSegment(
      posed,
      rigSegmentIdForJoint('character-hand-mesh-right'),
    )!
    expectVec(handSegment.from, vec(0.9, 1.55, 0))
    expectVec(handSegment.to, vec(0.9, 1.45, 0.3))
    expect(handSegment.length).toBeCloseTo(Math.hypot(0.1, 0.3), 9)
    for (const segment of posed.segments) {
      expect(segment.length).toBeGreaterThan(0)
    }
    expect(
      findRigSegment(posed, rigSegmentIdForJoint('character-hand-left')),
    ).toBeUndefined()

    const half = buildRigDisplayForClip(document, wave, 6)
    expectVec(requireJoint(half, 'character-shoulder-left').worldPosition, vec(-0.5, 2.15, 0))
    expectVec(requireJoint(half, 'character-hand-mesh-right').worldPosition, vec(0.9, 1.45, 0.15))
  })

  it('keeps ids stable when the active clip changes', () => {
    const idlePosed = buildRigDisplayForClip(document, idle, 12)
    expect(idlePosed.jointIds).toEqual(rest.jointIds)
    expect(idlePosed.segmentIds).toEqual(rest.segmentIds)
    expect(idlePosed.terminalJointIds).toEqual(rest.terminalJointIds)
    expectVec(requireJoint(idlePosed, 'character-spine').worldPosition, vec(0, 1.8, 0))
    expectVec(requireJoint(idlePosed, 'character-shoulder-left').worldPosition, vec(-0.5, 2.2, 0))
    expectVec(requireJoint(idlePosed, 'character-elbow-right').worldPosition, vec(0.9, 2.1, 0))
    expectVec(requireJoint(idlePosed, 'character-hand-mesh-right').worldPosition, vec(0.9, 1.65, 0))
  })
})

describe('reparent and undo stability', () => {
  it('preserves live joint and segment identities across reparent and undo', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const before = buildRigDisplay(start)
    const session = new EditorSession(start)

    expect(
      session.apply(reparentNodeEdit('character-elbow-left', 'character-shoulder-right')),
    ).toBe(true)
    const after = buildRigDisplay(session.document)
    expect(after.jointIds).toEqual(before.jointIds)
    expect(after.segmentIds).toEqual(before.segmentIds)
    expect(after.rootJointIds).toEqual(before.rootJointIds)
    expect(after.coincidentJointIds).toEqual(before.coincidentJointIds)
    expect(after.unassociatedGeometryIds).toEqual(before.unassociatedGeometryIds)

    const elbow = requireJoint(after, 'character-elbow-left')
    expect(elbow.parentJointId).toBe('character-shoulder-right')
    expect(elbow.parentSegmentId).toBe(rigSegmentIdForJoint('character-elbow-left'))
    expectVec(elbow.worldPosition, vec(-0.9, 1.9, 0))
    expectVec(
      requireJoint(after, 'character-hand-left').worldPosition,
      vec(-0.9, 1.9, 0),
    )
    expect(requireJoint(after, 'character-hand-left').coincidentWithParent).toBe(true)
    expect(requireJoint(after, 'character-shoulder-left').isTerminal).toBe(true)
    expect(requireJoint(after, 'character-shoulder-left').childJointIds).toEqual([])
    expect(requireJoint(after, 'character-shoulder-right').isBranch).toBe(true)
    expect(requireJoint(after, 'character-shoulder-right').childJointIds).toEqual([
      'character-elbow-left',
      'character-elbow-right',
    ])
    expect(elbow.geometryIds).toEqual(['character-forearm-left'])

    const elbowSegment = findRigSegment(
      after,
      rigSegmentIdForJoint('character-elbow-left'),
    )!
    expect(elbowSegment.ownerJointId).toBe('character-elbow-left')
    expect(elbowSegment.parentJointId).toBe('character-shoulder-right')
    expectVec(elbowSegment.from, vec(0.5, 2, 0))
    expectVec(elbowSegment.to, vec(-0.9, 1.9, 0))
    expect(elbowSegment.length).toBeCloseTo(Math.hypot(1.4, 0.1), 9)

    expect(session.undo()).toBe(true)
    const undone = buildRigDisplay(session.document)
    expect(undone).toEqual(before)
  })
})

describe('pose overrides and evaluated world transforms', () => {
  it('composes rotated and scaled parent overrides into child world transforms', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const angle = Math.PI / 2
    const rotation: Quaternion = {
      x: 0,
      y: 0,
      z: Math.sin(angle / 2),
      w: Math.cos(angle / 2),
    }
    const overrides = new Map([
      [
        'rig-character',
        {
          position: vec(0, 0, 0),
          rotation,
          scale: vec(2, 2, 2),
        },
      ],
    ])
    const model = buildRigDisplay(document, { poseOverrides: overrides })
    const hips = requireJoint(model, 'character-hips')
    expectVec(hips.worldPosition, vec(-2, 0, 0))
    expectQuatClose(hips.worldRotation, rotation)
    expect(hips.worldScale).not.toBeNull()
    expectVec(hips.worldScale ?? vec(NaN, NaN, NaN), vec(2, 2, 2))
    expect(hips.worldMatrix[12]).toBeCloseTo(-2, 9)
    expect(hips.worldMatrix[13]).toBeCloseTo(0, 9)

    const segment = findRigSegment(model, rigSegmentIdForJoint('character-hips'))!
    expectVec(segment.from, vec(0, 0, 0))
    expectVec(segment.to, vec(-2, 0, 0))
    expect(segment.length).toBeCloseTo(2, 9)
  })

  it('supports hierarchy with a coincident parent scale without fabricating rotation', () => {
    const group = createGroup({
      id: 'scale-root',
      name: 'Scale root',
      transform: {
        ...createIdentityTransform(),
        position: vec(1, 0, 0),
        rotation: {
          x: 0,
          y: Math.SQRT1_2,
          z: 0,
          w: Math.SQRT1_2,
        },
        scale: vec(2, 1, 1),
      },
    })
    const child = createGroup({
      id: 'scale-child',
      name: 'Scale child',
      parentGroupId: 'scale-root',
      transform: {
        ...createIdentityTransform(),
        position: vec(0.5, 0, 0),
        rotation: {
          x: 0,
          y: 0,
          z: Math.sin(Math.PI / 8),
          w: Math.cos(Math.PI / 8),
        },
      },
    })
    const document = createProject({ groups: [group, child] })
    const model = buildRigDisplay(document)
    const root = requireJoint(model, 'scale-root')
    const childJoint = requireJoint(model, 'scale-child')
    expectVec(root.worldPosition, vec(1, 0, 0))
    expect(childJoint.worldScale).toBeNull()
    expect(childJoint.worldRotation).toBeNull()
    expect(childJoint.worldMatrix).toHaveLength(16)
    expectVec(childJoint.worldPosition, vec(1, 0, -1))
    expect(findRigSegment(model, rigSegmentIdForJoint('scale-child'))?.length).toBeCloseTo(1, 9)
  })
})

describe('diagnostics, missing bindings and ancestor closure', () => {
  it('reports a missing Shared Rig control and leaves dependent geometry selectable', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const document: ProjectDocument = {
      ...start,
      groups: start.groups.filter((group) => group.id !== 'character-hand-left'),
    }
    const model = buildRigDisplay(document)
    expect(model.jointIds).not.toContain('character-hand-left')
    expect(model.unassociatedGeometryIds).toEqual([
      'character-hand-mesh-left',
      'character-loose-prop',
    ])
    expect(model.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'missing-shared-rig-control',
          severity: 'error',
          nodeId: 'character-hand-left',
          bindingName: 'left_hand',
        }),
        expect.objectContaining({
          kind: 'missing-parent',
          severity: 'error',
          nodeId: 'character-hand-mesh-left',
        }),
      ]),
    )
    // Remaining links still have valid parent references.
    for (const joint of model.joints) {
      if (joint.parentJointId !== null) {
        expect(model.jointIds).toContain(joint.parentJointId)
      }
    }
  })

  it('reports Shared Rig rest drift with its binding and field', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const document: ProjectDocument = {
      ...start,
      groups: start.groups.map((group) =>
        group.id === 'character-shoulder-left'
          ? { ...group, position: vec(-0.4, 0.4, 0) }
          : group,
      ),
    }
    const model = buildRigDisplay(document)
    expect(model.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'shared-rig-rest-changed',
        severity: 'warning',
        nodeId: 'character-shoulder-left',
        bindingName: 'left_shoulder',
        field: 'position',
      }),
    )
  })

  it('reports a missing animation target and still samples valid tracks', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const clip = start.clips.find((candidate) => candidate.id === 'character-wave')!
    const brokenClip: AnimationClip = {
      ...clip,
      tracks: [
        ...clip.tracks,
        { nodeId: 'ghost-target', keys: [poseKey(0, vec(0, 0, 0))] },
      ],
    }
    const document: ProjectDocument = {
      ...start,
      clips: start.clips.map((candidate) =>
        candidate.id === clip.id ? brokenClip : candidate,
      ),
    }
    const model = buildRigDisplayForClip(document, brokenClip, 12)
    expect(model.jointIds).not.toContain('ghost-target')
    expect(model.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'missing-animation-target',
        severity: 'error',
        nodeId: 'ghost-target',
        clipId: 'character-wave',
      }),
    )
    // Existing animated tracks still evaluated.
    expectVec(
      requireJoint(model, 'character-hand-mesh-right').worldPosition,
      vec(0.9, 1.45, 0.3),
    )
  })

  it('includes an ancestor group needed to connect an explicit part target', () => {
    const root = createGroup({ id: 'chain-root', name: 'Chain Root' })
    const socket = createGroup({
      id: 'chain-socket',
      name: 'Mount Point',
      parentGroupId: 'chain-root',
      transform: {
        ...createIdentityTransform(),
        position: vec(0.5, 1, 0),
      },
      extras: {
        socket: { version: 1, name: 'Mount Point', role: 'mount' },
      },
    })
    const tip = createPart({
      id: 'chain-tip',
      name: 'Chain Tip',
      parentGroupId: 'chain-socket',
      mesh: createBoxMesh({ idPrefix: 'chain-tip' }),
      transform: {
        ...createIdentityTransform(),
        position: vec(0.4, 0, 0),
      },
    })
    const clip = clipWithTracks('chain-move', [
      {
        nodeId: 'chain-tip',
        keys: [poseKey(0, vec(0.4, 0, 0)), poseKey(12, vec(0.4, 0.5, 0))],
      },
    ])
    const document = createProject({
      groups: [root, socket],
      parts: [tip],
      clips: [clip],
    })
    const model = buildRigDisplay(document)
    expect(model.jointIds).toEqual(['chain-root', 'chain-socket', 'chain-tip'])
    expect(requireJoint(model, 'chain-root').sources).toEqual(['group-pivot'])
    expect(requireJoint(model, 'chain-socket').sources).toEqual(['ancestor'])
    expect(requireJoint(model, 'chain-tip').sources).toEqual(['animation-target'])
    expect(model.rootJointIds).toEqual(['chain-root'])
    expect(model.segmentIds).toEqual(['segment:chain-socket', 'segment:chain-tip'])
    expectVec(requireJoint(model, 'chain-socket').worldPosition, vec(0.5, 1, 0))
    expectVec(requireJoint(model, 'chain-tip').worldPosition, vec(0.9, 1, 0))

    const posed = buildRigDisplayForClip(document, clip, 12)
    expect(posed.jointIds).toEqual(model.jointIds)
    expectVec(requireJoint(posed, 'chain-tip').worldPosition, vec(0.9, 1.5, 0))
  })

  it('terminates gracefully and reports parent cycles instead of linking them', () => {
    const a = createGroup({ id: 'cycle-a', name: 'Cycle A', parentGroupId: 'cycle-b' })
    const b = createGroup({ id: 'cycle-b', name: 'Cycle B', parentGroupId: 'cycle-a' })
    const document = createProject({ groups: [a, b] })
    const model = buildRigDisplay(document)
    expect(model.jointIds).toEqual(['cycle-a', 'cycle-b'])
    expect(model.segments).toEqual([])
    expect(model.rootJointIds).toEqual(['cycle-a', 'cycle-b'])
    expect(model.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'parent-cycle', nodeId: 'cycle-a' }),
    )
    expect(model.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'parent-cycle', nodeId: 'cycle-b' }),
    )
  })
})

describe('existing animation and character fixtures', () => {
  it('keeps multiple roots, branches and coincident target ids on the animation fixture', () => {
    const { project: document } = createAnimationFixture()
    const model = buildRigDisplay(document)
    expect(model.rootJointIds).toEqual(['jump-root', 'arm-base'])
    expect(model.jointIds).toEqual([
      'jump-root',
      'jump-armature',
      'arm-base',
      'arm-elbow',
      'left-foot',
      'right-foot',
      'arm-tip',
    ])
    expect(model.branchJointIds).toEqual(['jump-armature'])
    expect(model.coincidentJointIds).toEqual(['arm-tip'])
    expect(model.segmentIds).toEqual([
      'segment:jump-armature',
      'segment:arm-elbow',
      'segment:left-foot',
      'segment:right-foot',
    ])
    expect(model.unassociatedGeometryIds).toEqual(['overlap-marker'])
    expect(requireJoint(model, 'arm-tip').clipIds).toEqual([
      'jump-thrust',
      'mechanical-reach',
    ])
    for (const segment of model.segments) {
      expect(segment.length).toBeGreaterThan(0)
    }
  })

  it('adds explicit part targets on the character fixture without decorative bones', () => {
    const document = createCharacterFixture()
    const model = buildRigDisplay(document)
    expect(model.jointIds).toEqual([
      'figure',
      'stand',
      'hip',
      'knee',
      'hand',
      'index',
      'middle',
      'prop',
    ])
    expect(model.coincidentJointIds).toEqual(['stand'])
    expect(model.unassociatedGeometryIds).toEqual(['backdrop'])
    expect(requireJoint(model, 'prop').kind).toBe('part')
    expect(requireJoint(model, 'prop').geometryIds).toEqual(['prop'])
    expect(requireJoint(model, 'prop').clipIds).toEqual(['hop'])
    expect(requireJoint(model, 'knee').geometryIds).toEqual(['foot'])
    expect(requireJoint(model, 'index').geometryIds).toEqual(['index-tip'])
    expect(requireJoint(model, 'middle').geometryIds).toEqual(['middle-tip'])
    for (const decorative of ['torso', 'foot', 'index-tip', 'middle-tip']) {
      expect(model.jointIds).not.toContain(decorative)
    }
  })
})
