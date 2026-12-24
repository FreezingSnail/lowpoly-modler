import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type NamedCameraRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import type { AnimationClip, PoseKey } from './animationTypes'
import {
  createBezierPathRecord,
  createBezierPathRecordFromAnchors,
  createBezierDistanceCurve,
  linearBezierDistanceCurve,
  type BezierPathRecord,
} from './bezierRoutes'
import { createNodeWorldMatrix, type PoseOverrideMap } from '../scene/sceneMath'
import {
  clipPoseOverrides,
  resolveClipTracks,
  sampleClipCamera,
  sampleClipPose,
  sampleClipPoseWithConstraints,
  sampleSavedCamera,
} from './animationPose'
import { EditorSession } from './session'
import {
  addPathConstraintToCollection,
  applyBakedPathConstraintKeys,
  bakePathConstraintsToPoseKeys,
  captureTriangleAnchor,
  clonePathConstraintRecord,
  getPathConstraint,
  isAncestorOrSelfOf,
  PathConstraintError,
  preflightPathConstraints,
  removePathConstraintFromCollection,
  resolvePathConstraints,
  resolveTriangleAnchorWorld,
  serializePathConstraintRecord,
  deserializePathConstraintRecord,
  validatePathConstraintRecord,
  validatePathConstraintRecords,
  validateTriangleAnchorRef,
  PATH_CONSTRAINT_VERSION,
  type DampedCheckpoint,
  type PathConstraintRecord,
  type SampledNodePose,
} from './pathConstraints'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function v(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

function expectVecClose(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function expectQuatClose(actual: Quaternion, expected: Quaternion): void {
  const dot = actual.x * expected.x + actual.y * expected.y + actual.z * expected.z + actual.w * expected.w
  const sign = dot < 0 ? -1 : 1
  expect(actual.x).toBeCloseTo(expected.x * sign, 9)
  expect(actual.y).toBeCloseTo(expected.y * sign, 9)
  expect(actual.z).toBeCloseTo(expected.z * sign, 9)
  expect(actual.w).toBeCloseTo(expected.w * sign, 9)
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PathConstraintError)
    return (error as PathConstraintError).code
  }
  throw new Error('expected PathConstraintError')
}

function face(id: string, vertexIds: string[]): Face {
  return {
    id,
    vertexIds,
    baseColor: [180, 180, 180, 255],
    materialId: null,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

/** Hull plate in the local XY plane (fan triangles: 0:a,b,c 1:a,c,d). */
function hullPart(id = 'hull', position: Vec3 = v(0, 0, 0), parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: 'Hull',
    parentGroupId,
    transform: { ...createIdentityTransform(), position: { ...position } },
    mesh: {
      vertices: [
        { id: 'hv-a', position: v(0, 0, 0) },
        { id: 'hv-b', position: v(2, 0, 0) },
        { id: 'hv-c', position: v(2, 2, 0) },
        { id: 'hv-d', position: v(0, 2, 0) },
      ],
      faces: [face('hull-face', ['hv-a', 'hv-b', 'hv-c', 'hv-d'])],
    },
  })
}

function node(id: string, name: string, extra: { position?: Vec3; rotation?: Quaternion; scale?: Vec3; parentGroupId?: string | null } = {}) {
  return createGroup({
    id,
    name,
    parentGroupId: extra.parentGroupId ?? null,
    transform: {
      ...createIdentityTransform(),
      ...(extra.position ? { position: extra.position } : {}),
      ...(extra.rotation ? { rotation: extra.rotation } : {}),
      ...(extra.scale ? { scale: extra.scale } : {}),
    },
  })
}

function record(partial: Partial<PathConstraintRecord> & { id: string; subjectId: string }): PathConstraintRecord {
  return { version: PATH_CONSTRAINT_VERSION, ...partial }
}

function straightRouteX(id = 'route-x', length = 10): BezierPathRecord {
  return createBezierPathRecordFromAnchors({
    id,
    name: 'Straight X',
    anchors: [
      {
        id: 'a0',
        position: v(0, 0, 0),
        handleIn: v(-length / 3, 0, 0),
        handleOut: v(length / 3, 0, 0),
      },
      {
        id: 'a1',
        position: v(length, 0, 0),
        handleIn: v((2 * length) / 3, 0, 0),
        handleOut: v(length + length / 3, 0, 0),
      },
    ],
  })
}

const EMPTY_BASE = new Map<string, SampledNodePose>()

function resolveAt(
  document: ProjectDocument,
  constraints: PathConstraintRecord[],
  frame: number,
  extra: {
    routes?: readonly BezierPathRecord[]
    basePoses?: ReadonlyMap<string, SampledNodePose>
    fps?: number
    endFrame?: number
    cutFrames?: readonly number[]
    revision?: string
    checkpoints?: readonly DampedCheckpoint[]
    sampleBasePoses?: (frame: number) => ReadonlyMap<string, SampledNodePose>
  } = {},
) {
  return resolvePathConstraints({
    document,
    constraints,
    routes: extra.routes,
    basePoses: extra.basePoses ?? EMPTY_BASE,
    frame,
    fps: extra.fps ?? 24,
    endFrame: extra.endFrame,
    cutFrames: extra.cutFrames,
    revision: extra.revision,
    checkpoints: extra.checkpoints,
    sampleBasePoses: extra.sampleBasePoses,
  })
}

function nodeRecordOf(document: ProjectDocument, nodeId: string) {
  const found =
    document.parts.find((part) => part.id === nodeId)
    ?? document.groups.find((group) => group.id === nodeId)
  if (found === undefined) throw new Error(`missing node ${nodeId}`)
  return found
}

/** World-space unit column for a node local axis (default +Z forward). */
function worldAxis(
  document: ProjectDocument,
  nodeId: string,
  overrides: PoseOverrideMap,
  axis: 'x' | 'y' | 'z' = 'z',
): Vec3 {
  const matrix = createNodeWorldMatrix(nodeRecordOf(document, nodeId), document, overrides)
  const e = matrix.elements
  const col =
    axis === 'x'
      ? v(e[0], e[1], e[2])
      : axis === 'y'
        ? v(e[4], e[5], e[6])
        : v(e[8], e[9], e[10])
  const len = Math.hypot(col.x, col.y, col.z)
  return v(col.x / len, col.y / len, col.z / len)
}

