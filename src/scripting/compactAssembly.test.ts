import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createNodeLocalMatrix } from '../scene/sceneMath'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

type Axis = 'x' | 'y' | 'z'
type FitAxis = Axis | `-${Axis}`

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function quatY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function transform(overrides: Partial<{
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}> = {}) {
  return {
    position: overrides.position ?? { x: 0, y: 0, z: 0 },
    rotation: overrides.rotation ?? IDENTITY,
    scale: overrides.scale ?? { x: 1, y: 1, z: 1 },
    pivot: overrides.pivot ?? { x: 0, y: 0, z: 0 },
  }
}

function boxPart(
  id: string,
  options: {
    position?: Vec3
    rotation?: Quaternion
    scale?: Vec3
    parentGroupId?: string | null
    name?: string
  } = {},
): PartRecord {
  return createPart({
    id,
    name: options.name ?? id,
    parentGroupId: options.parentGroupId ?? null,
    transform: transform({
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
    }),
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function group(
  id: string,
  name: string,
  options: {
    parentGroupId?: string | null
    position?: Vec3
    rotation?: Quaternion
    scale?: Vec3
  } = {},
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId: options.parentGroupId ?? null,
    transform: transform({
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
    }),
  })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

/** Mirrors compact Rust `assemble` batches for the new modes. */
function attachBatch(
  baseRevision: number,
  nodeId: string,
  parentGroupId: string,
  options: { offset?: Vec3; preserveWorld?: boolean } = {},
) {
  const placementPreserving = options.offset === undefined && options.preserveWorld !== false
  if (placementPreserving) {
    return {
      dslVersion: 1,
      baseRevision,
      commands: [{ type: 'reparent-node', nodeId, parentGroupId }],
    }
  }
  return {
    dslVersion: 1,
    baseRevision,
    commands: [
      {
        type: 'attach-to-node',
        nodeId,
        parentGroupId,
        ...(options.offset === undefined ? {} : { offset: options.offset }),
        ...(options.preserveWorld === undefined
          ? {}
          : { preserveWorld: options.preserveWorld }),
      },
    ],
  }
}

function fitAxisVector(axis: FitAxis): Vec3 {
  const sign = axis.startsWith('-') ? -1 : 1
  const key = axis.replace('-', '') as Axis
  return { x: key === 'x' ? sign : 0, y: key === 'y' ? sign : 0, z: key === 'z' ? sign : 0 }
}

function fitBatch(
  baseRevision: number,
  partId: string,
  axis: FitAxis,
  from: Vec3,
  to: Vec3,
) {
  return {
    dslVersion: 1,
    baseRevision,
    commands: [{
      type: 'fit-between',
      nodeId: partId,
      axis: fitAxisVector(axis),
      from,
      to,
    }],
  }
}

function connectBatch(
  baseRevision: number,
  options: {
    partId: string
    primitive: 'box' | 'cylinder'
    from: Vec3
    to: Vec3
    size: number
    segments?: 8 | 16 | 32
    parentGroupId?: string
    name?: string
  },
) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [{
      type: 'connect-points',
      primitive: options.primitive,
      partId: options.partId,
      from: options.from,
      to: options.to,
      size: options.size,
      ...(options.segments === undefined ? {} : { segments: options.segments }),
      ...(options.parentGroupId === undefined
        ? {}
        : { parentGroupId: options.parentGroupId }),
      ...(options.name === undefined ? {} : { name: options.name }),
    }],
  }
}

