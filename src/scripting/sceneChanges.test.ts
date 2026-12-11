import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  InspectionError,
  MAX_CHANGE_ENTRY_BYTES,
  MAX_CHANGE_JOURNAL_BYTES,
  MAX_CHANGE_JOURNAL_ENTRIES,
  MAX_CHANGES_PAGE_BYTES,
  validateInspectionQuery,
  type ChangesInspectionResult,
  type EditBatchSuccess,
  type FacesInspectionResult,
  type PartsInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const TEXTURE_ID = 'changes-tex'

function texture(ownerPartId = 'part-a'): TextureRecord {
  const pixels = new Uint8Array(8 * 8 * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i + 3] = 255
  }
  return { id: TEXTURE_ID, ownerPartId, width: 8, height: 8, pixels }
}

function face(id: string, paintable: boolean): Face {
  const base = {
    id,
    vertexIds: ['v0', 'v1', 'v2'],
    baseColor: [1, 2, 3, 255] as const,
  }
  return paintable
    ? {
        ...base,
        textureId: TEXTURE_ID,
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 0, v: 1 },
        ],
      }
    : { ...base, textureId: null, slot: null, uvs: null }
}

function part(id: string, parentGroupId: string | null, faces: Face[]): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: faces.map((f) => ({
        ...f,
        vertexIds: f.vertexIds.map((v) => `${id}-${v}`),
      })),
    },
  })
}

function group(id: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name: id, parentGroupId })
}

/** part-a: 2 faces (first paintable); part-b: 1; part-c: 3; 1 group; 1 empty clip. */
function fixture(): ProjectDocument {
  return createProject({
    id: 'p-changes',
    name: 'Changes',
    groups: [group('g-root')],
    parts: [
      part('part-a', 'g-root', [face('part-a-f0', true), face('part-a-f1', false)]),
      part('part-b', 'g-root', [face('part-b-f0', false)]),
      part('part-c', null, [
        face('part-c-f0', false),
        face('part-c-f1', false),
        face('part-c-f2', false),
      ]),
    ],
    textures: [texture()],
    clips: [{ id: 'clip-a', name: 'A', endFrame: 24, loop: false, tracks: [] }],
  })
}

function replacementFixture(): ProjectDocument {
  return createProject({
    id: 'p-replaced',
    name: 'Replaced',
    groups: [group('g-other')],
    parts: [part('part-other', 'g-other', [face('part-other-f0', false)])],
  })
}

function apiFor(document: ProjectDocument): {
  api: LiveEditorApi
  session: EditorSession
} {
  const session = new EditorSession(document)
  return { api: createLiveEditorApi({ session }), session }
}

function executeOk(
  api: LiveEditorApi,
  baseRevision: number,
  commands: unknown[],
): EditBatchSuccess {
  const result = api.execute({ dslVersion: 1, baseRevision, commands })
  if (!result.ok) {
    throw new Error(`expected success, got ${JSON.stringify(result)}`)
  }
  return result
}

function changes(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): ChangesInspectionResult {
  return api.inspectDetails({ kind: 'changes', ...query }) as ChangesInspectionResult
}

/** Follow every page, returning the concatenated lists and the page count. */
function allChanges(
  api: LiveEditorApi,
  sinceRevision: number,
  generation?: string,
): { result: ChangesInspectionResult; pages: number; rows: number } {
  const merged: ChangesInspectionResult = changes(api, {
    sinceRevision,
    ...(generation !== undefined ? { generation } : {}),
  })
  const lists = merged
  let pages = 1
  let rows = 0
  const pageRowCount = (page: ChangesInspectionResult): number =>
    page.createdPartIds.length +
    page.modifiedPartIds.length +
    page.removedPartIds.length +
    page.createdGroupIds.length +
    page.modifiedGroupIds.length +
    page.removedGroupIds.length +
    page.createdClipIds.length +
    page.modifiedClipIds.length +
    page.removedClipIds.length +
    page.createdFaceIds.length +
    page.modifiedFaceIds.length +
    page.removedFaceIds.length +
    page.createdTextureIds.length +
    page.modifiedTextureIds.length +
    page.removedTextureIds.length +
    page.paintChanges.length +
    page.keyChanges.length
  rows += pageRowCount(merged)
  let cursor = merged.nextCursor
  while (cursor !== null) {
    const page = changes(api, {
      sinceRevision,
      ...(generation !== undefined ? { generation } : {}),
      cursor,
    })
    pages += 1
    rows += pageRowCount(page)
    expect(page.revision).toBe(merged.revision)
    expect(page.generation).toBe(merged.generation)
    expect(page.totals).toEqual(merged.totals)
    for (const key of [
      'createdPartIds',
      'modifiedPartIds',
      'removedPartIds',
      'createdGroupIds',
      'modifiedGroupIds',
      'removedGroupIds',
      'createdClipIds',
      'modifiedClipIds',
      'removedClipIds',
      'createdFaceIds',
      'modifiedFaceIds',
      'removedFaceIds',
      'createdTextureIds',
      'modifiedTextureIds',
      'removedTextureIds',
    ] as const) {
      lists[key].push(...page[key])
    }
    lists.paintChanges.push(...page.paintChanges)
    lists.keyChanges.push(...page.keyChanges)
    cursor = page.nextCursor
  }
  return { result: merged, pages, rows }
}

