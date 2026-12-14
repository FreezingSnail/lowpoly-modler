import { describe, expect, it, vi } from 'vitest'

import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { buildGeneratedApplyEditsSchema } from './editBatchDeclarations'
import {
  MAX_BATCH_CHUNKS,
  MAX_BATCH_COMMANDS,
  type EditBatchChunk,
  type EditBatchPreflightResult,
  type EditBatchResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

function boxPart(id: string) {
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: IDENTITY_ROTATION,
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function baseDocument(): ProjectDocument {
  return createProject({
    id: 'transaction-project',
    name: 'Transaction',
    parts: [boxPart('source')],
  })
}

function setup() {
  const session = new EditorSession(baseDocument())
  const getSelection = vi.fn(() => ({
    partIds: [],
    groupIds: [],
    faceIds: [],
  }))
  const api = createLiveEditorApi({
    session,
    getSelection,
    getPartViewState: () =>
      createPartViewState({ hiddenPartIds: [], lockedPartIds: [] }),
  })
  return { api, session, getSelection }
}

function transaction(baseRevision: number, chunks: EditBatchChunk[], label?: string) {
  return {
    dslVersion: 1 as const,
    baseRevision,
    chunks,
    ...(label === undefined ? {} : { label }),
  }
}

function apply(
  api: LiveEditorApi,
  baseRevision: number,
  chunks: EditBatchChunk[],
  label?: string,
): EditBatchResult {
  return api.execute(transaction(baseRevision, chunks, label))
}

function preflight(
  api: LiveEditorApi,
  baseRevision: number,
  chunks: EditBatchChunk[],
): EditBatchPreflightResult {
  return api.inspectDetails({
    kind: 'edit-batch-preflight',
    baseRevision,
    chunks,
  }) as EditBatchPreflightResult
}

function addParts(count: number, positionZ = 0) {
  return Array.from({ length: count }, (_, index) => ({
    type: 'add-part' as const,
    primitive: 'box' as const,
    position: { x: index, y: 0, z: positionZ },
  }))
}

function partIds(document: ProjectDocument) {
  return document.parts.map((part) => part.id)
}

describe('multi-chunk edit transactions', () => {
  it('commits the 68-command construction as one revision and one undo step', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const chunks: EditBatchChunk[] = [
      { commands: addParts(64) },
      {
        commands: [
          { type: 'transform-part', partId: 'source', position: { x: 9, y: 0, z: 0 } },
          { type: 'create-group', groupId: 'relay-bank', name: 'Relay Bank' },
          {
            type: 'add-part',
            primitive: 'box',
            partId: 'bridge-part',
            position: { x: 2, y: 0, z: 0 },
            parentGroupId: 'relay-bank',
          },
          { type: 'resize-part', partId: 'bridge-part', axis: 'y', factor: 2 },
        ],
      },
    ]

    const result = apply(api, revision, chunks, 'relay construction')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(revision + 1)
    expect(result.label).toBe('relay construction')
    expect(session.revision).toBe(revision + 1)
    expect(session.document.parts).toHaveLength(66)
    expect(session.canUndo).toBe(true)

    // Cross-chunk addressing: chunk 1 targets the source, created ids and
    // groups introduced by chunk 0 and by its own earlier commands.
    const document = session.document
    expect(document.parts.find((part) => part.id === 'source')?.position).toEqual({
      x: 9,
      y: 0,
      z: 0,
    })
    expect(document.groups.map((group) => group.id)).toContain('relay-bank')
    expect(document.parts.find((part) => part.id === 'bridge-part')?.parentGroupId).toBe(
      'relay-bank',
    )
    expect(document.parts.find((part) => part.id === 'bridge-part')?.scale.y).toBe(2)

    // Generated ids use the global command index, so they never collide
    // across the chunk boundary and a chunk-local index is never reused.
    const ids = partIds(document)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain('part-box-r0-0')
    expect(ids).toContain('part-box-r0-63')
    expect(ids).not.toContain('part-box-r0-64')

    // Exactly one history step: one undo restores the original document.
    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(revision + 2)
    expect(session.document).toBe(before)
    expect(session.canRedo).toBe(true)
  })

  it('commits the 66-command construction with two full chunks in budget', () => {
    const { api, session } = setup()
    const revision = session.revision
    const chunks = [{ commands: addParts(64) }, { commands: addParts(2, 3) }]

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(revision + 1)
    expect(session.document.parts).toHaveLength(67)

    const ids = partIds(session.document)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(
      expect.arrayContaining([
        'part-box-r0-64',
        'part-box-r0-65',
      ]),
    )
  })

  it('plans and commits two full chunks with shared aggregate accounting', () => {
    const { api, session } = setup()
    const revision = session.revision
    const chunks = [
      { commands: addParts(MAX_BATCH_COMMANDS) },
      { commands: addParts(MAX_BATCH_COMMANDS, 4) },
    ]

    const preview = preflight(api, revision, chunks)
    expect(preview.kind).toBe('edit-batch-preflight')
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.complete).toBe(true)
    expect(preview.commandCount).toBe(MAX_BATCH_COMMANDS * 2)
    expect(preview.chunkCount).toBe(2)
    expect(preview.limits.maxChunks).toBe(MAX_BATCH_CHUNKS)
    expect(preview.planned.partCount).toBe(129)
    expect(preview.expansion).toEqual({
      generatedParts: 128,
      generatedFaces: 768,
      generatedVertices: 1024,
      work: 1920,
    })
    expect(preview.affected.partCount).toBe(128)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(revision + 1)
    expect(session.document.parts).toHaveLength(129)
    expect(result.affected.partIds).toHaveLength(128)
  })

  it('shares the generated-parts expansion budget across chunks', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const array = (prefix: string, count: number) => ({
      type: 'linear-array' as const,
      partId: 'source',
      offset: { x: 1, y: 0, z: 0 },
      count,
      idPrefix: prefix,
      includeSource: false,
    })
    const chunks: EditBatchChunk[] = [
      { commands: [array('row-a', 256)] },
      { commands: [array('row-b', 256)] },
      { commands: [array('row-c', 1)] },
    ]

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'chunks[2].commands[0].count',
        commandIndex: 2,
      }),
    ])
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)

    const preview = preflight(api, revision, chunks)
    expect(preview.ok).toBe(false)
    if (preview.ok) return
    expect(preview.issues).toEqual(result.issues)
  })

  it('shares the modifier-work budget across chunks and rolls back every chunk', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const smooth = {
      type: 'smooth-part' as const,
      partId: 'source',
      iterations: 16,
      strength: 0.5,
    }
    const chunks = [
      { commands: Array.from({ length: MAX_BATCH_COMMANDS }, () => ({ ...smooth })) },
      { commands: [{ ...smooth }] },
    ]

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('invalid-batch')
    expect(result.revision).toBe(revision)
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'chunks[1].commands[0].iterations',
        commandIndex: MAX_BATCH_COMMANDS,
        field: 'iterations',
      }),
    ])
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)

    const preview = preflight(api, revision, chunks)
    expect(preview.ok).toBe(false)
    if (preview.ok) return
    expect(preview.issues).toEqual(result.issues)
    expect(preview.chunkCount).toBe(2)
    expect(session.document).toBe(before)
  })

  it('rejects a bad final command without a partial commit', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const chunks: EditBatchChunk[] = [
      { commands: addParts(2) },
      {
        commands: [
          { type: 'create-group', groupId: 'late-group', name: 'Late Group' },
          { type: 'not-a-command' } as unknown as EditBatchChunk['commands'][number],
        ],
      },
    ]

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('invalid-batch')
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'unknown-command',
        path: 'chunks[1].commands[1].type',
        commandIndex: 3,
        field: 'type',
      }),
    ])
    expect(session.revision).toBe(revision)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('reports stale, busy and repeated delivery without duplicate commits', () => {
    const { api, session } = setup()
    const chunks = [{ commands: addParts(64) }, { commands: addParts(4) }]

    // Advance past revision 0 so an older pin is a valid revision value.
    expect(apply(api, session.revision, [{ commands: addParts(1) }]).ok).toBe(true)
    const revision = session.revision

    const stale = apply(api, revision - 1, chunks)
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.code).toBe('stale-revision')
      expect(stale.issues).toEqual([])
    }
    expect(session.revision).toBe(revision)

    const stalePreview = preflight(api, revision - 1, chunks)
    expect(stalePreview.ok).toBe(false)
    if (!stalePreview.ok) {
      expect(stalePreview.code).toBe('stale-revision')
      expect(stalePreview.issues).toEqual([])
      expect(stalePreview.revision).toBe(revision)
    }

    session.begin()
    const busy = apply(api, revision, chunks)
    expect(busy.ok).toBe(false)
    if (!busy.ok) {
      expect(busy.issues).toEqual([
        expect.objectContaining({ code: 'editor-busy', path: '$' }),
      ])
    }
    const busyPreview = preflight(api, revision, chunks)
    expect(busyPreview.ok).toBe(false)
    if (!busyPreview.ok) {
      expect(busyPreview.issues).toEqual([
        expect.objectContaining({ code: 'editor-busy', path: '$' }),
      ])
    }
    session.cancel()

    const first = apply(api, revision, chunks)
    expect(first.ok).toBe(true)
    expect(session.revision).toBe(revision + 1)
    const partsAfterFirst = session.document.parts.length

    const repeated = apply(api, revision, chunks)
    expect(repeated.ok).toBe(false)
    if (!repeated.ok) {
      expect(repeated.code).toBe('stale-revision')
      expect(repeated.issues).toEqual([])
    }
    expect(session.revision).toBe(revision + 1)
    expect(session.document.parts).toHaveLength(partsAfterFirst)
  })

  it('rejects worker-only commands before dispatch with a chunk path', () => {
    const { api, session } = setup()
    const revision = session.revision
    const before = session.document
    const chunks: EditBatchChunk[] = [
      {
        commands: [
          {
            type: 'add-part',
            primitive: 'box',
            partId: 'weld-target',
            position: { x: 2, y: 0, z: 0 },
          },
        ],
      },
      {
        commands: [
          {
            type: 'weld-parts',
            partIds: ['source', 'weld-target'],
            destinationId: 'source',
          },
        ],
      },
    ]

    const result = apply(api, revision, chunks)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'weld-async-required',
        path: 'chunks[1].commands[0].type',
        commandIndex: 1,
      }),
    ])
    expect(session.document).toBe(before)

    const preview = preflight(api, revision, chunks)
    expect(preview.ok).toBe(false)
    if (preview.ok) return
    expect(preview.unsupported).toEqual([
      {
        index: 1,
        type: 'weld-parts',
        reason: 'worker-only',
        path: 'chunks[1].commands[0].type',
      },
    ])
    expect(preview.issues).toEqual(result.issues)
  })

  it('validates chunk bounds and mutually exclusive envelope fields', () => {
    const { api, session } = setup()
    const revision = session.revision

    const emptyChunks = api.execute({
      dslVersion: 1,
      baseRevision: revision,
      chunks: [],
    })
    expect(emptyChunks.ok).toBe(false)
    if (!emptyChunks.ok) {
      expect(emptyChunks.issues).toEqual([
        expect.objectContaining({ code: 'empty-batch', path: 'chunks' }),
      ])
    }

    const oversizedChunk = api.execute({
      dslVersion: 1,
      baseRevision: revision,
      chunks: [{ commands: addParts(MAX_BATCH_COMMANDS + 1) }],
    })
    expect(oversizedChunk.ok).toBe(false)
    if (!oversizedChunk.ok) {
      expect(oversizedChunk.issues).toEqual([
        expect.objectContaining({
          code: 'batch-too-large',
          path: 'chunks[0].commands',
        }),
      ])
    }

    const tooManyChunks = api.execute({
      dslVersion: 1,
      baseRevision: revision,
      chunks: Array.from({ length: MAX_BATCH_CHUNKS + 1 }, () => ({
        commands: addParts(1),
      })),
    })
    expect(tooManyChunks.ok).toBe(false)
    if (!tooManyChunks.ok) {
      expect(tooManyChunks.issues).toEqual([
        expect.objectContaining({ code: 'batch-too-large', path: 'chunks' }),
      ])
    }

    const both = api.execute({
      dslVersion: 1,
      baseRevision: revision,
      commands: addParts(1),
      chunks: [{ commands: addParts(1) }],
    })
    expect(both.ok).toBe(false)
    if (!both.ok) {
      expect(both.issues).toEqual([
        expect.objectContaining({ code: 'unknown-field', path: '$.commands' }),
      ])
    }

    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('supports the desktop async path and its cancellation gates', async () => {
    const { api, session } = setup()
    const revision = session.revision
    const chunks = [{ commands: addParts(2) }]

    const committed = await api.executeAsync(transaction(revision, chunks))
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.revision).toBe(revision + 1)
    expect(session.document.parts).toHaveLength(3)

    const beforeCancel = session.document
    const controller = new AbortController()
    controller.abort()
    const cancelled = await api.executeAsync(transaction(session.revision, chunks), {
      signal: controller.signal,
      deadlineAt: Date.now() + 60_000,
    })
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) {
      expect(cancelled.issues).toEqual([
        expect.objectContaining({ code: 'weld-cancelled', path: '$' }),
      ])
    }
    expect(session.document).toBe(beforeCancel)
    expect(session.revision).toBe(revision + 1)

    const timedOut = await api.executeAsync(transaction(session.revision, chunks), {
      deadlineAt: Date.now() - 1,
    })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) {
      expect(timedOut.issues).toEqual([
        expect.objectContaining({ code: 'weld-timeout', path: '$' }),
      ])
    }
    expect(session.document).toBe(beforeCancel)
    expect(session.revision).toBe(revision + 1)
  })

  it('publishes the transaction envelope in the generated apply schema', () => {
    const schema = buildGeneratedApplyEditsSchema() as {
      inputSchema: {
        required: string[]
        oneOf: unknown[]
        properties: {
          chunks: {
            minItems: number
            maxItems: number
            items: {
              required: string[]
              properties: { commands: { minItems: number; maxItems: number } }
            }
          }
        }
      }
    }
    expect(schema.inputSchema.required).toEqual(['dslVersion', 'baseRevision'])
    expect(schema.inputSchema.oneOf).toHaveLength(2)
    expect(schema.inputSchema.properties.chunks.maxItems).toBe(MAX_BATCH_CHUNKS)
    expect(schema.inputSchema.properties.chunks.items.required).toEqual(['commands'])
    expect(
      schema.inputSchema.properties.chunks.items.properties.commands.maxItems,
    ).toBe(MAX_BATCH_COMMANDS)
  })

  it('returns a compact diff for the whole transaction when requested', () => {
    const { api, session } = setup()
    const revision = session.revision
    const result = api.execute({
      dslVersion: 1,
      baseRevision: revision,
      chunks: [{ commands: addParts(2) }, { commands: addParts(1) }],
      includeCompactResult: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.compact?.createdPartIds).toHaveLength(3)
    expect(result.compact?.added.partCount).toBe(3)
    expect(result.compact?.totals.partCount).toBe(4)
  })
})
