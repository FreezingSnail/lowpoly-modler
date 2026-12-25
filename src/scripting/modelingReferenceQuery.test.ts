/**
 * Published inspection-query recipes (lowpoly-modler-dtw.4): every example in
 * the shared `query-recipe-examples.json` fixture must validate with the real
 * TypeScript query parser and execute read-only against a seeded fixture for
 * that kind. The edit-batch-preflight example is demonstrated as a read-only
 * query followed by a write of the unchanged commands and revision.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createCharacterFixture } from '../editor/characterFixture'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { InspectionError, validateEditBatch, validateInspectionQuery } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import recipeExamples from '../../src-tauri/crates/modler-mcp/fixtures/query-recipe-examples.json'
import sceneToolsSchema from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'

const IDENTITY = createIdentityTransform()
const ASYNC_ONLY_QUERY_KINDS = new Set(['weld-preview'])
const PAGINATED = new Set([
  'summary',
  'groups',
  'clip-track-summary',
  'clips',
  'keys',
  'uv-layout',
  'intersections',
  'contact-graph',
  'scoped-diagnostics',
  'shared-rig',
  'part-topology',
  'parts',
  'faces',
  'changes',
  'geometry',
  'simplify-preview',
  'pack-preview',
  'primitive-segments-preview',
  'cinematic-bindings',
  'materials',
  'relief-pages',
  'spatial',
  'solid-palette',
  'surface-analysis',
  'cameras',
  'camera-keys',
  'instances',
  'shot-regions',
  'shot-analysis',
])

function advertisedKinds(): string[] {
  const tools = sceneToolsSchema.tools as Array<Record<string, unknown>>
  const inspect = tools.find((tool) => tool.name === 'inspect_scene') as {
    inputSchema: {
      $defs: Record<string, { properties: { kind: { const: string } } }>
      properties: { query: { oneOf: Array<{ $ref: string }> } }
    }
  }
  return inspect.inputSchema.properties.query.oneOf.map((ref) => {
    const name = ref.$ref.replace('#/$defs/', '')
    return inspect.inputSchema.$defs[name].properties.kind.const
  })
}

function socketGroup(
  id: string,
  name: string,
  role: 'mount' | 'hitch' | 'ground-contact' | 'placement',
  parentGroupId: string | null,
  position: { x: number; y: number; z: number },
  spanM?: number,
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: { ...IDENTITY, position },
    extras: {
      socket: {
        version: 1,
        name,
        role,
        ...(spanM === undefined ? {} : { spanM }),
      },
    },
  })
}

function quadPart(
  id: string,
  name: string,
  parentGroupId: string | null,
  faceId: string,
  mappedTextureId: string | null,
  color: Rgba,
): PartRecord {
  return createPart({
    id,
    name,
    parentGroupId,
    transform: IDENTITY,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -0.5, y: -0.5, z: 0 } },
        { id: `${id}-v1`, position: { x: 0.5, y: -0.5, z: 0 } },
        { id: `${id}-v2`, position: { x: 0.5, y: 0.5, z: 0 } },
        { id: `${id}-v3`, position: { x: -0.5, y: 0.5, z: 0 } },
      ],
      faces: [
        mappedTextureId === null
          ? {
              id: faceId,
              vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
              baseColor: color,
              textureId: null,
              slot: null,
              uvs: null,
            }
          : {
              id: faceId,
              vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
              baseColor: color,
              textureId: mappedTextureId,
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

function seededDocument(): ProjectDocument {
  const texture: TextureRecord = {
    id: 'texture-main',
    ownerPartId: 'part-sign',
    width: 8,
    height: 8,
    pixels: new Uint8Array(8 * 8 * 4).fill(200),
    layout: { regions: [], locked: false },
  }
  const clip: AnimationClip = {
    id: 'clip-idle',
    name: 'Idle',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-sign',
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
    cameraTracks: [
      {
        cameraId: 'camera-front',
        keys: [
          {
            frame: 0,
            eye: { x: 0, y: 2, z: 10 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            focus: 10,
            fovDegrees: 50,
          },
        ],
      },
    ],
  }
  const partWall = createPrimitivePart({
    id: 'part-wall',
    name: 'Wall',
    kind: 'cylinder',
    segments: 8,
    parentGroupId: 'group-building',
    transform: { ...IDENTITY, position: { x: 0, y: 1, z: 2 } },
  })
  return createProject({
    id: 'project-query-recipes',
    name: 'Query recipes',
    groups: [
      createGroup({ id: 'group-building', name: 'Building' }),
      createGroup({
        id: 'root-splitter',
        name: 'Splitter',
        extras: {
          assetProfile: {
            version: 1,
            assetId: 'splitter',
            family: 'aero',
            units: 'meters',
            up: '+Y',
            forward: '+X',
            right: '+Z',
            origin: { position: [0, 0, 0], label: 'origin' },
          },
        },
      }),
      socketGroup('socket-ground-l', 'contact-l', 'ground-contact', 'root-splitter', {
        x: -1,
        y: 0,
        z: 0,
      }),
      socketGroup('socket-ground-r', 'contact-r', 'ground-contact', 'root-splitter', {
        x: 1,
        y: 0,
        z: 0,
      }),
      socketGroup('socket-mount', 'mount-main', 'mount', 'root-splitter', { x: 0, y: 0.4, z: 0 }, 1.8),
      createGroup({
        id: 'group-shuttle',
        name: 'Shuttle',
        transform: { ...IDENTITY, position: { x: 2, y: 0, z: 0 } },
      }),
      socketGroup('socket-shuttle-hitch', 'hitch-main', 'hitch', 'group-shuttle', { x: 0, y: 1, z: 0 }, 1.2),
      createGroup({ id: 'group-dock', name: 'Dock' }),
      socketGroup('socket-dock-mount', 'mount-dock', 'mount', 'group-dock', { x: 0, y: 0.4, z: 0 }, 1.8),
    ],
    parts: [
      quadPart(
        'part-sign',
        'Sign',
        'group-building',
        'part-sign-face-front',
        'texture-main',
        [235, 180, 60, 255],
      ),
      partWall,
      createPrimitivePart({
        id: 'part-body',
        name: 'Body',
        kind: 'box',
        parentGroupId: 'root-splitter',
        transform: { ...IDENTITY, position: { x: 0, y: 0.5, z: 0 } },
      }),
    ],
    textures: [texture],
    clips: [clip],
    cameras: [
      {
        id: 'camera-front',
        name: 'Front',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
    ],
    materials: [
      {
        id: 'material-main',
        name: 'Main',
        color: [200, 200, 200, 255],
      },
    ],
  })
}

function setup(document: ProjectDocument = seededDocument()) {
  const session = new EditorSession(document)
  const selection = { partIds: ['part-sign'], groupIds: [], faceIds: [] }
  const getSelection = vi.fn(() => selection)
  const api = createLiveEditorApi({
    session,
    getSelection,
    getPartViewState: () => createPartViewState({ hiddenPartIds: [], lockedPartIds: [] }),
  })
  return { api, session, getSelection }
}

const examples = (
  recipeExamples as unknown as {
    examples: Record<string, { query: Record<string, unknown>; result: Record<string, unknown> }>
  }
).examples

describe('published inspection query recipes', () => {
  it('covers every advertised kind with parser-valid examples and next pages', () => {
    const kinds = advertisedKinds()
    expect(kinds.length).toBe(52)
    expect(Object.keys(examples).sort()).toEqual([...kinds].sort())
    for (const kind of kinds) {
      const example = examples[kind]
      expect(example, kind).toBeDefined()
      expect(validateInspectionQuery(example.query), kind).toEqual([])
      expect(example.query.kind, kind).toBe(kind)
      expect(example.result.kind, kind).toBe(kind)
      if (PAGINATED.has(kind)) {
        expect(
          validateInspectionQuery({
            ...example.query,
            cursor: { revision: 3, offset: 64 },
          }),
          `${kind} next page`,
        ).toEqual([])
      }
    }
    expect(examples.groups.query).toMatchObject({
      kind: 'groups',
      parentGroupId: 'root-splitter',
      includeDescendants: true,
    })
    expect(examples.groups.result).toMatchObject({
      kind: 'groups',
      scope: { parentGroupId: 'root-splitter', includeDescendants: true },
    })
    expect(examples.keys.query).toMatchObject({
      kind: 'keys',
      clipId: 'clip-idle',
      nodeId: 'part-sign',
    })
    expect(examples.keys.result.items).toEqual([
      expect.objectContaining({
        nodeId: 'part-sign',
        scale: { x: 1, y: 1, z: 1 },
        authoredScale: false,
      }),
    ])
    expect(examples['motion-analysis'].query).toMatchObject({
      kind: 'motion-analysis',
      clipId: 'clip-idle',
      targetIds: ['part-sign'],
      relativeTo: 'part-wall',
      frameRange: { start: 0, end: 24, step: 10 },
    })
    expect(examples['motion-analysis'].result).toMatchObject({
      kind: 'motion-analysis',
      requestedFrameCount: 4,
      evaluatedFrames: [0, 10, 20, 24],
    })
    expect(examples['surface-analysis'].query).toMatchObject({
      kind: 'surface-analysis',
      partId: 'part-sign',
      includeSheetEvidence: true,
    })
    expect(examples['surface-analysis'].result).toMatchObject({
      kind: 'surface-analysis',
      partCount: 1,
      faceCount: 1,
      sheetCount: 1,
      coverage: {
        unit: 'square-meters',
        measuredArea: 1,
        mapped: { faceCount: 1, area: 1, fraction: 1, denominator: 1 },
      },
      sheetEvidence: {
        status: 'complete',
        partial: false,
        reason: null,
        caps: { decodedBytes: 4194304, pageBytes: 4000, pageRows: 64 },
        work: { decodedBytes: 256, colorBytes: 256, normalBytes: 0 },
      },
    })
    expect(examples['color-consolidation-proposal'].query).toMatchObject({
      kind: 'color-consolidation-proposal',
      partId: 'part-sign',
      maxChannelDelta: 2,
    })
    expect(examples['color-consolidation-proposal'].result).toMatchObject({
      kind: 'color-consolidation-proposal',
      scope: { groupId: null, partId: 'part-sign', includeDescendants: false },
      maxChannelDelta: 2,
      status: 'noop',
      faceCount: 1,
      candidateFaceCount: 0,
      excludedFaceCount: 1,
      exclusions: { faceCount: 1, reasons: { mapped: 1 } },
      batch: null,
      proposalDigest: null,
      prospective: null,
    })
  })

  it('executes every example read-only against a seeded fixture', () => {
    const { api, session, getSelection } = setup()
    const document = session.document
    const revision = session.revision
    const selection = getSelection()
    getSelection.mockClear()
    expect(revision).toBe(0)
    // Preflight is validated separately as it needs a matching baseRevision;
    // every other example reads the seeded revision 0 scene.
    for (const kind of advertisedKinds()) {
      if (ASYNC_ONLY_QUERY_KINDS.has(kind)) continue
      const example = examples[kind]
      const fixture = ['target-preview', 'saved-poses', 'pose-preview'].includes(kind)
        ? setup(createCharacterFixture()) : { api, session }
      const result = fixture.api.inspectDetails(example.query) as { kind: string; revision?: number }
      expect(fixture.session.canUndo, kind).toBe(false)
      expect(fixture.session.revision, kind).toBe(0)
      expect(result.kind, kind).toBe(kind)
      if ('revision' in result) {
        expect(result.revision, kind).toBe(revision)
      }
      expect(session.document, kind).toBe(document)
      expect(session.revision, kind).toBe(revision)
      expect(session.canUndo, kind).toBe(false)
    }
    // weld-preview shares the cancellable weld worker and cannot run on the
    // synchronous inspection transport; it reports that limit honestly.
    let syncWeldPreview: unknown
    try {
      syncWeldPreview = api.inspectDetails(examples['weld-preview'].query)
    } catch (error) {
      syncWeldPreview = error
    }
    expect(syncWeldPreview).toBeInstanceOf(InspectionError)
    expect((syncWeldPreview as InspectionError).code).toBe('worker-unavailable')
    expect(session.document).toBe(document)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(getSelection).toHaveBeenCalled()
    expect(selection).toEqual({ partIds: ['part-sign'], groupIds: [], faceIds: [] })

    const socketFit = api.inspectDetails(examples['socket-fit'].query) as {
      ok: boolean
      code?: string
    }
    expect(socketFit.ok, socketFit.code).toBe(true)
    const assetCheck = api.inspectDetails(examples['asset-check'].query) as {
      rootGroupId: string
      pass: boolean
    }
    expect(assetCheck.rootGroupId).toBe('root-splitter')
    expect(assetCheck.pass).toBe(true)
    const groups = api.inspectDetails(examples['groups'].query) as {
      scope: { parentGroupId: string | null; includeDescendants: boolean }
      items: Array<{ id: string; parentGroupId: string | null }>
    }
    expect(groups.scope).toEqual({
      parentGroupId: 'root-splitter',
      includeDescendants: true,
    })
    expect(groups.items.map((row) => row.id)).toEqual([
      'socket-ground-l',
      'socket-ground-r',
      'socket-mount',
    ])
    expect(groups.items.every((row) => row.parentGroupId === 'root-splitter')).toBe(true)
    const filteredKeys = api.inspectDetails(examples['keys'].query) as {
      items: Array<{ nodeId: string; authoredScale: boolean }>
    }
    expect(filteredKeys.items).toHaveLength(1)
    expect(filteredKeys.items[0]).toMatchObject({
      nodeId: 'part-sign',
      authoredScale: false,
    })
    const facePaint = api.inspectDetails(examples['face-paint'].query) as {
      faceId: string
      partId: string
      texture: { textureId: string } | null
    }
    expect(facePaint.faceId).toBe('part-sign-face-front')
    expect(facePaint.partId).toBe('part-sign')
    expect(facePaint.texture?.textureId).toBe('texture-main')
    const motion = api.inspectDetails(examples['motion-analysis'].query) as {
      kind: string
      status: string
      evaluatedFrames: number[]
      evaluatedFrameCount: number
      requestedFrameCount: number
      pairs: unknown[]
      sampling: {
        integerFramesOnly: boolean
        betweenSamplesMeasured: boolean
        volumeContainmentMeasured: boolean
      }
    }
    expect(motion.kind).toBe('motion-analysis')
    expect(motion.status).toBe('complete')
    expect(motion.evaluatedFrames).toEqual([0, 10, 20, 24])
    expect(motion.evaluatedFrameCount).toBe(4)
    expect(motion.requestedFrameCount).toBe(4)
    expect(motion.pairs).toEqual([])
    expect(motion.sampling).toEqual({
      integerFramesOnly: true,
      betweenSamplesMeasured: false,
      volumeContainmentMeasured: false,
    })
    const surface = api.inspectDetails(examples['surface-analysis'].query) as unknown as {
      kind: string
      scope: { groupId: string | null; partId: string | null; includeDescendants: boolean }
      faceCount: number
      sheetCount: number
      baseColors: { top: Array<{ color: number[]; faceCount: number }> }
      solidColors: { top: unknown[] }
      coverage: {
        measuredArea: number
        mapped: { faceCount: number; area: number; fraction: number; denominator: number }
      }
      sheets: Array<{
        textureId: string
        normalMap: unknown
        evidence?: {
          status: string
          color: { digest: string; texels: { texelCount: number } }
          normal: { stored: boolean; digest: string | null }
        }
      }>
      sheetEvidence: {
        status: string
        partial: boolean
        reason: string | null
        caps: { decodedBytes: number; pageBytes: number; pageRows: number }
        work: { decodedBytes: number; colorBytes: number; normalBytes: number }
      }
      nextCursor: unknown
    }
    expect(surface.kind).toBe('surface-analysis')
    expect(surface.scope).toEqual({
      groupId: null,
      partId: 'part-sign',
      includeDescendants: false,
    })
    expect(surface.faceCount).toBe(1)
    expect(surface.sheetCount).toBe(1)
    expect(surface.baseColors.top).toEqual([
      { color: [235, 180, 60, 255], faceCount: 1, area: 1, partCount: 1 },
    ])
    expect(surface.solidColors.top).toEqual([])
    expect(surface.coverage).toMatchObject({
      measuredArea: 1,
      mapped: { faceCount: 1, area: 1, fraction: 1, denominator: 1 },
    })
    expect(surface.sheets).toEqual([
      expect.objectContaining({
        textureId: 'texture-main',
        normalMap: null,
        evidence: expect.objectContaining({
          status: 'measured',
          color: expect.objectContaining({
            digest:
              '4503a8b6af7a6ca1a3cb562a591dd9a31021d60713707c90007073a5dae27333',
            texels: expect.objectContaining({ texelCount: 64 }),
          }),
          normal: expect.objectContaining({
            stored: false,
            enabled: false,
            effective: false,
            digest: null,
          }),
        }),
      }),
    ])
    expect(surface.sheetEvidence).toMatchObject({
      status: 'complete',
      partial: false,
      reason: null,
      caps: { decodedBytes: 4194304, pageBytes: 4000, pageRows: 64 },
    })
    expect(surface.nextCursor).toBeNull()
    const consolidation = api.inspectDetails(
      examples['color-consolidation-proposal'].query,
    ) as unknown as {
      kind: string
      status: string
      faceCount: number
      excludedFaceCount: number
      exclusions: { faceCount: number; reasons: { mapped: number } }
      batch: unknown
      proposalDigest: unknown
      prospective: unknown
      blockers: unknown[]
    }
    expect(consolidation.kind).toBe('color-consolidation-proposal')
    expect(consolidation.status).toBe('noop')
    expect(consolidation.faceCount).toBe(1)
    expect(consolidation.excludedFaceCount).toBe(1)
    expect(consolidation.exclusions).toMatchObject({
      faceCount: 1,
      reasons: { mapped: 1 },
    })
    expect(consolidation.batch).toBeNull()
    expect(consolidation.proposalDigest).toBeNull()
    expect(consolidation.prospective).toBeNull()
    expect(consolidation.blockers).toEqual([])
  })

  it('demonstrates edit-batch-preflight then apply with unchanged commands and revision and no write during preflight', () => {
    const { api, session, getSelection } = setup()
    const document = session.document
    const revision = session.revision
    const selectionBefore = { ...getSelection() }
    const preflightQuery = examples['edit-batch-preflight'].query as {
      baseRevision: number
      commands: unknown[]
    }
    expect(preflightQuery.baseRevision).toBe(revision)
    expect('dslVersion' in preflightQuery).toBe(false)
    expect('label' in preflightQuery).toBe(false)

    const preflight = api.inspectDetails(preflightQuery) as {
      kind: string
      ok: boolean
      complete: boolean
      revision: number
      planned: { groupCount: number }
      affected: { groupCount: number }
    }
    expect(preflight.kind).toBe('edit-batch-preflight')
    expect(preflight.ok).toBe(true)
    expect(preflight.complete).toBe(true)
    expect(preflight.revision).toBe(revision)
    expect(preflight.planned.groupCount).toBe(document.groups.length + 1)
    expect(preflight.affected.groupCount).toBe(1)

    // Read-only: no document, revision, history, dirty or selection change.
    expect(session.document).toBe(document)
    expect(session.committedDocument).toBe(document)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(getSelection()).toEqual(selectionBefore)

    // Apply the unchanged commands at the same unchanged revision in the
    // separate write envelope; no kind field, dslVersion 1 added by apply.
    const applyEnvelope = {
      dslVersion: 1,
      baseRevision: preflightQuery.baseRevision,
      commands: preflightQuery.commands,
    }
    expect(validateEditBatch(applyEnvelope)).toEqual([])
    const applied = api.execute(applyEnvelope)
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.revision).toBe(revision + 1)
    expect(session.revision).toBe(revision + 1)
    expect(session.canUndo).toBe(true)
    expect(session.document.groups.some((group) => group.id === 'group-note')).toBe(true)
    expect(applied.affected.groupIds).toContain('group-note')
  })
})
