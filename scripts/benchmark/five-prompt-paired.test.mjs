import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { loadBenchmarkFixtures } from './five-prompt-benchmark.mjs'
import {
  BUILD_CONNECTION_ERROR_CODES,
  DEFAULT_PAIRED_FIXTURE_PATH,
  DEFAULT_PAIRED_REPORT_PATH,
  DEFAULT_PAIRED_SAMPLE_REPORT_PATH,
  buildPairedReport,
  formatPairedReport,
  parseArgs,
  probeHelperIdentity,
  runMain,
} from './five-prompt-paired.mjs'

const SCRIPT = fileURLToPath(new URL('./five-prompt-paired.mjs', import.meta.url))
const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))

const FIXTURES = loadBenchmarkFixtures()
const PAIRED_FIXTURE = readJson('./five-prompt-paired-fixture.json')
const SAMPLE_REPORT = readJson('./five-prompt-paired-sample-report.json')
const UNAVAILABLE_INPUT = readJson('./five-prompt-paired-unavailable.json')
const PUBLISHED_REPORT = readJson('./five-prompt-paired-report.json')

function freshFixture(overrides = {}) {
  return { ...structuredClone(PAIRED_FIXTURE), ...overrides }
}

function build(input = freshFixture()) {
  return buildPairedReport(input, {
    briefsDoc: FIXTURES.briefs,
    scoringSheet: FIXTURES.scoring,
  })
}

function findPair(report, modelId, briefId) {
  return report.pairs.find(
    (pair) => pair.modelId === modelId && pair.briefId === briefId,
  )
}

function mutateArm(input, armId, mutate) {
  const arm = input.arms.find((entry) => entry.armId === armId)
  mutate(arm)
  return input
}

