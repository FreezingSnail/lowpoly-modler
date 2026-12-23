import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { createBoxMesh } from '../editor/primitives'
import {
  InspectionError,
  MAX_MOTION_ANALYSIS_PAIRS,
  MAX_MOTION_ANALYSIS_POSES,
  MAX_MOTION_ANALYSIS_RESULT_BYTES,
  MAX_MOTION_ANALYSIS_SURFACE_CHECKS,
  MAX_MOTION_ANALYSIS_TARGETS,
  MAX_MOTION_ANALYSIS_VERTEX_SAMPLES,
  validateInspectionQuery,
  type MotionAnalysisInspectionResult,
  type MotionTargetRow,
  type SpatialInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { buildGroupLookup, createNodeWorldMatrix } from '../scene/sceneMath'
import { collectGroupPartIds } from '../editor/groupNodes'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const yaw = (degrees: number) => ({
  x: 0,
  y: Math.sin((degrees * Math.PI) / 360),
  z: 0,
  w: Math.cos((degrees * Math.PI) / 360),
})
const roll = (degrees: number) => ({
  x: Math.sin((degrees * Math.PI) / 360),
  y: 0,
  z: 0,
  w: Math.cos((degrees * Math.PI) / 360),
})

function boxPart(
  id: string,
  parentGroupId: string | null,
  transform: Transform,
  name = id,
): PartRecord {
  return createPart({
    id,
    name,
    parentGroupId,
    transform,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function transform(
  position: { x: number; y: number; z: number },
  rotation = identity,
  scale = { x: 1, y: 1, z: 1 },
  pivot = { x: 0, y: 0, z: 0 },
): Transform {
  return { position, rotation, scale, pivot }
}

function key(
  frame: number,
  position: { x: number; y: number; z: number },
  rotation = identity,
  scale = { x: 1, y: 1, z: 1 },
): PoseKey {
  return { frame, position, rotation, scale }
}

/**
 * Nested rotated/scaled rig with nonzero pivots, a keyed moving reference
 * node and interpolated target keys. The clip's last authored key is frame
 * 12, so a range ending at 15 includes a final short step.
 */
function rigFixture(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'clip-rig',
    name: 'Rig motion',
    endFrame: 20,
    loop: false,
    tracks: [
      {
        nodeId: 'g-reference',
        keys: [
          key(0, { x: 0.5, y: -0.25, z: 0.75 }, identity, { x: 1, y: 1.25, z: 1 }),
          key(12, { x: 1.5, y: 0.5, z: -0.25 }, roll(25), { x: 1.5, y: 0.75, z: 2 }),
        ],
      },
      {
        nodeId: 'part-target',
        keys: [
          key(0, { x: 0.75, y: 0, z: 0.5 }, identity, { x: 1, y: 1, z: 1 }),
          key(12, { x: 1.5, y: 0.5, z: -0.5 }, yaw(60), { x: 1.5, y: 1.25, z: 1 }),
        ],
      },
    ],
  }
  return createProject({
    id: 'p-motion-rig',
    name: 'Motion rig',
    groups: [
      createGroup({
        id: 'g-rig',
        name: 'Rig root',
        parentGroupId: null,
        transform: transform(
          { x: 1, y: 2, z: -1 },
          yaw(90),
          { x: 2, y: 0.5, z: 1 },
          { x: 0.5, y: 0, z: 0 },
        ),
      }),
      createGroup({
        id: 'g-arm',
        name: 'Arm',
        parentGroupId: 'g-rig',
        transform: transform(
          { x: 0.25, y: 0.5, z: -0.25 },
          roll(90),
          { x: 1.5, y: 1, z: 0.5 },
          { x: 0.5, y: -0.25, z: 0.25 },
        ),
      }),
      createGroup({
        id: 'g-reference',
        name: 'Moving reference',
        parentGroupId: 'g-rig',
        transform: transform(
          { x: 0.5, y: 0, z: 0.5 },
          roll(15),
          { x: 1, y: 1, z: 1 },
          { x: 0.25, y: 0.5, z: 0 },
        ),
      }),
    ],
    parts: [
      boxPart(
        'part-target',
        'g-arm',
        transform(
          { x: 1, y: 0.25, z: 0.5 },
          yaw(45),
          { x: 2, y: 1, z: 0.75 },
          { x: 0.5, y: 0.25, z: 0 },
        ),
        'Target part',
      ),
    ],
    clips: [clip],
  })
}

function apiFor(document: ProjectDocument): LiveEditorApi {
  return createLiveEditorApi({ session: new EditorSession(document) })
}

function motion(
  api: LiveEditorApi,
  query: unknown,
  execution?: Parameters<LiveEditorApi['inspectDetails']>[1],
): MotionAnalysisInspectionResult {
  return api.inspectDetails(query, execution) as MotionAnalysisInspectionResult
}

function spatialAt(
  api: LiveEditorApi,
  nodeId: string,
  frame: number,
  clipId = 'clip-rig',
): SpatialInspectionResult {
  return api.inspectDetails({
    kind: 'spatial',
    nodeId,
    clipId,
    frame,
  }) as SpatialInspectionResult
}

function closeVec(
  actual: { x: number; y: number; z: number } | null | undefined,
  expected: { x: number; y: number; z: number },
  digits = 8,
): void {
  expect(actual).not.toBeNull()
  expect(actual!.x).toBeCloseTo(expected.x, digits)
  expect(actual!.y).toBeCloseTo(expected.y, digits)
  expect(actual!.z).toBeCloseTo(expected.z, digits)
}

function closeBox(
  actual: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number }; size: { x: number; y: number; z: number } } | null,
  min: { x: number; y: number; z: number },
  max: { x: number; y: number; z: number },
  digits = 8,
): void {
  expect(actual).not.toBeNull()
  closeVec(actual!.min, min, digits)
  closeVec(actual!.max, max, digits)
  closeVec(
    actual!.size,
    { x: max.x - min.x, y: max.y - min.y, z: max.z - min.z },
    digits,
  )
}

/** Apply a world matrix's linear (upper-left 3x3) part to a relative delta. */
function worldLinearLength(matrix: THREE.Matrix4, delta: THREE.Vector3): number {
  const e = matrix.elements
  const x = e[0] * delta.x + e[4] * delta.y + e[8] * delta.z
  const y = e[1] * delta.x + e[5] * delta.y + e[9] * delta.z
  const z = e[2] * delta.x + e[6] * delta.y + e[10] * delta.z
  return Math.hypot(x, y, z)
}

interface ExpectedFrame {
  frame: number
  bounds: { min: THREE.Vector3; max: THREE.Vector3 }
  position: THREE.Vector3
  reference: THREE.Matrix4
}

function expectedRigFrames(
  api: LiveEditorApi,
  document: ProjectDocument,
  frames: number[],
): ExpectedFrame[] {
  const targetPart = document.parts.find((part) => part.id === 'part-target')!
  return frames.map((frame) => {
    const target = spatialAt(api, 'part-target', frame)
    const reference = spatialAt(api, 'g-reference', frame)
    const targetWorld = new THREE.Matrix4().fromArray(target.worldMatrix)
    const referenceWorld = new THREE.Matrix4().fromArray(reference.worldMatrix)
    const relative = referenceWorld.clone().invert().multiply(targetWorld)
    const points: THREE.Vector3[] = targetPart.mesh.vertices.map((vertex) =>
      new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(relative),
    )
    const min = new THREE.Vector3(Infinity, Infinity, Infinity)
    const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    for (const point of points) {
      min.min(point)
      max.max(point)
    }
    const position = new THREE.Vector3(
      target.worldPivot.x,
      target.worldPivot.y,
      target.worldPivot.z,
    ).applyMatrix4(referenceWorld.clone().invert())
    return { frame, bounds: { min, max }, position, reference: referenceWorld }
  })
}

describe('motion-analysis query contract', () => {
  it('validates exact query fields, caps and frame range integer rules', () => {
    const valid = {
      kind: 'motion-analysis',
      clipId: 'clip-rig',
      targetIds: ['part-target'],
      relativeTo: 'g-reference',
      frameRange: { start: 0, end: 15, step: 4 },
    }
    expect(validateInspectionQuery(valid)).toEqual([])
    expect(validateInspectionQuery({
      kind: 'motion-analysis',
      clipId: 'clip-rig',
      targetIds: ['part-target'],
      frameRange: { start: 0, end: 15, step: 4 },
    })).toEqual([])
    expect(MAX_MOTION_ANALYSIS_TARGETS).toBe(16)
    expect(MAX_MOTION_ANALYSIS_POSES).toBe(256)
    expect(MAX_MOTION_ANALYSIS_PAIRS).toBe(16)
    expect(MAX_MOTION_ANALYSIS_VERTEX_SAMPLES).toBeGreaterThan(0)
    expect(MAX_MOTION_ANALYSIS_RESULT_BYTES).toBeGreaterThan(0)

    const tooManyTargets = Array.from(
      { length: MAX_MOTION_ANALYSIS_TARGETS + 1 },
      (_, index) => `part-${index}`,
    )
    for (const query of [
      { kind: 'motion-analysis', clipId: 'clip-rig', targetIds: ['part-target'] },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 4, extra: true },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 0 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: -2 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 1.5 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0.5, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 16, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: -1, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 1 },
        unknown: true,
      },
      {
        kind: 'motion-analysis',
        clipId: '   ',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: [],
        frameRange: { start: 0, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target', 'part-target'],
        frameRange: { start: 0, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: tooManyTargets,
        frameRange: { start: 0, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        relativeTo: '   ',
        frameRange: { start: 0, end: 15, step: 1 },
      },
      {
        kind: 'motion-analysis',
        clipId: 'clip-rig',
        targetIds: ['part-target'],
        frameRange: { start: 0, end: 15, step: 1 },
        cursor: { revision: 0, offset: 64 },
      },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }
  })

  it('rejects invalid runtime ranges and unknown ids without writes', () => {
    const document = rigFixture()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const base = {
      kind: 'motion-analysis',
      clipId: 'clip-rig',
      targetIds: ['part-target'],
      relativeTo: 'g-reference',
      frameRange: { start: 0, end: 15, step: 4 },
    }
    const expectError = (
      query: unknown,
      code: string,
      targetApi: LiveEditorApi = api,
    ): void => {
      let caught: unknown
      try {
        targetApi.inspectDetails(query)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(InspectionError)
      expect((caught as InspectionError).code).toBe(code)
    }
    expectError({ ...base, clipId: 'clip-missing' }, 'unknown-clip')
    expectError({ ...base, targetIds: ['part-missing'] }, 'unknown-node')
    expectError({ ...base, relativeTo: 'g-missing' }, 'unknown-node')
    expectError(
      { ...base, frameRange: { start: 0, end: 25, step: 4 } },
      'invalid-arguments',
    )
    expectError(
      { ...base, frameRange: { start: 0, end: 15, step: 0 } },
      'invalid-arguments',
    )
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)

    // A degenerate reference world transform is rejected explicitly.
    const singular = createProject({
      id: 'p-motion-singular',
      name: 'Singular reference',
      groups: [
        createGroup({
          id: 'g-zero',
          name: 'Zero scale',
          transform: transform({ x: 0, y: 0, z: 0 }, identity, { x: 0, y: 1, z: 1 }),
        }),
      ],
      parts: [boxPart('part-solo', null, transform({ x: 0, y: 0, z: 0 }))],
      clips: [{
        id: 'clip-solo',
        name: 'Solo',
        endFrame: 1,
        loop: false,
        tracks: [],
      }],
    })
    expectError(
      {
        kind: 'motion-analysis',
        clipId: 'clip-solo',
        targetIds: ['part-solo'],
        relativeTo: 'g-zero',
        frameRange: { start: 0, end: 0, step: 1 },
      },
      'invalid-arguments',
      apiFor(singular),
    )
  })
})

describe('motion-analysis sampled contract', () => {
  it('matches single-frame spatial reads for a nested rotated/scaled rig with moving reference, interpolated keys and final short step', () => {
    const document = rigFixture()
    const session = new EditorSession(document)
    const selection = { partIds: ['part-target'], groupIds: [], faceIds: [] }
    const getSelection = vi.fn(() => selection)
    const api = createLiveEditorApi({ session, getSelection })

    const query = {
      kind: 'motion-analysis',
      clipId: 'clip-rig',
      targetIds: ['part-target'],
      relativeTo: 'g-reference',
      frameRange: { start: 0, end: 15, step: 4 },
    }
    const result = motion(api, query)
    const frames = [0, 4, 8, 12, 15]

    expect(result.kind).toBe('motion-analysis')
    expect(result.revision).toBe(0)
    expect(result.clipId).toBe('clip-rig')
    expect(result.relativeTo).toBe('g-reference')
    expect(result.frameRange).toEqual({ start: 0, end: 15, step: 4 })
    expect(result.boundsFrame).toEqual({
      relativeTo: 'g-reference',
      space: 'reference',
    })
    expect(result.units).toEqual({
      bounds: 'reference-frame-coordinates',
      distances: 'world-metres',
    })
    expect(result.status).toBe('complete')
    expect(result.measured).toBe(true)
    expect(result.requestedFrameCount).toBe(5)
    expect(result.evaluatedFrameCount).toBe(5)
    expect(result.evaluatedFrames).toEqual(frames)
    expect(result.unmeasuredFrames).toBeNull()
    expect(result.truncation).toBeNull()
    expect(result.pairs).toEqual([])
    expect(result.targetCount).toBe(1)
    expect(result.returnedTargetCount).toBe(1)
    expect(result.unmeasuredTargetIds).toEqual([])
    expect(result.work).toMatchObject({
      poseBudget: MAX_MOTION_ANALYSIS_POSES,
      posesRequested: 5,
      posesEvaluated: 5,
      vertexSampleBudget: MAX_MOTION_ANALYSIS_VERTEX_SAMPLES,
      pairBudget: MAX_MOTION_ANALYSIS_PAIRS,
      targetCount: 1,
    })
    expect(result.work.vertexSamples).toBe(
      result.targets[0].vertexCount * 5,
    )
    expect(result.work.transformEvaluations).toBeGreaterThan(0)

    const expected = expectedRigFrames(api, document, frames)
    const target = result.targets[0]
    expect(target.targetId).toBe('part-target')
    expect(target.nodeKind).toBe('part')
    expect(target.name).toBe('Target part')
    expect(target.measured).toBe(true)
    expect(target.measuredFrameCount).toBe(5)
    expect(target.unmeasuredFrameCount).toBe(0)
    expect(target.vertexCount).toBe(
      document.parts.find((part) => part.id === 'part-target')!.mesh.vertices.length,
    )
    expect(target.vertexSamples).toBe(target.vertexCount * 5)

    const unionMin = new THREE.Vector3(Infinity, Infinity, Infinity)
    const unionMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    for (const sample of expected) {
      unionMin.min(sample.bounds.min)
      unionMax.max(sample.bounds.max)
    }
    closeBox(
      target.bounds,
      { x: unionMin.x, y: unionMin.y, z: unionMin.z },
      { x: unionMax.x, y: unionMax.y, z: unionMax.z },
    )

    // Axis extrema carry the sampled frame, earliest frame on ties.
    for (const axis of ['x', 'y', 'z'] as const) {
      let minValue = Infinity
      let minFrame = -1
      let maxValue = -Infinity
      let maxFrame = -1
      for (const sample of expected) {
        const low = sample.bounds.min[axis]
        const high = sample.bounds.max[axis]
        if (low < minValue) {
          minValue = low
          minFrame = sample.frame
        }
        if (high > maxValue) {
          maxValue = high
          maxFrame = sample.frame
        }
      }
      expect(target.extrema).not.toBeNull()
      expect(target.extrema![axis].min.frame).toBe(minFrame)
      expect(target.extrema![axis].min.value).toBeCloseTo(minValue, 8)
      expect(target.extrema![axis].max.frame).toBe(maxFrame)
      expect(target.extrema![axis].max.value).toBeCloseTo(maxValue, 8)
    }

    // Endpoint closure: first/last bounds + positions, with world-metre deltas.
    const first = expected[0]
    const last = expected[expected.length - 1]
    const closure = target.endpointClosure
    expect(closure.firstFrame).toBe(0)
    expect(closure.lastFrame).toBe(15)
    closeBox(
      closure.firstBounds,
      { x: first.bounds.min.x, y: first.bounds.min.y, z: first.bounds.min.z },
      { x: first.bounds.max.x, y: first.bounds.max.y, z: first.bounds.max.z },
    )
    closeBox(
      closure.lastBounds,
      { x: last.bounds.min.x, y: last.bounds.min.y, z: last.bounds.min.z },
      { x: last.bounds.max.x, y: last.bounds.max.y, z: last.bounds.max.z },
    )
    closeVec(closure.firstPosition, {
      x: first.position.x,
      y: first.position.y,
      z: first.position.z,
    })
    closeVec(closure.lastPosition, {
      x: last.position.x,
      y: last.position.y,
      z: last.position.z,
    })
    const minDelta = last.bounds.min.clone().sub(first.bounds.min)
    const maxDelta = last.bounds.max.clone().sub(first.bounds.max)
    closeVec(closure.boundsMinDelta, { x: minDelta.x, y: minDelta.y, z: minDelta.z })
    closeVec(closure.boundsMaxDelta, { x: maxDelta.x, y: maxDelta.y, z: maxDelta.z })
    const positionDelta = last.position.clone().sub(first.position)
    closeVec(closure.positionDelta, {
      x: positionDelta.x,
      y: positionDelta.y,
      z: positionDelta.z,
    })
    expect(closure.positionDeltaM).toBeCloseTo(
      worldLinearLength(last.reference, positionDelta),
      8,
    )
    const corners = [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
      [0, 1, 1],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [1, 1, 1],
    ] as const
    let maxCorner = 0
    for (const [cx, cy, cz] of corners) {
      const firstCorner = new THREE.Vector3(
        cx === 0 ? first.bounds.min.x : first.bounds.max.x,
        cy === 0 ? first.bounds.min.y : first.bounds.max.y,
        cz === 0 ? first.bounds.min.z : first.bounds.max.z,
      )
      const lastCorner = new THREE.Vector3(
        cx === 0 ? last.bounds.min.x : last.bounds.max.x,
        cy === 0 ? last.bounds.min.y : last.bounds.max.y,
        cz === 0 ? last.bounds.min.z : last.bounds.max.z,
      )
      maxCorner = Math.max(
        maxCorner,
        worldLinearLength(last.reference, lastCorner.sub(firstCorner)),
      )
    }
    expect(closure.maxCornerDeltaM).toBeCloseTo(maxCorner, 8)

    // Travel: max world-metre displacement of the relative pivot from frame 0.
    let expectedTravel = 0
    for (const sample of expected) {
      expectedTravel = Math.max(
        expectedTravel,
        worldLinearLength(
          sample.reference,
          sample.position.clone().sub(first.position),
        ),
      )
    }
    expect(target.travelM).toBeCloseTo(expectedTravel, 8)
    expect(target.travelM!).toBeGreaterThan(0)
    expect(closure.positionDeltaM!).toBeGreaterThan(0)
    expect(closure.maxCornerDeltaM!).toBeGreaterThan(0)

    // Read-only: revision, committed document, selection and history intact.
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(selection).toEqual({
      partIds: ['part-target'],
      groupIds: [],
      faceIds: [],
    })
    expect(getSelection).toHaveBeenCalledTimes(0)
  })

  it('supports group targets and world frame with zero static closure/travel', () => {
    const document = createProject({
      id: 'p-motion-group',
      name: 'Motion group',
      groups: [
        createGroup({ id: 'g-root', name: 'Root' }),
        createGroup({
          id: 'g-assembly',
          name: 'Assembly',
          parentGroupId: 'g-root',
          transform: transform({ x: 2, y: 0, z: 0 }, identity, { x: 1, y: 1, z: 1 }, { x: 0.25, y: 0, z: 0 }),
        }),
      ],
      parts: [
        boxPart(
          'part-a',
          'g-assembly',
          transform({ x: 1, y: 0, z: 0 }),
        ),
        boxPart(
          'part-b',
          'g-assembly',
          transform({ x: -1, y: 1, z: 0 }, yaw(90), { x: 2, y: 1, z: 1 }),
        ),
      ],
      clips: [{
        id: 'clip-hold',
        name: 'Hold',
        endFrame: 4,
        loop: false,
        tracks: [],
      }],
    })
    const api = apiFor(document)
    const result = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-hold',
      targetIds: ['g-assembly'],
      frameRange: { start: 0, end: 4, step: 2 },
    })
    expect(result.status).toBe('complete')
    expect(result.relativeTo).toBeNull()
    expect(result.boundsFrame).toEqual({ relativeTo: null, space: 'world' })
    expect(result.evaluatedFrames).toEqual([0, 2, 4])
    const target = result.targets[0]
    expect(target.nodeKind).toBe('group')
    expect(target.measured).toBe(true)
    const partA = document.parts.find((part) => part.id === 'part-a')!
    const partB = document.parts.find((part) => part.id === 'part-b')!
    expect(target.vertexCount).toBe(
      partA.mesh.vertices.length + partB.mesh.vertices.length,
    )
    const groupSpatial = api.inspectDetails({
      kind: 'spatial',
      nodeId: 'g-assembly',
      includeDescendants: true,
    }) as SpatialInspectionResult
    closeBox(
      target.bounds,
      groupSpatial.bounds!.world.min,
      groupSpatial.bounds!.world.max,
    )
    expect(target.travelM).toBeCloseTo(0, 9)
    expect(target.endpointClosure.positionDeltaM).toBeCloseTo(0, 9)
    expect(target.endpointClosure.maxCornerDeltaM).toBeCloseTo(0, 9)
    expect(target.endpointClosure.boundsMinDelta).toEqual({ x: 0, y: 0, z: 0 })
    expect(target.endpointClosure.boundsMaxDelta).toEqual({ x: 0, y: 0, z: 0 })
    expect(target.endpointClosure.positionDelta).toEqual({ x: 0, y: 0, z: 0 })
    expect(target.extrema).not.toBeNull()
    expect(target.extrema!.x.min.frame).toBe(0)
    expect(target.extrema!.x.min.value).toBeCloseTo(groupSpatial.bounds!.world.min.x, 8)
  })
})

