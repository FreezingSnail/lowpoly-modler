import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import * as rigPickingModule from './rigPicking'
import {
  RIG_PICK_JOINT_RADIUS_PX,
  RIG_PICK_SEGMENT_RADIUS_PX,
  RIG_PICK_TIE_EPSILON_PX,
  pickRigTarget,
  type RigPickOptions,
} from './rigPicking'
import {
  RigOverlay,
  type RigHitTarget,
  type RigOverlaySyncOptions,
} from './rigOverlay'
import {
  buildRigDisplay,
  findRigJoint,
  rigSegmentIdForJoint,
  type RigDisplayModel,
} from './rigDisplayModel'
import { createRigDisplayBranchingCharacterDocument } from './rigDisplayFixtures'
import { createGroup, createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'

interface ScreenPoint {
  readonly x: number
  readonly y: number
}

function characterModel(): RigDisplayModel {
  return buildRigDisplay(createRigDisplayBranchingCharacterDocument())
}

function overlayFor(
  syncOptions: RigOverlaySyncOptions = {},
): { overlay: RigOverlay; model: RigDisplayModel } {
  const model = characterModel()
  const overlay = new RigOverlay()
  overlay.sync(model, syncOptions)
  return { overlay, model }
}

function perspectiveCamera(
  width: number,
  height: number,
  fov = 45,
  near = 0.1,
  far = 100,
): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(fov, width / height, near, far)
  camera.updateProjectionMatrix()
  return camera
}

function orthoCamera(
  width: number,
  height: number,
  viewHeight = 4,
  near = 0.1,
  far = 100,
): THREE.OrthographicCamera {
  const aspect = width / height
  const halfHeight = viewHeight / 2
  const halfWidth = halfHeight * aspect
  const camera = new THREE.OrthographicCamera(
    -halfWidth,
    halfWidth,
    halfHeight,
    -halfHeight,
    near,
    far,
  )
  camera.updateProjectionMatrix()
  return camera
}

function aimCamera(
  camera: THREE.Camera,
  position: readonly [number, number, number],
  target: readonly [number, number, number],
): THREE.Camera {
  camera.position.set(position[0], position[1], position[2])
  camera.lookAt(target[0], target[1], target[2])
  camera.updateMatrixWorld()
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert()
  return camera
}

function screenOf(
  camera: THREE.Camera,
  point: { x: number; y: number; z: number },
  width: number,
  height: number,
): ScreenPoint {
  camera.updateMatrixWorld()
  const projected = new THREE.Vector3(point.x, point.y, point.z).project(camera)
  return {
    x: (projected.x * 0.5 + 0.5) * width,
    y: (1 - (projected.y * 0.5 + 0.5)) * height,
  }
}

function pickAt(
  targets: readonly RigHitTarget[],
  camera: THREE.Camera,
  width: number,
  height: number,
  point: ScreenPoint,
  extra: Partial<RigPickOptions> = {},
) {
  return pickRigTarget(targets, {
    camera,
    width,
    height,
    x: point.x,
    y: point.y,
    ...extra,
  })
}

function jointTarget(
  id: string,
  position: readonly [number, number, number],
  options: {
    readonly locked?: boolean
    readonly parentJointId?: string | null
    readonly name?: string
  } = {},
): RigHitTarget {
  return {
    id,
    kind: 'joint',
    jointId: id,
    parentJointId: options.parentJointId ?? null,
    name: options.name ?? id,
    locked: options.locked ?? false,
    from: { x: position[0], y: position[1], z: position[2] },
    to: { x: position[0], y: position[1], z: position[2] },
  }
}

function segmentTarget(
  id: string,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  options: {
    readonly locked?: boolean
    readonly jointId?: string
    readonly parentJointId?: string | null
    readonly name?: string
  } = {},
): RigHitTarget {
  return {
    id,
    kind: 'segment',
    jointId: options.jointId ?? id,
    parentJointId: options.parentJointId ?? null,
    name: options.name ?? id,
    locked: options.locked ?? false,
    from: { x: from[0], y: from[1], z: from[2] },
    to: { x: to[0], y: to[1], z: to[2] },
  }
}

