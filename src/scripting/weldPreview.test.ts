import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import { createHash } from 'node:crypto'
import * as THREE from 'three'
import {
  createPart,
  createProject,
  validateProjectDocument,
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
import { runWeldPostUnion, runWeldPostUnionJob } from '../editor/weldPostUnion'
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
import {
  PREVIEW_FIXED_CAMERA,
  PreviewCaptureRenderer,
  previewRenderRequest,
  stubPreviewCanvas,
} from './previewRenderTestSupport'
import type { SceneRenderOptions } from './sceneRender'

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
  renderOptions?: SceneRenderOptions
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
    renderOptions: overrides.renderOptions,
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

/* --- render_scene previewBatch weld-parts (lowpoly-modler-4m0.9) --- */

const OUTPOST_DESTINATION_ID = 'part-outpost-base'
const OUTPOST_IDS = [
  'part-outpost-base',
  'part-outpost-post-west',
  'part-outpost-post-east',
  'part-outpost-beam',
  'part-outpost-roof',
] as const
const OUTPOST_TEXTURE_ID = 'texture-outpost-banner'

function outpostDocument(): ProjectDocument {
  const specs = [
    {
      id: OUTPOST_DESTINATION_ID,
      name: 'Outpost base',
      position: { x: 0, y: 0.2, z: 0 },
      scale: { x: 3, y: 0.4, z: 2 },
      color: [92, 100, 108, 255] as Rgba,
    },
    {
      id: 'part-outpost-post-west',
      name: 'West post',
      position: { x: -1.15, y: 1.1, z: 0 },
      scale: { x: 0.4, y: 2.2, z: 0.5 },
      color: [124, 96, 68, 255] as Rgba,
    },
    {
      id: 'part-outpost-post-east',
      name: 'East post',
      position: { x: 1.15, y: 1.1, z: 0 },
      scale: { x: 0.4, y: 2.2, z: 0.5 },
      color: [136, 104, 74, 255] as Rgba,
    },
    {
      id: 'part-outpost-beam',
      name: 'Outpost beam',
      position: { x: 0, y: 2.05, z: 0 },
      scale: { x: 2.7, y: 0.35, z: 0.6 },
      color: [108, 84, 62, 255] as Rgba,
    },
    {
      id: 'part-outpost-roof',
      name: 'Outpost roof',
      position: { x: 0, y: 2.3, z: 0 },
      scale: { x: 3.2, y: 0.28, z: 2.2 },
      color: [58, 66, 76, 255] as Rgba,
    },
  ]
  const parts = specs.map((spec) => {
    const mesh = createBoxMesh({
      idPrefix: spec.id,
      baseColor: spec.color,
    })
    if (spec.id === OUTPOST_DESTINATION_ID) {
      const front = mesh.faces[2]
      mesh.faces[2] = {
        ...front,
        baseColor: [...front.baseColor] as Rgba,
        textureId: OUTPOST_TEXTURE_ID,
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
          { u: 0, v: 1 },
        ],
      } as ProjectDocument['parts'][number]['mesh']['faces'][number]
    }
    return createPart({
      id: spec.id,
      name: spec.name,
      transform: {
        position: spec.position,
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: spec.scale,
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh,
    })
  })
  return createProject({
    id: 'project-outpost-weld-preview',
    name: 'Outpost frame',
    parts,
    textures: [
      {
        id: OUTPOST_TEXTURE_ID,
        ownerPartId: OUTPOST_DESTINATION_ID,
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          236, 186, 72, 255,
          72, 122, 196, 255,
          196, 72, 88, 255,
          240, 240, 232, 255,
        ),
      },
    ],
  })
}

function outpostWeldCommand() {
  return {
    type: 'weld-parts' as const,
    partIds: [...OUTPOST_IDS],
    destinationId: OUTPOST_DESTINATION_ID,
  }
}

