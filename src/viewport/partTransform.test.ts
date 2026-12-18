import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createNodeWorldMatrix, createPartWorldMatrix } from './meshGeometry'
import {
  canUseTransformPosePreview,
  captureMultiPartMove,
  captureMultiPartTransform,
  createTransformPosePreview,
  mergePoseOverrides,
  multiPartTransformDelta,
  planMultiPartMove,
  planMultiPartTransform,
  multiPartMoveBlockReason,
  poseOverridesFromTransforms,
  setNodeLocalTransform,
  setNodeLocalTransforms,
  setNodeLocalTransformsEdit,
  worldMatrixToLocalTransform,
} from './partTransform'

function transformWith(
  overrides: Partial<ReturnType<typeof createIdentityTransform>>,
): ReturnType<typeof createIdentityTransform> {
  return { ...createIdentityTransform(), ...overrides }
}

function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4): void {
  const actualElements = actual.elements
  const expectedElements = expected.elements
  for (let index = 0; index < 16; index += 1) {
    expect(actualElements[index]).toBeCloseTo(expectedElements[index], 10)
  }
}

function documentWithGroupedPart(): ProjectDocument {
  const group = createGroup({
    id: 'group-rig',
    name: 'Rig',
    transform: transformWith({ position: { x: 2, y: -1, z: 0.5 } }),
  })
  const part = createPart({
    id: 'part-button',
    name: 'Button',
    parentGroupId: group.id,
    transform: transformWith({
      position: { x: 1, y: 0.5, z: 0 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })

  return createProject({ groups: [group], parts: [part] })
}

describe('worldMatrixToLocalTransform', () => {
  it('removes a translated parent group from a moved world handle', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const targetWorld = new THREE.Matrix4().makeTranslation(5, 1, -0.5)

    const local = worldMatrixToLocalTransform(part, document, targetWorld)

    expect(local.position.x).toBeCloseTo(3, 10)
    expect(local.position.y).toBeCloseTo(2, 10)
    expect(local.position.z).toBeCloseTo(-1, 10)
    expect(local.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(local.scale).toEqual({ x: 1, y: 1, z: 1 })
  })

  it('removes a sampled parent override when converting a dragged handle', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const overrides = new Map([
      [
        'group-rig',
        {
          position: { x: 0, y: 4, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    const posedHandle = createPartWorldMatrix(part, document, overrides)
      .multiply(
        new THREE.Matrix4().makeTranslation(
          part.pivot.x,
          part.pivot.y,
          part.pivot.z,
        ),
      )

    const local = worldMatrixToLocalTransform(
      part,
      document,
      posedHandle,
      overrides,
    )

    expect(local.position.x).toBeCloseTo(part.position.x, 10)
    expect(local.position.y).toBeCloseTo(part.position.y, 10)
    expect(local.position.z).toBeCloseTo(part.position.z, 10)
  })

  it('keeps the saved pivot while converting rotation and scale', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const worldPivot = new THREE.Vector3(4, 2, 1)
    const worldRotation = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      Math.PI / 2,
    )
    const targetWorld = new THREE.Matrix4().compose(
      worldPivot,
      worldRotation,
      new THREE.Vector3(2, 3, 0.5),
    )

    const local = worldMatrixToLocalTransform(part, document, targetWorld)
    const next = setNodeLocalTransform(document, part.id, local)
    const composed = createPartWorldMatrix(next.parts[0], next).multiply(
      new THREE.Matrix4().makeTranslation(
        next.parts[0].pivot.x,
        next.parts[0].pivot.y,
        next.parts[0].pivot.z,
      ),
    )

    expect(next.parts[0].pivot).toEqual(part.pivot)
    expectMatrixClose(composed, targetWorld)
  })

  it('round-trips an unchanged node handle matrix', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const world = createPartWorldMatrix(part, document)
    const handleWorld = world.multiply(
      new THREE.Matrix4().makeTranslation(
        part.pivot.x,
        part.pivot.y,
        part.pivot.z,
      ),
    )

    const local = worldMatrixToLocalTransform(part, document, handleWorld)
    const next = setNodeLocalTransform(document, part.id, local)

    expect(next.parts[0].position.x).toBeCloseTo(part.position.x, 10)
    expect(next.parts[0].position.y).toBeCloseTo(part.position.y, 10)
    expect(next.parts[0].position.z).toBeCloseTo(part.position.z, 10)
    expectMatrixClose(
      createPartWorldMatrix(next.parts[0], next).multiply(
        new THREE.Matrix4().makeTranslation(
          next.parts[0].pivot.x,
          next.parts[0].pivot.y,
          next.parts[0].pivot.z,
        ),
      ),
      handleWorld,
    )
  })

  it('can update a group transform as well as a part', () => {
    const document = documentWithGroupedPart()
    const group = document.groups[0]
    const targetWorld = new THREE.Matrix4().makeTranslation(-3, 0, 2)

    const local = worldMatrixToLocalTransform(group, document, targetWorld)
    const next = setNodeLocalTransform(document, group.id, local)

    expect(next.groups[0].position).toEqual({ x: -3, y: 0, z: 2 })
    expect(next.parts[0]).toEqual(document.parts[0])
  })

  it('moves a nested group and all of its parts with one group edit', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: transformWith({
        position: { x: 2, y: 1, z: 0 },
        pivot: { x: 2, y: 1, z: 0 },
      }),
    })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
      transform: transformWith({ position: { x: 1, y: 0, z: 0 } }),
    })
    const part = createPart({
      id: 'part-wheel',
      name: 'Wheel',
      parentGroupId: nested.id,
    })
    const document = createProject({
      groups: [root, nested],
      parts: [part],
    })
    const before = createPartWorldMatrix(part, document)
    const beforeNested = document.groups[1]

    const handleWorld = createNodeWorldMatrix(root, document)
      .clone()
      .multiply(
        new THREE.Matrix4().makeTranslation(
          root.pivot.x,
          root.pivot.y,
          root.pivot.z,
        ),
      )
      .multiply(new THREE.Matrix4().makeTranslation(3, 0, -2))
    const local = worldMatrixToLocalTransform(root, document, handleWorld)
    const next = setNodeLocalTransform(document, root.id, local)

    expect(next.groups[1]).toEqual(beforeNested)
    expect(next.parts[0]).toEqual(part)
    expectMatrixClose(
      createPartWorldMatrix(next.parts[0], next),
      new THREE.Matrix4().makeTranslation(3, 0, -2).multiply(before),
    )
  })
})

