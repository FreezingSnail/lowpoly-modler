import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  BRIEF_IDS,
  DEFAULT_BASELINE_PATH,
  DEFAULT_SAMPLE_REPORT_PATH,
  SPATIAL_DEFECT_KINDS,
  buildBenchmarkReport,
  compareReportToBaseline,
  formatBenchmarkReport,
  loadBenchmarkFixtures,
  parseArgs,
  runMain,
  scoreChecks,
  scoreVisualReview,
  sha256Hex,
  summarizeSpatialDefects,
  summaryForBaseline,
  validateBriefs,
  validateScoringSheet,
  verifyBaselineDocument,
} from './five-prompt-benchmark.mjs'
import { createEventRecorder, summarizeEvents } from './event-recorder.mjs'

const SCRIPT = fileURLToPath(new URL('./five-prompt-benchmark.mjs', import.meta.url))
const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))

const FIXTURES = loadBenchmarkFixtures()
const FIXTURE_RUN = readJson('./five-prompt-fixture-run.json')
const SAMPLE_REPORT = readJson('./five-prompt-sample-report.json')
const BASELINE = readJson('./five-prompt-baseline-v1.json')

const HEX_A = 'a'.repeat(64)
const HEX_B = 'b'.repeat(64)
const HEX_C = 'c'.repeat(64)

function fullEvidence() {
  return {
    front: { sha256: HEX_A, width: 512, height: 512 },
    'three-quarter': { sha256: HEX_B, width: 512, height: 512 },
    'side-or-top': { sha256: HEX_C, width: 512, height: 512 },
  }
}

function allPassVerdicts(sheet) {
  return Object.fromEntries(sheet.criteria.map((criterion) => [criterion.id, 'pass']))
}

function modelRunFixture(overrides = {}) {
  const [firstRun] = structuredClone(FIXTURE_RUN.runs)
  const { kind, synthetic, fixtureId, ...restFirst } = firstRun
  void kind
  void synthetic
  void fixtureId
  return {
    schemaVersion: 1,
    kind: 'five-prompt-model-run',
    environment: structuredClone(FIXTURE_RUN.environment),
    runs: [
      {
        ...restFirst,
        briefId: 'chair',
        model: { id: 'comparison-model', version: '2026-12-01', provider: 'test-provider' },
        tokens: {
          inputTokens: 1200,
          outputTokens: 340,
          reasoningTokens: 90,
          totalTokens: 1630,
        },
        vision: { available: true },
        spatialDefects: [],
        checkResults: {
          'four-legs': 'pass',
          'seat-cushion': 'pass',
          backrest: 'pass',
          armrests: 'pass',
          'ground-contact': 'partial',
        },
        visualReview: {
          verdicts: allPassVerdicts(FIXTURES.scoring),
          evidence: fullEvidence(),
        },
        ...overrides,
      },
    ],
  }
}