describe('deterministic paired fixture and sample report', () => {
  it('matches a fresh build and clearly labels synthetic fixture data', () => {
    const built = build()
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatPairedReport(SAMPLE_REPORT)).toBe(formatPairedReport(built))
    expect(SAMPLE_REPORT.kind).toBe('five-prompt-paired-benchmark-report')
    expect(SAMPLE_REPORT.reportKind).toBe('deterministic-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.evidenceStatus).toBe('synthetic-fixture')
    expect(SAMPLE_REPORT.realModelCalls).toMatchObject({
      status: 'synthetic-fixture',
      attemptedRealCalls: 0,
      synthetic: true,
    })
    expect(SAMPLE_REPORT.summary.claimedWin).toBeNull()
    expect(SAMPLE_REPORT.arms).toHaveLength(4)
    expect(SAMPLE_REPORT.arms.every((arm) => arm.synthetic === undefined)).toBe(true)
    expect(SAMPLE_REPORT.sampleSize).toMatchObject({
      modelsAvailable: 2,
      armCount: 4,
      armsAvailable: 4,
      armsUnavailable: 0,
      pairsRequested: 10,
      pairsTotal: 10,
      pairsComparable: 9,
      fullRuns: 10,
      compactRuns: 10,
      repeatedSamplesPerCell: 1,
    })
    expect(SAMPLE_REPORT.missingData).toContain('real-model-runs:not-captured')
    expect(SAMPLE_REPORT.missingData).toContain(
      'pair:synthetic-terra:chair:tokens:unavailable',
    )
  })

  it('includes both improvements and regressions in paired metrics', () => {
    const chair = findPair(SAMPLE_REPORT, 'synthetic-terra', 'chair')
    expect(chair.status).toBe('comparable')
    expect(chair.deltas.invalidCalls).toMatchObject({
      status: 'measured',
      delta: -1,
      outcome: 'improvement',
    })
    expect(chair.deltas.retries.outcome).toBe('improvement')
    expect(chair.deltas.responseBytes.outcome).toBe('improvement')
    expect(chair.deltas.payloadBytes.outcome).toBe('improvement')
    expect(chair.deltas.spatialDefects).toMatchObject({
      delta: -1,
      outcome: 'improvement',
    })
    expect(chair.deltas.visualScore.outcome).toBe('improvement')

    const lighthouse = findPair(SAMPLE_REPORT, 'synthetic-terra', 'lighthouse')
    expect(lighthouse.status).toBe('comparable')
    expect(lighthouse.deltas.invalidCalls.outcome).toBe('regression')
    expect(lighthouse.deltas.retries.outcome).toBe('regression')
    expect(lighthouse.deltas.responseBytes.outcome).toBe('regression')
    expect(lighthouse.deltas.spatialDefects).toMatchObject({
      delta: 1,
      outcome: 'regression',
    })
    expect(lighthouse.deltas.visualScore.outcome).toBe('regression')

    const mechanical = findPair(
      SAMPLE_REPORT,
      'synthetic-terra',
      'mechanical-assembly',
    )
    expect(mechanical.deltas.completion).toMatchObject({
      full: true,
      compact: false,
      delta: -1,
      outcome: 'regression',
    })
    expect(mechanical.deltas.responseBytes.outcome).toBe('improvement')
    expect(mechanical.deltas.spatialDefects.outcome).toBe('regression')

    const strongerChair = findPair(SAMPLE_REPORT, 'synthetic-stronger', 'chair')
    expect(strongerChair.deltas.invalidCalls.outcome).toBe('regression')
    expect(strongerChair.deltas.requestBytes.outcome).toBe('regression')
    expect(strongerChair.deltas.spatialDefects.outcome).toBe('regression')

    const strongerVehicle = findPair(
      SAMPLE_REPORT,
      'synthetic-stronger',
      'vehicle',
    )
    expect(strongerVehicle.deltas.completion.outcome).toBe('regression')
    expect(strongerVehicle.deltas.responseBytes.outcome).toBe('improvement')
    expect(strongerVehicle.deltas.checkPasses).toMatchObject({
      status: 'unavailable',
      delta: null,
      outcome: null,
    })

    expect(SAMPLE_REPORT.summary.improvementCount).toBeGreaterThan(0)
    expect(SAMPLE_REPORT.summary.regressionCount).toBeGreaterThan(0)
    expect(SAMPLE_REPORT.summary.improvements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: 'synthetic-terra',
          briefId: 'chair',
          metric: 'invalidCalls',
        }),
      ]),
    )
    expect(SAMPLE_REPORT.summary.regressions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: 'synthetic-terra',
          briefId: 'mechanical-assembly',
          metric: 'completion',
        }),
      ]),
    )
    expect(SAMPLE_REPORT.modelSummaries).toHaveLength(2)
    for (const summary of SAMPLE_REPORT.modelSummaries) {
      expect(summary.synthetic).toBe(true)
      expect(summary.improvements.length).toBeGreaterThan(0)
      expect(summary.regressions.length).toBeGreaterThan(0)
      expect(summary.aggregateDeltas.invalidCalls.status).toBe('measured')
    }
  })

  it('records matched standardized render evidence and explicit unavailable token cost', () => {
    for (const pair of SAMPLE_REPORT.pairs) {
      expect(pair.renders).not.toBeNull()
      expect(pair.renders.status).toBe('complete')
      expect(pair.renders.matchedViews).toBe(3)
      for (const view of ['front', 'three-quarter', 'side-or-top']) {
        expect(pair.renders.views[view].status).toBe('matched')
        expect(pair.renders.views[view].full.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(pair.renders.views[view].compact.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(pair.renders.views[view].dimensionsMatch).toBe(true)
      }
      if (pair.deltas) {
        expect(pair.deltas.tokenCost).toMatchObject({
          status: 'unavailable',
          full: null,
          compact: null,
          delta: null,
          outcome: null,
          reason: 'provider-token-pricing-not-recorded',
        })
        expect(pair.deltas.tokens.status).toBe('unavailable')
        expect(pair.deltas.tokens.deltas).toEqual({
          inputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
        })
      }
    }
  })

  it('captures full and compact helper identity, shared binary, versions and wire bytes', () => {
    const identity = SAMPLE_REPORT.helperIdentity
    expect(identity.runCount).toBe(20)
    expect(identity.allRunsVerified).toBe(true)
    expect(identity.binaryEvidencePresent).toBe(true)
    expect(identity.sharedBinaryAcrossProfiles).toBe(true)
    expect(identity.hostConsistentAcrossRuns).toBe(true)
    expect(identity.versionAlignedAcrossProfiles).toBe(true)
    expect(identity.profiles.full).toHaveLength(1)
    expect(identity.profiles.compact).toHaveLength(1)
    expect(identity.profiles.full[0]).toMatchObject({
      profile: 'debug',
      catalogProfile: 'full',
      buildId: '1111111111111111',
      catalogFingerprint: '3333333333333333',
      serverVersion: '0.1.0',
      protocolVersion: '2025-11-25',
      toolsListWireBytes: 359054,
    })
    expect(identity.profiles.compact[0]).toMatchObject({
      profile: 'debug',
      catalogProfile: 'compact',
      buildId: '2222222222222222',
      catalogFingerprint: '4444444444444444',
      serverVersion: '0.1.0',
      protocolVersion: '2025-11-25',
      toolsListWireBytes: 42650,
    })
    expect(identity.profiles.full[0].binarySha256).toBe(
      identity.profiles.compact[0].binarySha256,
    )
    expect(identity.wireBytesByProfile).toEqual({
      full: [359054],
      compact: [42650],
    })
  })

  it('contains no prompts, payloads, personal paths or fabricated win claims', () => {
    const text = JSON.stringify(SAMPLE_REPORT)
    expect(text).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(text).not.toContain('Using the lowpoly modler MCP')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('base64')
    expect(text).not.toContain('.png')
    for (const arm of SAMPLE_REPORT.arms) {
      for (const run of arm.runs) {
        for (const event of run.events) {
          expect(Object.keys(event).sort()).not.toContain('payload')
          expect(Object.keys(event).sort()).not.toContain('path')
        }
      }
    }
  })
})

