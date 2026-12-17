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
import { createProject, validateProjectDocument } from '../editor/document'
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
})
