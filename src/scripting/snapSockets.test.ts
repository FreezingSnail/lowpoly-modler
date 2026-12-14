/**
 * snap-sockets / socket-fit (lowpoly-modler-2qk.1): read-only fit preview
 * and the revision-pinned snap command. Covers rotated parent frames,
 * optional roll and offset, missing spans, role mismatch, same-subtree
 * targets, keyed and sheared frames, locks, stale pins, undo and
 * unrelated-state preservation.
 */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  createPart,
  type AssetSocket,
  type GroupRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { createClip, setKey } from '../editor/animationEdits'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function eulerRotation(x: number, y: number, z: number) {
  const quaternion = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(x),
      THREE.MathUtils.degToRad(y),
      THREE.MathUtils.degToRad(z),
    ),
  )
  return {
    x: quaternion.x,
    y: quaternion.y,
    z: quaternion.z,
    w: quaternion.w,
  }
}

function socket(
  id: string,
  parentGroupId: string,
  role: AssetSocket['role'],
  options: { position?: Transform['position']; rotation?: Transform['rotation']; spanM?: number } = {},
): GroupRecord {
  const extras = {
    socket: {
      version: 1 as const,
      name: id,
      role,
      ...(options.spanM !== undefined ? { spanM: options.spanM } : {}),
    },
  }
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: transform({
      ...(options.position !== undefined ? { position: options.position } : {}),
      ...(options.rotation !== undefined ? { rotation: options.rotation } : {}),
    }),
    extras,
  })
}

/**
 * Port assembly: rotated root + rotated arm + mount socket.
 * Shuttle assembly: uniformly scaled root + rotated bay + hitch socket.
 */
function twoFrameDocument(): ProjectDocument {
  const hull = createPart({
    id: 'part-hull',
    name: 'Hull',
    parentGroupId: 'g-shuttle',
    transform: transform({ position: { x: 0.2, y: -0.4, z: 0.1 } }),
    mesh: createBoxMesh({ idPrefix: 'part-hull' }),
  })
  return createProject({
    id: 'project-sockets',
    name: 'Sockets',
    groups: [
      createGroup({
        id: 'g-port',
        name: 'Port',
        parentGroupId: null,
        transform: transform({
          position: { x: 5, y: 0, z: -2 },
          rotation: eulerRotation(0, 35, 0),
        }),
      }),
      createGroup({
        id: 'g-port-arm',
        name: 'Arm',
        parentGroupId: 'g-port',
        transform: transform({
          position: { x: 0.4, y: 1.2, z: 0.1 },
          rotation: eulerRotation(0, 0, 20),
        }),
      }),
      socket('s-port', 'g-port-arm', 'mount', {
        position: { x: 0, y: 0.5, z: 0 },
        rotation: eulerRotation(10, 130, -25),
      }),
      createGroup({
        id: 'g-shuttle',
        name: 'Shuttle',
        parentGroupId: null,
        transform: transform({
          position: { x: -3, y: 2, z: 4 },
          rotation: eulerRotation(15, -40, 5),
          scale: { x: 1.3, y: 1.3, z: 1.3 },
        }),
      }),
      createGroup({
        id: 'g-bay',
        name: 'Bay',
        parentGroupId: 'g-shuttle',
        transform: transform({
          position: { x: 0.2, y: -0.1, z: 0.3 },
          rotation: eulerRotation(-5, 20, 40),
        }),
      }),
      socket('s-shuttle', 'g-bay', 'hitch', {
        position: { x: 0, y: 0.2, z: 0 },
        rotation: eulerRotation(0, 90, 0),
      }),
    ],
    parts: [hull],
  })
}

function socketWorld(document: ProjectDocument, socketId: string) {
  const group = document.groups.find((candidate) => candidate.id === socketId)
  if (group === undefined) throw new Error(`missing socket ${socketId}`)
  const matrix = createNodeWorldMatrix(group, document)
  const elements = matrix.elements
  return {
    position: new THREE.Vector3(elements[12], elements[13], elements[14]),
    x: new THREE.Vector3(elements[0], elements[1], elements[2]).normalize(),
    y: new THREE.Vector3(elements[4], elements[5], elements[6]).normalize(),
    z: new THREE.Vector3(elements[8], elements[9], elements[10]).normalize(),
  }
}

