import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_FORMAT_COMPARISON_SAMPLE_REPORT_PATH,
  DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_INPUT_PATH,
  DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_REPORT_PATH,
  buildFormatComparisonReport,
  formatFormatComparisonReport,
  parseArgs,
  runMain,
} from './format-comparison.mjs'

const SCRIPT = fileURLToPath(new URL('./format-comparison.mjs', import.meta.url))
const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))

const FIXTURE = readJson('./format-comparison-fixture.json')
const SAMPLE_REPORT = readJson('./format-comparison-sample-report.json')
const UNAVAILABLE_INPUT = readJson('./format-comparison-unavailable.json')
const UNAVAILABLE_REPORT = readJson('./format-comparison-unavailable-report.json')

function freshFixture() {
  return structuredClone(FIXTURE)
}

function singlePairFixture(pairIndex = 0) {
  const input = freshFixture()
  input.pairs = [input.pairs[pairIndex]]
  return input
}

function build(input = freshFixture()) {
  return buildFormatComparisonReport(input)
}

function findPair(report, pairId) {
  return report.pairs.find((pair) => pair.pairId === pairId)
}

function pairInput(input, pairId) {
  return input.pairs.find((pair) => pair.pairId === pairId)
}

function armInput(input, pairId, format) {
  return pairInput(input, pairId).arms.find((arm) => arm.format === format)
}

function mutateArm(input, pairId, format, mutate) {
  mutate(armInput(input, pairId, format).document)
  return input
}

function changeToon(input, pairId, mutate) {
  return mutateArm(input, pairId, 'toon', mutate)
}