describe('five fixed benchmark briefs and scoring patterns', () => {
  it('publishes exactly the five fixed briefs with matching prompt hashes', () => {
    expect(BRIEF_IDS).toEqual([
      'chair',
      'lighthouse',
      'vehicle',
      'mechanical-assembly',
      'diorama',
    ])
    expect(FIXTURES.briefs.briefs.map((brief) => brief.id)).toEqual(BRIEF_IDS)
    for (const brief of FIXTURES.briefs.briefs) {
      expect(brief.prompt.length).toBeGreaterThan(120)
      expect(brief.prompt).toContain('fresh blank project')
      expect(brief.prompt).toContain('public Modler MCP tools')
      expect(brief.promptSha256).toBe(sha256Hex(brief.prompt))
      expect(brief.promptSha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(new Set(FIXTURES.briefs.briefs.map((brief) => brief.prompt)).size).toBe(5)
    expect(FIXTURES.briefs.boundary.project).toContain('disposable blank')
    expect(FIXTURES.briefs.boundary.project).toContain('personal project')
    expect(JSON.stringify(FIXTURES.briefs)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('rejects tampered prompts, duplicate briefs and unsupported schema', () => {
    const tampered = structuredClone(FIXTURES.briefs)
    tampered.briefs[0].prompt += ' changed'
    expect(() => validateBriefs(tampered)).toThrowError('prompt hash mismatch')

    const duplicate = structuredClone(FIXTURES.briefs)
    duplicate.briefs[1] = structuredClone(duplicate.briefs[0])
    expect(() => validateBriefs(duplicate)).toThrowError('invalid brief id')

    const wrongSchema = structuredClone(FIXTURES.briefs)
    wrongSchema.schemaVersion = 2
    expect(() => validateBriefs(wrongSchema)).toThrowError('unsupported briefs schema')
  })

  it('keeps one consistent scoring rubric, defect taxonomy and per-brief checks', () => {
    const sheet = FIXTURES.scoring
    expect(sheet.verdicts).toEqual(['pass', 'partial', 'fail'])
    expect(sheet.criteria.map((criterion) => criterion.id)).toEqual([
      'brief-fidelity',
      'silhouette-readability',
      'composition-placement',
      'surface-paint',
      'structural-integrity',
    ])
    expect(sheet.requiredReviews).toEqual(['front', 'three-quarter', 'side-or-top'])
    for (const criterion of sheet.criteria) {
      expect(criterion.evidenceRequired.length).toBeGreaterThan(0)
      for (const review of criterion.evidenceRequired) {
        expect(sheet.requiredReviews).toContain(review)
      }
    }
    expect(sheet.spatialDefects.map((defect) => defect.id)).toEqual(
      SPATIAL_DEFECT_KINDS,
    )
    expect(Object.keys(sheet.checks)).toEqual(BRIEF_IDS)
    for (const briefId of BRIEF_IDS) {
      expect(sheet.checks[briefId].length).toBeGreaterThan(0)
    }
    expect(JSON.stringify(sheet)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('rejects a scoring sheet whose defect taxonomy or checks drift', () => {
    const missingDefect = structuredClone(FIXTURES.scoring)
    missingDefect.spatialDefects.pop()
    expect(() => validateScoringSheet(missingDefect)).toThrowError(
      'spatial defect taxonomy mismatch',
    )

    const missingCheck = structuredClone(FIXTURES.scoring)
    missingCheck.checks.chair = []
    expect(() => validateScoringSheet(missingCheck)).toThrowError('invalid brief checks')

    const missingReview = structuredClone(FIXTURES.scoring)
    missingReview.criteria[0].evidenceRequired.push('rear')
    expect(() => validateScoringSheet(missingReview)).toThrowError(
      'unknown review requirement',
    )
  })
})

describe('recording invalid calls and explicit retries', () => {
  it('records a retry link only when supplied and summarizes invalid calls and retries', async () => {
    let clock = 0
    const recorder = createEventRecorder({ now: () => clock })
    clock = 10
    await recorder.recordTimed('inspect_scene', async () => 'ok', {
      revision: 0,
      requestBytes: 42,
      responseBytes: 512,
    })
    const coded = new Error('raw failure')
    coded.code = 'invalid-batch'
    await expect(
      recorder.recordTimed('apply_edits', async () => {
        throw coded
      }, { baseRevision: 0, requestBytes: 700, responseBytes: 170 }),
    ).rejects.toThrowError('raw failure')
    await recorder.recordTimed('apply_edits', async () => 'ok', {
      baseRevision: 0,
      revision: 1,
      requestBytes: 680,
      responseBytes: 200,
      retryOf: 1,
    })

    const events = recorder.events()
    expect(events[0]).not.toHaveProperty('retryOf')
    expect(events[1]).toMatchObject({ errorCode: 'invalid-batch' })
    expect(events[2]).toMatchObject({ retryOf: 1, errorCode: null })
    const summary = summarizeEvents(events)
    expect(summary.calls).toBe(3)
    expect(summary.invalidCalls).toBe(1)
    expect(summary.failuresByErrorCode).toEqual({ 'invalid-batch': 1 })
    expect(summary.retries).toBe(1)
    expect(summary.successfulRetries).toBe(1)
    expect(summary.retryFailures).toBe(0)
    expect(summary.completed).toBe(false)
    expect(JSON.stringify(events)).not.toContain('raw failure')
  })

  it('marks delivery completion and keeps failed retry counts', () => {
    const summary = summarizeEvents([
      { tool: 'apply_edits', errorCode: 'invalid-batch' },
      { tool: 'apply_edits', retryOf: 0, errorCode: 'stale-revision' },
      { tool: 'snapshot_project', revision: 1 },
    ])
    expect(summary.retries).toBe(1)
    expect(summary.successfulRetries).toBe(0)
    expect(summary.retryFailures).toBe(1)
    expect(summary.completed).toBe(true)
    expect(summary.invalidCalls).toBe(2)
  })
})

describe('deterministic sample report and redaction', () => {
  it('labels fixture results separately from model runs', () => {
    expect(SAMPLE_REPORT.kind).toBe('five-prompt-benchmark-report')
    expect(SAMPLE_REPORT.reportKind).toBe('deterministic-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.source).toBe('five-prompt-deterministic-v1')
    expect(SAMPLE_REPORT.runs).toHaveLength(5)
    expect(SAMPLE_REPORT.runs.map((run) => run.briefId)).toEqual(BRIEF_IDS)
    for (const run of SAMPLE_REPORT.runs) {
      expect(run.runKind).toBe('deterministic-fixture')
      expect(run.synthetic).toBe(true)
      expect(run.model.id).toBe('deterministic-fixture')
      expect(run.model.versionStatus).toBe('recorded')
      expect(run.host.name).toBe('opencode')
      expect(run.host.version).toBe('2.3.2')
      expect(run.helper.verified).toBe(true)
      expect(run.helper.buildId).toBe('6241ac59dd071ebf')
      expect(run.helper.catalogFingerprint).toBe('e63dab7ead2f6a5b')
      expect(run.capabilities.profile).toBe('full')
      expect(run.capabilities.toolCount).toBe(13)
      expect(run.capabilities.commandCount).toBe(121)
      expect(run.vision).toEqual({
        available: null,
        status: 'unavailable',
        reason: 'deterministic-fixture-has-no-vision-review',
      })
      expect(run.budget.maxCalls).toBe(120)
      expect(run.initialState).toMatchObject({
        status: 'recorded',
        projectMode: 'fresh-blank',
        revision: 0,
      })
      expect(run.metrics.tokens).toEqual({
        status: 'unavailable',
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        reason: 'deterministic-fixture-has-no-model-provider',
      })
      expect(run.metrics.visualScoring.status).toBe('unrecorded')
      expect(run.metrics.visualScoring.verdicts['brief-fidelity']).toBeNull()
      expect(run.promptSha256).toBe(
        FIXTURES.briefs.briefs.find((brief) => brief.id === run.briefId).promptSha256,
      )
    }
    expect(SAMPLE_REPORT.helperIdentity.consistent).toBe(true)
    expect(SAMPLE_REPORT.helperIdentity.identities).toEqual([
      {
        buildId: '6241ac59dd071ebf',
        profile: 'release',
        catalogFingerprint: 'e63dab7ead2f6a5b',
        schemaFingerprint: '66b4e03533a5c658',
        verified: true,
      },
    ])
    expect(SAMPLE_REPORT.summary).toMatchObject({
      calls: 26,
      invalidCalls: 3,
      retries: 3,
      completedRuns: 5,
      totalRuns: 5,
      allCompleted: true,
    })
    expect(SAMPLE_REPORT.summary.tokens.status).toBe('unavailable')
    expect(SAMPLE_REPORT.summary.spatialDefects).toEqual({
      status: 'measured',
      count: 1,
      runsUnavailable: 0,
    })
  })

  it('sample report contains no prompts, payloads, personal paths, binaries or screenshots', () => {
    const text = JSON.stringify(SAMPLE_REPORT)
    expect(text).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(text).not.toContain('Using the lowpoly modler MCP')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('base64')
    expect(text).not.toContain('.png')
    expect(text).not.toContain('lowpoly-modler.app')
    for (const run of SAMPLE_REPORT.runs) {
      for (const event of run.events) {
        expect(Object.keys(event).sort()).not.toContain('payload')
        expect(Object.keys(event).sort()).not.toContain('path')
      }
      expect(run.events.some((event) => event.tool === 'snapshot_project' || event.tool === 'export_scene')).toBe(true)
    }
  })

  it('published sample report matches a fresh build of the fixture', () => {
    const built = buildBenchmarkReport(FIXTURE_RUN, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatBenchmarkReport(SAMPLE_REPORT)).toBe(formatBenchmarkReport(built))
  })

  it('rejects a fixture that is not marked synthetic and a model run marked synthetic', () => {
    const badFixture = structuredClone(FIXTURE_RUN)
    badFixture.synthetic = false
    expect(() =>
      buildBenchmarkReport(badFixture, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('fixture run must be marked synthetic')

    const badModel = modelRunFixture({})
    badModel.synthetic = true
    expect(() =>
      buildBenchmarkReport(badModel, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('model run cannot be synthetic')
  })

  it('rejects unknown briefs, mismatched prompt hashes and malformed helpers', () => {
    const unknown = structuredClone(FIXTURE_RUN)
    unknown.runs[0].briefId = 'spaceship'
    expect(() =>
      buildBenchmarkReport(unknown, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('unknown brief id')

    const wrongHash = structuredClone(FIXTURE_RUN)
    wrongHash.runs[0].promptSha256 = '0'.repeat(64)
    expect(() =>
      buildBenchmarkReport(wrongHash, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('prompt hash mismatch')

    const badHelper = structuredClone(FIXTURE_RUN)
    badHelper.environment.helper.buildId = 'not-a-build'
    expect(() =>
      buildBenchmarkReport(badHelper, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('invalid helper fingerprint')

    const badTool = structuredClone(FIXTURE_RUN)
    badTool.environment.helper.tools.push('/Users/example/secret')
    expect(() =>
      buildBenchmarkReport(badTool, {
        briefsDoc: FIXTURES.briefs,
        scoringSheet: FIXTURES.scoring,
      }),
    ).toThrowError('invalid helper tools')
  })
})

describe('consistent visual scoring', () => {
  it('scores all criteria only when every required review has evidence', () => {
    const review = scoreVisualReview(FIXTURES.scoring, {
      verdicts: {
        'brief-fidelity': 'pass',
        'silhouette-readability': 'partial',
        'composition-placement': 'fail',
        'surface-paint': 'pass',
        'structural-integrity': 'pass',
      },
      evidence: fullEvidence(),
    })
    expect(review.status).toBe('scored')
    expect(review.unrecordedCriteria).toEqual([])
    expect(review.missingEvidence).toEqual([])
    expect(review.counts).toEqual({ pass: 3, partial: 1, fail: 1 })
    expect(review.score).toBe((1 + 0.5 + 0 + 1 + 1) / 5)
    expect(review.evidence.front).toEqual({ sha256: HEX_A, width: 512, height: 512 })
  })

  it('leaves criteria unrecorded when evidence is missing instead of trusting the verdict', () => {
    const evidence = fullEvidence()
    delete evidence['side-or-top']
    const review = scoreVisualReview(FIXTURES.scoring, {
      verdicts: {
        'brief-fidelity': 'pass',
        'silhouette-readability': 'pass',
        'composition-placement': 'pass',
        'surface-paint': 'pass',
        'structural-integrity': 'pass',
      },
      evidence,
    })
    expect(review.status).toBe('partial')
    expect(review.verdicts['brief-fidelity']).toBe('pass')
    expect(review.verdicts['silhouette-readability']).toBeNull()
    expect(review.verdicts['composition-placement']).toBeNull()
    expect(review.verdicts['structural-integrity']).toBeNull()
    expect(review.unrecordedCriteria).toEqual([
      'silhouette-readability',
      'composition-placement',
      'structural-integrity',
    ])
    expect(review.missingEvidence.map((entry) => entry.reviewId)).toEqual(
      expect.arrayContaining(['side-or-top']),
    )
    expect(review.score).toBe(1)
  })

  it('reports unrecorded scoring for missing reviews and rejects invalid input', () => {
    const unrecorded = scoreVisualReview(FIXTURES.scoring, { status: 'unrecorded' })
    expect(unrecorded.status).toBe('unrecorded')
    expect(unrecorded.score).toBeNull()
    expect(Object.values(unrecorded.verdicts).every((value) => value === null)).toBe(true)

    expect(() =>
      scoreVisualReview(FIXTURES.scoring, { verdicts: { unknown: 'pass' } }),
    ).toThrowError('unknown criterion id')
    expect(() =>
      scoreVisualReview(FIXTURES.scoring, {
        verdicts: { 'brief-fidelity': 'great' },
      }),
    ).toThrowError('invalid visual verdict')
    expect(() =>
      scoreVisualReview(FIXTURES.scoring, {
        evidence: { front: { sha256: HEX_A, path: '/Users/example/front.png' } },
      }),
    ).toThrowError('unknown evidence field')
    expect(() =>
      scoreVisualReview(FIXTURES.scoring, {
        evidence: { rear: { sha256: HEX_A } },
      }),
    ).toThrowError('unknown evidence review')
  })
})

describe('spatial defects and check results', () => {
  it('summarizes measured defects by kind and marks absent telemetry unavailable', () => {
    expect(SAMPLE_REPORT.runs.find((run) => run.briefId === 'diorama').metrics.spatialDefects).toEqual({
      status: 'measured',
      count: 1,
      byKind: { floating: 1 },
      items: [
        {
          kind: 'floating',
          partIds: ['diorama-rock-2'],
          severity: 'high',
          source: 'fixture',
        },
      ],
      reason: null,
    })
    expect(summarizeSpatialDefects(undefined, FIXTURES.scoring)).toMatchObject({
      status: 'unavailable',
      count: null,
      items: [],
      reason: 'not-recorded',
    })
    expect(
      summarizeSpatialDefects({ status: 'unavailable', reason: 'measure-not-run' }, FIXTURES.scoring),
    ).toMatchObject({ status: 'unavailable', count: null, reason: 'measure-not-run' })
    expect(() =>
      summarizeSpatialDefects([{ kind: 'exploded' }], FIXTURES.scoring),
    ).toThrowError('unknown spatial defect kind')
    expect(() =>
      summarizeSpatialDefects(
        [{ kind: 'floating', partIds: ['/Users/example/secret'] }],
        FIXTURES.scoring,
      ),
    ).toThrowError('invalid defect part id')
    expect(() =>
      summarizeSpatialDefects([{ kind: 'floating', payload: 'SECRET' }], FIXTURES.scoring),
    ).toThrowError('unknown spatial defect field')
  })

  it('records per-brief checks and leaves missing check results unmeasured', () => {
    const checks = scoreChecks(FIXTURES.scoring, 'vehicle', {
      'four-wheels': 'pass',
      'cabin-windows': 'pass',
      'cargo-bed': 'partial',
      'ground-contact': 'pass',
      'body-symmetry': 'pass',
      'hood-bumpers': 'pass',
    })
    expect(checks.status).toBe('measured')
    expect(checks.counts).toEqual({
      pass: 5,
      partial: 1,
      fail: 0,
      unavailable: 0,
      notMeasured: 0,
    })

    const partial = scoreChecks(FIXTURES.scoring, 'vehicle', { 'four-wheels': 'pass' })
    expect(partial.status).toBe('partial')
    expect(partial.counts.notMeasured).toBe(5)

    const missing = scoreChecks(FIXTURES.scoring, 'vehicle', undefined)
    expect(missing.status).toBe('unavailable')
    expect(missing.counts.notMeasured).toBe(6)
    expect(() => scoreChecks(FIXTURES.scoring, 'vehicle', { invented: 'pass' })).toThrowError(
      'unknown check id',
    )
  })
})

describe('model runs and missing telemetry', () => {
  it('records model and host versions, measured tokens, scoring and completion', () => {
    const report = buildBenchmarkReport(modelRunFixture(), {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })
    expect(report.reportKind).toBe('model-run')
    expect(report.synthetic).toBe(false)
    const [run] = report.runs
    expect(run.runKind).toBe('model-run')
    expect(run.model).toEqual({
      id: 'comparison-model',
      version: '2026-12-01',
      versionStatus: 'recorded',
      provider: 'test-provider',
    })
    expect(run.host).toMatchObject({ name: 'opencode', version: '2.3.2', versionStatus: 'recorded' })
    expect(run.metrics.tokens).toEqual({
      status: 'measured',
      inputTokens: 1200,
      outputTokens: 340,
      reasoningTokens: 90,
      totalTokens: 1630,
      reason: null,
    })
    expect(report.summary.tokens).toMatchObject({
      status: 'measured',
      inputTokens: 1200,
      outputTokens: 340,
      totalTokens: 1630,
    })
    expect(run.metrics.visualScoring.status).toBe('scored')
    expect(run.metrics.checks.counts.partial).toBe(1)
    expect(run.metrics.completion.completed).toBe(true)
  })

  it('records unavailable versions, vision, tokens, budget, state and geometry explicitly', () => {
    const report = buildBenchmarkReport(
      modelRunFixture({
        model: { id: 'comparison-model' },
        host: { name: 'opencode' },
        vision: undefined,
        budget: undefined,
        initialState: undefined,
        tokens: undefined,
        spatialDefects: undefined,
        checkResults: undefined,
        visualReview: undefined,
      }),
      { briefsDoc: FIXTURES.briefs, scoringSheet: FIXTURES.scoring },
    )
    const [run] = report.runs
    expect(run.model).toEqual({
      id: 'comparison-model',
      version: null,
      versionStatus: 'unavailable',
    })
    expect(run.host).toEqual({ name: 'opencode', version: null, versionStatus: 'unavailable' })
    expect(run.vision).toEqual({
      available: null,
      status: 'unavailable',
      reason: 'not-recorded',
    })
    expect(run.budget).toEqual({
      status: 'unavailable',
      maxCalls: null,
      maxWallMs: null,
      maxTokens: null,
      maxRequestBytes: null,
      note: null,
    })
    expect(run.initialState).toMatchObject({
      status: 'unavailable',
      projectMode: null,
      revision: null,
    })
    expect(run.metrics.tokens).toMatchObject({
      status: 'unavailable',
      inputTokens: null,
      totalTokens: null,
      reason: 'not-recorded',
    })
    expect(run.metrics.spatialDefects).toMatchObject({
      status: 'unavailable',
      count: null,
      reason: 'not-recorded',
    })
    expect(run.metrics.checks.status).toBe('unavailable')
    expect(run.metrics.visualScoring.status).toBe('unrecorded')
    expect(report.summary.tokens.status).toBe('unavailable')
    expect(report.summary.spatialDefects.status).toBe('unavailable')
    expect(report.summary.spatialDefects.count).toBeNull()
  })

  it('never aggregates partial token telemetry into a complete total', () => {
    const input = modelRunFixture({ tokens: { inputTokens: 10, outputTokens: 5 } })
    input.runs.push({
      ...structuredClone(input.runs[0]),
      briefId: 'lighthouse',
      checkResults: undefined,
      tokens: { status: 'unavailable', reason: 'provider-omitted-usage' },
    })
    input.runs[0].visualReview = { status: 'unrecorded' }
    input.runs[1].visualReview = { status: 'unrecorded' }
    const report = buildBenchmarkReport(input, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })
    expect(report.summary.tokens).toMatchObject({
      status: 'unavailable',
      totalTokens: null,
      reason: 'runs-unavailable=1',
    })
    expect(report.runs[0].metrics.tokens.totalTokens).toBeNull()
  })

  it('reports unavailable bytes and time when events omit them', () => {
    const report = buildBenchmarkReport(
      modelRunFixture({
        events: [{ tool: 'inspect_scene', revision: 0 }],
        visualReview: { status: 'unrecorded' },
      }),
      { briefsDoc: FIXTURES.briefs, scoringSheet: FIXTURES.scoring },
    )
    const [run] = report.runs
    expect(run.metrics.calls).toBe(1)
    expect(run.metrics.completion).toEqual({ completed: false, deliveryMs: null })
    expect(run.metrics.bytes).toEqual({
      status: 'unavailable',
      requestBytes: null,
      responseBytes: null,
    })
    expect(run.metrics.time).toEqual({
      firstRenderMs: null,
      deliveryMs: null,
      durationMs: null,
    })
    expect(report.summary.bytes.status).toBe('unavailable')
    expect(report.summary.time.status).toBe('unavailable')
  })

  it('flags inconsistent helpers across runs', () => {
    const input = modelRunFixture()
    const second = structuredClone(input.runs[0])
    second.briefId = 'lighthouse'
    second.checkResults = undefined
    second.helper = { ...structuredClone(FIXTURE_RUN.environment.helper), buildId: '1111111111111111' }
    second.visualReview = { status: 'unrecorded' }
    input.runs[0].visualReview = { status: 'unrecorded' }
    input.runs.push(second)
    const report = buildBenchmarkReport(input, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })
    expect(report.helperIdentity.consistent).toBe(false)
    expect(report.helperIdentity.identities).toHaveLength(2)
  })
})

describe('versioned baseline and reruns', () => {
  it('publishes a valid v1 baseline with verified full helper identity', () => {
    const verified = verifyBaselineDocument(BASELINE)
    expect(verified.baselineVersion).toBe(1)
    expect(verified.verifiedFullHelper).toMatchObject({
      profile: 'release',
      buildId: '6241ac59dd071ebf',
      catalogFingerprint: 'e63dab7ead2f6a5b',
      schemaFingerprint: '66b4e03533a5c658',
      commandCount: 121,
      identityStatus: 'match',
      schemaStatus: 'match',
      verified: true,
    })
    expect(verified.verifiedFullHelper.tools).toHaveLength(13)
    expect(verified.fixtureBaseline.synthetic).toBe(true)
    expect(verified.fixtureBaseline.kind).toBe('deterministic-fixture')
    expect(verified.fixtureBaseline.summary).toMatchObject({
      calls: 26,
      invalidCalls: 3,
      retries: 3,
      completedRuns: 5,
      totalRuns: 5,
      tokensStatus: 'unavailable',
    })
    expect(verified.fixtureBaseline.briefs.chair).toMatchObject({
      calls: 6,
      invalidCalls: 1,
      retries: 1,
      completed: true,
      visualStatus: 'unrecorded',
    })
  })

  it('records Terra and stronger comparison model access as unavailable, never fabricated', () => {
    for (const role of ['terra', 'stronger-comparison']) {
      const entry = BASELINE.modelBaselines[role]
      expect(entry.role).toBe(role)
      expect(entry.kind).toBe('model-run')
      expect(entry.synthetic).toBe(false)
      expect(entry.status).toBe('unavailable')
      expect(entry.summary).toBeNull()
      expect(entry.model).toMatchObject({
        id: null,
        version: null,
        versionStatus: 'unavailable',
      })
      expect(entry.unavailable).toMatchObject({
        code: 'model-access-unavailable',
        attemptedRealCalls: 0,
        claimedResult: null,
      })
      expect(entry.unavailable.reason.length).toBeGreaterThan(20)
      expect(entry.helper).toEqual({
        buildId: '6241ac59dd071ebf',
        profile: 'release',
        catalogFingerprint: 'e63dab7ead2f6a5b',
        schemaFingerprint: '66b4e03533a5c658',
        verified: true,
      })
    }
    expect(JSON.stringify(BASELINE)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('pins fixture reruns to the baseline and reports drift without claiming a model comparison', () => {
    const match = compareReportToBaseline(SAMPLE_REPORT, BASELINE)
    expect(match).toMatchObject({
      status: 'match',
      matches: true,
      mismatches: [],
      comparedAgainst: 'fixtureBaseline',
    })

    const drifted = structuredClone(SAMPLE_REPORT)
    drifted.runs[0].metrics.calls = 99
    drifted.summary.calls = 119
    const drift = compareReportToBaseline(drifted, BASELINE)
    expect(drift.status).toBe('fixture-drift')
    expect(drift.matches).toBe(false)
    expect(drift.mismatches).toEqual(
      expect.arrayContaining(['calls', 'briefs.chair.calls']),
    )

    const changedHelper = structuredClone(SAMPLE_REPORT)
    changedHelper.runs[0].helper.buildId = '1111111111111111'
    changedHelper.helperIdentity.identities[0].buildId = '1111111111111111'
    const helperDrift = compareReportToBaseline(changedHelper, BASELINE)
    expect(helperDrift.status).toBe('helper-mismatch')
    expect(helperDrift.matches).toBe(false)
  })

  it('reports unavailable model baselines explicitly and compares an available model baseline', () => {
    const report = buildBenchmarkReport(
      modelRunFixture({ visualReview: { status: 'unrecorded' } }),
      { briefsDoc: FIXTURES.briefs, scoringSheet: FIXTURES.scoring },
    )
    const unavailable = compareReportToBaseline(report, BASELINE)
    expect(unavailable).toMatchObject({
      status: 'baseline-unavailable',
      matches: null,
      mismatches: [],
      comparedAgainst: null,
    })
    expect(unavailable.note).toContain('No captured actual model-run baseline')

    const futureBaseline = structuredClone(BASELINE)
    const summary = summaryForBaseline(report)
    futureBaseline.modelBaselines['stronger-comparison'] = {
      role: 'stronger-comparison',
      requestedModel: 'comparison-model',
      kind: 'model-run',
      status: 'available',
      synthetic: false,
      model: { id: 'comparison-model', version: '2026-12-01' },
      summary,
    }
    expect(verifyBaselineDocument(futureBaseline).baselineVersion).toBe(1)
    const compared = compareReportToBaseline(report, futureBaseline)
    expect(compared).toMatchObject({
      status: 'match',
      matches: true,
      comparedAgainst: 'stronger-comparison',
    })
  })

  it('rejects invalid baseline versions and unverified helpers', () => {
    const wrongVersion = structuredClone(BASELINE)
    wrongVersion.baselineVersion = 2
    expect(() => verifyBaselineDocument(wrongVersion)).toThrowError(
      'unsupported baseline version',
    )

    const unverified = structuredClone(BASELINE)
    unverified.verifiedFullHelper.verified = false
    expect(() => verifyBaselineDocument(unverified)).toThrowError(
      'baseline helper must be verified',
    )

    const fixtureClaim = structuredClone(BASELINE)
    fixtureClaim.fixtureBaseline.synthetic = false
    expect(() => verifyBaselineDocument(fixtureClaim)).toThrowError(
      'fixture baseline must be deterministic and synthetic',
    )
  })
})

describe('five-prompt benchmark CLI', () => {
  it('renders the deterministic example report and exits 0', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--example'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('report-kind: deterministic-fixture')
    expect(result.stdout).toContain('briefs: 5')
    expect(result.stdout).toContain('completed-runs: 5/5')
    expect(result.stdout).toContain('invalid-calls: 3')
    expect(result.stdout).toContain('retries: 3')
    expect(result.stdout).toContain('tokens: unavailable')
    expect(result.stdout).toContain('brief mechanical-assembly:')
    expect(result.stdout).toContain('helper-build-id: 6241ac59dd071ebf')
    expect(result.stdout).toContain('helper-verified: true')
    expect(result.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(result.stderr).toBe('')
  })

  it('exits 0 in baseline-check mode and exposes baseline comparison arguments', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('fixture-baseline: match')
    expect(result.stdout).toContain('matches: true')
    expect(result.stdout).toContain('baseline-version: 1')
    expect(result.stderr).toBe('')
    expect(parseArgs(['--check-fixtures', '--baseline', DEFAULT_BASELINE_PATH])).toMatchObject({
      checkFixtures: true,
      baseline: DEFAULT_BASELINE_PATH,
    })
  })

  it('prints baseline comparison status in deterministic example mode', () => {
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--example', '--baseline', DEFAULT_BASELINE_PATH],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('baseline-status: match')
    expect(result.stdout).toContain('baseline-matches: true')
    expect(result.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(result.stderr).toBe('')
  })

  it('rejects missing files and unknown arguments without echoing secrets', async () => {
    const missing = fileURLToPath(new URL('./does-not-exist-run.json', import.meta.url))
    const missingResult = spawnSync(process.execPath, [SCRIPT, '--run', missing], {
      encoding: 'utf8',
    })
    expect(missingResult.status).toBe(1)
    expect(missingResult.stderr).toBe('error: could not read run file\n')
    expect(missingResult.stderr).not.toContain(missing)
    expect(missingResult.stderr).not.toContain('/Users/')

    const secretArg = '--secret-token-xyz'
    const unknownResult = spawnSync(process.execPath, [SCRIPT, '--example', secretArg], {
      encoding: 'utf8',
    })
    expect(unknownResult.status).toBe(1)
    expect(unknownResult.stderr).toBe('error: unknown argument\n')
    expect(unknownResult.stderr).not.toContain('secret-token-xyz')
    expect(unknownResult.stdout).not.toContain('secret-token-xyz')

    const buffer = { out: '' }
    const io = { stdout: { write: (chunk) => (buffer.out += chunk) } }
    expect(await runMain(['--help'], io)).toBe(0)
    expect(buffer.out).toContain('--check-fixtures')
    expect(readJson('./five-prompt-sample-report.json')).toEqual(SAMPLE_REPORT)
    expect(DEFAULT_SAMPLE_REPORT_PATH.endsWith('five-prompt-sample-report.json')).toBe(true)
  })
})