function worldOrigin(
  document: ProjectDocument,
  nodeId: string,
  overrides: PoseOverrideMap,
): Vec3 {
  const matrix = createNodeWorldMatrix(nodeRecordOf(document, nodeId), document, overrides)
  const e = matrix.elements
  return v(e[12], e[13], e[14])
}

function dotVec(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function subVec(a: Vec3, b: Vec3): Vec3 {
  return v(a.x - b.x, a.y - b.y, a.z - b.z)
}

function normVec(a: Vec3): Vec3 {
  const len = Math.hypot(a.x, a.y, a.z)
  return v(a.x / len, a.y / len, a.z / len)
}

/* ---------------------------------------------------------------------- */

describe('path constraint records: validation, clone, serialization, collection', () => {
  it('round-trips JSON with omitted optionals and clones deeply', () => {
    const constraint = record({
      id: 'within',
      subjectId: 'pod',
      pathRouteId: 'route-x',
      attitude: 'path-banked',
      bank: { maxDegrees: 30 },
      pathOffset: v(1, 2, 3),
      damping: { lambdaPerSecond: 2, gridSeconds: 0.05 },
    })
    const serialized = serializePathConstraintRecord(constraint)
    expect(serialized).not.toHaveProperty('anchor')
    expect(serialized).not.toHaveProperty('lookAt')
    const restored = deserializePathConstraintRecord(
      JSON.parse(JSON.stringify(serialized)),
    )
    expect(restored).toEqual(constraint)
    const clone = clonePathConstraintRecord(constraint, 'within-copy')
    expect(clone.id).toBe('within-copy')
    ;(clone.pathOffset as Vec3).x = 999
    expect(constraint.pathOffset?.x).toBe(1)
  })

  it('reports structural issues without throwing', () => {
    expect(validatePathConstraintRecord(null)).toContain(
      'Path constraint record must be an object',
    )
    const both = validatePathConstraintRecord(
      record({
        id: 'both',
        subjectId: 'pod',
        pathRouteId: 'r',
        anchor: {
          partId: 'hull',
          faceId: 'f',
          triangleIndex: 0,
          vertexIds: ['a', 'b', 'c'],
          barycentric: [1, 0, 0],
        },
      }),
    )
    expect(both.some((issue) => issue.includes('both pathRouteId and anchor'))).toBe(true)
    const sameAxes = validatePathConstraintRecord(
      record({ id: 'axes', subjectId: 'pod', forwardAxis: '+y', upAxis: '-y' }),
    )
    expect(sameAxes.some((issue) => issue.includes('different axes'))).toBe(true)
    const badBank = validatePathConstraintRecord(
      record({ id: 'bank', subjectId: 'pod', bank: { maxDegrees: 0 } }),
    )
    expect(badBank.some((issue) => issue.includes('maxDegrees'))).toBe(true)
    const undampedTarget = validatePathConstraintRecord(
      record({ id: 'damp-keep', subjectId: 'pod', damping: { lambdaPerSecond: 1 } }),
    )
    expect(undampedTarget.some((issue) => issue.includes('no target rotation'))).toBe(true)
  })

  it('collection edits are immutable with legacy-shaped empty removal', () => {
    const first = record({ id: 'c1', subjectId: 'pod' })
    const second = record({ id: 'c2', subjectId: 'lamp' })
    let collection = addPathConstraintToCollection({}, first)
    collection = addPathConstraintToCollection(collection, second)
    expect(getPathConstraint(collection, 'c2')?.subjectId).toBe('lamp')
    expect(() => addPathConstraintToCollection(collection, first)).toThrow(/already exists/)
    expect(removePathConstraintFromCollection(collection, 'c2').constraints).toHaveLength(1)
    expect(removePathConstraintFromCollection({ constraints: [first] }, 'c1')).toEqual({})
  })
})

describe('path constraints: preflight refusals', () => {
  it('rejects dependency cycles with a coded error', () => {
    const document = createProject({
      groups: [node('node-a', 'A'), node('node-b', 'B')],
      parts: [],
    })
    const constraints = [
      record({
        id: 'a-aims-b',
        subjectId: 'node-a',
        attitude: 'look-at',
        lookAt: { kind: 'node', nodeId: 'node-b' },
      }),
      record({
        id: 'b-aims-a',
        subjectId: 'node-b',
        attitude: 'look-at',
        lookAt: { kind: 'node', nodeId: 'node-a' },
      }),
    ]
    expect(codeOf(() => preflightPathConstraints(constraints, document))).toBe(
      'CONSTRAINT_CYCLE',
    )
    expect(codeOf(() => resolveAt(document, constraints, 0))).toBe('CONSTRAINT_CYCLE')
  })

  it('rejects observing a descendant (constraining an ancestor through its child)', () => {
    const hull = hullPart('hull-child', v(0, 0, 0), 'grp-root')
    const document = createProject({
      groups: [node('grp-root', 'Root')],
      parts: [hull],
    })
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 0,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
    })
    const constraints = [
      record({
        id: 'root-aims-child',
        subjectId: 'grp-root',
        attitude: 'look-at',
        lookAt: { kind: 'anchor', anchor },
      }),
    ]
    expect(codeOf(() => preflightPathConstraints(constraints, document))).toBe(
      'CONSTRAINT_OBSERVES_DESCENDANT',
    )
    // Observing a parent from a child is fine (no error).
    const childOk = [
      record({
        id: 'child-aims-root',
        subjectId: 'hull-child',
        attitude: 'look-at',
        lookAt: { kind: 'node', nodeId: 'grp-root' },
      }),
    ]
    expect(() => preflightPathConstraints(childOk, document)).not.toThrow()
    expect(isAncestorOrSelfOf('grp-root', 'hull-child', document)).toBe(true)
  })

  it('rejects duplicate subjects and unknown routes with codes', () => {
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const dup = [
      record({ id: 'one', subjectId: 'pod' }),
      record({ id: 'two', subjectId: 'pod' }),
    ]
    expect(codeOf(() => preflightPathConstraints(dup, document, []))).toBe('DUPLICATE_SUBJECT')
    const routeRecord = record({
      id: 'routed',
      subjectId: 'pod',
      pathRouteId: 'missing-route',
      pathEndFrame: 24,
    })
    expect(codeOf(() => preflightPathConstraints([routeRecord], document, []))).toBe(
      'ROUTE_MISSING',
    )
    expect(
      validatePathConstraintRecords(dup, document, []).some((issue) =>
        issue.includes('more than one active writer'),
      ),
    ).toBe(true)
  })

  it('refuses missing route timing, and damped replay without a base sampler', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const untimed = record({
      id: 'untimed',
      subjectId: 'pod',
      pathRouteId: 'route-x',
    })
    expect(
      codeOf(() => resolveAt(document, [untimed], 12, { routes: [route] })),
    ).toBe('ROUTE_TIMING_MISSING')

    const damped = record({
      id: 'damped',
      subjectId: 'pod',
      attitude: 'look-at',
      lookAt: { kind: 'world', point: v(10, 5, 0) },
      damping: { lambdaPerSecond: 3 },
    })
    expect(codeOf(() => resolveAt(document, [damped], 24))).toBe(
      'DAMPED_REPLAY_UNAVAILABLE',
    )
  })
})

