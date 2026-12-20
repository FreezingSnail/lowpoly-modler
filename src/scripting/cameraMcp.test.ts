/**
 * Revision-checked camera key, binding and scoped inspection operations
 * (lowpoly-modler-fl8.15). Exercises the real DSL validator, live editor API
 * planner/session, camera apply helpers, binding encoder/sampler and one-step
 * undo without mocks.
 */
import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip, CameraPoseKey } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import {
  EDIT_DSL_VERSION,
  validateEditBatch,
  validateInspectionQuery,
  type CameraEditReceipt,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const IDENTITY_Q = { x: 0, y: 0, z: 0, w: 1 }

function cameraKey(
  frame: number,
  overrides: Partial<CameraPoseKey> = {},
): CameraPoseKey {
  return {
    frame,
    eye: { x: frame, y: 2, z: 10 },
    rotation: IDENTITY_Q,
    focus: 10,
    fovDegrees: 45,
    ...overrides,
  }
}

function baseDocument(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'clip-walk',
    name: 'Walk',
    endFrame: 48,
    loop: false,
    tracks: [
      {
        nodeId: 'nereid',
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: IDENTITY_Q,
          },
          {
            frame: 48,
            position: { x: 6, y: 0, z: 0 },
            rotation: IDENTITY_Q,
          },
        ],
      },
    ],
  }
  return createProject({
    id: 'project-camera-mcp',
    name: 'Camera MCP',
    groups: [
      createGroup({ id: 'nereid', name: 'Nereid' }),
      createGroup({ id: 'dock', name: 'Dock' }),
    ],
    clips: [clip],
    cameras: [
      {
        id: 'garden-view',
        name: 'Garden View',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
      {
        id: 'ortho-cam',
        name: 'Ortho',
        position: { x: 0, y: 5, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'orthographic',
        orthoHeight: 6,
      },
      {
        id: 'locked-cam',
        name: 'Locked',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
        locked: true,
      },
    ],
  })
}

function setup(document: ProjectDocument = baseDocument()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { api, session }
}

function inspectCameraKeys(
  api: ReturnType<typeof createLiveEditorApi>,
  query: Record<string, unknown>,
) {
  return api.inspectDetails({ kind: 'camera-keys', ...query }) as unknown as {
    kind: string
    revision: number
    cameraId: string
    clipId: string | null
    coordinateSpace: 'world' | 'binding'
    binding: Record<string, unknown> | null
    keySelection: { cameraId: string; clipId: string | null; frames: number[] }
    items: Array<Record<string, unknown>>
    sampled: Record<string, unknown> | null
    nextCursor: { revision: number; offset: number } | null
  }
}

describe('camera MCP DSL shape validation (FL8.15)', () => {
  it('accepts typed camera key and binding shapes', () => {
    const batch = {
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'set-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          frame: 0,
          eye: { x: 0, y: 2, z: 10 },
          rotation: IDENTITY_Q,
          focus: 10,
          fovDegrees: 50,
        },
        {
          type: 'replace-camera-keys',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          coordinateSpace: 'binding',
          startFrame: 0,
          endFrame: 24,
          keys: [cameraKey(0), cameraKey(24)],
        },
        {
          type: 'move-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          fromFrame: 0,
          toFrame: 12,
        },
        {
          type: 'delete-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          frame: 12,
        },
        {
          type: 'bind-camera',
          cameraId: 'garden-view',
          attachmentNodeId: 'nereid',
          attachmentOffset: { x: 0, y: 1, z: 2 },
          attachmentSpace: 'local',
          aimNodeId: 'dock',
          aimOffset: { x: 0, y: 0, z: 0 },
          aimSpace: 'world',
          aimRollDegrees: 10,
          clipId: 'clip-walk',
          frame: 0,
        },
        {
          type: 'detach-camera',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          frame: 0,
        },
      ],
    }
    expect(validateEditBatch(batch)).toEqual([])
  })

  it('rejects invalid lenses, coordinate spaces and malformed key/binding shapes', () => {
    const validKey = {
      type: 'set-camera-key' as const,
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      frame: 0,
      eye: { x: 0, y: 2, z: 10 },
      rotation: IDENTITY_Q,
      focus: 10,
      fovDegrees: 50,
    }
    const codes = (command: Record<string, unknown>) =>
      validateEditBatch({
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: 0,
        commands: [command],
      }).map((issue) => issue.code)

    expect(codes({ ...validKey, fovDegrees: 200 })).toContain('invalid-lens')
    expect(codes({ ...validKey, orthoHeight: 5 })).toContain('invalid-lens')
    expect(codes({ ...validKey, coordinateSpace: 'camera' })).toContain(
      'invalid-coordinate-space',
    )
    expect(codes({ ...validKey, focus: 0 })).toContain('invalid-transform')
    expect(
      codes({
        type: 'replace-camera-keys',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        startFrame: 0,
        endFrame: 24,
        keys: [],
      }),
    ).toContain('invalid-transform')
    expect(
      codes({
        type: 'bind-camera',
        cameraId: 'garden-view',
        attachmentOffset: { x: 0, y: 0, z: 0 },
      }),
    ).toContain('missing-field')
    expect(
      codes({
        type: 'detach-camera',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        frame: -1,
      }),
    ).toContain('invalid-frame')

    expect(
      validateInspectionQuery({
        kind: 'camera-keys',
        cameraId: 'garden-view',
        frame: 0,
      }).map((issue) => issue.code),
    ).toContain('invalid-arguments')
    expect(
      validateInspectionQuery({ kind: 'camera-keys' }).map((issue) => issue.code),
    ).toContain('invalid-arguments')
    expect(
      validateInspectionQuery({
        kind: 'cameras',
        cameraId: 'garden-view',
      }),
    ).toEqual([])
  })
})