describe('solitary catalog root controls', () => {
  it('keeps one real root joint visibly selectable without a synthetic segment', () => {
    const rootGroup = createGroup({ id: 'rigid-root', name: 'Crate', extras: { modlerProp: 1 } })
    const body = createPart({ id: 'crate-body', name: 'Body', parentGroupId: rootGroup.id, mesh: createBoxMesh({ idPrefix: 'crate-body' }) })
    const model = buildRigDisplay(createProject({ groups: [rootGroup], parts: [body] }))
    expect(model.joints).toHaveLength(1)
    expect(model.joints[0]?.isRoot).toBe(true)
    expect(model.segments).toHaveLength(0)
    const overlay = new RigOverlay({ showJoints: true })
    overlay.sync(model, { showJoints: true })
    const root = model.joints[0]!
    const marker = overlay.root.getObjectByName(`rig-joint:${root.id}:depth`)
    expect(marker?.visible).toBe(true)
    const camera = aimCamera(perspectiveCamera(800, 600), [0, 0.3, 5], [0, 0.3, 0])
    const point = screenOf(camera, root.worldPosition, 800, 600)
    expect(pickAt(overlay.hitTargets, camera, 800, 600, point)?.id).toBe(root.id)
    overlay.dispose()
  })
})

describe('rigPicking module surface', () => {
  it('exports only the documented picking API', () => {
    expect(Object.keys(rigPickingModule).sort()).toEqual([
      'RIG_PICK_JOINT_RADIUS_PX',
      'RIG_PICK_SEGMENT_RADIUS_PX',
      'RIG_PICK_TIE_EPSILON_PX',
      'pickRigTarget',
    ])
    expect(RIG_PICK_JOINT_RADIUS_PX).toBeGreaterThan(0)
    expect(RIG_PICK_SEGMENT_RADIUS_PX).toBeGreaterThan(0)
    expect(RIG_PICK_TIE_EPSILON_PX).toBeGreaterThan(0)
  })
})