describe('simulated format comparison fixture and sample report', () => {
  it('matches a fresh build and explicitly labels synthetic/simulated data with no winner', () => {
    const built = build()
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatFormatComparisonReport(SAMPLE_REPORT)).toBe(
      formatFormatComparisonReport(built),
    )
    expect(SAMPLE_REPORT.kind).toBe('format-comparison-benchmark-report')
    expect(SAMPLE_REPORT.reportKind).toBe('simulated-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.simulated).toBe(true)
    expect(SAMPLE_REPORT.evidenceStatus).toBe('simulated-fixture')
    expect(SAMPLE_REPORT.fixedProfile).toBe('compact')
    expect(SAMPLE_REPORT.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(SAMPLE_REPORT.claimedWinner).toBeNull()
    expect(SAMPLE_REPORT.winnerClaim).toMatchObject({
      winner: null,
      status: 'none-simulated-fixture',
    })
    expect(SAMPLE_REPORT.summary.claimedWinner).toBeNull()
    expect(SAMPLE_REPORT.comparisonScope).toMatchObject({
      dimension: 'result-view',
      arms: ['json', 'toon'],
    })
    expect(SAMPLE_REPORT.summary.pairsTotal).toBe(4)
    expect(SAMPLE_REPORT.summary.pairsComparable).toBe(4)
    expect(SAMPLE_REPORT.summary.pairsRejected).toBe(3)
    expect(SAMPLE_REPORT.summary.fidelityFailurePairs).toBe(1)
    expect(SAMPLE_REPORT.missingData).toContain('real-model-runs:not-captured')
    const text = JSON.stringify(SAMPLE_REPORT)
    expect(text).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(text).not.toContain('SECRET')
  })

  it('scores the matched pair with fixed identity, actual exposure, history copies and separated counters', () => {
    const pair = findPair(SAMPLE_REPORT, 'terra-chair-r1')
    expect(pair.status).toBe('comparable')
    expect(pair.comparable).toBe(true)
    expect(pair.evaluation).toMatchObject({
      eligibility: { status: 'eligible', reasons: [] },
      directionalPreference: 'toon',
      winner: null,
      claimStatus: 'simulated-no-claim',
    })
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'observed',
      json: 5000,
      toon: 3200,
      delta: -1800,
      outcome: 'improvement',
    })
    expect(pair.deltas.outputTokens).toMatchObject({
      status: 'observed',
      json: 400,
      toon: 380,
      delta: -20,
      outcome: 'improvement',
    })
    expect(pair.deltas.success).toMatchObject({
      json: 1,
      toon: 1,
      delta: 0,
      outcome: 'unchanged',
    })
    expect(pair.deltas.matchedViews).toMatchObject({
      status: 'observed',
      json: 3,
      toon: 3,
      delta: 0,
    })
    expect(pair.matchedViews).toMatchObject({
      status: 'complete',
      matched: 3,
      required: 3,
    })
    expect(pair.matchedViews.views.front.status).toBe('matched')
    expect(pair.matchedViews.views.front.dimensionsMatch).toBe(true)
    expect(pair.matchedViews.views.front.hashesMatch).toBe(false)
    expect(pair.deltas.costPerSuccess).toMatchObject({
      status: 'observed',
      toon: 0.011,
      outcome: 'improvement',
    })
    expect(pair.deltas.costPerSuccess.json).toBeCloseTo(0.018, 12)
    expect(pair.deltas.blindedScore).toMatchObject({
      status: 'observed',
      json: 0.82,
      toon: 0.82,
    })
    for (const format of ['json', 'toon']) {
      const run = pair[format].run
      expect(run.profile).toBe('compact')
      expect(run.helper.catalogProfile).toBe('compact')
      expect(run.scenario.id).toBe('terra-chair-r1-scenario')
      expect(run.exposure).toMatchObject({
        requestedFormat: format,
        observedFormat: format,
        status: 'observed',
        provenance: 'local-model-sink',
        historyCopies: {
          status: 'observed',
          firstContinuation: 1,
          subsequentTurn: 2,
          compaction: 0,
          total: 3,
        },
      })
      expect(run.task.success).toBe(true)
      expect(run.task.wrongIds).toEqual([])
      expect(run.task.protectedState).toEqual({ status: 'preserved', violations: [] })
      expect(run.quality).toMatchObject({ blinded: true, status: 'observed', score: 0.82 })
      expect(run.eventSummary.calls).toBe(3)
      expect(run.eventSummary.failures).toBe(0)
    }
  })

  it('keeps provider input, output and cache counters separate without double counting explicit totals', () => {
    const pair = findPair(SAMPLE_REPORT, 'terra-chair-r1')
    const toonUsage = pair.toon.run.usage
    expect(toonUsage.tokens).toMatchObject({
      status: 'observed',
      inputTokens: 3200,
      outputTokens: 380,
      cacheReadTokens: 150,
      cacheWriteTokens: 30,
      reasoningTokens: 60,
      totalTokens: 3820,
    })
    expect(toonUsage.counterOverlap).toMatchObject({
      detected: true,
      fields: [
        'total',
        'input',
        'output',
        'cacheRead',
        'cacheWrite',
        'reasoning',
      ],
      policy: 'explicit-total-kept-separate-never-summed-with-components',
    })
    // Explicit total is not added to or recomputed from component counters.
    expect(toonUsage.tokens.totalTokens).not.toBe(
      3820 + 3200 + 380 + 150 + 30 + 60,
    )
    expect(pair.json.run.usage.tokens).toMatchObject({
      status: 'observed',
      inputTokens: 5000,
      outputTokens: 400,
      cacheReadTokens: 150,
      cacheWriteTokens: 30,
      reasoningTokens: 70,
      totalTokens: 5650,
    })
    expect(pair.toon.run.usage.steps).toMatchObject({
      total: 2,
      complete: 2,
      incomplete: 0,
    })
  })

  it('rejects an apparent token win containing an incorrect edit', () => {
    const pair = findPair(SAMPLE_REPORT, 'terra-mechanical-assembly-r1')
    expect(pair.status).toBe('comparable')
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'observed',
      delta: -2200,
      outcome: 'improvement',
    })
    expect(pair.deltas.wrongIds).toMatchObject({
      status: 'observed',
      json: 0,
      toon: 1,
      outcome: 'regression',
    })
    expect(pair.deltas.protectedViolations).toMatchObject({
      status: 'observed',
      json: 0,
      toon: 1,
      outcome: 'regression',
    })
    expect(pair.toon.run.task.wrongIds).toEqual(['part-rivet-17'])
    expect(pair.toon.run.task.protectedState).toEqual({
      status: 'violated',
      violations: ['normal-map-07'],
    })
    expect(pair.evaluation.eligibility.status).toBe('rejected')
    expect(pair.evaluation.eligibility.reasons).toEqual(
      expect.arrayContaining([
        'wrong-ids',
        'incorrect-edit',
        'fidelity-failure',
        'protected-state-violation',
        'blinded-score-regression',
      ]),
    )
    expect(pair.evaluation.directionalPreference).toBeNull()
    expect(pair.evaluation.winner).toBeNull()
    expect(pair.evaluation.claimStatus).toBe('invalid-pair-no-winner')
    expect(SAMPLE_REPORT.claimedWinner).toBeNull()
  })

  it('displays missing token data as unknown and preserves null instead of zero', () => {
    const pair = findPair(SAMPLE_REPORT, 'terra-lighthouse-r1')
    expect(pair.toon.run.usage.status).toBe('unavailable')
    expect(pair.toon.run.usage.tokens).toMatchObject({
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: null,
    })
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'unavailable',
      json: 5000,
      toon: null,
      delta: null,
      outcome: null,
      jsonStatus: 'observed',
      toonStatus: 'unavailable',
    })
    expect(pair.evaluation.eligibility.status).toBe('rejected')
    expect(pair.evaluation.eligibility.reasons).toEqual(
      expect.arrayContaining(['input-tokens-unavailable', 'toon-usage-unavailable']),
    )
    const text = formatFormatComparisonReport(SAMPLE_REPORT)
    expect(text).toContain(
      'input-tokens: json=5000 toon=unknown delta=unknown status=unavailable',
    )
    expect(text).toContain('claimed-winner: none')
  })

  it('distinguishes observed, estimated, partial and unavailable metrics in the simulated report', () => {
    const pair = findPair(SAMPLE_REPORT, 'terra-vehicle-r1')
    expect(pair.json.run.usage.tokens.status).toBe('estimated')
    expect(pair.toon.run.usage.tokens.status).toBe('partial')
    expect(pair.toon.run.usage.tokens.inputTokens).toBeNull()
    expect(pair.toon.run.usage.steps).toMatchObject({
      total: 2,
      complete: 1,
      incomplete: 1,
    })
    expect(pair.toon.run.usage.tokens.status).toBe('partial')
    expect(pair.evaluation.eligibility.status).toBe('rejected')
    expect(pair.evaluation.eligibility.reasons).toEqual(
      expect.arrayContaining([
        'input-tokens-estimated',
        'input-tokens-partial',
        'json-usage-estimated',
        'toon-usage-partial',
      ]),
    )
    expect(pair.evaluation.winner).toBeNull()
    const statuses = new Set()
    for (const reportPair of SAMPLE_REPORT.pairs) {
      if (!reportPair.deltas) continue
      for (const metric of Object.values(reportPair.deltas)) {
        statuses.add(metric.status)
      }
      for (const format of ['json', 'toon']) {
        if (reportPair[format]?.run) {
          statuses.add(reportPair[format].run.exposure.status)
          statuses.add(reportPair[format].run.usage.tokens.status)
        }
      }
    }
    for (const status of ['observed', 'estimated', 'partial', 'unavailable']) {
      expect(statuses.has(status)).toBe(true)
    }
  })
})

