/**
 * Socket docking model (lowpoly-modler-2qk.2): selection resolution, picker
 * inventory, numeric draft parsing and the transient preview pose.
 */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type AssetSocket,
  type GroupRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { planSocketFit } from '../scene/socketFit'
import {
  applySocketFitPose,
  documentHasSockets,
  draftFromSocketDock,
  formatSocketDockSpan,
  optionsFromSocketDockDraft,
  resolveSocketDockSelection,
  socketDockInventory,
  socketDockOffset,
  socketDockTargetForRoot,
} from './socketDocking'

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
  return { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w }
}

function socket(
  id: string,
  parentGroupId: string | null,
  role: AssetSocket['role'],
  options: {
    position?: Transform['position']
    rotation?: Transform['rotation']
    spanM?: number
  } = {},
): GroupRecord {
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: transform({
      ...(options.position !== undefined
        ? { position: options.position }
        : {}),
      ...(options.rotation !== undefined
        ? { rotation: options.rotation }
        : {}),
    }),
    extras: {
      socket: {
        version: 1 as const,
        name: id,
        role,
        ...(options.spanM !== undefined ? { spanM: options.spanM } : {}),
      },
    },
  })
}

/**
 * Port assembly with a nested arm carrying `s-port`; shuttle assembly with a
 * nested bay carrying `s-shuttle`. A second independent socket gives the
 * target picker an outside choice beyond the moving subtree.
 */
function twoFrameDocument(): ProjectDocument {
  return createProject({
    id: 'project-socket-docking',
    name: 'Socket docking',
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
        spanM: 0.2,
      }),
      createGroup({
        id: 'g-shuttle',
        name: 'Shuttle',
        parentGroupId: null,
        transform: transform({
          position: { x: -3, y: 2, z: 4 },
          rotation: eulerRotation(15, -40, 5),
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
        spanM: 0.25,
      }),
      socket('s-spare', null, 'hitch', {
        position: { x: -1, y: 0, z: 0 },
        spanM: 0.1,
      }),
    ],
    parts: [
      createPart({
        id: 'part-hull',
        name: 'Hull',
        parentGroupId: 'g-shuttle',
        transform: transform({ position: { x: 0.2, y: -0.4, z: 0.1 } }),
        mesh: createBoxMesh({ idPrefix: 'part-hull' }),
      }),
    ],
  })
}

describe('socket dock inventory', () => {
  it('lists assemblies that carry sockets and every authored socket', () => {
    const inventory = socketDockInventory(
      twoFrameDocument(),
      createPartViewState(),
    )
    expect(inventory.roots.map((root) => root.id)).toEqual([
      'g-port',
      'g-port-arm',
      'g-shuttle',
      'g-bay',
    ])
    expect(inventory.sockets.map((socket) => socket.id)).toEqual([
      's-port',
      's-shuttle',
      's-spare',
    ])
    expect(inventory.roots[2].socketIds).toEqual(['s-shuttle'])
    expect(inventory.roots[2].partCount).toBe(1)
    expect(documentHasSockets(twoFrameDocument())).toBe(true)
    expect(documentHasSockets(createProject({ groups: [], parts: [] }))).toBe(
      false,
    )
  })

  it('reports hidden and locked parts that ride along without hiding sockets', () => {
    const document = twoFrameDocument()
    const inventory = socketDockInventory(
      document,
      createPartViewState({
        hiddenPartIds: ['part-hull'],
        lockedPartIds: ['part-hull'],
      }),
    )
    const shuttle = inventory.roots.find((root) => root.id === 'g-shuttle')
    expect(shuttle?.hiddenPartCount).toBe(1)
    expect(shuttle?.lockedPartCount).toBe(1)
    expect(shuttle?.socketIds).toEqual(['s-shuttle'])
  })

  it('never offers a socket that travels with the moving assembly', () => {
    const document = twoFrameDocument()
    const inventory = socketDockInventory(document, createPartViewState())
    const target = socketDockTargetForRoot(document, inventory, 'g-port')
    expect(target?.id).toBe('s-shuttle')
    const preferred = socketDockTargetForRoot(
      document,
      inventory,
      'g-port',
      's-port',
    )
    expect(preferred?.id).toBe('s-shuttle')
  })
})