describe('perspective picking from overlay hit targets', () => {
  const width = 800
  const height = 600

  it('returns stable joint and segment ids with readable names', () => {
    const { overlay } = overlayFor()
    try {
      const camera = aimCamera(perspectiveCamera(width, height), [0, 1.8, 5.5], [0, 1.8, 0])
      const model = characterModel()
      const shoulder = findRigJoint(model, 'character-shoulder-left')!
      const shoulderPoint = screenOf(camera, shoulder.worldPosition, width, height)
      const jointHit = pickAt(overlay.hitTargets, camera, width, height, shoulderPoint)!
      expect(jointHit).not.toBeNull()
      expect(jointHit.id).toBe('character-shoulder-left')
      expect(jointHit.kind).toBe('joint')
      expect(jointHit.jointId).toBe('character-shoulder-left')
      expect(jointHit.segmentId).toBeNull()
      expect(jointHit.parentJointId).toBe('character-spine')
      expect(jointHit.name).toBe('Left Shoulder')
      expect(jointHit.distancePx).toBeLessThan(1e-6)
      expect(pickAt(overlay.hitTargets, camera, width, height, shoulderPoint)).toEqual(jointHit)

      const segmentId = rigSegmentIdForJoint('character-shoulder-left')
      const spine = findRigJoint(model, 'character-spine')!
      const segment = {
        x: (spine.worldPosition.x + shoulder.worldPosition.x) / 2,
        y: (spine.worldPosition.y + shoulder.worldPosition.y) / 2,
        z: (spine.worldPosition.z + shoulder.worldPosition.z) / 2,
      }
      const segmentPoint = screenOf(camera, segment, width, height)
      const segmentHit = pickAt(overlay.hitTargets, camera, width, height, segmentPoint)!
      expect(segmentHit).not.toBeNull()
      expect(segmentHit.id).toBe(segmentId)
      expect(segmentHit.kind).toBe('segment')
      expect(segmentHit.jointId).toBe('character-shoulder-left')
      expect(segmentHit.segmentId).toBe(segmentId)
      expect(segmentHit.parentJointId).toBe('character-spine')
      expect(segmentHit.name).toBe('Spine → Left Shoulder')
      expect(segmentHit.distancePx).toBeLessThan(1e-6)
    } finally {
      overlay.dispose()
    }
  })

  it('returns null for empty space and invalid viewport/pointer input', () => {
    const { overlay } = overlayFor()
    try {
      const camera = aimCamera(perspectiveCamera(width, height), [0, 1.8, 5.5], [0, 1.8, 0])
      expect(pickAt(overlay.hitTargets, camera, width, height, { x: 4, y: 4 })).toBeNull()
      expect(pickAt(overlay.hitTargets, camera, 0, height, { x: 400, y: 300 })).toBeNull()
      expect(pickAt(overlay.hitTargets, camera, width, -5, { x: 400, y: 300 })).toBeNull()
      expect(pickAt(overlay.hitTargets, camera, Number.NaN, height, { x: 400, y: 300 })).toBeNull()
      expect(pickAt(overlay.hitTargets, camera, width, height, { x: NaN, y: 300 })).toBeNull()
      expect(pickAt(overlay.hitTargets, camera, width, height, { x: 400, y: Infinity })).toBeNull()
    } finally {
      overlay.dispose()
    }
  })

  it('prefers an eligible joint over a link at its endpoint', () => {
    const { overlay, model } = overlayFor()
    try {
      const camera = aimCamera(perspectiveCamera(width, height), [0, 1.8, 5.5], [0, 1.8, 0])
      const shoulder = findRigJoint(model, 'character-shoulder-left')!
      const spine = findRigJoint(model, 'character-spine')!
      const jointScreen = screenOf(camera, shoulder.worldPosition, width, height)
      const midline = {
        x: (shoulder.worldPosition.x + spine.worldPosition.x) / 2,
        y: (shoulder.worldPosition.y + spine.worldPosition.y) / 2,
        z: (shoulder.worldPosition.z + spine.worldPosition.z) / 2,
      }
      const midlineScreen = screenOf(camera, midline, width, height)
      const direction = {
        x: midlineScreen.x - jointScreen.x,
        y: midlineScreen.y - jointScreen.y,
      }
      const length = Math.hypot(direction.x, direction.y)
      // Two pixels from the joint, along the bone: the link is directly
      // under the pointer, while the joint is still within its radius.
      const pointer = {
        x: jointScreen.x + (direction.x / length) * 2,
        y: jointScreen.y + (direction.y / length) * 2,
      }
      const jointFirst = pickAt(overlay.hitTargets, camera, width, height, pointer)!
      expect(jointFirst.kind).toBe('joint')
      expect(jointFirst.id).toBe('character-shoulder-left')

      // Removing the joint reveals that the link was also eligible there.
      const withoutJoint = overlay.hitTargets.filter(
        (target) => !(target.kind === 'joint' && target.id === 'character-shoulder-left'),
      )
      const linkOnly = pickAt(withoutJoint, camera, width, height, pointer)!
      expect(linkOnly.kind).toBe('segment')
      expect(linkOnly.id).toBe(rigSegmentIdForJoint('character-shoulder-left'))
      expect(linkOnly.distancePx).toBeLessThan(2)
    } finally {
      overlay.dispose()
    }
  })

  it('breaks overlapping joint ties deterministically by id and lock state', () => {
    const { overlay, model } = overlayFor()
    try {
      const camera = aimCamera(perspectiveCamera(width, height), [0, 1.9, 5.5], [0, 1.9, 0])
      const hand = findRigJoint(model, 'character-hand-left')!
      const elbow = findRigJoint(model, 'character-elbow-left')!
      expect(hand.worldPosition).toEqual(elbow.worldPosition)
      const pointer = screenOf(camera, hand.worldPosition, width, height)
      const first = pickAt(overlay.hitTargets, camera, width, height, pointer)!
      expect(first.id).toBe('character-elbow-left')
      expect(first.kind).toBe('joint')
      // Target order never changes the tie-break.
      const reversed = [...overlay.hitTargets].reverse()
      expect(pickAt(reversed, camera, width, height, pointer)!.id).toBe('character-elbow-left')
    } finally {
      overlay.dispose()
    }

    const locked = overlayFor({ lockedJointIds: ['character-elbow-left'] })
    try {
      const camera = aimCamera(perspectiveCamera(width, height), [0, 1.9, 5.5], [0, 1.9, 0])
      const hand = findRigJoint(locked.model, 'character-hand-left')!
      const pointer = screenOf(camera, hand.worldPosition, width, height)
      // The locked elbow is skipped; the unlocked coincident hand is chosen.
      const hit = pickAt(locked.overlay.hitTargets, camera, width, height, pointer)!
      expect(hit.id).toBe('character-hand-left')
      expect(hit.kind).toBe('joint')
    } finally {
      locked.overlay.dispose()
    }
  })
})

