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
  MAX_COMPACT_RESULT_BYTES,
  MAX_COMPACT_RESULT_IDS_PER_LIST,
  type EditBatchSuccess,
  type SceneSummaryTotals,
  type SummaryInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const TEXTURE_ID = 'compact-tex'

function texture(ownerPartId = 'part-a'): TextureRecord {
  return {
    id: TEXTURE_ID,
    ownerPartId,
    width: 1,
    height: 1,
    pixels: Uint8Array.of(0, 0, 0, 255),
  }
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

function part(
  id: string,
  parentGroupId: string | null,
  faceCount: number,
): PartRecord {
  const faces: Face[] = []
  for (let index = 0; index < faceCount; index += 1) {
    faces.push(face(`${id}-f${index}`, id === 'part-a' && index === 0))
  }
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

/** part-a: 2 faces (1 paintable); part-b: 1; part-c: 3; 1 group; 1 clip. */
function fixture(): ProjectDocument {
  return createProject({
    id: 'p-compact',
    name: 'Compact',
    groups: [group('g-root')],
    parts: [
      part('part-a', 'g-root', 2),
      part('part-b', 'g-root', 1),
      part('part-c', null, 3),
    ],
    textures: [texture()],
    clips: [{ id: 'clip-a', name: 'A', endFrame: 24, loop: false, tracks: [] }],
  })
}

function apiFor(document: ProjectDocument): {
  api: LiveEditorApi
  session: EditorSession
} {
  const session = new EditorSession(document)
  return { api: createLiveEditorApi({ session }), session }
}

function summary(api: LiveEditorApi): SummaryInspectionResult {
  return api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
}

function totals(api: LiveEditorApi): SceneSummaryTotals {
  return summary(api).totals
}

function executeOk(
  api: LiveEditorApi,
  batch: Record<string, unknown>,
): EditBatchSuccess {
  const result = api.execute(batch)
  if (!result.ok) {
    throw new Error(`expected success, got ${JSON.stringify(result)}`)
  }
  return result
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/**
 * The compact counts must reconcile exactly with the summary totals taken
 * before and after the batch: after-before == added-removed per entity, and
 * the compact `totals`/`revision` equal the post-batch summary's.
 */
function expectReconciles(
  api: LiveEditorApi,
  before: SceneSummaryTotals,
  result: EditBatchSuccess,
): void {
  expect(result.compact).toBeDefined()
  const compact = result.compact!
  const after = summary(api)

  expect(compact.revision).toBe(result.revision)
  expect(compact.revision).toBe(after.revision)
  expect(compact.totals).toEqual(after.totals)
  expect(compact.added.partCount - compact.removed.partCount).toBe(
    after.totals.partCount - before.partCount,
  )
  expect(compact.added.groupCount - compact.removed.groupCount).toBe(
    after.totals.groupCount - before.groupCount,
  )
  expect(compact.added.clipCount - compact.removed.clipCount).toBe(
    after.totals.clipCount - before.clipCount,
  )
  expect(compact.added.faceCount - compact.removed.faceCount).toBe(
    after.totals.faceCount - before.faceCount,
  )
  expect(compact.faceDelta).toBe(after.totals.faceCount - before.faceCount)
  expect(compact.faceDelta).toBe(
    compact.added.faceCount - compact.removed.faceCount,
  )
  if (!compact.truncated) {
    expect(compact.createdPartIds).toHaveLength(compact.added.partCount)
    expect(compact.removedPartIds).toHaveLength(compact.removed.partCount)
    expect(compact.createdGroupIds).toHaveLength(compact.added.groupCount)
    expect(compact.removedGroupIds).toHaveLength(compact.removed.groupCount)
    expect(compact.createdClipIds).toHaveLength(compact.added.clipCount)
    expect(compact.removedClipIds).toHaveLength(compact.removed.clipCount)
  }
  for (const list of [
    compact.createdPartIds,
    compact.createdGroupIds,
    compact.createdClipIds,
    compact.removedPartIds,
    compact.removedGroupIds,
    compact.removedClipIds,
    compact.modifiedPartIds,
    compact.modifiedGroupIds,
    compact.modifiedClipIds,
  ]) {
    expect(list.length).toBeLessThanOrEqual(MAX_COMPACT_RESULT_IDS_PER_LIST)
  }
}

const ZERO_COUNTS = { partCount: 0, groupCount: 0, faceCount: 0, clipCount: 0 }

describe('compact edit-batch result', () => {
  it('reports added parts with created ids and a signed face delta', () => {
    const { api } = apiFor(fixture())
    const before = totals(api)

    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 2, y: 0, z: 0 },
        },
      ],
    })

    expectReconciles(api, before, result)
    expect(result.affected.partIds).toEqual([
      'part-box-r0-0',
      'part-box-r0-1',
    ])
    expect(result.compact).toMatchObject({
      revision: 1,
      createdPartIds: ['part-box-r0-0', 'part-box-r0-1'],
      createdGroupIds: [],
      createdClipIds: [],
      removedPartIds: [],
      removedGroupIds: [],
      removedClipIds: [],
      added: { ...ZERO_COUNTS, partCount: 2, faceCount: 12 },
      removed: ZERO_COUNTS,
      faceDelta: 12,
      truncated: false,
    })
    expect(result.compact!.totals).toEqual({
      partCount: 5,
      groupCount: 1,
      faceCount: before.faceCount + 12,
      paintableFaceCount: before.paintableFaceCount,
      clipCount: 1,
      materialCount: 0,
    })
  })

  it('reports removed parts from a delete', () => {
    const { api } = apiFor(fixture())
    const before = totals(api)

    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [{ type: 'delete-part', partId: 'part-b' }],
    })

    expectReconciles(api, before, result)
    expect(result.compact).toMatchObject({
      createdPartIds: [],
      removedPartIds: ['part-b'],
      added: ZERO_COUNTS,
      removed: { ...ZERO_COUNTS, partCount: 1, faceCount: 1 },
      faceDelta: -1,
      truncated: false,
    })
  })

  it('reports duplicated parts and their faces', () => {
    const { api } = apiFor(fixture())
    const before = totals(api)

    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [
        {
          type: 'duplicate-part',
          partId: 'part-c',
          newPartId: 'part-c-copy',
        },
      ],
    })

    expectReconciles(api, before, result)
    expect(result.compact).toMatchObject({
      createdPartIds: ['part-c-copy'],
      removedPartIds: [],
      added: { ...ZERO_COUNTS, partCount: 1, faceCount: 3 },
      removed: ZERO_COUNTS,
      faceDelta: 3,
      truncated: false,
    })
  })

  it('reconciles a mixed batch from the applied diff, not the commands', () => {
    const { api, session } = apiFor(fixture())
    const before = totals(api)

    // The temp box (command 6) is deleted again by command 7, so it must
    // appear in neither created nor removed lists and contribute no counts:
    // a per-command estimate would wrongly report it.
    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [
        { type: 'create-group', groupId: 'g-new', name: 'New' },
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
          parentGroupId: 'g-new',
        },
        {
          type: 'duplicate-part',
          partId: 'part-c',
          newPartId: 'part-c-copy',
        },
        { type: 'delete-part', partId: 'part-b' },
        { type: 'create-clip', clipId: 'clip-new', name: 'New clip' },
        {
          type: 'transform-part',
          partId: 'part-a',
          position: { x: 5, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 9, y: 0, z: 0 },
        },
        { type: 'delete-part', partId: 'part-box-r0-6' },
      ],
    })

    expectReconciles(api, before, result)
    expect(result.compact).toMatchObject({
      // After-document order: the duplicate lands after its source part-c,
      // ahead of the appended box.
      createdPartIds: ['part-c-copy', 'part-box-r0-1'],
      createdGroupIds: ['g-new'],
      createdClipIds: ['clip-new'],
      removedPartIds: ['part-b'],
      removedGroupIds: [],
      removedClipIds: [],
      added: { partCount: 2, groupCount: 1, faceCount: 9, clipCount: 1 },
      removed: { partCount: 1, groupCount: 0, faceCount: 1, clipCount: 0 },
      faceDelta: 8,
      truncated: false,
    })
    expect(result.compact!.createdPartIds).not.toContain('part-box-r0-6')
    expect(result.compact!.removedPartIds).not.toContain('part-box-r0-6')

    // Still exactly one Undo step for the whole mixed batch.
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(totals(api)).toEqual(before)
  })

  it('reports zero counts and the unchanged revision for a no-op batch', () => {
    const { api, session } = apiFor(fixture())
    const before = totals(api)
    expect(session.canUndo).toBe(false)

    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'x', factor: 1 },
      ],
    })

    expectReconciles(api, before, result)
    expect(result.revision).toBe(0)
    expect(result.affected).toEqual({ partIds: [], faceIds: [] })
    expect(result.compact).toMatchObject({
      revision: 0,
      journalAvailable: false,
      createdPartIds: [],
      removedPartIds: [],
      added: ZERO_COUNTS,
      removed: ZERO_COUNTS,
      faceDelta: 0,
      truncated: false,
      totals: before,
    })
    expect(session.canUndo).toBe(false)
  })

  it('includes journal-backed modified ids and does not leak them into a later no-op', () => {
    const { api } = apiFor(fixture())
    const changed = executeOk(api, {
      dslVersion: 1, baseRevision: 0, includeCompactResult: true,
      commands: [{ type: 'transform-part', partId: 'part-a', position: { x: 3, y: 0, z: 0 } }],
    })
    expect(changed.compact).toMatchObject({
      journalAvailable: true,
      modifiedPartIds: ['part-a'],
      modifiedGroupIds: [],
      modifiedClipIds: [],
    })

    const noop = executeOk(api, {
      dslVersion: 1, baseRevision: 1, includeCompactResult: true,
      commands: [{ type: 'resize-part', partId: 'part-a', axis: 'x', factor: 1 }],
    })
    expect(noop.revision).toBe(1)
    expect(noop.compact).toMatchObject({
      journalAvailable: false,
      modifiedPartIds: [],
      modifiedGroupIds: [],
      modifiedClipIds: [],
    })
  })

  it('bounds journal-backed modified ids under the shared row cap', () => {
    const base = fixture()
    const manyParts = createProject({
      ...base,
      textures: [],
      parts: Array.from({ length: MAX_COMPACT_RESULT_IDS_PER_LIST }, (_, index) =>
        part(`many-${index}-${'x'.repeat(80)}`, null, 1)),
    })
    const { api } = apiFor(manyParts)
    const result = executeOk(api, {
      dslVersion: 1, baseRevision: 0, includeCompactResult: true,
      commands: manyParts.parts.map((record, index) => ({
        type: 'transform-part', partId: record.id,
        position: { x: index + 1, y: 0, z: 0 },
      })),
    })
    expect(result.compact?.journalAvailable).toBe(true)
    expect(result.compact?.modifiedPartIds.length).toBeLessThan(MAX_COMPACT_RESULT_IDS_PER_LIST)
    expect(result.compact?.truncated).toBe(true)
  })

  it('bounds created-id lists, flags truncation and keeps counts exact', () => {
    const { api } = apiFor(fixture())
    const before = totals(api)
    const commands = Array.from({ length: 64 }, (_, index) => ({
      type: 'duplicate-part',
      partId: 'part-c',
      newPartId: `copy-${index}-${'x'.repeat(80)}`,
    }))

    const result = executeOk(api, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands,
    })

    expectReconciles(api, before, result)
    const compact = result.compact!
    expect(compact.truncated).toBe(true)
    expect(compact.createdPartIds.length).toBeGreaterThan(0)
    expect(compact.createdPartIds.length).toBeLessThan(64)
    // Duplicates land after the source, so document order is newest first.
    expect(compact.createdPartIds[0]).toBe(commands[63].newPartId)
    // Counts stay exact even though the id list is capped.
    expect(compact.added).toEqual({
      ...ZERO_COUNTS,
      partCount: 64,
      faceCount: 64 * 3,
    })
    // Serialized id lists stay inside the shared page-byte budget.
    const idBytes =
      utf8Bytes(compact.createdPartIds) +
      utf8Bytes(compact.createdGroupIds) +
      utf8Bytes(compact.createdClipIds) +
      utf8Bytes(compact.removedPartIds) +
      utf8Bytes(compact.removedGroupIds) +
      utf8Bytes(compact.removedClipIds)
    expect(idBytes).toBeLessThanOrEqual(MAX_COMPACT_RESULT_BYTES + 32)
  })

  it('returns detailed failures with no compact counts and leaves the document unchanged', () => {
    const { api, session } = apiFor(fixture())
    const before = totals(api)
    const beforeRevision = session.revision

    const rejected = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [{ type: 'delete-part', partId: 'part-missing' }],
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.code).toBe('invalid-batch')
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[0].partId',
          field: 'partId',
        }),
      )
    }
    expect('compact' in rejected).toBe(false)
    expect(totals(api)).toEqual(before)
    expect(session.revision).toBe(beforeRevision)
    expect(session.canUndo).toBe(false)

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 99,
      includeCompactResult: true,
      commands: [{ type: 'delete-part', partId: 'part-b' }],
    })
    expect(stale).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: beforeRevision,
      issues: [],
    })
    expect('compact' in stale).toBe(false)
    expect(totals(api)).toEqual(before)
  })

  it('rejects a non-boolean opt-in without touching the document', () => {
    const { api } = apiFor(fixture())
    const before = totals(api)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: 'yes',
      commands: [{ type: 'delete-part', partId: 'part-b' }],
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('invalid-batch')
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-compact-result',
          path: 'includeCompactResult',
          commandIndex: null,
          field: 'includeCompactResult',
        }),
      )
    }
    expect(totals(api)).toEqual(before)
  })

  it('keeps the legacy success shape byte-identical when the opt-in is absent or false', () => {
    const commands = [
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0, z: 0 },
      },
    ]
    const legacyApi = apiFor(fixture()).api
    const falseApi = apiFor(fixture()).api
    const compactApi = apiFor(fixture()).api

    const legacy = executeOk(legacyApi, {
      dslVersion: 1,
      baseRevision: 0,
      commands,
    })
    const optedOut = executeOk(falseApi, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: false,
      commands,
    })
    const optedIn = executeOk(compactApi, {
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands,
    })

    expect(JSON.stringify(optedOut)).toBe(JSON.stringify(legacy))
    expect(Object.keys(legacy)).toEqual([
      'ok',
      'revision',
      'affected',
      'label',
    ])
    expect('compact' in legacy).toBe(false)
    expect('compact' in optedOut).toBe(false)
    // Opting in adds the compact block without changing the legacy fields.
    expect(optedIn.revision).toBe(legacy.revision)
    expect(optedIn.affected).toEqual(legacy.affected)
    expect(optedIn.label).toBe(legacy.label)
    expect(optedIn.compact).toBeDefined()
  })

  it('demo: adds twelve parts, chains the returned revision and reconciles against the summary only', () => {
    const { api } = apiFor(createProject({ id: 'p-demo', name: 'Demo' }))
    const before = totals(api)

    const added = executeOk(api, {
      dslVersion: 1,
      baseRevision: summary(api).revision,
      includeCompactResult: true,
      commands: Array.from({ length: 12 }, (_, index) => ({
        type: 'add-part',
        primitive: 'box',
        position: { x: index * 2, y: 0, z: 0 },
      })),
    })

    expect(added.revision).toBe(1)
    expectReconciles(api, before, added)
    expect(added.compact).toMatchObject({
      createdPartIds: Array.from(
        { length: 12 },
        (_, index) => `part-box-r0-${index}`,
      ),
      added: { ...ZERO_COUNTS, partCount: 12, faceCount: 72 },
      faceDelta: 72,
      truncated: false,
    })
    expect(totals(api)).toEqual({
      partCount: 12,
      groupCount: 0,
      faceCount: 72,
      paintableFaceCount: 0,
      clipCount: 0,
      materialCount: 0,
    })

    // Chain the returned revision straight into the next edit.
    const moved = executeOk(api, {
      dslVersion: 1,
      baseRevision: added.revision,
      includeCompactResult: true,
      commands: [
        {
          type: 'transform-part',
          partId: added.compact!.createdPartIds[0],
          position: { x: 100, y: 0, z: 0 },
        },
      ],
    })
    expect(moved.revision).toBe(2)
    expect(moved.compact).toMatchObject({
      revision: 2,
      added: ZERO_COUNTS,
      removed: ZERO_COUNTS,
      faceDelta: 0,
      totals: {
        partCount: 12,
        groupCount: 0,
        faceCount: 72,
        paintableFaceCount: 0,
        clipCount: 0,
        materialCount: 0,
      },
    })
    expect(summary(api).revision).toBe(2)
  })

  it('also flows through the asynchronous execute path', async () => {
    const { api } = apiFor(fixture())
    const before = totals(api)

    const result = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      includeCompactResult: true,
      commands: [{ type: 'delete-part', partId: 'part-b' }],
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expectReconciles(api, before, result)
      expect(result.compact).toMatchObject({
        removedPartIds: ['part-b'],
        removed: { ...ZERO_COUNTS, partCount: 1, faceCount: 1 },
        faceDelta: -1,
      })
    }
  })
})
