import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  BUILD_BENCHMARK_KINDS,
  DEFAULT_BRIEF_PATH,
  DEFAULT_FIXTURE_PATH,
  DEFAULT_REPORT_PATH,
  DEFAULT_SAMPLE_REPORT_PATH,
  buildReport,
  formatReport,
  loadBrief,
  parseArgs,
  runMain,
  sha256Text,
  validateBrief,
  validateReport,
} from './deepseek-compact-build.mjs'
import {
  classifyRgb,
  scoreViews,
  validateBlindedRubric,
} from './deepseek-compact-blinded.mjs'

const SCRIPT = fileURLToPath(new URL('./deepseek-compact-build.mjs', import.meta.url))
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const BRIEF = loadBrief(DEFAULT_BRIEF_PATH)
const FIXTURE = readJson(DEFAULT_FIXTURE_PATH)
const SAMPLE_REPORT = readJson(DEFAULT_SAMPLE_REPORT_PATH)
const REAL_REPORT = readJson(DEFAULT_REPORT_PATH)

function buildFixture(overrides = {}) {
  return buildReport({ ...structuredClone(FIXTURE), ...overrides }, { briefDoc: BRIEF })
}

function sampleStats(overrides = {}) {
  return {
    status: 'measured',
    width: 512,
    height: 512,
    expectedWidth: 512,
    expectedHeight: 512,
    nonBackgroundPixels: 20000,
    coverageFraction: 0.076,
    edgeTouchingPixels: 0,
    categories: {
      cyan: 1200,
      amber: 400,
      bluegrey: 5000,
      marking: 5000,
      neutral: 4000,
    },
    ...overrides,
  }
}

describe('DeepSeek compact-build brief contract', () => {
  it('publishes one matched brief with two turns, fixed views, one detail task, correction and requested revision', () => {
    expect(BRIEF.schemaVersion).toBe(1)
    expect(BRIEF.id).toBe('deepseek-compact-build-multiturn-v1')
    expect(BRIEF.model).toMatchObject({
      id: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
      variant: 'default',
      requested: 'opencode-go/deepseek-v4.1-flash',
    })
    expect(BRIEF.requestedFinishRevision).toBe(10)
    expect(BRIEF.turns.map((turn) => turn.kind)).toEqual(['initial', 'correction'])
    for (const turn of BRIEF.turns) {
      expect(turn.promptSha256).toBe(sha256Text(turn.prompt))
      expect(turn.prompt).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    }
    expect(BRIEF.turns[0].prompt).toContain('fresh blank project')
    expect(BRIEF.turns[0].prompt).toContain('style_parts')
    expect(BRIEF.turns[0].prompt).toContain('indicator-clip')
    expect(BRIEF.turns[1].prompt).toContain('Correction:')
    expect(BRIEF.turns[1].prompt).toContain('window-cover')
    expect(BRIEF.requiredIds.parts).toEqual([
      'base',
      'enclosure',
      'front-panel',
      'window',
      'side-panel',
      'indicator',
      'window-cover',
    ])
    expect(BRIEF.requiredIds.groups).toEqual(['side-vent'])
    expect(BRIEF.requiredIds.clips).toEqual(['indicator-clip'])
    expect(BRIEF.proceduralDetailTask).toMatchObject({
      tool: 'style_parts',
      style: 'detail',
      preset: 'vent',
      targetPartId: 'side-panel',
      outputGroupId: 'side-vent',
      idPrefix: 'vent',
      seed: 7,
      density: 0.05,
      maxCount: 1,
      scale: 0.55,
    })
    expect(BRIEF.viewTargets.map((target) => target.id)).toEqual([
      'front',
      'three-quarter',
      'right',
    ])
    expect(BRIEF.arms.map((arm) => arm.armId)).toEqual([
      'prior-compact',
      'updated-compact',
    ])
    expect(BRIEF.arms[0].expectedHelper).toMatchObject({
      buildId: 'e64b22acee1ce0ce',
      catalogFingerprint: 'f2dec2ae048bd4ab',
      toolCount: 20,
      toolsListWireBytes: 42804,
    })
    expect(BRIEF.arms[1].expectedHelper).toMatchObject({
      buildId: '233110c79ab64148',
      catalogFingerprint: '01c49a8bbb3301d2',
      toolCount: 21,
      toolsListWireBytes: 57435,
    })
    expect(BRIEF.budget).toMatchObject({
      maxCalls: 120,
      maxWallMs: 900000,
    })
    expect(validateBlindedRubric(BRIEF.blindedRubric).criteria.map((entry) => entry.id)).toEqual([
      'silhouette-framing',
      'paint-and-markings',
      'window-unoccluded',
      'feature-completeness',
    ])
  })

  it('rejects tampered prompts, missing correction turns and invalid detail/view definitions', () => {
    const tamperedPrompt = structuredClone(BRIEF)
    tamperedPrompt.turns[0].prompt += ' changed'
    expect(() => validateBrief(tamperedPrompt)).toThrowError('prompt hash mismatch')

    const missingCorrection = structuredClone(BRIEF)
    missingCorrection.turns.pop()
    expect(() => validateBrief(missingCorrection)).toThrowError('invalid brief turns')

    const badDetail = structuredClone(BRIEF)
    badDetail.proceduralDetailTask.preset = 'not-a-preset'
    expect(() => validateBrief(badDetail)).toThrowError('invalid detail preset')

    const badViews = structuredClone(BRIEF)
    badViews.viewTargets.pop()
    expect(() => validateBrief(badViews)).toThrowError('invalid view targets')

    const badOcclusion = structuredClone(BRIEF)
    badOcclusion.deliberateOcclusion.correctedInTurn = 1
    expect(() => validateBrief(badOcclusion)).toThrowError('invalid occlusion turns')
  })
})

