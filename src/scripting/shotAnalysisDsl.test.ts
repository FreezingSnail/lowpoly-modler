import { describe, expect, it, vi } from 'vitest'

import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import {
  INSPECTION_QUERY_ALLOWED_FIELDS,
  InspectionError,
  explainInspectionQueryRejection,
  validateInspectionQuery,
  type ShotAnalysisInspectionQuery,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  analyzeShotRange,
  type ShotAnalysisReport,
  type ShotAnalysisSpec,
} from './shotAnalysis'
import sceneToolsSchema from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const at = (x: number, y = 0, z = 0) => ({ x, y, z })

function transform(position: { x: number; y: number; z: number }): Transform {
  return { position, rotation: identity, scale: at(1, 1, 1), pivot: at(0) }
}

function key(frame: number, position: { x: number; y: number; z: number }): PoseKey {
  return { frame, position, rotation: identity, scale: at(1, 1, 1) }
}

const FRONT: NamedCameraRecord = {
  id: 'front',
  name: 'Front',
  projection: 'orthographic',
  orthoHeight: 10,
  position: at(0, 0, 10),
  target: at(0),
}
const CHASE: NamedCameraRecord = {
  id: 'chase',
  name: 'Chase',
  projection: 'orthographic',
  orthoHeight: 10,
  position: at(0, 0, 10),
  target: at(0),
}

function fixture(clip: AnimationClip, cameras: NamedCameraRecord[] = [FRONT]): ProjectDocument {
  return createProject({
    id: `p-analysis-${clip.id}`,
    name: 'Shot analysis DSL fixture',
    groups: [createGroup({ id: 'grp-hero', name: 'Hero group' })],
    parts: [
      createPart({
        id: 'hero',
        name: 'Hero',
        parentGroupId: 'grp-hero',
        transform: transform(at(0)),
        mesh: createBoxMesh({ idPrefix: 'hero' }),
      }),
    ],
    cameras,
    clips: [clip],
  })
}

function chaseDocument(endFrame = 48): ProjectDocument {
  return fixture({
    id: 'clip-main',
    name: 'Chase',
    endFrame,
    loop: false,
    tracks: [{
      nodeId: 'hero',
      keys: [key(0, at(0)), key(endFrame, at(4))],
    }],
    cameraTracks: [{
      cameraId: 'chase',
      keys: [0, endFrame].map((frame) => ({
        frame,
        eye: at(frame === 0 ? 0 : 4, 0, 10),
        rotation: identity,
        focus: 10,
        orthoHeight: 10,
      })),
    }],
  }, [CHASE])
}

function jumpDocument(): ProjectDocument {
  return fixture({
    id: 'clip-main',
    name: 'Jump',
    endFrame: 24,
    loop: false,
    tracks: [{
      nodeId: 'hero',
      keys: [key(0, at(0)), key(9, at(0)), key(10, at(3)), key(24, at(3))],
    }],
  })
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const getSelection = vi.fn(() => ({ partIds: ['hero'], groupIds: [], faceIds: [] }))
  const api = createLiveEditorApi({
    session,
    getSelection,
    getPartViewState: () => createPartViewState({ hiddenPartIds: [], lockedPartIds: [] }),
  })
  return { api, session, getSelection }
}

function validQuery(overrides: Partial<ShotAnalysisInspectionQuery> = {}): ShotAnalysisInspectionQuery {
  return {
    kind: 'shot-analysis',
    clipId: 'clip-main',
    subjectIds: ['hero'],
    source: { kind: 'camera', cameraId: 'front' },
    ...overrides,
  }
}