function setup(
  document: ProjectDocument,
  viewState = createPartViewState(),
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => viewState,
  })
  return { session, api }
}

function previewQuery(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'socket-fit',
    movingRootId: 'g-shuttle',
    movingSocketId: 's-shuttle',
    targetSocketId: 's-port',
    ...overrides,
  }
}

function snapCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'snap-sockets',
    movingRootId: 'g-shuttle',
    movingSocketId: 's-shuttle',
    targetSocketId: 's-port',
    fitRevision: 0,
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function expectIssue(
  result: unknown,
  code: string,
  field: string,
) {
  const fit = result as { ok?: boolean; code?: string; field?: string }
  expect(fit.ok).toBe(false)
  expect(fit.code).toBe(code)
  expect(fit.field).toBe(field)
}

describe('socket-fit preview', () => {
  it('reports distance, angle and missing spans for rotated parent frames', () => {
    const { api } = setup(twoFrameDocument())
    const preview = api.inspectDetails(previewQuery())
    expect(preview).toMatchObject({
      kind: 'socket-fit',
      revision: 0,
      ok: true,
      movingRole: 'hitch',
      targetRole: 'mount',
    })
    if (preview.kind !== 'socket-fit' || !preview.ok) return
    expect(preview.distanceM).toBeGreaterThan(0)
    expect(preview.angleDegrees).toBeGreaterThan(0)
    expect(preview.angleDegrees).toBeLessThanOrEqual(180)
    expect(preview.span).toEqual({
      movingM: null,
      targetM: null,
      differenceM: null,
    })
    expect(preview.residual.distanceM).toBeLessThan(1e-6)
    expect(preview.residual.angleDegrees).toBeLessThan(1e-4)
    expect(preview.plan.scale).toEqual({ x: 1.3, y: 1.3, z: 1.3 })
  })

  it('reports authored spans and their difference when present', () => {
    const document = twoFrameDocument()
    return (() => {
      const withSpans = {
        ...document,
        groups: document.groups.map((group) =>
          group.id === 's-port' || group.id === 's-shuttle'
            ? {
                ...group,
                extras: {
                  socket: {
                    ...(group.extras?.socket as Record<string, unknown>),
                    spanM: group.id === 's-port' ? 1.2 : 1.5,
                  },
                },
              }
            : group,
        ),
      }
      const { api } = setup(withSpans)
      const preview = api.inspectDetails(previewQuery())
      if (preview.kind !== 'socket-fit' || !preview.ok) throw new Error('expected fit')
      expect(preview.span.movingM).toBe(1.5)
      expect(preview.span.targetM).toBe(1.2)
      expect(preview.span.differenceM ?? Number.NaN).toBeCloseTo(0.3, 9)
    })()
  })

  it('rejects a role mismatch', () => {
    const document = twoFrameDocument()
    const changed = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 's-port'
          ? {
              ...group,
              extras: {
                socket: { version: 1, name: 's-port', role: 'placement' },
              },
            }
          : group,
      ),
    }
    const { api } = setup(changed)
    expectIssue(
      api.inspectDetails(previewQuery()),
      'role-mismatch',
      'targetSocketId',
    )
  })

  it('rejects a target inside the moving subtree', () => {
    const document = twoFrameDocument()
    const changed = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 's-port'
          ? { ...group, parentGroupId: 'g-bay' }
          : group,
      ),
    }
    const { api } = setup(changed)
    expectIssue(
      api.inspectDetails(previewQuery({ targetSocketId: 's-port' })),
      'target-in-moving-subtree',
      'targetSocketId',
    )
  })

  it('rejects a moving socket outside the explicit moving root', () => {
    const document = twoFrameDocument()
    const { api } = setup(document)
    expectIssue(
      api.inspectDetails(
        previewQuery({ movingSocketId: 's-port', targetSocketId: 's-shuttle', movingRootId: 'g-shuttle' }),
      ),
      'moving-socket-outside-root',
      'movingSocketId',
    )
  })

  it('rejects keyed moving frames as animated-target', () => {
    const document = twoFrameDocument()
    const shuttle = document.groups.find((group) => group.id === 'g-shuttle')!
    const withClip = setKey(
      createClip(document, { id: 'clip-dock', name: 'Dock' }),
      'clip-dock',
      'g-shuttle',
      {
        frame: 0,
        position: shuttle.position,
        rotation: shuttle.rotation,
      },
    )
    const { api } = setup(withClip)
    expectIssue(
      api.inspectDetails(previewQuery()),
      'animated-target',
      'movingRootId',
    )
  })

  it('rejects a sheared socket frame as not representable', () => {
    const document = twoFrameDocument()
    const sheared = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'g-port'
          ? { ...group, scale: { x: 2, y: 1, z: 1 } }
          : group,
      ),
    }
    const { api } = setup(sheared)
    expectIssue(
      api.inspectDetails(previewQuery()),
      'transform-not-representable',
      'targetSocketId',
    )
  })

  it('reports a locked moving assembly', () => {
    const { api } = setup(
      twoFrameDocument(),
      createPartViewState({ lockedPartIds: ['part-hull'] }),
    )
    expectIssue(
      api.inspectDetails(previewQuery()),
      'part-locked',
      'movingRootId',
    )
  })
})