describe('deterministic fixture sample report', () => {
  it('matches a fresh build and stays explicitly synthetic', () => {
    const built = buildFixture()
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatReport(SAMPLE_REPORT)).toBe(formatReport(built))
    expect(validateReport(SAMPLE_REPORT, BRIEF)).toEqual(SAMPLE_REPORT)
    expect(SAMPLE_REPORT.kind).toBe(BUILD_BENCHMARK_KINDS.report)
    expect(SAMPLE_REPORT.reportKind).toBe('deterministic-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.evidenceStatus).toBe('synthetic-fixture')
    expect(SAMPLE_REPORT.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(SAMPLE_REPORT.modelAccess.status).toBe('synthetic-fixture')
    expect(SAMPLE_REPORT.capture).toBeNull()
    expect(SAMPLE_REPORT.summary.claimedWin).toBeNull()
    expect(SAMPLE_REPORT.missingTelemetry).toContain('fixture:real-model-runs:not-captured')
    expect(JSON.stringify(SAMPLE_REPORT)).not.toMatch(
      /\/(Users|home|private|tmp|var)\//,
    )
  })

  it('rejects fixture-as-model relabelling, helper drift and hidden unsafe paths', () => {
    const relabelled = structuredClone(FIXTURE)
    relabelled.kind = BUILD_BENCHMARK_KINDS.modelRun
    relabelled.synthetic = false
    expect(() => buildReport(relabelled, { briefDoc: BRIEF })).toThrowError(
      'live capture provenance',
    )

    const fakeSynthetic = structuredClone(FIXTURE)
    fakeSynthetic.synthetic = false
    expect(() => buildReport(fakeSynthetic, { briefDoc: BRIEF })).toThrowError(
      'fixture must be marked synthetic',
    )

    const helperDrift = structuredClone(FIXTURE)
    helperDrift.runs[0].helper.buildId = '0000000000000000'
    expect(() => buildReport(helperDrift, { briefDoc: BRIEF })).toThrowError(
      'does not match expected arm identity',
    )

    const missingCorrection = structuredClone(FIXTURE)
    missingCorrection.runs[0].correctionRequests = 0
    expect(() => buildReport(missingCorrection, { briefDoc: BRIEF })).toThrowError(
      'correction request count mismatch',
    )

    const unsafePath = structuredClone(FIXTURE)
    unsafePath.runs[0].calls[0].output = '{"path":"/Users/someone/project.lowpoly"}'
    expect(() => buildReport(unsafePath, { briefDoc: BRIEF })).toThrowError(
      'unsafe call output',
    )

    const fakeReal = structuredClone(SAMPLE_REPORT)
    fakeReal.reportKind = 'real-model-run'
    fakeReal.synthetic = false
    fakeReal.evidenceStatus = 'real-evidence'
    fakeReal.realModelCalls.status = 'recorded'
    fakeReal.realModelCalls.synthetic = false
    fakeReal.realModelCalls.attemptedRealCalls = 2
    fakeReal.modelAccess.status = 'live-model-captured'
    expect(() => validateReport(fakeReal, BRIEF)).toThrowError(
      'missing live capture provenance',
    )
  })
})

describe('published live DeepSeek report validation', () => {
  it('validates the real report with matched helper identities and no fixture claims', () => {
    expect(validateReport(REAL_REPORT, BRIEF)).toEqual(REAL_REPORT)
    expect(REAL_REPORT.kind).toBe(BUILD_BENCHMARK_KINDS.report)
    expect(REAL_REPORT.reportKind).toBe('real-model-run')
    expect(REAL_REPORT.synthetic).toBe(false)
    expect(REAL_REPORT.evidenceStatus).toBe('real-evidence')
    expect(REAL_REPORT.realModelCalls).toMatchObject({
      status: 'recorded',
      attemptedRealCalls: 2,
      synthetic: false,
    })
    expect(REAL_REPORT.modelAccess).toMatchObject({
      status: 'live-model-captured',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      variant: 'default',
      versionStatus: 'unavailable',
    })
    expect(REAL_REPORT.capture).toMatchObject({ method: 'live-opencode-session' })
    expect(REAL_REPORT.capture.sessionIds).toHaveLength(2)
    expect(REAL_REPORT.environment.host).toMatchObject({
      name: 'opencode',
      version: '2.5.1',
      platform: 'darwin',
      architecture: 'arm64',
    })
    expect(REAL_REPORT.environment.editor.appBinarySha256).toBe(
      'a4bea0ecc1dbf1dba4109e23b53707944a594616adc6bbd2a2fad21185e20d86',
    )
    expect(REAL_REPORT.environment.editor.gitHead).toMatch(/^[0-9a-f]{40}$/)
    expect(REAL_REPORT.sampleSize).toMatchObject({
      runsPerArm: { 'prior-compact': 1, 'updated-compact': 1 },
      totalRuns: 2,
      repeatedSamplesPerCell: 1,
    })
    expect(REAL_REPORT.summary.claimedWin).toBeNull()
    expect(REAL_REPORT.summary.correctionRequests).toBe(2)
    expect(JSON.stringify(REAL_REPORT)).not.toMatch(
      /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|sk-[A-Za-z0-9])/,
    )
  })

  it('publishes per-run identity, calls, corrections, visibility, paint, clip, detail, renders and blinded scoring', () => {
    const expectedByArm = Object.fromEntries(
      BRIEF.arms.map((arm) => [arm.armId, arm.expectedHelper]),
    )
    expect(REAL_REPORT.runs.map((run) => run.armId)).toEqual([
      'prior-compact',
      'updated-compact',
    ])
    for (const run of REAL_REPORT.runs) {
      const expected = expectedByArm[run.armId]
      expect(run.helper).toMatchObject({
        buildId: expected.buildId,
        catalogFingerprint: expected.catalogFingerprint,
        binarySha256: expected.binarySha256,
        toolCount: expected.toolCount,
        toolsListWireBytes: expected.toolsListWireBytes,
        probeStatus: 'match',
        expectedMatches: true,
      })
      expect(run.model).toMatchObject({
        id: BRIEF.model.id,
        provider: BRIEF.model.provider,
        variant: BRIEF.model.variant,
      })
      expect(run.editor.appBinarySha256).toBe(REAL_REPORT.environment.editor.appBinarySha256)
      expect(run.session.status).toBe('completed')
      expect(run.session.id).toMatch(/^ses_/)
      expect(run.turns).toHaveLength(2)
      expect(run.turns[0].promptSha256).toBe(BRIEF.turns[0].promptSha256)
      expect(run.turns[1].promptSha256).toBe(BRIEF.turns[1].promptSha256)
      expect(run.correctionRequests).toEqual([
        expect.objectContaining({
          turn: 2,
          promptSha256: BRIEF.turns[1].promptSha256,
          sentAfterTurn: 1,
        }),
      ])
      expect(run.usage.status).toBe('measured')
      expect(run.usage.totalTokens).toBeGreaterThan(0)
      expect(run.metrics.calls).toBe(run.calls.length)
      expect(run.metrics.calls).toBeGreaterThan(0)
      expect(run.metrics.failures).toBe(
        run.calls.filter((call) => call.status === 'error').length,
      )
      expect(run.metrics.retries).toBe(
        run.calls.filter((call) => call.retryOf !== null).length,
      )
      for (const call of run.calls) {
        expect(typeof call.tool).toBe('string')
        expect(call.input).toBeTypeOf('object')
        expect(typeof call.output).toBe('string')
        expect(call.inputBytes).toBeGreaterThan(0)
        expect(call.outputBytes).toBeGreaterThanOrEqual(0)
        expect(call.outputSha256).toMatch(/^[0-9a-f]{64}$/)
        expect(call.elapsedMs).toBeGreaterThanOrEqual(0)
        expect(call.offsetMs).toBeGreaterThanOrEqual(0)
        if (call.status === 'error') expect(call.errorCode).toMatch(/^[a-z][a-z0-9-]*$/)
      }
      expect(run.finish.requestedRevision).toBe(BRIEF.requestedFinishRevision)
      expect(run.finish.actualRevision).toBe(run.evaluator.revision)
      expect(run.targetVisibility.status).toBe('measured')
      expect(run.targetVisibility.windowVisibleInRequiredViews).toBe(true)
      expect(run.targetVisibility.windowFront).toMatchObject({
        view: 'front',
        targetId: 'window',
        status: 'visible',
      })
      expect(run.targetVisibility.windowThreeQuarter).toMatchObject({
        view: 'three-quarter',
        targetId: 'window',
        status: 'visible',
      })
      expect(run.paintPreservation.status).toBe('preserved')
      expect(run.paintPreservation.mappedFaceCount).toBeGreaterThan(0)
      expect(run.clipIntegrity).toMatchObject({
        status: 'preserved',
        clipId: 'indicator-clip',
        exists: true,
        loop: true,
        endFrame: 24,
        keyPosesDiffer: true,
      })
      expect(run.clipIntegrity.targetIds).toContain('indicator')
      expect(run.clipIntegrity.keyCount).toBeGreaterThan(0)
      expect(run.proceduralDetail.status).toBe('measured')
      expect(run.proceduralDetail.partCount).toBeGreaterThan(0)
      expect(
        run.proceduralDetail.parts.some((part) => /louver/i.test(`${part.id} ${part.name}`)),
      ).toBe(true)
      expect(run.evaluator.renderEvidence.status).toBe('complete')
      for (const view of ['front', 'three-quarter', 'right']) {
        expect(run.evaluator.renders[view]).toMatchObject({
          width: 512,
          height: 512,
        })
        expect(run.evaluator.renders[view].sha256).toMatch(/^[0-9a-f]{64}$/)
      }
      expect(run.blindedVisualScoring).toMatchObject({
        status: 'scored',
        blinded: true,
        rubricId: 'deepseek-compact-blinded-rubric-v1',
      })
      expect(run.blindedVisualScoring.score).toBeGreaterThanOrEqual(0)
      expect(run.blindedVisualScoring.score).toBeLessThanOrEqual(1)
      for (const criterion of [
        'silhouette-framing',
        'paint-and-markings',
        'window-unoccluded',
        'feature-completeness',
      ]) {
        expect(['pass', 'partial', 'fail']).toContain(
          run.blindedVisualScoring.criteria[criterion].verdict,
        )
      }
      expect(run.missingTelemetry).toEqual(
        expect.arrayContaining([
          `run:${run.runId}:model-version:unavailable`,
          expect.stringContaining('vision-reviewer:unavailable'),
        ]),
      )
    }
    expect(REAL_REPORT.blindedEvaluation).toMatchObject({
      status: 'scored',
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
    })
    expect(REAL_REPORT.blindedEvaluation.reviewMethod.visionReviewer.status).toBe(
      'unavailable',
    )
    expect(REAL_REPORT.missingTelemetry).toEqual(
      expect.arrayContaining([
        'model:version:unavailable',
        expect.stringContaining('vision-reviewer:unavailable'),
      ]),
    )
    expect(REAL_REPORT.comparisons.map((entry) => entry.metric)).toContain('calls')
    for (const comparison of REAL_REPORT.comparisons) {
      if (comparison.status === 'measured') {
        expect(['improvement', 'regression', 'unchanged']).toContain(
          comparison.outcome,
        )
      }
    }
  })
})

