import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type TextureNormalMap,
} from '../editor/document'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { unionWeldOperands, type WeldUnionHandle } from '../editor/weldKernel'
import type { WeldPartsCandidateInput } from '../editor/weldPartsAction'
import type {
  WeldPostUnionRequest,
  WeldPostUnionWorkerLike,
} from '../editor/weldPostUnion'
import { runWeldPostUnionJob } from '../editor/weldPostUnion'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  CAMPER_SEAT_COLOR,
  CAMPER_TEXTURE_ID,
  createCamperWeldDocument,
} from '../editor/weldOperands.fixtures'
import {
  InspectionError,
  validateInspectionQuery,
  type WeldPreviewResult,
} from './editDsl'
import {
  createLiveEditorApi,
  type LiveEditorApi,
  type LiveEditorExecutionContext,
} from './liveEditorApi'

let apiModule: ManifoldToplevel

beforeAll(async () => {
  apiModule = await Module()
})

const BOTH = [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID] as const

type RunUnion = NonNullable<WeldPartsCandidateInput['runUnion']>

function syncRunUnion(): RunUnion {
  return (operands, options) => ({
    promise: Promise.resolve(
      unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {},
  })
}

function delayedUnion() {
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let cancelled = false
  const runUnion: RunUnion = (operands, options) => ({
    promise: gate.then(() =>
      unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {
      cancelled = true
    },
  })
  return {
    runUnion,
    release: () => releaseGate(),
    wasCancelled: () => cancelled,
  }
}

interface ApiOverrides {
  runUnion?: RunUnion
  runPostUnion?: WeldPartsCandidateInput['runPostUnion']
  postUnionWorkerFactory?: WeldPartsCandidateInput['postUnionWorkerFactory']
  timeoutMs?: number
  getViewState?: () => PartViewState
  getProjectGeneration?: () => number
  now?: () => number
  getSelection?: () => { partIds: string[]; groupIds: string[]; faceIds: string[] }
  getSaveBaseline?: () => { savedRevision?: number; dirty: boolean } | null
  saveActiveProject?: () => Promise<{ outcome: 'saved' }>
}

function makeApi(
  session: EditorSession,
  overrides: ApiOverrides = {},
): LiveEditorApi {
  return createLiveEditorApi({
    session,
    getPartViewState: overrides.getViewState ?? (() => createPartViewState()),
    getProjectGeneration: overrides.getProjectGeneration,
    getSelection: overrides.getSelection,
    getSaveBaseline: overrides.getSaveBaseline,
    saveActiveProject: overrides.saveActiveProject,
    now: overrides.now,
    weld: {
      runUnion: overrides.runUnion ?? syncRunUnion(),
      runPostUnion: overrides.runPostUnion,
      postUnionWorkerFactory: overrides.postUnionWorkerFactory,
      timeoutMs: overrides.timeoutMs,
    },
  })
}

function weldCommand(
  partIds: readonly string[] = BOTH,
  destinationId: string = CAMPER_SADDLE_ID,
) {
  return {
    type: 'weld-parts' as const,
    partIds: [...partIds],
    destinationId,
  }
}

function weldPreviewQuery(
  baseRevision: number,
  partIds: readonly string[] = BOTH,
  destinationId: string = CAMPER_SADDLE_ID,
) {
  return {
    kind: 'weld-preview' as const,
    baseRevision,
    command: weldCommand(partIds, destinationId),
  }
}

function weldBatch(
  baseRevision: number,
  partIds: readonly string[] = BOTH,
  destinationId: string = CAMPER_SADDLE_ID,
) {
  return {
    dslVersion: 1 as const,
    baseRevision,
    commands: [weldCommand(partIds, destinationId)],
  }
}

async function preview(
  api: LiveEditorApi,
  baseRevision: number,
  execution?: LiveEditorExecutionContext,
  partIds: readonly string[] = BOTH,
  destinationId: string = CAMPER_SADDLE_ID,
): Promise<WeldPreviewResult> {
  return (await api.inspectDetailsAsync!(
    weldPreviewQuery(baseRevision, partIds, destinationId),
    execution,
  )) as WeldPreviewResult
}

/** Selected parts from a document, in command order. */
function selectedParts(
  document: ProjectDocument,
  partIds: readonly string[],
): ProjectDocument['parts'] {
  return partIds
    .map((partId) => document.parts.find((part) => part.id === partId))
    .filter((part): part is ProjectDocument['parts'][number] => part !== undefined)
}

function shapeCounts(parts: readonly ProjectDocument['parts'][number][]) {
  return {
    partCount: parts.length,
    faceCount: parts.reduce((total, part) => total + part.mesh.faces.length, 0),
    triangleCount: parts.reduce(
      (total, part) =>
        total +
        part.mesh.faces.reduce(
          (sum, face) => sum + Math.max(0, face.vertexIds.length - 2),
          0,
        ),
      0,
    ),
    vertexCount: parts.reduce(
      (total, part) => total + part.mesh.vertices.length,
      0,
    ),
  }
}

function materialStats(parts: readonly ProjectDocument['parts'][number][]) {
  const ids = new Set<string>()
  let assigned = 0
  for (const part of parts) {
    for (const face of part.mesh.faces) {
      if (face.materialId !== undefined && face.materialId !== null) {
        assigned += 1
        ids.add(face.materialId)
      }
    }
  }
  return { assigned, ids: [...ids].sort() }
}

/** Solid-only overlapping pair (compatible case). */
function compatibleDocument(): ProjectDocument {
  const base = createCamperWeldDocument()
  return {
    ...base,
    textures: [],
    materials: [{ id: 'mat-seat', name: 'Seat', color: [10, 20, 30, 255] }],
    parts: base.parts.map((part) => {
      if (part.id !== CAMPER_SEAT_BACK_ID) return part
      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face, index) => {
            const material = index === 0 ? { materialId: 'mat-seat' } : {}
            return face.textureId === null
              ? { ...face, ...material }
              : {
                  id: face.id,
                  vertexIds: [...face.vertexIds],
                  baseColor: [...CAMPER_SEAT_COLOR] as Rgba,
                  textureId: null,
                  slot: null,
                  uvs: null,
                  ...material,
                }
          }),
        },
      }
    }),
  }
}