describe('telemetry edge cases', () => {
  it('preserves zero token counts and keeps genuinely missing fields null', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.providerUsage = {
        provenance: 'provider-step-finish',
        status: 'observed',
        steps: [
          {
            stepId: 'step-1',
            finish: 'complete',
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
              total: 0,
            },
            costUsd: 0,
            durationMs: 0,
          },
        ],
      }
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.toon.run.usage.tokens).toMatchObject({
      status: 'observed',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    })
    expect(pair.toon.run.usage.cost).toMatchObject({ status: 'observed', usd: 0 })
    expect(pair.toon.run.usage.duration).toMatchObject({ status: 'observed', ms: 0 })
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'observed',
      json: 5000,
      toon: 0,
      delta: -5000,
      outcome: 'improvement',
    })

    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.providerUsage = {
        provenance: 'provider-step-finish',
        status: 'observed',
        steps: [
          {
            stepId: 'step-1',
            finish: 'complete',
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0 },
              total: 0,
            },
            costUsd: 0,
            durationMs: 0,
          },
        ],
      }
    })
    const partialReport = build(input)
    const partialPair = findPair(partialReport, 'terra-chair-r1')
    expect(partialPair.toon.run.usage.tokens).toMatchObject({
      status: 'partial',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      reasoningTokens: 0,
      totalTokens: 0,
    })
    expect(partialPair.toon.run.usage.steps).toMatchObject({
      total: 1,
      complete: 1,
      incomplete: 0,
      missingTokenFields: ['cacheWriteTokens'],
    })
    expect(partialPair.evaluation.eligibility.status).toBe('rejected')
    expect(partialPair.evaluation.eligibility.reasons).toContain(
      'input-tokens-partial',
    )
  })

  it('handles incomplete step_finish data as partial without inferring missing values', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.providerUsage = {
        provenance: 'provider-step-finish',
        status: 'observed',
        steps: [
          {
            stepId: 'step-1',
            finish: 'complete',
            tokens: {
              input: 100,
              output: 20,
              reasoning: 5,
              cache: { read: 10, write: 2 },
              total: 127,
            },
            costUsd: 0.001,
            durationMs: 100,
          },
          {
            stepId: 'step-2',
            finish: 'incomplete',
            tokens: { input: 100 },
          },
        ],
      }
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.toon.run.usage.tokens).toMatchObject({
      status: 'partial',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: null,
    })
    expect(pair.toon.run.usage.cost).toMatchObject({ status: 'partial', usd: null })
    expect(pair.toon.run.usage.duration).toMatchObject({ status: 'partial', ms: null })
    expect(pair.toon.run.usage.steps).toMatchObject({
      total: 2,
      complete: 1,
      incomplete: 1,
    })
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'partial',
      json: 5000,
      toon: null,
      delta: null,
      outcome: null,
    })
    expect(pair.evaluation.eligibility.status).toBe('rejected')
    expect(pair.evaluation.eligibility.reasons).toEqual(
      expect.arrayContaining(['input-tokens-partial', 'toon-usage-partial']),
    )
    expect(pair.evaluation.winner).toBeNull()
  })

  it('rejects duplicate step_finish events instead of double counting them', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      const step = structuredClone(doc.providerUsage.steps[0])
      doc.providerUsage.steps.push(step)
    })
    expect(() => build(input)).toThrow('duplicate usage step')
  })

  it('tracks task errors, retries and timing from sanitized events and outcome', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.events = [
        {
          seq: 0,
          tool: 'inspect_scene',
          baseRevision: 0,
          revision: 0,
          requestBytes: 100,
          responseBytes: 200,
          elapsedMs: 10,
          offsetMs: 5,
          errorCode: 'access-denied',
          phase: 'agent',
        },
        {
          seq: 1,
          tool: 'apply_edits',
          baseRevision: 0,
          revision: 0,
          requestBytes: 100,
          responseBytes: 120,
          elapsedMs: 15,
          offsetMs: 50,
          retryOf: 0,
          phase: 'agent',
        },
      ]
      doc.task.errorCode = 'edit-retry'
      doc.task.elapsedMs = 3000
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.toon.run.task.errorCode).toBe('edit-retry')
    expect(pair.toon.run.eventSummary).toMatchObject({
      calls: 2,
      failures: 1,
      retries: 1,
      successfulRetries: 1,
      retryFailures: 0,
      durationMs: 50,
    })
    expect(pair.deltas.taskFailures).toMatchObject({
      status: 'observed',
      json: 0,
      toon: 1,
      outcome: 'regression',
    })
    expect(pair.deltas.retries).toMatchObject({
      status: 'observed',
      json: 0,
      toon: 1,
      outcome: 'regression',
    })
    expect(pair.deltas.elapsedMs).toMatchObject({
      status: 'observed',
      json: 4200,
      toon: 3000,
      delta: -1200,
      outcome: 'improvement',
    })
    const text = formatFormatComparisonReport(report)
    expect(text).toContain('task-failures:')
    expect(text).toContain('retries:')
    expect(text).toContain('elapsed-ms:')
  })

  it('preserves estimated usage separately from observed usage', () => {
    const input = singlePairFixture(0)
    mutateArm(input, 'terra-chair-r1', 'json', (doc) => {
      doc.providerUsage = {
        provenance: 'local-replay-estimate',
        status: 'estimated',
        estimated: {
          inputTokens: 4800,
          outputTokens: 380,
          cacheReadTokens: 150,
          cacheWriteTokens: 30,
          reasoningTokens: 65,
          totalTokens: 5425,
          costUsd: 0.016,
          durationMs: 9000,
        },
      }
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.json.run.usage.tokens).toMatchObject({
      status: 'estimated',
      inputTokens: 4800,
      outputTokens: 380,
    })
    expect(pair.deltas.inputTokens).toMatchObject({
      status: 'estimated',
      json: 4800,
      toon: 3200,
      delta: -1600,
      outcome: 'improvement',
    })
    expect(pair.evaluation.eligibility.status).toBe('rejected')
    expect(pair.evaluation.eligibility.reasons).toEqual(
      expect.arrayContaining(['input-tokens-estimated', 'json-usage-estimated']),
    )
  })
})

