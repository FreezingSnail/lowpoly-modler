/**
 * delete-group (lowpoly-modler-aff.1): empty-only group removal.
 *
 * Covers the empty socket (with `extras.socket` and metadata), a plain
 * empty group after metadata is cleared, hierarchy and guide disappearance,
 * undo/redo, archive reopen, and the protected-reference / whole-batch
 * refusals. The demo keeps the painted dock (mapped `part-wall`) intact.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { createSampleDocument, createSampleTexture } from '../editor/document.fixtures'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createSocketGuides } from '../viewport/sceneObjects'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

beforeAll(() => {
  // Socket name labels use a 2D canvas; the guide structure under test only
  // needs a canvas-shaped object, never real pixels.
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: '',
        font: '',
        fillRect: () => {},
        fillText: () => {},
      }),
    }),
  })
})
afterAll(() => {
  vi.unstubAllGlobals()
})

function xform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

const SOCKET_ID = 'g-dock-approach'
const PLAIN_ID = 'g-empty-label'

function socketGroup(id = SOCKET_ID, name = 'Dock 01 Approach Socket') {
  return createGroup({
    id,
    name,
    parentGroupId: 'group-building',
    transform: xform({ position: { x: 0, y: 0.5, z: 1.2 } }),
    extras: {
      socket: { version: 1, name, role: 'mount', spanM: 0.5 },
    },
  })
}

function fixture(): ProjectDocument {
  const base = createSampleDocument()
  return createProject({
    ...base,
    groups: [...base.groups, socketGroup()],
  })
}

function setup(document: ProjectDocument = fixture(), lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const deleteGroup = (groupId: string) => ({ type: 'delete-group', groupId })

function socketGuideIds(document: ProjectDocument): string[] {
  const guides = createSocketGuides(document)
  return guides.children.map(
    (child) => child.userData.socketGroupId as string,
  )
}

describe('delete-group empty-only success', () => {
  it('deletes an empty socket with metadata and keeps the painted dock intact', () => {
    const { session, api } = setup()
    const beforePixels = new Uint8Array(
      session.committedDocument.textures[0].pixels,
    )

    const result = api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.groupIds).toContain(SOCKET_ID)
      expect(result.revision).toBe(1)
    }

    const after = session.committedDocument
    expect(after.groups.some((group) => group.id === SOCKET_ID)).toBe(false)
    // Hierarchy and editor-only guide disappear together.
    expect(socketGuideIds(after)).toEqual([])
    // The painted dock keeps every part, face, texture record and pixel.
    expect(after.parts.map((part) => part.id)).toEqual([
      'part-wall',
      'part-sign',
    ])
    expect(
      after.parts.find((part) => part.id === 'part-wall')!.mesh.faces[0]
        .textureId,
    ).toBe('texture-sign')
    expect(after.textures[0].pixels).toEqual(beforePixels)
  })

  it('deletes a plain empty group after the socket metadata was cleared', () => {
    const { session, api } = setup()
    expect(
      api.execute(
        batch(0, [
          { type: 'set-metadata', nodeId: SOCKET_ID, extras: null },
          deleteGroup(SOCKET_ID),
        ]),
      ).ok,
    ).toBe(true)
    expect(
      session.committedDocument.groups.some((group) => group.id === SOCKET_ID),
    ).toBe(false)

    const plain = setup(
      {
        ...session.committedDocument,
        groups: [
          ...session.committedDocument.groups,
          createGroup({
            id: PLAIN_ID,
            name: 'Empty Label',
            parentGroupId: 'group-building',
          }),
        ],
      },
    )
    expect(
      plain.api.execute(batch(0, [deleteGroup(PLAIN_ID)])).ok,
    ).toBe(true)
    expect(
      plain.session.committedDocument.groups.some(
        (group) => group.id === PLAIN_ID,
      ),
    ).toBe(false)
  })

  it('undo restores the group and its guide; redo removes it again', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [deleteGroup(SOCKET_ID)])).ok).toBe(true)
    expect(socketGuideIds(session.committedDocument)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.committedDocument.groups.some((g) => g.id === SOCKET_ID)).toBe(
      true,
    )
    expect(socketGuideIds(session.committedDocument)).toEqual([SOCKET_ID])

    expect(session.redo()).toBe(true)
    expect(session.committedDocument.groups.some((g) => g.id === SOCKET_ID)).toBe(
      false,
    )
  })

  it('survives archive reopen with the dock paint unchanged', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [deleteGroup(SOCKET_ID)])).ok).toBe(true)
    const reopened = decodeProjectArchive(
      encodeProjectArchive(session.committedDocument),
    )
    expect(reopened.groups.some((group) => group.id === SOCKET_ID)).toBe(false)
    expect(socketGuideIds(reopened)).toEqual([])
    const wall = reopened.parts.find((part) => part.id === 'part-wall')!
    expect(wall.mesh.faces[0].textureId).toBe('texture-sign')
    expect(reopened.textures[0].pixels).toEqual(createSampleTexture().pixels)
  })
})

describe('delete-group refusals preserve the whole batch', () => {
  it('rejects missing ids and part ids as unknown-group without changes', () => {
    const { session, api } = setup()
    const missing = api.execute(batch(0, [deleteGroup('g-missing')]))
    expect(missing.ok).toBe(false)
    expect(JSON.stringify(missing)).toContain('unknown-group')
    expect(session.revision).toBe(0)

    const part = api.execute(batch(0, [deleteGroup('part-wall')]))
    expect(part.ok).toBe(false)
    expect(JSON.stringify(part)).toContain('is a part, not a group')
    expect(session.revision).toBe(0)
  })

  it('rejects a nonempty group and keeps the following command from applying', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [deleteGroup('group-building'), deleteGroup(SOCKET_ID)]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('group-not-empty')
    expect(session.revision).toBe(0)
    expect(session.committedDocument.groups.some((g) => g.id === SOCKET_ID)).toBe(
      true,
    )
  })

  it('rejects keyed groups', () => {
    const base = fixture()
    const keyed = createProject({
      ...base,
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: SOCKET_ID,
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0.5, z: 1.2 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    })
    const { session, api } = setup(keyed)
    const result = api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('keyed-target')
    expect(session.revision).toBe(0)
  })

  it('rejects Shared Rig members', () => {
    const base = fixture()
    const rigged = createProject({
      ...base,
      sharedRig: {
        exportNamespace: 'dock',
        rootGroupId: SOCKET_ID,
        controls: [
          {
            groupId: SOCKET_ID,
            bindingName: 'root',
            parentGroupId: null,
            rest: {
              position: { x: 0, y: 0.5, z: 1.2 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
              pivot: { x: 0, y: 0, z: 0 },
            },
          },
        ],
      },
    })
    const { session, api } = setup(rigged)
    const result = api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('delete-group-rig-member')
    expect(session.revision).toBe(0)
  })

  it('rejects linked-instance sources and copy nodes', () => {
    const source = fixture()
    const linked = createProject({
      ...source,
      instanceLinks: [
        {
          sourceGroupId: SOCKET_ID,
          copyRootId: 'g-dock-copy',
          signature: 'a'.repeat(64),
          nodeIds: { [SOCKET_ID]: 'g-dock-copy' },
          faceIds: {},
        },
      ],
    })
    const { session, api } = setup(linked)
    const result = api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('linked-instance')
    expect(session.revision).toBe(0)

    const copyLinked = createProject({
      ...source,
      instanceLinks: [
        {
          sourceGroupId: 'group-building',
          copyRootId: SOCKET_ID,
          signature: 'b'.repeat(64),
          nodeIds: { 'group-building': SOCKET_ID },
          faceIds: {},
        },
      ],
    })
    const copy = setup(copyLinked)
    const copyResult = copy.api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(copyResult.ok).toBe(false)
    expect(JSON.stringify(copyResult)).toContain('linked-instance')
    expect(copy.session.revision).toBe(0)
  })

  it('rejects a locked group id and a stale revision', () => {
    const locked = setup(fixture(), [SOCKET_ID])
    const lockedResult = locked.api.execute(batch(0, [deleteGroup(SOCKET_ID)]))
    expect(lockedResult.ok).toBe(false)
    expect(JSON.stringify(lockedResult)).toContain('part-locked')
    expect(locked.session.revision).toBe(0)

    const stale = setup()
    const staleResult = stale.api.execute(batch(9, [deleteGroup(SOCKET_ID)]))
    expect(staleResult.ok).toBe(false)
    expect(JSON.stringify(staleResult)).toContain('stale-revision')
    expect(stale.session.revision).toBe(0)
    expect(
      stale.session.committedDocument.groups.some((g) => g.id === SOCKET_ID),
    ).toBe(true)
  })

  it('leaves the whole batch untouched when a later command fails', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [deleteGroup(SOCKET_ID), deleteGroup('g-missing')]),
    )
    expect(result.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(session.committedDocument.groups.some((g) => g.id === SOCKET_ID)).toBe(
      true,
    )
  })
})

describe('delete-group DSL shape', () => {
  it('requires groupId and rejects unknown fields', () => {
    const missing = validateEditBatch(batch(0, [{ type: 'delete-group' }]))
    expect(missing.map((issue) => issue.code)).toContain('missing-field')

    const extra = validateEditBatch(
      batch(0, [{ type: 'delete-group', groupId: SOCKET_ID, partId: 'p' }]),
    )
    expect(extra.map((issue) => issue.code)).toContain('unknown-field')
  })
})