describe('one completed handle gesture', () => {
  it('records exactly one undo step for many previews', () => {
    const document = documentWithGroupedPart()
    const session = new EditorSession(document)
    const start = session.document.parts[0]
    const startX = start.position.x

    session.begin()
    for (const x of [1.25, 1.75, 2.5, 3]) {
      session.preview((current) =>
        setNodeLocalTransform(current, 'part-button', {
          position: { x, y: start.position.y, z: start.position.z },
          rotation: start.rotation,
          scale: start.scale,
        }),
      )
    }

    expect(session.document.parts[0].position.x).toBe(3)
    expect(session.commit()).toBe(true)
    expect(session.document.parts[0].position.x).toBe(3)

    expect(session.undo()).toBe(true)
    expect(session.document.parts[0].position.x).toBe(startX)
    expect(session.canUndo).toBe(false)
  })

  it('records one undo step for a whole-group move', () => {
    const document = documentWithGroupedPart()
    const session = new EditorSession(document)
    const group = session.document.groups[0]
    const start = session.document

    session.begin()
    for (const x of [2.5, 3, 4]) {
      session.preview((current) =>
        setNodeLocalTransform(current, group.id, {
          position: { x, y: group.position.y, z: group.position.z },
          rotation: group.rotation,
          scale: group.scale,
        }),
      )
    }
    expect(session.commit()).toBe(true)
    expect(session.document.groups[0].position.x).toBe(4)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('records no undo step for an unchanged gesture', () => {
    const document = documentWithGroupedPart()
    const session = new EditorSession(document)
    const part = session.document.parts[0]

    session.begin()
    session.preview((current) =>
      setNodeLocalTransform(current, part.id, {
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
      }),
    )

    expect(session.commit()).toBe(false)
    expect(session.canUndo).toBe(false)
  })
})

describe('transform pose preview samples (A7)', () => {
  it('freezes explicit baseline, named nodes and absolute pose overrides', () => {
    const document = documentWithIndependentParents()
    const transforms = new Map<
      string,
      ReturnType<typeof worldMatrixToLocalTransform>
    >([
      [
        'part-a',
        {
          position: { x: 3, y: -0.25, z: 1.5 },
          rotation: quaternionAroundY(Math.PI / 3),
          scale: { x: 1.25, y: 2, z: 0.5 },
        },
      ],
      [
        'part-b',
        {
          position: { x: -2, y: 4, z: -0.5 },
          rotation: quaternionAroundY(-Math.PI / 4),
          scale: { x: -1.5, y: 1, z: 2 },
        },
      ],
    ])
    const preview = createTransformPosePreview(document, transforms)
    expect(preview.baseline).toBe(document)
    expect(preview.nodeIds).toEqual(['part-a', 'part-b'])
    expect([...preview.poseOverrides.keys()]).toEqual(['part-a', 'part-b'])
    expect(preview.poseOverrides.get('part-a')).toEqual({
      position: { x: 3, y: -0.25, z: 1.5 },
      rotation: quaternionAroundY(Math.PI / 3),
      scale: { x: 1.25, y: 2, z: 0.5 },
    })
    // Mirrored scale survives verbatim and stays independent of later edits.
    const mirrored = preview.poseOverrides.get('part-b')!
    expect(mirrored.scale).toEqual({ x: -1.5, y: 1, z: 2 })
    transforms.get('part-b')!.position.x = 99
    expect(mirrored.position.x).toBe(-2)

    // The document itself is never mutated; a committed edit built from the
    // same absolute transforms matches applying those transforms once.
    expect(document.parts[0]!.position).toEqual({ x: 1, y: 0.5, z: 0 })
    const committed = setNodeLocalTransforms(document, transforms)
    expect(committed.parts[0]!.position).toEqual({ x: 3, y: -0.25, z: 1.5 })
    expect(committed.parts[1]!.scale).toEqual({ x: -1.5, y: 1, z: 2 })
  })

  it('limits the pose fast path to eligible modeling transform targets', () => {
    const document = documentWithIndependentParents()
    const base = {
      baseline: document,
      nodeIds: ['part-a'],
      viewState: createPartViewState(),
      editorMode: 'object',
      timelinePoseMode: false,
      pivotMode: false,
      animationActive: false,
      animationPlaying: false,
      animationPoseCount: 0,
    }
    expect(canUseTransformPosePreview(base)).toBe(true)
    // Groups and shared multi-selections are supported when editable.
    expect(
      canUseTransformPosePreview({ ...base, nodeIds: ['group-b'] }),
    ).toBe(true)
    expect(
      canUseTransformPosePreview({
        ...base,
        nodeIds: ['part-a', 'part-b'],
      }),
    ).toBe(true)

    // Non-modeling modes, pivots, timeline/Auto Key and animation fall back.
    expect(
      canUseTransformPosePreview({ ...base, editorMode: 'paint' }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, editorMode: 'shape' }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, editorMode: 'animate' }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, timelinePoseMode: true }),
    ).toBe(false)
    expect(canUseTransformPosePreview({ ...base, pivotMode: true })).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, animationActive: true }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, animationPlaying: true }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, animationPoseCount: 1 }),
    ).toBe(false)
    expect(canUseTransformPosePreview({ ...base, nodeIds: [] })).toBe(false)

    // Locked, hidden or missing targets and locked descendants fall back.
    expect(
      canUseTransformPosePreview({
        ...base,
        viewState: createPartViewState({ lockedPartIds: ['part-a'] }),
      }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({
        ...base,
        viewState: createPartViewState({ hiddenPartIds: ['part-a'] }),
      }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({ ...base, nodeIds: ['part-gone'] }),
    ).toBe(false)
    expect(
      canUseTransformPosePreview({
        ...base,
        nodeIds: ['part-a', 'part-b'],
        viewState: createPartViewState({ lockedPartIds: ['part-b'] }),
      }),
    ).toBe(false)
    const grouped = documentWithGroupedPart()
    expect(
      canUseTransformPosePreview({
        ...base,
        baseline: grouped,
        nodeIds: ['group-rig'],
        viewState: createPartViewState({ lockedPartIds: ['part-button'] }),
      }),
    ).toBe(false)
  })

  it('overlays preview overrides on sampled animation poses without mutating either', () => {
    const animation = new Map([
      [
        'group-rig',
        {
          position: { x: 4, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      [
        'part-a',
        {
          position: { x: 1, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 2, y: 2, z: 2 },
        },
      ],
    ])
    const transforms = new Map([
      [
        'part-a',
        {
          position: { x: -5, y: 1, z: 2 },
          rotation: quaternionAroundY(0.2),
          scale: { x: 0.5, y: 1, z: -3 },
        },
      ],
    ])
    const previewOverrides = poseOverridesFromTransforms(transforms)
    const merged = mergePoseOverrides(animation, previewOverrides)
    expect(merged).not.toBe(animation)
    expect(merged).not.toBe(previewOverrides)
    // Unrelated sampled tracks stay; the previewed node uses absolute values.
    expect(merged.get('group-rig')).toEqual(animation.get('group-rig'))
    expect(merged.get('part-a')).toEqual({
      position: { x: -5, y: 1, z: 2 },
      rotation: quaternionAroundY(0.2),
      scale: { x: 0.5, y: 1, z: -3 },
    })
    expect(animation.get('part-a')!.position).toEqual({ x: 1, y: 0, z: 0 })
    expect(mergePoseOverrides(animation, new Map())).toBe(animation)
    expect(mergePoseOverrides(new Map(), previewOverrides)).toBe(
      previewOverrides,
    )
  })
})

function quaternionAroundY(radians: number) {
  const quaternion = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    radians,
  )
  return {
    x: quaternion.x,
    y: quaternion.y,
    z: quaternion.z,
    w: quaternion.w,
  }
}

