import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { KNOWN_TOOLS } from './event-recorder.mjs'
import {
  DEFAULT_HADAL_FIXTURE_PATH,
  DEFAULT_HADAL_SAMPLE_REPORT_PATH,
  DEFAULT_HADAL_SCENARIO_PATH,
  DEFAULT_HADAL_UNAVAILABLE_INPUT_PATH,
  DEFAULT_MODE_C_FIXTURE_PATH,
  DEFAULT_MODE_C_SAMPLE_REPORT_PATH,
  DEFAULT_SAMPLE_REPORT_PATH,
  DEFAULT_UNAVAILABLE_REPORT_PATH,
  HADAL_APPROVED_FRAMES,
  ROLE_IDS,
  SPECIALIST_ARMS,
  SPECIALIST_BENCHMARK_KINDS,
  SPECIALIST_HADAL_KINDS,
  SPECIALIST_MODE_C_KINDS,
  buildHadalReport,
  buildModeCReport,
  buildSpecialistReport,
  checkHadalInputProvisioning,
  formatHadalReport,
  formatModeCReport,
  formatSpecialistReport,
  loadHadalScenario,
  loadSpecialistBrief,
  parseArgs,
  runMain,
  sha256Hex,
  validateHadalReport,
  validateHadalScenario,
  validateModeCReport,
  validateSpecialistBrief,
  validateSpecialistReport,
} from './specialist-benchmark.mjs'

const SCRIPT = fileURLToPath(new URL('./specialist-benchmark.mjs', import.meta.url))
const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))

const BRIEF = loadSpecialistBrief()
const FIXTURE = readJson('./specialist-benchmark-fixture.json')
const SAMPLE_REPORT = readJson('./specialist-benchmark-sample-report.json')
const UNAVAILABLE_INPUT = readJson('./specialist-benchmark-unavailable.json')
const UNAVAILABLE_REPORT = readJson('./specialist-benchmark-unavailable-report.json')
const MODE_C_FIXTURE = readJson('./specialist-benchmark-mode-c-fixture.json')
const MODE_C_SAMPLE_REPORT = readJson('./specialist-benchmark-mode-c-sample-report.json')
const HADAL_SCENARIO = JSON.parse(
  readFileSync(DEFAULT_HADAL_SCENARIO_PATH, 'utf8'),
)
const HADAL_FIXTURE = JSON.parse(readFileSync(DEFAULT_HADAL_FIXTURE_PATH, 'utf8'))
const HADAL_SAMPLE_REPORT = JSON.parse(
  readFileSync(DEFAULT_HADAL_SAMPLE_REPORT_PATH, 'utf8'),
)
const HADAL_UNAVAILABLE_INPUT = JSON.parse(
  readFileSync(DEFAULT_HADAL_UNAVAILABLE_INPUT_PATH, 'utf8'),
)

function freshFixture(overrides = {}) {
  return { ...structuredClone(FIXTURE), ...overrides }
}

function build(input = freshFixture()) {
  return buildSpecialistReport(input, { briefDoc: BRIEF })
}

function findArm(report, armId) {
  return report.arms.find((arm) => arm.armId === armId)
}