function renderWeldHarness(overrides: ApiOverrides = {}) {
  stubPreviewCanvas()
  const session = new EditorSession(outpostDocument())
  const renders: PreviewCaptureRenderer[] = []
  const renderOptions: SceneRenderOptions = {
    rendererFactory: () => {
      const renderer = new PreviewCaptureRenderer()
      renders.push(renderer)
      return renderer as unknown as THREE.WebGLRenderer
    },
  }
  const api = makeApi(session, { ...overrides, renderOptions })
  const lastRenderer = (): PreviewCaptureRenderer =>
    renders[renders.length - 1]!
  return { session, start: session.document, api, renders, lastRenderer }
}

function pngSha256(png: string): string {
  return createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')
}

describe('render_scene previewBatch weld-parts (4m0.9)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('demo: canceled job leaves five outpost pieces; accepted preview matches committed exterior, paint and fixed-view pixels with one undo', async () => {
    // Cancel through the execution signal while the Manifold union is in flight.
    // Cancel immediately after the render call starts dispatching the worker.
    const delayed = delayedUnion()
    const cancelHarness = renderWeldHarness({ runUnion: delayed.runUnion })
    const controller = new AbortController()
    const pending = cancelHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
      { signal: controller.signal },
    )
    controller.abort()
    delayed.release()
    const canceled = await pending
    expect(canceled).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!canceled.ok) expect(canceled.message).toContain('Weld was cancelled')
    expect(delayed.wasCancelled()).toBe(true)
    expect(cancelHarness.session.document).toBe(cancelHarness.start)
    expect(cancelHarness.session.document.parts).toHaveLength(5)
    expect(cancelHarness.session.revision).toBe(0)
    expect(cancelHarness.session.canUndo).toBe(false)
    expect(cancelHarness.renders).toHaveLength(0)

    const harness = renderWeldHarness()
    const { api, session, start } = harness
    const startTexture = start.textures.find(
      (texture) => texture.id === OUTPOST_TEXTURE_ID,
    )!
    const startPixels = [...startTexture.pixels]
    const startPixelsBuffer = startTexture.pixels

    // Standalone weld-preview query still reports bounded impact only.
    const query = (await api.inspectDetailsAsync!({
      kind: 'weld-preview',
      baseRevision: 0,
      command: outpostWeldCommand(),
    })) as WeldPreviewResult
    expect(query).toMatchObject({
      kind: 'weld-preview',
      ok: true,
      status: 'ready',
    })
    expect(harness.renders).toHaveLength(0)

    const preview = await api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.revision).toBe(0)
    expect(harness.renders).toHaveLength(1)
    const previewFrame = harness.lastRenderer().last
    const previewSignature = harness.lastRenderer().signature
    expect(previewFrame.partIds).toEqual([OUTPOST_DESTINATION_ID])
    expect(previewFrame.vertexCounts.get(OUTPOST_DESTINATION_ID)).toBeGreaterThan(8)
    expect(previewFrame.mapped.get(OUTPOST_DESTINATION_ID)).toBe(true)

    // Preview is read-only across document, revision, history and paint bytes.
    expect(session.document).toBe(start)
    expect(session.document.parts).toHaveLength(5)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(startTexture.pixels).toBe(startPixelsBuffer)
    expect([...startTexture.pixels]).toEqual(startPixels)

    // Changed batch/tampered digest cannot reuse the preview receipt.
    const wrongDestination = {
      ...outpostWeldCommand(),
      destinationId: 'part-outpost-roof',
    }
    const mismatch = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands: [wrongDestination],
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({
        code: 'digest-mismatch',
        path: 'previewDigest',
        field: 'previewDigest',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    // Accept the exact previewed batch through the async desktop path.
    const committed = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands: [outpostWeldCommand()],
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (!committed.ok) return
    expect(committed.affected.partIds).toEqual([...OUTPOST_IDS])

    const welded = session.document
    expect(validateProjectDocument(welded)).toEqual([])
    expect(welded.parts).toHaveLength(1)
    const destination = welded.parts[0]!
    expect(destination.id).toBe(OUTPOST_DESTINATION_ID)
    expect(destination.mesh.faces.length).toBeGreaterThan(0)
    for (const face of destination.mesh.faces) {
      expect(face.vertexIds.length).toBeGreaterThanOrEqual(3)
      expect('smoothShading' in face).toBe(false)
      expect('twoSided' in face).toBe(false)
    }
    // Intact paint: mapped faces reference retained textures and source bytes
    // are preserved; destination owns the moved source texture.
    const mappedFaces = destination.mesh.faces.filter(
      (face) => face.textureId !== null,
    )
    expect(mappedFaces.length).toBeGreaterThan(0)
    for (const face of mappedFaces) {
      expect(welded.textures.some((texture) => texture.id === face.textureId)).toBe(true)
    }
    const retained = welded.textures.find(
      (texture) => texture.id === OUTPOST_TEXTURE_ID,
    )!
    expect(retained).toBeDefined()
    expect(retained.ownerPartId).toBe(OUTPOST_DESTINATION_ID)
    expect([...retained.pixels]).toEqual(startPixels)

    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    expect(committedRender.png).toBe(preview.png)
    expect(harness.lastRenderer().last).toEqual(previewFrame)
    expect(harness.lastRenderer().signature).toBe(previewSignature)
    expect(pngSha256(committedRender.png)).toBe(pngSha256(preview.png))

    console.log(
      `demo 4m0.9 weld: digest=${preview.previewDigest} ` +
        `canceledParts=5 acceptedParts=${welded.parts.length} ` +
        `faces=${destination.mesh.faces.length} mappedFaces=${mappedFaces.length} ` +
        `pngSha256=${pngSha256(preview.png)} pixelMatch=true`,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    console.log('demo 4m0.9 weld: one Undo restored the five outpost pieces and paint')
  })

  it('renders compatible solid-only and mixed-paint weld candidates with matching commit digests', async () => {
    for (const [label, document] of [
      ['compatible', compatibleDocument()],
      ['mixed-paint', createCamperWeldDocument()],
    ] as const) {
      stubPreviewCanvas()
      const session = new EditorSession(document)
      const renders: PreviewCaptureRenderer[] = []
      const api = makeApi(session, {
        renderOptions: {
          rendererFactory: () => {
            const renderer = new PreviewCaptureRenderer()
            renders.push(renderer)
            return renderer as unknown as THREE.WebGLRenderer
          },
        },
      })
      const preview = await api.renderScene(
        previewRenderRequest([weldCommand(BOTH)], 0),
      )
      expect(preview.ok, label).toBe(true)
      if (!preview.ok) continue
      expect(preview.previewDigest, label).toMatch(/^[0-9a-f]{64}$/)
      expect(renders, label).toHaveLength(1)
      const frame = renders[0]!.last
      expect(frame.partIds, label).toEqual([CAMPER_SADDLE_ID])
      expect(frame.mapped.get(CAMPER_SADDLE_ID), label).toBe(true)
      expect(session.document, label).toBe(document)
      expect(session.revision, label).toBe(0)
      expect(session.canUndo, label).toBe(false)

      const committed = await api.executeAsync({
        dslVersion: 1,
        baseRevision: 0,
        previewDigest: preview.previewDigest,
        commands: [weldCommand(BOTH)],
      })
      expect(committed.ok, label).toBe(true)
      if (!committed.ok) continue
      expect(session.document.parts, label).toHaveLength(1)
      if (label === 'mixed-paint') {
        const retained = session.document.textures.find(
          (texture) => texture.id === CAMPER_TEXTURE_ID,
        )!
        expect(retained.ownerPartId).toBe(CAMPER_SADDLE_ID)
        expect([...retained.pixels]).toEqual([
          ...document.textures[0]!.pixels,
        ])
      }
      expect(session.undo(), label).toBe(true)
      expect(session.document, label).toBe(document)
      expect(session.canUndo, label).toBe(false)
    }
  })

  it('rejects disconnected solids, worker failures, unsupported mixtures and stale revisions before rendering', async () => {
    // Disconnected solids reject through the native ineligible-weld issue.
    const disconnectedSession = new EditorSession(disconnectedDocument())
    const disconnectedRenders: PreviewCaptureRenderer[] = []
    const disconnectedApi = makeApi(disconnectedSession, {
      renderOptions: {
        rendererFactory: () => {
          const renderer = new PreviewCaptureRenderer()
          disconnectedRenders.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    })
    const disconnected = await disconnectedApi.renderScene(
      previewRenderRequest(
        [weldCommand(['part-a', 'part-b'], 'part-a')],
        0,
      ),
    )
    expect(disconnected).toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
    if (!disconnected.ok) {
      expect(disconnected.message).toContain('Weld operands are disjoint')
      expect(disconnected.message).toContain('commands[0]')
    }
    expect(disconnectedRenders).toHaveLength(0)
    expect(disconnectedSession.document).toBe(disconnectedSession.committedDocument)
    expect(disconnectedSession.revision).toBe(0)
    expect(disconnectedSession.canUndo).toBe(false)

    // Worker failure maps to invalid-arguments without drawing or mutating.
    const failedHarness = renderWeldHarness({
      runUnion: () => ({
        promise: Promise.resolve({
          ok: false as const,
          kind: 'worker-error' as const,
          message: 'synthetic preview union worker failure',
        }),
        cancel: () => {},
      }),
    })
    const failed = await failedHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    expect(failed).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!failed.ok) {
      expect(failed.message).toContain('synthetic preview union worker failure')
      expect(failed.message).toContain('commands[0]')
    }
    expect(failedHarness.renders).toHaveLength(0)
    expect(failedHarness.session.document).toBe(failedHarness.start)
    expect(failedHarness.session.revision).toBe(0)

    // Unsupported mixtures reject by index before any worker dispatch.
    let unionCalls = 0
    const mixtureHarness = renderWeldHarness({
      runUnion: (operands, options) => {
        unionCalls += 1
        return {
          promise: Promise.resolve(
            unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
          ),
          cancel: () => {},
        }
      },
    })
    const unsupported = await mixtureHarness.api.renderScene(
      previewRenderRequest(
        [
          outpostWeldCommand(),
          { type: 'delete-clip', clipId: 'clip-none' },
        ],
        0,
      ),
    )
    expect(unsupported).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!unsupported.ok) {
      expect(unsupported.message).toContain('commands[1].type')
    }
    expect(unionCalls).toBe(0)
    expect(mixtureHarness.renders).toHaveLength(0)
    expect(mixtureHarness.session.document).toBe(mixtureHarness.start)

    // Stale nested previewBatch baseRevision rejects before the worker runs.
    const staleHarness = renderWeldHarness({
      runUnion: (operands, options) => {
        unionCalls += 1
        return {
          promise: Promise.resolve(
            unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
          ),
          cancel: () => {},
        }
      },
    })
    const staleBatch = await staleHarness.api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 9,
        commands: [outpostWeldCommand()],
      },
    })
    expect(staleBatch).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(unionCalls).toBe(0)
    expect(staleHarness.renders).toHaveLength(0)
    expect(staleHarness.session.document).toBe(staleHarness.start)
  })

  it('times out hung workers and invalidates stale, cancelled and lock-changed previews without leaking renders', async () => {
    // Hung worker times out through execution deadline/timeout binding.
    let hungCancelled = false
    const hung: RunUnion = (_operands, options) => {
      type UnionOutcome = WeldUnionHandle['promise'] extends Promise<infer T>
        ? T
        : never
      const promise = new Promise<UnionOutcome>((resolve) => {
        const onAbort = () => {
          hungCancelled = true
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
          hungCancelled = true
        },
      }
    }
    const timeoutHarness = renderWeldHarness({ runUnion: hung, timeoutMs: 20 })
    const timedOut = await timeoutHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    expect(timedOut).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!timedOut.ok) {
      expect(timedOut.message).toContain('commands[0]')
      expect(timedOut.message).toMatch(/deadline|timed out/)
    }
    expect(hungCancelled).toBe(true)
    expect(timeoutHarness.renders).toHaveLength(0)
    expect(timeoutHarness.session.document).toBe(timeoutHarness.start)

    // Document edit during the await aborts the worker and reports stale-revision.
    const delayed = delayedUnion()
    const staleHarness = renderWeldHarness({ runUnion: delayed.runUnion })
    const pending = staleHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    staleHarness.session.apply((document) => ({
      ...document,
      name: 'Edited while weld preview ran',
    }))
    delayed.release()
    const stale = await pending
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(staleHarness.renders).toHaveLength(0)
    expect(staleHarness.session.document.name).toBe('Edited while weld preview ran')
    expect(staleHarness.session.document.parts).toHaveLength(5)
    expect(staleHarness.session.revision).toBe(1)

    // Project replacement during the await aborts and reports stale-revision.
    const delayedReplace = delayedUnion()
    const replaceHarness = renderWeldHarness({ runUnion: delayedReplace.runUnion })
    const pendingReplace = replaceHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    replaceHarness.session.replaceDocument(outpostDocument())
    const replacedDocument = replaceHarness.session.document
    delayedReplace.release()
    const replaced = await pendingReplace
    expect(replaced).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(replaceHarness.renders).toHaveLength(0)
    expect(replaceHarness.session.document).toBe(replacedDocument)
    expect(replaceHarness.session.generation).toBe(1)

    // A lock acquired during the await rejects before rendering.
    const delayedLock = delayedUnion()
    let viewState = createPartViewState()
    const lockHarness = renderWeldHarness({
      runUnion: delayedLock.runUnion,
      getViewState: () => viewState,
    })
    const pendingLock = lockHarness.api.renderScene(
      previewRenderRequest([outpostWeldCommand()], 0),
    )
    viewState = createPartViewState({ lockedPartIds: ['part-outpost-roof'] })
    delayedLock.release()
    const locked = await pendingLock
    expect(locked).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!locked.ok) expect(locked.message).toMatch(/locked/)
    expect(lockHarness.renders).toHaveLength(0)
    expect(lockHarness.session.document).toBe(lockHarness.start)
  })

  it('rejects worker result drift between preview and commit with digest-mismatch', async () => {
    let drift = false
    const driftingRunPostUnion: NonNullable<ApiOverrides['runPostUnion']> = (
      request,
      options,
    ) => {
      const handle = runWeldPostUnion(request, options)
      if (!drift) return handle
      return {
        cancel: () => handle.cancel(),
        promise: handle.promise.then((result) => {
          if (!result.ok) return result
          const targetIndex = result.mesh.faces.findIndex(
            (face) => face.textureId === null,
          )
          if (targetIndex < 0) return result
          const faces = result.mesh.faces.map((face, index) => {
            if (index !== targetIndex || face.textureId !== null) return face
            const color = face.baseColor
            return {
              ...face,
              baseColor: [
                color[0] === 255 ? 254 : color[0] + 1,
                color[1],
                color[2],
                color[3],
              ] as Rgba,
            }
          })
          return { ...result, mesh: { ...result.mesh, faces } }
        }),
      }
    }
    stubPreviewCanvas()
    const document = createCamperWeldDocument()
    const session = new EditorSession(document)
    const renders: PreviewCaptureRenderer[] = []
    const api = makeApi(session, {
      runPostUnion: driftingRunPostUnion,
      renderOptions: {
        rendererFactory: () => {
          const renderer = new PreviewCaptureRenderer()
          renders.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    })

    const cleanPreview = await api.renderScene(
      previewRenderRequest([weldCommand(BOTH)], 0),
    )
    expect(cleanPreview.ok).toBe(true)
    if (!cleanPreview.ok) return
    const cleanDigest = cleanPreview.previewDigest!

    drift = true
    const driftedPreview = await api.renderScene(
      previewRenderRequest([weldCommand(BOTH)], 0),
    )
    expect(driftedPreview.ok).toBe(true)
    if (!driftedPreview.ok) return
    expect(driftedPreview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(driftedPreview.previewDigest).not.toBe(cleanDigest)
    expect(renders).toHaveLength(2)

    // Committing the clean preview receipt while the worker now returns a
    // different exterior/paint result rejects before any publication.
    const rejected = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: cleanDigest,
      commands: [weldCommand(BOTH)],
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.code).toBe('invalid-batch')
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({
          code: 'digest-mismatch',
          path: 'previewDigest',
          field: 'previewDigest',
        }),
      )
    }
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // The drifted candidate commits with its own fresh digest and undoes once.
    const accepted = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: driftedPreview.previewDigest,
      commands: [weldCommand(BOTH)],
    })
    expect(accepted).toMatchObject({ ok: true, revision: 1 })
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(session.canUndo).toBe(false)
  })
})