describe('stable triangle anchors (socket/surface)', () => {
  it('captures a fan-triangle witness and resolves its world point/normal', () => {
    const hull = hullPart('hull', v(10, 0, 0))
    const document = createProject({ parts: [hull] })
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 1,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
      normalOffsetMeters: 0.5,
    })
    expect(anchor.vertexIds).toEqual(['hv-a', 'hv-c', 'hv-d'])
    // Fan tri 1 centroid = (a+c+d)/3 = (2/3, 4/3, 0); +normal(+Z)*0.5, hull at x=10.
    const resolved = resolveTriangleAnchorWorld(anchor, document)
    expectVecClose(resolved.worldPoint, v(10 + 2 / 3, 4 / 3, 0.5))
    expectVecClose(resolved.worldNormal, v(0, 0, 1))
    expect(validateTriangleAnchorRef(anchor, document)).toBeNull()
  })

  it('invalidates coded on topology change — never silently retargets', () => {
    const hull = hullPart('hull', v(0, 0, 0))
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 1,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
    })
    const looker = node('looker', 'Looker', { position: v(0, 0, 8) })
    const constraints = [
      record({
        id: 'aims-hull',
        subjectId: 'looker',
        attitude: 'look-at',
        lookAt: { kind: 'anchor', anchor },
      }),
    ]
    const good = createProject({ groups: [looker], parts: [hull] })
    expect(() => resolveAt(good, constraints, 0)).not.toThrow()

    // Reordered face loop: fan triangle 1 is now a different vertex triple.
    const reordered = hullPart('hull')
    reordered.mesh.faces[0] = face('hull-face', ['hv-a', 'hv-d', 'hv-c', 'hv-b'])
    const reorderedDoc = createProject({ groups: [looker], parts: [reordered] })
    expect(codeOf(() => resolveAt(reorderedDoc, constraints, 0))).toBe(
      'ANCHOR_TOPOLOGY_CHANGED',
    )

    // Face deleted outright.
    const faceless = hullPart('hull')
    faceless.mesh.faces = []
    const facelessDoc = createProject({ groups: [looker], parts: [faceless] })
    expect(codeOf(() => resolveAt(facelessDoc, constraints, 0))).toBe('ANCHOR_MISSING_FACE')

    // Face shrunk to a triangle: fan triangle 1 no longer exists.
    const shrunk = hullPart('hull')
    shrunk.mesh.faces[0] = face('hull-face', ['hv-a', 'hv-b', 'hv-c'])
    const shrunkDoc = createProject({ groups: [looker], parts: [shrunk] })
    expect(codeOf(() => resolveAt(shrunkDoc, constraints, 0))).toBe(
      'ANCHOR_TRIANGLE_MISSING',
    )

    // Capture itself refuses a nonexistent fan triangle.
    expect(
      codeOf(() =>
        captureTriangleAnchor(hull, {
          faceId: 'hull-face',
          triangleIndex: 9,
          barycentric: [1, 0, 0],
        }),
      ),
    ).toBe('ANCHOR_TRIANGLE_MISSING')
  })

  it('seats a socket subject on the anchor with its normal as up', () => {
    const hull = hullPart('hull', v(10, 0, 0))
    const document = createProject({
      groups: [node('socket-pod', 'SocketPod')],
      parts: [hull],
    })
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 0,
      barycentric: [0.25, 0.25, 0.5],
      normalOffsetMeters: 0.25,
    })
    // tri0 centroid-ish: .25*a + .25*b + .5*c = (1.5, 1, 0); hull +10x; +0.25z.
    const constraints = [
      record({
        id: 'socket',
        subjectId: 'socket-pod',
        anchor,
        attitude: 'anchor-normal',
      }),
    ]
    const resolved = resolveAt(document, constraints, 0)
    const pose = resolved.poses.get('socket-pod')
    expect(pose).toBeDefined()
    expectVecClose(pose?.position as Vec3, v(11.5, 1, 0.25))
    const up = worldAxis(document, 'socket-pod', resolved.poses, 'y')
    expectVecClose(up, v(0, 0, 1))
    expect(resolved.details[0].anchorPointWorld).toBeDefined()
  })
})