describe('deterministic depth and id tie-breaks', () => {
  const width = 400
  const height = 400

  function frontCamera(): THREE.PerspectiveCamera {
    const camera = perspectiveCamera(width, height, 90, 0.1, 100)
    aimCamera(camera, [0, 0, 0], [0, 0, -1])
    return camera
  }

  it('chooses the nearer camera depth before id for overlapping joints', () => {
    const camera = frontCamera()
    const near = jointTarget('z-near', [0.5, 0, -2])
    const far = jointTarget('a-far', [1, 0, -4])
    const pointer = screenOf(camera, near.from, width, height)
    expect(pointer.x).toBeCloseTo(250, 6)
    expect(pointer.y).toBeCloseTo(200, 6)
    expect(pickAt([far, near], camera, width, height, pointer)!.id).toBe('z-near')
    expect(pickAt([near, far], camera, width, height, pointer)!.id).toBe('z-near')
  })

  it('uses lexicographic stable ids when distance and depth tie', () => {
    const camera = frontCamera()
    const alpha = jointTarget('a-joint', [0.5, 0, -2])
    const beta = jointTarget('b-joint', [0.5, 0, -2])
    const pointer = screenOf(camera, alpha.from, width, height)
    expect(pickAt([beta, alpha], camera, width, height, pointer)!.id).toBe('a-joint')
    expect(pickAt([alpha, beta], camera, width, height, pointer)!.id).toBe('a-joint')
  })

  it('ties overlapping segments by depth then stable segment id', () => {
    const camera = frontCamera()
    const nearSegment = segmentTarget(
      'segment:zeta',
      [-0.5, 0, -2],
      [0.5, 0, -2],
    )
    const farSegment = segmentTarget(
      'segment:alpha',
      [-1, 0, -4],
      [1, 0, -4],
    )
    const pointer = { x: 200, y: 200 }
    expect(pickAt([farSegment, nearSegment], camera, width, height, pointer)!.id).toBe(
      'segment:zeta',
    )
    expect(pickAt([nearSegment, farSegment], camera, width, height, pointer)!.id).toBe(
      'segment:zeta',
    )

    const sameDepthB = segmentTarget('segment:b', [-0.5, 0, -2], [0.5, 0, -2])
    const sameDepthA = segmentTarget('segment:a', [-0.5, 0, -2], [0.5, 0, -2])
    expect(pickAt([sameDepthB, sameDepthA], camera, width, height, pointer)!.id).toBe(
      'segment:a',
    )
    expect(pickAt([sameDepthA, sameDepthB], camera, width, height, pointer)!.id).toBe(
      'segment:a',
    )
  })

  it('skips locked targets and falls through to the next eligible one', () => {
    const camera = frontCamera()
    const joint = jointTarget('joint-locked', [0, 0, -2], { locked: true })
    const pointer = screenOf(camera, joint.from, width, height)
    expect(pickAt([joint], camera, width, height, pointer)).toBeNull()
    const link = segmentTarget('segment:link', [-0.5, 0, -2], [0.5, 0, -2])
    const hit = pickAt([joint, link], camera, width, height, pointer)!
    expect(hit.kind).toBe('segment')
    expect(hit.id).toBe('segment:link')
    expect(pickAt([joint, { ...link, locked: true }], camera, width, height, pointer)).toBeNull()
  })

  it('skips zero-length links while keeping a joint at the same point', () => {
    const camera = frontCamera()
    const degenerate = segmentTarget('segment:zero', [0, 0, -2], [0, 0, -2])
    const pointer = { x: 200, y: 200 }
    expect(pickAt([degenerate], camera, width, height, pointer)).toBeNull()
    const joint = jointTarget('joint-zero', [0, 0, -2])
    const hit = pickAt([degenerate, joint], camera, width, height, pointer)!
    expect(hit.kind).toBe('joint')
    expect(hit.id).toBe('joint-zero')
  })
})

