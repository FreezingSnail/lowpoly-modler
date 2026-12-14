/**
 * delete-group (lowpoly-modler-aff.1): empty-only group removal.
 *
 * Covers the empty socket (with `extras.socket` and metadata), a plain
 * empty group after metadata is cleared, hierarchy and guide disappearance,
 * undo/redo, archive reopen, and the protected-reference / whole-batch
 * refusals. The demo keeps the painted dock (mapped `part-wall`) intact.
 * aff.2 adds the explicit subtree mode: the shared impact inventory, the
 * delete-group-preview pin, nested removal with texture/track cleanup,
 * impact-prompt cancellation, locked/linked/rig refusals and rollback.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { createSampleDocument, createSampleTexture } from '../editor/document.fixtures'
import { createPartViewState } from '../editor/editability'
import { confirmDeleteGroupImpact } from '../editor/deleteGroupPrompt'
import { deleteGroupInventory } from '../editor/partEdits'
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

  it('requires a pinned preview for subtree and validates its fields', () => {
    const missingPin = validateEditBatch(
      batch(0, [
        { type: 'delete-group', groupId: 'group-district', subtree: true },
      ]),
    )
    expect(missingPin.map((issue) => issue.code)).toContain('missing-field')
    expect(missingPin.map((issue) => issue.field)).toContain('previewRevision')

    const badSubtree = validateEditBatch(
      batch(0, [
        {
          type: 'delete-group',
          groupId: 'group-district',
          subtree: 'yes',
          previewRevision: 0,
        },
      ]),
    )
    expect(badSubtree.map((issue) => issue.code)).toContain('invalid-subtree')

    const badPin = validateEditBatch(
      batch(0, [
        {
          type: 'delete-group',
          groupId: 'group-district',
          subtree: true,
          previewRevision: -1,
        },
      ]),
    )
    expect(badPin.map((issue) => issue.code)).toContain(
      'invalid-preview-revision',
    )
  })
})

function rectanglePart(
  id: string,
  name: string,
  parentGroupId: string,
  textureId: string | null,
): PartRecord {
  const vertices = [
    { id: `vertex-${id}-0`, position: { x: -1, y: 0, z: 0 } },
    { id: `vertex-${id}-1`, position: { x: 1, y: 0, z: 0 } },
    { id: `vertex-${id}-2`, position: { x: 1, y: 2, z: 0 } },
    { id: `vertex-${id}-3`, position: { x: -1, y: 2, z: 0 } },
  ]
  return createPart({
    id,
    name,
    parentGroupId,
    mesh: {
      vertices,
      faces:
        textureId === null
          ? [
              {
                id: `face-${id}`,
                vertexIds: vertices.map((vertex) => vertex.id),
                baseColor: [180, 170, 150, 255] as [number, number, number, number],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ]
          : [
              {
                id: `face-${id}`,
                vertexIds: vertices.map((vertex) => vertex.id),
                baseColor: [180, 170, 150, 255] as [number, number, number, number],
                textureId,
                slot: 0,
                uvs: [
                  { u: 0, v: 0 },
                  { u: 1, v: 0 },
                  { u: 1, v: 1 },
                  { u: 0, v: 1 },
                ],
              },
            ],
    },
  })
}

const DISTRICT_ID = 'group-district'
const ANNEX_ID = 'group-district-annex'
const DISTRICT_WALL_ID = 'part-district-wall'
const DISTRICT_SIGN_ID = 'part-district-sign'
const PLAZA_ID = 'part-plaza'
const SHARED_TEXTURE_ID = 'texture-district-shared'
const PRIVATE_TEXTURE_ID = 'texture-district-private'

function key(frame: number) {
  return {
    frame,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }
}

/** Nested district: shared + private textures, related and unrelated tracks. */
function districtDocument(): ProjectDocument {
  const city = createGroup({ id: 'group-city', name: 'City' })
  const district = createGroup({
    id: DISTRICT_ID,
    name: 'District',
    parentGroupId: city.id,
  })
  const annex = createGroup({
    id: ANNEX_ID,
    name: 'Annex',
    parentGroupId: district.id,
  })
  const districtWall = rectanglePart(
    DISTRICT_WALL_ID,
    'District wall',
    district.id,
    SHARED_TEXTURE_ID,
  )
  const districtSign = rectanglePart(
    DISTRICT_SIGN_ID,
    'District sign',
    annex.id,
    PRIVATE_TEXTURE_ID,
  )
  const plaza = rectanglePart(PLAZA_ID, 'Plaza', city.id, SHARED_TEXTURE_ID)

  return createProject({
    id: 'project-district',
    name: 'District study',
    groups: [city, district, annex],
    parts: [districtWall, districtSign, plaza],
    textures: [
      {
        id: SHARED_TEXTURE_ID,
        ownerPartId: DISTRICT_WALL_ID,
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          10, 20, 30, 255,
          40, 50, 60, 255,
          70, 80, 90, 255,
          100, 110, 120, 255,
        ),
      },
      {
        id: PRIVATE_TEXTURE_ID,
        ownerPartId: DISTRICT_SIGN_ID,
        width: 1,
        height: 1,
        pixels: Uint8Array.of(1, 2, 3, 255),
      },
    ],
    clips: [
      {
        id: 'clip-district',
        name: 'District wave',
        endFrame: 24,
        loop: false,
        tracks: [
          { nodeId: DISTRICT_ID, keys: [key(0)] },
          { nodeId: DISTRICT_WALL_ID, keys: [key(0), key(12)] },
          { nodeId: PLAZA_ID, keys: [key(0)] },
        ],
      },
      {
        id: 'clip-private',
        name: 'Private wall only',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: DISTRICT_WALL_ID, keys: [key(0)] }],
      },
    ],
  })
}