function expectInspectionCode(run: () => unknown, code: string): InspectionError {
  let caught: unknown
  try {
    run()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
  return caught as InspectionError
}

describe('shot-analysis query registration (4.6.1)', () => {
  it('advertises shot-analysis with fields matching the schema and validator matrix', () => {
    const inspect = sceneToolsSchema.tools.find((tool) => tool.name === 'inspect_scene') as unknown as {
      inputSchema: {
        properties: { query: { oneOf: Array<{ $ref: string }> } }
        $defs: Record<string, { properties: Record<string, { const?: string }> }>
      }
    }
    const refs = inspect.inputSchema.properties.query.oneOf.map((entry) => entry.$ref)
    expect(refs).toContain('#/$defs/shotAnalysisQuery')
    const def = inspect.inputSchema.$defs.shotAnalysisQuery!
    expect(def.properties.kind!.const).toBe('shot-analysis')
    expect(Object.keys(def.properties).sort()).toEqual(
      [...INSPECTION_QUERY_ALLOWED_FIELDS['shot-analysis']].sort(),
    )

    expect(validateInspectionQuery(validQuery({
      baseRevision: 0,
      expectedRevision: 0,
      width: 256,
      height: 256,
      maxSamples: 80,
      maxVertexSamples: 10000,
      safeInset: 0.05,
      repeat: false,
      frameStep: 2,
      fps: 12,
      startFrame: 0,
      endFrame: 24,
      speed: 1,
      direction: 'forward',
      thresholds: { maxWorldSpeedMps: 5, maxProjectedJumpPxPerStep: 50 },
      deliberateExceptions: [{ kind: 'unmarked-jump', subjectId: 'hero', reason: 'teleport gag' }],
      deliberateCropSubjectIds: ['hero'],
      beats: [{ id: 'b1', startFrame: 0, endFrameExclusive: 12, name: 'First' }],
      cuts: [12],
      cursor: { revision: 0, offset: 1 },
      source: { kind: 'viewport', pose: {
        position: at(0, 0, 10), target: at(0), projection: 'perspective',
        fovDegrees: 50, shift: { x: 0.1, y: 0 },
      } },
    }))).toEqual([])

    const invalid: ShotAnalysisInspectionQuery[] = [
      { ...validQuery(), hiddenPartIds: ['hero'] } as ShotAnalysisInspectionQuery,
      { ...validQuery(), clipId: undefined } as unknown as ShotAnalysisInspectionQuery,
      { ...validQuery(), subjectIds: [] },
      { ...validQuery(), subjectIds: ['hero', 'hero'] },
      { ...validQuery(), width: 0 },
      { ...validQuery(), height: 1025 },
      { ...validQuery(), maxSamples: 0 },
      { ...validQuery(), maxVertexSamples: -1 },
      { ...validQuery(), safeInset: 0.5 },
      { ...validQuery(), thresholds: { maxWorldSpeedMps: -1 } },
      { ...validQuery(), deliberateExceptions: [{ reason: '  ' }] },
      { ...validQuery(), deliberateCropSubjectIds: ['other'] },
      { ...validQuery(), beats: [
        { id: 'a', startFrame: 0, endFrameExclusive: 12 },
        { id: 'b', startFrame: 10, endFrameExclusive: 20 },
      ] },
      { ...validQuery(), cuts: [12, 6] },
      { ...validQuery(), cursor: { revision: 0, offset: 0 } },
      { ...validQuery(), source: { kind: 'unsupported' } } as unknown as ShotAnalysisInspectionQuery,
      { ...validQuery(), baseRevision: -1 },
      { ...validQuery(), expectedRevision: 1.5 },
    ]
    for (const query of invalid) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
      expect(validateInspectionQuery(query)[0]!.code).toBe('invalid-arguments')
    }
    const rejection = explainInspectionQueryRejection(
      validateInspectionQuery({ ...validQuery(), safeInset: 0.5 }),
      'shot-analysis',
    )
    expect(rejection).toMatchObject({ reason: 'invalid-field', path: 'query.safeInset' })
  })

  it('dispatches smooth-chase analysis through inspectDetails and matches the library exactly', () => {
    const document = chaseDocument()
    const { api, session, getSelection } = setup(document)
    const query: ShotAnalysisInspectionQuery = {
      kind: 'shot-analysis',
      clipId: 'clip-main',
      subjectIds: ['hero'],
      source: { kind: 'camera', cameraId: 'chase', animated: true },
      width: 512,
      height: 512,
      maxSamples: 32,
      thresholds: {
        maxWorldSpeedMps: 5,
        maxCameraSpeedMps: 5,
        maxAccelerationMps2: 5,
        maxAngularRateDegPerSec: 90,
        maxProjectedDriftPxPerSec: 1000,
      },
    }
    const before = JSON.stringify(document)
    const result = api.inspectDetails(query) as ShotAnalysisInspectionResultLike
    const library: ShotAnalysisReport = analyzeShotRange(document, {
      ...query,
      baseRevision: 0,
    } as ShotAnalysisSpec)

    expect(result.kind).toBe('shot-analysis')
    expect(result.revision).toBe(0)
    expect(result.nextCursor).toBeNull()
    expect(result.verdict).toBe('sampled-pass')
    expect(result.coverage).toEqual(library.coverage)
    expect(result.samples).toEqual(library.samples)
    expect(result.derivatives).toEqual(library.derivatives)
    expect(result.findings).toEqual(library.findings)
    expect(result.beats).toEqual(library.beats)
    expect(result.thresholds).toEqual(library.thresholds)
    expect(result.cutTransitions).toEqual(library.cutTransitions)
    expect(result.coverage.scheduled).toBe(49)
    expect(result.samples[0]!.tags).toContain('first-displayed')
    expect(result.beats[0]!.cameraTravel?.pathLengthM).toBeCloseTo(4, 6)
    for (const derivative of result.derivatives) {
      expect(derivative.cameraSpeedMps).toBeCloseTo(2, 6)
      expect(derivative.subjects[0]!.worldSpeedMps).toBeCloseTo(2, 6)
    }
    // Read-only: document, revision, history and selection are untouched.
    expect(JSON.stringify(document)).toBe(before)
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(getSelection).not.toHaveBeenCalled()
  })

  it('matches the library unmarked-jump verdict, lesson and bounded next inspection', () => {
    const document = jumpDocument()
    const { api, session } = setup(document)
    const query = validQuery({
      maxSamples: 32,
      thresholds: { maxWorldSpeedMps: 5, maxProjectedJumpPxPerStep: 50 },
    })
    const result = api.inspectDetails(query) as ShotAnalysisInspectionResultLike
    const library = analyzeShotRange(document, { ...query, baseRevision: 0 } as ShotAnalysisSpec)
    expect(result.verdict).toBe('fail')
    expect(result.findings).toEqual(library.findings)
    expect(result.beats).toEqual(library.beats)
    const jump = result.findings.find((finding) => finding.kind === 'unmarked-jump')!
    expect(jump.severity).toBe('fail')
    expect(jump.sourceFrame).toBe(10)
    expect(jump.measured).toBeCloseTo(153.6, 3)
    expect(jump.suggestedOwner).toBe('animation')
    expect(jump.nextInspection.outputIndexRange).toEqual([7, 12])
    expect(result.beats[0]!.worst.jumpPx?.px).toBeCloseTo(153.6, 3)
    expect(session.revision).toBe(0)
  })

  it('fails closed on stale pins, stale cursors, invalid cursors and live revision movement', () => {
    const document = jumpDocument()
    const { api, session } = setup(document)
    const query = validQuery()

    expectInspectionCode(() => api.inspectDetails({ ...query, baseRevision: 1 }), 'stale-revision')
    expectInspectionCode(() => api.inspectDetails({ ...query, expectedRevision: 1 }), 'stale-revision')
    expectInspectionCode(() => api.inspectDetails({ ...query, cursor: { revision: 1, offset: 1 } }), 'stale-revision')
    expectInspectionCode(() => api.inspectDetails({ ...query, cursor: { revision: 0, offset: 999 } }), 'invalid-arguments')
    // Live session revision provider: a real edit advancing session.revision
    // during analysis is observed (never a pinned constant) and discards results.
    const movedSession = setup(jumpDocument())
    let moved = false
    expectInspectionCode(
      () => movedSession.api.inspectDetails(query, {
        isCurrent: () => {
          if (!moved) {
            moved = true
            const applied = movedSession.api.execute({
              dslVersion: 1,
              baseRevision: 0,
              commands: [{ type: 'create-group', groupId: 'grp-new', name: 'New group' }],
            })
            expect(applied.ok).toBe(true)
          }
          return true
        },
      }),
      'stale-revision',
    )
    expect(movedSession.session.revision).toBe(1)
    expect(session.revision).toBe(0)
  })

  it('distinguishes cancellation from stale-revision and invalid-arguments', () => {
    const document = jumpDocument()
    const { api } = setup(document)
    const query = validQuery()
    const controller = new AbortController()
    controller.abort()
    expectInspectionCode(() => api.inspectDetails(query, { signal: controller.signal }), 'cancelled')
    expectInspectionCode(() => api.inspectDetails(query, { isCurrent: () => false }), 'stale-revision')
    expectInspectionCode(() => api.inspectDetails({ ...query, clipId: 'missing' }), 'invalid-arguments')
    expectInspectionCode(() => api.inspectDetails({ ...query, subjectIds: ['missing'] }), 'invalid-arguments')
  })

  it('pages sample rows with a revision-pinned cursor while keeping coverage and findings whole', () => {
    const document = chaseDocument(120)
    const { api, session } = setup(document)
    const query = validQuery({
      source: { kind: 'camera', cameraId: 'chase', animated: true },
      maxSamples: 80,
      thresholds: { maxWorldSpeedMps: 5, maxCameraSpeedMps: 5 },
    })
    const first = api.inspectDetails(query) as ShotAnalysisInspectionResultLike
    expect(first.coverage.inspected).toBe(80)
    expect(first.samples).toHaveLength(64)
    expect(first.nextCursor).toEqual({ revision: 0, offset: 64 })
    const second = api.inspectDetails({
      ...query,
      cursor: first.nextCursor!,
    }) as ShotAnalysisInspectionResultLike
    expect(second.samples).toHaveLength(16)
    expect(second.nextCursor).toBeNull()
    expect(second.coverage).toEqual(first.coverage)
    expect(second.findings).toEqual(first.findings)
    expect(second.beats).toEqual(first.beats)
    const library = analyzeShotRange(document, { ...query, baseRevision: 0 } as ShotAnalysisSpec)
    expect(first.samples.map((s) => s.sampleId)).toEqual(library.samples.slice(0, 64).map((s) => s.sampleId))
    expect(second.samples.map((s) => s.sampleId)).toEqual(library.samples.slice(64).map((s) => s.sampleId))
    expectInspectionCode(
      () => api.inspectDetails({ ...query, cursor: { revision: 7, offset: 64 } }),
      'stale-revision',
    )
    expectInspectionCode(
      () => api.inspectDetails({ ...query, cursor: { revision: 0, offset: 80 } }),
      'invalid-arguments',
    )
    expect(session.revision).toBe(0)
  })
})

interface ShotAnalysisInspectionResultLike extends ShotAnalysisReport {
  nextCursor: { revision: number; offset: number } | null
}