describe('paired identity checks reject mismatches and version drift', () => {
  it('flags a different helper binary instead of attributing deltas to the profile', () => {
    const input = mutateArm(freshFixture(), 'synthetic-terra-compact', (arm) => {
      arm.document.environment.helper.binarySha256 = 'f'.repeat(64)
    })
    const report = build(input)
    const chair = findPair(report, 'synthetic-terra', 'chair')
    expect(chair.status).toBe('identity-mismatch')
    expect(chair.comparable).toBe(false)
    expect(chair.profileEffectAttributable).toBe(false)
    expect(chair.deltas).toBeNull()
    expect(chair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'identity-mismatch',
          code: 'helper-binary-sha256-mismatch',
          field: 'helper.binarySha256',
        }),
      ]),
    )
    expect(report.summary.identityMismatchPairs).toBe(4)
    expect(report.helperIdentity.sharedBinaryAcrossProfiles).toBe(false)
    expect(
      report.summary.improvements.some(
        (entry) => entry.modelId === 'synthetic-terra',
      ),
    ).toBe(false)
    expect(report.missingData).toContain(
      'pair:synthetic-terra:chair:not-attributable-to-profile:identity-mismatch',
    )
  })

  it('flags missing binary evidence and missing catalog profile as identity gaps', () => {
    const missingSha = freshFixture()
    mutateArm(missingSha, 'synthetic-terra-compact', (arm) => {
      delete arm.document.environment.helper.binarySha256
    })
    const missingShaReport = build(missingSha)
    const chairSha = findPair(missingShaReport, 'synthetic-terra', 'chair')
    expect(chairSha.status).toBe('identity-mismatch')
    expect(chairSha.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'missing-identity',
          code: 'helper-binary-sha256-missing',
        }),
      ]),
    )
    expect(missingShaReport.helperIdentity.binaryEvidencePresent).toBe(false)

    const missingProfile = freshFixture()
    mutateArm(missingProfile, 'synthetic-terra-compact', (arm) => {
      delete arm.document.environment.helper.catalogProfile
    })
    const missingProfileReport = build(missingProfile)
    const chairProfile = findPair(
      missingProfileReport,
      'synthetic-terra',
      'chair',
    )
    expect(chairProfile.status).toBe('identity-mismatch')
    expect(chairProfile.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'missing-identity',
          code: 'compact-helper-catalog-profile-missing',
        }),
      ]),
    )
  })

  it('flags version drift for server, host and model differences', () => {
    const serverDrift = freshFixture()
    mutateArm(serverDrift, 'synthetic-terra-compact', (arm) => {
      arm.document.environment.helper.serverVersion = '0.2.0'
    })
    const serverReport = build(serverDrift)
    const chair = findPair(serverReport, 'synthetic-terra', 'chair')
    expect(chair.status).toBe('version-drift')
    expect(chair.deltas).toBeNull()
    expect(chair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'version-drift',
          code: 'server-version-drift',
        }),
      ]),
    )
    expect(serverReport.summary.versionDriftPairs).toBe(4)
    expect(serverReport.helperIdentity.versionAlignedAcrossProfiles).toBe(false)

    const modelDrift = freshFixture()
    mutateArm(modelDrift, 'synthetic-stronger-compact', (arm) => {
      for (const run of arm.document.runs) run.model.version = 'fixture-v2'
    })
    const modelReport = build(modelDrift)
    const strongerChair = findPair(modelReport, 'synthetic-stronger', 'chair')
    expect(strongerChair.status).toBe('version-drift')
    expect(strongerChair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'version-drift',
          code: 'model-version-drift',
        }),
      ]),
    )

    const hostDrift = freshFixture()
    mutateArm(hostDrift, 'synthetic-stronger-compact', (arm) => {
      arm.document.environment.host.version = '2.4.0'
    })
    const hostReport = build(hostDrift)
    const hostPair = findPair(hostReport, 'synthetic-stronger', 'chair')
    expect(hostPair.status).toBe('version-drift')
    expect(hostPair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'version-drift',
          code: 'host-version-drift',
        }),
      ]),
    )
  })

  it('rejects budget and starting-state drift as input mismatches', () => {
    const budgetDrift = freshFixture()
    mutateArm(budgetDrift, 'synthetic-terra-compact', (arm) => {
      for (const run of arm.document.runs) run.budget.maxCalls = 100
    })
    const budgetPair = findPair(build(budgetDrift), 'synthetic-terra', 'chair')
    expect(budgetPair.status).toBe('input-mismatch')
    expect(budgetPair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'input-mismatch',
          code: 'budget-maxCalls-drift',
        }),
      ]),
    )

    const stateDrift = freshFixture()
    mutateArm(stateDrift, 'synthetic-terra-compact', (arm) => {
      for (const run of arm.document.runs) run.initialState.revision = 3
    })
    const statePair = findPair(build(stateDrift), 'synthetic-terra', 'chair')
    expect(statePair.status).toBe('input-mismatch')
    expect(statePair.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'input-mismatch',
          code: 'initial-state-revision-drift',
        }),
      ]),
    )
  })
})