describe('orthographic projection and near clipping', () => {
  const width = 400
  const height = 400

  it('picks joints and segments under an orthographic camera', () => {
    const { overlay, model } = overlayFor()
    try {
      const camera = aimCamera(
        orthoCamera(width, height, 4),
        [0, 1.8, 5.5],
        [0, 1.8, 0],
      ) as THREE.OrthographicCamera
      const shoulder = findRigJoint(model, 'character-shoulder-left')!
      const spine = findRigJoint(model, 'character-spine')!
      const jointPointer = screenOf(camera, shoulder.worldPosition, width, height)
      const jointHit = pickAt(overlay.hitTargets, camera, width, height, jointPointer)!
      expect(jointHit.kind).toBe('joint')
      expect(jointHit.id).toBe('character-shoulder-left')

      const midpoint = {
        x: (spine.worldPosition.x + shoulder.worldPosition.x) / 2,
        y: (spine.worldPosition.y + shoulder.worldPosition.y) / 2,
        z: (spine.worldPosition.z + shoulder.worldPosition.z) / 2,
      }
      const segmentPointer = screenOf(camera, midpoint, width, height)
      const segmentHit = pickAt(overlay.hitTargets, camera, width, height, segmentPointer)!
      expect(segmentHit.kind).toBe('segment')
      expect(segmentHit.id).toBe(rigSegmentIdForJoint('character-shoulder-left'))
    } finally {
      overlay.dispose()
    }
  })

  it('projects with the orthographic frustum rather than a perspective divide', () => {
    const camera = orthoCamera(width, height, 2, 0.1, 100)
    aimCamera(camera, [0, 0, 5], [0, 0, 0])
    // halfWidth = halfHeight = 1: (0.9, 0.9) maps to NDC (0.9, 0.9).
    const target = jointTarget('ortho-joint', [0.9, 0.9, 0])
    const pointer = { x: width * 0.95, y: height * 0.05 }
    const hit = pickAt([target], camera, width, height, pointer)!
    expect(hit.id).toBe('ortho-joint')
    // A perspective camera at the same distance maps the joint far from there.
    const perspective = aimCamera(perspectiveCamera(width, height, 45), [0, 0, 5], [0, 0, 0])
    expect(pickAt([target], perspective, width, height, pointer)).toBeNull()
  })

  it('clips near/far for joints in both projection types', () => {
    const perspective = aimCamera(perspectiveCamera(width, height, 90, 1, 100), [0, 0, 0], [0, 0, -1])
    const ortho = aimCamera(orthoCamera(width, height, 4, 1, 10), [0, 0, 0], [0, 0, -1])
    const center = { x: 200, y: 200 }
    for (const camera of [perspective, ortho]) {
      expect(
        pickAt([jointTarget('before-near', [0, 0, -0.5])], camera, width, height, center),
      ).toBeNull()
      expect(
        pickAt([jointTarget('visible', [0, 0, -2])], camera, width, height, center)!.id,
      ).toBe('visible')
    }
    // Far plane clipping on both cameras.
    expect(
      pickAt([jointTarget('beyond-far', [0, 0, -150])], perspective, width, height, center),
    ).toBeNull()
    expect(
      pickAt([jointTarget('beyond-far', [0, 0, -50])], ortho, width, height, center),
    ).toBeNull()
  })

  it('clips perspective segments to the near plane before projection', () => {
    const camera = aimCamera(perspectiveCamera(width, height, 90, 1, 100), [0, 0, 0], [0, 0, -1])
    // Vertical-in-depth link at constant x=0.2, starting between camera and
    // near plane (z=-0.5) and ending in front of the camera (z=-3).
    const crossing = segmentTarget('segment:crossing', [0.2, 0, -0.5], [0.2, 0, -3])
    // Unclipped near endpoint would project to x=280; the visible portion
    // starts at z=-1 -> x=240 and ends at z=-3 -> x=213.33.
    expect(pickAt([crossing], camera, width, height, { x: 280, y: 200 })).toBeNull()
    const nearHit = pickAt([crossing], camera, width, height, { x: 240, y: 200 })!
    expect(nearHit.id).toBe('segment:crossing')
    expect(nearHit.distancePx).toBeLessThan(1e-6)
    const middleHit = pickAt([crossing], camera, width, height, { x: 220, y: 200 })!
    expect(middleHit.id).toBe('segment:crossing')
    expect(middleHit.distancePx).toBeLessThan(1e-6)

    const behindNear = segmentTarget('segment:behind-near', [0, 0, -0.9], [0, 0, -0.2])
    expect(pickAt([behindNear], camera, width, height, { x: 200, y: 200 })).toBeNull()
    const behindCamera = segmentTarget('segment:behind-camera', [0, 0, 1], [0, 0, 2])
    expect(pickAt([behindCamera], camera, width, height, { x: 200, y: 200 })).toBeNull()
    const fromBehind = segmentTarget('segment:from-behind', [0.2, 0, 1], [0.2, 0, -2])
    expect(pickAt([fromBehind], camera, width, height, { x: 240, y: 200 })!.id).toBe(
      'segment:from-behind',
    )
  })

  it('clips orthographic segments to the near plane', () => {
    const camera = aimCamera(orthoCamera(width, height, 4, 1, 10), [0, 0, 0], [0, 0, -1])
    // halfWidth is 2, so x=0.5 maps to screen x = (0.5/2 * 0.5 + 0.5) * 400 = 250.
    const pointer = { x: 250, y: 200 }
    const entirelyBeforeNear = segmentTarget(
      'segment:before-near',
      [0.5, 0, -0.2],
      [0.5, 0, -0.9],
    )
    expect(pickAt([entirelyBeforeNear], camera, width, height, pointer)).toBeNull()
    const crossing = segmentTarget('segment:crossing', [0.5, 0, -0.5], [0.5, 0, -2])
    expect(pickAt([crossing], camera, width, height, pointer)!.id).toBe('segment:crossing')
    const behindCamera = segmentTarget('segment:behind', [0, 0, 1], [0, 0, 3])
    expect(pickAt([behindCamera], camera, width, height, { x: 200, y: 200 })).toBeNull()
  })
})

