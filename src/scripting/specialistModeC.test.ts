/**
 * Deterministic native mode C evidence for lowpoly-modler-ej2.11.
 *
 * Runs the checked-in kiosk blockout, geometry and surface fixtures on a
 * disposable native editor session (no live model run), verifies the protected
 * window stays visible in the same approved front and three-quarter views and
 * the painted faces survive the sequence, and checks the deterministic mode C
 * orchestration/review loop fixtures keep fresh isolated role contexts,
 * explicit reviewer routing and a single sequential writer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type PartRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import type { SpatialInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import blockoutBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-blockout-batch.json'
import geometryBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-geometry-batch.json'
import surfaceBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-surface-batch.json'
import evidenceBlockout from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-review-evidence-blockout.json'
import evidenceFinal from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-review-evidence-final.json'
import verdictRevise from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-review-verdict-revise.json'
import verdictPass from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-review-verdict-pass.json'
import orchestrationFixture from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-orchestration.json'
import compositionFixture from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-composition-decision.json'
import reviewEvidenceIncomplete from '../../src-tauri/crates/modler-mcp/fixtures/specialist-review-evidence-incomplete.json'
import reviewerConfig from '../../src-tauri/crates/modler-mcp/fixtures/specialist-config-kiosk-reviewer.json'
import fallbackFixture from '../../src-tauri/crates/modler-mcp/fixtures/specialist-mode-c-delegation-unsupported.json'
import benchmarkModeCFixture from '../../scripts/benchmark/specialist-benchmark-mode-c-fixture.json'
import benchmarkModeCReport from '../../scripts/benchmark/specialist-benchmark-mode-c-sample-report.json'

type FixtureBatch = {
  dslVersion: number
  baseRevision: number
  label?: string
  commands: Array<Record<string, unknown>>
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

class FrameRenderer {
  outputColorSpace = ''
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {}
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = 85
      out[offset + 1] = 96
      out[offset + 2] = 112
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function batchAt(fixture: FixtureBatch, baseRevision: number) {
  const batch = clone(fixture) as FixtureBatch
  batch.baseRevision = baseRevision
  batch.commands = batch.commands.map((command) => {
    const copy = clone(command) as Record<string, unknown>
    delete copy.baseRevision
    return copy
  })
  return batch
}

function spatial(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
  return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
}

function fixtureBox(
  id: string,
  position: Vec3,
  scale: Vec3,
  parentGroupId?: string,
): PartRecord {
  return createPart({
    id,
    name: id,
    mesh: createBoxMesh({ idPrefix: id }),
    ...(parentGroupId === undefined ? {} : { parentGroupId }),
    transform: {
      ...createIdentityTransform(),
      position,
      scale,
    },
  })
}

function compositionDocument(): ReturnType<typeof createProject> {
  return createProject({
    id: 'project-composition-demo',
    name: 'Composition demo',
    groups: [createGroup({ id: 'group-hull', name: 'Hull' })],
    cameras: [
      {
        id: 'square-camera',
        name: 'Square',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      },
      {
        id: 'side-camera',
        name: 'Side',
        position: { x: 10, y: 0, z: 0 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      },
    ],
    parts: [
      fixtureBox('part-hull', { x: 0, y: 0, z: 0 }, { x: 2, y: 0.4, z: 0.8 }, 'group-hull'),
      fixtureBox('part-bridge', { x: 0, y: 0.3, z: 0 }, { x: 1.2, y: 0.2, z: 0.4 }),
      fixtureBox('part-bridge-cover', { x: 0, y: 0.3, z: 2 }, { x: 1.5, y: 0.8, z: 0.1 }),
      fixtureBox('part-rail-left', { x: -0.7, y: 0.45, z: 0 }, { x: 0.1, y: 0.1, z: 0.4 }),
      fixtureBox('part-rail-right', { x: 0.7, y: 0.45, z: 0 }, { x: 0.1, y: 0.1, z: 0.4 }),
    ],
  })
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('mode C isolated specialist orchestration fixture', () => {
  it('directs director -> blockout -> review -> geometry -> surface -> fresh review with isolated contexts and one writer', () => {
    expect(orchestrationFixture.kind).toBe('mode-c-orchestration-fixture')
    expect(orchestrationFixture.config.workflow).toBe('isolated-specialists')
    expect(orchestrationFixture.config.stages).toEqual(['blockout', 'geometry', 'surface'])
    expect(orchestrationFixture.config.reviewAfter).toEqual(['blockout', 'surface'])
    expect(orchestrationFixture.config.models.byRole.reviewer).toEqual(
      orchestrationFixture.config.models.default,
    )
    const roles = orchestrationFixture.script.map((entry) => entry.role)
    expect(roles).toEqual(['director', 'blockout', 'reviewer', 'geometry', 'surface', 'reviewer'])
    const revisions = orchestrationFixture.script.map((entry) => entry.revision)
    expect(revisions).toEqual([7, 8, 8, 9, 10, 10])

    const [director, blockout, firstReview, geometry, surface, finalReview] =
      orchestrationFixture.script
    expect(director.handoff?.fromRole).toBe('director')
    expect(director.handoff?.nextRole).toBe('blockout')
    expect(blockout.handoff?.fromRole).toBe('blockout')
    expect(blockout.handoff?.nextRole).toBe('geometry')
    expect(geometry.handoff?.fromRole).toBe('geometry')
    expect(geometry.handoff?.nextRole).toBe('surface')
    expect(surface.handoff?.fromRole).toBe('surface')

    // The first fresh reviewer reports a measured finding routed to geometry;
    // the final fresh reviewer rechecks the same approved views and passes.
    expect(firstReview.review?.outcome).toBe('revision-required')
    expect(firstReview.review?.evidenceComplete).toBe(true)
    expect(firstReview.review?.views).toEqual([
      { id: 'front', camera: { view: 'front' } },
      { id: 'three-quarter', camera: { view: 'three-quarter' } },
    ])
    expect(firstReview.review?.findings[0].suggestedOwnerRole).toBe('geometry')
    expect(firstReview.review?.findings[0].basis).toBe('measured')
    expect(firstReview.review?.findings[0].verificationCriterion).toContain('same front and three-quarter')
    expect(finalReview.review?.outcome).toBe('pass')
    expect(finalReview.review?.views).toEqual(firstReview.review?.views)
    expect(finalReview.review?.findings).toEqual([])
    // Fresh review fixtures never claim approval, transcripts or credentials.
    const orchestrationJson = JSON.stringify(orchestrationFixture).toLowerCase()
    expect(orchestrationJson).not.toContain('authorapproval')
    expect(orchestrationJson).not.toContain('credentials')
    expect(orchestrationJson).not.toContain('handofftranscript')
    expect(orchestrationJson).not.toContain('"approved":true')
    expect(orchestrationFixture.config.delegation).toMatchObject({
      supported: true,
      fallback: 'staged-single-context',
    })

    // Unsupported delegation uses an explicit documented fallback, never a
    // silent isolated run.
    expect(fallbackFixture.config.delegation).toEqual({
      supported: false,
      fallback: 'staged-single-context',
    })
  })

  it('keeps review evidence fixtures aligned across the loop with no fabricated approval', () => {
    expect(evidenceBlockout.revision).toBe(8)
    expect(evidenceFinal.revision).toBe(10)
    expect(evidenceBlockout.views.map((view) => view.id)).toEqual(['front', 'three-quarter'])
    expect(evidenceFinal.views.map((view) => view.id)).toEqual(['front', 'three-quarter'])
    expect(evidenceBlockout.views.map((view) => view.camera)).toEqual(
      evidenceFinal.views.map((view) => view.camera),
    )
    expect(verdictRevise.outcome).toBe('revision-required')
    expect(verdictRevise.findings[0].suggestedOwnerRole).toBe('geometry')
    expect(verdictRevise.findings[0].basis).toBe('measured')
    expect(verdictPass).toEqual({ outcome: 'pass', findings: [] })
    expect(JSON.stringify(verdictRevise)).not.toContain('approval')
    const evidenceDefect = evidenceBlockout.observations.find(
      (observation) => observation.evidence === 'measured' && observation.status === 'partial',
    )
    expect(evidenceDefect).toBeDefined()
    expect(evidenceDefect?.affectedIds).toContain('group-kiosk')
  })

  it('keeps the simulated mode C benchmark fixture/report clearly labelled with no fabricated winner', () => {
    expect(benchmarkModeCFixture.kind).toBe('specialist-benchmark-mode-c-fixture')
    expect(benchmarkModeCFixture.synthetic).toBe(true)
    expect(benchmarkModeCFixture.attemptedRealCalls).toBe(0)
    expect(benchmarkModeCReport.kind).toBe('specialist-benchmark-mode-c-report')
    expect(benchmarkModeCReport).toMatchObject({
      reportKind: 'deterministic-fixture',
      synthetic: true,
      simulated: true,
      evidenceStatus: 'synthetic-fixture',
    })
    expect(benchmarkModeCReport.evidence.provenance).toBe('simulated-fixture')
    expect(benchmarkModeCReport.realModelCalls).toMatchObject({
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(benchmarkModeCReport.summary).toMatchObject({
      claimedWin: null,
      simulated: true,
      status: 'completed',
      passed: true,
    })
    expect(benchmarkModeCReport.contexts).toHaveLength(6)
    expect(benchmarkModeCReport.contexts.every((context) => context.freshContext)).toBe(true)
    expect(benchmarkModeCReport.contexts.every((context) => !context.authorSelfAssessmentIncluded)).toBe(true)
    expect(benchmarkModeCReport.contexts.every((context) => !context.handoffTranscriptIncluded)).toBe(true)
    expect(benchmarkModeCReport.reviewLoop.map((round) => round.outcome)).toEqual([
      'revision-required',
      'pass',
    ])
    expect(benchmarkModeCReport.reviewLoop[1].views).toEqual(
      benchmarkModeCReport.reviewLoop[0].views,
    )
    expect(benchmarkModeCReport.orchestration).toMatchObject({
      approvalChanged: false,
      userApprovalClaimed: false,
      singleWriterEnforced: true,
      parallelReadersAllowed: true,
    })
    expect(benchmarkModeCReport.orchestration.stopScenarios.unsupportedDelegation).toMatchObject({
      explicit: true,
      fallback: 'staged-single-context',
      contextsExecuted: 0,
    })
  })

  it('carries protected IDs, accepted views, finish intent and review limits into composition handoff', () => {
    expect(compositionFixture.kind).toBe('mode-c-composition-decision-fixture')
    expect(compositionFixture.brief.protectedIds).toEqual([
      'group-hull',
      'part-rail-left',
      'part-rail-right',
      'part-bridge',
    ])
    expect(compositionFixture.brief.acceptedViews).toEqual(['front', 'side'])
    expect(compositionFixture.brief.finishIntent).toContain('reserve matte titanium hull')
    expect(compositionFixture.brief.reviewLimits).toEqual({
      maxReviewRounds: 3,
      maxRetriesPerFinding: 2,
      maxFindings: 16,
    })
    expect(compositionFixture.candidates.map((candidate) => candidate.id)).toEqual([
      'bow-a',
      'bow-b',
    ])
    expect(compositionFixture.candidates.every((candidate) => candidate.status === 'compared')).toBe(true)
    expect(compositionFixture.candidates.every((candidate) => candidate.framingMatched)).toBe(true)
    expect(compositionFixture.candidates.every((candidate) => candidate.lightingConsistent)).toBe(true)
    const chosen = compositionFixture.candidates.filter((candidate) => candidate.chosen)
    const committed = compositionFixture.candidates.filter((candidate) => candidate.committed)
    expect(chosen.map((candidate) => candidate.id)).toEqual(['bow-b'])
    expect(committed.map((candidate) => candidate.id)).toEqual(['bow-b'])
    expect(committed[0].previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(compositionFixture.decision).toMatchObject({
      chosenCandidateId: 'bow-b',
      acceptedViews: compositionFixture.brief.acceptedViews,
      protectedIds: compositionFixture.brief.protectedIds,
      finishIntent: compositionFixture.brief.finishIntent,
      reviewLimits: compositionFixture.brief.reviewLimits,
      writeOwnerRole: 'geometry',
    })
    expect(compositionFixture.writerOwnership).toMatchObject({
      singleWriterEnforced: true,
      parallelReadersAllowed: true,
      writerRole: 'geometry',
      reviewerWrites: 0,
      chosenCandidateCommits: ['bow-b'],
      unchosenCandidateCommits: [],
    })
    expect(compositionFixture.handoff.changes).toHaveLength(1)
    expect(compositionFixture.handoff.changes[0].summary).toContain('Committed only chosen bow-b')
    expect(compositionFixture.handoff.changes[0].summary).toContain('bow-a was never applied')
    expect(compositionFixture.handoff.outstandingFindings[0]).toMatchObject({
      code: 'bridge-occluded',
      severity: 'blocking',
      subjectId: 'part-bridge',
    })
  })

  it('routes the obscured bridge to geometry and rechecks the same accepted views', () => {
    expect(compositionFixture.reviewLoop).toHaveLength(2)
    const [first, second] = compositionFixture.reviewLoop
    expect(first.outcome).toBe('revision-required')
    expect(first.evidenceComplete).toBe(true)
    expect(first.views).toEqual(second.views)
    expect(first.views.map((view) => view.id)).toEqual(['front', 'side'])
    expect(first.findings[0]).toMatchObject({
      code: 'bridge-occluded',
      severity: 'blocking',
      basis: 'measured',
      suggestedOwnerRole: 'geometry',
      camera: { view: 'front' },
    })
    expect(first.findings[0].affectedIds).toEqual(['part-bridge', 'part-bridge-cover'])
    expect(first.findings[0].verificationCriterion).toContain('same front and side views')
    expect(first.routedToRole).toBe('geometry')
    expect(second.outcome).toBe('pass')
    expect(second.evidenceComplete).toBe(true)
    expect(second.findings).toEqual([])
    expect(second.views).toEqual(first.views)
    expect(compositionFixture.incompleteEvidence).toMatchObject({
      evidenceComplete: false,
      outcome: 'incomplete',
      acceptedAsPass: false,
      reasons: ['missing image: side'],
    })
    expect(compositionFixture.incompleteEvidence.routing).toMatchObject({
      action: 'request-evidence',
      ownerRole: 'director',
      requiresRecheck: true,
    })
    // Existing incomplete evidence fixture stays partial and never claims success.
    expect(reviewEvidenceIncomplete.coverage.status).toBe('partial')
    expect(reviewEvidenceIncomplete.views.some((view) => view.coverage === 'unavailable')).toBe(true)
  })

  it('keeps the reviewer read-only and excludes write, save and export privileges', () => {
    expect(compositionFixture.reviewerRestrictions).toMatchObject({
      role: 'reviewer',
      readOnly: true,
      authoring: false,
      exportAuthorized: false,
      writeLeaseAcquired: false,
      allowedCommands: [],
    })
    expect(compositionFixture.reviewerRestrictions.allowedTools).not.toContain('apply_edits')
    expect(compositionFixture.reviewerRestrictions.deniedOperations).toEqual([
      'apply_edits',
      'save_project',
      'export_scene',
    ])
    expect(reviewerConfig.role).toBe('reviewer')
    expect(reviewerConfig.brief.protectedLandmarks.map((landmark) => landmark.id)).toContain('window')
    expect(reviewerConfig.brief.approvedCheckpoints).toHaveLength(1)
    expect(JSON.stringify(reviewerConfig)).not.toContain('credentials')
  })

  it('runs the native kiosk sequence sequentially while preserving the approved window views and painted faces', async () => {
    const session = new EditorSession(
      createProject({
        id: 'project-specialist-mode-c-kiosk',
        name: 'Mode C kiosk fixture',
      }),
    )
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })

    const blockout = api.execute(batchAt(blockoutBatch as FixtureBatch, 0))
    expect(blockout.ok, JSON.stringify(blockout)).toBe(true)
    if (!blockout.ok) throw new Error('blockout fixture must apply')
    expect(session.revision).toBe(1)
    expect(validateProjectDocument(session.document)).toEqual([])

    const windowBefore = spatial(api, 'part-window')
    expect(windowBefore.bounds).not.toBeNull()
    const beforeFront = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeFront.ok, JSON.stringify(beforeFront)).toBe(true)
    if (!beforeFront.ok) throw new Error(beforeFront.message)
    const beforeThreeQuarter = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeThreeQuarter.ok, JSON.stringify(beforeThreeQuarter)).toBe(true)
    if (!beforeThreeQuarter.ok) throw new Error(beforeThreeQuarter.message)
    expect(beforeFront.visiblePixels!.visibility['part-window'].visiblePixels).toBeGreaterThan(0)
    expect(
      beforeThreeQuarter.visiblePixels!.visibility['part-window'].visiblePixels,
    ).toBeGreaterThan(0)
    // Blockout stays neutral: no paint/material yet.
    expect(session.document.materials ?? []).toHaveLength(0)
    expect(
      session.document.parts.every((part) =>
        part.mesh.faces.every((face) => face.textureId === null),
      ),
    ).toBe(true)

    // Sequential geometry writer after the first fresh reviewer finding.
    const geometry = api.execute(batchAt(geometryBatch as FixtureBatch, 1))
    expect(geometry.ok, JSON.stringify(geometry)).toBe(true)
    if (!geometry.ok) throw new Error('geometry fixture must apply')
    expect(session.revision).toBe(2)
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.document.parts.some((part) => part.id === 'crown-shoulder')).toBe(true)
    expect(session.document.groups.some((group) => group.id === 'group-crown')).toBe(true)
    expect(session.document.groups.some((group) => group.id === 'group-access-detail')).toBe(true)

    // Sequential surface writer after geometry.
    const surface = api.execute(batchAt(surfaceBatch as FixtureBatch, 2))
    expect(surface.ok, JSON.stringify(surface)).toBe(true)
    if (!surface.ok) throw new Error('surface fixture must apply')
    expect(session.revision).toBe(3)
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.document.materials ?? []).toHaveLength(2)
    for (const faceId of ['part-window-face-front', 'case-face-front']) {
      const face = session.document.parts
        .flatMap((part) => part.mesh.faces)
        .find((candidate) => candidate.id === faceId)
      expect(face?.textureId).not.toBeNull()
    }

    // Fresh review recheck uses the same approved views: protected window
    // bounds and measured visibility ratios are preserved after geometry and
    // paint, and the geometry/surface work remains one undoable sequence each.
    const windowAfter = spatial(api, 'part-window')
    expect(windowAfter.bounds!.world).toEqual(windowBefore.bounds!.world)
    const afterFront = await api.renderScene({
      baseRevision: 3,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterFront.ok, JSON.stringify(afterFront)).toBe(true)
    if (!afterFront.ok) throw new Error(afterFront.message)
    const afterThreeQuarter = await api.renderScene({
      baseRevision: 3,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterThreeQuarter.ok, JSON.stringify(afterThreeQuarter)).toBe(true)
    if (!afterThreeQuarter.ok) throw new Error(afterThreeQuarter.message)
    expect(afterFront.visiblePixels!.visibility['part-window'].visiblePixels).toBeGreaterThan(0)
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visiblePixels,
    ).toBeGreaterThan(0)
    expect(afterFront.visiblePixels!.visibility['part-window'].visibilityRatio).toBeCloseTo(
      beforeFront.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio,
    ).toBeCloseTo(
      beforeThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.parts.some((part) => part.id === 'crown-shoulder')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'part-window')).toBe(true)
  })

  it('compares two bow alternatives from square and side views and commits only the chosen batch', async () => {
    const session = new EditorSession(compositionDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
    const batch = (partId: string, scaleX: number) => ({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'add-part',
        partId,
        primitive: 'box',
        parentGroupId: 'group-hull',
        position: { x: 0, y: 0.6, z: 0 },
        scale: { x: scaleX, y: 0.2, z: 0.3 },
      }],
    })
    const shared = {
      baseRevision: 0,
      width: 64,
      height: 32,
      views: [{ view: 'front' }, { view: 'left' }],
      columns: 2,
      targetPartIds: ['part-hull'],
      padding: 0.1,
    }
    const bowA = batch('bow-a', 1.4)
    const bowB = batch('bow-b', 0.9)
    const previewA = await api.renderScene({ ...shared, previewBatch: bowA })
    const previewB = await api.renderScene({ ...shared, previewBatch: bowB })
    expect(previewA.ok, JSON.stringify(previewA)).toBe(true)
    expect(previewB.ok, JSON.stringify(previewB)).toBe(true)
    if (!previewA.ok || !previewB.ok) throw new Error('bow previews failed')
    expect(previewA.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(previewB.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(previewA.previewDigest).not.toBe(previewB.previewDigest)
    expect(previewB.cells!.map((cell) => cell.view)).toEqual(['front', 'left'])
    expect(previewB.cells!.map((cell) => cell.framing.center)).toEqual(
      previewA.cells!.map((cell) => cell.framing.center),
    )
    expect(previewB.cells!.map((cell) => cell.framing.distance)).toEqual(
      previewA.cells!.map((cell) => cell.framing.distance),
    )
    // Both candidate sheets are read-only: neither batch was applied.
    expect(session.revision).toBe(0)
    expect(session.document.parts.some((part) => part.id === 'bow-a')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'bow-b')).toBe(false)

    // Commit only the chosen bow-b candidate with its exact previewDigest.
    const committed = api.execute({ ...bowB, previewDigest: previewB.previewDigest })
    expect(committed.ok, JSON.stringify(committed)).toBe(true)
    if (!committed.ok) throw new Error('chosen bow commit failed')
    expect(session.revision).toBe(1)
    expect(session.document.parts.some((part) => part.id === 'bow-b')).toBe(true)
    expect(session.document.parts.some((part) => part.id === 'bow-a')).toBe(false)
    expect(session.undo()).toBe(true)
    expect(session.document.parts.some((part) => part.id === 'bow-b')).toBe(false)
  })

  it('measures real native candidate lighting through visiblePixelMasks probes and reports mismatch/unmeasured honestly', async () => {
    const session = new EditorSession(compositionDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
    const batch = (partId: string, scaleX: number) => ({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'add-part',
        partId,
        primitive: 'box',
        parentGroupId: 'group-hull',
        position: { x: 0, y: 0.6, z: 0 },
        scale: { x: scaleX, y: 0.2, z: 0.3 },
      }],
    })
    const shared = {
      baseRevision: 0,
      width: 64,
      height: 32,
      views: [{ view: 'front' }, { view: 'left' }],
      columns: 2,
      targetPartIds: ['part-hull'],
      padding: 0.1,
    }
    const probeBase = {
      baseRevision: 0,
      width: 64,
      height: 32,
      view: 'front',
      targetPartIds: ['part-hull'],
      padding: 0.1,
    }
    const bowA = batch('bow-a', 1.4)
    const bowB = batch('bow-b', 0.9)
    const sheetA = await api.renderScene({ ...shared, previewBatch: bowA })
    const sheetB = await api.renderScene({ ...shared, previewBatch: bowB })
    expect(sheetA.ok, JSON.stringify(sheetA)).toBe(true)
    expect(sheetB.ok, JSON.stringify(sheetB)).toBe(true)
    if (!sheetA.ok || !sheetB.ok) throw new Error('candidate sheets failed')
    // Real native contact sheets omit appearance.lighting; lighting cannot be
    // verified from the sheet response alone.
    expect(sheetA.appearance).toBeUndefined()
    expect(sheetB.appearance).toBeUndefined()

    // Single-view visiblePixelMasks probes of the actual candidate batches
    // return real native lighting and visibility inputs for comparison.
    const probeA = await api.renderScene({
      ...probeBase,
      previewBatch: bowA,
      visiblePixelMasks: true,
    })
    const probeB = await api.renderScene({
      ...probeBase,
      previewBatch: bowB,
      visiblePixelMasks: true,
    })
    expect(probeA.ok, JSON.stringify(probeA)).toBe(true)
    expect(probeB.ok, JSON.stringify(probeB)).toBe(true)
    if (!probeA.ok || !probeB.ok) throw new Error('candidate lighting probes failed')
    expect(probeA.appearance?.lighting).toBeDefined()
    expect(probeB.appearance?.lighting).toEqual(probeA.appearance?.lighting)
    expect(probeA.visiblePixels?.masks?.scene).toBeDefined()
    expect(probeA.visiblePixels?.masks?.scene.length).toBeGreaterThan(0)
    expect(probeA.renderHeadingDegrees).toBe(0)

    // Changing a real lighting input is measured as a lighting mismatch.
    const relit = await api.renderScene({
      ...probeBase,
      previewBatch: bowB,
      visiblePixelMasks: true,
      background: [12, 24, 36],
    })
    expect(relit.ok, JSON.stringify(relit)).toBe(true)
    if (!relit.ok) throw new Error('relit probe failed')
    expect(relit.appearance?.lighting.background).toEqual([12, 24, 36])
    expect(relit.appearance?.lighting).not.toEqual(probeA.appearance?.lighting)

    // Without visiblePixelMasks the native response has no appearance: the
    // honest state is unmeasured, never assumed identical.
    const noMasks = await api.renderScene({
      ...probeBase,
      previewBatch: bowB,
      visiblePixelMasks: false,
    })
    expect(noMasks.ok, JSON.stringify(noMasks)).toBe(true)
    if (!noMasks.ok) throw new Error('no-mask probe failed')
    expect(noMasks.appearance).toBeUndefined()

    // Probes are read-only: neither candidate batch was applied.
    expect(session.revision).toBe(0)
    expect(session.document.parts.some((part) => part.id === 'bow-a')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'bow-b')).toBe(false)
  })

  it('rechecks a deliberately obscured bridge from the same square and side views after correction', async () => {
    const session = new EditorSession(compositionDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
    const frontRequest = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'square-camera',
      visiblePixelTargets: ['part-bridge'],
    }
    const hidden = await api.renderScene(frontRequest)
    expect(hidden.ok, JSON.stringify(hidden)).toBe(true)
    if (!hidden.ok) throw new Error('hidden bridge render failed')
    expect(hidden.visiblePixels!.visibility['part-bridge'].visiblePixels).toBe(0)
    expect(hidden.visiblePixels!.visibility['part-bridge'].silhouettePixels).toBeGreaterThan(0)
    expect(hidden.visiblePixels!.visibility['part-bridge'].visibilityRatio).toBe(0)
    const sideHidden = await api.renderScene({
      ...frontRequest,
      cameraId: 'side-camera',
    })
    expect(sideHidden.ok).toBe(true)
    if (!sideHidden.ok) throw new Error('side bridge render failed')
    expect(sideHidden.visiblePixels!.visibility['part-bridge'].visiblePixels).toBeGreaterThan(0)

    const storedCamera = {
      viewMatrix: [...hidden.viewMatrix],
      projectionMatrix: [...hidden.projectionMatrix],
      pivot: hidden.rasterPivot
        ? { ...hidden.rasterPivot }
        : { x: 0, y: 0, z: 0 },
      angleDegrees: hidden.rasterAngleDegrees ?? 0,
      renderHeadingDegrees: hidden.renderHeadingDegrees,
      rasterProjection: hidden.rasterProjection,
      framing: hidden.framing as unknown as Record<string, unknown>,
      cameraId: 'square-camera',
      expectedFixedCamera: hidden.fixedCamera as unknown as Record<string, unknown>,
      tolerateMissingTargets: true,
    }
    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Clear bridge cover after scoped review',
      commands: [{
        type: 'transform-part',
        partId: 'part-bridge-cover',
        position: { x: 0, y: 3, z: 2 },
      }],
    })
    expect(moved.ok, JSON.stringify(moved)).toBe(true)
    if (!moved.ok) throw new Error('bridge correction failed')
    const restored = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      visiblePixelTargets: ['part-bridge'],
      storedCamera,
    })
    expect(restored.ok, JSON.stringify(restored)).toBe(true)
    if (!restored.ok) throw new Error('bridge recheck failed')
    expect(restored.viewMatrix).toEqual(hidden.viewMatrix)
    expect(restored.projectionMatrix).toEqual(hidden.projectionMatrix)
    expect(restored.visiblePixels!.visibility['part-bridge'].visiblePixels).toBeGreaterThan(0)
    expect(restored.visiblePixels!.visibility['part-bridge'].visibilityRatio).toBeGreaterThan(0)
    const sideRestored = await api.renderScene({
      baseRevision: 1,
      width: 64,
      height: 64,
      cameraId: 'side-camera',
      visiblePixelTargets: ['part-bridge'],
    })
    expect(sideRestored.ok).toBe(true)
    if (!sideRestored.ok) throw new Error('side bridge recheck failed')
    expect(sideRestored.visiblePixels!.visibility['part-bridge'].visiblePixels).toBeGreaterThan(0)
    expect(session.undo()).toBe(true)
    expect(session.document.parts.find((part) => part.id === 'part-bridge-cover')!.position).toEqual({
      x: 0,
      y: 0.3,
      z: 2,
    })
  })
})