describe('snap-sockets command', () => {
  it('mates both rotated frames, preserves scale/hierarchy/target and undoes', () => {
    const start = twoFrameDocument()
    const targetBefore = start.groups.find((group) => group.id === 's-port')!
    const portBefore = start.groups.find((group) => group.id === 'g-port')!
    const { session, api } = setup(start)
    const preview = api.inspectDetails(previewQuery())
    if (preview.kind !== 'socket-fit' || !preview.ok) throw new Error('expected fit')

    const result = api.execute(batchOf([snapCommand()]))
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { groupIds: ['g-shuttle'], partIds: [], faceIds: [] },
    })

    const committed = session.document
    const moving = socketWorld(committed, 's-shuttle')
    const target = socketWorld(committed, 's-port')
    // Origin coincidence (no offset) and anti-parallel mating normal.
    expect(moving.position.distanceTo(target.position)).toBeLessThan(1e-6)
    expect(moving.y.dot(target.y)).toBeCloseTo(-1, 6)
    expect(moving.x.dot(target.x)).toBeCloseTo(1, 6)
    expect(moving.z.dot(target.z)).toBeCloseTo(-1, 6)

    const root = committed.groups.find((group) => group.id === 'g-shuttle')!
    expect(root.scale).toEqual({ x: 1.3, y: 1.3, z: 1.3 })
    expect(root.position.x).toBeCloseTo(preview.plan.position.x, 9)
    expect(root.rotation.w).toBeCloseTo(preview.plan.rotation.w, 9)

    // Hierarchy and unrelated records are untouched.
    const bay = committed.groups.find((group) => group.id === 'g-bay')!
    expect(bay.parentGroupId).toBe('g-shuttle')
    expect(
      committed.parts.find((part) => part.id === 'part-hull')!.parentGroupId,
    ).toBe('g-shuttle')
    expect(committed.groups.find((group) => group.id === 's-port')).toBe(
      targetBefore,
    )
    expect(committed.groups.find((group) => group.id === 'g-port')).toBe(
      portBefore,
    )

    expect(session.undo()).toBe(true)
    const restored = session.document.groups.find(
      (group) => group.id === 'g-shuttle',
    )!
    expect(restored.position).toEqual(
      start.groups.find((group) => group.id === 'g-shuttle')!.position,
    )
    expect(restored.rotation).toEqual(
      start.groups.find((group) => group.id === 'g-shuttle')!.rotation,
    )
  })

  it('applies roll about the mating normal and offset in target axes', () => {
    const { session, api } = setup(twoFrameDocument())
    const result = api.execute(
      batchOf([snapCommand({ rollDegrees: 90, offset: { x: 0, y: 0.05, z: 0 } })]),
    )
    expect(result.ok).toBe(true)
    const moving = socketWorld(session.document, 's-shuttle')
    const target = socketWorld(session.document, 's-port')
    // Offset clears 5 cm along the target mating axis (+Y).
    expect(
      moving.position.distanceTo(
        target.position.clone().addScaledVector(target.y, 0.05),
      ),
    ).toBeLessThan(1e-6)
    // Roll 90 turns the moving +X onto the target +Z.
    expect(moving.x.dot(target.z)).toBeCloseTo(1, 6)
    expect(moving.z.dot(target.x)).toBeCloseTo(1, 6)
    expect(moving.y.dot(target.y)).toBeCloseTo(-1, 6)
  })

  it('preserves unrelated authored keys and target placement', () => {
    const document = twoFrameDocument()
    const hull = document.parts.find((part) => part.id === 'part-hull')!
    const withClip = setKey(
      createClip(document, { id: 'clip-hull', name: 'Hull' }),
      'clip-hull',
      'part-hull',
      {
        frame: 0,
        position: hull.position,
        rotation: hull.rotation,
      },
    )
    const { session, api } = setup(withClip)
    const clipsBefore = session.document.clips
    expect(api.execute(batchOf([snapCommand()])).ok).toBe(true)
    expect(session.document.clips).toBe(clipsBefore)
  })

  it('rejects stale and ahead fit revisions', () => {
    const { session, api } = setup(twoFrameDocument())
    // Bump the revision so the preview pin 0 is stale.
    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-part',
            partId: 'part-hull',
            position: { x: 0.2, y: -0.3, z: 0.1 },
          },
        ],
      }).ok,
    ).toBe(true)
    const stale = api.execute(batchOf([snapCommand({ fitRevision: 0 })], session.revision))
    expect(stale).toMatchObject({ ok: false })
    if (!stale.ok) {
      expect(stale.issues[0]).toMatchObject({
        code: 'stale-preview',
        path: 'commands[0].fitRevision',
      })
    }
    const ahead = api.execute(
      batchOf([snapCommand({ fitRevision: session.revision + 1 })], session.revision),
    )
    expect(ahead).toMatchObject({ ok: false })
    if (!ahead.ok) {
      expect(ahead.issues[0]).toMatchObject({
        code: 'invalid-preview-revision',
        path: 'commands[0].fitRevision',
      })
    }
  })

  it('rejects locked moving assemblies', () => {
    const { api } = setup(
      twoFrameDocument(),
      createPartViewState({ lockedPartIds: ['part-hull'] }),
    )
    const result = api.execute(batchOf([snapCommand()]))
    expect(result).toMatchObject({ ok: false })
    if (!result.ok) {
      expect(result.issues[0]).toMatchObject({
        code: 'part-locked',
        path: 'commands[0].movingRootId',
      })
    }
  })
})

describe('snap-sockets DSL validation', () => {
  it('accepts the documented shape and optional fields', () => {
    expect(validateEditBatch(batchOf([snapCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([snapCommand({ rollDegrees: 45, offset: { x: 0, y: 0, z: 0.1 } })]),
      ),
    ).toEqual([])
  })

  it('requires fitRevision and finite roll/offset', () => {
    const missing = snapCommand()
    delete (missing as Record<string, unknown>).fitRevision
    expect(validateEditBatch(batchOf([missing]))).toEqual([
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].fitRevision',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([snapCommand({ rollDegrees: Number.POSITIVE_INFINITY })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-roll',
        path: 'commands[0].rollDegrees',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([snapCommand({ offset: { x: 0, y: 0 } })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-offset',
        path: 'commands[0].offset',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([snapCommand({ fitRevision: -1 })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-preview-revision',
        path: 'commands[0].fitRevision',
      }),
    ])
  })
})