describe('identity, budget and invalid pair rejection', () => {
  const identityCases = [
    ['model version', 'toon', (doc) => { doc.model.version = '2027-01' }, 'version-drift', 'model-version-drift'],
    ['model id', 'toon', (doc) => { doc.model.id = 'OtherModel' }, 'identity-mismatch', 'model-id-drift'],
    ['host version', 'toon', (doc) => { doc.host.version = '2.6.0' }, 'version-drift', 'host-version-drift'],
    ['host name', 'toon', (doc) => { doc.host.name = 'other-host' }, 'identity-mismatch', 'host-name-drift'],
    ['helper build', 'toon', (doc) => { doc.helper.buildId = '9999999999999999' }, 'identity-mismatch', 'helper-buildId-drift'],
    ['helper binary', 'toon', (doc) => { doc.helper.binarySha256 = 'f'.repeat(64) }, 'identity-mismatch', 'helper-binarySha256-drift'],
    ['helper server version', 'toon', (doc) => { doc.helper.serverVersion = '0.2.0' }, 'version-drift', 'helper-serverVersion-drift'],
    ['scene project', 'toon', (doc) => { doc.scene.projectSha256 = 'e'.repeat(64) }, 'input-mismatch', 'scene-projectSha256-drift'],
    ['scene revision', 'toon', (doc) => { doc.scene.startRevision = 3 }, 'input-mismatch', 'scene-startRevision-drift'],
    ['guidance hash', 'toon', (doc) => { doc.guidance.sha256 = 'd'.repeat(64) }, 'input-mismatch', 'guidance-sha256-drift'],
    ['scenario brief', 'toon', (doc) => { doc.scenario.briefId = 'other-brief' }, 'input-mismatch', 'scenario-briefId-drift'],
    ['unequal budget', 'toon', (doc) => { doc.budget.maxCalls = 9 }, 'input-mismatch', 'budget-maxCalls-drift'],
  ]
  for (const [name, format, mutate, expectedStatus, expectedCode] of identityCases) {
    it(`rejects changed ${name} without producing a winner`, () => {
      const input = singlePairFixture(0)
      mutateArm(input, 'terra-chair-r1', format, mutate)
      const report = build(input)
      const pair = findPair(report, 'terra-chair-r1')
      expect(pair.status).toBe(expectedStatus)
      expect(pair.comparable).toBe(false)
      expect(pair.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: expectedCode }),
        ]),
      )
      expect(pair.deltas).toBeNull()
      expect(pair.evaluation.eligibility.status).toBe('not-comparable')
      expect(pair.evaluation.directionalPreference).toBeNull()
      expect(pair.evaluation.winner).toBeNull()
      expect(report.claimedWinner).toBeNull()
    })
  }

  it('rejects non-compact profiles instead of treating them as format pairs', () => {
    const input = singlePairFixture(0)
    for (const format of ['json', 'toon']) {
      mutateArm(input, 'terra-chair-r1', format, (doc) => {
        doc.profile = 'full'
        doc.helper.catalogProfile = 'full'
      })
    }
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.status).toBe('identity-mismatch')
    expect(pair.mismatches.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        'json-profile-not-compact',
        'toon-profile-not-compact',
        'json-helper-catalog-profile-not-compact',
        'toon-helper-catalog-profile-not-compact',
      ]),
    )
    expect(pair.evaluation.winner).toBeNull()
  })

  it('rejects extra calls over budget without producing a winner', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      for (let index = 0; index < 6; index += 1) {
        doc.events.push({
          seq: 3 + index,
          tool: 'inspect_scene',
          baseRevision: 1,
          revision: 1,
          requestBytes: 10,
          responseBytes: 20,
          elapsedMs: 5,
          offsetMs: 200 + index,
          phase: 'agent',
        })
      }
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.status).toBe('budget-exceeded')
    expect(pair.comparable).toBe(false)
    expect(pair.budgetViolations.toon).toEqual([
      {
        code: 'extra-calls',
        field: 'events.calls',
        limit: 8,
        observed: 9,
      },
    ])
    expect(pair.missingData).toContain('toon:extra-calls')
    expect(pair.evaluation.winner).toBeNull()
    expect(report.claimedWinner).toBeNull()
  })

  it('rejects wall-time, token and request-budget overruns too', () => {
    const input = singlePairFixture(0)
    mutateArm(input, 'terra-chair-r1', 'json', (doc) => {
      doc.task.elapsedMs = 70000
      doc.budget.maxTokens = 1000
    })
    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.budget.maxTokens = 1000
      doc.events[0].requestBytes = 20000
    })
    const report = build(input)
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.status).toBe('budget-exceeded')
    expect(pair.mismatches.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        'wall-time-budget-exceeded',
        'token-budget-exceeded',
        'request-budget-exceeded',
      ]),
    )
    expect(pair.evaluation.winner).toBeNull()
  })

  it('rejects leaked event fields without echoing values or key names', () => {
    const input = singlePairFixture(0)
    changeToon(input, 'terra-chair-r1', (doc) => {
      doc.events[0].prompt = 'SECRET prompt text'
      doc.events[0].payload = 'base64 payload'
    })
    let error
    try {
      build(input)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(TypeError)
    expect(error.message).toBe('unknown event field')
    expect(error.message).not.toContain('prompt')
    expect(error.message).not.toContain('SECRET')
    expect(error.message).not.toContain('payload')

    const runLeak = singlePairFixture(0)
    changeToon(runLeak, 'terra-chair-r1', (doc) => {
      doc.note = 'leaked run field'
    })
    expect(() => build(runLeak)).toThrow('invalid run field')
  })

  it('rejects invalid pair shapes, missing arms and unavailable arms safely', () => {
    const missingToon = singlePairFixture(0)
    missingToon.pairs[0].arms = missingToon.pairs[0].arms.filter(
      (arm) => arm.format !== 'toon',
    )
    const missingReport = build(missingToon)
    const missingPair = findPair(missingReport, 'terra-chair-r1')
    expect(missingPair.status).toBe('missing-arm')
    expect(missingPair.comparable).toBe(false)
    expect(missingPair.evaluation.winner).toBeNull()
    expect(missingPair.missingData).toContain('toon-arm-missing')

    const oneUnavailable = singlePairFixture(0)
    const toonArm = armInput(oneUnavailable, 'terra-chair-r1', 'toon')
    delete toonArm.document
    toonArm.status = 'unavailable'
    toonArm.requestedModel = 'Terra'
    toonArm.unavailable = {
      code: 'model-access-unavailable',
      reason: 'No real TOON arm was available.',
      attemptedRealCalls: 0,
      claimedResult: null,
    }
    const oneUnavailablePair = findPair(build(oneUnavailable), 'terra-chair-r1')
    expect(oneUnavailablePair.status).toBe('missing-arm')
    expect(oneUnavailablePair.toon.unavailable.code).toBe('model-access-unavailable')
    expect(oneUnavailablePair.evaluation.winner).toBeNull()

    const duplicateFormat = singlePairFixture(0)
    duplicateFormat.pairs[0].arms[1].format = 'json'
    duplicateFormat.pairs[0].arms[1].document.exposure.requestedFormat = 'json'
    expect(() => build(duplicateFormat)).toThrow('duplicate pair format')

    const extraArm = singlePairFixture(0)
    extraArm.pairs[0].arms.push(structuredClone(extraArm.pairs[0].arms[0]))
    expect(() => build(extraArm)).toThrow('invalid pair arms')

    const duplicatePair = freshFixture()
    duplicatePair.pairs[1].pairId = duplicatePair.pairs[0].pairId
    expect(() => build(duplicatePair)).toThrow('duplicate pair id')

    const badFormat = singlePairFixture(0)
    badFormat.pairs[0].arms[0].format = 'table'
    expect(() => build(badFormat)).toThrow('invalid arm format')

    const unmarkedFixture = singlePairFixture(0)
    unmarkedFixture.synthetic = false
    expect(() => build(unmarkedFixture)).toThrow('fixture input must be marked synthetic')

    const fakeCalls = singlePairFixture(0)
    fakeCalls.attemptedRealCalls = 1
    expect(() => build(fakeCalls)).toThrow('synthetic fixture cannot claim real calls')
  })

  it('rejects invalid quality, success, exposure and view pairs from winning', () => {
    const unblinded = singlePairFixture(0)
    changeToon(unblinded, 'terra-chair-r1', (doc) => {
      doc.quality.blinded = false
    })
    const unblindedPair = findPair(build(unblinded), 'terra-chair-r1')
    expect(unblindedPair.evaluation.eligibility.status).toBe('rejected')
    expect(unblindedPair.evaluation.eligibility.reasons).toContain(
      'unblinded-quality',
    )
    expect(unblindedPair.evaluation.winner).toBeNull()

    const identityLeak = singlePairFixture(0)
    changeToon(identityLeak, 'terra-chair-r1', (doc) => {
      doc.quality.sawFormatIdentity = true
    })
    const leakPair = findPair(build(identityLeak), 'terra-chair-r1')
    expect(leakPair.evaluation.eligibility.reasons).toContain(
      'unblinded-quality',
    )

    const failedTask = singlePairFixture(0)
    changeToon(failedTask, 'terra-chair-r1', (doc) => {
      doc.task.success = false
      doc.task.errorCode = 'edit-failed'
    })
    const failedPair = findPair(build(failedTask), 'terra-chair-r1')
    expect(failedPair.evaluation.eligibility.reasons).toContain('task-failure')
    expect(failedPair.evaluation.winner).toBeNull()

    const partialViews = singlePairFixture(0)
    changeToon(partialViews, 'terra-chair-r1', (doc) => {
      delete doc.task.views.items.side
      doc.task.views.status = 'partial'
    })
    const partialPair = findPair(build(partialViews), 'terra-chair-r1')
    expect(partialPair.matchedViews.status).toBe('partial')
    expect(partialPair.matchedViews.matched).toBe(2)
    expect(partialPair.evaluation.eligibility.reasons).toContain(
      'matched-views-incomplete',
    )
    expect(partialPair.evaluation.winner).toBeNull()

    const viewDrift = singlePairFixture(0)
    changeToon(viewDrift, 'terra-chair-r1', (doc) => {
      doc.task.views.required = 4
      doc.task.views.items.extra = {
        width: 512,
        height: 512,
        sha256: 'a'.repeat(64),
      }
      doc.task.views.status = 'complete'
    })
    const viewDriftPair = findPair(build(viewDrift), 'terra-chair-r1')
    expect(viewDriftPair.status).toBe('input-mismatch')
    expect(viewDriftPair.mismatches.map((entry) => entry.code)).toContain(
      'views-required-drift',
    )

    const wrongJsonView = singlePairFixture(0)
    mutateArm(wrongJsonView, 'terra-chair-r1', 'json', (doc) => {
      doc.exposure.observedFormat = 'toon'
    })
    const wrongJsonPair = findPair(build(wrongJsonView), 'terra-chair-r1')
    expect(wrongJsonPair.status).toBe('identity-mismatch')
    expect(wrongJsonPair.mismatches.map((entry) => entry.code)).toContain(
      'json-view-not-observed',
    )

    const estimatedExposure = singlePairFixture(0)
    changeToon(estimatedExposure, 'terra-chair-r1', (doc) => {
      doc.exposure.status = 'estimated'
      doc.exposure.provenance = 'replay-estimate'
      doc.exposure.observedFormat = 'toon'
    })
    const estimatedPair = findPair(build(estimatedExposure), 'terra-chair-r1')
    expect(estimatedPair.toon.run.exposure).toMatchObject({
      status: 'estimated',
      provenance: 'replay-estimate',
      observedFormat: 'toon',
    })
    expect(estimatedPair.evaluation.eligibility.reasons).toContain(
      'exposure-estimated',
    )
    expect(estimatedPair.evaluation.winner).toBeNull()
  })
})