describe('path follow: offsets, banking, drift, reversed thrust', () => {
  it('applies explicit guide-frame offsets after the path frame', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const constraints = [
      record({
        id: 'offset-pod',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        pathEndFrame: 24,
        attitude: 'path',
        pathOffset: v(1, 2, 3),
      }),
    ]
    // Frame 12/24 at 24fps with a linear zero-end curve: halfway, x=5.
    // Guide frame: forward +X, up +Y, right = up×forward = -Z.
    // point = (5,0,0) + right*1 + up*2 + forward*3 = (8, 2, -1).
    const resolved = resolveAt(document, constraints, 12, { routes: [route] })
    expectVecClose(resolved.poses.get('pod')?.position as Vec3, v(8, 2, -1))
    expect(resolved.details[0].distanceMeters).toBeCloseTo(5, 6)
    expect(resolved.details[0].speedMetersPerSecond).toBeCloseTo(10, 6)
  })

  it('reversed thrust travels backward without flipping the subject', () => {
    const route = createBezierPathRecordFromAnchors({
      id: 'route-x',
      name: 'Straight X',
      anchors: straightRouteX('route-x', 10).anchors,
      distanceCurve: createBezierDistanceCurve([
        { id: 'k0', timeSeconds: 0, distanceMeters: 0 },
        { id: 'k1', timeSeconds: 1, distanceMeters: 10 },
        { id: 'k2', timeSeconds: 2, distanceMeters: 4 },
      ]),
    })
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const constraints = [
      record({
        id: 'reverser',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        attitude: 'path',
      }),
    ]
    const forward1 = resolveAt(document, constraints, 24, { routes: [route] })
    const reversing = resolveAt(document, constraints, 36, { routes: [route] })
    expect(forward1.poses.get('pod')?.position.x).toBeCloseTo(10, 6)
    // 1.5 s: halfway back from 10 m to 4 m along the path.
    expect(reversing.poses.get('pod')?.position.x).toBeCloseTo(7, 6)
    expect(reversing.details[0].speedMetersPerSecond).toBeLessThan(0)
    // Path-forward semantics: both samples face +X (no 180° flip on reverse).
    for (const sample of [forward1, reversing]) {
      const fwd = worldAxis(document, 'pod', sample.poses, 'z')
      expect(dotVec(fwd, v(1, 0, 0))).toBeGreaterThan(0.99)
    }
  })

  it('preserves authored drift attitude while following the path', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const constraints = [
      record({
        id: 'drift',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        pathEndFrame: 24,
        // attitude defaults to 'keep'
      }),
    ]
    const driftRotation = rotationY(90)
    const basePoses = new Map<string, SampledNodePose>([
      ['pod', { position: v(99, 99, 99), rotation: driftRotation }],
    ])
    const resolved = resolveAt(document, constraints, 12, {
      routes: [route],
      basePoses,
    })
    const pose = resolved.poses.get('pod')
    // Position from the path; attitude exactly the authored drift rotation.
    expectVecClose(pose?.position as Vec3, v(5, 0, 0))
    expect(quatDot(pose?.rotation as Quaternion, driftRotation)).toBeGreaterThan(1 - 1e-12)
  })

  it('banks into turns within limits, with opposite signs on mirrored curves', () => {
    // Horizontal (XZ-plane) turns: banking responds to lateral curvature.
    const withLength = (id: string, midZ: number): BezierPathRecord => {
      const plain = createBezierPathRecord({
        id,
        name: id,
        points: [v(0, 0, 0), v(2, 0, midZ), v(4, 0, midZ), v(6, 0, 0)],
      })
      return { ...plain, distanceCurve: linearBezierDistanceCurve(6.4, 1) }
    }
    const document = createProject({ groups: [node('pod', 'Pod')], parts: [] })
    const constraintsFor = (routeId: string) => [
      record({
        id: 'banked',
        subjectId: 'pod',
        pathRouteId: routeId,
        attitude: 'path-banked',
        bank: { maxDegrees: 15 },
      }),
    ]
    const upCurve = withLength('curve-up', 1.5)
    const downCurve = withLength('curve-down', -1.5)
    // Frame 6 (0.25 s) sits in the turning region of the curve.
    const at = (route: BezierPathRecord) =>
      resolveAt(document, constraintsFor(route.id), 6, { routes: [route] })
    const bankUp = at(upCurve).details[0].bankDegrees ?? 0
    const bankDown = at(downCurve).details[0].bankDegrees ?? 0
    expect(Math.abs(bankUp)).toBeGreaterThan(0.01)
    expect(Math.abs(bankUp)).toBeLessThanOrEqual(15)
    expect(Math.abs(bankDown)).toBeGreaterThan(0.01)
    expect(Math.sign(bankUp) * Math.sign(bankDown)).toBe(-1)

    const straight = straightRouteX('route-x', 10)
    const straightRecord = [
      record({
        id: 'banked-straight',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        pathEndFrame: 24,
        attitude: 'path-banked',
        bank: { maxDegrees: 15 },
      }),
    ]
    const straightBank =
      resolveAt(document, straightRecord, 12, { routes: [straight] }).details[0]
        .bankDegrees ?? -1
    expect(straightBank).toBe(0)
  })

  it('resolves local-space routes through their parent node', () => {
    const local = createBezierPathRecord({
      id: 'route-local',
      name: 'Local',
      points: [v(0, 0, 0), v(4, 0, 0)],
      space: 'local',
      parentId: 'carrier',
      distanceCurve: linearBezierDistanceCurve(4, 1),
    })
    const document = createProject({
      groups: [
        node('carrier', 'Carrier', { position: v(5, 0, 0) }),
        node('pod', 'Pod'),
      ],
      parts: [],
    })
    const constraints = [
      record({ id: 'local-pod', subjectId: 'pod', pathRouteId: 'route-local' }),
    ]
    const resolved = resolveAt(document, constraints, 24, { routes: [local] })
    expectVecClose(resolved.poses.get('pod')?.position as Vec3, v(9, 0, 0))
  })
})