describe('failure attribution and missing telemetry', () => {
  it('separates build/connection failures from model failures', () => {
    const pair = findPair(SAMPLE_REPORT, 'synthetic-terra', 'diorama')
    expect(pair.status).toBe('build-connection-failure')
    expect(pair.comparable).toBe(false)
    expect(pair.deltas).toBeNull()
    expect(pair.failureAttribution.full).toMatchObject({
      status: 'none',
      buildConnectionFailures: 0,
      modelFailures: 0,
    })
    expect(pair.failureAttribution.compact).toMatchObject({
      status: 'build-connection',
      buildConnectionFailures: 1,
      modelFailures: 0,
      codes: { 'gateway-unavailable': 1 },
    })
    expect(pair.missingData).toEqual(
      expect.arrayContaining([
        'compact:build-connection-failure',
        'not-attributable-to-profile:build-connection-failure',
      ]),
    )
    expect(SAMPLE_REPORT.summary.buildConnectionFailurePairs).toBe(1)
    expect(
      SAMPLE_REPORT.summary.improvements.some(
        (entry) =>
          entry.modelId === 'synthetic-terra' && entry.briefId === 'diorama',
      ),
    ).toBe(false)

    const modelPair = findPair(SAMPLE_REPORT, 'synthetic-terra', 'chair')
    expect(modelPair.failureAttribution.full).toMatchObject({
      status: 'model',
      buildConnectionFailures: 0,
      modelFailures: 1,
      codes: { 'invalid-batch': 1 },
    })
    expect(modelPair.failureAttribution.compact.status).toBe('none')
    for (const code of BUILD_CONNECTION_ERROR_CODES) {
      expect(code).toMatch(/^[a-z][a-z0-9-]*$/)
    }
  })

  it('keeps missing visual, render, check and byte telemetry explicit', () => {
    const input = freshFixture()
    mutateArm(input, 'synthetic-terra-compact', (arm) => {
      const chair = arm.document.runs.find((run) => run.briefId === 'chair')
      chair.visualReview = { status: 'unrecorded' }
      const vehicle = arm.document.runs.find((run) => run.briefId === 'vehicle')
      vehicle.events[0].responseBytes = null
    })
    mutateArm(input, 'synthetic-stronger-compact', (arm) => {
      const lighthouse = arm.document.runs.find(
        (run) => run.briefId === 'lighthouse',
      )
      delete lighthouse.visualReview.evidence['side-or-top']
    })
    const report = build(input)
    const chair = findPair(report, 'synthetic-terra', 'chair')
    expect(chair.status).toBe('comparable')
    expect(chair.deltas.visualScore).toMatchObject({
      status: 'unavailable',
      fullScore: 0.9,
      compactScore: null,
      delta: null,
      outcome: null,
      fullStatus: 'scored',
      compactStatus: 'unrecorded',
    })
    expect(chair.renders.status).toBe('partial')
    expect(chair.renders.views.front.compact).toBeNull()
    expect(chair.missingData).toEqual(
      expect.arrayContaining([
        'visual-score:scored/unrecorded',
        'render:front:missing-compact',
        'tokens:unavailable',
      ]),
    )

    const vehicle = findPair(report, 'synthetic-terra', 'vehicle')
    expect(vehicle.deltas.requestBytes.status).toBe('unavailable')
    expect(vehicle.deltas.responseBytes.status).toBe('unavailable')
    expect(vehicle.deltas.payloadBytes.status).toBe('unavailable')
    expect(vehicle.deltas.payloadBytes.delta).toBeNull()
    expect(vehicle.missingData).toContain('bytes:unavailable')

    const lighthouse = findPair(report, 'synthetic-stronger', 'lighthouse')
    expect(lighthouse.renders.status).toBe('partial')
    expect(lighthouse.renders.views['side-or-top'].status).toBe('missing-compact')
    expect(lighthouse.missingData).toContain(
      'render:side-or-top:missing-compact',
    )

    const checksPair = findPair(report, 'synthetic-stronger', 'vehicle')
    expect(checksPair.deltas.checkPasses.status).toBe('unavailable')
    expect(checksPair.missingData).toContain('checks:measured/unavailable')
    expect(checksPair.deltas.tokenCost.status).toBe('unavailable')
  })

  it('marks missing arms explicitly and discloses sample size', () => {
    const input = freshFixture()
    mutateArm(input, 'synthetic-terra-compact', (arm) => {
      arm.document.runs = arm.document.runs.filter(
        (run) => run.briefId !== 'lighthouse',
      )
    })
    const report = build(input)
    const missing = findPair(report, 'synthetic-terra', 'lighthouse')
    expect(missing.status).toBe('missing-arm')
    expect(missing.comparable).toBe(false)
    expect(missing.deltas).toBeNull()
    expect(missing.missingData).toContain('compact-arm-run-missing')
    expect(report.summary.missingArmPairs).toBe(1)
    expect(report.sampleSize).toMatchObject({
      pairsRequested: 10,
      pairsTotal: 10,
      pairsComplete: 9,
      pairsComparable: 8,
      compactRuns: 9,
    })
    expect(report.missingData).toContain(
      'pair:synthetic-terra:lighthouse:compact-arm-run-missing',
    )
  })
})