describe('delete-group subtree impact and success', () => {
  it('previews part, group and affected-track counts without mutating', () => {
    const { session, api } = setup(districtDocument())
    const preview = api.inspectDetails({
      kind: 'delete-group-preview',
      groupId: DISTRICT_ID,
      subtree: true,
    })

    expect(preview.kind).toBe('delete-group-preview')
    if (preview.kind !== 'delete-group-preview') return
    expect(preview.groupCount).toBe(2)
    expect(preview.partCount).toBe(2)
    expect(preview.clipCount).toBe(2)
    expect(preview.trackCount).toBe(3)
    expect(preview.keyCount).toBe(4)
    expect(preview.textureCount).toBe(2)
    expect(preview.lockedNodeIds).toEqual([])
    expect(preview.blockers).toEqual([])
    expect(preview.deletable).toBe(true)
    expect(session.revision).toBe(0)

    // The default preview mirrors the empty-only command and reports why a
    // populated group is refused.
    const emptyOnly = api.inspectDetails({
      kind: 'delete-group-preview',
      groupId: DISTRICT_ID,
    })
    if (emptyOnly.kind !== 'delete-group-preview') return
    expect(emptyOnly.subtree).toBe(false)
    expect(emptyOnly.deletable).toBe(false)
    expect(emptyOnly.blockers.map((blocker) => blocker.code)).toContain(
      'group-not-empty',
    )
  })

  it('removes a nested district, keeps shared pixels owned, and retains unrelated keys', () => {
    const document = districtDocument()
    const beforeShared = Uint8Array.from(
      document.textures.find((texture) => texture.id === SHARED_TEXTURE_ID)!
        .pixels,
    )
    const unrelatedKeys = document.clips
      .find((clip) => clip.id === 'clip-district')!
      .tracks.find((track) => track.nodeId === PLAZA_ID)!.keys
    const { session, api } = setup(document)

    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.groupIds).toEqual(
        expect.arrayContaining([DISTRICT_ID, ANNEX_ID]),
      )
      expect(result.affected.partIds).toEqual(
        expect.arrayContaining([DISTRICT_WALL_ID, DISTRICT_SIGN_ID]),
      )
      expect(result.affected.clipIds).toEqual(
        expect.arrayContaining(['clip-district', 'clip-private']),
      )
    }

    const after = session.committedDocument
    expect(after.groups.map((group) => group.id)).toEqual(['group-city'])
    expect(after.parts.map((part) => part.id)).toEqual([PLAZA_ID])

    // The shared texture survives and moves ownership to the surviving user.
    const shared = after.textures.find(
      (texture) => texture.id === SHARED_TEXTURE_ID,
    )!
    expect(shared.ownerPartId).toBe(PLAZA_ID)
    expect(shared.pixels).toEqual(beforeShared)
    // The private texture had no surviving face, so it is removed.
    expect(
      after.textures.some((texture) => texture.id === PRIVATE_TEXTURE_ID),
    ).toBe(false)

    // Related tracks disappear; unrelated keys stay byte-identical.
    const clip = after.clips.find((candidate) => candidate.id === 'clip-district')!
    expect(clip.tracks.map((track) => track.nodeId)).toEqual([PLAZA_ID])
    expect(clip.tracks[0].keys).toEqual(unrelatedKeys)
    expect(
      after.clips.find((candidate) => candidate.id === 'clip-private')!.tracks,
    ).toEqual([])

    // One undo step restores the whole assembly, textures and tracks.
    expect(session.undo()).toBe(true)
    expect(
      session.committedDocument.groups.map((group) => group.id).sort(),
    ).toEqual(['group-city', DISTRICT_ID, ANNEX_ID].sort())
    expect(
      session.committedDocument.textures.map((texture) => texture.id).sort(),
    ).toEqual([SHARED_TEXTURE_ID, PRIVATE_TEXTURE_ID].sort())
  })

  it('leaves a cancelled impact prompt untouched', () => {
    const { session, api } = setup(districtDocument())
    const inventory = deleteGroupInventory(
      session.committedDocument,
      DISTRICT_ID,
      true,
    )
    const confirmed = confirmDeleteGroupImpact(
      'District',
      inventory,
      () => false,
    )
    expect(confirmed).toBe(false)
    // Declining the prompt issues no batch: revision, hierarchy and tracks
    // stay exactly as previewed.
    const preview = api.inspectDetails({
      kind: 'delete-group-preview',
      groupId: DISTRICT_ID,
      subtree: true,
    })
    if (preview.kind !== 'delete-group-preview') return
    expect(preview.deletable).toBe(true)
    expect(session.revision).toBe(0)
    expect(
      session.committedDocument.groups.some(
        (group) => group.id === DISTRICT_ID,
      ),
    ).toBe(true)
  })
})