describe('look-at: declared axes, scaled parents, singularities', () => {
  it('aims a subject at a world target with default node axes', () => {
    const document = createProject({
      groups: [node('pod', 'Pod', { position: v(1, 2, 3) })],
      parts: [],
    })
    const constraints = [
      record({
        id: 'aim',
        subjectId: 'pod',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(11, 2, 3) },
      }),
    ]
    const resolved = resolveAt(document, constraints, 0)
    const fwd = worldAxis(document, 'pod', resolved.poses, 'z')
    expect(dotVec(fwd, v(1, 0, 0))).toBeGreaterThan(0.999)
    expect(resolved.details[0].aimDistanceMeters).toBeCloseTo(10, 9)
    // Position channel untouched (base position kept).
    expectVecClose(resolved.poses.get('pod')?.position as Vec3, v(1, 2, 3))
  })

  it('honours declared forward/up axes (-Z forward aims the back axis)', () => {
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
    })
    const constraints = [
      record({
        id: 'aim-back',
        subjectId: 'pod',
        forwardAxis: '-z',
        upAxis: '+y',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(10, 0, 0) },
      }),
    ]
    const resolved = resolveAt(document, constraints, 0)
    const minusZ = worldAxis(document, 'pod', resolved.poses, 'z')
    expect(dotVec(minusZ, v(-1, 0, 0))).toBeGreaterThan(0.999)
  })

  it('keeps aim and range undistorted under negative and non-uniform parent scales', () => {
    const cases: Vec3[] = [v(-2, 1, 1), v(2, 0.5, 3), v(-1, -0.5, 2)]
    for (const parentScale of cases) {
      const document = createProject({
        groups: [
          node('scaled-parent', 'Scaled', { scale: parentScale }),
          node('subject', 'Subject', { parentGroupId: 'scaled-parent', position: v(1, 1, 0) }),
        ],
        parts: [],
      })
      const target = v(7, 5, -3)
      const constraints = [
        record({
          id: 'aim-scaled',
          subjectId: 'subject',
          attitude: 'look-at',
          lookAt: { kind: 'world', point: target },
        }),
      ]
      const resolved = resolveAt(document, constraints, 0)
      const eye = worldOrigin(document, 'subject', resolved.poses)
      const expectedDirection = normVec(subVec(target, eye))
      const fwd = worldAxis(document, 'subject', resolved.poses, 'z')
      expect(dotVec(fwd, expectedDirection)).toBeGreaterThan(0.999)
      const range = Math.hypot(...resetVec(subVec(target, eye)))
      expect(resolved.details[0].aimDistanceMeters).toBeCloseTo(range, 9)
    }
  })

  it('rejects unrepresentable parent-space shear with a coded error', () => {
    const document = createProject({
      groups: [
        node('shear-grandparent', 'GP', { scale: v(3, 1, 1) }),
        node('shear-parent', 'P', {
          parentGroupId: 'shear-grandparent',
          rotation: rotationY(45),
        }),
        node('subject', 'Subject', { parentGroupId: 'shear-parent' }),
      ],
      parts: [],
    })
    const constraints = [
      record({
        id: 'aim-sheared',
        subjectId: 'subject',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(10, 2, 0) },
      }),
    ]
    expect(codeOf(() => resolveAt(document, constraints, 0))).toBe('PARENT_SHEAR')
  })

  it('reports up-axis singularity and coincident targets as stable diagnostics', () => {
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
    })
    const straightUp = [
      record({
        id: 'aim-up',
        subjectId: 'pod',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(0, 10, 0) },
      }),
    ]
    const first = resolveAt(document, straightUp, 0)
    const second = resolveAt(document, straightUp, 0)
    expect(first.diagnostics.map((d) => d.code)).toEqual(['LOOK_AT_UP_PARALLEL'])
    const fwd = worldAxis(document, 'pod', first.poses, 'z')
    expect(dotVec(fwd, v(0, 1, 0))).toBeGreaterThan(0.999)
    // Stable: repeated resolution is bit-identical.
    expect(first.poses.get('pod')?.rotation).toEqual(second.poses.get('pod')?.rotation)

    const coincident = [
      record({
        id: 'aim-self',
        subjectId: 'pod',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(0, 0, 0) },
      }),
    ]
    const resolved = resolveAt(document, coincident, 0)
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(['LOOK_AT_COINCIDENT'])
    expectQuatClose(resolved.poses.get('pod')?.rotation as Quaternion, IDENTITY)
  })
})

function resetVec(a: Vec3): [number, number, number] {
  return [a.x, a.y, a.z]
}

describe('searchlight gimbal: kinematic target on a moving pod', () => {
  function gimbalWorld() {
    const hull = hullPart('hull', v(20, 0, 0))
    const lamp = createPart({
      id: 'lamp',
      name: 'Lamp',
      parentGroupId: 'pod',
      transform: { ...createIdentityTransform(), position: v(1, 0, 0) },
    })
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [hull, lamp],
    })
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 0,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
    })
    return { document, hull, anchor }
  }

  it('aims the lamp pivot at the resolved anchor while the pod travels', () => {
    const { document, anchor } = gimbalWorld()
    const route = straightRouteX('route-x', 10)
    const podConstraint = record({
      id: 'pod-path',
      subjectId: 'pod',
      pathRouteId: 'route-x',
      pathEndFrame: 48,
    })
    const lampConstraint = record({
      id: 'lamp-aim',
      subjectId: 'lamp',
      attitude: 'look-at',
      lookAt: { kind: 'anchor', anchor },
    })
    // Deliberately reversed input order: dependency ordering must still
    // resolve the pod (the lamp's constrained ancestor) first.
    const constraints = [lampConstraint, podConstraint]
    const anchorWorld = resolveTriangleAnchorWorld(anchor, document).worldPoint
    for (const frame of [0, 24, 48]) {
      const resolved = resolveAt(document, constraints, frame, { routes: [route] })
      expect(resolved.order).toEqual(['pod-path', 'lamp-aim'])
      // Lamp pivot position is independent: still its authored parent-space offset.
      expectVecClose(resolved.poses.get('lamp')?.position as Vec3, v(1, 0, 0))
      const eye = worldOrigin(document, 'lamp', resolved.poses)
      const direction = normVec(subVec(anchorWorld, eye))
      const fwd = worldAxis(document, 'lamp', resolved.poses, 'z')
      expect(dotVec(fwd, direction)).toBeGreaterThan(0.999)
    }
    // Pod actually travelled.
    const start = resolveAt(document, constraints, 0, { routes: [route] })
    const end = resolveAt(document, constraints, 48, { routes: [route] })
    expect(start.poses.get('pod')?.position.x).toBeCloseTo(0, 6)
    expect(end.poses.get('pod')?.position.x).toBeCloseTo(10, 6)
  })
})