describe('unavailable workflow and real claim policy', () => {
  it('publishes an unavailable paired report without fabricated results or winner', () => {
    const built = buildFormatComparisonReport(UNAVAILABLE_INPUT)
    expect(UNAVAILABLE_REPORT).toEqual(built)
    expect(UNAVAILABLE_REPORT.reportKind).toBe('paired-model-run')
    expect(UNAVAILABLE_REPORT.synthetic).toBe(false)
    expect(UNAVAILABLE_REPORT.simulated).toBe(false)
    expect(UNAVAILABLE_REPORT.evidenceStatus).toBe('unavailable')
    expect(UNAVAILABLE_REPORT.realModelCalls).toMatchObject({
      status: 'unavailable',
      attemptedRealCalls: 0,
      synthetic: false,
    })
    expect(UNAVAILABLE_REPORT.claimedWinner).toBeNull()
    expect(UNAVAILABLE_REPORT.summary.claimedWinner).toBeNull()
    expect(UNAVAILABLE_REPORT.pairs[0].status).toBe('unavailable')
    expect(UNAVAILABLE_REPORT.pairs[0].json.status).toBe('unavailable')
    expect(UNAVAILABLE_REPORT.pairs[0].toon.status).toBe('unavailable')
    expect(UNAVAILABLE_REPORT.pairs[0].deltas).toBeNull()
    expect(UNAVAILABLE_REPORT.pairs[0].evaluation.winner).toBeNull()
    const text = formatFormatComparisonReport(UNAVAILABLE_REPORT)
    expect(text).toContain('input-tokens: json=unknown toon=unknown')
    expect(text).toContain('claimed-winner: none')
  })

  it('can compute a real winner only from a valid non-synthetic matched pair', () => {
    const input = singlePairFixture(0)
    input.kind = 'format-comparison-paired-model-run'
    input.synthetic = false
    delete input.fixtureId
    input.attemptedRealCalls = 2
    for (const arm of input.pairs[0].arms) {
      arm.document.synthetic = false
    }
    const report = build(input)
    expect(report.reportKind).toBe('paired-model-run')
    expect(report.synthetic).toBe(false)
    expect(report.simulated).toBe(false)
    expect(report.evidenceStatus).toBe('real-evidence')
    expect(report.realModelCalls).toMatchObject({
      status: 'recorded',
      attemptedRealCalls: 2,
      synthetic: false,
    })
    const pair = findPair(report, 'terra-chair-r1')
    expect(pair.evaluation).toMatchObject({
      eligibility: { status: 'eligible', reasons: [] },
      directionalPreference: 'toon',
      winner: 'toon',
      claimStatus: 'real-paired-evidence',
    })
    expect(report.claimedWinner).toBe('toon')
    expect(report.winnerClaim).toMatchObject({
      winner: 'toon',
      status: 'real-paired-evidence',
    })
    expect(report.summary.claimedWinner).toBe('toon')

    const incorrect = structuredClone(input)
    changeToon(incorrect, 'terra-chair-r1', (doc) => {
      doc.task.wrongIds = ['part-rivet-17']
    })
    const rejectedReport = build(incorrect)
    expect(rejectedReport.claimedWinner).toBeNull()
    expect(rejectedReport.pairs[0].evaluation.winner).toBeNull()
    expect(rejectedReport.pairs[0].evaluation.eligibility.reasons).toContain(
      'incorrect-edit',
    )
  })

  it('rejects non-synthetic input that is marked synthetic', () => {
    const input = singlePairFixture(0)
    input.kind = 'format-comparison-paired-model-run'
    input.synthetic = true
    expect(() => build(input)).toThrow('model input cannot be synthetic')
  })
})