describe('unavailable paired workflow and published report', () => {
  it('publishes an unavailable paired report without fabricated results', () => {
    const built = buildPairedReport(UNAVAILABLE_INPUT, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })
    expect(PUBLISHED_REPORT).toEqual(built)
    expect(PUBLISHED_REPORT.kind).toBe('five-prompt-paired-benchmark-report')
    expect(PUBLISHED_REPORT.synthetic).toBe(false)
    expect(PUBLISHED_REPORT.evidenceStatus).toBe('unavailable')
    expect(PUBLISHED_REPORT.realModelCalls).toMatchObject({
      status: 'unavailable',
      attemptedRealCalls: 0,
      synthetic: false,
    })
    expect(PUBLISHED_REPORT.pairs).toEqual([])
    expect(PUBLISHED_REPORT.summary).toMatchObject({
      pairsTotal: 0,
      pairsComparable: 0,
      improvementCount: 0,
      regressionCount: 0,
      claimedWin: null,
    })
    expect(PUBLISHED_REPORT.arms).toHaveLength(4)
    for (const arm of PUBLISHED_REPORT.arms) {
      expect(arm.status).toBe('unavailable')
      expect(arm.unavailable).toMatchObject({
        code: 'model-access-unavailable',
        attemptedRealCalls: 0,
        claimedResult: null,
      })
      expect(arm.runs).toEqual([])
    }
    for (const summary of PUBLISHED_REPORT.modelSummaries) {
      expect(summary.status).toBe('unavailable')
      expect(summary.aggregateDeltas).toBeNull()
      expect(summary.improvements).toEqual([])
      expect(summary.regressions).toEqual([])
      expect(summary.unavailable.attemptedRealCalls).toBe(0)
    }
    expect(PUBLISHED_REPORT.helperIdentity.profiles).toEqual({
      full: [],
      compact: [],
    })
    expect(PUBLISHED_REPORT.helperIdentity.probes.probes).toHaveLength(2)
    expect(PUBLISHED_REPORT.helperIdentity.probes.probes[0]).toMatchObject({
      label: 'release-bundle-full',
      status: 'match',
      compatible: true,
      helperBuildIdentity: {
        profile: 'release',
        catalogProfile: 'full',
        catalogFingerprint: 'c310e25cc11baef0',
      },
      toolsListWireBytes: 359503,
    })
    expect(PUBLISHED_REPORT.helperIdentity.probes.probes[1]).toMatchObject({
      label: 'release-bundle-compact',
      status: 'match',
      compatible: true,
      helperBuildIdentity: {
        profile: 'release',
        catalogProfile: 'compact',
        catalogFingerprint: 'c0f61ff4b261ab03',
      },
      expectedCatalogFingerprint: 'c0f61ff4b261ab03',
      toolsListWireBytes: 52825,
      diagnostic: 'helper initialize identity matches target catalog profile',
    })
    expect(
      PUBLISHED_REPORT.helperIdentity.probes.probes[0].binarySha256,
    ).toBe(PUBLISHED_REPORT.helperIdentity.probes.probes[1].binarySha256)
    const text = JSON.stringify(PUBLISHED_REPORT)
    expect(text).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(text).not.toContain('Using the lowpoly modler MCP')
  })

  it('rejects invalid paired inputs and fabricated wins', () => {
    const unsyntheticFixture = freshFixture({ synthetic: false })
    expect(() => build(unsyntheticFixture)).toThrowError(
      'paired fixture must be marked synthetic',
    )

    const syntheticModel = structuredClone(UNAVAILABLE_INPUT)
    syntheticModel.synthetic = true
    expect(() => buildPairedReport(syntheticModel, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })).toThrowError('paired model run cannot be synthetic')

    const duplicateArms = freshFixture()
    duplicateArms.arms[1].armId = duplicateArms.arms[0].armId
    expect(() => build(duplicateArms)).toThrowError('duplicate arm id')

    const claimed = structuredClone(UNAVAILABLE_INPUT)
    claimed.arms[0].unavailable.claimedResult = 'compact wins'
    expect(() => buildPairedReport(claimed, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })).toThrowError('cannot claim a result')

    const wrongProfile = freshFixture()
    mutateArm(wrongProfile, 'synthetic-terra-compact', (arm) => {
      arm.document.environment.capabilities.profile = 'full'
    })
    expect(() => build(wrongProfile)).toThrowError(
      'arm capability profile mismatch',
    )

    const fixtureArmInModel = structuredClone(UNAVAILABLE_INPUT)
    const syntheticArm = structuredClone(freshFixture().arms[0])
    syntheticArm.armId = 'terra-full'
    syntheticArm.document.kind = 'five-prompt-model-run'
    fixtureArmInModel.arms[0] = syntheticArm
    expect(() => buildPairedReport(fixtureArmInModel, {
      briefsDoc: FIXTURES.briefs,
      scoringSheet: FIXTURES.scoring,
    })).toThrowError('paired model arm cannot be synthetic')
  })
})