const ID_LIST_KEYS = [
  'createdPartIds',
  'modifiedPartIds',
  'removedPartIds',
  'createdGroupIds',
  'modifiedGroupIds',
  'removedGroupIds',
  'createdClipIds',
  'modifiedClipIds',
  'removedClipIds',
  'createdFaceIds',
  'modifiedFaceIds',
  'removedFaceIds',
  'createdTextureIds',
  'modifiedTextureIds',
  'removedTextureIds',
] as const

function expectResyncShape(
  result: ChangesInspectionResult,
  reason: string,
  leakedIds: readonly string[] = [],
): void {
  expect(result.kind).toBe('changes')
  expect(result.resyncRequired).toBe(true)
  expect(result.reason).toBe(reason)
  expect(result.sharedRigChanged).toBe(false)
  expect(result.nextCursor).toBeNull()
  expect(result.paintChanges).toEqual([])
  expect(result.keyChanges).toEqual([])
  for (const key of ID_LIST_KEYS) {
    expect(result[key]).toEqual([])
  }
  expect(Object.values(result.totals).every((value) => value === 0)).toBe(true)
  const serialized = JSON.stringify(result)
  for (const id of leakedIds) {
    expect(serialized).not.toContain(id)
  }
}

type FullInspection = ReturnType<LiveEditorApi['inspect']>

/** Read every projected part row for one part through the parts query. */
function readPartRow(api: LiveEditorApi, partId: string): unknown {
  const page = api.inspectDetails({
    kind: 'parts',
    partId,
  }) as PartsInspectionResult
  expect(page.items).toHaveLength(1)
  return page.items[0]
}