describe('format comparison CLI', () => {
  it('parses documented arguments and rejects unknown or incomplete options', () => {
    expect(parseArgs(['--example'])).toMatchObject({ example: true })
    expect(parseArgs(['--paired', 'in.json', '--out', 'out.json'])).toMatchObject({
      paired: 'in.json',
      out: 'out.json',
    })
    expect(parseArgs(['--check-fixtures'])).toMatchObject({ checkFixtures: true })
    expect(parseArgs(['--help'])).toMatchObject({ help: true })
    expect(() => parseArgs(['--unknown'])).toThrow('unknown argument')
    expect(() => parseArgs(['--out'])).toThrow('argument requires a value')
  })

  it('runs check-fixtures and example modes without provider calls or redaction leaks', async () => {
    let checkOutput = ''
    const checkCode = await runMain(['--check-fixtures'], {
      stdout: { write: (chunk) => { checkOutput += chunk; return true } },
    })
    expect(checkCode).toBe(0)
    expect(checkOutput).toContain('fixture-sample: match')
    expect(checkOutput).toContain('unavailable-report: match')
    expect(checkOutput).toContain('fixture-claimed-winner: none')

    let exampleOutput = ''
    const exampleCode = await runMain(['--example'], {
      stdout: { write: (chunk) => { exampleOutput += chunk; return true } },
    })
    expect(exampleCode).toBe(0)
    expect(exampleOutput).toContain('report-kind: simulated-fixture')
    expect(exampleOutput).toContain('synthetic: true')
    expect(exampleOutput).toContain('claimed-winner: none')
    expect(exampleOutput).toContain('toon=unknown')
    expect(exampleOutput).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })

  it('runs the CLI process and rejects missing files without echoing paths', async () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('fixture-sample: match')
    expect(result.stdout).toContain('unavailable-claimed-winner: none')

    let missingOutput = ''
    await expect(
      runMain(['--paired', '/private/var/missing-fixture.json'], {
        stdout: { write: (chunk) => { missingOutput += chunk; return true } },
      }),
    ).rejects.toThrow('could not read format comparison input')
    expect(missingOutput).toBe('')
  })

  it('keeps the published sample paths readable and consistent', () => {
    expect(DEFAULT_FORMAT_COMPARISON_SAMPLE_REPORT_PATH).toMatch(
      /format-comparison-sample-report\.json$/,
    )
    expect(DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_INPUT_PATH).toMatch(
      /format-comparison-unavailable\.json$/,
    )
    expect(DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_REPORT_PATH).toMatch(
      /format-comparison-unavailable-report\.json$/,
    )
    expect(readJson('./format-comparison-fixture.json').synthetic).toBe(true)
  })
})