function keyedDocument(): ProjectDocument {
  const base = createCamperWeldDocument()
  return {
    ...base,
    clips: [
      {
        id: 'clip-weld-preview',
        name: 'Weld preview clip',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: CAMPER_SEAT_BACK_ID,
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
    ],
  }
}

function disconnectedDocument(): ProjectDocument {
  const doc = createProject({
    id: 'project-weld-preview-disjoint',
    name: 'Disjoint preview',
    parts: [
      createPart({
        id: 'part-a',
        name: 'A',
        mesh: createBoxMesh({ idPrefix: 'part-a' }),
      }),
      createPart({
        id: 'part-b',
        name: 'B',
        mesh: createBoxMesh({ idPrefix: 'part-b' }),
      }),
    ],
  })
  return {
    ...doc,
    parts: doc.parts.map((part, index) =>
      index === 1 ? { ...part, position: { x: 5, y: 0, z: 0 } } : part,
    ),
  }
}

function normalMappedDocument(): ProjectDocument {
  const normalMap: TextureNormalMap = {
    kind: 'png',
    enabled: true,
    strength: 1,
    sourceBytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    width: 2,
    height: 2,
  }
  const meshA = createBoxMesh({ idPrefix: 'part-a' })
  const top = meshA.faces[1]
  meshA.faces[1] = {
    ...top,
    textureId: 'tex-normal',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
  const meshB = createBoxMesh({ idPrefix: 'part-b' })
  const partA = createPart({
    id: 'part-a',
    name: 'A',
    mesh: meshA,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  const partB = createPart({
    id: 'part-b',
    name: 'B',
    mesh: meshB,
    transform: {
      position: { x: 1, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  return createProject({
    id: 'project-weld-preview-normal',
    name: 'Normal mapped preview',
    parts: [partA, partB],
    textures: [
      {
        id: 'tex-normal',
        ownerPartId: 'part-a',
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          255, 128, 255, 255,
          128, 128, 255, 255,
          255, 128, 255, 255,
          128, 128, 255, 255,
        ),
        normalMap,
      },
    ],
  })
}

describe('weld-preview query validation and transport honesty', () => {
  it('accepts one pinned weld command and rejects malformed query shapes', () => {
    expect(validateInspectionQuery(weldPreviewQuery(7))).toEqual([])
    for (const invalid of [
      { kind: 'weld-preview', command: weldCommand() },
      { kind: 'weld-preview', baseRevision: 7 },
      { kind: 'weld-preview', baseRevision: -1, command: weldCommand() },
      { kind: 'weld-preview', baseRevision: 7, command: [] },
      { kind: 'weld-preview', baseRevision: 7, command: weldCommand(), extra: true },
    ]) {
      expect(validateInspectionQuery(invalid).length).toBeGreaterThan(0)
    }
  })

  it('rejects the synchronous inspection path honestly with worker-unavailable', () => {
    const session = new EditorSession(createCamperWeldDocument())
    const api = makeApi(session)
    expect(() => api.inspectDetails(weldPreviewQuery(0))).toThrow(InspectionError)
    try {
      api.inspectDetails(weldPreviewQuery(0))
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionError)
      expect((error as InspectionError).code).toBe('worker-unavailable')
    }
    expect(session.document).toBe(session.committedDocument)
  })

  it('forwards synchronous query kinds through the async entry unchanged', async () => {
    const session = new EditorSession(createCamperWeldDocument())
    const api = makeApi(session)
    const result = await api.inspectDetailsAsync!({ kind: 'summary' })
    expect(result).toMatchObject({ kind: 'summary', revision: 0 })
  })
})

describe('weld-preview parity with apply', () => {
  function expectReadyParity(
    document: ProjectDocument,
    options: {
      partIds?: readonly string[]
      destinationId?: string
      expectPaint?: { solidFaceCount: number; textureFaceCount: number; bakedFaceCount: number }
      expectRetainedNormalMap?: string[]
      expectRemovedMaterialId?: string
    } = {},
  ): Promise<{
    previewResult: Extract<WeldPreviewResult, { ok: true }>
    applied: ProjectDocument
  }> {
    const partIds = options.partIds ?? BOTH
    const destinationId = options.destinationId ?? CAMPER_SADDLE_ID
    const previewSession = new EditorSession(document)
    const selection = { partIds: [...partIds], groupIds: [], faceIds: [] }
    const saveBaseline = { savedRevision: 0, dirty: true }
    let projectGeneration = 3
    const previewApi = makeApi(previewSession, {
      getSelection: () => selection,
      getSaveBaseline: () => saveBaseline,
      getProjectGeneration: () => projectGeneration,
    })
    const beforeDocument = previewSession.document
    const beforeRevision = previewSession.revision
    const beforeChanges = previewApi.inspectDetails({ kind: 'changes', sinceRevision: 0 })

    return (async () => {
      const previewResult = await preview(
        previewApi,
        beforeRevision,
        undefined,
        partIds,
        destinationId,
      )
      expect(previewResult.ok).toBe(true)
      expect(previewResult.status).toBe('ready')
      if (!previewResult.ok) throw new Error('expected ready weld preview')
      expect(Object.keys(previewResult.impact)).not.toContain('blockers')

      // Preview is read-only: document, revision, history, selection, save
      // baseline, generation and change journal stay untouched.
      expect(previewSession.document).toBe(beforeDocument)
      expect(previewSession.revision).toBe(beforeRevision)
      expect(previewSession.canUndo).toBe(false)
      expect(previewSession.canRedo).toBe(false)
      expect(previewApi.inspect().selection).toEqual(selection)
      expect(saveBaseline).toEqual({ savedRevision: 0, dirty: true })
      expect(projectGeneration).toBe(3)
      expect(previewApi.inspectDetails({ kind: 'changes', sinceRevision: 0 })).toEqual(beforeChanges)

      const applySession = new EditorSession(document)
      const applyApi = makeApi(applySession)
      const applied = await applyApi.executeAsync(weldBatch(beforeRevision, partIds, destinationId))
      expect(applied).toMatchObject({ ok: true, revision: beforeRevision + 1 })
      if (!applied.ok) throw new Error('expected apply success')
      const appliedDocument = applySession.document
      expect(applySession.revision).toBe(beforeRevision + 1)

      // Removed/retained ids agree with the actual applied document.
      const inputIds = new Set(partIds)
      for (const removed of previewResult.impact.removedPartIds) {
        expect(appliedDocument.parts.some((part) => part.id === removed)).toBe(false)
      }
      for (const retained of previewResult.impact.retainedPartIds) {
        expect(appliedDocument.parts.some((part) => part.id === retained)).toBe(true)
      }
      expect(
        appliedDocument.parts.filter((part) => inputIds.has(part.id)).map((part) => part.id),
      ).toEqual(previewResult.impact.retainedPartIds)
      expect(previewResult.impact.removedPartCount).toBe(previewResult.impact.removedPartIds.length)
      expect(previewResult.impact.retainedPartCount).toBe(previewResult.impact.retainedPartIds.length)

      const appliedDestination = appliedDocument.parts.find(
        (part) => part.id === destinationId,
      )!
      expect(previewResult.impact.geometry.before).toEqual(
        shapeCounts(selectedParts(document, partIds)),
      )
      expect(previewResult.impact.geometry.after).toEqual(shapeCounts([appliedDestination]))
      expect(previewResult.impact.geometry.faceDelta).toBe(
        previewResult.impact.geometry.after.faceCount -
          previewResult.impact.geometry.before.faceCount,
      )

      const beforeTextureIds = new Set(document.textures.map((texture) => texture.id))
      const addedTextureIds = appliedDocument.textures
        .map((texture) => texture.id)
        .filter((textureId) => !beforeTextureIds.has(textureId))
      expect(previewResult.impact.addedTextureIds).toEqual(addedTextureIds)
      const addedSet = new Set(addedTextureIds)
      let solid = 0
      let texture = 0
      let baked = 0
      for (const face of appliedDestination.mesh.faces) {
        if (face.textureId === null) solid += 1
        else if (addedSet.has(face.textureId)) baked += 1
        else texture += 1
      }
      expect(previewResult.impact.paint).toEqual({
        solidFaceCount: solid,
        textureFaceCount: texture,
        bakedFaceCount: baked,
      })
      if (options.expectPaint !== undefined) {
        expect(previewResult.impact.paint).toEqual(options.expectPaint)
      }

      const beforeMaterials = materialStats(selectedParts(document, partIds))
      const afterMaterials = materialStats([appliedDestination])
      expect(previewResult.impact.materials).toMatchObject({
        beforeAssignedFaceCount: beforeMaterials.assigned,
        afterAssignedFaceCount: afterMaterials.assigned,
        beforeMaterialIds: beforeMaterials.ids,
        afterMaterialIds: afterMaterials.ids,
      })
      if (options.expectRemovedMaterialId !== undefined) {
        expect(previewResult.impact.materials.removedMaterialIds).toContain(
          options.expectRemovedMaterialId,
        )
      }

      expect(previewResult.impact.relief.conflictingTextureIds).toEqual([])
      if (options.expectRetainedNormalMap !== undefined) {
        expect(previewResult.impact.relief.retainedNormalMapTextureIds).toEqual(
          options.expectRetainedNormalMap,
        )
      }
      expect(previewResult.impact.animation).toMatchObject({
        affectedClipIds: [],
        affectedClipCount: 0,
        affectedTrackCount: 0,
        affectedKeyCount: 0,
      })
      expect(appliedDocument.clips).toEqual(document.clips)
      return { previewResult, applied: appliedDocument }
    })()
  }

  it('agrees on eligibility and measurable impact for a compatible solid pair', async () => {
    const document = compatibleDocument()
    const { previewResult, applied } = await expectReadyParity(document, {
      expectPaint: { solidFaceCount: 8, textureFaceCount: 0, bakedFaceCount: 2 },
      expectRemovedMaterialId: 'mat-seat',
    })
    expect(previewResult.impact.paint.bakedFaceCount).toBe(2)
    expect(applied.parts.find((part) => part.id === CAMPER_SADDLE_ID)!.mesh.faces).toHaveLength(10)
    // Material records are untouched even though the rebuilt exterior face
    // assignments are cleared.
    expect(applied.materials).toEqual(document.materials)
    expect(previewResult.impact.materials.materialRecordCountBefore).toBe(1)
    expect(previewResult.impact.materials.materialRecordCountAfter).toBe(1)
  })

  it('agrees for the mixed solid and mapped camper pair', async () => {
    const document = createCamperWeldDocument()
    const { previewResult } = await expectReadyParity(document, {
      expectPaint: { solidFaceCount: 7, textureFaceCount: 1, bakedFaceCount: 2 },
    })
    expect(previewResult.impact.retainedTextureIds).toEqual([CAMPER_TEXTURE_ID])
    expect(previewResult.impact.removedTextureIds).toEqual([])
  })

  it('agrees for directly keyed parts and omits unavailable predictions', async () => {
    const document = keyedDocument()
    const previewSession = new EditorSession(document)
    let unionCalls = 0
    const previewApi = makeApi(previewSession, {
      runUnion: (operands, options) => {
        unionCalls += 1
        return syncRunUnion()(operands, options)
      },
    })
    const previewResult = await preview(previewApi, 0)
    expect(previewResult).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      revision: 0,
      baseRevision: 0,
      blockers: [
        expect.objectContaining({
          code: 'keyed-target',
          path: 'command.partIds[1]',
          field: 'partIds',
        }),
      ],
    })
    expect(previewResult).not.toHaveProperty('impact')
    expect(unionCalls).toBe(0)
    expect(previewSession.document).toBe(document)
    expect(previewSession.canUndo).toBe(false)

    const applySession = new EditorSession(document)
    const applied = await makeApi(applySession).executeAsync(weldBatch(0))
    expect(applied).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [expect.objectContaining({ code: 'keyed-target' })],
    })
    expect(applySession.document).toBe(document)
    // Keys survive untouched through the blocked preview and apply.
    expect(applySession.document.clips).toBe(document.clips)
  })

  it('agrees for disconnected solids and publishes nothing', async () => {
    const document = disconnectedDocument()
    const previewSession = new EditorSession(document)
    let unionCalls = 0
    const previewApi = makeApi(previewSession, {
      runUnion: (operands, options) => {
        unionCalls += 1
        return syncRunUnion()(operands, options)
      },
    })
    const previewResult = await preview(
      previewApi,
      0,
      undefined,
      ['part-a', 'part-b'],
      'part-a',
    )
    expect(previewResult).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'ineligible-weld' })],
    })
    expect(previewResult).not.toHaveProperty('impact')
    expect(unionCalls).toBe(1)
    expect(previewSession.document).toBe(document)
    expect(previewSession.canUndo).toBe(false)

    const applySession = new EditorSession(document)
    const applied = await makeApi(applySession).executeAsync(
      weldBatch(0, ['part-a', 'part-b'], 'part-a'),
    )
    expect(applied).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [expect.objectContaining({ code: 'ineligible-weld' })],
    })
    expect(applySession.document).toBe(document)
    expect(applySession.canUndo).toBe(false)
  })

  it('agrees for normal-mapped surfaces, reports the native bake blocker and never clears relief', async () => {
    const document = normalMappedDocument()
    const previewSession = new EditorSession(document)
    const previewApi = makeApi(previewSession)
    const previewResult = await preview(
      previewApi,
      0,
      undefined,
      ['part-a', 'part-b'],
      'part-a',
    )
    expect(previewResult).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: [
        expect.objectContaining({
          code: 'paint-allocation-failed',
          path: 'command.destinationId',
        }),
      ],
    })
    if (!previewResult.ok) {
      expect(previewResult.blockers[0]!.message).toContain('normal map')
    }
    expect(previewResult).not.toHaveProperty('impact')
    expect(previewSession.document).toBe(document)
    expect(
      previewSession.committedDocument.textures.find(
        (texture) => texture.id === 'tex-normal',
      )!.normalMap,
    ).toBe(document.textures.find((t) => t.id === 'tex-normal')!.normalMap)

    const applySession = new EditorSession(document)
    const applied = await makeApi(applySession).executeAsync(
      weldBatch(0, ['part-a', 'part-b'], 'part-a'),
    )
    expect(applied).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [expect.objectContaining({ code: 'paint-allocation-failed' })],
    })
    expect(applySession.document).toBe(document)
    // Relief survives both preview and rejected apply.
    expect(
      applySession.committedDocument.textures.find(
        (texture) => texture.id === 'tex-normal',
      )!.normalMap,
    ).toEqual(document.textures.find((t) => t.id === 'tex-normal')!.normalMap)
  })
})