describe('specialist matched brief and fixture provenance', () => {
  it('publishes one matched disposable-project brief with fixed views and occlusion', () => {
    expect(BRIEF.schemaVersion).toBe(1)
    expect(BRIEF.id).toBe('specialist-window-occlusion-v1')
    expect(BRIEF.requestedFinishRevision).toBe(11)
    expect(BRIEF.prompt).toContain('fresh disposable blank project')
    expect(BRIEF.prompt).toContain('revision 11')
    expect(BRIEF.prompt).toContain('front window')
    expect(BRIEF.promptSha256).toBe(sha256Hex(BRIEF.prompt))
    expect(BRIEF.disposableProject).toMatchObject({
      projectName: 'SpecialistKioskBenchmark',
      resetBeforeRun: true,
      discardAfterRun: true,
    })
    expect(BRIEF.deliberateOcclusion).toMatchObject({
      code: 'front-window-occluded',
      subjectId: 'part-window',
      occluderId: 'part-window-cover',
      viewId: 'front',
      introducedAtStage: 'blockout',
      correctedAtStage: 'geometry',
    })
    expect(BRIEF.viewTargets.map((target) => target.id)).toEqual([
      'front',
      'three-quarter',
      'side',
    ])
    for (const target of BRIEF.viewTargets) {
      expect(target.cameraId).toMatch(/camera$/)
      expect(['perspective', 'orthographic']).toContain(target.projection)
    }
    expect(BRIEF.stages.map((stage) => stage.role)).toEqual([
      'director',
      'blockout',
      'geometry',
      'surface',
      'animation',
      'reviewer',
    ])
    expect(FIXTURE.brief).toEqual({
      id: BRIEF.id,
      promptSha256: BRIEF.promptSha256,
    })
    expect(UNAVAILABLE_INPUT.brief).toEqual({
      id: BRIEF.id,
      promptSha256: BRIEF.promptSha256,
    })
    expect(JSON.stringify(BRIEF)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('rejects tampered brief prompts, non-disposable projects and invalid views', () => {
    const tampered = structuredClone(BRIEF)
    tampered.prompt += ' changed'
    expect(() => validateSpecialistBrief(tampered)).toThrowError('prompt hash mismatch')

    const reused = structuredClone(BRIEF)
    reused.disposableProject.resetBeforeRun = false
    expect(() => validateSpecialistBrief(reused)).toThrowError(
      'brief must require a disposable reset project',
    )

    const badView = structuredClone(BRIEF)
    badView.deliberateOcclusion.viewId = 'missing-view'
    expect(() => validateSpecialistBrief(badView)).toThrowError(
      'occlusion view not in view targets',
    )
  })
})

describe('specialist fixture sample report', () => {
  it('matches fresh deterministic output and clearly labels simulated evidence', () => {
    const built = build()
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatSpecialistReport(SAMPLE_REPORT)).toBe(formatSpecialistReport(built))
    expect(validateSpecialistReport(SAMPLE_REPORT, BRIEF)).toEqual(SAMPLE_REPORT)
    expect(SAMPLE_REPORT.kind).toBe(SPECIALIST_BENCHMARK_KINDS.report)
    expect(SAMPLE_REPORT.reportKind).toBe('deterministic-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.simulated).toBe(true)
    expect(SAMPLE_REPORT.evidenceStatus).toBe('synthetic-fixture')
    expect(SAMPLE_REPORT.evidence).toMatchObject({
      status: 'synthetic-fixture',
      simulated: true,
      provenance: 'simulated-fixture',
      source: 'specialist-window-simulated-v1',
    })
    expect(SAMPLE_REPORT.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(SAMPLE_REPORT.summary.claimedWin).toBeNull()
    expect(SAMPLE_REPORT.missingTelemetry).toContain('real-model-runs:not-captured')
    expect(SAMPLE_REPORT.missingTelemetry).toContain('arm:A:cost:unavailable')
    expect(JSON.stringify(SAMPLE_REPORT)).not.toMatch(
      /\/(Users|home|private|tmp|var)\//,
    )
  })

  it('defines A ordinary compact, B staged single context and C fresh isolated contexts', () => {
    expect(SPECIALIST_ARMS.map((arm) => arm.armId)).toEqual(['A', 'B', 'C'])
    expect(SPECIALIST_ARMS.map((arm) => arm.label)).toEqual([
      'ordinary-compact',
      'staged-single-context',
      'staged-isolated-specialists',
    ])
    const A = findArm(SAMPLE_REPORT, 'A')
    const B = findArm(SAMPLE_REPORT, 'B')
    const C = findArm(SAMPLE_REPORT, 'C')
    expect(A.definition).toMatchObject({
      contextMode: 'single-context',
      stageSpecific: false,
      independentReview: false,
    })
    expect(B.definition).toMatchObject({
      contextMode: 'single-context',
      stageSpecific: true,
      independentReview: false,
    })
    expect(C.definition).toMatchObject({
      contextMode: 'fresh-contexts',
      stageSpecific: true,
      independentReview: true,
    })
    expect(A.sessions).toHaveLength(1)
    expect(A.sessions[0]).toMatchObject({ role: 'compact', contextKind: 'single' })
    expect(B.sessions).toHaveLength(1)
    expect(B.sessions[0]).toMatchObject({ role: 'director', contextKind: 'single' })
    expect(B.sessions[0].roles).toEqual([
      'animation',
      'blockout',
      'director',
      'geometry',
      'reviewer',
      'surface',
    ])
    expect(C.sessions).toHaveLength(6)
    expect(C.sessions.every((session) => session.contextKind === 'fresh')).toBe(true)
    const reviewer = C.sessions.find((session) => session.role === 'reviewer')
    expect(reviewer).toMatchObject({
      independent: true,
      parentSessionId: 'C-director',
    })
    expect(reviewer.capabilities).toMatchObject({
      catalogRole: 'reviewer',
      readOnly: true,
      roleFiltered: true,
    })
    expect(C.sessions.filter((session) => session.parentSessionId === 'C-director')).toHaveLength(
      5,
    )
    for (const arm of [A, B, C]) {
      expect(arm.stages.map((stage) => stage.stageId)).toEqual(
        BRIEF.stages.map((stage) => stage.id),
      )
      expect(
        arm.stages.map((stage) => [stage.baselineRevision, stage.resultRevision]),
      ).toEqual([
        [0, 0],
        [0, 4],
        [4, 8],
        [8, 10],
        [10, 11],
        [11, 11],
      ])
      expect(arm.finish).toMatchObject({
        requestedRevision: 11,
        actualRevision: 11,
        matchesRequested: true,
        revisionStatus: 'matched',
        occlusionCorrected: true,
        paintPreserved: true,
        animationPreserved: true,
        status: 'met',
      })
      expect(arm.renders).toMatchObject({
        status: 'complete',
        fixedViewTargets: true,
        requiredViews: ['front', 'three-quarter', 'side'],
        matchedViews: ['front', 'three-quarter', 'side'],
        missingViews: [],
      })
    }
  })

  it('records per-role tool bytes, retries, findings, interventions, time, tokens, cost, identity and renders', () => {
    const A = findArm(SAMPLE_REPORT, 'A')
    const B = findArm(SAMPLE_REPORT, 'B')
    const C = findArm(SAMPLE_REPORT, 'C')
    expect(A.retries).toBe(1)
    expect(A.failuresByErrorCode).toEqual({ 'stale-revision': 1 })
    expect(A.tokens).toMatchObject({
      status: 'measured',
      inputTokens: 4200,
      outputTokens: 1100,
      reasoningTokens: 350,
      totalTokens: 5650,
    })
    expect(A.cost).toMatchObject({ status: 'unavailable', costUsd: null })
    expect(B.retries).toBe(0)
    expect(B.cost).toMatchObject({ status: 'measured', costUsd: 0.222 })

    for (const arm of [A, B, C]) {
      expect(arm.usageAggregation).toMatchObject({
        subtreeRollupsExcludedFromTotals: true,
        duplicateEventsRejected: true,
      })
      expect(arm.toolBytes.status).toBe('measured')
      expect(arm.toolBytes.totalBytes).toBe(
        arm.toolBytes.requestBytes + arm.toolBytes.responseBytes,
      )
      expect(arm.visualFindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'front-window-occluded',
            status: 'open',
          }),
          expect.objectContaining({
            code: 'front-window-occluded',
            status: 'fixed',
          }),
        ]),
      )
      expect(arm.interventions.length).toBeGreaterThan(0)
      expect(arm.time.status).toBe('measured')
      expect(arm.renders.items.every((render) => render.revision === 11)).toBe(true)
      for (const role of Object.keys(arm.roles)) {
        const summary = arm.roles[role]
        expect(ROLE_IDS).toContain(role)
        expect(summary.toolBytes.status).toBe('measured')
        expect(summary.toolBytes.totalBytes).toBe(
          summary.toolBytes.requestBytes + summary.toolBytes.responseBytes,
        )
        expect(summary.tokens.status).toBe('measured')
        expect(summary.model.id).toBe('simulated-deepseek-v4.1-flash')
        expect(summary.helper.buildId).toMatch(/^[0-9a-f]{16}$/)
        expect(summary.capabilities.profile).toBe('compact')
        expect(summary.time.status).toBe('measured')
        expect(summary.toolTimeMs).not.toBeNull()
        expect(Array.isArray(summary.visualFindings)).toBe(true)
        expect(Array.isArray(summary.interventions)).toBe(true)
      }
    }
    expect(A.roles.compact).toMatchObject({
      calls: 11,
      retries: 1,
      successfulRetries: 1,
      retryFailures: 0,
      findingsCount: 2,
      interventionsCount: 1,
      toolsListWireBytes: 54692,
    })
    expect(A.roles.compact.renders).toMatchObject({
      status: 'recorded',
      count: 3,
      views: ['front', 'three-quarter', 'side'],
    })
    expect(B.roles.surface).toMatchObject({
      calls: 2,
      findingsCount: 0,
      toolsListWireBytes: 54692,
    })
    expect(C.roles.reviewer).toMatchObject({
      calls: 3,
      findingsCount: 1,
      toolsListWireBytes: 16207,
    })
    expect(C.roles.reviewer.capabilities).toMatchObject({
      catalogRole: 'reviewer',
      readOnly: true,
    })
    expect(C.roles.geometry).toMatchObject({
      toolsListWireBytes: 45096,
      interventionsCount: 1,
      calls: 3,
    })
    expect(C.roles.director).toMatchObject({
      toolsListWireBytes: 17954,
      calls: 2,
    })
    const reviewerFinding = C.roles.reviewer.visualFindings[0]
    expect(reviewerFinding).toMatchObject({
      code: 'front-window-occluded',
      status: 'fixed',
      independent: true,
      viewId: 'front',
    })
  })

  it('aggregates child-session costs once and never adds parent rollups twice', () => {
    const C = findArm(SAMPLE_REPORT, 'C')
    expect(C.tokens).toMatchObject({
      status: 'measured',
      inputTokens: 4800,
      outputTokens: 1360,
      reasoningTokens: 460,
      totalTokens: 6620,
    })
    expect(C.cost).toMatchObject({ status: 'measured', costUsd: 0.195 })
    expect(C.time).toMatchObject({ status: 'measured', durationMs: 6000 })
    expect(C.usageAggregation).toMatchObject({
      ownSessionsCounted: 6,
      subtreeRollupsExcludedFromTotals: true,
      duplicateEventsRejected: true,
    })
    const parent = C.sessions.find((session) => session.sessionId === 'C-director')
    const children = C.sessions.filter((session) => session.parentSessionId === 'C-director')
    const ownTokens = C.sessions.reduce(
      (sum, session) => sum + session.usage.own.totalTokens,
      0,
    )
    expect(ownTokens).toBe(6620)
    expect(parent.usage.own.totalTokens).toBe(550)
    expect(parent.usage.subtree.totalTokens).toBe(6620)
    expect(parent.usage.subtreeMatchesComputed).toBe(true)
    expect(children).toHaveLength(5)
    expect(C.tokens.totalTokens).toBe(ownTokens)
    expect(C.tokens.totalTokens).not.toBe(
      parent.usage.own.totalTokens + parent.usage.subtree.totalTokens,
    )
    expect(C.cost.costUsd).toBeCloseTo(
      C.sessions.reduce((sum, session) => sum + session.usage.own.costUsd, 0),
    )

    const badRollup = freshFixture()
    const badParent = badRollup.arms
      .find((arm) => arm.armId === 'C')
      .sessions.find((session) => session.sessionId === 'C-director')
    badParent.usage.subtree.totalTokens = 12345
    expect(() => build(badRollup)).toThrowError('subtree rollup mismatch')

    const duplicateEvent = freshFixture()
    const cArm = duplicateEvent.arms.find((arm) => arm.armId === 'C')
    cArm.sessions[0].events[0].eventId = 'same-call'
    cArm.sessions[1].events[0].eventId = 'same-call'
    expect(() => build(duplicateEvent)).toThrowError('duplicate event id')

    const duplicateSession = freshFixture()
    const dupArm = duplicateSession.arms.find((arm) => arm.armId === 'C')
    dupArm.sessions[1].sessionId = dupArm.sessions[0].sessionId
    expect(() => build(duplicateSession)).toThrowError('duplicate session id')

    const badRoleUsage = freshFixture()
    const bArm = badRoleUsage.arms.find((arm) => arm.armId === 'B')
    bArm.sessions[0].roleUsage.compact = {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      durationMs: 0,
    }
    expect(() => build(badRoleUsage)).toThrowError('role usage role has no events')
  })

  it('records missing telemetry explicitly and keeps requested finish revision auditable', () => {
    expect(findArm(SAMPLE_REPORT, 'A').missingTelemetry).toEqual(
      expect.arrayContaining([
        'arm:A:cost:unavailable',
        'session:A:A-compact:costUsd:unavailable',
        'role:A:compact:cost:unavailable',
      ]),
    )
    expect(findArm(SAMPLE_REPORT, 'B').missingTelemetry).toEqual([])
    expect(findArm(SAMPLE_REPORT, 'C').missingTelemetry).toEqual([])

    const partial = freshFixture()
    const aArm = partial.arms.find((arm) => arm.armId === 'A')
    aArm.sessions[0].usage.own.reasoningTokens = null
    const partialReport = build(partial)
    expect(findArm(partialReport, 'A').tokens).toMatchObject({
      status: 'unavailable',
      totalTokens: null,
      reason: 'sessions-unavailable=1',
    })
    expect(partialReport.missingTelemetry).toContain('arm:A:tokens:unavailable')
    expect(partialReport.missingTelemetry).toContain(
      'session:A:A-compact:reasoningTokens:unavailable',
    )

    const laterFinish = freshFixture()
    const laterA = laterFinish.arms.find((arm) => arm.armId === 'A')
    laterA.stages[5].resultRevision = 12
    laterA.finish.revision = 12
    const laterReport = build(laterFinish)
    expect(findArm(laterReport, 'A').finish).toMatchObject({
      requestedRevision: 11,
      actualRevision: 12,
      matchesRequested: false,
      revisionStatus: 'mismatch',
      status: 'not-met',
    })
  })

  it('requires fixed-target renders and records missing views instead of inventing them', () => {
    const missingSide = freshFixture()
    const aArm = missingSide.arms.find((arm) => arm.armId === 'A')
    aArm.renders = aArm.renders.filter((render) => render.viewId !== 'side')
    const report = build(missingSide)
    const A = findArm(report, 'A')
    expect(A.renders).toMatchObject({
      status: 'partial',
      matchedViews: ['front', 'three-quarter'],
      missingViews: ['side'],
    })
    expect(report.missingTelemetry).toContain('arm:A:render:side:missing')

    const wrongView = freshFixture()
    wrongView.arms[0].renders[0].viewId = 'right'
    expect(() => build(wrongView)).toThrowError('unknown render view target')

    const duplicateRender = freshFixture()
    duplicateRender.arms[0].renders.push(structuredClone(duplicateRender.arms[0].renders[0]))
    expect(() => build(duplicateRender)).toThrowError('duplicate render view revision')
  })

  it('enforces occlusion, independent-review, stage and arm invariants', () => {
    const contradicted = freshFixture()
    const aArm = contradicted.arms.find((arm) => arm.armId === 'A')
    aArm.finish.occlusionCorrected = false
    expect(() => build(contradicted)).toThrowError(
      'fixed occlusion finding contradicts finish',
    )

    const missingFixed = freshFixture()
    const bArm = missingFixed.arms.find((arm) => arm.armId === 'B')
    bArm.visualFindings = bArm.visualFindings.filter(
      (finding) => finding.status !== 'fixed',
    )
    expect(() => build(missingFixed)).toThrowError(
      'occlusion correction lacks fixed finding',
    )

    const notIndependent = freshFixture()
    const cArm = notIndependent.arms.find((arm) => arm.armId === 'C')
    for (const finding of cArm.visualFindings) finding.independent = false
    expect(() => build(notIndependent)).toThrowError(
      'isolated arm requires independent reviewer finding',
    )

    const fakeIndependent = freshFixture()
    const fakeB = fakeIndependent.arms.find((arm) => arm.armId === 'B')
    fakeB.visualFindings[1].independent = true
    expect(() => build(fakeIndependent)).toThrowError(
      'non-independent arm cannot claim independent finding',
    )

    const sharedReviewer = freshFixture()
    const sharedC = sharedReviewer.arms.find((arm) => arm.armId === 'C')
    sharedC.sessions.find((session) => session.role === 'reviewer').independent = false
    expect(() => build(sharedReviewer)).toThrowError(
      'reviewer session must be independent',
    )

    const stageBack = freshFixture()
    stageBack.arms[1].stages[2].baselineRevision = 3
    expect(() => build(stageBack)).toThrowError('stage baseline revision mismatch')

    const wrongArmOrder = freshFixture()
    wrongArmOrder.arms = [
      wrongArmOrder.arms[2],
      wrongArmOrder.arms[0],
      wrongArmOrder.arms[1],
    ]
    const reordered = build(wrongArmOrder)
    expect(reordered.arms.map((arm) => arm.armId)).toEqual(['A', 'B', 'C'])
  })

  it('rejects fixture/model evidence confusion and unavailable claims', () => {
    const unsynthetic = freshFixture()
    unsynthetic.synthetic = false
    expect(() => build(unsynthetic)).toThrowError(
      'fixture run must be marked synthetic',
    )

    const fakeReal = freshFixture({
      kind: SPECIALIST_BENCHMARK_KINDS.modelRun,
      synthetic: true,
    })
    expect(() => build(fakeReal)).toThrowError('model run cannot be synthetic')

    const fakeCalls = freshFixture({ attemptedRealCalls: 1 })
    expect(() => build(fakeCalls)).toThrowError('fixture cannot claim real calls')

    const claimed = structuredClone(UNAVAILABLE_INPUT)
    claimed.arms[0].unavailable.claimedResult = 'win'
    expect(() => build(claimed)).toThrowError('unavailable arm cannot claim a result')
  })

  it('keeps the published unavailable live report distinct from simulated fixtures', () => {
    const built = buildSpecialistReport(UNAVAILABLE_INPUT, { briefDoc: BRIEF })
    expect(built).toEqual(UNAVAILABLE_REPORT)
    expect(built.reportKind).toBe('model-run')
    expect(built.synthetic).toBe(false)
    expect(built.simulated).toBe(false)
    expect(built.evidenceStatus).toBe('unavailable')
    expect(built.evidence.provenance).toBe('unavailable')
    expect(built.realModelCalls).toMatchObject({
      status: 'unavailable',
      attemptedRealCalls: 0,
      synthetic: false,
    })
    expect(built.arms.map((arm) => arm.status)).toEqual([
      'unavailable',
      'unavailable',
      'unavailable',
    ])
    for (const arm of built.arms) {
      expect(arm.unavailable.claimedResult).toBeNull()
      expect(arm.tokens.totalTokens).toBeNull()
      expect(arm.simulated).toBe(false)
    }
    expect(built.missingTelemetry).toContain('real-model-runs:not-captured')
    expect(built.missingTelemetry).toContain(
      'arm-unavailable:A:model-access-unavailable',
    )
    expect(formatSpecialistReport(built)).toContain('evidence-status: unavailable')
    expect(formatSpecialistReport(SAMPLE_REPORT)).toContain(
      'evidence-status: synthetic-fixture',
    )
    expect(formatSpecialistReport(SAMPLE_REPORT)).toContain('simulated: true')
  })
})