describe('delete-group subtree refusals', () => {
  it('keeps omission of subtree as the populated-group rejection', () => {
    const { session, api } = setup(districtDocument())
    const result = api.execute(batch(0, [{ type: 'delete-group', groupId: DISTRICT_ID }]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('group-not-empty')
    expect(session.revision).toBe(0)
  })

  it('rejects stale and ahead preview pins before any change', () => {
    const { session, api } = setup(districtDocument())
    expect(
      api.execute(
        batch(0, [
          { type: 'set-part', partId: PLAZA_ID, name: 'Plaza renamed' },
        ]),
      ).ok,
    ).toBe(true)

    const stale = api.execute(
      batch(1, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(stale.ok).toBe(false)
    expect(JSON.stringify(stale)).toContain('stale-preview')

    const ahead = api.execute(
      batch(1, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 2,
        },
      ]),
    )
    expect(ahead.ok).toBe(false)
    expect(JSON.stringify(ahead)).toContain('invalid-preview-revision')
    expect(session.revision).toBe(1)
  })

  it('rolls back a valid subtree delete when a later command fails', () => {
    const { session, api } = setup(districtDocument())
    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
        { type: 'delete-group', groupId: 'group-missing' },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(
      session.committedDocument.groups.some(
        (group) => group.id === DISTRICT_ID,
      ),
    ).toBe(true)
    expect(
      session.committedDocument.textures.some(
        (texture) => texture.id === PRIVATE_TEXTURE_ID,
      ),
    ).toBe(true)
  })

  it('rejects a locked descendant and reports it in the preview', () => {
    const { session, api } = setup(districtDocument(), [DISTRICT_SIGN_ID])
    const preview = api.inspectDetails({
      kind: 'delete-group-preview',
      groupId: DISTRICT_ID,
      subtree: true,
    })
    if (preview.kind !== 'delete-group-preview') return
    expect(preview.lockedNodeIds).toEqual([DISTRICT_SIGN_ID])
    expect(preview.lockedNodeCount).toBe(1)
    expect(preview.deletable).toBe(false)
    expect(preview.blockers.map((blocker) => blocker.code)).toContain(
      'part-locked',
    )

    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('part-locked')
    expect(session.revision).toBe(0)
    expect(
      session.committedDocument.parts.some(
        (part) => part.id === DISTRICT_SIGN_ID,
      ),
    ).toBe(true)
  })

  it('rejects linked dependencies inside the subtree', () => {
    const base = districtDocument()
    const linked = createProject({
      ...base,
      instanceLinks: [
        {
          sourceGroupId: ANNEX_ID,
          copyRootId: 'group-annex-copy',
          signature: 'c'.repeat(64),
          nodeIds: { [ANNEX_ID]: 'group-annex-copy' },
          faceIds: {},
        },
      ],
    })
    const { session, api } = setup(linked)
    const preview = api.inspectDetails({
      kind: 'delete-group-preview',
      groupId: DISTRICT_ID,
      subtree: true,
    })
    if (preview.kind !== 'delete-group-preview') return
    expect(preview.blockers.map((blocker) => blocker.code)).toContain(
      'linked-instance',
    )

    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('linked-instance')
    expect(session.revision).toBe(0)
  })

  it('rejects a linked face mapping that the subtree would break', () => {
    const base = districtDocument()
    const linked = createProject({
      ...base,
      instanceLinks: [
        {
          sourceGroupId: 'group-external-source',
          copyRootId: 'group-external-copy',
          signature: 'd'.repeat(64),
          nodeIds: {},
          faceIds: { [`face-${DISTRICT_WALL_ID}`]: 'face-external-copy' },
        },
      ],
    })
    const { session, api } = setup(linked)
    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('linked-instance')
    expect(session.revision).toBe(0)
  })

  it('rejects a Shared Rig control inside the subtree', () => {
    const base = districtDocument()
    const rigged = createProject({
      ...base,
      sharedRig: {
        exportNamespace: 'district',
        rootGroupId: ANNEX_ID,
        controls: [
          {
            groupId: ANNEX_ID,
            bindingName: 'annex',
            parentGroupId: null,
            rest: {
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
              pivot: { x: 0, y: 0, z: 0 },
            },
          },
        ],
      },
    })
    const { session, api } = setup(rigged)
    const result = api.execute(
      batch(0, [
        {
          type: 'delete-group',
          groupId: DISTRICT_ID,
          subtree: true,
          previewRevision: 0,
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('delete-group-rig-member')
    expect(session.revision).toBe(0)
  })
})