describe('camera key batch apply, preflight, inspection and undo (FL8.15)', () => {
  it('preflights and commits two keys atomically, then samples the pose and undoes', () => {
    const start = baseDocument()
    const { api, session } = setup(start)
    const commands = [
      {
        type: 'set-camera-key' as const,
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        frame: 0,
        eye: { x: 0, y: 2, z: 10 },
        rotation: IDENTITY_Q,
        focus: 10,
        fovDegrees: 50,
      },
      {
        type: 'set-camera-key' as const,
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        frame: 24,
        eye: { x: 6, y: 2, z: 10 },
        rotation: IDENTITY_Q,
        focus: 10,
        fovDegrees: 60,
      },
    ]

    const preflight = api.inspectDetails({
      kind: 'edit-batch-preflight',
      baseRevision: 0,
      commands,
    }) as unknown as {
      ok: boolean
      affected: { clipCount: number; cameraCount: number }
      cameraEdits?: CameraEditReceipt[]
    }
    expect(preflight.ok).toBe(true)
    expect(preflight.affected.clipCount).toBe(1)
    expect(preflight.affected.cameraCount).toBe(1)
    expect(preflight.cameraEdits).toEqual([
      {
        type: 'set-camera-key',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        keySelection: [0],
        coordinateSpace: 'world',
      },
      {
        type: 'set-camera-key',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        keySelection: [24],
        coordinateSpace: 'world',
      },
    ])
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const applied = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands,
    })
    expect(applied).toMatchObject({
      ok: true,
      revision: 1,
      affected: {
        cameraIds: ['garden-view'],
        clipIds: ['clip-walk'],
        cameraEdits: [
          {
            type: 'set-camera-key',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            keySelection: [0],
            coordinateSpace: 'world',
          },
          {
            type: 'set-camera-key',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            keySelection: [24],
            coordinateSpace: 'world',
          },
        ],
      },
    })
    if (!applied.ok) return
    // Model tracks and scene objects are untouched.
    expect(session.document.clips[0].tracks).toEqual(start.clips[0].tracks)
    expect(session.document.parts).toBe(start.parts)
    expect(session.document.groups).toBe(start.groups)

    const inspected = inspectCameraKeys(api, {
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      frame: 12,
    })
    expect(inspected.revision).toBe(1)
    expect(inspected.cameraId).toBe('garden-view')
    expect(inspected.clipId).toBe('clip-walk')
    expect(inspected.coordinateSpace).toBe('world')
    expect(inspected.binding).toBeNull()
    expect(inspected.keySelection).toEqual({
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      frames: [0, 24],
    })
    expect(inspected.items.map((row) => row.frame)).toEqual([0, 24])
    expect(inspected.items[0]).toMatchObject({
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      coordinateSpace: 'world',
      fovDegrees: 50,
    })
    expect(inspected.sampled).toMatchObject({
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      frame: 12,
      coordinateSpace: 'world',
      source: 'keys',
      eye: { x: 3, y: 2, z: 10 },
      focus: 10,
      fovDegrees: 55,
      projection: 'perspective',
    })

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.clips).toBe(start.clips)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
  })

  it('replaces an explicit key batch and pages camera-keys inspection with revision cursors', () => {
    const start = baseDocument()
    const clip = start.clips[0]
    const extended: ProjectDocument = {
      ...start,
      clips: [{ ...clip, endFrame: 120 }],
    }
    const { api, session } = setup(extended)
    const keys = Array.from({ length: 66 }, (_, frame) => ({
      frame,
      eye: { x: frame * 0.1, y: 2, z: 10 },
      rotation: IDENTITY_Q,
      focus: 10,
      fovDegrees: 50,
    }))
    const result = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'replace-camera-keys',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          startFrame: 0,
          endFrame: 65,
          keys,
        },
      ],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: {
        cameraIds: ['garden-view'],
        clipIds: ['clip-walk'],
        cameraEdits: [
          {
            type: 'replace-camera-keys',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            coordinateSpace: 'world',
            keySelection: keys.map((key) => key.frame),
          },
        ],
      },
    })
    expect(session.document.clips[0].tracks).toEqual(extended.clips[0].tracks)

    const first = inspectCameraKeys(api, {
      cameraId: 'garden-view',
      clipId: 'clip-walk',
    })
    expect(first.items).toHaveLength(64)
    expect(first.keySelection.frames).toHaveLength(64)
    expect(first.keySelection.frames[0]).toBe(0)
    expect(first.keySelection.frames[63]).toBe(63)
    expect(first.nextCursor).toEqual({ revision: 1, offset: 64 })

    const second = inspectCameraKeys(api, {
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      cursor: first.nextCursor,
    })
    expect(second.items.map((row) => row.frame)).toEqual([64, 65])
    expect(second.keySelection.frames).toEqual([64, 65])
    expect(second.nextCursor).toBeNull()

    expect(() =>
      api.inspectDetails({
        kind: 'camera-keys',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        cursor: { revision: 99, offset: 64 },
      }),
    ).toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(() =>
      api.inspectDetails({
        kind: 'camera-keys',
        cameraId: 'garden-view',
        clipId: 'clip-walk',
        cursor: { revision: 1, offset: 66 },
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid-arguments' }))
  })

  it('moves and deletes camera keys with replies naming camera, clip, selection and space', () => {
    const start = baseDocument()
    const withKeys: ProjectDocument = {
      ...start,
      clips: [
        {
          ...start.clips[0],
          cameraTracks: [
            {
              cameraId: 'garden-view',
              keys: [cameraKey(0), cameraKey(24, { eye: { x: 4, y: 2, z: 10 } })],
            },
          ],
        },
      ],
    }
    const { api } = setup(withKeys)
    const moved = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'move-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          fromFrame: 0,
          toFrame: 12,
        },
      ],
    })
    expect(moved).toMatchObject({
      ok: true,
      affected: {
        cameraEdits: [
          {
            type: 'move-camera-key',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            keySelection: [0, 12],
            coordinateSpace: 'world',
          },
        ],
      },
    })
    const deleted = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 1,
      commands: [
        {
          type: 'delete-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          frame: 24,
        },
      ],
    })
    expect(deleted).toMatchObject({
      ok: true,
      affected: {
        cameraEdits: [
          {
            type: 'delete-camera-key',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            keySelection: [24],
            coordinateSpace: 'world',
          },
        ],
      },
    })
  })

  it('rejects stale revisions, unknown ids, invalid lenses, locks, collisions and mixed batches unchanged', () => {
    const start = baseDocument()
    const { api, session } = setup(start)
    const keyCommand = (overrides: Record<string, unknown> = {}) => ({
      type: 'set-camera-key',
      cameraId: 'garden-view',
      clipId: 'clip-walk',
      frame: 0,
      eye: { x: 0, y: 2, z: 10 },
      rotation: IDENTITY_Q,
      focus: 10,
      fovDegrees: 50,
      ...overrides,
    })

    expect(
      api.execute({
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: 5,
        commands: [keyCommand()],
      }),
    ).toMatchObject({ ok: false, code: 'stale-revision', revision: 0 })
    expect(session.document).toBe(start)

    for (const [command, expectedCode] of [
      [keyCommand({ cameraId: 'missing-cam' }), 'unknown-camera'],
      [keyCommand({ clipId: 'missing-clip' }), 'unknown-clip'],
      [keyCommand({ orthoHeight: 6 }), 'invalid-lens'],
      [keyCommand({ cameraId: 'locked-cam' }), 'camera-locked'],
      [
        {
          type: 'bind-camera',
          cameraId: 'garden-view',
          attachmentNodeId: 'missing-node',
          attachmentOffset: { x: 0, y: 0, z: 0 },
        },
        'unknown-node',
      ],
      [
        {
          type: 'detach-camera',
          cameraId: 'locked-cam',
        },
        'camera-locked',
      ],
      [
        {
          type: 'save-camera',
          cameraId: 'garden-view',
          name: 'Duplicate',
          position: { x: 0, y: 1, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
        'duplicate-id',
      ],
      [
        {
          type: 'move-camera-key',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          fromFrame: 0,
          toFrame: 12,
        },
        'missing-key',
      ],
      [
        {
          type: 'replace-camera-keys',
          cameraId: 'garden-view',
          clipId: 'clip-walk',
          startFrame: 0,
          endFrame: 24,
          keys: [cameraKey(0), cameraKey(0)],
        },
        'key-collision',
      ],
    ] as const) {
      const result = api.execute({
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result, String(expectedCode)).toMatchObject({
        ok: false,
        code: 'invalid-batch',
        revision: 0,
        issues: [expect.objectContaining({ code: expectedCode })],
      })
      expect(session.document).toBe(start)
    }

    // Mixed batch: the valid save-camera and invalid key must roll back together.
    const mixed = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-new',
          name: 'New',
          position: { x: 0, y: 1, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
        keyCommand({ cameraId: 'locked-cam' }),
      ],
    })
    expect(mixed).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [expect.objectContaining({ code: 'camera-locked' })],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Move onto an occupied frame rejects key-collision.
    const withKeys: ProjectDocument = {
      ...start,
      clips: [
        {
          ...start.clips[0],
          cameraTracks: [
            { cameraId: 'garden-view', keys: [cameraKey(0), cameraKey(24)] },
          ],
        },
      ],
    }
    const { api: collideApi } = setup(withKeys)
    expect(
      collideApi.execute({
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: 0,
        commands: [
          {
            type: 'move-camera-key',
            cameraId: 'garden-view',
            clipId: 'clip-walk',
            fromFrame: 0,
            toFrame: 24,
          },
        ],
      }),
    ).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: 'key-collision' })],
    })
  })
})