describe('damped follow: seekable replay, checkpoints, cut resets', () => {
  function dampedScene() {
    const route = straightRouteX('route-x', 10)
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
    })
    // One writer record: path-driven position + damped look-at attitude.
    const combined = record({
      id: 'pod-aim',
      subjectId: 'pod',
      pathRouteId: 'route-x',
      pathEndFrame: 48,
      attitude: 'look-at',
      lookAt: { kind: 'world', point: v(10, 8, 0) },
      damping: { lambdaPerSecond: 2.5 },
    })
    return { document, route, constraints: [combined] }
  }

  const emptySampler = () => EMPTY_BASE

  function rotationAt(
    document: ProjectDocument,
    constraints: PathConstraintRecord[],
    route: BezierPathRecord,
    frame: number,
    checkpoints?: readonly DampedCheckpoint[],
    revision?: string,
  ) {
    return resolveAt(document, constraints, frame, {
      routes: [route],
      sampleBasePoses: emptySampler,
      checkpoints,
      revision,
    })
  }

  it('random access, continuous playback and reverse seeks agree exactly', () => {
    const { document, route, constraints } = dampedScene()
    const frames = [0, 6, 12, 24, 36, 48]

    // Continuous playback threading checkpoints forward.
    const continuous = new Map<number, Quaternion>()
    let threaded: readonly DampedCheckpoint[] = []
    for (const frame of frames) {
      const resolved = rotationAt(document, constraints, route, frame, threaded, 'rev-1')
      continuous.set(frame, resolved.poses.get('pod')?.rotation as Quaternion)
      threaded = resolved.checkpoints
    }

    // Random access with no checkpoints, shuffled order.
    for (const frame of [48, 0, 24, 12, 36, 6]) {
      const resolved = rotationAt(document, constraints, route, frame, undefined, 'rev-1')
      const expected = continuous.get(frame) as Quaternion
      expect(quatDot(resolved.poses.get('pod')?.rotation as Quaternion, expected)).toBeGreaterThan(
        1 - 1e-12,
      )
    }

    // Reverse playback threading checkpoints (ahead checkpoints must be
    // ignored, with the replay still landing on the same rotations).
    let reversedThreaded: readonly DampedCheckpoint[] = []
    for (const frame of [...frames].reverse()) {
      const resolved = rotationAt(document, constraints, route, frame, reversedThreaded, 'rev-1')
      reversedThreaded = resolved.checkpoints
      expect(quatDot(resolved.poses.get('pod')?.rotation as Quaternion, continuous.get(frame) as Quaternion)).toBeGreaterThan(
        1 - 1e-12,
      )
    }
    const atTwelve = rotationAt(document, constraints, route, 12, threaded, 'rev-1')
    expect(atTwelve.diagnostics.map((d) => d.code)).toContain('DAMPED_CHECKPOINT_AHEAD')
  })

  it('ignores checkpoints scoped to another revision with a diagnostic', () => {
    const { document, route, constraints } = dampedScene()
    const good = rotationAt(document, constraints, route, 36, undefined, 'rev-1')
    const stale = rotationAt(document, constraints, route, 36, good.checkpoints, 'rev-2')
    expect(stale.diagnostics.map((d) => d.code)).toContain(
      'DAMPED_CHECKPOINT_REVISION_MISMATCH',
    )
    expect(
      quatDot(
        stale.poses.get('pod')?.rotation as Quaternion,
        good.poses.get('pod')?.rotation as Quaternion,
      ),
    ).toBeGreaterThan(1 - 1e-12)
  })

  it('resets damped state at cuts unless carrying is explicit', () => {
    const { document, route, constraints } = dampedScene()
    const cutFrames = [24]
    // At the cut frame a resetting constraint starts from the segment-start
    // base attitude (identity here), so the sample is the base attitude.
    const resetAtCut = resolveAt(document, constraints, 24, {
      routes: [route],
      sampleBasePoses: emptySampler,
      cutFrames,
      revision: 'rev-1',
    })
    expectQuatClose(resetAtCut.poses.get('pod')?.rotation as Quaternion, IDENTITY)

    const carrying = constraints.map((entry) =>
      entry.id === 'pod-aim'
        ? { ...entry, damping: { lambdaPerSecond: 2.5, carryThroughCuts: true } }
        : entry,
    )
    const carriedAtCut = resolveAt(document, carrying, 24, {
      routes: [route],
      sampleBasePoses: emptySampler,
      cutFrames,
      revision: 'rev-1',
    })
    const carriedRotation = carriedAtCut.poses.get('pod')?.rotation as Quaternion
    // Carried state has moved toward the target; it is not the reset identity.
    expect(quatDot(carriedRotation, IDENTITY)).toBeLessThan(0.999)
  })

  it('refuses over-budget damped replay before simulating', () => {
    const { document, route, constraints } = dampedScene()
    const expensive = constraints.map((entry) =>
      entry.id === 'pod-aim'
        ? { ...entry, damping: { lambdaPerSecond: 1, gridSeconds: 0.0001 } }
        : entry,
    )
    expect(
      codeOf(() =>
        resolveAt(document, expensive, 48, {
          routes: [route],
          sampleBasePoses: emptySampler,
        }),
      ),
    ).toBe('DAMPED_BUDGET_EXCEEDED')
  })
})

describe('bake resolved constraints to pose keys (one undo step)', () => {
  function bakeScene() {
    const route = createBezierPathRecord({
      id: 'route-curve',
      name: 'Curve',
      points: [v(0, 0, 0), v(2, 2, 0), v(5, 2, 1), v(8, 0, 1)],
    })
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
      clips: [
        {
          id: 'clip-main',
          name: 'Main',
          endFrame: 48,
          loop: false,
          tracks: [],
        } satisfies AnimationClip,
      ],
    })
    const constraints = [
      record({
        id: 'baked-pod',
        subjectId: 'pod',
        pathRouteId: 'route-curve',
        pathEndFrame: 48,
        attitude: 'path',
      }),
    ]
    return { route, document, constraints }
  }

  it('bakes endpoints matching live resolution and refuses over-budget', () => {
    const { route, document, constraints } = bakeScene()
    const sampleBasePoses = () => EMPTY_BASE
    const baked = bakePathConstraintsToPoseKeys({
      document,
      constraints,
      routes: [route],
      sampleBasePoses,
      startFrame: 0,
      endFrame: 48,
    })
    const keys = baked.keysBySubject.get('pod') ?? []
    expect(keys.length).toBeGreaterThanOrEqual(2)
    expect(keys[0].frame).toBe(0)
    expect(keys[keys.length - 1].frame).toBe(48)
    const liveEnd = resolveAt(document, constraints, 48, {
      routes: [route],
      endFrame: 48,
    })
    expectVecClose(
      keys[keys.length - 1].position,
      liveEnd.poses.get('pod')?.position as Vec3,
    )
    expect(baked.maxDeviationMeters).toBeLessThanOrEqual(0.01 + 1e-9)

    expect(
      codeOf(() =>
        bakePathConstraintsToPoseKeys({
          document,
          constraints,
          routes: [route],
          sampleBasePoses,
          startFrame: 0,
          endFrame: 48,
          toleranceMeters: 1e-9,
          maxKeys: 3,
        }),
      ),
    ).toBe('BAKE_BUDGET_EXCEEDED')
  })

  it('applies as one undoable session edit', () => {
    const { route, document, constraints } = bakeScene()
    const baked = bakePathConstraintsToPoseKeys({
      document,
      constraints,
      routes: [route],
      sampleBasePoses: () => EMPTY_BASE,
      startFrame: 0,
      endFrame: 48,
    })
    const session = new EditorSession(document)
    const before = JSON.stringify(session.document.clips)
    expect(
      session.apply((doc) => applyBakedPathConstraintKeys(doc, 'clip-main', baked)),
    ).toBe(true)
    const bakedTrack = session.document.clips[0].tracks.find((t) => t.nodeId === 'pod')
    expect(bakedTrack?.keys.length).toBe(baked.keysBySubject.get('pod')?.length)
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document.clips)).toBe(before)
  })
})