describe('socket dock selection resolution', () => {
  it('seeds the moving assembly from a selected socket ancestor', () => {
    const document = twoFrameDocument()
    const resolution = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 's-shuttle' },
      createPartViewState(),
    )
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.options).toMatchObject({
      movingRootId: 'g-bay',
      movingSocketId: 's-shuttle',
      targetSocketId: 's-port',
      rollDegrees: 0,
      clearanceM: 0,
    })
    expect(resolution.note).toContain('Bay')
  })

  it('seeds the moving root from a selected assembly group', () => {
    const document = twoFrameDocument()
    const resolution = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 'g-port' },
      createPartViewState(),
    )
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.options.movingRootId).toBe('g-port')
    expect(resolution.options.movingSocketId).toBe('s-port')
    expect(resolution.options.targetSocketId).toBe('s-shuttle')
  })

  it('keeps the pickers usable but reports a stale part selection', () => {
    const document = twoFrameDocument()
    const resolution = resolveSocketDockSelection(
      document,
      { partId: 'part-hull', groupId: null },
      createPartViewState(),
    )
    expect(resolution.status).toBe('stale')
    if (resolution.status !== 'stale') return
    expect(resolution.message).toContain('Parts cannot carry sockets')
    expect(resolution.fallbackOptions?.movingRootId).toBe('g-port')
    expect(draftFromSocketDock(resolution).movingRootId).toBe('g-port')
  })

  it('reports a socket-free group and a vanished node as stale', () => {
    const document = createProject({
      ...twoFrameDocument(),
      groups: [
        ...twoFrameDocument().groups,
        createGroup({ id: 'g-empty', name: 'Empty', parentGroupId: null }),
      ],
    })
    const empty = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 'g-empty' },
      createPartViewState(),
    )
    expect(empty.status).toBe('stale')
    if (empty.status === 'stale') {
      expect(empty.message).toContain('has no sockets')
    }
    const vanished = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 'g-missing' },
      createPartViewState(),
    )
    expect(vanished.status).toBe('stale')
    if (vanished.status === 'stale') {
      expect(vanished.message).toContain('no longer exists')
    }
  })

  it('reports a root-level socket without an assembly as stale', () => {
    const document = twoFrameDocument()
    const resolution = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 's-spare' },
      createPartViewState(),
    )
    expect(resolution.status).toBe('stale')
    if (resolution.status === 'stale') {
      expect(resolution.message).toContain('no ancestor assembly')
    }
  })

  it('reports no target when every socket rides with the assembly', () => {
    const document = createProject({
      id: 'project-single',
      name: 'Single',
      groups: [
        createGroup({ id: 'g-only', name: 'Only', parentGroupId: null }),
        socket('s-only', 'g-only', 'mount', { position: { x: 0, y: 1, z: 0 } }),
      ],
      parts: [],
    })
    const resolution = resolveSocketDockSelection(
      document,
      { partId: null, groupId: 'g-only' },
      createPartViewState(),
    )
    expect(resolution.status).toBe('no-target')
  })

  it('reports no sockets for an empty project', () => {
    const resolution = resolveSocketDockSelection(
      createProject({ groups: [], parts: [] }),
      { partId: null, groupId: null },
      createPartViewState(),
    )
    expect(resolution.status).toBe('no-sockets')
  })
})

