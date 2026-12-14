/**
 * MCP planner coverage for `reparent-node` `preserveMotion`
 * (lowpoly-modler-aff.3): opt-in conversion, precise rejection codes, locked
 * and cyclic moves, one undo and all-or-nothing batch rollback.
 */

import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

function qY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function transform(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function motionDocument(): ProjectDocument {
  const oldParent = createGroup({
    id: 'group-old',
    name: 'Old',
    transform: transform({ position: { x: 1, y: 0, z: 0 } }),
  })
  const newParent = createGroup({
    id: 'group-new',
    name: 'New',
    transform: transform({
      position: { x: -1, y: 2, z: 0.5 },
      rotation: qY(75),
      scale: { x: 2, y: 2, z: 2 },
    }),
  })
  const root = createGroup({
    id: 'group-rotor',
    name: 'Rotor',
    parentGroupId: oldParent.id,
    transform: transform({
      position: { x: 0.4, y: 0.2, z: 0 },
      rotation: qY(-15),
      pivot: { x: 0.1, y: 0, z: 0 },
    }),
  })
  const blade = createPart({
    id: 'part-blade',
    name: 'Blade',
    parentGroupId: root.id,
    transform: transform({ position: { x: 0.5, y: 0, z: 0 } }),
  })
  const clip: AnimationClip = {
    id: 'clip-spin',
    name: 'Spin',
    endFrame: 24,
    loop: true,
    tracks: [
      {
        nodeId: root.id,
        keys: [
          {
            frame: 0,
            position: { x: 0.4, y: 0.2, z: 0 },
            rotation: qY(0),
          },
          {
            frame: 12,
            position: { x: 0.4, y: 1.2, z: 0 },
            rotation: qY(180),
            scale: { x: 1.5, y: 1.5, z: 1.5 },
          },
          {
            frame: 24,
            position: { x: 0.4, y: 0.2, z: 0 },
            rotation: qY(360),
          },
        ],
      },
      {
        nodeId: blade.id,
        keys: [
          {
            frame: 0,
            position: { x: 0.5, y: 0, z: 0 },
            rotation: qY(0),
          },
          {
            frame: 24,
            position: { x: 0.5, y: 0, z: 0 },
            rotation: qY(360),
          },
        ],
      },
    ],
  }
  return createProject({
    id: 'project-motion',
    name: 'Motion',
    groups: [oldParent, newParent, root],
    parts: [blade],
    clips: [clip],
  })
}

function batch(
  commands: unknown[],
  options: { baseRevision?: number; label?: string } = {},
) {
  return {
    dslVersion: 1,
    baseRevision: options.baseRevision ?? 0,
    ...(options.label === undefined ? {} : { label: options.label }),
    commands,
  }
}

describe('reparent-node preserveMotion planner', () => {
  it('is opt-in: the legacy call still rejects a keyed subtree', () => {
    const session = new EditorSession(motionDocument())
    const api = createLiveEditorApi({ session })
    const result = api.execute(
      batch([
        {
          type: 'reparent-node',
          nodeId: 'group-rotor',
          parentGroupId: 'group-new',
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'keyed-subtree',
        path: 'commands[0].nodeId',
      }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('converts the moved root and its keys as one undo step', () => {
    const start = motionDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute(
      batch(
        [
          {
            type: 'reparent-node',
            nodeId: 'group-rotor',
            parentGroupId: 'group-new',
            preserveMotion: true,
          },
        ],
        { label: 'move keyed rotor' },
      ),
    )

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        groupIds: ['group-rotor', 'group-old', 'group-new'],
      },
      label: 'move keyed rotor',
    })
    expect(session.document.groups).toContainEqual(
      expect.objectContaining({
        id: 'group-rotor',
        parentGroupId: 'group-new',
        pivot: { x: 0.1, y: 0, z: 0 },
      }),
    )
    expect(session.document.clips[0].id).toBe('clip-spin')
    expect(session.document.clips[0].tracks.map((track) => track.nodeId)).toEqual([
      'group-rotor',
      'part-blade',
    ])
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects malformed, animated-parent and unsupported conversions', () => {
    const malformed = validateEditBatch(
      batch([
        {
          type: 'reparent-node',
          nodeId: 'group-rotor',
          parentGroupId: 'group-new',
          preserveMotion: 'yes',
        },
      ]),
    )
    expect(malformed).toContainEqual(
      expect.objectContaining({
        code: 'invalid-preserve-motion',
        path: 'commands[0].preserveMotion',
        field: 'preserveMotion',
      }),
    )

    const animatedStart = motionDocument()
    const animated = {
      ...animatedStart,
      clips: [
        ...animatedStart.clips,
        {
          id: 'clip-parent',
          name: 'Parent',
          endFrame: 8,
          loop: false,
          tracks: [
            {
              nodeId: 'group-new',
              keys: [
                {
                  frame: 0,
                  position: { x: -1, y: 2, z: 0.5 },
                  rotation: qY(0),
                },
                {
                  frame: 8,
                  position: { x: -1, y: 3, z: 0.5 },
                  rotation: qY(0),
                },
              ],
            },
          ],
        },
      ],
    }
    const animatedSession = new EditorSession(animated)
    const animatedApi = createLiveEditorApi({ session: animatedSession })
    const animatedResult = animatedApi.execute(
      batch([
        {
          type: 'reparent-node',
          nodeId: 'group-rotor',
          parentGroupId: 'group-new',
          preserveMotion: true,
        },
      ]),
    )
    expect(animatedResult.ok ? [] : animatedResult.issues).toContainEqual(
      expect.objectContaining({
        code: 'animated-parent',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      }),
    )
    expect(animatedSession.revision).toBe(0)

    const stretchedStart = motionDocument()
    const stretched = {
      ...stretchedStart,
      groups: stretchedStart.groups.map((group) =>
        group.id === 'group-new'
          ? {
              ...group,
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 2, y: 1, z: 1 },
            }
          : group,
      ),
    }
    const stretchedSession = new EditorSession(stretched)
    const stretchedApi = createLiveEditorApi({ session: stretchedSession })
    const stretchedResult = stretchedApi.execute(
      batch([
        {
          type: 'reparent-node',
          nodeId: 'group-rotor',
          parentGroupId: 'group-new',
          preserveMotion: true,
        },
      ]),
    )
    expect(stretchedResult.ok ? [] : stretchedResult.issues).toContainEqual(
      expect.objectContaining({
        code: 'motion-conversion-unsupported',
        path: 'commands[0].parentGroupId',
        field: 'parentGroupId',
      }),
    )
    expect(stretchedSession.revision).toBe(0)
    expect(stretchedSession.canUndo).toBe(false)
  })

  it('rejects cycles, locked descendants and rolls the whole batch back', () => {
    const cycleStart = motionDocument()
    const cycleSession = new EditorSession(cycleStart)
    const cycleApi = createLiveEditorApi({ session: cycleSession })
    const cycle = cycleApi.execute(
      batch([
        {
          type: 'reparent-node',
          nodeId: 'group-old',
          parentGroupId: 'group-rotor',
          preserveMotion: true,
        },
      ]),
    )
    expect(cycle.ok ? [] : cycle.issues).toContainEqual(
      expect.objectContaining({ code: 'reparent-cycle' }),
    )
    expect(cycleSession.revision).toBe(0)

    const lockedStart = motionDocument()
    const lockedSession = new EditorSession(lockedStart)
    const lockedApi = createLiveEditorApi({
      session: lockedSession,
      getPartViewState: () =>
        createPartViewState({ lockedPartIds: ['part-blade'] }),
    })
    const locked = lockedApi.execute(
      batch([
        {
          type: 'create-group',
          groupId: 'group-extra',
          name: 'Extra',
        },
        {
          type: 'reparent-node',
          nodeId: 'group-rotor',
          parentGroupId: 'group-new',
          preserveMotion: true,
        },
      ]),
    )
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
      }),
    )
    // The earlier create-group in the same batch is rolled back with it.
    expect(lockedSession.document).toBe(lockedStart)
    expect(lockedSession.revision).toBe(0)
    expect(lockedSession.canUndo).toBe(false)
  })

  it('preserves shared-rig membership and rig ids across the move', () => {
    const start = motionDocument()
    const rotor = start.groups.find((group) => group.id === 'group-rotor')!
    const sharedRig = {
      exportNamespace: 'rotor',
      rootGroupId: rotor.id,
      controls: [
        {
          groupId: rotor.id,
          bindingName: 'rotor_root',
          parentGroupId: null,
          rest: {
            position: { ...rotor.position },
            rotation: { ...rotor.rotation },
            scale: { ...rotor.scale },
            pivot: { ...rotor.pivot },
          },
        },
      ],
    }
    const session = new EditorSession({ ...start, sharedRig })
    const api = createLiveEditorApi({ session })
    expect(
      api.execute(
        batch([
          {
            type: 'reparent-node',
            nodeId: 'group-rotor',
            parentGroupId: 'group-new',
            preserveMotion: true,
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(session.document.sharedRig).toBe(sharedRig)
    expect(session.document.sharedRig?.controls[0].groupId).toBe(rotor.id)
  })
})