describe('camera bindings and scoped inspection (FL8.15)', () => {
  it('creates a separate tracking camera, converts world keys into binding space, samples and detaches without jumps', () => {
    const start = baseDocument()
    const { api, session } = setup(start)
    const saved = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'tracking-cam',
          name: 'Tracking',
          position: { x: 0, y: 2, z: 12 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return

    const bind = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 1,
      commands: [
        {
          type: 'bind-camera',
          cameraId: 'tracking-cam',
          attachmentNodeId: 'nereid',
          attachmentOffset: { x: 0, y: 2, z: 12 },
          attachmentSpace: 'local',
          clipId: 'clip-walk',
          frame: 0,
        },
      ],
    })
    expect(bind).toMatchObject({
      ok: true,
      affected: {
        cameraIds: ['tracking-cam'],
        clipIds: ['clip-walk'],
        cameraEdits: [
          {
            type: 'bind-camera',
            cameraId: 'tracking-cam',
            clipId: 'clip-walk',
            keySelection: [],
            coordinateSpace: 'binding',
            attachmentSpace: 'local',
          },
        ],
      },
    })
    if (!bind.ok) return

    const worldKeys = [
      { frame: 0, eye: { x: 0, y: 2, z: 12 }, rotation: IDENTITY_Q, focus: 12, fovDegrees: 50 },
      { frame: 24, eye: { x: 3, y: 2, z: 12 }, rotation: IDENTITY_Q, focus: 12, fovDegrees: 50 },
    ]
    const keyed = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 2,
      commands: [
        {
          type: 'replace-camera-keys',
          cameraId: 'tracking-cam',
          clipId: 'clip-walk',
          startFrame: 0,
          endFrame: 24,
          keys: worldKeys,
        },
      ],
    })
    expect(keyed).toMatchObject({
      ok: true,
      affected: {
        cameraEdits: [
          expect.objectContaining({
            type: 'replace-camera-keys',
            cameraId: 'tracking-cam',
            clipId: 'clip-walk',
            coordinateSpace: 'world',
            keySelection: [0, 24],
          }),
        ],
      },
    })
    if (!keyed.ok) return
    // Stored keys carry the attachment-space offset (world eye minus posed node).
    const track = session.document.clips[0].cameraTracks![0]
    expect(track.keys[0].eye).toEqual({ x: 0, y: 2, z: 12 })
    expect(track.keys[1].eye.x).toBeCloseTo(0, 9)
    expect(track.keys[1].eye.y).toBeCloseTo(2, 9)

    const inspected = inspectCameraKeys(api, {
      cameraId: 'tracking-cam',
      clipId: 'clip-walk',
      frame: 24,
    })
    expect(inspected.coordinateSpace).toBe('binding')
    expect(inspected.binding).toMatchObject({
      attachment: {
        nodeId: 'nereid',
        space: 'local',
        offset: { x: 0, y: 2, z: 12 },
      },
    })
    expect(inspected.items.every((row) => row.coordinateSpace === 'binding')).toBe(true)
    expect(inspected.sampled).toMatchObject({
      cameraId: 'tracking-cam',
      clipId: 'clip-walk',
      frame: 24,
      coordinateSpace: 'world',
      source: 'keys',
      eye: { x: 3, y: 2, z: 12 },
    })

    // Detach at frame 24 preserves the sampled world pose and world keys.
    const beforeDetach = inspected.sampled!
    const detach = api.execute({
      dslVersion: EDIT_DSL_VERSION,
      baseRevision: 3,
      commands: [
        {
          type: 'detach-camera',
          cameraId: 'tracking-cam',
          clipId: 'clip-walk',
          frame: 24,
        },
      ],
    })
    expect(detach).toMatchObject({
      ok: true,
      affected: {
        cameraIds: ['tracking-cam'],
        clipIds: ['clip-walk'],
        cameraEdits: [
          {
            type: 'detach-camera',
            cameraId: 'tracking-cam',
            clipId: 'clip-walk',
            keySelection: [],
            coordinateSpace: 'world',
          },
        ],
      },
    })
    if (!detach.ok) return
    const detached = inspectCameraKeys(api, {
      cameraId: 'tracking-cam',
      clipId: 'clip-walk',
      frame: 24,
    })
    expect(detached.binding).toBeNull()
    expect(detached.coordinateSpace).toBe('world')
    expect(detached.sampled).toMatchObject({
      source: 'keys',
      coordinateSpace: 'world',
    })
    const sampled = detached.sampled as {
      eye: { x: number; y: number; z: number }
    }
    const expectedEye = beforeDetach.eye as { x: number; y: number; z: number }
    expect(sampled.eye.x).toBeCloseTo(expectedEye.x, 6)
    expect(sampled.eye.y).toBeCloseTo(expectedEye.y, 6)
    expect(sampled.eye.z).toBeCloseTo(expectedEye.z, 6)
    // Bind/detach only touch camera data; the model motion track is untouched.
    expect(session.document.clips[0].tracks).toEqual(start.clips[0].tracks)
    expect(session.document.groups).toBe(start.groups)
  })

  it('scopes cameras inspection by cameraId while preserving legacy rows', () => {
    const { api } = setup()
    const all = api.inspectDetails({ kind: 'cameras' }) as unknown as {
      items: Array<Record<string, unknown>>
    }
    expect(all.items.map((row) => row.id)).toEqual([
      'garden-view',
      'ortho-cam',
      'locked-cam',
    ])
    expect(Object.keys(all.items[0])).toEqual([
      'id',
      'name',
      'position',
      'target',
      'up',
      'projection',
      'fovDegrees',
      'orthoHeight',
      'isDefault',
      'isOutput',
      'locked',
      'shift',
      'near',
      'far',
    ])
    const scoped = api.inspectDetails({
      kind: 'cameras',
      cameraId: 'ortho-cam',
    }) as unknown as { items: Array<Record<string, unknown>> }
    expect(scoped.items.map((row) => row.id)).toEqual(['ortho-cam'])
    expect(() =>
      api.inspectDetails({ kind: 'cameras', cameraId: 'missing-cam' }),
    ).toThrowError(expect.objectContaining({ code: 'unknown-camera' }))

    const cameraOnly = inspectCameraKeys(api, { cameraId: 'garden-view' })
    expect(cameraOnly.clipId).toBeNull()
    expect(cameraOnly.items).toEqual([])
    expect(cameraOnly.sampled).toBeNull()
    expect(cameraOnly.nextCursor).toBeNull()
  })
})