describe('socket dock draft parsing', () => {
  it('parses roll and clearance into finite options', () => {
    const parsed = optionsFromSocketDockDraft({
      movingRootId: 'g-shuttle',
      movingSocketId: 's-shuttle',
      targetSocketId: 's-port',
      rollDegrees: ' 45 ',
      clearance: '0.05',
    })
    expect(parsed).toEqual({
      ok: true,
      options: {
        movingRootId: 'g-shuttle',
        movingSocketId: 's-shuttle',
        targetSocketId: 's-port',
        rollDegrees: 45,
        clearanceM: 0.05,
      },
    })
    expect(socketDockOffset(0.05)).toEqual({ x: 0, y: 0.05, z: 0 })
  })

  it('refuses blank, non-finite and missing picks', () => {
    const base = {
      movingRootId: 'g-shuttle',
      movingSocketId: 's-shuttle',
      targetSocketId: 's-port',
      rollDegrees: '0',
      clearance: '0',
    }
    expect(optionsFromSocketDockDraft({ ...base, rollDegrees: '' })).toMatchObject(
      { ok: false, field: 'rollDegrees' },
    )
    expect(optionsFromSocketDockDraft({ ...base, clearance: 'NaN' })).toMatchObject(
      { ok: false, field: 'clearance' },
    )
    expect(optionsFromSocketDockDraft({ ...base, targetSocketId: '' })).toMatchObject(
      { ok: false, field: 'targetSocketId' },
    )
  })
})

describe('socket dock preview pose', () => {
  it('applies the solved pose to only the moving root', () => {
    const document = twoFrameDocument()
    const fit = planSocketFit(document, {
      movingRootId: 'g-shuttle',
      movingSocketId: 's-shuttle',
      targetSocketId: 's-port',
    })
    expect(fit.ok).toBe(true)
    if (!fit.ok) return
    const preview = applySocketFitPose(document, 'g-shuttle', fit.plan)
    const moved = preview.groups.find((group) => group.id === 'g-shuttle')
    const untouched = preview.groups.find((group) => group.id === 'g-bay')
    expect(moved?.position).toEqual(fit.plan.position)
    expect(moved?.rotation).toEqual(fit.plan.rotation)
    expect(moved?.scale).toEqual(
      document.groups.find((group) => group.id === 'g-shuttle')?.scale,
    )
    expect(untouched?.position).toEqual(
      document.groups.find((group) => group.id === 'g-bay')?.position,
    )
    expect(preview.parts[0]).toBe(document.parts[0])
  })

  it('mates the previewed socket to the target until Apply commits it', () => {
    const document = twoFrameDocument()
    const fit = planSocketFit(document, {
      movingRootId: 'g-shuttle',
      movingSocketId: 's-shuttle',
      targetSocketId: 's-port',
    })
    expect(fit.ok).toBe(true)
    if (!fit.ok) return
    const preview = applySocketFitPose(document, 'g-shuttle', fit.plan)
    const socketWorld = (source: ProjectDocument) => {
      const group = source.groups.find((candidate) => candidate.id === 's-shuttle')
      if (group === undefined) throw new Error('missing socket')
      const elements = createNodeWorldMatrix(group, source).elements
      return new THREE.Vector3(elements[12], elements[13], elements[14])
    }
    const target = (() => {
      const group = document.groups.find((candidate) => candidate.id === 's-port')
      if (group === undefined) throw new Error('missing target')
      const elements = createNodeWorldMatrix(group, document).elements
      return new THREE.Vector3(elements[12], elements[13], elements[14])
    })()
    expect(socketWorld(document).distanceTo(target)).toBeGreaterThan(1)
    expect(socketWorld(preview).distanceTo(target)).toBeCloseTo(
      fit.residual.distanceM,
      6,
    )
  })

  it('formats the authored span comparison without guessing', () => {
    expect(
      formatSocketDockSpan({
        movingM: 0.25,
        targetM: 0.2,
        differenceM: 0.05,
      }),
    ).toBe('Span 0.250 m → 0.200 m (+0.050 m)')
    expect(
      formatSocketDockSpan({ movingM: null, targetM: null, differenceM: null }),
    ).toBe('No authored spans')
  })
})