describe('motion-analysis bounds, partial and cancellation reporting', () => {
  function longClipFixture(extra = {}): ProjectDocument {
    const transformValue = transform({ x: 0, y: 0, z: 0 })
    return createProject({
      id: 'p-motion-long',
      name: 'Motion long',
      parts: [
        boxPart('part-mover', null, transformValue),
        ...Array.from({ length: MAX_MOTION_ANALYSIS_TARGETS }, (_, index) =>
          boxPart(
            `part-extra-${String(index).padStart(2, '0')}-${'x'.repeat(44)}`,
            null,
            transform({ x: index + 1, y: 0, z: 0 }),
            `${'N'.repeat(90)}-${index}`,
          ),
        ),
      ],
      clips: [{
        id: 'clip-long',
        name: 'Long',
        endFrame: 300,
        loop: false,
        tracks: [{
          nodeId: 'part-mover',
          keys: [
            key(0, { x: 0, y: 0, z: 0 }),
            key(300, { x: 30, y: 0, z: 0 }),
          ],
        }],
      }],
      ...extra,
    })
  }

  it('caps poses at 256 and reports the exact unmeasured remainder', () => {
    const document = longClipFixture()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const result = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-long',
      targetIds: ['part-mover'],
      frameRange: { start: 0, end: 300, step: 1 },
    })
    expect(result.status).toBe('partial')
    expect(result.measured).toBe(false)
    expect(result.requestedFrameCount).toBe(301)
    expect(result.evaluatedFrameCount).toBe(MAX_MOTION_ANALYSIS_POSES)
    expect(result.evaluatedFrames).toHaveLength(MAX_MOTION_ANALYSIS_POSES)
    expect(result.evaluatedFrames[0]).toBe(0)
    expect(result.evaluatedFrames[result.evaluatedFrames.length - 1]).toBe(255)
    expect(result.unmeasuredFrames).toEqual({
      firstFrame: 256,
      lastFrame: 300,
      count: 45,
    })
    expect(result.truncation).toMatchObject({
      reason: 'pose-budget',
      budget: MAX_MOTION_ANALYSIS_POSES,
    })
    expect(result.work.posesRequested).toBe(301)
    expect(result.work.posesEvaluated).toBe(MAX_MOTION_ANALYSIS_POSES)
    const target = result.targets[0]
    expect(target.measured).toBe(false)
    expect(target.measuredFrameCount).toBe(MAX_MOTION_ANALYSIS_POSES)
    expect(target.unmeasuredFrameCount).toBe(45)
    expect(target.bounds).not.toBeNull()
    expect(target.endpointClosure.firstFrame).toBe(0)
    expect(target.endpointClosure.lastFrame).toBe(255)
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
  })

  it('reports cancelled requests as partial with unmeasured frames and no writes', () => {
    const document = rigFixture()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const query = {
      kind: 'motion-analysis',
      clipId: 'clip-rig',
      targetIds: ['part-target'],
      relativeTo: 'g-reference',
      frameRange: { start: 0, end: 15, step: 1 },
    }

    const preAborted = new AbortController()
    preAborted.abort()
    const none = motion(api, query, { signal: preAborted.signal })
    expect(none.status).toBe('partial')
    expect(none.measured).toBe(false)
    expect(none.evaluatedFrameCount).toBe(0)
    expect(none.evaluatedFrames).toEqual([])
    expect(none.unmeasuredFrames).toEqual({ firstFrame: 0, lastFrame: 15, count: 16 })
    expect(none.truncation).toMatchObject({ reason: 'cancelled' })
    expect(none.work.posesEvaluated).toBe(0)
    expect(none.work.vertexSamples).toBe(0)
    const noneTarget = none.targets[0]
    expect(noneTarget.measured).toBe(false)
    expect(noneTarget.measuredFrameCount).toBe(0)
    expect(noneTarget.unmeasuredFrameCount).toBe(16)
    expect(noneTarget.bounds).toBeNull()
    expect(noneTarget.extrema).toBeNull()
    expect(noneTarget.travelM).toBeNull()
    expect(noneTarget.endpointClosure.firstFrame).toBeNull()
    expect(noneTarget.endpointClosure.lastFrame).toBeNull()
    expect(noneTarget.endpointClosure.firstBounds).toBeNull()
    expect(noneTarget.endpointClosure.firstPosition).toBeNull()

    // Stops mid-request: measured prefix is preserved and the remainder reported.
    let checks = 0
    const partial = motion(api, query, {
      isCurrent: () => {
        checks += 1
        return checks <= 3
      },
    })
    expect(partial.status).toBe('partial')
    expect(partial.evaluatedFrames).toEqual([0, 1, 2])
    expect(partial.evaluatedFrameCount).toBe(3)
    expect(partial.unmeasuredFrames).toEqual({ firstFrame: 3, lastFrame: 15, count: 13 })
    expect(partial.truncation).toMatchObject({ reason: 'cancelled' })
    expect(partial.targets[0].measuredFrameCount).toBe(3)
    expect(partial.targets[0].unmeasuredFrameCount).toBe(13)
    expect(partial.targets[0].bounds).not.toBeNull()
    expect(partial.targets[0].endpointClosure.firstFrame).toBe(0)
    expect(partial.targets[0].endpointClosure.lastFrame).toBe(2)
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)
  })

  it('caps vertex samples across the request and reports the remainder', () => {
    const vertices = Array.from({ length: 5000 }, (_, index) => ({
      id: `part-dense-v${index}`,
      position: {
        x: index % 10,
        y: Math.floor(index / 10) % 10,
        z: Math.floor(index / 100),
      },
    }))
    const document = createProject({
      id: 'p-motion-dense',
      name: 'Motion dense',
      parts: [
        createPart({
          id: 'part-dense',
          name: 'Dense',
          parentGroupId: null,
          transform: transform({ x: 0, y: 0, z: 0 }),
          mesh: { vertices, faces: [] },
        }),
      ],
      clips: [{
        id: 'clip-dense',
        name: 'Dense',
        endFrame: 100,
        loop: false,
        tracks: [],
      }],
    })
    const api = apiFor(document)
    const result = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-dense',
      targetIds: ['part-dense'],
      frameRange: { start: 0, end: 60, step: 1 },
    })
    const evaluated = Math.floor(MAX_MOTION_ANALYSIS_VERTEX_SAMPLES / 5000)
    expect(result.status).toBe('partial')
    expect(result.requestedFrameCount).toBe(61)
    expect(result.evaluatedFrameCount).toBe(evaluated)
    expect(result.unmeasuredFrames).toEqual({
      firstFrame: evaluated,
      lastFrame: 60,
      count: 61 - evaluated,
    })
    expect(result.truncation).toMatchObject({
      reason: 'vertex-budget',
      budget: MAX_MOTION_ANALYSIS_VERTEX_SAMPLES,
    })
    expect(result.work.vertexSamples).toBe(evaluated * 5000)
    expect(result.targets[0].vertexCount).toBe(5000)
    expect(result.targets[0].vertexSamples).toBe(evaluated * 5000)
    expect(result.targets[0].measured).toBe(false)
  })

  it('bounds result rows by byte budget and reports unmeasured targets', () => {
    const document = longClipFixture()
    const api = apiFor(document)
    const targetIds = document.parts.slice(1).map((part) => part.id).slice(0, 16)
    expect(targetIds).toHaveLength(16)
    const result = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-long',
      targetIds,
      frameRange: { start: 0, end: 0, step: 1 },
    })
    expect(result.status).toBe('partial')
    expect(result.measured).toBe(false)
    expect(result.evaluatedFrameCount).toBe(1)
    expect(result.truncation).toMatchObject({
      reason: 'result-budget',
      budget: MAX_MOTION_ANALYSIS_RESULT_BYTES,
    })
    expect(result.targets.length).toBeGreaterThan(0)
    expect(result.targets.length).toBeLessThan(16)
    expect(result.returnedTargetCount).toBe(result.targets.length)
    expect(result.unmeasuredTargetIds).toEqual(targetIds.slice(result.targets.length))
    expect(result.work.resultRowBytes).toBeLessThanOrEqual(
      MAX_MOTION_ANALYSIS_RESULT_BYTES,
    )
    expect(result.work.resultByteBudget).toBe(MAX_MOTION_ANALYSIS_RESULT_BYTES)
  })
})