describe('helper identity probe and paired CLI', () => {
  const fakeHelper = (identity) => `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === 1) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'lowpoly-modler', version: '0.1.0' },
        _meta: { 'modler/buildIdentity': ${JSON.stringify(identity)} }
      }
    }) + '\\n')
  }
  if (message.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: { tools: [{ name: 'inspect_scene' }, { name: 'apply_edits' }] }
    }) + '\\n')
  }
})
`

  it('probes initialize identity, tools list wire bytes and binary hash', async () => {
    const identity = {
      buildId: 'aaaaaaaaaaaaaaaa',
      profile: 'release',
      catalogProfile: 'compact',
      catalogFingerprint: 'bbbbbbbbbbbbbbbb',
    }
    const probe = await probeHelperIdentity({
      helper: process.execPath,
      helperArgs: ['-e', fakeHelper(identity)],
      label: 'probe-test',
      targetCatalogProfile: 'compact',
      expectedCatalogFingerprint: 'bbbbbbbbbbbbbbbb',
    })
    expect(probe).toMatchObject({
      ok: true,
      label: 'probe-test',
      targetCatalogProfile: 'compact',
      status: 'match',
      compatible: true,
      serverName: 'lowpoly-modler',
      serverVersion: '0.1.0',
      protocolVersion: '2025-11-25',
      helperBuildIdentity: identity,
      expectedCatalogFingerprint: 'bbbbbbbbbbbbbbbb',
      toolCount: 2,
    })
    expect(probe.toolsListWireBytes).toBeGreaterThan(20)
    expect(probe.binarySha256).toMatch(/^[0-9a-f]{64}$/)
    expect(probe.issues).toEqual([])

    const wrongProfile = await probeHelperIdentity({
      helper: process.execPath,
      helperArgs: ['-e', fakeHelper(identity)],
      targetCatalogProfile: 'full',
    })
    expect(wrongProfile).toMatchObject({
      ok: true,
      status: 'drift',
      compatible: false,
    })
    expect(wrongProfile.issues).toContain('catalog-profile-drift')

    const wrongFingerprint = await probeHelperIdentity({
      helper: process.execPath,
      helperArgs: ['-e', fakeHelper(identity)],
      targetCatalogProfile: 'compact',
      expectedCatalogFingerprint: 'cccccccccccccccc',
    })
    expect(wrongFingerprint).toMatchObject({
      ok: true,
      status: 'drift',
      compatible: false,
    })
    expect(wrongFingerprint.issues).toContain('catalog-fingerprint-drift')
  })

  it('reports malformed helper identity without echoing raw output', async () => {
    const probe = await probeHelperIdentity({
      helper: process.execPath,
      helperArgs: ['-e', fakeHelper({
        buildId: '/Users/example/secret',
        profile: 'release',
        catalogProfile: 'compact',
        catalogFingerprint: 'bbbbbbbbbbbbbbbb',
      })],
    })
    expect(probe).toEqual({ ok: false, error: 'probe-invalid-build-identity' })
    expect(JSON.stringify(probe)).not.toContain('secret')
  })

  it('runs example and check-fixtures modes with exit 0 and redacted output', () => {
    const example = spawnSync(process.execPath, [SCRIPT, '--example'], {
      encoding: 'utf8',
    })
    expect(example.status).toBe(0)
    expect(example.stdout).toContain('report-kind: deterministic-fixture')
    expect(example.stdout).toContain('synthetic: true')
    expect(example.stdout).toContain('evidence-status: synthetic-fixture')
    expect(example.stdout).toContain('attempted-real-calls: 0')
    expect(example.stdout).toContain('claimed-win: unavailable')
    expect(example.stdout).toContain('improvements: 32')
    expect(example.stdout).toContain('regressions: 20')
    expect(example.stdout).toContain('helper-shared-binary: true')
    expect(example.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(example.stderr).toBe('')

    const checked = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(checked.status).toBe(0)
    expect(checked.stdout).toContain('fixture-sample: match')
    expect(checked.stdout).toContain('unavailable-report: match')
    expect(checked.stdout).toContain('unavailable-evidence-status: unavailable')
    expect(checked.stdout).toContain('unavailable-attempted-real-calls: 0')
    expect(checked.stderr).toBe('')

    const help = spawnSync(process.execPath, [SCRIPT, '--help'], {
      encoding: 'utf8',
    })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('--probe <helper>')
    expect(help.stdout).toContain('--check-fixtures')
  })

  it('exposes paired and probe arguments and rejects unknown or missing files safely', async () => {
    expect(
      parseArgs([
        '--paired',
        DEFAULT_PAIRED_FIXTURE_PATH,
        '--out',
        DEFAULT_PAIRED_SAMPLE_REPORT_PATH,
      ]),
    ).toMatchObject({
      paired: DEFAULT_PAIRED_FIXTURE_PATH,
      out: DEFAULT_PAIRED_SAMPLE_REPORT_PATH,
    })
    expect(
      parseArgs([
        '--probe',
        '/helper',
        '--label',
        'release-bundle-compact',
        '--catalog-profile',
        'compact',
        '--helper-arg',
        '--profile',
        '--helper-arg',
        'compact',
        '--expected-catalog-fingerprint',
        'd7cfb47ddcdd8944',
      ]),
    ).toMatchObject({
      probe: '/helper',
      label: 'release-bundle-compact',
      catalogProfile: 'compact',
      helperArgs: ['--profile', 'compact'],
      expectedCatalogFingerprint: 'd7cfb47ddcdd8944',
    })

    const missing = fileURLToPath(
      new URL('./does-not-exist-paired.json', import.meta.url),
    )
    const missingResult = spawnSync(process.execPath, [SCRIPT, '--paired', missing], {
      encoding: 'utf8',
    })
    expect(missingResult.status).toBe(1)
    expect(missingResult.stderr).toBe('error: could not read paired input file\n')
    expect(missingResult.stderr).not.toContain(missing)
    expect(missingResult.stderr).not.toContain('/Users/')

    const unknown = spawnSync(
      process.execPath,
      [SCRIPT, '--example', '--secret-token-xyz'],
      { encoding: 'utf8' },
    )
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toBe('error: unknown argument\n')
    expect(unknown.stderr).not.toContain('secret-token-xyz')

    const buffer = { out: '' }
    const io = { stdout: { write: (chunk) => (buffer.out += chunk) } }
    expect(await runMain(['--help'], io)).toBe(0)
    expect(buffer.out).toContain('--probe')
    expect(DEFAULT_PAIRED_REPORT_PATH.endsWith('five-prompt-paired-report.json')).toBe(
      true,
    )
  })
})