describe('animationPose hook: constraint stage preserves legacy behaviour', () => {
  function hookScene() {
    const route = straightRouteX('route-x', 8)
    const pod = node('pod', 'Pod')
    const partKey = (frame: number, position: Vec3, rotation: Quaternion = IDENTITY): PoseKey => ({
      frame,
      position,
      rotation,
    })
    const clip: AnimationClip = {
      id: 'clip-main',
      name: 'Main',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'pod',
          keys: [
            partKey(0, v(0, 0, 0)),
            partKey(24, v(5, 0, 0)),
          ],
        },
      ],
    }
    const camera: NamedCameraRecord = {
      id: 'camera-hero',
      name: 'Hero',
      position: v(0, 2, 10),
      target: v(0, 0, 0),
      binding: {
        attachment: { nodeId: 'pod', offset: v(0, 2, 5), space: 'local' },
      },
    }
    const document = createProject({ groups: [pod], parts: [], clips: [clip], cameras: [camera] })
    return { route, document, clip, camera }
  }

  const podConstraint: PathConstraintRecord = {
    version: PATH_CONSTRAINT_VERSION,
    id: 'pod-path',
    subjectId: 'pod',
    pathRouteId: 'route-x',
    pathEndFrame: 24,
  }

  it('leaves poses byte-identical when no constraints are supplied', () => {
    const { document, clip } = hookScene()
    const legacy = clipPoseOverrides(document, clip, 12)
    const emptyOptions = clipPoseOverrides(document, clip, 12, { pathConstraints: [] })
    const sampled = sampleClipPoseWithConstraints(document, clip, 12, {})
    const toEntries = (map: ReadonlyMap<string, unknown>) =>
      [...map.entries()].map(([k, val]) => [k, JSON.stringify(val)])
    expect(toEntries(emptyOptions)).toEqual(toEntries(legacy))
    expect(toEntries(sampled.poses)).toEqual(toEntries(legacy))
    expect(sampled.diagnostics).toEqual([])
    // Mid-track base pose is x=2.5 in all legacy paths.
    expect(legacy.get('pod')?.position.x).toBeCloseTo(2.5, 9)
  })

  it('resolves constraints after base tracks and feeds camera bindings', () => {
    const { route, document, clip, camera } = hookScene()
    const sampled = sampleClipPoseWithConstraints(document, clip, 24, {
      pathConstraints: [podConstraint],
      routes: [route],
    })
    // Base track ends at x=5; the route drives the pod to x=8 at frame 24.
    expect(sampled.poses.get('pod')?.position.x).toBeCloseTo(8, 6)
    expect(sampled.order).toEqual(['pod-path'])

    const constrainedEye = sampleSavedCamera(document, camera, {
      clip,
      frame: 24,
      pathConstraints: [podConstraint],
      routes: [route],
    })
    const legacyEye = sampleSavedCamera(document, camera, { clip, frame: 24 })
    // Attachment offset (0,2,5) under identity pod rotation.
    expectVecClose(constrainedEye.eye, v(8, 2, 5))
    expectVecClose(legacyEye.eye, v(5, 2, 5))

    // resolveClipTracks/sampleClipPose direct legacy consumers stay unchanged.
    const tracks = resolveClipTracks(document, clip)
    expect(sampleClipPose(tracks, 24).get('pod')?.position.x).toBeCloseTo(5, 9)
    expect(sampleClipCamera(document, clip, 'camera-hero', 24)).toBeNull()
  })

  it('does not mutate the clip or document during constrained sampling', () => {
    const { route, document, clip } = hookScene()
    const before = JSON.stringify(clip)
    sampleClipPoseWithConstraints(document, clip, 24, {
      pathConstraints: [podConstraint],
      routes: [route],
    })
    expect(JSON.stringify(clip)).toBe(before)
  })
})