/** Read one projected face row through the faces query scoped to its part. */
function readFaceRow(api: LiveEditorApi, partId: string, faceId: string): unknown {
  let cursor: { revision: number; offset: number } | undefined
  do {
    const page = api.inspectDetails({
      kind: 'faces',
      partId,
      ...(cursor ? { cursor } : {}),
    }) as FacesInspectionResult
    const found = page.items.find((row) => row.id === faceId)
    if (found !== undefined) {
      return found
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined)
  throw new Error(`face ${faceId} not readable through faces query`)
}

/**
 * Replay a complete delta into a cached full inspection: drop removed ids,
 * refresh changed parts/faces through the scoped projected reads, and return
 * the rebuilt cache. The caller compares it with a fresh full inspection.
 */
function replayDelta(
  api: LiveEditorApi,
  cached: FullInspection,
  delta: ChangesInspectionResult,
): { parts: Map<string, unknown>; faces: Map<string, unknown> } {
  const parts = new Map<string, unknown>(
    cached.parts.map((row) => [row.id, row] as const),
  )
  const faces = new Map<string, unknown>(
    cached.faces.map((row) => [row.id, row] as const),
  )
  for (const faceId of delta.removedFaceIds) {
    faces.delete(faceId)
  }
  for (const partId of delta.removedPartIds) {
    parts.delete(partId)
    for (const [faceId, row] of [...faces]) {
      if ((row as { partId: string }).partId === partId) {
        faces.delete(faceId)
      }
    }
  }
  const fresh = api.inspect()
  const freshFacePart = new Map(fresh.faces.map((row) => [row.id, row.partId] as const))
  for (const partId of [...delta.createdPartIds, ...delta.modifiedPartIds]) {
    parts.set(partId, readPartRow(api, partId))
  }
  for (const faceId of [...delta.createdFaceIds, ...delta.modifiedFaceIds]) {
    const partId = freshFacePart.get(faceId)
    expect(partId).toBeDefined()
    faces.set(faceId, readFaceRow(api, partId!, faceId))
  }
  for (const paint of delta.paintChanges) {
    faces.set(paint.faceId, readFaceRow(api, paint.partId, paint.faceId))
  }
  return { parts, faces }
}

function expectReplayMatchesFresh(
  api: LiveEditorApi,
  cached: FullInspection,
  delta: ChangesInspectionResult,
): void {
  const replayed = replayDelta(api, cached, delta)
  const fresh = api.inspect()
  expect([...replayed.parts.values()].sort((a, b) =>
    String((a as { id: string }).id).localeCompare(String((b as { id: string }).id)),
  )).toEqual(
    [...fresh.parts].sort((a, b) => a.id.localeCompare(b.id)),
  )
  expect([...replayed.faces.values()].sort((a, b) =>
    String((a as { id: string }).id).localeCompare(String((b as { id: string }).id)),
  )).toEqual([...fresh.faces].sort((a, b) => a.id.localeCompare(b.id)))
  // Group and clip membership follows the delta exactly.
  const freshGroupIds = new Set(fresh.groups.map((row) => row.id))
  for (const id of [
    ...delta.createdGroupIds,
    ...delta.modifiedGroupIds,
  ]) {
    expect(freshGroupIds.has(id)).toBe(true)
  }
  for (const id of delta.removedGroupIds) {
    expect(freshGroupIds.has(id)).toBe(false)
  }
}

const ZERO_TOTALS = {
  createdPartCount: 0,
  modifiedPartCount: 0,
  removedPartCount: 0,
  createdGroupCount: 0,
  modifiedGroupCount: 0,
  removedGroupCount: 0,
  createdClipCount: 0,
  modifiedClipCount: 0,
  removedClipCount: 0,
  createdFaceCount: 0,
  modifiedFaceCount: 0,
  removedFaceCount: 0,
  createdTextureCount: 0,
  modifiedTextureCount: 0,
  removedTextureCount: 0,
  paintChangeCount: 0,
  keyChangeCount: 0,
}

describe('changes-since-revision inspection', () => {
  it('reports an empty delta at the current revision with no resync', () => {
    const { api, session } = apiFor(fixture())
    const result = changes(api, { sinceRevision: 0 })

    expect(result.kind).toBe('changes')
    expect(result.revision).toBe(0)
    expect(result.sinceRevision).toBe(0)
    expect(result.resyncRequired).toBe(false)
    expect(result.reason).toBeNull()
    expect(typeof result.generation).toBe('string')
    expect(result.generation.length).toBeGreaterThan(0)
    expect(result.sharedRigChanged).toBe(false)
    expect(result.nextCursor).toBeNull()
    expect(result.paintChanges).toEqual([])
    expect(result.keyChanges).toEqual([])
    for (const key of ID_LIST_KEYS) {
      expect(result[key]).toEqual([])
    }
    expect(result.totals).toEqual(ZERO_TOTALS)
    // The token echoed back is accepted and stays stable.
    expect(changes(api, { sinceRevision: 0, generation: result.generation })).toEqual(
      result,
    )
    expect(session.revision).toBe(0)
  })

  it('demo: refreshes two edited parts through the delta and projected reads', () => {
    const { api } = apiFor(fixture())
    const cached = api.inspect()

    const edited = executeOk(api, 0, [
      {
        type: 'transform-part',
        partId: 'part-a',
        position: { x: 5, y: 0, z: 0 },
      },
      {
        type: 'transform-part',
        partId: 'part-b',
        position: { x: 0, y: 7, z: 0 },
      },
    ])
    expect(edited.revision).toBe(1)

    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.resyncRequired).toBe(false)
    expect(delta.modifiedPartIds).toEqual(['part-a', 'part-b'])
    expect(delta.createdPartIds).toEqual([])
    expect(delta.removedPartIds).toEqual([])
    expect(delta.totals.modifiedPartCount).toBe(2)

    for (const partId of delta.modifiedPartIds) {
      expect(readPartRow(api, partId)).toEqual(
        api.inspect().parts.find((row) => row.id === partId),
      )
    }
    expectReplayMatchesFresh(api, cached, delta)
  })

  it('replays mixed edits (add, delete, paint, keys) into a cached scene', () => {
    const { api } = apiFor(fixture())
    const cached = api.inspect()

    // Batch 1 (rev 1): move part-a and part-b.
    executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 5, y: 0, z: 0 } },
      { type: 'transform-part', partId: 'part-b', position: { x: 0, y: 7, z: 0 } },
    ])
    // Batch 2 (rev 2): add a box (1 paintable box gets generated ids).
    const added = executeOk(api, 1, [
      { type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 3 } },
    ])
    const createdPartId = added.affected.partIds[0]
    expect(createdPartId).toBeDefined()
    // Batch 3 (rev 3): delete part-c.
    executeOk(api, 2, [{ type: 'delete-part', partId: 'part-c' }])
    // Batch 4 (rev 4): paint the paintable face of part-a.
    executeOk(api, 3, [
      { type: 'fill-face', faceId: 'part-a-f0', color: [250, 0, 0, 255] },
    ])
    // Batch 5 (rev 5): author two keys on clip-a.
    executeOk(api, 4, [
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: 0,
        position: { x: 1, y: 1, z: 1 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: 12,
        position: { x: 2, y: 1, z: 1 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])

    const { result: delta, pages } = allChanges(api, 0)
    expect(pages).toBe(1)
    expect(delta.revision).toBe(5)
    expect(delta.resyncRequired).toBe(false)
    expect(delta.createdPartIds).toEqual([createdPartId])
    expect(delta.removedPartIds).toEqual(['part-c'])
    expect(delta.modifiedPartIds).toEqual(expect.arrayContaining(['part-a', 'part-b']))
    expect(delta.removedFaceIds).toEqual(
      expect.arrayContaining(['part-c-f0', 'part-c-f1', 'part-c-f2']),
    )
    expect(delta.createdFaceIds.length).toBeGreaterThan(0)
    // Paint: fill-face pixels land in the texture; face + texture reported.
    expect(delta.paintChanges).toContainEqual({
      faceId: 'part-a-f0',
      partId: 'part-a',
    })
    expect(delta.modifiedTextureIds).toContain(TEXTURE_ID)
    expect(delta.modifiedFaceIds).toContain('part-a-f0')
    // Keys: clip modified, frames touched are reported per node.
    expect(delta.modifiedClipIds).toEqual(['clip-a'])
    expect(delta.keyChanges).toEqual([
      { clipId: 'clip-a', nodeId: 'part-a', frames: [0, 12] },
    ])
    expect(delta.totals).toMatchObject({
      createdPartCount: 1,
      removedPartCount: 1,
      paintChangeCount: 1,
      keyChangeCount: 1,
    })

    expectReplayMatchesFresh(api, cached, delta)

    // Key detail agrees with the keys query at the fresh revision.
    const keys = api.inspectDetails({ kind: 'keys', clipId: 'clip-a' }) as {
      items: { frame: number; nodeId: string }[]
    }
    expect(keys.items.map((row) => row.frame)).toEqual([0, 12])
  })

  it('nets created-then-removed entities out of the window', () => {
    const { api } = apiFor(fixture())
    const added = executeOk(api, 0, [
      { type: 'add-part', primitive: 'box', position: { x: 9, y: 9, z: 9 } },
    ])
    const createdId = added.affected.partIds[0]
    executeOk(api, 1, [{ type: 'delete-part', partId: createdId }])

    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.resyncRequired).toBe(false)
    expect(delta.createdPartIds).toEqual([])
    expect(delta.removedPartIds).toEqual([])
    expect(delta.modifiedPartIds).toEqual([])
    expect(delta.createdFaceIds).toEqual([])
    expect(delta.removedFaceIds).toEqual([])
    expect(delta.totals).toEqual(ZERO_TOTALS)
  })

  it('reports key frames touched in the window even when a frame is later deleted', () => {
    const { api } = apiFor(fixture())
    executeOk(api, 0, [
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: 0,
        position: { x: 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: 12,
        position: { x: 2, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])
    executeOk(api, 1, [
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-a',
        frame: 0,
        position: { x: 3, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])
    executeOk(api, 2, [{ type: 'delete-key', clipId: 'clip-a', nodeId: 'part-a', frame: 12 }])

    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.modifiedClipIds).toEqual(['clip-a'])
    expect(delta.keyChanges).toEqual([
      { clipId: 'clip-a', nodeId: 'part-a', frames: [0, 12] },
    ])
  })

  it('reports a created clip as created, not as key changes', () => {
    const { api } = apiFor(fixture())
    executeOk(api, 0, [
      { type: 'create-clip', clipId: 'clip-new', name: 'New' },
    ])
    executeOk(api, 1, [
      {
        type: 'set-key',
        clipId: 'clip-new',
        nodeId: 'part-a',
        frame: 0,
        position: { x: 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])

    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.createdClipIds).toEqual(['clip-new'])
    expect(delta.keyChanges).toEqual([])
    expect(delta.totals.keyChangeCount).toBe(0)
  })

  it('tracks undo and redo as journal entries', () => {
    const { api, session } = apiFor(fixture())
    const cached = api.inspect()
    executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 5, y: 0, z: 0 } },
    ])
    const afterEdit = api.inspect()
    expect(afterEdit.revision).toBe(1)

    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(2)
    const undone = changes(api, { sinceRevision: 1 })
    expect(undone.resyncRequired).toBe(false)
    expect(undone.modifiedPartIds).toEqual(['part-a'])
    expectReplayMatchesFresh(api, afterEdit, undone)

    // Net delta across edit+undo still reports the part (content returned to
    // the cached value, but the id was touched in the window).
    const acrossUndo = changes(api, { sinceRevision: 0 })
    expect(acrossUndo.modifiedPartIds).toEqual(['part-a'])
    expectReplayMatchesFresh(api, cached, acrossUndo)

    expect(session.redo()).toBe(true)
    expect(session.revision).toBe(3)
    const redone = changes(api, { sinceRevision: 2 })
    expect(redone.modifiedPartIds).toEqual(['part-a'])
    // Replay from the rev-0 cache through the since-2 delta alone.
    expectReplayMatchesFresh(api, cached, redone)
    const freshKeys = api.inspect()
    expect(
      freshKeys.parts.find((row) => row.id === 'part-a')?.position,
    ).toEqual({ x: 5, y: 0, z: 0 })
  })

  it('records direct session edits and executeAsync, but not gesture previews', () => {
    const { api, session } = apiFor(fixture())

    // Direct committed edit (UI path).
    session.apply((document) => ({
      ...document,
      parts: document.parts.map((row) =>
        row.id === 'part-b'
          ? { ...row, position: { x: 4, y: 0, z: 0 } }
          : row,
      ),
    }))
    expect(session.revision).toBe(1)

    // Gesture preview does not advance the committed revision or the journal.
    session.begin()
    session.preview((document) => ({
      ...document,
      parts: document.parts.map((row) =>
        row.id === 'part-b'
          ? { ...row, position: { x: 99, y: 0, z: 0 } }
          : row,
      ),
    }))
    const duringGesture = changes(api, { sinceRevision: 1 })
    expect(duringGesture.resyncRequired).toBe(false)
    expect(duringGesture.modifiedPartIds).toEqual([])
    expect(session.commit()).toBe(true)
    expect(session.revision).toBe(2)

    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.modifiedPartIds).toEqual(['part-b'])

    return api
      .executeAsync({
        dslVersion: 1,
        baseRevision: 2,
        commands: [
          {
            type: 'transform-part',
            partId: 'part-a',
            position: { x: 8, y: 0, z: 0 },
          },
        ],
      })
      .then((result) => {
        expect(result.ok).toBe(true)
        const asyncDelta = changes(api, { sinceRevision: 2 })
        expect(asyncDelta.modifiedPartIds).toEqual(['part-a'])
      })
  })

  it('records no entry for a no-op batch and keeps the chain intact', () => {
    const { api, session } = apiFor(fixture())
    const noop = executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 0, y: 0, z: 0 } },
    ])
    expect(noop.affected).toEqual({ partIds: [], faceIds: [] })
    expect(session.revision).toBe(0)

    executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 1, y: 0, z: 0 } },
    ])
    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.modifiedPartIds).toEqual(['part-a'])
  })

  it('pages a large delta with revision-pinned cursors and exact totals', () => {
    const { api } = apiFor(fixture())
    // Two batches of 40 boxes: 80 created parts plus their faces.
    executeOk(
      api,
      0,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 0, z: 0 },
      })),
    )
    executeOk(
      api,
      1,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 5, z: 0 },
      })),
    )

    const first = changes(api, { sinceRevision: 0 })
    expect(first.nextCursor).not.toBeNull()
    expect(first.totals.createdPartCount).toBe(80)
    expect(first.totals.createdFaceCount).toBeGreaterThan(80)

    const { result, pages, rows } = allChanges(api, 0)
    expect(pages).toBeGreaterThan(1)
    expect(new Set(result.createdPartIds).size).toBe(80)
    expect(result.createdPartIds).toHaveLength(result.totals.createdPartCount)
    expect(result.createdFaceIds).toHaveLength(result.totals.createdFaceCount)
    expect(rows).toBe(
      result.totals.createdPartCount + result.totals.createdFaceCount,
    )
    const utf8 = (value: unknown): number =>
      new TextEncoder().encode(JSON.stringify(value)).length
    expect(utf8(first)).toBeLessThan(5000)
    expect(MAX_CHANGES_PAGE_BYTES).toBe(4000)
  })

  it('throws stale-revision for a cursor held across a newer edit', () => {
    const { api } = apiFor(fixture())
    executeOk(
      api,
      0,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 0, z: 0 },
      })),
    )
    executeOk(
      api,
      1,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 5, z: 0 },
      })),
    )
    const first = changes(api, { sinceRevision: 0 })
    expect(first.nextCursor).not.toBeNull()
    const cursor = first.nextCursor!

    executeOk(api, 2, [
      { type: 'transform-part', partId: 'part-a', position: { x: 3, y: 0, z: 0 } },
    ])

    let caught: unknown
    try {
      changes(api, { sinceRevision: 0, cursor })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe('stale-revision')

    // Restarting without the cursor succeeds at the new revision.
    const restarted = changes(api, { sinceRevision: 0 })
    expect(restarted.resyncRequired).toBe(false)
    expect(restarted.revision).toBe(3)
  })

  it('signals resync instead of leaking ids after project replacement', () => {
    const { api, session } = apiFor(fixture())
    executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 5, y: 0, z: 0 } },
    ])
    const before = changes(api, { sinceRevision: 0 })
    const oldGeneration = before.generation

    session.replaceDocument(replacementFixture())
    expect(session.revision).toBe(2)

    const replaced = changes(api, {
      sinceRevision: 0,
      generation: oldGeneration,
    })
    expectResyncShape(replaced, 'project-replaced', [
      'part-a',
      'part-b',
      'part-c',
      'part-a-f0',
      'clip-a',
      'g-root',
    ])
    expect(replaced.revision).toBe(2)
    expect(replaced.generation).not.toBe(oldGeneration)

    // Without the old token the pre-replacement revision is still unreachable.
    const untokened = changes(api, { sinceRevision: 0 })
    expect(untokened.resyncRequired).toBe(true)
    expect(untokened.reason).toBe('evicted-history')
    expect(JSON.stringify(untokened)).not.toContain('part-a')

    // The current revision of the new project reports an empty delta.
    const fresh = changes(api, {
      sinceRevision: 2,
      generation: replaced.generation,
    })
    expect(fresh.resyncRequired).toBe(false)
    expect(fresh.modifiedPartIds).toEqual([])
    expect(fresh.revision).toBe(2)
  })

  it('does not alias a reused revision from a different project instance', () => {
    const first = apiFor(fixture())
    executeOk(first.api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 5, y: 0, z: 0 } },
    ])
    const firstGeneration = changes(first.api, { sinceRevision: 1 }).generation

    // A fresh session/API for another project also sits at revision 0.
    const second = apiFor(replacementFixture())
    const aliased = changes(second.api, {
      sinceRevision: 0,
      generation: firstGeneration,
    })
    expectResyncShape(aliased, 'project-replaced', [
      'part-a',
      'part-b',
      'part-other',
    ])
    expect(aliased.generation).not.toBe(firstGeneration)

    // A future revision from the other lineage is an unknown-revision resync.
    const future = changes(second.api, { sinceRevision: 9 })
    expectResyncShape(future, 'unknown-revision')
  })

  it('evicts oldest entries past the entry cap and resyncs older deltas', () => {
    const { api, session } = apiFor(fixture())
    expect(MAX_CHANGE_JOURNAL_ENTRIES).toBe(128)
    for (let index = 0; index < MAX_CHANGE_JOURNAL_ENTRIES + 4; index += 1) {
      const result = executeOk(api, index, [
        {
          type: 'transform-part',
          partId: 'part-a',
          position: { x: index % 2 === 0 ? 1 : 2, y: 0, z: 0 },
        },
      ])
      expect(result.ok).toBe(true)
    }
    expect(session.revision).toBe(MAX_CHANGE_JOURNAL_ENTRIES + 4)

    const evicted = changes(api, { sinceRevision: 0 })
    expectResyncShape(evicted, 'evicted-history', ['part-a'])

    // The newest step is still inside the journal.
    const recent = changes(api, {
      sinceRevision: session.revision - 1,
      generation: evicted.generation,
    })
    expect(recent.resyncRequired).toBe(false)
    expect(recent.modifiedPartIds).toEqual(['part-a'])

    // And the current revision is an empty delta.
    expect(
      changes(api, { sinceRevision: session.revision }).resyncRequired,
    ).toBe(false)
  })

  it('returns resync for a cursor whose history was evicted', () => {
    const { api, session } = apiFor(fixture())
    executeOk(
      api,
      0,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 0, z: 0 },
      })),
    )
    executeOk(
      api,
      1,
      Array.from({ length: 40 }, (_, i) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: i, y: 5, z: 0 },
      })),
    )
    const first = changes(api, { sinceRevision: 0 })
    expect(first.nextCursor).not.toBeNull()
    const cursor = first.nextCursor!

    // Push the journal past the entry cap so sinceRevision 0 is evicted.
    let revision = session.revision
    for (let index = 0; index < MAX_CHANGE_JOURNAL_ENTRIES + 2; index += 1) {
      executeOk(api, revision, [
        {
          type: 'transform-part',
          partId: 'part-a',
          position: { x: index % 2 === 0 ? 1 : 2, y: 0, z: 0 },
        },
      ])
      revision += 1
    }

    const afterEviction = changes(api, { sinceRevision: 0, cursor })
    expectResyncShape(afterEviction, 'evicted-history', ['part-box'])
  })

  it('invalidates scope when one entry exceeds the per-entry byte cap', () => {
    const { api, session } = apiFor(fixture())
    expect(MAX_CHANGE_ENTRY_BYTES).toBe(64 * 1024)

    const longId = (prefix: string, index: number): string =>
      `${prefix}-${index}-${'x'.repeat(400)}`
    const bigPart = createPart({
      id: 'part-big',
      name: 'Big',
      mesh: {
        vertices: [
          { id: 'part-big-v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'part-big-v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'part-big-v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: Array.from({ length: 220 }, (_, index) =>
          face(longId('face-big', index), false),
        ).map((f) => ({
          ...f,
          vertexIds: ['part-big-v0', 'part-big-v1', 'part-big-v2'],
        })),
      },
    })
    session.apply((document) => ({
      ...document,
      parts: [...document.parts, bigPart],
    }))
    expect(session.revision).toBe(1)

    // The oversized entry cannot be expressed within bounds: older deltas
    // resync rather than returning a truncated id list.
    const evicted = changes(api, { sinceRevision: 0 })
    expectResyncShape(evicted, 'evicted-history', ['part-big'])
    const current = changes(api, { sinceRevision: 1 })
    expect(current.resyncRequired).toBe(false)
    expect(current.createdPartIds).toEqual([])
  })

  it('evicts by total journal bytes before the entry cap', () => {
    const { api, session } = apiFor(fixture())
    expect(MAX_CHANGE_JOURNAL_BYTES).toBe(256 * 1024)

    const longFaceId = (batch: number, index: number): string =>
      `face-${batch}-${index}-${'y'.repeat(120)}`
    const makePart = (batch: number): PartRecord =>
      createPart({
        id: `part-batch-${batch}`,
        name: `Batch ${batch}`,
        mesh: {
          vertices: [
            { id: `part-batch-${batch}-v0`, position: { x: 0, y: 0, z: 0 } },
            { id: `part-batch-${batch}-v1`, position: { x: 1, y: 0, z: 0 } },
            { id: `part-batch-${batch}-v2`, position: { x: 0, y: 1, z: 0 } },
          ],
          faces: Array.from({ length: 90 }, (_, index) => ({
            ...face(longFaceId(batch, index), false),
            vertexIds: [
              `part-batch-${batch}-v0`,
              `part-batch-${batch}-v1`,
              `part-batch-${batch}-v2`,
            ],
          })),
        },
      })

    // Each entry is ~13 KB of face ids: under the per-entry cap, but ten of
    // them exceed the total byte cap long before 128 entries accumulate.
    for (let batch = 0; batch < 24; batch += 1) {
      const next = makePart(batch)
      session.apply((document) => ({
        ...document,
        parts: [...document.parts, next],
      }))
    }
    expect(session.revision).toBe(24)

    const evicted = changes(api, { sinceRevision: 0 })
    expectResyncShape(evicted, 'evicted-history', ['part-batch-0'])

    const recent = changes(api, { sinceRevision: 23 })
    expect(recent.resyncRequired).toBe(false)
    expect(recent.createdPartIds).toEqual(['part-batch-23'])
  })

  it('keeps queries read-only: revision and journal do not move', () => {
    const { api, session } = apiFor(fixture())
    executeOk(api, 0, [
      { type: 'transform-part', partId: 'part-a', position: { x: 5, y: 0, z: 0 } },
    ])
    const revisionBefore = session.revision
    const first = changes(api, { sinceRevision: 0 })
    const second = changes(api, { sinceRevision: 0 })
    expect(second).toEqual(first)
    expect(session.revision).toBe(revisionBefore)

    executeOk(api, 1, [
      { type: 'transform-part', partId: 'part-b', position: { x: 0, y: 2, z: 0 } },
    ])
    const delta = changes(api, { sinceRevision: 0 })
    expect(delta.modifiedPartIds).toEqual(['part-a', 'part-b'])
  })

  it('leaves the no-argument inspection unchanged', () => {
    const { api } = apiFor(fixture())
    const full = api.inspect()
    expect(full.revision).toBe(0)
    expect(full.parts.map((row) => row.id)).toEqual(['part-a', 'part-b', 'part-c'])
    expect(full.faces).toHaveLength(6)
  })

  it('rejects malformed changes queries as invalid-arguments', () => {
    const { api } = apiFor(fixture())
    const malformed: unknown[] = [
      { kind: 'changes' },
      { kind: 'changes', sinceRevision: -1 },
      { kind: 'changes', sinceRevision: 1.5 },
      { kind: 'changes', sinceRevision: Number.MAX_SAFE_INTEGER + 1 },
      { kind: 'changes', sinceRevision: '0' },
      { kind: 'changes', sinceRevision: 0, generation: '' },
      { kind: 'changes', sinceRevision: 0, generation: '   ' },
      { kind: 'changes', sinceRevision: 0, generation: 7 },
      { kind: 'changes', sinceRevision: 0, faceId: 'part-a-f0' },
      { kind: 'changes', sinceRevision: 0, cursor: { revision: 0, offset: 0 } },
      { kind: 'changes', sinceRevision: 0, cursor: { revision: -1, offset: 1 } },
      { kind: 'changes', sinceRevision: 0, cursor: 'next' },
    ]
    for (const query of malformed) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
      let caught: unknown
      try {
        api.inspectDetails(query)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(InspectionError)
      expect((caught as InspectionError).code).toBe('invalid-arguments')
    }

    // A cursor offset outside the (empty) result set is invalid-arguments.
    let caught: unknown
    try {
      changes(api, { sinceRevision: 0, cursor: { revision: 0, offset: 3 } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe('invalid-arguments')
  })

  it('resyncs (does not throw) for future and unknown-generation revisions', () => {
    const { api } = apiFor(fixture())
    const future = changes(api, { sinceRevision: 42 })
    expectResyncShape(future, 'unknown-revision', ['part-a'])
    const unknownGeneration = changes(api, {
      sinceRevision: 0,
      generation: 'some-other-project',
    })
    expectResyncShape(unknownGeneration, 'project-replaced', ['part-a'])
  })
})