function documentWithIndependentParents(): ProjectDocument {
  const groupA = createGroup({
    id: 'group-a',
    name: 'Group A',
    transform: transformWith({
      position: { x: 2, y: -1, z: 0.5 },
      rotation: quaternionAroundY(Math.PI / 2),
    }),
  })
  const groupB = createGroup({
    id: 'group-b',
    name: 'Group B',
    transform: transformWith({
      position: { x: -1, y: 3, z: 0 },
      rotation: quaternionAroundY(-Math.PI / 2),
      scale: { x: 2, y: 1, z: 0.5 },
    }),
  })
  const partA = createPart({
    id: 'part-a',
    name: 'Part A',
    parentGroupId: groupA.id,
    transform: transformWith({
      position: { x: 1, y: 0.5, z: 0 },
      rotation: quaternionAroundY(0.25),
      scale: { x: 1.5, y: 1, z: 1 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })
  const partB = createPart({
    id: 'part-b',
    name: 'Part B',
    parentGroupId: groupB.id,
    transform: transformWith({
      position: { x: -0.5, y: 2, z: 1 },
      rotation: quaternionAroundY(-0.5),
      scale: { x: -1, y: 2, z: 1 },
      pivot: { x: -0.2, y: 0.4, z: 0.1 },
    }),
  })

  return createProject({
    groups: [groupA, groupB],
    parts: [partA, partB],
  })
}

describe('multi-part move gesture', () => {
  const center = { x: 0, y: 1, z: 0 }
  const emptyViewState = createPartViewState()

  it('moves parts under independently transformed parents by one world delta', () => {
    const document = documentWithIndependentParents()
    const capture = captureMultiPartMove(
      document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    expect(capture.baseline.partIds).toEqual(['part-a', 'part-b'])
    expect(capture.baseline.center).toEqual(center)

    // A snapped world delta: every component on the 0.25 snap increment.
    const plan = planMultiPartMove(capture.baseline, {
      x: 0.5,
      y: -0.25,
      z: 1,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect([...plan.transforms.keys()]).toEqual(['part-a', 'part-b'])

    const beforeWorld = document.parts.map((part) =>
      createPartWorldMatrix(part, document),
    )
    const next = setNodeLocalTransforms(document, plan.transforms)

    for (const [index, part] of next.parts.entries()) {
      const original = document.parts[index]
      expect(part.pivot).toEqual(original.pivot)
      expect(part.rotation).toEqual(original.rotation)
      expect(part.scale).toEqual(original.scale)
      expect(part.parentGroupId).toBe(original.parentGroupId)
      expect(part.mesh).toBe(original.mesh)
      expectMatrixClose(
        createPartWorldMatrix(part, next),
        new THREE.Matrix4()
          .makeTranslation(0.5, -0.25, 1)
          .multiply(beforeWorld[index]),
      )
    }
    expect(next.groups).toEqual(document.groups)
    expect(next.textures).toBe(document.textures)

    // Rotating/scaling parents turn the same world delta into different
    // parent-local position changes; neither equals the raw world delta.
    const localA = plan.transforms.get('part-a')!.position
    const localB = plan.transforms.get('part-b')!.position
    expect(localA).not.toEqual({ x: 1.5, y: 0.25, z: 1 })
    expect(localB).not.toEqual({ x: 0, y: 1.75, z: 2 })
  })

  it('plans every preview from the same baseline without drift', () => {
    const document = documentWithIndependentParents()
    const capture = captureMultiPartMove(
      document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const first = planMultiPartMove(capture.baseline, { x: 0.25, y: 0, z: 0 })
    const second = planMultiPartMove(capture.baseline, { x: 0.5, y: 0, z: 0 })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return

    const secondPart = document.parts[0]
    expect(second.transforms.get('part-a')!.position).not.toEqual(
      first.transforms.get('part-a')!.position,
    )
    // Position returns exactly to baseline-plus-second-delta, never
    // first-delta-plus-second-delta accumulated through a prior preview.
    const onlySecond = setNodeLocalTransforms(document, second.transforms)
    expect(onlySecond.parts[0].position).toEqual(
      second.transforms.get('part-a')!.position,
    )
    expect(secondPart.position.x).toBe(1)
  })

  it('records exactly one undo step for a multi-part move, then redoes both', () => {
    const document = documentWithIndependentParents()
    const session = new EditorSession(document)
    const capture = captureMultiPartMove(
      session.document,
      ['part-b', 'part-a'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return
    const start = session.document

    session.begin()
    for (const delta of [
      { x: 0.25, y: 0, z: 0 },
      { x: 0.5, y: -0.25, z: 0.25 },
      { x: 0.75, y: -0.25, z: 0.5 },
    ]) {
      const plan = planMultiPartMove(capture.baseline, delta)
      expect(plan.ok).toBe(true)
      if (!plan.ok) return
      session.preview(setNodeLocalTransformsEdit(plan.transforms))
    }

    const movedA = session.document.parts.find((part) => part.id === 'part-a')!
    const movedB = session.document.parts.find((part) => part.id === 'part-b')!
    expect(session.commit()).toBe(true)
    expect(session.document.parts.find((part) => part.id === 'part-a')).toEqual(
      movedA,
    )
    expect(session.document.parts.find((part) => part.id === 'part-b')).toEqual(
      movedB,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(true)

    expect(session.redo()).toBe(true)
    expect(session.document.parts.find((part) => part.id === 'part-a')).toEqual(
      movedA,
    )
    expect(session.document.parts.find((part) => part.id === 'part-b')).toEqual(
      movedB,
    )
    expect(session.canRedo).toBe(false)
  })

  it('cancelling a multi-part move restores baseline pose and history', () => {
    const document = documentWithIndependentParents()
    const session = new EditorSession(document)
    const capture = captureMultiPartMove(
      session.document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return
    const start = session.document

    session.begin()
    const plan = planMultiPartMove(capture.baseline, { x: 1, y: 0, z: 0 })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    session.preview(setNodeLocalTransformsEdit(plan.transforms))
    expect(session.document).not.toBe(start)

    expect(session.cancel()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
  })

  it('rejects an invalid delta as a whole and restores the baseline with zero', () => {
    const document = documentWithIndependentParents()
    const capture = captureMultiPartMove(
      document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const invalid = planMultiPartMove(capture.baseline, {
      x: Number.NaN,
      y: 0,
      z: 0,
    })
    expect(invalid.ok).toBe(false)

    const session = new EditorSession(document)
    const start = session.document
    session.begin()
    // The viewport falls back to the zero-delta map when a plan is rejected,
    // so an invalid frame never leaves a subset of the selection moved.
    const fallback = planMultiPartMove(capture.baseline, { x: 0, y: 0, z: 0 })
    expect(fallback.ok).toBe(true)
    if (fallback.ok) {
      session.preview(setNodeLocalTransformsEdit(fallback.transforms))
    }
    expect(session.commit()).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('blocks the whole gesture when any member is locked, hidden or missing', () => {
    const document = documentWithIndependentParents()

    const locked = captureMultiPartMove(
      document,
      ['part-a', 'part-b'],
      center,
      createPartViewState({ lockedPartIds: ['part-b'] }),
    )
    expect(locked.ok).toBe(false)
    if (!locked.ok) expect(locked.reason).toContain('Locked')

    const hidden = captureMultiPartMove(
      document,
      ['part-a', 'part-b'],
      center,
      createPartViewState({ hiddenPartIds: ['part-a'] }),
    )
    expect(hidden.ok).toBe(false)
    if (!hidden.ok) expect(hidden.reason).toContain('Hidden')

    const missing = captureMultiPartMove(
      document,
      ['part-a', 'part-gone'],
      center,
      emptyViewState,
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toContain('part-gone')

    expect(
      multiPartMoveBlockReason(document, ['part-a'], emptyViewState),
    ).not.toBeNull()
    expect(
      multiPartMoveBlockReason(
        document,
        ['part-a', 'part-b'],
        emptyViewState,
      ),
    ).toBeNull()
  })

  it('blocks a gesture whose parent transform is singular', () => {
    const group = createGroup({
      id: 'group-flat',
      name: 'Flat',
      transform: transformWith({ scale: { x: 0, y: 1, z: 1 } }),
    })
    const part = createPart({ id: 'part-flat', name: 'Flat part' })
    const child = createPart({
      id: 'part-child',
      name: 'Child',
      parentGroupId: group.id,
    })
    const document = createProject({
      groups: [group],
      parts: [part, child],
    })

    const capture = captureMultiPartMove(
      document,
      ['part-flat', 'part-child'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(false)
    if (!capture.ok) expect(capture.reason).toContain('Child')
  })

  it('rejects a transform map naming an unknown node without touching parts', () => {
    const document = documentWithIndependentParents()
    const transforms = new Map([
      [
        'part-a',
        {
          position: { x: 9, y: 9, z: 9 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
      [
        'part-gone',
        {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    ])

    expect(() => setNodeLocalTransforms(document, transforms)).toThrow(
      'part-gone',
    )
    expect(document.parts[0].position).toEqual({ x: 1, y: 0.5, z: 0 })
  })
})

function documentWithRootPair(): ProjectDocument {
  const partA = createPart({
    id: 'part-a',
    name: 'Part A',
    transform: transformWith({
      position: { x: 1, y: 0.5, z: 0 },
      rotation: quaternionAroundY(0.25),
      scale: { x: 1.5, y: 1, z: 1 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })
  const partB = createPart({
    id: 'part-b',
    name: 'Part B',
    transform: transformWith({
      position: { x: -1.5, y: 1, z: 2 },
      rotation: quaternionAroundY(-0.5),
      scale: { x: -1, y: 2, z: 1 },
      pivot: { x: -0.2, y: 0.4, z: 0.1 },
    }),
  })
  return createProject({ parts: [partA, partB] })
}

function documentWithAxisAlignedPair(): ProjectDocument {
  const partA = createPart({
    id: 'part-a',
    name: 'Part A',
    transform: transformWith({
      position: { x: 1, y: 0, z: 0 },
      scale: { x: 1.5, y: 1, z: 1 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })
  const partB = createPart({
    id: 'part-b',
    name: 'Part B',
    transform: transformWith({
      position: { x: -1, y: 0.5, z: 0.25 },
      scale: { x: 1, y: 2, z: 0.5 },
      pivot: { x: -0.2, y: 0.4, z: 0.1 },
    }),
  })
  return createProject({ parts: [partA, partB] })
}

describe('multi-part rotate/resize gesture', () => {
  const center = { x: 0.25, y: 1, z: 0.5 }
  const emptyViewState = createPartViewState()
  const identity = new THREE.Quaternion()

  function handleAt(
    at: { x: number; y: number; z: number },
    quaternion: THREE.Quaternion = identity,
    scale: THREE.Vector3 = new THREE.Vector3(1, 1, 1),
  ): THREE.Matrix4 {
    return new THREE.Matrix4().compose(
      new THREE.Vector3(at.x, at.y, at.z),
      quaternion,
      scale,
    )
  }

  function deltaAboutCenter(
    quaternion: THREE.Quaternion = identity,
    scale: THREE.Vector3 = new THREE.Vector3(1, 1, 1),
  ): THREE.Matrix4 {
    return multiPartTransformDelta(
      handleAt(center),
      handleAt(center, quaternion, scale),
    )
  }

  function captureRootPair(document: ProjectDocument) {
    return captureMultiPartTransform(
      document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
  }

  function expectWorldsFollowDelta(
    document: ProjectDocument,
    next: ProjectDocument,
    delta: THREE.Matrix4,
  ): void {
    for (const part of next.parts) {
      const original = document.parts.find((candidate) => candidate.id === part.id)!
      expect(part.pivot).toEqual(original.pivot)
      expect(part.parentGroupId).toBe(original.parentGroupId)
      expect(part.mesh).toBe(original.mesh)
      expectMatrixClose(
        createPartWorldMatrix(part, next),
        delta.clone().multiply(createPartWorldMatrix(original, document)),
      )
    }
  }

  it('rotates both parts about the shared centre, pivots preserved', () => {
    const document = documentWithRootPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const delta = deltaAboutCenter(
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 2,
      ),
    )
    const plan = planMultiPartTransform(capture.baseline, delta)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    const next = setNodeLocalTransforms(document, plan.transforms)
    expectWorldsFollowDelta(document, next, delta)
    expect([...plan.transforms.keys()]).toEqual(['part-a', 'part-b'])

    // Each part's saved pivot orbits the centre rigidly: its distance to
    // the centre is unchanged and its world point follows D exactly.
    const centrePoint = new THREE.Vector3(center.x, center.y, center.z)
    for (const part of next.parts) {
      const original = document.parts.find(
        (candidate) => candidate.id === part.id,
      )!
      const pivotBefore = new THREE.Vector3(
        original.pivot.x,
        original.pivot.y,
        original.pivot.z,
      ).applyMatrix4(createPartWorldMatrix(original, document))
      const pivotAfter = new THREE.Vector3(
        part.pivot.x,
        part.pivot.y,
        part.pivot.z,
      ).applyMatrix4(createPartWorldMatrix(part, next))
      expect(pivotAfter.distanceTo(centrePoint)).toBeCloseTo(
        pivotBefore.distanceTo(centrePoint),
        9,
      )
      const expectedPivot = pivotBefore.clone().applyMatrix4(delta)
      expect(pivotAfter.x).toBeCloseTo(expectedPivot.x, 9)
      expect(pivotAfter.y).toBeCloseTo(expectedPivot.y, 9)
      expect(pivotAfter.z).toBeCloseTo(expectedPivot.z, 9)
      expect(part.rotation).not.toEqual(original.rotation)
    }
  })

  it('resizes both parts about the shared centre with one uniform scale', () => {
    const document = documentWithRootPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const delta = deltaAboutCenter(
      identity,
      new THREE.Vector3(2, 2, 2),
    )
    const plan = planMultiPartTransform(capture.baseline, delta)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    const next = setNodeLocalTransforms(document, plan.transforms)
    expectWorldsFollowDelta(document, next, delta)

    const scaleA = plan.transforms.get('part-a')!.scale
    expect(scaleA.x).toBeCloseTo(3, 9)
    expect(scaleA.y).toBeCloseTo(2, 9)
    expect(scaleA.z).toBeCloseTo(2, 9)
    const scaleB = plan.transforms.get('part-b')!.scale
    expect(Math.abs(scaleB.x)).toBeCloseTo(2, 9)
    expect(Math.abs(scaleB.y)).toBeCloseTo(4, 9)
    expect(Math.abs(scaleB.z)).toBeCloseTo(2, 9)
    // Pure resize keeps each part's rotation (same hemisphere as baseline).
    for (const part of document.parts) {
      const planned = plan.transforms.get(part.id)!
      const dot =
        planned.rotation.x * part.rotation.x +
        planned.rotation.y * part.rotation.y +
        planned.rotation.z * part.rotation.z +
        planned.rotation.w * part.rotation.w
      expect(Math.abs(dot)).toBeCloseTo(1, 9)
    }
  })

  it('applies a non-uniform resize to axis-aligned parts', () => {
    const document = documentWithAxisAlignedPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const delta = deltaAboutCenter(
      identity,
      new THREE.Vector3(2, 1, 0.5),
    )
    const plan = planMultiPartTransform(capture.baseline, delta)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    const next = setNodeLocalTransforms(document, plan.transforms)
    expectWorldsFollowDelta(document, next, delta)
    expect(plan.transforms.get('part-a')!.scale).toEqual({ x: 3, y: 1, z: 0.5 })
    expect(plan.transforms.get('part-b')!.scale).toEqual({ x: 2, y: 2, z: 0.25 })
  })

  it('plans every sample from the same baseline without drift', () => {
    const document = documentWithRootPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const small = deltaAboutCenter(
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        0.25,
      ),
    )
    const large = deltaAboutCenter(
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 2,
      ),
    )
    const first = planMultiPartTransform(capture.baseline, small)
    const second = planMultiPartTransform(capture.baseline, large)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.transforms.get('part-a')!.position).not.toEqual(
      first.transforms.get('part-a')!.position,
    )

    // Applying only the second sample to the original document matches
    // D2 × worldStart exactly — never D2 × D1 accumulated.
    const next = setNodeLocalTransforms(document, second.transforms)
    expectWorldsFollowDelta(document, next, large)
    expect(document.parts[0].position).toEqual({ x: 1, y: 0.5, z: 0 })
  })

  it('records exactly one undo step for a rotate-then-resize drag', () => {
    const document = documentWithRootPair()
    const session = new EditorSession(document)
    const capture = captureMultiPartTransform(
      session.document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return
    const start = session.document

    session.begin()
    for (const delta of [
      deltaAboutCenter(
        new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          0.5,
        ),
      ),
      deltaAboutCenter(identity, new THREE.Vector3(1.5, 1.5, 1.5)),
    ]) {
      const plan = planMultiPartTransform(capture.baseline, delta)
      expect(plan.ok).toBe(true)
      if (!plan.ok) return
      session.preview(setNodeLocalTransformsEdit(plan.transforms))
    }
    const resizedA = session.document.parts.find((part) => part.id === 'part-a')!
    const resizedB = session.document.parts.find((part) => part.id === 'part-b')!

    expect(session.commit()).toBe(true)
    expect(session.document.parts.find((part) => part.id === 'part-a')).toEqual(
      resizedA,
    )
    expect(session.document.parts.find((part) => part.id === 'part-b')).toEqual(
      resizedB,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    expect(session.redo()).toBe(true)
    expect(session.document.parts.find((part) => part.id === 'part-a')).toEqual(
      resizedA,
    )
    expect(session.document.parts.find((part) => part.id === 'part-b')).toEqual(
      resizedB,
    )
    expect(session.canRedo).toBe(false)
  })

  it('rejects a shear-producing rotation as a whole, then recovers in one drag', () => {
    const document = documentWithIndependentParents()
    const capture = captureMultiPartTransform(
      document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    // Rotating about Y cannot be represented under part-b's non-uniformly
    // scaled, counter-rotated parent without shear: the whole plan fails
    // and names the offending member. No partial map is produced.
    const shearDelta = deltaAboutCenter(
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 2,
      ),
    )
    const rejected = planMultiPartTransform(capture.baseline, shearDelta)
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.reason).toContain('part-b')

    // A uniform scale about the same centre is representable for both.
    const recovered = planMultiPartTransform(
      capture.baseline,
      deltaAboutCenter(identity, new THREE.Vector3(1.5, 1.5, 1.5)),
    )
    expect(recovered.ok).toBe(true)
    if (!recovered.ok) return
    const next = setNodeLocalTransforms(document, recovered.transforms)
    expectWorldsFollowDelta(
      document,
      next,
      deltaAboutCenter(identity, new THREE.Vector3(1.5, 1.5, 1.5)),
    )
  })

  it('leaves members and history at baseline when released on a rejected delta', () => {
    const document = documentWithIndependentParents()
    const session = new EditorSession(document)
    const capture = captureMultiPartTransform(
      session.document,
      ['part-a', 'part-b'],
      center,
      emptyViewState,
    )
    expect(capture.ok).toBe(true)
    if (!capture.ok) return
    const start = session.document

    session.begin()
    // Valid sample previews normally...
    const valid = planMultiPartTransform(
      capture.baseline,
      deltaAboutCenter(identity, new THREE.Vector3(1.5, 1.5, 1.5)),
    )
    expect(valid.ok).toBe(true)
    if (!valid.ok) return
    session.preview(setNodeLocalTransformsEdit(valid.transforms))
    expect(session.document).not.toBe(start)

    // ...then a shear sample is rejected: the viewport previews the
    // baseline pose, and releasing there cancels instead of committing.
    const rejected = planMultiPartTransform(
      capture.baseline,
      deltaAboutCenter(
        new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          Math.PI / 2,
        ),
      ),
    )
    expect(rejected.ok).toBe(false)
    const fallback = planMultiPartMove(capture.baseline, { x: 0, y: 0, z: 0 })
    expect(fallback.ok).toBe(true)
    if (fallback.ok) {
      session.preview(setNodeLocalTransformsEdit(fallback.transforms))
    }

    expect(session.cancel()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
  })

  it('rejects singular and non-finite deltas', () => {
    const document = documentWithRootPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const singular = planMultiPartTransform(
      capture.baseline,
      deltaAboutCenter(identity, new THREE.Vector3(0, 1, 1)),
    )
    expect(singular.ok).toBe(false)
    if (!singular.ok) expect(singular.reason).toContain('singular')

    const nonFinite = new THREE.Matrix4().makeTranslation(
      Number.NaN,
      0,
      0,
    )
    const invalid = planMultiPartTransform(capture.baseline, nonFinite)
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.reason).toContain('invalid')
  })

  it('keeps an identity delta byte-identical to the baseline transforms', () => {
    const document = documentWithRootPair()
    const capture = captureRootPair(document)
    expect(capture.ok).toBe(true)
    if (!capture.ok) return

    const plan = planMultiPartTransform(
      capture.baseline,
      new THREE.Matrix4(),
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    for (const part of document.parts) {
      expect(plan.transforms.get(part.id)).toEqual({
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
      })
    }

    const session = new EditorSession(document)
    const start = session.document
    session.begin()
    session.preview(setNodeLocalTransformsEdit(plan.transforms))
    expect(session.commit()).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('blocks rotate/resize when a member is locked, hidden or missing', () => {
    const document = documentWithRootPair()

    const locked = captureMultiPartTransform(
      document,
      ['part-a', 'part-b'],
      center,
      createPartViewState({ lockedPartIds: ['part-b'] }),
    )
    expect(locked.ok).toBe(false)
    if (!locked.ok) expect(locked.reason).toContain('Locked')

    const hidden = captureMultiPartTransform(
      document,
      ['part-a', 'part-b'],
      center,
      createPartViewState({ hiddenPartIds: ['part-a'] }),
    )
    expect(hidden.ok).toBe(false)
    if (!hidden.ok) expect(hidden.reason).toContain('Hidden')

    const missing = captureMultiPartTransform(
      document,
      ['part-a', 'part-gone'],
      center,
      emptyViewState,
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toContain('part-gone')
  })
})