describe('mode C isolated specialist orchestration fixture and report', () => {
  function freshModeC(overrides = {}) {
    return { ...structuredClone(MODE_C_FIXTURE), ...overrides }
  }

  function buildModeC(input = freshModeC()) {
    return buildModeCReport(input, { briefDoc: BRIEF })
  }

  it('matches the deterministic sample report and clearly labels simulated evidence with no winner claim', () => {
    const built = buildModeC()
    expect(MODE_C_SAMPLE_REPORT).toEqual(built)
    expect(formatModeCReport(MODE_C_SAMPLE_REPORT)).toBe(formatModeCReport(built))
    expect(validateModeCReport(MODE_C_SAMPLE_REPORT, BRIEF)).toEqual(MODE_C_SAMPLE_REPORT)
    expect(built.kind).toBe(SPECIALIST_MODE_C_KINDS.report)
    expect(built.reportKind).toBe('deterministic-fixture')
    expect(built.synthetic).toBe(true)
    expect(built.simulated).toBe(true)
    expect(built.evidenceStatus).toBe('synthetic-fixture')
    expect(built.evidence.provenance).toBe('simulated-fixture')
    expect(built.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(built.summary.claimedWin).toBeNull()
    expect(built.summary.simulated).toBe(true)
    expect(built.orchestration).toMatchObject({
      status: 'completed',
      passed: true,
      complete: true,
      reviewRounds: 2,
      resolvedFindingCount: 1,
      approvalChanged: false,
      userApprovalClaimed: false,
      singleWriterEnforced: true,
      parallelReadersAllowed: true,
    })
    expect(built.arm).toMatchObject({
      armId: 'C',
      label: 'staged-isolated-specialists',
      contextMode: 'fresh-contexts',
      independentReview: true,
    })
    expect(formatModeCReport(built)).toContain('mode: C isolated-specialists')
    expect(formatModeCReport(built)).toContain('claimed-win: none')
    expect(JSON.stringify(built)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('records fresh isolated contexts, role-filtered tools, same-view review rechecks and one sequential writer', () => {
    const built = buildModeC()
    expect(built.contexts.map((context) => context.role)).toEqual([
      'director',
      'blockout',
      'reviewer',
      'geometry',
      'surface',
      'reviewer',
    ])
    expect(new Set(built.contexts.map((context) => context.contextId)).size).toBe(6)
    expect(
      built.contexts.every(
        (context) =>
          context.freshContext === true &&
          context.contextKind === 'fresh' &&
          context.authorSelfAssessmentIncluded === false &&
          context.handoffTranscriptIncluded === false &&
          context.excludedSections.includes('unrestrictedHostTools') &&
          !context.includedSections.includes('unrestrictedHostTools'),
      ),
    ).toBe(true)
    const reviewers = built.contexts.filter((context) => context.role === 'reviewer')
    expect(reviewers).toHaveLength(2)
    expect(
      reviewers.every(
        (context) =>
          context.independent === true &&
          context.readOnly === true &&
          context.allowedCommands.length === 0 &&
          !context.allowedTools.includes('apply_edits'),
      ),
    ).toBe(true)
    expect(
      built.contexts.every(
        (context) => context.model.model === 'simulated-deepseek-v4.1-flash',
      ),
    ).toBe(true)
    expect(built.reviewLoop).toHaveLength(2)
    expect(built.reviewLoop[0].outcome).toBe('revision-required')
    expect(built.reviewLoop[0].findings[0].ownerRole).toBe('geometry')
    expect(built.reviewLoop[1].outcome).toBe('pass')
    expect(built.reviewLoop[1].views).toEqual(built.reviewLoop[0].views)
    expect(built.reviewLoop[1].reviewerContextId).not.toBe(
      built.reviewLoop[0].reviewerContextId,
    )
    const geometry = built.contexts.find((context) => context.contextId === 'ctx-04-geometry')
    expect(geometry.routedFindingCodes).toEqual(['silhouette'])
    expect(geometry.verificationCriteria[0]).toContain('same front and three-quarter')
    // One active writer at a time; readers never hold leases.
    let active = null
    for (const transition of built.writeLeases) {
      if (transition.action === 'acquired') {
        expect(active).toBeNull()
        active = transition
      } else {
        expect(active?.contextId).toBe(transition.contextId)
        active = null
      }
    }
    expect(active).toBeNull()
    expect(built.orchestration.stopScenarios).toMatchObject({
      cancellation: {
        status: 'cancelled',
        passed: false,
        writeAccessReleased: true,
        userApprovalClaimed: false,
      },
      stalledImprovement: { status: 'stalled-improvement', passed: false },
      loopBound: { status: 'review-loop-bound', passed: false, reviewRounds: 2 },
      exhaustedBudget: {
        status: 'budget-exhausted',
        passed: false,
        budgetExceeded: ['tokens'],
      },
      unsupportedDelegation: {
        status: 'fallback',
        passed: false,
        explicit: true,
        fallback: 'staged-single-context',
        contextsExecuted: 0,
      },
    })
    expect(built.usageAggregation).toMatchObject({
      contextsCounted: 6,
      subtreeRollupsExcludedFromTotals: true,
      duplicateContextsRejected: true,
    })
    expect(built.tokens).toMatchObject({
      status: 'measured',
      totalTokens: 6500,
    })
    expect(built.cost).toMatchObject({ status: 'measured', costUsd: 0.15 })
  })

  it('rejects isolation leaks, reviewer writes, lease overlap, changed views and approval claims', () => {
    const unsynthetic = freshModeC({ synthetic: false })
    expect(() => buildModeC(unsynthetic)).toThrowError(
      'mode C fixture must be marked synthetic',
    )
    const fakeCalls = freshModeC({ attemptedRealCalls: 1 })
    expect(() => buildModeC(fakeCalls)).toThrowError(
      'mode C fixture cannot claim real calls',
    )

    const leakSelfAssessment = freshModeC()
    leakSelfAssessment.contexts[2].authorSelfAssessmentIncluded = true
    expect(() => buildModeC(leakSelfAssessment)).toThrowError(
      'mode C context cannot include author self-assessment',
    )
    const leakTranscript = freshModeC()
    leakTranscript.contexts[2].handoffTranscriptIncluded = true
    expect(() => buildModeC(leakTranscript)).toThrowError(
      'mode C context cannot include handoff transcript',
    )
    const unrestricted = freshModeC()
    unrestricted.contexts[0].includedSections.push('unrestrictedHostTools')
    expect(() => buildModeC(unrestricted)).toThrowError(
      'mode C context cannot include unrestricted host tools',
    )
    const reviewerWrite = freshModeC()
    reviewerWrite.contexts[2].allowedTools.push('apply_edits')
    expect(() => buildModeC(reviewerWrite)).toThrowError(
      'reviewer context has write tool',
    )
    const leaseOverlap = freshModeC()
    leaseOverlap.writeLeases[1].action = 'acquired'
    expect(() => buildModeC(leaseOverlap)).toThrowError('mode C write lease overlap')
    const changedViews = freshModeC()
    changedViews.reviewLoop[1].views = ['three-quarter', 'front', 'side']
    expect(() => buildModeC(changedViews)).toThrowError(
      'mode C review must recheck the same views',
    )
    const reusedReviewer = freshModeC()
    reusedReviewer.reviewLoop[1].reviewerContextId = 'ctx-03-reviewer'
    expect(() => buildModeC(reusedReviewer)).toThrowError(
      'mode C review requires fresh reviewer context per round',
    )
    const missingRouting = freshModeC()
    missingRouting.contexts[3].routedFindingCodes = []
    missingRouting.contexts[3].verificationCriteria = []
    expect(() => buildModeC(missingRouting)).toThrowError(
      'mode C finding was not routed to owner context',
    )
    const silentFallback = freshModeC()
    silentFallback.config.delegation = { supported: false, fallback: null }
    silentFallback.orchestration.status = 'fallback'
    silentFallback.orchestration.passed = false
    silentFallback.orchestration.fallback = { used: true }
    expect(() => buildModeC(silentFallback)).toThrowError(
      'unsupported delegation requires explicit fallback',
    )
    const approvalClaim = freshModeC()
    approvalClaim.orchestration.approvalChanged = true
    expect(() => buildModeC(approvalClaim)).toThrowError(
      'mode C cannot claim approval change',
    )
    const userApproval = freshModeC()
    userApproval.orchestration.userApprovalClaimed = true
    expect(() => buildModeC(userApproval)).toThrowError(
      'mode C cannot claim user approval',
    )
    const fakeWin = structuredClone(MODE_C_SAMPLE_REPORT)
    fakeWin.summary.claimedWin = 'C'
    expect(() => validateModeCReport(fakeWin, BRIEF)).toThrowError(
      'mode C report cannot claim a winner',
    )
    const fakeReal = structuredClone(MODE_C_SAMPLE_REPORT)
    fakeReal.realModelCalls.attemptedRealCalls = 1
    expect(() => validateModeCReport(fakeReal, BRIEF)).toThrowError(
      'mode C fixture cannot claim real calls',
    )
  })
})

describe('specialist live model-run provenance and published live report', () => {
  it('rejects fixtures relabelled as model runs and forged live provenance', () => {
    const relabelled = structuredClone(FIXTURE)
    relabelled.kind = SPECIALIST_BENCHMARK_KINDS.modelRun
    relabelled.synthetic = false
    delete relabelled.fixtureId
    delete relabelled.source
    expect(() => buildSpecialistReport(relabelled, { briefDoc: BRIEF })).toThrowError(
      'model run arm missing live capture provenance',
    )

    const withFixtureId = structuredClone(relabelled)
    withFixtureId.fixtureId = 'relabelled-fixture'
    expect(() => buildSpecialistReport(withFixtureId, { briefDoc: BRIEF })).toThrowError(
      'model run cannot include fixture id',
    )

    const forgedProvenance = structuredClone(relabelled)
    forgedProvenance.arms[0].liveCapture = {
      provenance: 'simulated-fixture',
      method: 'live-opencode-session',
      sessionIds: ['A-compact'],
    }
    expect(() => buildSpecialistReport(forgedProvenance, { briefDoc: BRIEF })).toThrowError(
      'invalid live capture provenance',
    )

    const forgedMethod = structuredClone(relabelled)
    forgedMethod.arms[0].liveCapture = {
      provenance: 'live-model-run',
      method: 'live-opencode-isolated-contexts',
      sessionIds: ['A-compact'],
    }
    expect(() => buildSpecialistReport(forgedMethod, { briefDoc: BRIEF })).toThrowError(
      'single-context arm cannot claim isolated live capture',
    )

    const fixtureCapture = structuredClone(FIXTURE)
    fixtureCapture.arms[0].liveCapture = {
      provenance: 'live-model-run',
      method: 'live-opencode-session',
      sessionIds: ['A-compact'],
    }
    expect(() => buildSpecialistReport(fixtureCapture, { briefDoc: BRIEF })).toThrowError(
      'fixture cannot claim live capture',
    )

    const fixtureLive = structuredClone(FIXTURE)
    fixtureLive.liveEvaluation = { kind: 'specialist-benchmark-live-evaluation' }
    expect(() => buildSpecialistReport(fixtureLive, { briefDoc: BRIEF })).toThrowError(
      'fixture cannot include live evaluation',
    )

    const syntheticLive = structuredClone(relabelled)
    for (const arm of syntheticLive.arms) {
      arm.liveCapture = {
        provenance: 'live-model-run',
        method:
          arm.armId === 'C'
            ? 'live-opencode-isolated-contexts'
            : 'live-opencode-session',
        sessionIds: arm.sessions.map((session) => session.sessionId),
      }
    }
    syntheticLive.liveEvaluation = {
      kind: 'specialist-benchmark-live-evaluation',
      schemaVersion: 1,
      evidenceProvenance: 'live-model-run',
      synthetic: true,
    }
    expect(() => buildSpecialistReport(syntheticLive, { briefDoc: BRIEF })).toThrowError(
      'live evaluation cannot be synthetic',
    )
  })

  it('validates the published live A/B/C report against the model-run schema', () => {
    const liveReportPath = fileURLToPath(
      new URL('./specialist-benchmark-live-report.json', import.meta.url),
    )
    expect(existsSync(liveReportPath)).toBe(true)
    const liveReport = JSON.parse(readFileSync(liveReportPath, 'utf8'))
    expect(validateSpecialistReport(liveReport, BRIEF)).toEqual(liveReport)
    expect(liveReport.reportKind).toBe('model-run')
    expect(liveReport.synthetic).toBe(false)
    expect(liveReport.simulated).toBe(false)
    expect(liveReport.evidenceStatus).toBe('real-evidence')
    expect(liveReport.evidence.provenance).toBe('live-model-run')
    expect(liveReport.realModelCalls.attemptedRealCalls).toBeGreaterThanOrEqual(3)
    expect(liveReport.liveEvaluation).toMatchObject({
      kind: 'specialist-benchmark-live-evaluation',
      evidenceProvenance: 'live-model-run',
    })
    expect(liveReport.liveEvaluation.sampleSize.totalRuns).toBe(
      liveReport.liveEvaluation.runs.length,
    )
    expect(liveReport.liveEvaluation.sampleSize.runsPerArm).toBeGreaterThanOrEqual(1)
    for (const arm of liveReport.arms) {
      expect(arm.status).toBe('available')
      expect(arm.liveCapture.provenance).toBe('live-model-run')
      expect(arm.liveCapture.sessionIds.length).toBeGreaterThan(0)
    }
    expect(
      liveReport.liveEvaluation.runs.filter((run) => run.armId === 'A'),
    ).toHaveLength(liveReport.liveEvaluation.sampleSize.runsPerArm)
    expect(
      liveReport.liveEvaluation.runs.filter((run) => run.armId === 'B'),
    ).toHaveLength(liveReport.liveEvaluation.sampleSize.runsPerArm)
    expect(
      liveReport.liveEvaluation.runs.filter((run) => run.armId === 'C'),
    ).toHaveLength(liveReport.liveEvaluation.sampleSize.runsPerArm)
    expect(liveReport.liveEvaluation.blindedEvaluation.blinded).toBe(true)
    expect(liveReport.liveEvaluation.blindedEvaluation.sawRunIdentity).toBe(false)
    expect(JSON.stringify(liveReport)).not.toMatch(
      /\/(Users|home|private|tmp|var)\//,
    )
  })

  it('validates a report via the CLI validator command', () => {
    const reportPath = fileURLToPath(
      new URL('./specialist-benchmark-live-report.json', import.meta.url),
    )
    if (!existsSync(reportPath)) return
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--validate-report', reportPath],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('validation: ok')
    expect(result.stdout).toContain('evidence-status: real-evidence')
    expect(result.stdout).toContain('live-runs:')
  })
})

describe('specialist benchmark CLI and offline validation', () => {
  it('checks deterministic fixtures and reports schema invariants offline', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('fixture-sample: match')
    expect(result.stdout).toContain('fixture-evidence-status: synthetic-fixture')
    expect(result.stdout).toContain('fixture-simulated: true')
    expect(result.stdout).toContain('unavailable-report: match')
    expect(result.stdout).toContain('unavailable-evidence-status: unavailable')
    expect(result.stdout).toContain('unavailable-attempted-real-calls: 0')
    expect(result.stdout).toContain('mode-c-fixture-sample: match')
    expect(result.stdout).toContain('mode-c-evidence-status: synthetic-fixture')
    expect(result.stdout).toContain('mode-c-simulated: true')
    expect(result.stdout).toContain('mode-c-claimed-win: none')
    expect(result.stdout).toContain('hadal-fixture-sample: match')
    expect(result.stdout).toContain('hadal-evidence-status: synthetic-fixture')
    expect(result.stdout).toContain('hadal-simulated: true')
    expect(result.stdout).toContain('hadal-claimed-win: none')
    expect(result.stdout).toContain('hadal-native-only-eligible: 3/3')
    expect(result.stdout).toContain('hadal-unavailable-status: unavailable')
    expect(result.stdout).toContain('hadal-provisioning: verified')
  })

  it('prints the deterministic mode C report and exposes mode C paths', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--example-mode-c'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('mode: C isolated-specialists')
    expect(result.stdout).toContain('evidence-status: synthetic-fixture')
    expect(result.stdout).toContain('status: completed')
    expect(result.stdout).toContain('claimed-win: none')
    expect(
      DEFAULT_MODE_C_FIXTURE_PATH.endsWith('specialist-benchmark-mode-c-fixture.json'),
    ).toBe(true)
    expect(
      DEFAULT_MODE_C_SAMPLE_REPORT_PATH.endsWith(
        'specialist-benchmark-mode-c-sample-report.json',
      ),
    ).toBe(true)
  })

  it('dry-runs a fixture without writing and rejects missing files without echoing paths', () => {
    const fixturePath = fileURLToPath(
      new URL('./specialist-benchmark-fixture.json', import.meta.url),
    )
    const dry = spawnSync(process.execPath, [SCRIPT, '--dry-run', fixturePath], {
      encoding: 'utf8',
    })
    expect(dry.status).toBe(0)
    expect(dry.stderr).toBe('')
    expect(dry.stdout).toContain('dry-run: ok')
    expect(dry.stdout).toContain('evidence-status: synthetic-fixture')
    expect(dry.stdout).toContain('simulated: true')

    const missing = fileURLToPath(
      new URL('./does-not-exist-secret-specialist.json', import.meta.url),
    )
    const failed = spawnSync(process.execPath, [SCRIPT, '--dry-run', missing], {
      encoding: 'utf8',
    })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toBe('error: could not read specialist input file\n')
    expect(failed.stderr).not.toContain(missing)
    expect(failed.stdout).toBe('')

    const unknownArg = spawnSync(process.execPath, [SCRIPT, '--secret-token'], {
      encoding: 'utf8',
    })
    expect(unknownArg.status).toBe(1)
    expect(unknownArg.stderr).toBe('error: unknown argument\n')
    expect(unknownArg.stderr).not.toContain('secret-token')
  })

  it('parses modes and exposes helper paths and known compact tools', () => {
    expect(parseArgs(['--example'])).toMatchObject({ example: true })
    expect(parseArgs(['--example-mode-c'])).toMatchObject({ exampleModeC: true })
    expect(parseArgs(['--mode-c', 'input.json'])).toMatchObject({ modeC: 'input.json' })
    expect(parseArgs(['--check-fixtures'])).toMatchObject({ checkFixtures: true })
    expect(parseArgs(['--dry-run', 'input.json'])).toMatchObject({
      dryRun: 'input.json',
    })
    expect(() => parseArgs(['--run'])).toThrowError('argument requires a value')
    expect(DEFAULT_SAMPLE_REPORT_PATH.endsWith('specialist-benchmark-sample-report.json')).toBe(
      true,
    )
    expect(
      DEFAULT_UNAVAILABLE_REPORT_PATH.endsWith(
        'specialist-benchmark-unavailable-report.json',
      ),
    ).toBe(true)
    for (const tool of [
      'render_preview',
      'inspect_object',
      'review_model',
      'create_part',
      'style_parts',
      'build_assembly',
      'specialist_brief',
      'specialist_handoff',
      'specialist_resume',
      'specialist_review',
    ]) {
      expect(KNOWN_TOOLS).toContain(tool)
    }
  })

  it('runs main with an injected stdout stream for dry-run', async () => {
    let text = ''
    const io = { stdout: { write: (chunk) => { text += chunk } } }
    const status = await runMain(
      [
        '--dry-run',
        fileURLToPath(new URL('./specialist-benchmark-unavailable.json', import.meta.url)),
      ],
      io,
    )
    expect(status).toBe(0)
    expect(text).toContain('dry-run: ok')
    expect(text).toContain('evidence-status: unavailable')
    expect(text).toContain('simulated: false')
  })
})


describe('Hadal Garden matched scenario and simulated report', () => {
  const scenario = loadHadalScenario()
  const fixture = () => structuredClone(HADAL_FIXTURE)

  function buildHadal(input = fixture()) {
    return buildHadalReport(input, { scenarioDoc: scenario })
  }

  function arm(report, armId) {
    return report.arms.find((entry) => entry.armId === armId)
  }

  it('publishes the versioned Hadal scenario, source digest, poses, protections and rubric', () => {
    expect(scenario.id).toBe('hadal-garden-refinement-v1')
    expect(scenario.version).toBe(1)
    expect(scenario.source.sha256).toBe(
      'ba8b7a32fb21a037a5b82a999220d35cd7564f02f6ce594a6f214572a5aab77d',
    )
    expect(scenario.source.archivePath).toBe(
      'example/hadal-garden/Hadal-Garden.lowpoly',
    )
    expect(scenario.resetPolicy).toMatchObject({
      resetBeforeRun: true,
      freshDisposableCopy: true,
      freshSessionRevision: 0,
      editorRevisionAtStart: 1,
      expectedBaseline: {
        projectName: 'Untitled project',
        partCount: 240,
        groupCount: 20,
        clipCount: 1,
        normalMapCount: 22,
      },
      discardAfterRun: true,
      sourceImmutable: true,
    })
    expect(scenario.requestedFinishRevision).toBe(9)
    expect(scenario.refinementBrief.prompt).toContain('requested finish revision 9')
    expect(scenario.approvedPoses).toMatchObject({
      viewId: 'garden-view',
      width: 512,
      height: 512,
      frames: HADAL_APPROVED_FRAMES,
    })
    expect(scenario.approvedPoses.frames).toEqual([0, 64, 104, 152, 192])
    expect(scenario.approvedPoses.motionEvaluation).toEqual({
      metric: 'rail-travel',
      startFrame: 0,
      endFrame: 192,
    })
    expect(scenario.protectedProperties.normalMapCount).toBe(22)
    expect(scenario.protectedProperties.properties.map((entry) => entry.id)).toEqual([
      'normal-maps',
      'loop',
      'hatch-details',
      'cave-composition',
      'rail-mounts',
    ])
    expect(scenario.refinementBrief.visualReference).toMatchObject({
      name: 'Titanium',
      notInputShortcut: true,
      notExactPixelTarget: true,
    })
    expect(scenario.blindedScoringRubric.criteria.map((entry) => entry.id)).toEqual([
      'silhouette',
      'separation',
      'finish',
      'animationReadability',
      'preservation',
    ])
    expect(scenario.blindedScoringRubric).toMatchObject({
      blinded: true,
      anonymizedSameViewSets: true,
      hideRunAndBuildIdentity: true,
    })
    expect(JSON.stringify(scenario)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('requires fresh revision 0, loaded baseline revision 1, expected baseline and finish above baseline', () => {
    const badFresh = structuredClone(scenario)
    badFresh.resetPolicy.freshSessionRevision = 1
    expect(() => validateHadalScenario(badFresh)).toThrowError(
      'scenario reset policy must start from fresh session revision 0',
    )
    const badLoaded = structuredClone(scenario)
    badLoaded.resetPolicy.editorRevisionAtStart = 0
    expect(() => validateHadalScenario(badLoaded)).toThrowError(
      'scenario reset policy loaded baseline must be revision 1 after fresh revision 0',
    )
    const missingBaseline = structuredClone(scenario)
    delete missingBaseline.resetPolicy.expectedBaseline
    expect(() => validateHadalScenario(missingBaseline)).toThrowError(
      'invalid scenario reset expected baseline',
    )
    const badPartCount = structuredClone(scenario)
    badPartCount.resetPolicy.expectedBaseline.partCount = 0
    expect(() => validateHadalScenario(badPartCount)).toThrowError(
      'invalid scenario reset expected part count',
    )
    const badNormalCount = structuredClone(scenario)
    badNormalCount.resetPolicy.expectedBaseline.normalMapCount = 21
    expect(() => validateHadalScenario(badNormalCount)).toThrowError(
      'scenario reset expected baseline normal map count mismatch',
    )
    const badFinish = structuredClone(scenario)
    badFinish.requestedFinishRevision = 1
    expect(() => validateHadalScenario(badFinish)).toThrowError(
      'scenario requested finish revision must exceed loaded baseline revision',
    )
    const badFirstStage = fixture()
    badFirstStage.arms[0].stages[0].baselineRevision = 0
    expect(() => buildHadal(badFirstStage)).toThrowError(
      'first stage baseline revision must match loaded baseline revision',
    )
    const wrongLoadedFixture = fixture()
    wrongLoadedFixture.arms[0].finish.revision = 8
    expect(() => buildHadal(wrongLoadedFixture)).toThrowError(
      'finish revision mismatch',
    )
  })

  it('builds the simulated matched report and keeps A/B/C compatibility', () => {
    const built = buildHadal()
    expect(built).toEqual(HADAL_SAMPLE_REPORT)
    expect(formatHadalReport(HADAL_SAMPLE_REPORT)).toBe(formatHadalReport(built))
    expect(validateHadalReport(HADAL_SAMPLE_REPORT, scenario)).toEqual(
      HADAL_SAMPLE_REPORT,
    )
    expect(built.kind).toBe(SPECIALIST_HADAL_KINDS.report)
    expect(built.reportKind).toBe('deterministic-fixture')
    expect(built.synthetic).toBe(true)
    expect(built.simulated).toBe(true)
    expect(built.matched).toBe(true)
    expect(built.evidenceStatus).toBe('synthetic-fixture')
    expect(built.evidence.provenance).toBe('simulated-fixture')
    expect(built.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(built.summary.claimedWin).toBeNull()
    expect(built.inputProvisioning).toMatchObject({
      status: 'verified',
      archiveAvailable: true,
      digestMatches: true,
      expectedSha256: scenario.source.sha256,
      archiveSha256: scenario.source.sha256,
    })
    expect(built.scenarioSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(built.summary).toMatchObject({
      armsTotal: 3,
      armsAvailable: 3,
      armsUnavailable: 0,
      armsNativeOnlyEligible: 3,
      armsDisqualified: 0,
      harnessSetupCalls: 15,
      agentCalls: 24,
      manualInterventions: 1,
      sideChannelEvents: 0,
      nativeOnlyEligible: true,
    })
    expect(built.arms.map((entry) => entry.armId)).toEqual(['A', 'B', 'C'])
    for (const entry of built.arms) {
      expect(entry.definition).toMatchObject({
        armId: entry.armId,
      })
      expect(entry.harnessSetup.calls).toBe(5)
      expect(entry.harnessSetup.durationMs).toBe(710)
      expect(entry.harnessSetup.events.every((event) => event.phase === 'harness-setup'))
        .toBe(true)
      expect(entry.calls).toBeGreaterThan(0)
      expect(entry.nativeOnlyAudit.passed).toBe(true)
      expect(entry.blindedScore.status).toBe('scored')
      expect(entry.blindedScore.nativeOnlyEligible).toBe(true)
      expect(entry.protectedAudit.status).toBe('preserved')
      expect(entry.protectedAudit.normalMaps).toEqual({
        expected: 22,
        preserved: 22,
        digestMatch: true,
      })
      expect(entry.renders.status).toBe('complete')
      expect(entry.renders.matchedFrames).toEqual(HADAL_APPROVED_FRAMES)
      expect(entry.railTravel).toMatchObject({
        status: 'measured',
        startFrame: 0,
        endFrame: 192,
      })
      for (const role of Object.keys(entry.roles)) {
        expect(ROLE_IDS).toContain(role)
        expect(entry.roles[role].tokens.status).toBe('measured')
      }
    }
    expect(arm(built, 'A').roles.compact.tokens.totalTokens).toBe(4700)
    expect(arm(built, 'B').roles.reviewer.tokens.totalTokens).toBe(710)
    expect(arm(built, 'C').roles.geometry.tokens.totalTokens).toBe(1320)
    expect(arm(built, 'A').manualInterventions).toMatchObject({
      count: 1,
      byKind: { 'user-correction': 1 },
    })
    expect(built.missingTelemetry).toEqual(
      expect.arrayContaining([
        'arm:A:cost:unavailable',
        'role:A:compact:cost:unavailable',
        'session:A:A-compact:costUsd:unavailable',
        'real-model-runs:not-captured',
      ]),
    )
    expect(JSON.stringify(built)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    // Existing A/B/C sample reports remain untouched.
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.brief.id).toBe('specialist-window-occlusion-v1')
  })

  it('checks input provisioning, detects an absent or altered archive and rejects altered source', () => {
    const verifiedDefault = checkHadalInputProvisioning({ scenarioDoc: scenario })
    expect(verifiedDefault).toMatchObject({
      status: 'verified',
      archiveAvailable: true,
      expectedSha256: scenario.source.sha256,
      actualSha256: scenario.source.sha256,
      digestMatches: true,
    })
    const absent = checkHadalInputProvisioning({
      scenarioDoc: scenario,
      archivePath: fileURLToPath(
        new URL('./does-not-exist-hadal-archive.lowpoly', import.meta.url),
      ),
    })
    expect(absent).toMatchObject({
      status: 'unavailable',
      archiveAvailable: false,
      expectedSha256: scenario.source.sha256,
      actualSha256: null,
      digestMatches: null,
      reason: 'archive-absent',
    })
    expect(JSON.stringify(absent)).not.toMatch(/\/(Users|home|private|tmp|var)\//)

    const alteredScenario = structuredClone(scenario)
    alteredScenario.source.sha256 = '0'.repeat(64)
    const altered = checkHadalInputProvisioning({
      scenarioDoc: alteredScenario,
    })
    expect(altered).toMatchObject({
      status: 'altered-source',
      archiveAvailable: true,
      expectedSha256: '0'.repeat(64),
      actualSha256: scenario.source.sha256,
      digestMatches: false,
      reason: 'source-digest-mismatch',
    })

    const alteredFixture = fixture()
    alteredFixture.inputProvisioning.archiveSha256 = 'f'.repeat(64)
    expect(() => buildHadal(alteredFixture)).toThrowError('source input digest mismatch')

    const alteredStatus = fixture()
    alteredStatus.inputProvisioning = {
      status: 'altered-source',
      archiveAvailable: true,
      archiveSha256: scenario.source.sha256,
    }
    expect(() => buildHadal(alteredStatus)).toThrowError('source input digest mismatch')

    const badScenario = structuredClone(scenario)
    badScenario.approvedPoses.frames = [0, 64]
    expect(() => validateHadalScenario(badScenario)).toThrowError(
      'scenario approved poses require frames 0, 64, 104, 152 and 192',
    )
  })

  it('keeps unavailable input explicit and refuses to score arms against a missing archive', () => {
    const built = buildHadalReport(HADAL_UNAVAILABLE_INPUT, {
      scenarioDoc: scenario,
    })
    expect(built.synthetic).toBe(false)
    expect(built.simulated).toBe(false)
    expect(built.evidenceStatus).toBe('unavailable')
    expect(built.evidence.provenance).toBe('unavailable')
    expect(built.realModelCalls.attemptedRealCalls).toBe(0)
    expect(built.inputProvisioning).toMatchObject({
      status: 'unavailable',
      archiveAvailable: false,
      archiveSha256: null,
      digestMatches: null,
      reason: 'archive-absent',
    })
    expect(built.summary).toMatchObject({
      armsAvailable: 0,
      armsUnavailable: 3,
      nativeOnlyEligible: false,
      claimedWin: null,
    })
    for (const entry of built.arms) {
      expect(entry.status).toBe('unavailable')
      expect(entry.blindedScore).toMatchObject({
        status: 'unavailable',
        meanScore: null,
        nativeOnlyEligible: false,
      })
      expect(entry.tokens.totalTokens).toBeNull()
    }
    expect(built.missingTelemetry).toContain(
      'input-provisioning:unavailable:archive-absent',
    )
    expect(built.missingTelemetry).toContain('real-model-runs:not-captured')
    expect(formatHadalReport(built)).toContain('input-provisioning: unavailable')

    const unavailableWithSessions = fixture()
    unavailableWithSessions.inputProvisioning = {
      status: 'unavailable',
      archiveAvailable: false,
      archiveSha256: null,
      reason: 'archive-absent',
    }
    expect(() => buildHadal(unavailableWithSessions)).toThrowError(
      'unavailable input cannot score arms',
    )

    const unavailableInputWithAvailableArm = structuredClone(
      HADAL_UNAVAILABLE_INPUT,
    )
    unavailableInputWithAvailableArm.arms[0] = structuredClone(
      HADAL_FIXTURE.arms[0],
    )
    expect(() =>
      buildHadalReport(unavailableInputWithAvailableArm, { scenarioDoc: scenario }),
    ).toThrowError('unavailable input cannot score arms')
  })

  it('rejects incomplete telemetry as unknown instead of zero or inferred', () => {
    const partial = fixture()
    const aSession = partial.arms[0].sessions[0]
    aSession.usage.own.reasoningTokens = null
    delete aSession.events[0].requestBytes
    delete aSession.events[0].responseBytes
    aSession.events[0].elapsedMs = null
    const built = buildHadal(partial)
    const A = arm(built, 'A')
    expect(A.tokens).toMatchObject({
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
    })
    expect(A.tokens.totalTokens).not.toBe(0)
    expect(A.toolBytes).toMatchObject({
      status: 'unavailable',
      requestBytes: null,
      responseBytes: null,
      totalBytes: null,
    })
    expect(built.missingTelemetry).toEqual(
      expect.arrayContaining([
        'arm:A:tokens:unavailable',
        'arm:A:tool-bytes:unavailable',
        'session:A:A-compact:reasoningTokens:unavailable',
        'role:A:compact:tokens:unavailable',
      ]),
    )

    const noEvents = fixture()
    noEvents.arms[0].sessions[0].events = []
    expect(() => buildHadal(noEvents)).toThrowError('invalid session A-compact events')

    const noSetup = fixture()
    for (const entry of noSetup.arms) entry.harnessSetup = []
    const noSetupBuilt = buildHadal(noSetup)
    expect(arm(noSetupBuilt, 'A').harnessSetup).toMatchObject({
      status: 'unavailable',
      calls: 0,
    })
    expect(arm(noSetupBuilt, 'A').time.status).toBe('unavailable')
    expect(noSetupBuilt.missingTelemetry).toContain(
      'arm:A:harness-setup:not-captured',
    )
    expect(arm(noSetupBuilt, 'A').harnessSetup.calls).toBe(0)
  })

  it('rejects unequal budgets and model or helper mismatches in matched arms', () => {
    const budget = fixture()
    budget.arms[1].budget.maxCalls = 121
    expect(() => buildHadal(budget)).toThrowError(
      'matched arms require equal budgets',
    )

    const scenarioBudget = fixture()
    scenarioBudget.arms.forEach((entry) => {
      entry.budget.maxCalls = 999
    })
    expect(() => buildHadal(scenarioBudget)).toThrowError(
      'matched arms require equal budgets',
    )

    const model = fixture()
    model.arms[1].model.id = 'different-model'
    expect(() => buildHadal(model)).toThrowError(
      'matched arms require identical model',
    )

    const sessionModel = fixture()
    sessionModel.arms[2].sessions[3].model = {
      id: 'simulated-deepseek-v4.1-flash',
      version: 'fixture-v1',
      provider: 'other-provider',
    }
    expect(() => buildHadal(sessionModel)).toThrowError('model mismatch')

    const helper = fixture()
    helper.arms[2].helper.buildId = 'ffffffffffffffff'
    expect(() => buildHadal(helper)).toThrowError(
      'matched arms require identical helper build',
    )

    const forged = structuredClone(HADAL_SAMPLE_REPORT)
    forged.arms[1].model.id = 'different-model'
    expect(() => validateHadalReport(forged, scenario)).toThrowError(
      'matched arms require identical model',
    )
    const forgedBudget = structuredClone(HADAL_SAMPLE_REPORT)
    forgedBudget.arms[1].budget.maxCalls = 1
    expect(() => validateHadalReport(forgedBudget, scenario)).toThrowError(
      'matched arms require equal budgets',
    )
  })

  it('disqualifies archive unpack, external scripting and side-channel events from native-only scoring', () => {
    const unpack = fixture()
    unpack.arms[0].sessions[0].events.push({
      seq: 8,
      sideChannel: 'archive-unpack',
      phase: 'agent',
      role: 'compact',
      stageId: 'reviewer',
      elapsedMs: 90,
      offsetMs: 700,
      errorCode: null,
    })
    const unpackReport = buildHadal(unpack)
    const A = arm(unpackReport, 'A')
    expect(A.nativeOnlyAudit).toMatchObject({
      passed: false,
      nativeOnlyEligible: false,
      sideChannelEventCount: 1,
      disqualifications: ['archive-unpack'],
    })
    expect(A.nativeOnlyAudit.sideChannelEvents).toEqual([
      {
        seq: 8,
        tool: 'side-channel',
        phase: 'agent',
        sideChannel: 'archive-unpack',
        role: 'compact',
        stageId: 'reviewer',
      },
    ])
    expect(A.nativeOnlyAudit.counts.archiveUnpack).toBe(1)
    expect(A.blindedScore).toMatchObject({
      status: 'disqualified',
      nativeOnlyEligible: false,
      meanScore: null,
      verdicts: null,
      reason: 'side-channel-events',
    })
    expect(unpackReport.summary).toMatchObject({
      armsNativeOnlyEligible: 2,
      armsDisqualified: 1,
      sideChannelEvents: 1,
      nativeOnlyEligible: true,
    })
    expect(validateHadalReport(unpackReport, scenario)).toEqual(unpackReport)
    expect(formatHadalReport(unpackReport)).toContain(
      'arm:A label=ordinary-compact calls=9',
    )
    expect(formatHadalReport(unpackReport)).toContain('native-only=disqualified')
    expect(formatHadalReport(unpackReport)).toContain('score=unavailable')

    const script = fixture()
    script.arms[1].sessions[0].events.push({
      seq: 8,
      tool: 'inspect_scene',
      sideChannel: 'external-script',
      phase: 'agent',
      role: 'reviewer',
      stageId: 'reviewer',
      requestBytes: 80,
      responseBytes: 200,
      elapsedMs: 50,
      offsetMs: 700,
    })
    const scriptReport = buildHadal(script)
    const B = arm(scriptReport, 'B')
    expect(B.nativeOnlyAudit).toMatchObject({
      passed: false,
      sideChannelEventCount: 1,
      disqualifications: ['external-script'],
    })
    expect(B.nativeOnlyAudit.counts.externalScripting).toBe(1)
    expect(B.blindedScore.status).toBe('disqualified')

    const filesystem = fixture()
    filesystem.arms[2].sessions[3].events.push({
      seq: 1,
      sideChannel: 'filesystem-inspection',
      phase: 'agent',
      role: 'surface',
      stageId: 'surface',
      elapsedMs: 10,
      offsetMs: 400,
    })
    const filesystemReport = buildHadal(filesystem)
    expect(arm(filesystemReport, 'C').nativeOnlyAudit).toMatchObject({
      passed: false,
      disqualifications: ['filesystem-inspection'],
    })
    expect(arm(filesystemReport, 'C').blindedScore.nativeOnlyEligible).toBe(false)

    const forgedScore = structuredClone(HADAL_SAMPLE_REPORT)
    forgedScore.arms[0].nativeOnlyAudit.sideChannelEvents.push({
      seq: 8,
      tool: 'side-channel',
      phase: 'agent',
      sideChannel: 'archive-unpack',
      role: 'compact',
      stageId: 'reviewer',
    })
    forgedScore.arms[0].nativeOnlyAudit.passed = false
    forgedScore.arms[0].nativeOnlyAudit.nativeOnlyEligible = false
    forgedScore.arms[0].nativeOnlyAudit.sideChannelEventCount = 1
    forgedScore.arms[0].nativeOnlyAudit.disqualifications = ['archive-unpack']
    forgedScore.arms[0].nativeOnlyAudit.counts.archiveUnpack = 1
    expect(() => validateHadalReport(forgedScore, scenario)).toThrowError(
      'disqualified arm cannot claim native-only score',
    )
  })

  it('supports hadal CLI, provisioning check and report validation', () => {
    const example = spawnSync(process.execPath, [SCRIPT, '--example-hadal'], {
      encoding: 'utf8',
    })
    expect(example.status).toBe(0)
    expect(example.stderr).toBe('')
    expect(example.stdout).toContain('scenario: hadal-garden-refinement-v1 v1')
    expect(example.stdout).toContain('evidence-status: synthetic-fixture')
    expect(example.stdout).toContain('input-provisioning: verified')
    expect(example.stdout).toContain('claimed-win: none')

    const provisioning = spawnSync(
      process.execPath,
      [SCRIPT, '--check-provisioning'],
      { encoding: 'utf8' },
    )
    expect(provisioning.status).toBe(0)
    expect(provisioning.stderr).toBe('')
    expect(provisioning.stdout).toContain('input-provisioning: verified')
    expect(provisioning.stdout).toContain(
      `expected-sha256: ${scenario.source.sha256}`,
    )
    expect(provisioning.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)

    const validation = spawnSync(
      process.execPath,
      [SCRIPT, '--validate-report', DEFAULT_HADAL_SAMPLE_REPORT_PATH],
      { encoding: 'utf8' },
    )
    expect(validation.status).toBe(0)
    expect(validation.stderr).toBe('')
    expect(validation.stdout).toContain('validation: ok')
    expect(validation.stdout).toContain('scenario: hadal-garden-refinement-v1 v1')
    expect(validation.stdout).toContain('native-only-eligible: 3/3')

    expect(parseArgs(['--example-hadal'])).toMatchObject({ exampleHadal: true })
    expect(parseArgs(['--hadal', 'input.json'])).toMatchObject({ hadal: 'input.json' })
    expect(parseArgs(['--check-provisioning'])).toMatchObject({
      checkProvisioning: true,
    })
    expect(DEFAULT_HADAL_SCENARIO_PATH.endsWith('specialist-benchmark-hadal-scenario.json'))
      .toBe(true)
    expect(DEFAULT_HADAL_FIXTURE_PATH.endsWith('specialist-benchmark-hadal-fixture.json'))
      .toBe(true)
    expect(
      DEFAULT_HADAL_SAMPLE_REPORT_PATH.endsWith(
        'specialist-benchmark-hadal-simulated-report.json',
      ),
    ).toBe(true)
  })
})
