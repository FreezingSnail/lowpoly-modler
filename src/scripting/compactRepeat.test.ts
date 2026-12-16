import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'

interface BoxOptions {
  position?: Vec3
  parentGroupId?: string | null
  name?: string
  faceCount?: number
}

function boxPart(id: string, options: BoxOptions = {}): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const faceCount = options.faceCount ?? 6
  for (let index = 6; index < faceCount; index += 1) {
    const face: SolidFace = {
      id: `${id}-extra-face-${index}`,
      vertexIds: [
        mesh.vertices[0].id,
        mesh.vertices[1].id,
        mesh.vertices[2].id,
      ],
      baseColor: [9, 9, 9, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    mesh.faces.push(face)
  }
  return createPart({
    id,
    name: options.name ?? id,
    parentGroupId: options.parentGroupId ?? null,
    transform: {
      position: options.position ?? { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function group(
  id: string,
  name: string,
  parentGroupId: string | null = null,
  position: Vec3 = { x: 0, y: 0, z: 0 },
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: {
      position,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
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

type Api = ReturnType<typeof setup>['api']

/** Matches the batch compact `repeat` forwards: one command plus compact counts. */
function repeatBatch(baseRevision: number, command: Record<string, unknown>) {
  return {
    dslVersion: 1,
    baseRevision,
    includeCompactResult: true,
    commands: [command],
  }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findGroup(document: ProjectDocument, groupId: string): GroupRecord {
  const candidate = document.groups.find((entry) => entry.id === groupId)
  if (candidate === undefined) throw new Error(`missing group ${groupId}`)
  return candidate
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-9) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

function expectRejected(
  api: Api,
  session: EditorSession,
  doc: ProjectDocument,
  revision: number,
  value: unknown,
) {
  const result = api.execute(value)
  expect(result.ok).toBe(false)
  if (result.ok) return result
  expect(session.document).toBe(doc)
  expect(session.revision).toBe(revision)
  expect(session.canUndo).toBe(false)
  return result
}

describe('compact repeat native batches', () => {
  it('linear repeat compiles to a four-post row with stable ids, transforms, counts and one Undo', () => {
    const start = createProject({
      parts: [boxPart('post-1', { name: 'Post' })],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      repeatBatch(0, {
        type: 'linear-array',
        partId: 'post-1',
        offset: { x: 2, y: 0, z: 0 },
        count: 4,
        idPrefix: 'posts',
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['posts-1', 'posts-2', 'posts-3'])
    expect(result.compact?.added.partCount).toBe(3)
    expect([...(result.compact?.createdPartIds ?? [])].sort()).toEqual([
      'posts-1',
      'posts-2',
      'posts-3',
    ])
    expect(result.compact?.totals.partCount).toBe(4)
    expect(result.compact?.totals.faceCount).toBe(24)
    expect(result.compact?.truncated).toBe(false)
    expect(
      session.document.parts.map((part) => part.id).sort(),
    ).toEqual(['post-1', 'posts-1', 'posts-2', 'posts-3'])
    expectVecClose(findPart(session.document, 'post-1').position, {
      x: 0,
      y: 0,
      z: 0,
    })
    for (let step = 1; step <= 3; step += 1) {
      const copy = findPart(session.document, `posts-${step}`)
      expectVecClose(copy.position, { x: 2 * step, y: 0, z: 0 })
      expect(copy.name).toBe(`Post ${step}`)
      expect(copy.parentGroupId).toBeNull()
    }
    // The whole row is exactly one undo step.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(4)
  })

  it('radial repeat produces an evenly spaced seam-free ring with aligned rotations and one Undo', () => {
    const start = createProject({
      parts: [boxPart('panel-1', { position: { x: 2, y: 0, z: 0 }, name: 'Panel' })],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      repeatBatch(0, {
        type: 'radial-array',
        partId: 'panel-1',
        axis: 'y',
        pivot: { x: 0, y: 0, z: 0 },
        sweepDegrees: 360,
        count: 8,
        idPrefix: 'ring',
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual([
      'ring-1',
      'ring-2',
      'ring-3',
      'ring-4',
      'ring-5',
      'ring-6',
      'ring-7',
    ])
    expect(result.compact?.added.partCount).toBe(7)
    expect(result.compact?.createdPartIds).toHaveLength(7)
    expect(result.compact?.totals.partCount).toBe(8)
    expect(result.compact?.totals.faceCount).toBe(48)
    expect(session.document.parts).toHaveLength(8)

    const parts = session.document.parts
    const angles = parts.map((part) => {
      const angle = Math.atan2(-part.position.z, part.position.x)
      expectVecClose(part.position, {
        x: 2 * Math.cos(angle),
        y: 0,
        z: -2 * Math.sin(angle),
      })
      return (angle * 180) / Math.PI
    })
    const normalized = angles
      .map((angle) => (angle + 360) % 360)
      .sort((left, right) => left - right)
    expect(normalized).toHaveLength(8)
    for (let index = 0; index < normalized.length; index += 1) {
      const next = normalized[(index + 1) % normalized.length]
      const gap = (next - normalized[index] + 360) % 360
      expect(gap).toBeGreaterThan(0)
      expect(gap).toBeCloseTo(45, 6)
    }
    // The full circle divides by count: ring-7 stops one step before the seam.
    expectVecClose(findPart(session.document, 'ring-7').position, {
      x: 2 * Math.cos((315 * Math.PI) / 180),
      y: 0,
      z: -2 * Math.sin((315 * Math.PI) / 180),
    })
    expectVecClose(findPart(session.document, 'panel-1').position, {
      x: 2,
      y: 0,
      z: 0,
    })
    const rotation = findPart(session.document, 'ring-1').rotation
    expect(Math.abs(rotation.x)).toBeLessThan(1e-9)
    expect(Math.abs(rotation.z)).toBeLessThan(1e-9)
    expect(Math.abs(rotation.y - Math.sin(Math.PI / 8))).toBeLessThan(1e-9)
    expect(Math.abs(rotation.w - Math.cos(Math.PI / 8))).toBeLessThan(1e-9)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('radial group repeat copies the subtree once per step with remapped ids and one Undo', () => {
    const start = createProject({
      groups: [group('group-arm', 'Arm', null, { x: 2, y: 0, z: 0 })],
      parts: [
        boxPart('part-tip', {
          name: 'Tip',
          parentGroupId: 'group-arm',
        }),
      ],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      repeatBatch(0, {
        type: 'radial-group-array',
        groupId: 'group-arm',
        axis: 'y',
        pivot: { x: 0, y: 0, z: 0 },
        sweepDegrees: 360,
        count: 4,
        idPrefix: 'spokes',
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.groupIds).toEqual([
      'spokes-1-group-arm',
      'spokes-2-group-arm',
      'spokes-3-group-arm',
    ])
    expect(result.affected.partIds).toEqual([
      'spokes-1-part-tip',
      'spokes-2-part-tip',
      'spokes-3-part-tip',
    ])
    expect(result.compact?.added.groupCount).toBe(3)
    expect(result.compact?.added.partCount).toBe(3)
    expect([...(result.compact?.createdGroupIds ?? [])].sort()).toEqual([
      'spokes-1-group-arm',
      'spokes-2-group-arm',
      'spokes-3-group-arm',
    ])
    expect(result.compact?.totals.groupCount).toBe(4)
    expect(result.compact?.totals.partCount).toBe(4)
    expect(session.document.groups).toHaveLength(4)
    for (let step = 1; step <= 3; step += 1) {
      const angle = (step * 2 * Math.PI) / 4
      const copyGroup = findGroup(session.document, `spokes-${step}-group-arm`)
      expectVecClose(copyGroup.position, {
        x: 2 * Math.cos(angle),
        y: 0,
        z: -2 * Math.sin(angle),
      })
      expect(copyGroup.name).toBe(`Arm ${step}`)
      expect(copyGroup.parentGroupId).toBeNull()
      const copyPart = findPart(session.document, `spokes-${step}-part-tip`)
      expect(copyPart.parentGroupId).toBe(`spokes-${step}-group-arm`)
      expect(copyPart.name).toBe('Tip copy')
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('mirror repeat creates a symmetric group pair with reflected transforms and one Undo', () => {
    const start = createProject({
      groups: [group('group-wing', 'Wing')],
      parts: [
        boxPart('post-1', {
          name: 'Post',
          parentGroupId: 'group-wing',
          position: { x: 1.5, y: 0, z: 0 },
        }),
      ],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      repeatBatch(0, {
        type: 'mirror-group',
        groupId: 'group-wing',
        axis: 'x',
        idPrefix: 'mir',
        name: 'Right wing',
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.groupIds).toEqual(['mir-group-wing'])
    expect(result.affected.partIds).toEqual(['mir-post-1'])
    expect(result.compact?.added.groupCount).toBe(1)
    expect(result.compact?.added.partCount).toBe(1)
    expect(result.compact?.createdGroupIds).toEqual(['mir-group-wing'])
    expect(result.compact?.createdPartIds).toEqual(['mir-post-1'])
    expect(result.compact?.totals.groupCount).toBe(2)
    expect(result.compact?.totals.partCount).toBe(2)
    expect(session.document.groups.map((entry) => entry.id)).toEqual([
      'group-wing',
      'mir-group-wing',
    ])
    const mirroredRoot = findGroup(session.document, 'mir-group-wing')
    expect(mirroredRoot.name).toBe('Right wing')
    expect(mirroredRoot.parentGroupId).toBeNull()
    expectVecClose(mirroredRoot.position, { x: 0, y: 0, z: 0 })
    const sourcePart = findPart(session.document, 'post-1')
    const mirroredPart = findPart(session.document, 'mir-post-1')
    expect(sourcePart.position.x).toBeCloseTo(1.5, 9)
    expectVecClose(mirroredPart.position, { x: -1.5, y: 0, z: 0 })
    expect(mirroredPart.parentGroupId).toBe('mir-group-wing')
    expect(mirroredPart.name).toBe('Post mirror')
    // Mirrored vertices stay reflected in root-parent space with outward winding.
    const sourceVertices = sourcePart.mesh.vertices.map((vertex) => vertex.position)
    const mirroredVertices = mirroredPart.mesh.vertices.map((vertex) => vertex.position)
    expect(mirroredVertices).toHaveLength(sourceVertices.length)
    for (let index = 0; index < sourceVertices.length; index += 1) {
      expectVecClose(mirroredVertices[index], {
        x: -sourceVertices[index].x,
        y: sourceVertices[index].y,
        z: sourceVertices[index].z,
      })
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects invalid counts, locked sources, collisions and over-budget repeats without changing revision or scene', () => {
    for (const count of [0, 257]) {
      const start = createProject({ parts: [boxPart('post-1')] })
      const { session, api } = setup(start)
      const result = expectRejected(
        api,
        session,
        start,
        0,
        repeatBatch(0, {
          type: 'linear-array',
          partId: 'post-1',
          offset: { x: 2, y: 0, z: 0 },
          count,
          idPrefix: 'posts',
        }),
      )
      if (result.ok) continue
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-count',
          path: 'commands[0].count',
        }),
      )
    }

    const lockedStart = createProject({ parts: [boxPart('post-1')] })
    const locked = setup(lockedStart, ['post-1'])
    const lockedResult = expectRejected(
      locked.api,
      locked.session,
      lockedStart,
      0,
      repeatBatch(0, {
        type: 'linear-array',
        partId: 'post-1',
        offset: { x: 2, y: 0, z: 0 },
        count: 4,
        idPrefix: 'posts',
      }),
    )
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({
          code: 'part-locked',
          path: 'commands[0].partId',
        }),
      )
    }

    const collisionStart = createProject({
      parts: [boxPart('post-1'), boxPart('posts-1')],
    })
    const collision = setup(collisionStart)
    const collisionResult = expectRejected(
      collision.api,
      collision.session,
      collisionStart,
      0,
      repeatBatch(0, {
        type: 'linear-array',
        partId: 'post-1',
        offset: { x: 2, y: 0, z: 0 },
        count: 4,
        idPrefix: 'posts',
      }),
    )
    if (!collisionResult.ok) {
      expect(collisionResult.issues).toContainEqual(
        expect.objectContaining({
          code: 'duplicate-id',
          path: 'commands[0].idPrefix',
        }),
      )
    }

    const budgetStart = createProject({
      parts: [boxPart('post-1', { faceCount: 1025 })],
    })
    const budget = setup(budgetStart)
    const budgetResult = expectRejected(
      budget.api,
      budget.session,
      budgetStart,
      0,
      repeatBatch(0, {
        type: 'linear-array',
        partId: 'post-1',
        offset: { x: 2, y: 0, z: 0 },
        count: 5,
        idPrefix: 'posts',
      }),
    )
    if (!budgetResult.ok) {
      const issue = budgetResult.issues.find(
        (entry) => entry.code === 'expansion-budget-exceeded',
      )
      expect(issue).toBeDefined()
      expect(issue?.path).toBe('commands[0].count')
      expect(issue?.message).toContain('4100 faces')
      expect(issue?.message).toContain('4096')
    }
  })
})
