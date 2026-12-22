#!/usr/bin/env node
/**
 * Deterministic kiosk review/correction loop benchmark fixture (2uz.10).
 *
 * Replays a checked-in synthetic fixture through the public event-recorder
 * contract and reports coverage/checks, missing checks/images, call counts,
 * output bytes, host text-cap retention and user correction/intervention
 * events. Deterministic fixture evidence is always labelled separately from
 * real model runs; missing telemetry stays explicit and never fabricates a
 * visual or retention claim.
 *
 *   node scripts/benchmark/kiosk-review-loop.mjs --example \
 *     --out scripts/benchmark/kiosk-review-loop-sample-report.json
 *   node scripts/benchmark/kiosk-review-loop.mjs --check-fixtures
 */
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { buildReport as buildEventReport } from './event-recorder.mjs'

const HERE = new URL('./', import.meta.url)
const ROOT = new URL('../../', import.meta.url)
export const DEFAULT_FIXTURE_PATH = fileURLToPath(
  new URL('./kiosk-review-loop-fixture.json', HERE),
)
export const DEFAULT_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./kiosk-review-loop-sample-report.json', HERE),
)
export const HOST_TEXT_CHAR_CAP = 51_200
export const REPORT_KINDS = {
  fixture: 'kiosk-review-loop-fixture',
  report: 'kiosk-review-loop-benchmark-report',
}

const FULL_TOOLS_PATH = fileURLToPath(
  new URL('src-tauri/crates/modler-mcp/schema/scene-tools.schema.json', ROOT),
)
const COMPACT_TOOLS_PATH = fileURLToPath(
  new URL('src-tauri/crates/modler-mcp/schema/compact-tools.schema.json', ROOT),
)
const COMPACT_ONLY_TOOLS = [
  'create_part',
  'repeat',
  'assemble',
  'style_parts',
  'build_assembly',
  'render_preview',
  'inspect_object',
  'review_model',
]
const UNSAFE_TEXT = /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9])/