describe('1.16/1.17 fixes F1-F5', () => {
  it('F1: subject-own negative scale signs are honoured per axis (forward and up)', () => {
    const target = v(7, 5, -3)
    const cases: Vec3[] = [v(-1, 1, 1), v(1, -1, 1), v(1, 1, -1), v(-1, -1, -1), v(2, 1, 1)]
    for (const subjectScale of cases) {
      const document = createProject({
        groups: [node('subject', 'Subject', { scale: subjectScale })],
        parts: [],
      })
      const constraints = [
        record({
          id: 'aim-own-scale',
          subjectId: 'subject',
          attitude: 'look-at',
          lookAt: { kind: 'world', point: target },
        }),
      ]
      const resolved = resolveAt(document, constraints, 0)
      const eye = worldOrigin(document, 'subject', resolved.poses)
      expectVecClose(eye, v(0, 0, 0))
      const dir = normVec(subVec(target, eye))
      const fwd = worldAxis(document, 'subject', resolved.poses, 'z')
      expect(dotVec(fwd, dir), `forward under scale ${JSON.stringify(subjectScale)}`).toBeGreaterThan(0.999)
      const expectedUp = normVec(subVec(v(0, 1, 0), v(dir.x * dir.y, dir.y * dir.y, dir.z * dir.y)))
      const up = worldAxis(document, 'subject', resolved.poses, 'y')
      expect(dotVec(up, expectedUp), `up under scale ${JSON.stringify(subjectScale)}`).toBeGreaterThan(0.999)
    }
  })

  it('F2: damped initial attitude keeps the forward axis under a mirrored parent', () => {
    const document = createProject({
      groups: [
        node('mirror-parent', 'Mirror', { scale: v(-1, 1, 1) }),
        node('subject', 'Subject', { parentGroupId: 'mirror-parent' }),
      ],
      parts: [],
    })
    const constraints = [
      record({
        id: 'damped-aim',
        subjectId: 'subject',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(10, 0, 0) },
        damping: { lambdaPerSecond: 2.5 },
      }),
    ]
    const restForward = worldAxis(document, 'subject', new Map(), 'z')
    expectVecClose(restForward, v(0, 0, 1))
    const atStart = resolveAt(document, constraints, 0, {
      sampleBasePoses: () => EMPTY_BASE,
      revision: 'rev-1',
    })
    const startForward = worldAxis(document, 'subject', atStart.poses, 'z')
    expect(dotVec(startForward, restForward)).toBeGreaterThan(0.999)
    // And it still converges toward the target instead of flipping away.
    const later = resolveAt(document, constraints, 24, {
      sampleBasePoses: () => EMPTY_BASE,
      revision: 'rev-1',
    })
    const laterForward = worldAxis(document, 'subject', later.poses, 'z')
    expect(dotVec(laterForward, v(1, 0, 0))).toBeGreaterThan(0)
  })

  it('F3: two damped constraints over a long segment resolve without budget collapse', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({
      groups: [node('pod', 'Pod'), node('lamp', 'Lamp')],
      parts: [],
    })
    const podAim = record({
      id: 'pod-aim',
      subjectId: 'pod',
      pathRouteId: 'route-x',
      pathEndFrame: 480,
      attitude: 'look-at',
      lookAt: { kind: 'world', point: v(10, 8, 0) },
      damping: { lambdaPerSecond: 2.5 },
    })
    const lampAim = record({
      id: 'lamp-aim',
      subjectId: 'lamp',
      attitude: 'look-at',
      lookAt: { kind: 'world', point: v(-4, 6, 2) },
      damping: { lambdaPerSecond: 1.5 },
    })
    const both = resolveAt(document, [podAim, lampAim], 480, {
      routes: [route],
      sampleBasePoses: () => EMPTY_BASE,
      revision: 'rev-1',
      endFrame: 480,
    })
    const podOnly = resolveAt(document, [podAim], 480, {
      routes: [route],
      sampleBasePoses: () => EMPTY_BASE,
      revision: 'rev-1',
      endFrame: 480,
    })
    const lampOnly = resolveAt(document, [lampAim], 480, {
      sampleBasePoses: () => EMPTY_BASE,
      revision: 'rev-1',
      endFrame: 480,
    })
    expect(
      quatDot(both.poses.get('pod')?.rotation as Quaternion, podOnly.poses.get('pod')?.rotation as Quaternion),
    ).toBeGreaterThan(1 - 1e-12)
    expect(
      quatDot(both.poses.get('lamp')?.rotation as Quaternion, lampOnly.poses.get('lamp')?.rotation as Quaternion),
    ).toBeGreaterThan(1 - 1e-12)
  })

  it('F4: incongruent checkpoints are diagnosed and ignored; revision is required', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
    })
    const constraints = [
      record({
        id: 'pod-aim',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        pathEndFrame: 48,
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(10, 8, 0) },
        damping: { lambdaPerSecond: 2.5 },
      }),
    ]
    const emptySampler = () => EMPTY_BASE
    const early = resolveAt(document, constraints, 12, {
      routes: [route],
      sampleBasePoses: emptySampler,
      revision: 'rev-1',
    })
    const clean = resolveAt(document, constraints, 36, {
      routes: [route],
      sampleBasePoses: emptySampler,
      revision: 'rev-1',
    })
    const tampered = early.checkpoints.map((checkpoint) => ({
      ...checkpoint,
      timeSeconds: checkpoint.timeSeconds + 1 / 48,
    }))
    const incongruent = resolveAt(document, constraints, 36, {
      routes: [route],
      sampleBasePoses: emptySampler,
      revision: 'rev-1',
      checkpoints: tampered,
    })
    expect(incongruent.diagnostics.map((d) => d.code)).toContain('DAMPED_CHECKPOINT_INCONGRUENT')
    expect(
      quatDot(
        incongruent.poses.get('pod')?.rotation as Quaternion,
        clean.poses.get('pod')?.rotation as Quaternion,
      ),
    ).toBeGreaterThan(1 - 1e-12)
    expect(
      codeOf(() =>
        resolveAt(document, constraints, 36, {
          routes: [route],
          sampleBasePoses: emptySampler,
          checkpoints: early.checkpoints,
        }),
      ),
    ).toBe('CHECKPOINT_REVISION_REQUIRED')
  })

  it('F5: bake timingEndFrame is distinct from the bake range end (sub-range bake)', () => {
    const route = straightRouteX('route-x', 10)
    const document = createProject({
      groups: [node('pod', 'Pod')],
      parts: [],
    })
    const constraints = [
      record({
        id: 'pod-path',
        subjectId: 'pod',
        pathRouteId: 'route-x',
        pathStartFrame: 0,
        attitude: 'keep',
      }),
    ]
    const base = {
      document,
      constraints,
      routes: [route],
      sampleBasePoses: () => EMPTY_BASE,
      startFrame: 24,
      endFrame: 48,
      fps: 24,
    }
    const legacy = bakePathConstraintsToPoseKeys(base)
    const timed = bakePathConstraintsToPoseKeys({ ...base, timingEndFrame: 96 })
    const legacyEnd = legacy.keysBySubject.get('pod')?.at(-1)
    const timedEnd = timed.keysBySubject.get('pod')?.at(-1)
    expect(legacyEnd?.frame).toBe(48)
    expect(legacyEnd?.position.x).toBeCloseTo(10, 6)
    expect(timedEnd?.frame).toBe(48)
    expect(timedEnd?.position.x).toBeCloseTo(5, 6)
  })
})
