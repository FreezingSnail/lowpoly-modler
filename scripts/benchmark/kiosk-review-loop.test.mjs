import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_FIXTURE_PATH,
  DEFAULT_SAMPLE_REPORT_PATH,
  HOST_TEXT_CHAR_CAP,
  buildKioskReviewLoopReport,
  formatKioskReviewLoopReport,
  loadProfileContracts,
  parseArgs,
  runMain,
} from './kiosk-review-loop.mjs'

const SCRIPT = fileURLToPath(
  new URL('./kiosk-review-loop.mjs', import.meta.url),
)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const FIXTURE = readJson(DEFAULT_FIXTURE_PATH)
const SAMPLE_REPORT = readJson(DEFAULT_SAMPLE_REPORT_PATH)

function freshFixture() {
  return structuredClone(FIXTURE)
}

function build(input = freshFixture()) {
  return buildKioskReviewLoopReport(input)
}

function findRun(report, runId) {
  return report.runs.find((run) => run.runId === runId)
}

describe('deterministic kiosk review loop fixture and report', () => {
  it('matches a fresh build and separates deterministic evidence from model runs', () => {
    const built = build()
    expect(SAMPLE_REPORT).toEqual(built)
    expect(formatKioskReviewLoopReport(SAMPLE_REPORT)).toBe(
      formatKioskReviewLoopReport(built),
    )
    expect(SAMPLE_REPORT.kind).toBe('kiosk-review-loop-benchmark-report')
    expect(SAMPLE_REPORT.reportKind).toBe('deterministic-fixture')
    expect(SAMPLE_REPORT.synthetic).toBe(true)
    expect(SAMPLE_REPORT.evidenceStatus).toBe('synthetic-fixture')
    expect(SAMPLE_REPORT.evidence).toMatchObject({
      status: 'synthetic-fixture',
      deterministic: true,
      source: 'kiosk-review-loop-deterministic-v1',
      nativeFixtures: 'transport-kiosk-review-loop.json',
      stdioHarness: 'src-tauri/crates/modler-mcp/tests/stdio.rs',
    })
    expect(SAMPLE_REPORT.evidence.hostTextCap).toEqual({
      characters: 51_200,
      enforcedBy: 'opencode-like-host-retention',
      reviewTextLimitBytes: 4096,
    })
    expect(SAMPLE_REPORT.realModelCalls).toEqual({
      status: 'not-run',
      attemptedRealCalls: 0,
      synthetic: true,
      claimedResult: null,
    })
    expect(SAMPLE_REPORT.modelRuns).toMatchObject({
      status: 'unavailable',
      attemptedRealCalls: 0,
      claimedResult: null,
      runs: [],
    })
    expect(SAMPLE_REPORT.summary.claimedWin).toBeNull()
    for (const run of SAMPLE_REPORT.runs) {
      expect(run.synthetic).toBe(true)
      expect(run.hostText.textCharacterCap).toBe(HOST_TEXT_CHAR_CAP)
      expect(run.hostText.maxReviewTextBytes).toBeLessThanOrEqual(4096)
      expect(run.hostText.retainedAllText).toBe(true)
    }
  })

  it('records coverage, checks, missing data, call counts, output bytes and user corrections', () => {
    const complete = findRun(SAMPLE_REPORT, 'complete-loop')
    expect(complete.metrics.calls).toBe(16)
    expect(complete.metrics.failures).toBe(0)
    expect(complete.metrics.outputBytes).toBe(16292)
    expect(complete.metrics.callsByTool).toMatchObject({
      build_assembly: 1,
      create_part: 4,
      repeat: 1,
      style_parts: 1,
      assemble: 1,
      review_model: 3,
      inspect_scene: 3,
      render_preview: 1,
      snapshot_project: 1,
    })
    expect(complete.metrics.coverage).toEqual({
      complete: 3,
      partial: 0,
      unavailable: 0,
    })
    expect(complete.metrics.checks).toEqual({
      pass: 12,
      partial: 0,
      fail: 0,
      unavailable: 0,
      notMeasured: 0,
    })
    expect(complete.metrics.missingChecks).toEqual({ count: 0, names: [] })
    expect(complete.metrics.missingImages).toEqual({ count: 0, names: [] })
    expect(complete.metrics.interventions).toEqual({ 'user-correction': 1 })
    expect(complete.metrics.userCorrections).toBe(1)
    expect(complete.claims).toEqual({
      visualVerification: { status: 'supported', supported: true, reason: null },
      paintRetention: { status: 'supported', supported: true, reason: null },
      animationPreservation: { status: 'supported', supported: true, reason: null },
    })
    const correction = complete.events.find(
      (event) => event.intervention === 'user-correction',
    )
    expect(correction).toMatchObject({
      tool: 'assemble',
      baseRevision: 7,
      revision: 8,
      intervention: 'user-correction',
    })
    expect(SAMPLE_REPORT.summary).toMatchObject({
      runCount: 2,
      calls: 18,
      outputBytes: 19752,
      missingChecks: {
        count: 4,
        names: ['animation', 'comparison', 'paint', 'preview'],
      },
      missingImages: { count: 2, names: ['front', 'three-quarter'] },
      interventions: { 'user-correction': 1 },
      userCorrections: 1,
      claims: { supported: 3, unverified: 3 },
    })
  })

  it('makes no supported visual, paint or animation claim when checks or images are incomplete', () => {
    const incomplete = findRun(SAMPLE_REPORT, 'incomplete-evidence')
    expect(incomplete.metrics.coverage).toEqual({
      complete: 0,
      partial: 1,
      unavailable: 0,
    })
    expect(incomplete.metrics.missingChecks).toEqual({
      count: 4,
      names: ['animation', 'comparison', 'paint', 'preview'],
    })
    expect(incomplete.metrics.missingImages).toEqual({
      count: 2,
      names: ['front', 'three-quarter'],
    })
    for (const claim of Object.values(incomplete.claims)) {
      expect(claim.supported).toBe(false)
      expect(claim.status).toBe('unverified')
      expect(claim.reason).toContain('review-coverage-partial')
      expect(claim.reason).toContain('missing-images:front,three-quarter')
    }
    expect(incomplete.claims.visualVerification.reason).toContain(
      'check:preview:not-measured',
    )
    expect(incomplete.claims.paintRetention.reason).toContain('check:paint:unavailable')
    expect(incomplete.claims.animationPreservation.reason).toContain(
      'check:animation:unavailable',
    )
  })

  it('preserves full and compact profile compatibility', () => {
    const contracts = loadProfileContracts()
    expect(SAMPLE_REPORT.profiles).toEqual(contracts)
    expect(SAMPLE_REPORT.profiles.full.toolCount).toBe(13)
    expect(SAMPLE_REPORT.profiles.compact.toolCount).toBe(21)
    expect(SAMPLE_REPORT.profiles.compact.compactOnlyTools).toEqual([
      'create_part',
      'repeat',
      'assemble',
      'style_parts',
      'build_assembly',
      'render_preview',
      'inspect_object',
      'review_model',
    ])
    expect(SAMPLE_REPORT.profiles.compatibility).toEqual({
      fullToolCountPreserved: true,
      compactToolCountPreserved: true,
      fullExcludesCompactOnly: true,
      compactIncludesAllFull: true,
    })
  })

  it('rejects non-synthetic fixtures, model claims and invalid host caps', () => {
    const nonSynthetic = freshFixture()
    nonSynthetic.synthetic = false
    expect(() => build(nonSynthetic)).toThrowError('fixture must be synthetic')

    const claimed = freshFixture()
    claimed.modelRuns.claimedResult = { win: true }
    expect(() => build(claimed)).toThrowError('fixture cannot claim a model result')

    const wrongCap = freshFixture()
    wrongCap.runs[0].hostText.textCharacterCap = 4096
    expect(() => build(wrongCap)).toThrowError('invalid run 0 host text text cap')

    const hugeText = freshFixture()
    hugeText.runs[0].hostText.maxReviewTextBytes = 8192
    expect(() => build(hugeText)).toThrowError('invalid run 0 host text max text bytes')

    const duplicate = freshFixture()
    duplicate.runs[1].runId = duplicate.runs[0].runId
    expect(() => build(duplicate)).toThrowError('duplicate run id')
  })

  it('contains no prompts, payloads, personal paths, binaries or screenshots', () => {
    const text = JSON.stringify(SAMPLE_REPORT)
    expect(text).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('base64')
    expect(text).not.toContain('.png')
    for (const run of SAMPLE_REPORT.runs) {
      for (const event of run.events) {
        expect(Object.keys(event).sort()).not.toContain('payload')
        expect(Object.keys(event).sort()).not.toContain('path')
      }
    }
  })
})