// Keep type import referenced for downstream compile checks.
export type _MotionTargetRow = MotionTargetRow
export type _GroupRecord = GroupRecord

describe('motion-analysis explicit moving clearance pairs', () => {
  function pairDocument(
    documentId: string,
    parts: PartRecord[],
    clip: AnimationClip,
    groups: GroupRecord[] = [],
  ): ProjectDocument {
    return createProject({
      id: documentId,
      name: documentId,
      groups,
      parts,
      clips: [clip],
    })
  }

  function holdClip(
    id: string,
    endFrame: number,
    tracks: AnimationClip['tracks'] = [],
  ): AnimationClip {
    return { id, name: id, endFrame, loop: false, tracks }
  }

  function pairQuery(
    clipId: string,
    pairs: unknown,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      kind: 'motion-analysis',
      clipId,
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 0, step: 1 },
      pairs,
      ...extra,
    }
  }

  function expectInspectionError(fn: () => unknown, code: string): void {
    let caught: unknown
    try {
      fn()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe(code)
  }

  it('validates pair ids, independent caps and finite nonnegative tolerances', () => {
    const valid = pairQuery('clip-pair', [
      { partIds: ['part-a', 'part-b'], tolerance: 0.01, clearance: 0.05 },
    ])
    expect(validateInspectionQuery(valid)).toEqual([])
    const manyPairs = Array.from(
      { length: MAX_MOTION_ANALYSIS_PAIRS },
      (_, index) => ({ partIds: [`part-${index}`, 'part-b'] }),
    )
    expect(validateInspectionQuery(pairQuery('clip-pair', manyPairs))).toEqual([])

    const invalidQueries = [
      pairQuery('clip-pair', []),
      pairQuery('clip-pair', Array.from({ length: MAX_MOTION_ANALYSIS_PAIRS + 1 }, (_, index) => ({
        partIds: [`part-${index}`, 'part-b'],
      }))),
      pairQuery('clip-pair', [{ partIds: ['part-a'] }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-a'] }]),
      pairQuery('clip-pair', [
        { partIds: ['part-a', 'part-b'] },
        { partIds: ['part-b', 'part-a'] },
      ]),
      pairQuery('clip-pair', [{ partIds: ['part-a', '  '] }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], extra: true }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], tolerance: -1 }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], tolerance: Number.NaN }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], tolerance: Number.POSITIVE_INFINITY }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], clearance: -0.1 }]),
      pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'], clearance: Number.NaN }]),
      pairQuery('clip-pair', 'part-a'),
      pairQuery('clip-pair', [], { tolerance: -0.01 }),
      pairQuery('clip-pair', [], { tolerance: Number.POSITIVE_INFINITY }),
      pairQuery('clip-pair', [], { clearance: -1 }),
      pairQuery('clip-pair', [], { clearance: Number.NaN }),
    ]
    for (const query of invalidQueries) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
    }

    const document = pairDocument(
      'p-pair-invalid',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 2, y: 0, z: 0 })),
        boxPart('part-c', null, transform({ x: 4, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 4),
      [createGroup({ id: 'g-pair', name: 'Pair group' })],
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    expectInspectionError(
      () => motion(api, pairQuery('clip-pair', [{ partIds: ['part-a', 'part-missing'] }])),
      'unknown-node',
    )
    expectInspectionError(
      () => motion(api, pairQuery('clip-pair', [{ partIds: ['part-a', 'g-pair'] }])),
      'invalid-arguments',
    )
    expectInspectionError(
      () => motion(api, pairQuery('clip-pair', [{ partIds: ['part-a', 'part-b'] }], {
        frameRange: { start: 0, end: 10, step: 1 },
      })),
      'invalid-arguments',
    )
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)
  })

  it('reports exact known gap, designed contact and clearance violation separately', () => {
    const baseDocument = pairDocument(
      'p-pair-gap',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 1.25, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 4),
    )
    const api = apiFor(baseDocument)
    const known = motion(api, pairQuery('clip-pair', [{
      partIds: ['part-a', 'part-b'],
    }], { tolerance: 0.01, clearance: 0.5 }))
    expect(known.status).toBe('complete')
    expect(known.measured).toBe(true)
    expect(known.sampling).toEqual({
      integerFramesOnly: true,
      betweenSamplesMeasured: false,
      volumeContainmentMeasured: false,
    })
    expect(known.pairCount).toBe(1)
    expect(known.returnedPairCount).toBe(1)
    expect(known.unmeasuredPairIds).toEqual([])
    const knownPair = known.pairs[0]
    expect(knownPair.pairId).toBe('part-a::part-b')
    expect(knownPair.partIds).toEqual(['part-a', 'part-b'])
    expect(knownPair.toleranceM).toBe(0.01)
    expect(knownPair.clearanceM).toBe(0.5)
    expect(knownPair.measured).toBe(true)
    expect(knownPair.measuredFrameCount).toBe(1)
    expect(knownPair.unmeasuredFrameCount).toBe(0)
    expect(knownPair.minGapM).toBeCloseTo(0.25, 9)
    expect(knownPair.worstFrame).toBe(0)
    expect(knownPair.surfaceIntersection).toBeNull()
    expect(knownPair.designedContact).toBeNull()
    expect(knownPair.clearanceViolation).toMatchObject({ frame: 0 })
    expect(knownPair.clearanceViolation!.gapM).toBeCloseTo(0.25, 9)
    expect(knownPair.penetration).toBeNull()
    expect(knownPair.containmentCaveat).toBeNull()
    expect(knownPair.worstFrameFindings).toMatchObject({
      frame: 0,
      surfaceIntersection: false,
      boundsOverlap: false,
      designedContact: false,
      clearanceViolation: true,
    })
    expect(known.work).toMatchObject({
      pairBudget: MAX_MOTION_ANALYSIS_PAIRS,
      pairCount: 1,
      surfaceCheckBudget: MAX_MOTION_ANALYSIS_SURFACE_CHECKS,
    })
    expect(known.work.surfaceChecks).toBeGreaterThan(0)
    expect(known.work.surfaceChecks).toBeLessThanOrEqual(MAX_MOTION_ANALYSIS_SURFACE_CHECKS)

    // Per-pair tolerance override turns the same gap into designed contact,
    // and a wide clearance cannot make contact a violation.
    const contact = motion(api, pairQuery('clip-pair', [{
      partIds: ['part-a', 'part-b'],
      tolerance: 0.3,
      clearance: 0.5,
    }]))
    const contactPair = contact.pairs[0]
    expect(contactPair.minGapM).toBeCloseTo(0.25, 9)
    expect(contactPair.designedContact).toMatchObject({ frame: 0 })
    expect(contactPair.designedContact!.gapM).toBeCloseTo(0.25, 9)
    expect(contactPair.clearanceViolation).toBeNull()
    expect(contactPair.worstFrameFindings).toMatchObject({
      designedContact: true,
      clearanceViolation: false,
    })
  })

  it('handles grazing tiny gaps, intersections and overlapping bounds with separated geometry', () => {
    const grazingDocument = pairDocument(
      'p-pair-grazing',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 1 + 1e-5, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 4),
    )
    const grazing = motion(apiFor(grazingDocument), pairQuery('clip-pair', [{
      partIds: ['part-a', 'part-b'],
    }], { tolerance: 1e-4, clearance: 0.05 })).pairs[0]
    expect(grazing.minGapM).toBeCloseTo(1e-5, 9)
    expect(grazing.surfaceIntersection).toBeNull()
    expect(grazing.designedContact).toMatchObject({ frame: 0 })
    expect(grazing.clearanceViolation).toBeNull()
    expect(grazing.worstFrameFindings?.surfaceIntersection).toBe(false)

    const intersectDocument = pairDocument(
      'p-pair-intersect',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 0.5, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 4),
    )
    const intersecting = motion(apiFor(intersectDocument), pairQuery('clip-pair', [{
      partIds: ['part-a', 'part-b'],
    }], { tolerance: 0.01, clearance: 0.1 })).pairs[0]
    expect(intersecting.minGapM).toBe(0)
    expect(intersecting.worstFrame).toBe(0)
    expect(intersecting.surfaceIntersection).toMatchObject({ frame: 0 })
    expect(intersecting.surfaceIntersection!.point).toBeDefined()
    expect(intersecting.designedContact).toBeNull()
    expect(intersecting.clearanceViolation).toBeNull()
    expect(intersecting.boundsOverlap).toBe(true)
    expect(intersecting.penetration).toMatchObject({
      frame: 0,
      basis: 'aabb-overlap-candidate',
    })
    expect(intersecting.containmentCaveat).toBeNull()

    // Two disjoint triangles inside numerically overlapping AABBs.
    const separatedDocument = pairDocument(
      'p-pair-separated',
      [
        createPart({
          id: 'part-a',
          name: 'part-a',
          parentGroupId: null,
          mesh: {
            vertices: [
              { id: 'a0', position: { x: 0, y: 0, z: 0 } },
              { id: 'a1', position: { x: 1, y: 0, z: 0 } },
              { id: 'a2', position: { x: 0, y: 1, z: 0 } },
            ],
            faces: [{
              id: 'a-face', vertexIds: ['a0', 'a1', 'a2'], baseColor: [1, 1, 1, 255],
              textureId: null, slot: null, uvs: null,
            }],
          },
        }),
        createPart({
          id: 'part-b',
          name: 'part-b',
          parentGroupId: null,
          mesh: {
            vertices: [
              { id: 'b0', position: { x: 0.9, y: 0.9, z: 0 } },
              { id: 'b1', position: { x: 1.9, y: 0.9, z: 0 } },
              { id: 'b2', position: { x: 1.9, y: 1.9, z: 0 } },
            ],
            faces: [{
              id: 'b-face', vertexIds: ['b0', 'b1', 'b2'], baseColor: [1, 1, 1, 255],
              textureId: null, slot: null, uvs: null,
            }],
          },
        }),
      ],
      holdClip('clip-pair', 4),
    )
    const separated = motion(apiFor(separatedDocument), pairQuery('clip-pair', [{
      partIds: ['part-a', 'part-b'],
    }])).pairs[0]
    expect(separated.surfaceIntersection).toBeNull()
    expect(separated.boundsOverlap).toBe(true)
    expect(separated.penetration).toMatchObject({
      frame: 0,
      basis: 'aabb-overlap-candidate',
    })
    expect(separated.minGapM).toBeCloseTo(0.8 / Math.SQRT2, 9)
    expect(separated.containmentCaveat).toBe(
      'aabb-overlap-without-surface-intersection-does-not-exclude-containment',
    )
  })

  it('detects an off-key interpolated collision and keeps finite sampling visible', () => {
    const clip: AnimationClip = {
      id: 'clip-pair',
      name: 'Crossing',
      endFrame: 10,
      loop: false,
      tracks: [{
        nodeId: 'part-b',
        keys: [
          { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
          { frame: 10, position: { x: -2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        ],
      }],
    }
    const document = pairDocument(
      'p-pair-offkey',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 2, y: 0, z: 0 })),
      ],
      clip,
    )
    const api = apiFor(document)
    const sampled = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-pair',
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 10, step: 1 },
      pairs: [{ partIds: ['part-a', 'part-b'] }],
    })
    expect(sampled.status).toBe('complete')
    expect(sampled.evaluatedFrames).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const found = sampled.pairs[0]
    expect(found.surfaceIntersection).not.toBeNull()
    expect(found.surfaceIntersection!.frame).not.toBe(0)
    expect(found.surfaceIntersection!.frame).not.toBe(10)
    expect(found.minGapM).toBe(0)

    // Coarse sampling misses the between-key collision: the result is still
    // marked measured for its sampled frames, and the sampling caveat is explicit.
    const coarse = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-pair',
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 10, step: 10 },
      pairs: [{ partIds: ['part-a', 'part-b'] }],
    })
    expect(coarse.status).toBe('complete')
    expect(coarse.evaluatedFrames).toEqual([0, 10])
    expect(coarse.pairs[0].surfaceIntersection).toBeNull()
    expect(coarse.pairs[0].minGapM!).toBeGreaterThan(0.4)
    expect(coarse.sampling.betweenSamplesMeasured).toBe(false)
  })

  it('reports containment caveat for nested volumes and never claims absence proves clearance', () => {
    const document = pairDocument(
      'p-pair-contain',
      [
        createPart({
          id: 'part-a',
          name: 'Outer',
          parentGroupId: null,
          transform: transform({ x: 0, y: 0, z: 0 }, identity, { x: 4, y: 4, z: 4 }),
          mesh: createBoxMesh({ idPrefix: 'outer' }),
        }),
        boxPart('part-b', null, transform({ x: 0, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 4),
    )
    const result = motion(apiFor(document), pairQuery('clip-pair', [{
      partIds: ['part-b', 'part-a'],
    }], { clearance: 0.1 }))
    const pair = result.pairs[0]
    expect(pair.pairId).toBe('part-b::part-a')
    expect(pair.surfaceIntersection).toBeNull()
    expect(pair.boundsOverlap).toBe(true)
    expect(pair.minGapM).toBeCloseTo(1.5, 9)
    expect(pair.penetration).not.toBeNull()
    expect(pair.containmentCaveat).toBe(
      'aabb-overlap-without-surface-intersection-does-not-exclude-containment',
    )
    expect(result.sampling.volumeContainmentMeasured).toBe(false)
  })

  it('cross-checks exhaustive small frames against single-frame contact-graph gaps', () => {
    const clip: AnimationClip = {
      id: 'clip-pair',
      name: 'Approach',
      endFrame: 6,
      loop: false,
      tracks: [{
        nodeId: 'part-b',
        keys: [
          { frame: 0, position: { x: 2.5, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
          { frame: 6, position: { x: -0.5, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        ],
      }],
    }
    const document = pairDocument(
      'p-pair-crosscheck',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 2.5, y: 0, z: 0 })),
      ],
      clip,
    )
    const api = apiFor(document)
    let expectedWorst = Infinity
    let expectedWorstFrame = -1
    const expectedGaps: number[] = []
    for (let frame = 0; frame <= 6; frame += 1) {
      const bx = 2.5 + (-0.5 - 2.5) * (frame / 6)
      const analytic = bx > 1 ? bx - 1 : bx < -1 ? -1 - bx : 0
      const single = motion(api, {
        kind: 'motion-analysis',
        clipId: 'clip-pair',
        targetIds: ['part-a'],
        frameRange: { start: frame, end: frame, step: 1 },
        tolerance: 0,
        clearance: 0.2,
        pairs: [{ partIds: ['part-a', 'part-b'] }],
      })
      const graph = api.inspectDetails({
        kind: 'contact-graph',
        clipId: 'clip-pair',
        frame,
        nearGap: 100,
        tolerance: 0,
      }) as { pairs: Array<{ pairId: string; gap: number }> }
      const graphRow = graph.pairs.find((row) => row.pairId === 'part-a::part-b')
      expect(graphRow).toBeDefined()
      const pair = single.pairs[0]
      expect(pair.minGapM).toBeCloseTo(analytic, 8)
      expect(pair.minGapM).toBeCloseTo(graphRow!.gap, 8)
      expectedGaps.push((pair.minGapM as number))
      if ((pair.minGapM as number) < expectedWorst) {
        expectedWorst = pair.minGapM as number
        expectedWorstFrame = frame
      }
    }
    const whole = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-pair',
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 6, step: 1 },
      tolerance: 0,
      clearance: 0.2,
      pairs: [{ partIds: ['part-a', 'part-b'] }],
    })
    expect(whole.pairs[0].minGapM).toBeCloseTo(expectedWorst, 8)
    expect(whole.pairs[0].worstFrame).toBe(expectedWorstFrame)
  })

  it('truncates pair work at the shared request budget and reports unmeasured frames', () => {
    function denseTriangleMesh(prefix: string, offsetZ: number): {
      vertices: Array<{ id: string; position: { x: number; y: number; z: number } }>
      faces: Array<{
        id: string
        vertexIds: string[]
        baseColor: [number, number, number, number]
        textureId: null
        slot: null
        uvs: null
      }>
    } {
      const vertices: Array<{ id: string; position: { x: number; y: number; z: number } }> = []
      const faces: Array<{
        id: string
        vertexIds: string[]
        baseColor: [number, number, number, number]
        textureId: null
        slot: null
        uvs: null
      }> = []
      // Unused center anchor keeps both AABBs overlapping without any
      // triangle surface intersection, forcing exact work every frame.
      vertices.push({ id: `${prefix}-anchor`, position: { x: 0.5, y: 0, z: 0 } })
      for (let index = 0; index < 120; index += 1) {
        const y = index * 10
        vertices.push(
          { id: `${prefix}-v${index}-0`, position: { x: 0, y, z: offsetZ } },
          { id: `${prefix}-v${index}-1`, position: { x: 1, y, z: offsetZ } },
          { id: `${prefix}-v${index}-2`, position: { x: 0, y: 1, z: offsetZ } },
        )
        faces.push({
          id: `${prefix}-f${index}`,
          vertexIds: [
            `${prefix}-v${index}-0`,
            `${prefix}-v${index}-1`,
            `${prefix}-v${index}-2`,
          ],
          baseColor: [128, 128, 128, 255],
          textureId: null,
          slot: null,
          uvs: null,
        })
      }
      return { vertices, faces }
    }
    const document = pairDocument(
      'p-pair-budget',
      [
        createPart({
          id: 'part-a', name: 'Dense A', parentGroupId: null,
          mesh: denseTriangleMesh('a', 0),
        }),
        createPart({
          id: 'part-b', name: 'Dense B', parentGroupId: null,
          mesh: denseTriangleMesh('b', 5),
        }),
      ],
      holdClip('clip-pair', 30),
    )
    const api = apiFor(document)
    const result = motion(api, {
      kind: 'motion-analysis',
      clipId: 'clip-pair',
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 30, step: 1 },
      pairs: [{ partIds: ['part-a', 'part-b'], clearance: 0.1 }],
    })
    expect(result.status).toBe('partial')
    expect(result.measured).toBe(false)
    expect(result.truncation).toMatchObject({
      reason: 'work-budget',
      budget: MAX_MOTION_ANALYSIS_SURFACE_CHECKS,
    })
    expect(result.work.surfaceChecks).toBe(MAX_MOTION_ANALYSIS_SURFACE_CHECKS)
    expect(result.evaluatedFrameCount).toBeLessThan(result.requestedFrameCount)
    expect(result.unmeasuredFrames).toEqual({
      firstFrame: result.evaluatedFrameCount,
      lastFrame: 30,
      count: 31 - result.evaluatedFrameCount,
    })
    expect(result.targets[0].measured).toBe(false)
    expect(result.targets[0].measuredFrameCount).toBe(result.evaluatedFrameCount)
    expect(result.pairs[0].measured).toBe(false)
    expect(result.pairs[0].measuredFrameCount).toBe(result.evaluatedFrameCount)
    expect(result.pairs[0].unmeasuredFrameCount).toBe(31 - result.evaluatedFrameCount)
    expect(result.pairs[0].minGapM).toBeGreaterThan(0)
  })

  it('preserves measured prefixes on cancellation and rejects stale generation without writes', () => {
    const document = pairDocument(
      'p-pair-cancel',
      [
        boxPart('part-a', null, transform({ x: 0, y: 0, z: 0 })),
        boxPart('part-b', null, transform({ x: 1.25, y: 0, z: 0 })),
      ],
      holdClip('clip-pair', 10),
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const query = {
      kind: 'motion-analysis',
      clipId: 'clip-pair',
      targetIds: ['part-a'],
      frameRange: { start: 0, end: 10, step: 1 },
      pairs: [{ partIds: ['part-a', 'part-b'] }],
      clearance: 0.5,
    }
    let checks = 0
    const cancelled = motion(api, query, {
      isCurrent: () => {
        checks += 1
        return checks <= 2
      },
    })
    expect(cancelled.status).toBe('partial')
    expect(cancelled.evaluatedFrames).toEqual([0, 1])
    expect(cancelled.truncation).toEqual({ reason: 'cancelled' })
    expect(cancelled.pairs[0].measuredFrameCount).toBe(2)
    expect(cancelled.pairs[0].unmeasuredFrameCount).toBe(9)
    expect(cancelled.unmeasuredFrames).toEqual({ firstFrame: 2, lastFrame: 10, count: 9 })
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)

    let generation = 7
    const generationApi = createLiveEditorApi({
      session,
      getProjectGeneration: () => generation,
    })
    let calls = 0
    expectInspectionError(
      () => motion(generationApi, query, {
        isCurrent: () => {
          calls += 1
          if (calls === 1) generation = 8
          return true
        },
      }),
      'stale-revision',
    )
    expect(calls).toBeGreaterThanOrEqual(1)
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(false)

    const replacementSession = new EditorSession(document)
    const replacementApi = createLiveEditorApi({ session: replacementSession })
    let replaced = false
    expectInspectionError(
      () => motion(replacementApi, query, {
        isCurrent: () => {
          if (!replaced) {
            replaced = true
            replacementSession.replaceDocument(document)
          }
          return true
        },
      }),
      'stale-revision',
    )
    expect(replacementSession.generation).toBe(1)
    expect(replacementSession.revision).toBe(1)
  })
})