function mirrorBatch(
  baseRevision: number,
  source: { partId?: string; groupId?: string },
  axis: Axis,
  idPrefix: string,
  name?: string,
) {
  const command =
    source.groupId !== undefined
      ? { type: 'mirror-group', groupId: source.groupId, axis, idPrefix }
      : {
          type: 'duplicate-part',
          partId: source.partId!,
          newPartId: `${idPrefix}-${source.partId!}`,
          mirrorAxis: axis,
        }
  if (name !== undefined && source.groupId !== undefined) {
    return { dslVersion: 1, baseRevision, includeCompactResult: true, commands: [{ ...command, name }] }
  }
  return { dslVersion: 1, baseRevision, includeCompactResult: true, commands: [command] }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findGroup(document: ProjectDocument, groupId: string): GroupRecord {
  const found = document.groups.find((candidate) => candidate.id === groupId)
  if (found === undefined) throw new Error(`missing group ${groupId}`)
  return found
}

function chainPoint(
  document: ProjectDocument,
  partId: string,
  local: Vec3,
  stopGroupId: string | null,
): Vec3 {
  const groupsById = new Map(document.groups.map((entry) => [entry.id, entry] as const))
  let point = new THREE.Vector3(local.x, local.y, local.z)
  let current: NodeRecord | undefined = findPart(document, partId)
  const seen = new Set<string>()
  while (current !== undefined && current.id !== stopGroupId && !seen.has(current.id)) {
    seen.add(current.id)
    point = point.applyMatrix4(createNodeLocalMatrix(current))
    current =
      current.parentGroupId === null ? undefined : groupsById.get(current.parentGroupId)
  }
  return { x: point.x, y: point.y, z: point.z }
}

function worldPoints(document: ProjectDocument, partId: string): Vec3[] {
  const part = findPart(document, partId)
  return part.mesh.vertices.map((vertex) =>
    chainPoint(document, partId, vertex.position, null),
  )
}

function signedVolume(document: ProjectDocument, partId: string): number {
  const part = findPart(document, partId)
  const points = new Map(
    part.mesh.vertices.map((vertex) => [
      vertex.id,
      chainPoint(document, partId, vertex.position, null),
    ] as const),
  )
  let volume = 0
  for (const face of part.mesh.faces) {
    const corners = face.vertexIds.map((id) => points.get(id)!)
    for (let index = 1; index < corners.length - 1; index += 1) {
      const a = new THREE.Vector3(corners[0].x, corners[0].y, corners[0].z)
      const b = new THREE.Vector3(corners[index].x, corners[index].y, corners[index].z)
      const c = new THREE.Vector3(corners[index + 1].x, corners[index + 1].y, corners[index + 1].z)
      volume += a.dot(new THREE.Vector3().crossVectors(b, c)) / 6
    }
  }
  return volume
}

function issuesOf(result: EditBatchResult) {
  return result.ok ? [] : result.issues
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-9) {
  expect(Math.abs(actual.x - expected.x), `x ${actual.x} vs ${expected.x}`).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y), `y ${actual.y} vs ${expected.y}`).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z), `z ${actual.z} vs ${expected.z}`).toBeLessThan(eps)
}