describe('masks, isolation and resize behaviour', () => {
  it('respects hidden, isolated and locked overlay targets', () => {
    const model = characterModel()
    const width = 800
    const height = 600
    const camera = aimCamera(perspectiveCamera(width, height), [0, 1.8, 5.5], [0, 1.8, 0])
    const shoulder = findRigJoint(model, 'character-shoulder-left')!
    const shoulderRight = findRigJoint(model, 'character-shoulder-right')!
    const spine = findRigJoint(model, 'character-spine')!
    const shoulderPointer = screenOf(camera, shoulder.worldPosition, width, height)
    const shoulderRightPointer = screenOf(camera, shoulderRight.worldPosition, width, height)
    const spinePointer = screenOf(camera, spine.worldPosition, width, height)
    const midpoint = {
      x: (spine.worldPosition.x + shoulder.worldPosition.x) / 2,
      y: (spine.worldPosition.y + shoulder.worldPosition.y) / 2,
      z: (spine.worldPosition.z + shoulder.worldPosition.z) / 2,
    }
    const midpointPointer = screenOf(camera, midpoint, width, height)

    const hidden = overlayFor({ hiddenJointIds: ['character-shoulder-left'] })
    try {
      expect(pickAt(hidden.overlay.hitTargets, camera, width, height, shoulderPointer)).toBeNull()
      expect(
        pickAt(hidden.overlay.hitTargets, camera, width, height, midpointPointer),
      ).toBeNull()
      expect(
        pickAt(hidden.overlay.hitTargets, camera, width, height, spinePointer)!.id,
      ).toBe('character-spine')
    } finally {
      hidden.overlay.dispose()
    }

    const isolated = overlayFor({
      visibleJointIds: ['character-spine', 'character-shoulder-left'],
    })
    try {
      expect(
        pickAt(isolated.overlay.hitTargets, camera, width, height, shoulderRightPointer),
      ).toBeNull()
      expect(
        pickAt(isolated.overlay.hitTargets, camera, width, height, shoulderPointer)!.id,
      ).toBe('character-shoulder-left')
      const linkHit = pickAt(
        isolated.overlay.hitTargets,
        camera,
        width,
        height,
        midpointPointer,
      )!
      expect(linkHit.kind).toBe('segment')
      expect(linkHit.id).toBe(rigSegmentIdForJoint('character-shoulder-left'))
    } finally {
      isolated.overlay.dispose()
    }

    const lockedJoint = overlayFor({
      lockedJointIds: ['character-elbow-left', 'character-hand-left'],
    })
    try {
      const elbowLeft = findRigJoint(model, 'character-elbow-left')!
      const shoulderLeft = findRigJoint(model, 'character-shoulder-left')!
      const elbowPointer = screenOf(camera, elbowLeft.worldPosition, width, height)
      const lockedTargets = lockedJoint.overlay.hitTargets.filter(
        (target) => target.kind === 'joint' && target.id === 'character-elbow-left',
      )
      expect(lockedTargets).toHaveLength(1)
      expect(lockedTargets[0]!.locked).toBe(true)
      expect(pickAt(lockedJoint.overlay.hitTargets, camera, width, height, elbowPointer)).toBeNull()
      // The segment owned by the locked elbow joint is suppressed as well.
      const elbowLinkMidpoint = screenOf(
        camera,
        {
          x: (shoulderLeft.worldPosition.x + elbowLeft.worldPosition.x) / 2,
          y: (shoulderLeft.worldPosition.y + elbowLeft.worldPosition.y) / 2,
          z: (shoulderLeft.worldPosition.z + elbowLeft.worldPosition.z) / 2,
        },
        width,
        height,
      )
      expect(
        pickAt(lockedJoint.overlay.hitTargets, camera, width, height, elbowLinkMidpoint),
      ).toBeNull()
      // Unlocked joints and links remain pickable.
      expect(
        pickAt(lockedJoint.overlay.hitTargets, camera, width, height, spinePointer)!.id,
      ).toBe('character-spine')
      expect(
        pickAt(lockedJoint.overlay.hitTargets, camera, width, height, shoulderPointer)!.id,
      ).toBe('character-shoulder-left')
    } finally {
      lockedJoint.overlay.dispose()
    }

    const lockedSegment = overlayFor({
      lockedSegmentIds: [rigSegmentIdForJoint('character-spine')],
    })
    try {
      const spineSegmentMidpoint = screenOf(
        camera,
        {
          x: (spine.worldPosition.x + findRigJoint(model, 'character-hips')!.worldPosition.x) / 2,
          y: (spine.worldPosition.y + findRigJoint(model, 'character-hips')!.worldPosition.y) / 2,
          z: (spine.worldPosition.z + findRigJoint(model, 'character-hips')!.worldPosition.z) / 2,
        },
        width,
        height,
      )
      expect(
        pickAt(lockedSegment.overlay.hitTargets, camera, width, height, spineSegmentMidpoint),
      ).toBeNull()
      expect(
        pickAt(lockedSegment.overlay.hitTargets, camera, width, height, shoulderPointer)!.id,
      ).toBe('character-shoulder-left')
    } finally {
      lockedSegment.overlay.dispose()
    }
  })

  it('keeps pixel hit radii constant across perspective and orthographic resizes', () => {
    const target = jointTarget('resize-joint', [0, 0, 0])
    for (const [width, height] of [
      [640, 360],
      [1024, 700],
      [1280, 720],
    ] as const) {
      const perspective = aimCamera(perspectiveCamera(width, height), [0, 0, 5], [0, 0, 0])
      const ortho = aimCamera(orthoCamera(width, height, 4), [0, 0, 5], [0, 0, 0])
      for (const camera of [perspective, ortho]) {
        const center = screenOf(camera, target.from, width, height)
        expect(center.x).toBeCloseTo(width / 2, 6)
        expect(center.y).toBeCloseTo(height / 2, 6)
        expect(pickAt([target], camera, width, height, center)!.id).toBe('resize-joint')
        expect(
          pickAt([target], camera, width, height, {
            x: center.x + RIG_PICK_JOINT_RADIUS_PX - 0.5,
            y: center.y,
          })!.id,
        ).toBe('resize-joint')
        expect(
          pickAt([target], camera, width, height, {
            x: center.x + RIG_PICK_JOINT_RADIUS_PX + 1,
            y: center.y,
          }),
        ).toBeNull()
        expect(
          pickAt(
            [target],
            camera,
            width,
            height,
            { x: center.x + 3.5, y: center.y },
            { jointRadiusPx: 4 },
          )!.id,
        ).toBe('resize-joint')
        expect(
          pickAt(
            [target],
            camera,
            width,
            height,
            { x: center.x + 5, y: center.y },
            { jointRadiusPx: 4 },
          ),
        ).toBeNull()
      }
    }
  })

  it('uses the segment pixel radius for thick links and allows overrides', () => {
    const camera = aimCamera(perspectiveCamera(800, 600), [0, 0, 5], [0, 0, 0])
    const link = segmentTarget('segment:mid', [-1, 0, 0], [1, 0, 0])
    const center = { x: 400, y: 300 }
    expect(
      pickAt([link], camera, 800, 600, {
        x: center.x,
        y: center.y + RIG_PICK_SEGMENT_RADIUS_PX - 0.5,
      })!.id,
    ).toBe('segment:mid')
    expect(
      pickAt([link], camera, 800, 600, {
        x: center.x,
        y: center.y + RIG_PICK_SEGMENT_RADIUS_PX + 1,
      }),
    ).toBeNull()
    expect(
      pickAt(
        [link],
        camera,
        800,
        600,
        { x: center.x, y: center.y + 3.5 },
        { segmentRadiusPx: 4 },
      )!.id,
    ).toBe('segment:mid')
    expect(
      pickAt(
        [link],
        camera,
        800,
        600,
        { x: center.x, y: center.y + 5 },
        { segmentRadiusPx: 4 },
      ),
    ).toBeNull()
  })
})