describe('kiosk loop benchmark CLI', () => {
  it('prints deterministic metrics and validates checked-in fixtures', () => {
    const example = spawnSync(process.execPath, [SCRIPT, '--example'], {
      encoding: 'utf8',
    })
    expect(example.status, example.stderr).toBe(0)
    expect(example.stdout).toContain('report-kind: deterministic-fixture')
    expect(example.stdout).toContain('real-model-calls: 0')
    expect(example.stdout).toContain('calls: 18')
    expect(example.stdout).toContain('output-bytes: 19752')
    expect(example.stdout).toContain(
      'missing-checks: 4 (animation, comparison, paint, preview)',
    )
    expect(example.stdout).toContain('missing-images: 2 (front, three-quarter)')
    expect(example.stdout).toContain('interventions: user-correction=1')
    expect(example.stdout).toContain('claims: supported=3 unverified=3')
    expect(example.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)

    const checked = spawnSync(process.execPath, [SCRIPT, '--check-fixtures'], {
      encoding: 'utf8',
    })
    expect(checked.status, checked.stderr).toBe(0)
    expect(checked.stdout).toContain('run complete-loop')
  })

  it('parses arguments and rejects unknown arguments without echoing them', async () => {
    expect(parseArgs(['--example', '--out', 'report.json'])).toMatchObject({
      example: true,
      out: 'report.json',
    })
    expect(parseArgs(['--check-fixtures'])).toMatchObject({ checkFixtures: true })
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--example', '--secret-token-xyz'],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('error: unknown argument\n')
    expect(result.stderr).not.toContain('secret-token-xyz')
    let output = ''
    const code = await runMain(['--example'], {
      stdout: { write: (chunk) => { output += chunk } },
    })
    expect(code).toBe(0)
    expect(output).toContain('calls: 18')
  })
})