// qe2v: the scalar vertex loop and exact parent-world memo inside
// inspectMotionAnalysis must reproduce the original Vector3 /
// createNodeWorldMatrix results bit-for-bit, including malformed chains.
describe('motion-analysis qe2v scalar bounds parity', () => {
  function oracleBounds(document: ProjectDocument, targetId: string, frames: number[]) {
    const clip = document.clips[0]
    const tracks = resolveClipTracks(document, clip)
    const groupsById = buildGroupLookup(document)
    const node = document.groups.find((g) => g.id === targetId) ?? document.parts.find((p) => p.id === targetId)!
    const partIds = 'mesh' in node ? [node.id] : collectGroupPartIds(document, node.id)
    const parts = partIds.map((id) => document.parts.find((p) => p.id === id)!)
    const unionMin = new THREE.Vector3(Infinity, Infinity, Infinity)
    const unionMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    for (const frame of frames) {
      const poses = sampleClipPose(tracks, frame)
      for (const part of parts) {
        const world = createNodeWorldMatrix(part, document, poses, groupsById)
        for (const vertex of part.mesh.vertices) {
          const point = new THREE.Vector3(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(world)
          unionMin.min(point)
          unionMax.max(point)
        }
      }
    }
    return { unionMin, unionMax }
  }

  it('matches the Vector3 oracle exactly for a nested group target', () => {
    const document = rigFixture()
    const frames = Array.from({ length: 21 }, (_, f) => f)
    const result = motion(apiFor(document), {
      kind: 'motion-analysis', clipId: 'clip-rig', targetIds: ['g-arm'],
      autoPairs: false, frameRange: { start: 0, end: 20, step: 1 },
    })
    expect(result.evaluatedFrameCount).toBe(21)
    const { unionMin, unionMax } = oracleBounds(document, 'g-arm', frames)
    const row = result.targets[0]
    expect(row.bounds).toEqual({
      min: { x: unionMin.x, y: unionMin.y, z: unionMin.z },
      max: { x: unionMax.x, y: unionMax.y, z: unionMax.z },
      size: { x: unionMax.x - unionMin.x, y: unionMax.y - unionMin.y, z: unionMax.z - unionMin.z },
    })
    expect(row.vertexCount).toBeGreaterThan(0)
  })

  it('falls back exactly on a cyclic parent chain instead of hanging or caching it', () => {
    const document = rigFixture()
    const api = apiFor(document)
    // g-rig -> g-arm -> g-rig cycle; the original walk stops at the revisit.
    // (Mutated after session construction: the validator rejects cycles.)
    document.groups.find((g) => g.id === 'g-rig')!.parentGroupId = 'g-arm'
    const result = motion(api, {
      kind: 'motion-analysis', clipId: 'clip-rig', targetIds: ['g-arm'],
      autoPairs: false, frameRange: { start: 0, end: 4, step: 1 },
    })
    const { unionMin, unionMax } = oracleBounds(document, 'g-arm', [0, 1, 2, 3, 4])
    expect(result.targets[0].bounds?.min).toEqual({ x: unionMin.x, y: unionMin.y, z: unionMin.z })
    expect(result.targets[0].bounds?.max).toEqual({ x: unionMax.x, y: unionMax.y, z: unionMax.z })
  })

  it('falls back exactly when a parent group is missing', () => {
    const document = rigFixture()
    const api = apiFor(document)
    document.parts.find((p) => p.id === 'part-target')!.parentGroupId = 'g-ghost'
    const result = motion(api, {
      kind: 'motion-analysis', clipId: 'clip-rig', targetIds: ['part-target'],
      autoPairs: false, frameRange: { start: 0, end: 4, step: 1 },
    })
    const { unionMin, unionMax } = oracleBounds(document, 'part-target', [0, 1, 2, 3, 4])
    expect(result.targets[0].bounds?.min).toEqual({ x: unionMin.x, y: unionMin.y, z: unionMin.z })
    expect(result.targets[0].bounds?.max).toEqual({ x: unionMax.x, y: unionMax.y, z: unionMax.z })
  })
})