describe('compact assemble native batches', () => {
  it('attaches an existing part under a rotated group without a jump and undoes in one step', () => {
    const start = createProject({
      groups: [
        group('group-hull', 'Hull', {
          position: { x: 5, y: 1, z: -2 },
          rotation: quatY(70),
        }),
      ],
      parts: [
        boxPart('part-antenna', {
          name: 'Antenna',
          position: { x: -1.5, y: 2.25, z: 0.75 },
          rotation: quatY(-25),
        }),
      ],
    })
    const { session, api } = setup(start)
    const beforeBounds = computeWorldVertexBounds(start, ['part-antenna'])!
    const beforePoints = worldPoints(start, 'part-antenna')

    const batch = attachBatch(0, 'part-antenna', 'group-hull')
    expect(validateEditBatch(batch)).toEqual([])
    const result = api.execute(batch)
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: expect.objectContaining({ partIds: ['part-antenna'] }),
    })
    const attached = findPart(session.document, 'part-antenna')
    expect(attached.parentGroupId).toBe('group-hull')
    const afterBounds = computeWorldVertexBounds(session.document, ['part-antenna'])!
    expectVecClose(afterBounds.min, beforeBounds.min)
    expectVecClose(afterBounds.max, beforeBounds.max)
    expectVecClose(afterBounds.center, beforeBounds.center)
    const afterPoints = worldPoints(session.document, 'part-antenna')
    for (let index = 0; index < beforePoints.length; index += 1) {
      expectVecClose(afterPoints[index], beforePoints[index])
    }

    // A parent transform mutation now moves the attached child, while Undo
    // restores the whole attachment as one step.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
  })

  it('attaches at an explicit parent-local offset through native attach-to-node and rejects shear atomically', () => {
    const start = createProject({
      groups: [
        group('group-hull', 'Hull', {
          position: { x: 5, y: 0, z: 0 },
          rotation: quatY(90),
          scale: { x: 2, y: 1, z: 1 },
        }),
        group('group-shear', 'Shear', {
          rotation: quatY(45),
          scale: { x: 2, y: 1, z: 1 },
        }),
      ],
      parts: [boxPart('part-antenna', { position: { x: 0, y: 1, z: 0 } })],
    })
    const { session, api } = setup(start)
    const batch = attachBatch(0, 'part-antenna', 'group-hull', {
      offset: { x: 1, y: 0.5, z: 0 },
    })
    expect(validateEditBatch(batch)).toEqual([])
    expect(api.execute(batch)).toMatchObject({ ok: true, revision: 1 })
    const attached = findPart(session.document, 'part-antenna')
    expect(attached.parentGroupId).toBe('group-hull')
    expectVecClose(attached.position, { x: 1, y: 0.5, z: 0 })
    // World orientation is preserved (identity basis) across the rotated,
    // non-uniformly scaled parent.
    const world = chainPoint(session.document, 'part-antenna', { x: 0, y: 0, z: 0 }, null)
    const parent = findGroup(session.document, 'group-hull')
    const expectedPivot = new THREE.Vector3(1, 0.5, 0).applyMatrix4(
      createNodeLocalMatrix(parent),
    )
    expectVecClose(world, { x: expectedPivot.x, y: expectedPivot.y, z: expectedPivot.z })

    const beforeReject = session.document
    const shear = api.execute(
      attachBatch(1, 'part-antenna', 'group-shear', { offset: { x: 0, y: 0, z: 0 } }),
    )
    expect(shear.ok).toBe(false)
    expect(issuesOf(shear)).toContainEqual(
      expect.objectContaining({ code: 'reparent-shear' }),
    )
    expect(session.document).toBe(beforeReject)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('fits a centered beam between two world endpoints within tolerance', () => {
    const start = createProject({
      parts: [boxPart('beam-1', { name: 'Beam' })],
    })
    const { session, api } = setup(start)
    const from = { x: -2, y: 1, z: 0.5 }
    const to = { x: 4, y: 1, z: 0.5 }
    const batch = fitBatch(0, 'beam-1', 'x', from, to)
    expect(validateEditBatch(batch)).toEqual([])
    expect(api.execute(batch)).toMatchObject({
      ok: true,
      revision: 1,
      affected: expect.objectContaining({ partIds: ['beam-1'] }),
    })
    const points = worldPoints(session.document, 'beam-1')
    const xs = points.map((point) => point.x)
    expect(Math.min(...xs)).toBeCloseTo(from.x, 9)
    expect(Math.max(...xs)).toBeCloseTo(to.x, 9)
    const beam = findPart(session.document, 'beam-1')
    expectVecClose(beam.position, { x: 1, y: 1, z: 0.5 })
    expect(beam.scale.x).toBeCloseTo(6, 9)
    expect(beam.scale.y).toBeCloseTo(1, 9)
    expect(beam.scale.z).toBeCloseTo(1, 9)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Diagonal span along the part-local -z axis meets both endpoints too.
    const diagonal = setup(start)
    const diagonalFrom = { x: 0, y: 0, z: 5 }
    const diagonalTo = { x: 0, y: 0, z: -5 }
    expect(
      diagonal.api.execute(fitBatch(0, 'beam-1', '-z', diagonalFrom, diagonalTo)),
    ).toMatchObject({ ok: true, revision: 1 })
    const direction = new THREE.Vector3(
      diagonalTo.x - diagonalFrom.x,
      diagonalTo.y - diagonalFrom.y,
      diagonalTo.z - diagonalFrom.z,
    ).normalize()
    const projections = worldPoints(diagonal.session.document, 'beam-1').map((point) =>
      new THREE.Vector3(point.x, point.y, point.z).dot(direction),
    )
    const fromProjection = new THREE.Vector3(
      diagonalFrom.x,
      diagonalFrom.y,
      diagonalFrom.z,
    ).dot(direction)
    const toProjection = new THREE.Vector3(
      diagonalTo.x,
      diagonalTo.y,
      diagonalTo.z,
    ).dot(direction)
    expect(Math.min(...projections)).toBeCloseTo(Math.min(fromProjection, toProjection), 9)
    expect(Math.max(...projections)).toBeCloseTo(Math.max(fromProjection, toProjection), 9)
  })

  it('creates a strut with connect-points reaching both world endpoints and one Undo step', () => {
    const start = createProject({
      groups: [
        group('group-frame', 'Frame', {
          position: { x: 5, y: 0, z: 0 },
          rotation: quatY(15),
          scale: { x: 2, y: 2, z: 2 },
        }),
      ],
    })
    const { session, api } = setup(start)
    const from = { x: 0, y: 0, z: 0 }
    const to = { x: 3, y: 4, z: 0 }
    const batch = connectBatch(0, {
      partId: 'strut-1',
      primitive: 'cylinder',
      from,
      to,
      size: 0.5,
      segments: 16,
    })
    expect(validateEditBatch(batch)).toEqual([])
    const result = api.execute(batch)
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.compact?.createdPartIds).toContain('strut-1')
    expect(result.compact?.added.partCount).toBe(1)
    expect(result.compact?.totals.partCount).toBe(1)

    const strut = findPart(session.document, 'strut-1')
    expectVecClose(strut.position, { x: 1.5, y: 2, z: 0 })
    expect(strut.scale.x).toBeCloseTo(0.5, 9)
    expect(strut.scale.y).toBeCloseTo(5, 9)
    expect(strut.scale.z).toBeCloseTo(0.5, 9)
    const maxRadial = Math.max(
      ...strut.mesh.vertices.map((vertex) => Math.hypot(vertex.position.x, vertex.position.z)),
    )
    expect(maxRadial * strut.scale.x).toBeCloseTo(0.25, 9)
    expectVecClose(
      chainPoint(session.document, 'strut-1', { x: 0, y: 0.5, z: 0 }, null),
      to,
    )
    expectVecClose(
      chainPoint(session.document, 'strut-1', { x: 0, y: -0.5, z: 0 }, null),
      from,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // World endpoints under a rotated uniform-scale parent convert to local
    // pose and still meet both ends.
    const parented = setup(start)
    const parentFrom = { x: 5, y: 1, z: 0 }
    const parentTo = { x: 8, y: 5, z: 2 }
    const parentedBatch = connectBatch(0, {
      partId: 'strut-2',
      primitive: 'box',
      from: parentFrom,
      to: parentTo,
      size: 1,
      parentGroupId: 'group-frame',
      name: 'Brace',
    })
    expect(validateEditBatch(parentedBatch)).toEqual([])
    expect(parented.api.execute(parentedBatch)).toMatchObject({ ok: true, revision: 1 })
    const parentedStrut = findPart(parented.session.document, 'strut-2')
    expect(parentedStrut.parentGroupId).toBe('group-frame')
    expect(parentedStrut.name).toBe('Brace')
    expectVecClose(
      chainPoint(parented.session.document, 'strut-2', { x: 0, y: 0.5, z: 0 }, null),
      parentTo,
      1e-6,
    )
    expectVecClose(
      chainPoint(parented.session.document, 'strut-2', { x: 0, y: -0.5, z: 0 }, null),
      parentFrom,
      1e-6,
    )
  })

  it('mirrors a grouped side assembly with reflected geometry and correct winding', () => {
    const start = createProject({
      groups: [
        group('group-wing', 'Wing', { position: { x: 2, y: 0, z: 0 } }),
      ],
      parts: [
        boxPart('part-panel', {
          parentGroupId: 'group-wing',
          position: { x: 1, y: 0.5, z: -0.25 },
          rotation: quatY(20),
        }),
      ],
    })
    const { session, api } = setup(start)
    const sourceVolume = signedVolume(start, 'part-panel')
    const sourceBounds = computeWorldVertexBounds(start, ['part-panel'])!

    const batch = mirrorBatch(0, { groupId: 'group-wing' }, 'x', 'mir', 'Right wing')
    expect(validateEditBatch(batch)).toEqual([])
    const result = api.execute(batch)
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.compact?.createdGroupIds).toContain('mir-group-wing')
    expect(result.compact?.createdPartIds).toContain('mir-part-panel')
    expect(findGroup(session.document, 'mir-group-wing').name).toBe('Right wing')

    const mirrored = findPart(session.document, 'mir-part-panel')
    expect(mirrored.parentGroupId).toBe('mir-group-wing')
    const mirroredPoints = worldPoints(session.document, 'mir-part-panel')
    const sourcePoints = worldPoints(session.document, 'part-panel')
    expect(mirroredPoints).toHaveLength(sourcePoints.length)
    for (let index = 0; index < sourcePoints.length; index += 1) {
      const expected = {
        x: -sourcePoints[index].x,
        y: sourcePoints[index].y,
        z: sourcePoints[index].z,
      }
      expectVecClose(mirroredPoints[index], expected)
    }
    const mirroredBounds = computeWorldVertexBounds(session.document, ['mir-part-panel'])!
    expect(mirroredBounds.min.x).toBeCloseTo(-sourceBounds.max.x, 9)
    expect(mirroredBounds.max.x).toBeCloseTo(-sourceBounds.min.x, 9)
    expect(mirroredBounds.min.y).toBeCloseTo(sourceBounds.min.y, 9)
    expect(mirroredBounds.max.z).toBeCloseTo(sourceBounds.max.z, 9)

    // Reversed face loops preserve outward winding: signed volume stays
    // positive and matches the source magnitude.
    const mirroredVolume = signedVolume(session.document, 'mir-part-panel')
    expect(sourceVolume).toBeGreaterThan(0)
    expect(mirroredVolume).toBeGreaterThan(0)
    expect(mirroredVolume).toBeCloseTo(sourceVolume, 6)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('mirrors a single part through duplicate-part mirrorAxis with independent ids', () => {
    const start = createProject({
      parts: [
        boxPart('post-1', {
          position: { x: 1.5, y: 0.5, z: -0.25 },
          rotation: quatY(30),
        }),
      ],
    })
    const { session, api } = setup(start)
    const batch = mirrorBatch(0, { partId: 'post-1' }, 'x', 'mir')
    expect(validateEditBatch(batch)).toEqual([])
    const result = api.execute(batch)
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.compact?.createdPartIds).toEqual(['mir-post-1'])
    const sourcePoints = worldPoints(start, 'post-1')
    const mirroredPoints = worldPoints(session.document, 'mir-post-1')
    for (let index = 0; index < sourcePoints.length; index += 1) {
      expectVecClose(mirroredPoints[index], {
        x: -sourcePoints[index].x,
        y: sourcePoints[index].y,
        z: sourcePoints[index].z,
      })
    }
    expect(signedVolume(session.document, 'mir-post-1')).toBeGreaterThan(0)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects cycles, degenerate spans and unsupported transforms atomically', () => {
    const start = createProject({
      groups: [
        group('group-parent', 'Parent'),
        group('group-child', 'Child', { parentGroupId: 'group-parent' }),
        group('group-shear', 'Shear', {
          rotation: quatY(45),
          scale: { x: 2, y: 1, z: 1 },
        }),
      ],
      parts: [boxPart('beam-1', { name: 'Beam' })],
    })
    const { session, api } = setup(start)

    const cycle = api.execute(attachBatch(0, 'group-parent', 'group-child'))
    expect(cycle.ok).toBe(false)
    expect(issuesOf(cycle)).toContainEqual(
      expect.objectContaining({ code: 'reparent-cycle', field: 'parentGroupId' }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const degenerateFit = fitBatch(
      0,
      'beam-1',
      'x',
      { x: 1, y: 2, z: 3 },
      { x: 1, y: 2, z: 3 },
    )
    expect(validateEditBatch(degenerateFit)).toContainEqual(
      expect.objectContaining({ code: 'invalid-target', field: 'to' }),
    )
    const fitResult = api.execute(degenerateFit)
    expect(fitResult.ok).toBe(false)
    expect(session.document).toBe(start)

    const degenerateConnect = connectBatch(0, {
      partId: 'strut-zero',
      primitive: 'box',
      from: { x: 0, y: 0, z: 0 },
      to: { x: 0, y: 0, z: 0 },
      size: 0.2,
    })
    const connectResult = api.execute(degenerateConnect)
    expect(connectResult.ok).toBe(false)
    expect(issuesOf(connectResult)).toContainEqual(
      expect.objectContaining({ code: 'zero-extent', field: 'to' }),
    )
    expect(session.document).toBe(start)

    const nonCanonical = fitBatch(
      0,
      'beam-1',
      'x',
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    )
    ;(nonCanonical.commands[0] as Record<string, unknown>).axis = { x: 1, y: 1, z: 0 }
    expect(validateEditBatch(nonCanonical)).toContainEqual(
      expect.objectContaining({ code: 'invalid-axis', field: 'axis' }),
    )
    expect(api.execute(nonCanonical).ok).toBe(false)
    expect(session.document).toBe(start)

    const sheared = api.execute(
      connectBatch(0, {
        partId: 'strut-shear',
        primitive: 'box',
        from: { x: 0, y: 0, z: 0 },
        to: { x: 0, y: 2, z: 0 },
        size: 0.2,
        parentGroupId: 'group-shear',
      }),
    )
    expect(sheared.ok).toBe(false)
    expect(issuesOf(sheared)).toContainEqual(
      expect.objectContaining({ code: 'parent-shear', field: 'parentGroupId' }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'strut-shear')).toBe(false)
  })
})
