import { describe, expect, it, vi } from 'vitest'

import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import {
  MAX_BATCH_COMMANDS,
  validateEditBatch,
  type EditBatchPreflightResult,
  type SummaryInspectionResult,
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

function rect(width: number, height: number) {
  return [
    { x: -width / 2, y: -height / 2 },
    { x: width / 2, y: -height / 2 },
    { x: width / 2, y: height / 2 },
    { x: -width / 2, y: height / 2 },
  ]
}

function baseDocument(): ProjectDocument {
  const texture: TextureRecord = {
    id: 'texture-small',
    ownerPartId: 'source',
    width: 4,
    height: 2,
    pixels: new Uint8Array(4 * 2 * 4),
  }
  return createProject({
    id: 'preflight-project',
    name: 'Preflight',
    parts: [boxPart('source')],
    textures: [texture],
  })
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const selection = { partIds: [], groupIds: [], faceIds: [] }
  const getSelection = vi.fn(() => selection)
  const api = createLiveEditorApi({
    session,
    getSelection,
    getPartViewState: () =>
      createPartViewState({ hiddenPartIds: [], lockedPartIds: [] }),
  })
  return { api, session, getSelection, selection }
}

function preflight(
  api: LiveEditorApi,
  baseRevision: number,
  commands: unknown[],
): EditBatchPreflightResult {
  return api.inspectDetails({
    kind: 'edit-batch-preflight',
    baseRevision,
    commands,
  }) as EditBatchPreflightResult
}

function envelope(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function issuesOf(result: ReturnType<LiveEditorApi['execute']>) {
  return result.ok ? [] : result.issues
}

describe('edit-batch-preflight', () => {
  it('accepts a corrected example command from validator repair guidance', () => {
    const document = baseDocument()
    const { api, session } = setup(document)
    const revision = session.revision
    const issues = validateEditBatch({
      dslVersion: 1,
      baseRevision: revision,
      commands: [{ type: 'add-box' }],
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].code).toBe('unknown-command')
    expect(issues[0].example).toBeTypeOf('string')
    const command = JSON.parse(issues[0].example as string) as unknown
    const result = preflight(api, revision, [command])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.complete).toBe(true)
    expect(result.commandCount).toBe(1)
  })

  it('reports planned costs for a mixed geometry, assembly and paint batch without mutating', () => {
    const document = baseDocument()
    const { api, session, getSelection } = setup(document)
    const revision = session.revision
    const commands = [
      {
        type: 'add-part',
        primitive: 'box',
        partId: 'gen-box',
        name: 'Generated Box',
        position: { x: 2, y: 0, z: 0 },
      },
      {
        type: 'linear-array',
        partId: 'source',
        offset: { x: 2, y: 0, z: 0 },
        count: 4,
        idPrefix: 'row',
      },
      { type: 'create-group', groupId: 'assembly', name: 'Assembly' },
      {
        type: 'recolor-faces',
        selector: { partId: 'source' },
        color: [10, 20, 30, 255],
      },
    ]

    const result = preflight(api, revision, commands)
    expect(result.kind).toBe('edit-batch-preflight')
    expect(result.ok).toBe(true)
    expect(result.revision).toBe(revision)
    if (!result.ok) return

    expect(result.complete).toBe(true)
    expect(result.commandCount).toBe(4)
    expect(result.limits.maxCommands).toBe(MAX_BATCH_COMMANDS)
    expect(result.before).toEqual({
      partCount: 1,
      groupCount: 0,
      faceCount: 6,
      vertexCount: 8,
      clipCount: 0,
      textureCount: 1,
      materialCount: 0,
      textureBytes: 4 * 2 * 4,
    })
    expect(result.planned.partCount).toBe(5)
    expect(result.planned.groupCount).toBe(1)
    expect(result.planned.faceCount).toBe(30)
    expect(result.planned.vertexCount).toBe(40)
    expect(result.expansion.generatedParts).toBe(4)
    expect(result.expansion.generatedFaces).toBe(24)
    expect(result.expansion.generatedVertices).toBe(32)
    expect(result.expansion.work).toBe(60)
    expect(result.affected).toEqual({
      partCount: 4,
      faceCount: 24,
      groupCount: 1,
      clipCount: 0,
      textureCount: expect.any(Number),
      materialCount: 0,
      cameraCount: 0,
      vertexCount: 0,
      sharedRigChanged: false,
    })

    // Read-only: document identity, revision, undo/redo and selection stay put.
    expect(session.document).toBe(document)
    expect(session.committedDocument).toBe(document)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(getSelection).not.toHaveBeenCalled()

    const applied = api.execute(envelope(revision, commands))
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const summary = api.inspectDetails({
      kind: 'summary',
    }) as SummaryInspectionResult
    expect(summary.totals.partCount).toBe(result.planned.partCount)
    expect(summary.totals.groupCount).toBe(result.planned.groupCount)
    expect(summary.totals.faceCount).toBe(result.planned.faceCount)
    expect(summary.totals.clipCount).toBe(result.planned.clipCount)
    expect(summary.totals.materialCount).toBe(result.planned.materialCount)
    const appliedTextureBytes = session.document.textures.reduce(
      (total, texture) => total + texture.width * texture.height * 4,
      0,
    )
    expect(result.planned.textureCount).toBe(session.document.textures.length)
    expect(result.planned.textureBytes).toBe(appliedTextureBytes)
    expect(applied.affected.partIds.length).toBe(result.affected.partCount)
    expect(applied.affected.faceIds.length).toBe(result.affected.faceCount)
    expect(applied.affected.groupIds?.length ?? 0).toBe(
      result.affected.groupCount,
    )
    expect(applied.affected.textureIds?.length ?? 0).toBe(
      result.affected.textureCount,
    )
  })

  it('accepts 64 commands and reports the same 65-command rejection as apply', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const resize = {
      type: 'resize-part',
      partId: 'source',
      axis: 'y',
      factor: 1,
    }
    const atLimit = Array.from({ length: MAX_BATCH_COMMANDS }, () => ({
      ...resize,
    }))

    const accepted = preflight(api, revision, atLimit)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) return
    expect(accepted.commandCount).toBe(MAX_BATCH_COMMANDS)
    expect(accepted.planned.partCount).toBe(1)

    const overLimit = [...atLimit, { ...resize }]
    const rejected = preflight(api, revision, overLimit)
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.complete).toBe(false)
    expect(rejected.code).toBe('invalid-batch')
    expect(rejected.issues).toEqual([
      expect.objectContaining({
        code: 'batch-too-large',
        path: 'commands',
      }),
    ])
    expect(issuesOf(api.execute(envelope(revision, overLimit)))).toEqual(
      rejected.issues,
    )

    // Demo: diagnose the observed 68-command relay before committing it.
    const relay = Array.from({ length: 68 }, () => ({ ...resize }))
    const relayRejected = preflight(api, revision, relay)
    expect(relayRejected.ok).toBe(false)
    if (!relayRejected.ok) {
      expect(relayRejected.commandCount).toBe(68)
      expect(relayRejected.issues).toEqual([
        expect.objectContaining({
          code: 'batch-too-large',
          path: 'commands',
          message: expect.stringContaining('received 68'),
        }),
      ])
    }
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('reports an empty batch with the same apply issue', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const rejected = preflight(api, revision, [])
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.issues).toEqual([
      expect.objectContaining({ code: 'empty-batch', path: 'commands' }),
    ])
    expect(issuesOf(api.execute(envelope(revision, [])))).toEqual(
      rejected.issues,
    )
  })

  it('reports invalid loft caps exactly like apply and leaves history untouched', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const stations = [
      { z: 0, points: rect(4, 3) },
      { z: 1, points: rect(3, 2) },
    ]
    const commands = [
      {
        type: 'loft-profile',
        position: { x: 0, y: 0, z: 0 },
        stations,
        caps: 'yes',
      },
    ]
    const rejected = preflight(api, revision, commands)
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.issues).toEqual([
      expect.objectContaining({
        code: 'invalid-loft-caps',
        path: 'commands[0].caps',
      }),
    ])
    expect(issuesOf(api.execute(envelope(revision, commands)))).toEqual(
      rejected.issues,
    )
    expect(session.canUndo).toBe(false)
    expect(session.revision).toBe(revision)
  })

  it('reports generated-work overflow from the real planner', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const commands = [0, 1, 2].map((index) => ({
      type: 'linear-array',
      partId: 'source',
      offset: { x: 2, y: 0, z: 0 },
      count: 256,
      idPrefix: `row-${index}`,
    }))
    const rejected = preflight(api, revision, commands)
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.complete).toBe(false)
    expect(rejected.issues).toEqual([
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[2].count',
      }),
    ])
    expect(issuesOf(api.execute(envelope(revision, commands)))).toEqual(
      rejected.issues,
    )
    expect(session.canUndo).toBe(false)
    expect(session.revision).toBe(revision)
  })

  it('reports stale revisions with the current revision and no issues', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const commands = [
      {
        type: 'resize-part',
        partId: 'source',
        axis: 'y',
        factor: 1,
      },
    ]
    const rejected = preflight(api, revision + 1, commands)
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.code).toBe('stale-revision')
    expect(rejected.revision).toBe(revision)
    expect(rejected.issues).toEqual([])
    expect(issuesOf(api.execute(envelope(revision + 1, commands)))).toEqual([])
  })

  it('reports a busy editor with the same editor-busy issue as apply', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const commands = [
      {
        type: 'resize-part',
        partId: 'source',
        axis: 'y',
        factor: 1,
      },
    ]
    session.begin()
    try {
      const rejected = preflight(api, revision, commands)
      expect(rejected.ok).toBe(false)
      if (rejected.ok) return
      expect(rejected.code).toBe('invalid-batch')
      expect(rejected.issues).toEqual([
        expect.objectContaining({ code: 'editor-busy', path: '$' }),
      ])
      expect(issuesOf(api.execute(envelope(revision, commands)))).toEqual(
        rejected.issues,
      )
    } finally {
      session.commit()
    }
  })

  it('reports worker-only weld commands without claiming complete estimates', () => {
    const { api, session } = setup(baseDocument())
    const revision = session.revision
    const commands = [
      {
        type: 'weld-parts',
        partIds: ['source', 'gen-box'],
        destinationId: 'source',
      },
    ]
    const rejected = preflight(api, revision, commands)
    expect(rejected.ok).toBe(false)
    if (rejected.ok) return
    expect(rejected.complete).toBe(false)
    expect(rejected.unsupported).toEqual([
      { index: 0, type: 'weld-parts', reason: 'worker-only' },
    ])
    expect(rejected.issues).toEqual([
      expect.objectContaining({
        code: 'weld-async-required',
        path: 'commands[0].type',
      }),
    ])
    expect(issuesOf(api.execute(envelope(revision, commands)))).toEqual(
      rejected.issues,
    )
    expect(session.canUndo).toBe(false)
    expect(session.revision).toBe(revision)
  })
})