describe('blinded pixel rubric scorer', () => {
  it('classifies representative prompt colors without mixing panel, cyan or markings', () => {
    expect(classifyRgb(56, 200, 232)).toBe('cyan')
    expect(classifyRgb(255, 176, 0)).toBe('amber')
    expect(classifyRgb(47, 79, 111)).toBe('bluegrey')
    expect(classifyRgb(159, 195, 224)).toBe('marking')
    expect(classifyRgb(245, 245, 245)).toBe('background')
  })

  it('scores complete views as passing and missing feature colors as failing', () => {
    const rubric = validateBlindedRubric(BRIEF.blindedRubric)
    const complete = scoreViews(rubric, {
      front: sampleStats(),
      'three-quarter': sampleStats(),
      right: sampleStats({ categories: { cyan: 20, amber: 400, bluegrey: 5000, marking: 5000, neutral: 4000 } }),
    })
    expect(complete.status).toBe('scored')
    expect(complete.score).toBe(1)
    expect(complete.criteria['silhouette-framing'].verdict).toBe('pass')
    expect(complete.criteria['paint-and-markings'].verdict).toBe('pass')
    expect(complete.criteria['window-unoccluded'].verdict).toBe('pass')
    expect(complete.criteria['feature-completeness'].verdict).toBe('pass')

    const occluded = scoreViews(rubric, {
      front: sampleStats({ categories: { cyan: 0, amber: 400, bluegrey: 5000, marking: 5000, neutral: 4000 } }),
      'three-quarter': sampleStats({ categories: { cyan: 0, amber: 400, bluegrey: 5000, marking: 5000, neutral: 4000 } }),
      right: sampleStats({ categories: { cyan: 0, amber: 0, bluegrey: 0, marking: 0, neutral: 4000 } }),
    })
    expect(occluded.score).toBeLessThan(1)
    expect(occluded.criteria['window-unoccluded'].verdict).toBe('fail')
    expect(occluded.criteria['paint-and-markings'].verdict).toBe('pass')

    const missing = scoreViews(rubric, {
      front: { status: 'missing' },
      'three-quarter': { status: 'missing' },
      right: { status: 'missing' },
    })
    expect(missing.status).toBe('unavailable')
    expect(missing.score).toBeNull()
    expect(missing.criteria['silhouette-framing'].verdict).toBe('fail')
  })
})

describe('CLI behavior', () => {
  it('parses flags and checks fixture sample plus published report', () => {
    expect(parseArgs(['--example', '--out', 'x.json'])).toMatchObject({
      example: true,
      out: 'x.json',
    })
    expect(parseArgs(['--check-fixtures'])).toMatchObject({ checkFixtures: true })
    const result = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('fixture-sample: match')
    expect(result.stdout).toContain('published-report: valid-real-run')
    expect(result.stdout).not.toContain('error:')
  })

  it('runs main in check mode, example mode and validation mode', async () => {
    const captured = []
    const io = { stdout: { write: (chunk) => captured.push(chunk) } }
    expect(await runMain(['--check-fixtures'], io)).toBe(0)
    expect(captured.join('')).toContain('fixture-evidence-status: synthetic-fixture')
    expect(await runMain(['--validate-report', DEFAULT_REPORT_PATH], io)).toBe(0)
    expect(captured.join('')).toContain('report-kind: real-model-run')
    expect(
      await runMain(['--example'], {
        stdout: { write: () => {} },
      }),
    ).toBe(0)
  })
})