function fail(message) {
  throw new TypeError(message)
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function safeText(value, label, { max = 240, allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  if (!allowEmpty && value.trim().length === 0) fail(`invalid ${label}`)
  if (value.length > max) fail(`invalid ${label}`)
  if (UNSAFE_TEXT.test(value)) fail(`invalid ${label}`)
  return value
}

function optionalCount(value, label) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label}`)
  return value
}

function requiredCount(value, label) {
  const count = optionalCount(value, label)
  if (count === null) fail(`invalid ${label}`)
  return count
}

export function loadProfileContracts() {
  const full = JSON.parse(readFileSync(FULL_TOOLS_PATH, 'utf8'))
  const compact = JSON.parse(readFileSync(COMPACT_TOOLS_PATH, 'utf8'))
  const fullTools = full.tools.map((tool) => tool.name)
  const compactTools = compact.tools.map((tool) => tool.name)
  if (fullTools.length !== 15) fail('full profile tool count changed')
  if (compactTools.length !== 23) fail('compact profile tool count changed')
  if (compactTools.slice(0, fullTools.length).join(',') !== fullTools.join(',')) {
    fail('compact profile lost full tool parity')
  }
  const compactOnly = compactTools.slice(fullTools.length)
  if (compactOnly.join(',') !== COMPACT_ONLY_TOOLS.join(',')) {
    fail('compact-only tool contract changed')
  }
  if (fullTools.some((name) => COMPACT_ONLY_TOOLS.includes(name))) {
    fail('full profile advertises compact-only tools')
  }
  return {
    full: { toolCount: fullTools.length, tools: fullTools },
    compact: {
      toolCount: compactTools.length,
      tools: compactTools,
      compactOnlyTools: compactOnly,
    },
    compatibility: {
      fullToolCountPreserved: fullTools.length === 15,
      compactToolCountPreserved: compactTools.length === 23,
      fullExcludesCompactOnly: fullTools.every(
        (name) => !COMPACT_ONLY_TOOLS.includes(name),
      ),
      compactIncludesAllFull: fullTools.every((name) =>
        compactTools.includes(name),
      ),
    },
  }
}

function normalizeHostText(input, label) {
  const host = assertObject(input, label)
  const cap = requiredCount(host.textCharacterCap, `${label} text cap`)
  if (cap !== HOST_TEXT_CHAR_CAP) fail(`invalid ${label} text cap`)
  const maxTextBytes = requiredCount(host.maxReviewTextBytes, `${label} max text bytes`)
  if (maxTextBytes > 4096) fail(`invalid ${label} max text bytes`)
  if (typeof host.retainedAllText !== 'boolean') fail(`invalid ${label} retention`)
  return {
    textCharacterCap: cap,
    maxReviewTextBytes: maxTextBytes,
    retainedAllText: host.retainedAllText,
  }
}

function normalizeRun(raw, index) {
  const run = assertObject(raw, `run ${index}`)
  const runId = safeText(run.runId, `run ${index} id`, { max: 80 })
  const title = safeText(run.title, `run ${index} title`, { max: 160 })
  if (!Array.isArray(run.events) || run.events.length === 0) {
    fail(`invalid run ${index} events`)
  }
  const hostText = normalizeHostText(run.hostText, `run ${index} host text`)
  return { runId, title, events: run.events, hostText }
}

export function validateFixture(input) {
  const fixture = assertObject(input, 'fixture')
  if (fixture.schemaVersion !== 1) fail('unsupported fixture schema')
  if (fixture.kind !== REPORT_KINDS.fixture) fail('invalid fixture kind')
  if (fixture.synthetic !== true) fail('fixture must be synthetic')
  safeText(fixture.fixtureId, 'fixture id', { max: 120 })
  safeText(fixture.note, 'fixture note', { max: 600 })
  const brief = assertObject(fixture.brief, 'brief')
  safeText(brief.id, 'brief id', { max: 80 })
  safeText(brief.title, 'brief title', { max: 160 })
  if (!Array.isArray(fixture.runs) || fixture.runs.length === 0) {
    fail('invalid fixture runs')
  }
  const seen = new Set()
  const runs = fixture.runs.map((run, index) => {
    const normalized = normalizeRun(run, index)
    if (seen.has(normalized.runId)) fail('duplicate run id')
    seen.add(normalized.runId)
    return normalized
  })
  const modelRuns = assertObject(fixture.modelRuns, 'model runs')
  if (modelRuns.status !== 'unavailable') fail('fixture model runs must stay unavailable')
  if (modelRuns.attemptedRealCalls !== 0) fail('fixture attempted real calls must be zero')
  if (modelRuns.claimedResult !== null && modelRuns.claimedResult !== undefined) {
    fail('fixture cannot claim a model result')
  }
  safeText(modelRuns.reason, 'model runs reason', { max: 240 })
  return { fixture, runs, modelRuns }
}

function checkStatuses(events) {
  const statuses = {}
  for (const event of events) {
    for (const check of event.checks ?? []) {
      statuses[check.name] ??= []
      statuses[check.name].push(check.status)
    }
  }
  return statuses
}

function claimFromEvidence({ summary, events, requiredChecks }) {
  const reasons = []
  if (
    summary.coverage &&
    (summary.coverage.partial > 0 || summary.coverage.unavailable > 0)
  ) {
    reasons.push('review-coverage-partial')
  }
  if (summary.missingChecks?.count > 0) {
    reasons.push(`missing-checks:${summary.missingChecks.names.join(',')}`)
  }
  if (summary.missingImages?.count > 0) {
    reasons.push(`missing-images:${summary.missingImages.names.join(',')}`)
  }
  const statuses = checkStatuses(events)
  for (const name of requiredChecks) {
    const recorded = statuses[name] ?? []
    if (recorded.length === 0) {
      reasons.push(`check:${name}:not-recorded`)
      continue
    }
    if (recorded.some((status) => status === 'unavailable' || status === 'not-measured')) {
      reasons.push(`check:${name}:${recorded.find((status) => status !== 'pass')}`)
    } else if (!recorded.includes('pass')) {
      reasons.push(`check:${name}:not-passed`)
    }
  }
  return reasons.length > 0
    ? { status: 'unverified', supported: false, reason: reasons.join('; ') }
    : { status: 'supported', supported: true, reason: null }
}

function summarizeRun(run) {
  const eventReport = buildEventReport(run.events)
  const summary = eventReport.summary
  const interventions = summary.interventions ?? {}
  const userCorrections = interventions['user-correction'] ?? 0
  const explicitAuthorizations = interventions['explicit-authorization'] ?? 0
  const claims = {
    visualVerification: claimFromEvidence({
      summary,
      events: eventReport.events,
      requiredChecks: ['preview', 'visibility'],
    }),
    paintRetention: claimFromEvidence({
      summary,
      events: eventReport.events,
      requiredChecks: ['comparison', 'paint'],
    }),
    animationPreservation: claimFromEvidence({
      summary,
      events: eventReport.events,
      requiredChecks: ['comparison', 'animation'],
    }),
  }
  return {
    runId: run.runId,
    title: run.title,
    synthetic: true,
    events: eventReport.events,
    hostText: run.hostText,
    metrics: {
      calls: summary.calls,
      failures: summary.failures,
      invalidCalls: summary.invalidCalls,
      retries: summary.retries,
      completed: summary.completed,
      callsByTool: summary.callsByTool,
      failuresByErrorCode: summary.failuresByErrorCode,
      requestBytes: summary.requestBytes,
      responseBytes: summary.responseBytes,
      outputBytes: summary.outputBytes ?? null,
      coverage: summary.coverage ?? null,
      checks: summary.checks ?? null,
      missingChecks: summary.missingChecks ?? { count: 0, names: [] },
      missingImages: summary.missingImages ?? { count: 0, names: [] },
      interventions,
      userCorrections,
      explicitAuthorizations,
    },
    claims,
  }
}

function mergeCounts(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    target[key] = (target[key] ?? 0) + value
  }
}

export function buildKioskReviewLoopReport(input) {
  const { fixture, runs, modelRuns } = validateFixture(input)
  const profiles = loadProfileContracts()
  const normalizedRuns = runs.map(summarizeRun)
  const callsByTool = {}
  const failuresByErrorCode = {}
  const coverage = { complete: 0, partial: 0, unavailable: 0 }
  const checks = { pass: 0, partial: 0, fail: 0, unavailable: 0, notMeasured: 0 }
  const missingChecks = new Set()
  const missingImages = new Set()
  const interventions = {}
  let missingChecksCount = 0
  let missingImagesCount = 0
  let outputBytesTotal = 0
  let outputBytesRecorded = 0
  let totalCalls = 0
  let totalFailures = 0
  let totalRetries = 0
  let totalRequestBytes = 0
  let requestBytesComplete = true
  let totalResponseBytes = 0
  let responseBytesComplete = true
  for (const run of normalizedRuns) {
    totalCalls += run.metrics.calls
    totalFailures += run.metrics.failures
    totalRetries += run.metrics.retries
    mergeCounts(callsByTool, run.metrics.callsByTool)
    mergeCounts(failuresByErrorCode, run.metrics.failuresByErrorCode)
    mergeCounts(coverage, run.metrics.coverage ?? {})
    mergeCounts(checks, run.metrics.checks ?? {})
    for (const name of run.metrics.missingChecks.names) missingChecks.add(name)
    missingChecksCount += run.metrics.missingChecks.count
    for (const name of run.metrics.missingImages.names) missingImages.add(name)
    missingImagesCount += run.metrics.missingImages.count
    mergeCounts(interventions, run.metrics.interventions)
    if (run.metrics.outputBytes !== null) {
      outputBytesTotal += run.metrics.outputBytes
      outputBytesRecorded += 1
    }
    if (run.metrics.requestBytes === null || run.metrics.responseBytes === null) {
      if (run.metrics.requestBytes === null) requestBytesComplete = false
      if (run.metrics.responseBytes === null) responseBytesComplete = false
    } else {
      totalRequestBytes += run.metrics.requestBytes
      totalResponseBytes += run.metrics.responseBytes
    }
  }
  const sortedCounts = (counts) => {
    const sorted = {}
    for (const key of Object.keys(counts).sort()) sorted[key] = counts[key]
    return sorted
  }
  const claimsSupported = normalizedRuns.reduce(
    (total, run) =>
      total +
      Object.values(run.claims).filter((claim) => claim.supported).length,
    0,
  )
  const claimsUnverified = normalizedRuns.reduce(
    (total, run) =>
      total +
      Object.values(run.claims).filter((claim) => !claim.supported).length,
    0,
  )
  return {
    schemaVersion: 1,
    kind: REPORT_KINDS.report,
    reportKind: 'deterministic-fixture',
    synthetic: true,
    evidenceStatus: 'synthetic-fixture',
    evidence: {
      status: 'synthetic-fixture',
      deterministic: true,
      source: fixture.fixtureId,
      brief: { id: fixture.brief.id, title: fixture.brief.title },
      nativeFixtures: 'transport-kiosk-review-loop.json',
      stdioHarness: 'src-tauri/crates/modler-mcp/tests/stdio.rs',
      hostTextCap: {
        characters: HOST_TEXT_CHAR_CAP,
        enforcedBy: 'opencode-like-host-retention',
        reviewTextLimitBytes: 4096,
      },
      note: fixture.note,
    },
    realModelCalls: {
      status: 'not-run',
      attemptedRealCalls: 0,
      synthetic: true,
      claimedResult: null,
    },
    modelRuns: {
      status: 'unavailable',
      reason: modelRuns.reason,
      attemptedRealCalls: 0,
      claimedResult: null,
      runs: [],
    },
    profiles,
    runs: normalizedRuns,
    summary: {
      runCount: normalizedRuns.length,
      calls: totalCalls,
      failures: totalFailures,
      retries: totalRetries,
      callsByTool: sortedCounts(callsByTool),
      failuresByErrorCode: sortedCounts(failuresByErrorCode),
      requestBytes: requestBytesComplete ? totalRequestBytes : null,
      responseBytes: responseBytesComplete ? totalResponseBytes : null,
      outputBytes:
        outputBytesRecorded > 0 &&
        normalizedRuns.every((run) => run.metrics.outputBytes !== null)
          ? outputBytesTotal
          : null,
      coverage: sortedCounts(coverage),
      checks: {
        pass: checks.pass,
        partial: checks.partial,
        fail: checks.fail,
        unavailable: checks.unavailable,
        notMeasured: checks.notMeasured,
      },
      missingChecks: {
        count: missingChecksCount,
        names: [...missingChecks].sort(),
      },
      missingImages: {
        count: missingImagesCount,
        names: [...missingImages].sort(),
      },
      interventions: sortedCounts(interventions),
      userCorrections: interventions['user-correction'] ?? 0,
      explicitAuthorizations: interventions['explicit-authorization'] ?? 0,
      claims: {
        supported: claimsSupported,
        unverified: claimsUnverified,
      },
      claimedWin: null,
    },
  }
}

export function formatKioskReviewLoopReport(report) {
  const summary = report.summary
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `evidence-status: ${report.evidenceStatus}`,
    `real-model-calls: ${report.realModelCalls.attemptedRealCalls}`,
    `runs: ${summary.runCount}`,
    `calls: ${summary.calls}`,
    `failures: ${summary.failures}`,
    `retries: ${summary.retries}`,
    `output-bytes: ${summary.outputBytes ?? 'unavailable'}`,
    `coverage: complete=${summary.coverage.complete} partial=${summary.coverage.partial} unavailable=${summary.coverage.unavailable}`,
    `checks: pass=${summary.checks.pass} partial=${summary.checks.partial} fail=${summary.checks.fail} unavailable=${summary.checks.unavailable} not-measured=${summary.checks.notMeasured}`,
    `missing-checks: ${summary.missingChecks.count}${summary.missingChecks.names.length > 0 ? ` (${summary.missingChecks.names.join(', ')})` : ''}`,
    `missing-images: ${summary.missingImages.count}${summary.missingImages.names.length > 0 ? ` (${summary.missingImages.names.join(', ')})` : ''}`,
    `interventions: ${Object.entries(summary.interventions).map(([key, value]) => `${key}=${value}`).join(', ') || 'unavailable'}`,
    `claims: supported=${summary.claims.supported} unverified=${summary.claims.unverified}`,
    `profiles: full=${report.profiles.full.toolCount} compact=${report.profiles.compact.toolCount}`,
  ]
  for (const run of report.runs) {
    lines.push(
      `run ${run.runId}: calls=${run.metrics.calls} output-bytes=${run.metrics.outputBytes ?? 'unavailable'} ` +
        `missing-checks=${run.metrics.missingChecks.count} missing-images=${run.metrics.missingImages.count} ` +
        `user-corrections=${run.metrics.userCorrections} visual=${run.claims.visualVerification.status} ` +
        `paint=${run.claims.paintRetention.status} animation=${run.claims.animationPreservation.status}`,
    )
  }
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = { example: false, fixture: null, out: null, checkFixtures: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--example') {
      options.example = true
    } else if (arg === '--check-fixtures') {
      options.checkFixtures = true
    } else if (arg === '--fixture' || arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--fixture') options.fixture = value
      if (arg === '--out') options.out = value
    } else {
      throw new Error('unknown argument')
    }
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/kiosk-review-loop.mjs ' +
  '[--example | --check-fixtures] [--fixture <fixture.json>] [--out <report.json>]'

async function readJsonFile(path, failureMessage) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    throw new Error(failureMessage)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(failureMessage)
  }
}

export async function runMain(argv, io = { stdout: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  const fixturePath = options.fixture ?? DEFAULT_FIXTURE_PATH
  const fixture = await readJsonFile(fixturePath, 'could not read kiosk loop fixture')
  const report = buildKioskReviewLoopReport(fixture)
  if (options.checkFixtures) {
    const sample = await readJsonFile(
      DEFAULT_SAMPLE_REPORT_PATH,
      'could not read kiosk loop sample report',
    )
    if (JSON.stringify(sample) !== JSON.stringify(report)) {
      throw new Error('kiosk loop sample report is stale')
    }
    io.stdout.write(`${formatKioskReviewLoopReport(report)}\n`)
    return 0
  }
  io.stdout.write(`${formatKioskReviewLoopReport(report)}\n`)
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write kiosk loop report file')
    }
  }
  return 0
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  try {
    process.exitCode = await runMain(process.argv.slice(2))
  } catch (error) {
    console.error(
      `error: ${error instanceof Error ? error.message : 'kiosk loop benchmark failed'}`,
    )
    process.exitCode = 1
  }
}