describe('weld-preview cancellation, stale and worker guards', () => {
  it('cancels the worker, publishes no predictions and leaves session state alone', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })
    const controller = new AbortController()

    const pending = preview(api, 0, { signal: controller.signal })
    controller.abort()
    delayed.release()
    const result = await pending

    expect(result).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'weld-cancelled' })],
    })
    expect(result).not.toHaveProperty('impact')
    expect(delayed.wasCancelled()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a stale baseRevision before the worker runs', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let unionCalls = 0
    const api = makeApi(session, {
      runUnion: (operands, options) => {
        unionCalls += 1
        return syncRunUnion()(operands, options)
      },
    })
    const result = await preview(api, 9)
    expect(result).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'stale-revision',
      revision: 0,
      baseRevision: 9,
      blockers: [],
    })
    expect(result).not.toHaveProperty('impact')
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
  })

  it('rejects a malformed command with its native validator issue and no worker call', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let unionCalls = 0
    const api = makeApi(session, {
      runUnion: (operands, options) => {
        unionCalls += 1
        return syncRunUnion()(operands, options)
      },
    })
    const result = (await api.inspectDetailsAsync!({
      kind: 'weld-preview',
      baseRevision: 0,
      command: { type: 'weld-parts', partIds: [CAMPER_SADDLE_ID] },
    })) as WeldPreviewResult
    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: expect.arrayContaining([
        expect.objectContaining({
          code: 'missing-field',
          path: 'command.destinationId',
          field: 'destinationId',
        }),
      ]),
    })
    expect(result).not.toHaveProperty('impact')
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
  })

  it('discards the candidate when the project generation changes while welding', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let generation = 1
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      getProjectGeneration: () => generation,
    })
    const pending = preview(api, 0)
    generation = 2
    delayed.release()
    const result = await pending
    expect(result).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'stale-revision',
      blockers: [],
    })
    expect(result).not.toHaveProperty('impact')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the candidate when the document changes while welding', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })
    const pending = preview(api, 0)
    session.apply((doc) => ({ ...doc, name: 'Edited during preview' }))
    const edited = session.document
    delayed.release()
    const result = await pending
    expect(result).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'stale-revision',
      blockers: [],
    })
    expect(result).not.toHaveProperty('impact')
    expect(session.document).toBe(edited)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
  })

  it('discards the candidate when the caller currency check turns stale', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })
    let current = true
    const pending = preview(api, 0, { isCurrent: () => current })
    current = false
    delayed.release()
    const result = await pending
    expect(result).toMatchObject({
      ok: false,
      code: 'stale-revision',
      blockers: [],
    })
    expect(result).not.toHaveProperty('impact')
    expect(session.document).toBe(start)
  })

  it('discards the candidate when a selected part is locked during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let viewState = createPartViewState()
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      getViewState: () => viewState,
    })
    const pending = preview(api, 0)
    viewState = createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] })
    delayed.release()
    const result = await pending
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'part-locked' })],
    })
    expect(result).not.toHaveProperty('impact')
    expect(session.document).toBe(start)
  })

  it('times out a hung worker without publishing predictions', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let cancelled = false
    const hung: RunUnion = (_operands, options) => {
      type UnionOutcome = WeldUnionHandle['promise'] extends Promise<infer T>
        ? T
        : never
      const promise = new Promise<UnionOutcome>((resolve) => {
        const onAbort = () => {
          cancelled = true
          resolve({
            ok: false as const,
            kind: 'cancelled' as const,
            message: 'Weld union was cancelled',
          })
        }
        if (options.signal?.aborted) onAbort()
        else options.signal?.addEventListener('abort', onAbort, { once: true })
      })
      return {
        promise,
        cancel: () => {
          cancelled = true
        },
      }
    }
    const api = makeApi(session, { runUnion: hung, timeoutMs: 20 })
    const result = await preview(api, 0)
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'weld-timeout' })],
    })
    expect(result).not.toHaveProperty('impact')
    expect(cancelled).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('keeps apply as a separate explicit authorized command after preview', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const api = makeApi(session)
    const previewResult = await preview(api, 0)
    expect(previewResult.ok).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Preview grants no authority: a stale explicit apply still rejects.
    const staleApply = await api.executeAsync(weldBatch(5))
    expect(staleApply).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.document).toBe(start)

    const applied = await api.executeAsync(weldBatch(0, BOTH, CAMPER_SADDLE_ID))
    expect(applied).toMatchObject({ ok: true, revision: 1 })
    expect(session.document.parts).toHaveLength(1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('cancels after a completed union without dispatching the post-union worker', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const controller = new AbortController()
    let postCalls = 0
    const runUnion: RunUnion = (operands, options) => ({
      promise: Promise.resolve(
        unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
      ).then((result) => {
        controller.abort()
        return result
      }),
      cancel: () => {},
    })
    const api = makeApi(session, {
      runUnion,
      runPostUnion: (_request, _options) => {
        postCalls += 1
        return {
          promise: Promise.resolve({
            ok: false as const,
            kind: 'cancelled' as const,
            stage: 'exterior' as const,
            message: 'unexpected post-union dispatch',
          }),
          cancel: () => {},
        }
      },
    })
    const result = await preview(api, 0, { signal: controller.signal })
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'weld-cancelled' })],
    })
    expect(result).not.toHaveProperty('impact')
    expect(postCalls).toBe(0)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('blocks weld-preview with weld-failed when the post-union worker crashes', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let terminated = 0
    const crashing: () => WeldPostUnionWorkerLike = () => {
      let onError: ((event: { message?: string }) => void) | null = null
      return {
        postMessage() {
          queueMicrotask(() => onError?.({ message: 'synthetic preview crash' }))
        },
        terminate() {
          terminated += 1
        },
        addEventListener(type, listener) {
          if (type === 'error') onError = listener
        },
        removeEventListener() {},
      }
    }
    const api = makeApi(session, { postUnionWorkerFactory: crashing })
    const result = await preview(api, 0)
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'weld-failed' })],
    })
    if (!result.ok) {
      expect(result.blockers[0].message).toContain('synthetic preview crash')
    }
    expect(result).not.toHaveProperty('impact')
    expect(terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('discards a preview candidate when the project generation changes during the post-union worker', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let generation = 1
    let onMessage: ((event: { data?: unknown }) => void) | null = null
    let request: WeldPostUnionRequest | null = null
    let terminated = 0
    const delayed: WeldPostUnionWorkerLike = {
      postMessage(message) {
        request = message as WeldPostUnionRequest
      },
      terminate() {
        terminated += 1
      },
      addEventListener(type, listener) {
        if (type === 'message') onMessage = listener
      },
      removeEventListener() {},
    }
    const api = makeApi(session, {
      getProjectGeneration: () => generation,
      postUnionWorkerFactory: () => delayed,
    })
    const pending = preview(api, 0)
    const deadline = Date.now() + 2_000
    while (request === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(request).not.toBeNull()
    generation = 2
    const job = runWeldPostUnionJob(request!)
    ;(onMessage as ((event: { data?: unknown }) => void) | null)?.({
      data: {
        type: 'weld-post-union-result',
        requestId: request!.requestId,
        result: job,
      },
    })
    const result = await pending
    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'stale-revision',
      blockers: [],
    })
    expect(result).not.toHaveProperty('impact')
    expect(terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})
