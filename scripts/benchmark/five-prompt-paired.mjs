#!/usr/bin/env node
/**
 * Paired five-prompt benchmark comparison: Terra versus a stronger model on
 * the full-profile control and the integrated compact profile.
 *
 * Deterministic fixtures are always labelled synthetic. Real model access is
 * only recorded when configured and captured; otherwise arms stay explicitly
 * `unavailable` with `attemptedRealCalls: 0` and no win is claimed.
 *
 *   node scripts/benchmark/five-prompt-paired.mjs --example \
 *     --out scripts/benchmark/five-prompt-paired-sample-report.json
 *   node scripts/benchmark/five-prompt-paired.mjs --paired <input.json> [--out <report.json>]
 *   node scripts/benchmark/five-prompt-paired.mjs --check-fixtures
 *   node scripts/benchmark/five-prompt-paired.mjs --probe <helper> \
 *     [--label <name>] [--catalog-profile full|compact] \
 *     [--helper-arg <arg>]... [--expected-catalog-fingerprint <hex16>]
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import {
  BRIEF_IDS,
  buildBenchmarkReport,
  loadBenchmarkFixtures,
  validateBriefs,
  validateScoringSheet,
} from './five-prompt-benchmark.mjs'

const HERE = new URL('./', import.meta.url)
export const DEFAULT_PAIRED_FIXTURE_PATH = fileURLToPath(
  new URL('./five-prompt-paired-fixture.json', HERE),
)
export const DEFAULT_PAIRED_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./five-prompt-paired-sample-report.json', HERE),
)
export const DEFAULT_PAIRED_UNAVAILABLE_INPUT_PATH = fileURLToPath(
  new URL('./five-prompt-paired-unavailable.json', HERE),
)
export const DEFAULT_PAIRED_REPORT_PATH = fileURLToPath(
  new URL('./five-prompt-paired-report.json', HERE),
)

export const PAIRED_KINDS = {
  fixture: 'five-prompt-paired-fixture',
  modelRun: 'five-prompt-paired-model-run',
  report: 'five-prompt-paired-benchmark-report',
}

export const BUILD_CONNECTION_ERROR_CODES = [
  'app-unavailable',
  'access-denied',
  'session-ended',
  'busy',
  'incompatible',
  'scene-too-large',
  'timeout',
  'edit-outcome-unknown',
  'connection-failed',
  'connection-lost',
  'connection-refused',
  'gateway-unavailable',
  'spawn-failed',
  'transport-error',
  'helper-unavailable',
  'helper-stale',
]

const BUILD_CONNECTION_SET = new Set(BUILD_CONNECTION_ERROR_CODES)
const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const UNSAFE_TEXT = /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|sk-[A-Za-z0-9])/
const PROFILES = ['full', 'compact']

function fail(message) {
  throw new TypeError(message)
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function safeText(value, label, { max = 160, allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const trimmed = value.trim()
  if (!allowEmpty && trimmed.length === 0) fail(`invalid ${label}`)
  if (value.length > max) fail(`invalid ${label}`)
  if (UNSAFE_TEXT.test(value)) fail(`invalid ${label}`)
  return value
}

function stableId(value, label) {
  if (typeof value !== 'string' || !STABLE_ID.test(value)) fail(`invalid ${label}`)
  return value
}

function optionalCount(value, label) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label}`)
  return value
}

function hexField(value, label, length = 16) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const pattern = length === 64 ? HEX64 : HEX16
  if (!pattern.test(value)) fail(`invalid ${label}`)
  return value
}

function profileField(value, label = 'profile') {
  if (!PROFILES.includes(value)) fail(`invalid ${label}`)
  return value
}

function hostKey(host) {
  return JSON.stringify({
    name: host.name,
    version: host.version,
    versionStatus: host.versionStatus,
    runtime: host.runtime ?? null,
    runtimeVersion: host.runtimeVersion ?? null,
    platform: host.platform ?? null,
    architecture: host.architecture ?? null,
    osVersion: host.osVersion ?? null,
  })
}

function helperKey(identity) {
  return JSON.stringify(identity)
}

function normalizeUnavailable(input, label) {
  const unavailable = assertObject(input, label)
  const code = safeText(unavailable.code, `${label} code`, { max: 80 })
  const reason = safeText(unavailable.reason, `${label} reason`, { max: 400 })
  const attemptedRealCalls = optionalCount(
    unavailable.attemptedRealCalls,
    `${label} attemptedRealCalls`,
  )
  if (attemptedRealCalls === null) fail(`invalid ${label} attemptedRealCalls`)
  if (unavailable.claimedResult !== null && unavailable.claimedResult !== undefined) {
    fail(`${label} cannot claim a result`)
  }
  return { code, reason, attemptedRealCalls, claimedResult: null }
}

function normalizeProbe(input, label) {
  const probe = assertObject(input, label)
  const normalized = {
    label: safeText(probe.label, `${label} label`, { max: 120 }),
    targetCatalogProfile: profileField(
      probe.targetCatalogProfile,
      `${label} target catalog profile`,
    ),
    status: probe.status,
    compatible: probe.compatible,
    serverName: safeText(probe.serverName, `${label} server name`, { max: 80 }),
    serverVersion: safeText(probe.serverVersion, `${label} server version`, {
      max: 80,
    }),
    protocolVersion: safeText(probe.protocolVersion, `${label} protocol version`, {
      max: 80,
    }),
    helperBuildIdentity: {
      buildId: hexField(
        assertObject(probe.helperBuildIdentity, `${label} build identity`).buildId,
        `${label} build id`,
      ),
      profile: probe.helperBuildIdentity.profile,
      catalogProfile: null,
      catalogFingerprint: hexField(
        probe.helperBuildIdentity.catalogFingerprint,
        `${label} catalog fingerprint`,
      ),
    },
    expectedCatalogFingerprint: null,
    toolCount: optionalCount(probe.toolCount, `${label} tool count`),
    toolsListWireBytes: optionalCount(
      probe.toolsListWireBytes,
      `${label} tools list wire bytes`,
    ),
    binarySha256: null,
    diagnostic: null,
  }
  if (!['debug', 'release'].includes(normalized.helperBuildIdentity.profile)) {
    fail(`invalid ${label} helper profile`)
  }
  if (
    probe.helperBuildIdentity.catalogProfile !== null &&
    probe.helperBuildIdentity.catalogProfile !== undefined
  ) {
    normalized.helperBuildIdentity.catalogProfile = profileField(
      probe.helperBuildIdentity.catalogProfile,
      `${label} catalog profile`,
    )
  }
  if (!['match', 'drift', 'unavailable'].includes(normalized.status)) {
    fail(`invalid ${label} status`)
  }
  if (typeof normalized.compatible !== 'boolean') {
    fail(`invalid ${label} compatible`)
  }
  if (normalized.toolCount === null) fail(`invalid ${label} tool count`)
  if (probe.expectedCatalogFingerprint !== undefined && probe.expectedCatalogFingerprint !== null) {
    normalized.expectedCatalogFingerprint = hexField(
      probe.expectedCatalogFingerprint,
      `${label} expected catalog fingerprint`,
    )
  }
  if (probe.binarySha256 !== undefined && probe.binarySha256 !== null) {
    normalized.binarySha256 = hexField(probe.binarySha256, `${label} binary sha256`, 64)
  }
  if (probe.diagnostic !== undefined && probe.diagnostic !== null) {
    normalized.diagnostic = safeText(probe.diagnostic, `${label} diagnostic`, {
      max: 300,
    })
  }
  return normalized
}

function normalizeHelperIdentityEvidence(input) {
  if (input === undefined || input === null) return null
  const evidence = assertObject(input, 'helper identity evidence')
  const normalized = {
    capturedAt: null,
    note: null,
    probes: [],
  }
  if (evidence.capturedAt !== undefined && evidence.capturedAt !== null) {
    normalized.capturedAt = safeText(evidence.capturedAt, 'identity capturedAt', {
      max: 80,
    })
  }
  if (evidence.note !== undefined && evidence.note !== null) {
    normalized.note = safeText(evidence.note, 'identity note', { max: 1000 })
  }
  if (!Array.isArray(evidence.probes) || evidence.probes.length === 0) {
    fail('invalid identity probes')
  }
  const seen = new Set()
  normalized.probes = evidence.probes.map((raw, index) => {
    const probe = normalizeProbe(raw, `identity probe ${index}`)
    if (seen.has(probe.label)) fail('duplicate identity probe label')
    seen.add(probe.label)
    return probe
  })
  return normalized
}

function failureAttributionForRun(run) {
  const codes = {}
  let buildConnectionFailures = 0
  let modelFailures = 0
  for (const event of run.events) {
    if (event.errorCode === null || event.errorCode === undefined) continue
    codes[event.errorCode] = (codes[event.errorCode] ?? 0) + 1
    if (BUILD_CONNECTION_SET.has(event.errorCode)) buildConnectionFailures += 1
    else modelFailures += 1
  }
  const sortedCodes = {}
  for (const key of Object.keys(codes).sort()) sortedCodes[key] = codes[key]
  let status = 'none'
  if (buildConnectionFailures > 0) status = 'build-connection'
  else if (modelFailures > 0) status = 'model'
  return {
    status,
    totalFailures: buildConnectionFailures + modelFailures,
    buildConnectionFailures,
    modelFailures,
    codes: sortedCodes,
  }
}

function armFromInput(rawArm, { fixture, briefsDoc, scoringSheet, armIndex }) {
  const arm = assertObject(rawArm, `arm ${armIndex}`)
  const armId = stableId(arm.armId, `arm ${armIndex} id`)
  const profile = profileField(arm.profile, 'arm profile')
  const status = arm.status ?? (arm.document !== undefined ? 'available' : 'unavailable')
  if (!['available', 'unavailable'].includes(status)) fail('invalid arm status')
  let role = null
  if (arm.role !== undefined && arm.role !== null) {
    role = safeText(arm.role, 'arm role', { max: 80 })
  }
  if (status === 'unavailable') {
    if (arm.document !== undefined && arm.document !== null) {
      fail('unavailable arm cannot include a document')
    }
    let requestedModel = arm.requestedModel
    if (requestedModel === undefined && arm.model && typeof arm.model === 'object') {
      requestedModel = arm.model.requestedModel ?? arm.model.id
    }
    requestedModel = safeText(requestedModel, 'requested model', { max: 120 })
    const unavailable = normalizeUnavailable(arm.unavailable, 'unavailable arm')
    return {
      armId,
      role,
      profile,
      status,
      requestedModel,
      model: null,
      document: null,
      report: null,
      unavailable,
    }
  }
  if (arm.unavailable !== undefined && arm.unavailable !== null) {
    fail('available arm cannot include unavailable details')
  }
  const document = assertObject(arm.document, 'arm document')
  const expectedDocumentKind = fixture
    ? 'five-prompt-fixture-run'
    : 'five-prompt-model-run'
  if (document.kind !== expectedDocumentKind) fail('arm document kind mismatch')
  if (fixture && document.synthetic !== true) fail('paired fixture arm must be synthetic')
  if (!fixture && document.synthetic === true) fail('paired model arm cannot be synthetic')
  const report = buildBenchmarkReport(document, { briefsDoc, scoringSheet })
  if (report.reportKind !== (fixture ? 'deterministic-fixture' : 'model-run')) {
    fail('arm report kind mismatch')
  }
  if (report.runs.length === 0) fail('arm has no runs')
  const firstModel = report.runs[0].model
  const modelKey = JSON.stringify(firstModel)
  for (const run of report.runs) {
    if (JSON.stringify(run.model) !== modelKey) fail('arm model mismatch')
    if (run.capabilities.profile !== profile) fail('arm capability profile mismatch')
    if (
      run.helper.catalogProfile !== undefined &&
      run.helper.catalogProfile !== profile
    ) {
      fail('arm helper catalog profile mismatch')
    }
  }
  const firstHost = hostKey(report.runs[0].host)
  const hostConsistent = report.runs.every((run) => hostKey(run.host) === firstHost)
  return {
    armId,
    role,
    profile,
    status,
    requestedModel: null,
    model: firstModel,
    document,
    report,
    unavailable: null,
    hostConsistent,
  }
}

function normalizePairInput(input, { briefsDoc, scoringSheet }) {
  assertObject(input, 'paired input')
  if (input.schemaVersion !== 1) fail('unsupported paired schema')
  const fixture = input.kind === PAIRED_KINDS.fixture
  const modelRun = input.kind === PAIRED_KINDS.modelRun
  if (!fixture && !modelRun) fail('unsupported paired kind')
  if (fixture && input.synthetic !== true) {
    fail('paired fixture must be marked synthetic')
  }
  if (modelRun && input.synthetic === true) fail('paired model run cannot be synthetic')
  if (fixture) {
    for (const arm of input.arms ?? []) {
      if (arm?.status === 'available' && arm?.document?.synthetic !== true) {
        fail('paired fixture arm must be synthetic')
      }
    }
  }
  let fixtureId = null
  if (input.fixtureId !== undefined && input.fixtureId !== null) {
    fixtureId = safeText(input.fixtureId, 'paired fixture id', { max: 120 })
  } else if (fixture) {
    fail('missing paired fixture id')
  }
  let note = null
  if (input.note !== undefined && input.note !== null) {
    note = safeText(input.note, 'paired note', { max: 600 })
  }
  if (!Array.isArray(input.arms) || input.arms.length === 0) {
    fail('invalid paired arms')
  }
  const seenArms = new Set()
  const arms = input.arms.map((rawArt, index) => {
    const arm = armFromInput(rawArt, {
      fixture,
      briefsDoc,
      scoringSheet,
      armIndex: index,
    })
    if (seenArms.has(arm.armId)) fail('duplicate arm id')
    seenArms.add(arm.armId)
    return arm
  })
  const helperIdentityEvidence = normalizeHelperIdentityEvidence(
    input.helperIdentityEvidence,
  )
  const attemptedRealCallsInput = optionalCount(
    input.attemptedRealCalls,
    'paired attemptedRealCalls',
  )
  return {
    fixture,
    fixtureId,
    note,
    arms,
    helperIdentityEvidence,
    attemptedRealCallsInput,
  }
}

function armSummary(arm) {
  if (arm.status === 'unavailable') {
    return {
      armId: arm.armId,
      role: arm.role,
      profile: arm.profile,
      status: 'unavailable',
      model: null,
      requestedModel: arm.requestedModel,
      host: null,
      hostStatus: 'unavailable',
      capabilities: null,
      helper: null,
      helperIdentityConsistent: null,
      toolsListWireBytes: null,
      toolsListWireBytesStatus: 'unavailable',
      summary: null,
      unavailable: arm.unavailable,
      runs: [],
    }
  }
  const report = arm.report
  const firstRun = report.runs[0]
  return {
    armId: arm.armId,
    role: arm.role,
    profile: arm.profile,
    status: 'available',
    model: firstRun.model,
    requestedModel: null,
    host: firstRun.host,
    hostStatus: arm.hostConsistent ? 'consistent' : 'inconsistent',
    capabilities: firstRun.capabilities,
    helper: firstRun.helper,
    helperIdentityConsistent: report.helperIdentity.consistent,
    toolsListWireBytes:
      firstRun.helper.toolsListWireBytes ?? null,
    toolsListWireBytesStatus:
      firstRun.helper.toolsListWireBytes === undefined ? 'unavailable' : 'recorded',
    summary: report.summary,
    unavailable: null,
    runs: report.runs,
  }
}

function numberDelta(fullValue, compactValue, betterWhen, missingReason) {
  if (
    typeof fullValue !== 'number' ||
    typeof compactValue !== 'number' ||
    !Number.isFinite(fullValue) ||
    !Number.isFinite(compactValue)
  ) {
    return {
      status: 'unavailable',
      full: fullValue ?? null,
      compact: compactValue ?? null,
      delta: null,
      outcome: null,
      betterWhen,
      reason: missingReason,
    }
  }
  const delta = compactValue - fullValue
  let outcome = 'unchanged'
  if (delta !== 0) {
    if (betterWhen === 'lower') outcome = delta < 0 ? 'improvement' : 'regression'
    else outcome = delta > 0 ? 'improvement' : 'regression'
  }
  return {
    status: 'measured',
    full: fullValue,
    compact: compactValue,
    delta,
    outcome,
    betterWhen,
    reason: null,
  }
}

function tokenDelta(fullTokens, compactTokens) {
  if (fullTokens.status !== 'measured' || compactTokens.status !== 'measured') {
    return {
      status: 'unavailable',
      full: { ...fullTokens },
      compact: { ...compactTokens },
      deltas: {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
      },
      reason: 'tokens-not-measured-for-both-profiles',
    }
  }
  const fields = ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens']
  const deltas = {}
  for (const field of fields) {
    const left = fullTokens[field]
    const right = compactTokens[field]
    deltas[field] =
      typeof left === 'number' && typeof right === 'number' ? right - left : null
  }
  return {
    status: 'measured',
    full: { ...fullTokens },
    compact: { ...compactTokens },
    deltas,
    reason: null,
  }
}

function spatialDefectDelta(fullDefects, compactDefects) {
  if (fullDefects.status !== 'measured' || compactDefects.status !== 'measured') {
    return {
      status: 'unavailable',
      full: fullDefects.count,
      compact: compactDefects.count,
      fullCount: fullDefects.count,
      compactCount: compactDefects.count,
      countDelta: null,
      delta: null,
      betterWhen: 'lower',
      byKindDelta: {},
      fullByKind: fullDefects.byKind,
      compactByKind: compactDefects.byKind,
      outcome: null,
      reason: 'spatial-defects-unavailable-for-both-profiles',
    }
  }
  const countDelta = compactDefects.count - fullDefects.count
  let outcome = 'unchanged'
  if (countDelta !== 0) outcome = countDelta < 0 ? 'improvement' : 'regression'
  const kinds = [
    ...new Set([
      ...Object.keys(fullDefects.byKind),
      ...Object.keys(compactDefects.byKind),
    ]),
  ].sort()
  const byKindDelta = {}
  for (const kind of kinds) {
    const fullCount = fullDefects.byKind[kind] ?? 0
    const compactCount = compactDefects.byKind[kind] ?? 0
    byKindDelta[kind] = compactCount - fullCount
  }
  return {
    status: 'measured',
    full: fullDefects.count,
    compact: compactDefects.count,
    fullCount: fullDefects.count,
    compactCount: compactDefects.count,
    countDelta,
    delta: countDelta,
    betterWhen: 'lower',
    byKindDelta,
    fullByKind: fullDefects.byKind,
    compactByKind: compactDefects.byKind,
    outcome,
    reason: null,
  }
}

function visualScoreDelta(fullVisual, compactVisual) {
  if (fullVisual.status !== 'scored' || compactVisual.status !== 'scored') {
    return {
      status: 'unavailable',
      fullScore: fullVisual.score,
      compactScore: compactVisual.score,
      delta: null,
      outcome: null,
      betterWhen: 'higher',
      fullStatus: fullVisual.status,
      compactStatus: compactVisual.status,
      reason: 'visual-review-not-scored-for-both-profiles',
    }
  }
  const delta = numberDelta(
    fullVisual.score,
    compactVisual.score,
    'higher',
    'visual-review-not-scored-for-both-profiles',
  )
  return {
    ...delta,
    fullScore: delta.full,
    compactScore: delta.compact,
    fullStatus: fullVisual.status,
    compactStatus: compactVisual.status,
  }
}

function standardizedRenders(sheet, fullRun, compactRun) {
  const fullEvidence = fullRun.metrics.visualScoring.evidence
  const compactEvidence = compactRun.metrics.visualScoring.evidence
  const views = {}
  let matchedViews = 0
  for (const view of sheet.requiredReviews) {
    const full = fullEvidence[view] ?? null
    const compact = compactEvidence[view] ?? null
    let status = 'missing-both'
    let dimensionsMatch = null
    let hashesMatch = null
    if (full !== null && compact !== null) {
      const fullW = full.width ?? null
      const fullH = full.height ?? null
      const compactW = compact.width ?? null
      const compactH = compact.height ?? null
      dimensionsMatch = fullW === compactW && fullH === compactH
      status = dimensionsMatch ? 'matched' : 'dimension-mismatch'
      hashesMatch = full.sha256 === compact.sha256
    } else if (full !== null) {
      status = 'missing-compact'
    } else if (compact !== null) {
      status = 'missing-full'
    }
    if (status === 'matched') matchedViews += 1
    views[view] = {
      full,
      compact,
      status,
      dimensionsMatch,
      hashesMatch,
    }
  }
  let status = 'unavailable'
  if (matchedViews === sheet.requiredReviews.length) status = 'complete'
  else if (Object.values(views).some((view) => view.full !== null || view.compact !== null)) {
    status = 'partial'
  }
  return {
    status,
    matchedViews,
    requiredViews: sheet.requiredReviews.length,
    views,
    note:
      'Matched standardized review views; hashes identify inspectable render artifacts and are never inferred.',
  }
}

function collectIdentityMismatches(fullRun, compactRun, fullArm, compactArm) {
  const mismatches = []
  const add = (kind, code, field, full, compact) => {
    mismatches.push({
      kind,
      code,
      field,
      full: full === undefined ? null : full,
      compact: compact === undefined ? null : compact,
    })
  }
  if (!fullArm.report.helperIdentity.consistent) {
    add('identity-mismatch', 'helper-inconsistent-within-full-arm', 'full.helperIdentity.consistent', false, null)
  }
  if (!compactArm.report.helperIdentity.consistent) {
    add('identity-mismatch', 'helper-inconsistent-within-compact-arm', 'compact.helperIdentity.consistent', null, false)
  }
  if (!fullArm.hostConsistent) {
    add('identity-mismatch', 'host-inconsistent-within-full-arm', 'full.hostConsistent', false, null)
  }
  if (!compactArm.hostConsistent) {
    add('identity-mismatch', 'host-inconsistent-within-compact-arm', 'compact.hostConsistent', null, false)
  }
  if (fullRun.promptSha256 !== compactRun.promptSha256) {
    add('input-mismatch', 'prompt-hash-drift', 'promptSha256', fullRun.promptSha256, compactRun.promptSha256)
  }
  if (fullRun.capabilities.profile !== 'full') {
    add('identity-mismatch', 'full-arm-profile-not-full', 'full.capabilities.profile', fullRun.capabilities.profile, compactRun.capabilities.profile)
  }
  if (compactRun.capabilities.profile !== 'compact') {
    add('identity-mismatch', 'compact-arm-profile-not-compact', 'capabilities.profile', fullRun.capabilities.profile, compactRun.capabilities.profile)
  }
  for (const field of ['id', 'version', 'provider', 'versionStatus']) {
    if (fullRun.model[field] !== compactRun.model[field]) {
      add(
        'version-drift',
        `model-${field}-drift`,
        `model.${field}`,
        fullRun.model[field] ?? null,
        compactRun.model[field] ?? null,
      )
    }
  }
  const fh = fullRun.helper
  const ch = compactRun.helper
  if (fh.catalogProfile === undefined || fh.catalogProfile === null) {
    add('missing-identity', 'full-helper-catalog-profile-missing', 'full.helper.catalogProfile', null, ch.catalogProfile ?? null)
  } else if (fh.catalogProfile !== 'full') {
    add('identity-mismatch', 'full-helper-catalog-profile-mismatch', 'full.helper.catalogProfile', fh.catalogProfile, ch.catalogProfile ?? null)
  }
  if (ch.catalogProfile === undefined || ch.catalogProfile === null) {
    add('missing-identity', 'compact-helper-catalog-profile-missing', 'compact.helper.catalogProfile', fh.catalogProfile ?? null, null)
  } else if (ch.catalogProfile !== 'compact') {
    add('identity-mismatch', 'compact-helper-catalog-profile-mismatch', 'compact.helper.catalogProfile', fh.catalogProfile ?? null, ch.catalogProfile)
  }
  if (fh.profile !== ch.profile) {
    add('identity-mismatch', 'helper-build-profile-drift', 'helper.profile', fh.profile, ch.profile)
  }
  if (fh.binarySha256 === undefined || ch.binarySha256 === undefined) {
    add(
      'missing-identity',
      'helper-binary-sha256-missing',
      'helper.binarySha256',
      fh.binarySha256 ?? null,
      ch.binarySha256 ?? null,
    )
  } else if (fh.binarySha256 !== ch.binarySha256) {
    add(
      'identity-mismatch',
      'helper-binary-sha256-mismatch',
      'helper.binarySha256',
      fh.binarySha256,
      ch.binarySha256,
    )
  }
  if (fh.serverName !== ch.serverName) {
    add('identity-mismatch', 'server-name-mismatch', 'helper.serverName', fh.serverName, ch.serverName)
  }
  if (fh.serverVersion !== ch.serverVersion) {
    add(
      'version-drift',
      'server-version-drift',
      'helper.serverVersion',
      fh.serverVersion,
      ch.serverVersion,
    )
  }
  if (fh.protocolVersion !== ch.protocolVersion) {
    add(
      'version-drift',
      'protocol-version-drift',
      'helper.protocolVersion',
      fh.protocolVersion,
      ch.protocolVersion,
    )
  }
  const hostFields = [
    'name',
    'version',
    'versionStatus',
    'runtime',
    'runtimeVersion',
    'platform',
    'architecture',
    'osVersion',
  ]
  for (const field of hostFields) {
    const left = fullRun.host[field] ?? null
    const right = compactRun.host[field] ?? null
    if (left !== right) {
      const kind =
        field === 'version' || field === 'runtimeVersion' || field === 'osVersion'
          ? 'version-drift'
          : 'identity-mismatch'
      add(kind, `host-${field}-drift`, `host.${field}`, left, right)
    }
  }
  const budgetFields = [
    'status',
    'maxCalls',
    'maxWallMs',
    'maxTokens',
    'maxRequestBytes',
  ]
  for (const field of budgetFields) {
    const left = fullRun.budget[field] ?? null
    const right = compactRun.budget[field] ?? null
    if (left !== right) {
      add('input-mismatch', `budget-${field}-drift`, `budget.${field}`, left, right)
    }
  }
  const stateFields = [
    'projectMode',
    'revision',
    'partCount',
    'groupCount',
    'clipCount',
  ]
  for (const field of stateFields) {
    const left = fullRun.initialState[field] ?? null
    const right = compactRun.initialState[field] ?? null
    if (left !== right) {
      add(
        'input-mismatch',
        `initial-state-${field}-drift`,
        `initialState.${field}`,
        left,
        right,
      )
    }
  }
  return mismatches
}

function pairStatusFor(mismatches, fullAttribution, compactAttribution) {
  const kinds = new Set(mismatches.map((mismatch) => mismatch.kind))
  if (
    fullAttribution.buildConnectionFailures > 0 ||
    compactAttribution.buildConnectionFailures > 0
  ) {
    return 'build-connection-failure'
  }
  if (kinds.has('missing-identity') || kinds.has('identity-mismatch')) {
    return 'identity-mismatch'
  }
  if (kinds.has('version-drift')) return 'version-drift'
  if (kinds.has('input-mismatch')) return 'input-mismatch'
  return 'comparable'
}

function buildPair({ modelId, briefId, fullArm, compactArm, fullRun, compactRun, sheet }) {
  if (!fullRun && !compactRun) return null
  const missingData = []
  if (!fullRun) {
    missingData.push('full-arm-run-missing')
    return {
      modelId,
      briefId,
      status: 'missing-arm',
      comparable: false,
      profileEffectAttributable: false,
      missingData,
      mismatches: [
        {
          kind: 'missing-arm',
          code: 'full-arm-run-missing',
          field: 'full',
          full: null,
          compact: compactRun ? 'present' : null,
        },
      ],
      full: null,
      compact: {
        armId: compactArm?.armId ?? null,
        profile: compactRun.capabilities.profile,
        failureAttribution: failureAttributionForRun(compactRun),
      },
      failureAttribution: {
        full: null,
        compact: failureAttributionForRun(compactRun),
      },
      renders: null,
      deltas: null,
    }
  }
  if (!compactRun) {
    missingData.push('compact-arm-run-missing')
    return {
      modelId,
      briefId,
      status: 'missing-arm',
      comparable: false,
      profileEffectAttributable: false,
      missingData,
      mismatches: [
        {
          kind: 'missing-arm',
          code: 'compact-arm-run-missing',
          field: 'compact',
          full: 'present',
          compact: null,
        },
      ],
      full: {
        armId: fullArm?.armId ?? null,
        profile: fullRun.capabilities.profile,
        failureAttribution: failureAttributionForRun(fullRun),
      },
      compact: null,
      failureAttribution: {
        full: failureAttributionForRun(fullRun),
        compact: null,
      },
      renders: null,
      deltas: null,
    }
  }
  const fullAttribution = failureAttributionForRun(fullRun)
  const compactAttribution = failureAttributionForRun(compactRun)
  const mismatches = collectIdentityMismatches(
    fullRun,
    compactRun,
    fullArm,
    compactArm,
  )
  const status = pairStatusFor(mismatches, fullAttribution, compactAttribution)
  const comparable = status === 'comparable'
  const fullMetrics = fullRun.metrics
  const compactMetrics = compactRun.metrics
  const fullBytes = fullMetrics.bytes.status === 'measured'
  const compactBytes = compactMetrics.bytes.status === 'measured'
  const bytesMeasured = fullBytes && compactBytes
  if (!bytesMeasured) missingData.push('bytes:unavailable')
  if (
    fullMetrics.tokens.status !== 'measured' ||
    compactMetrics.tokens.status !== 'measured'
  ) {
    missingData.push('tokens:unavailable')
  }
  if (
    fullMetrics.visualScoring.status !== 'scored' ||
    compactMetrics.visualScoring.status !== 'scored'
  ) {
    missingData.push(
      `visual-score:${fullMetrics.visualScoring.status}/${compactMetrics.visualScoring.status}`,
    )
  }
  if (
    fullMetrics.checks.status !== 'measured' ||
    compactMetrics.checks.status !== 'measured'
  ) {
    missingData.push(
      `checks:${fullMetrics.checks.status}/${compactMetrics.checks.status}`,
    )
  }
  if (
    fullMetrics.spatialDefects.status !== 'measured' ||
    compactMetrics.spatialDefects.status !== 'measured'
  ) {
    missingData.push('spatial-defects:unavailable')
  }
  const renders = standardizedRenders(sheet, fullRun, compactRun)
  for (const view of sheet.requiredReviews) {
    if (renders.views[view].status !== 'matched') {
      missingData.push(`render:${view}:${renders.views[view].status}`)
    }
  }
  if (fullAttribution.buildConnectionFailures > 0) {
    missingData.push('full:build-connection-failure')
  }
  if (compactAttribution.buildConnectionFailures > 0) {
    missingData.push('compact:build-connection-failure')
  }
  let deltas = null
  if (comparable) {
    const completionFull = fullMetrics.completion.completed ? 1 : 0
    const completionCompact = compactMetrics.completion.completed ? 1 : 0
    const fullPass = fullMetrics.checks.counts.pass
    const compactPass = compactMetrics.checks.counts.pass
    const fullRequest = bytesMeasured ? fullMetrics.bytes.requestBytes : null
    const compactRequest = bytesMeasured ? compactMetrics.bytes.requestBytes : null
    const fullResponse = bytesMeasured ? fullMetrics.bytes.responseBytes : null
    const compactResponse = bytesMeasured ? compactMetrics.bytes.responseBytes : null
    const fullPayload =
      bytesMeasured && fullRequest !== null && fullResponse !== null
        ? fullRequest + fullResponse
        : null
    const compactPayload =
      bytesMeasured && compactRequest !== null && compactResponse !== null
        ? compactRequest + compactResponse
        : null
    const fullDuration =
      fullMetrics.time.status === 'measured' || fullMetrics.time.durationMs !== null
        ? fullMetrics.time.durationMs
        : null
    const compactDuration =
      compactMetrics.time.status === 'measured' || compactMetrics.time.durationMs !== null
        ? compactMetrics.time.durationMs
        : null
    deltas = {
      completion: {
        status: 'measured',
        full: fullMetrics.completion.completed,
        compact: compactMetrics.completion.completed,
        delta: completionCompact - completionFull,
        outcome:
          completionCompact === completionFull
            ? 'unchanged'
            : completionCompact > completionFull
              ? 'improvement'
              : 'regression',
        betterWhen: 'higher',
        reason: null,
      },
      invalidCalls: numberDelta(
        fullMetrics.invalidCalls,
        compactMetrics.invalidCalls,
        'lower',
        'invalid-calls-unavailable',
      ),
      retries: numberDelta(
        fullMetrics.retries,
        compactMetrics.retries,
        'lower',
        'retries-unavailable',
      ),
      requestBytes: bytesMeasured
        ? numberDelta(fullRequest, compactRequest, 'lower', 'bytes-unavailable')
        : {
            status: 'unavailable',
            full: fullRequest,
            compact: compactRequest,
            delta: null,
            outcome: null,
            betterWhen: 'lower',
            reason: 'bytes-unavailable',
          },
      responseBytes: bytesMeasured
        ? numberDelta(fullResponse, compactResponse, 'lower', 'bytes-unavailable')
        : {
            status: 'unavailable',
            full: fullResponse,
            compact: compactResponse,
            delta: null,
            outcome: null,
            betterWhen: 'lower',
            reason: 'bytes-unavailable',
          },
      payloadBytes: bytesMeasured
        ? numberDelta(fullPayload, compactPayload, 'lower', 'bytes-unavailable')
        : {
            status: 'unavailable',
            full: fullPayload,
            compact: compactPayload,
            delta: null,
            outcome: null,
            betterWhen: 'lower',
            reason: 'bytes-unavailable',
          },
      durationMs: numberDelta(
        fullMetrics.time.durationMs,
        compactMetrics.time.durationMs,
        'lower',
        'duration-unavailable',
      ),
      tokenCost: {
        status: 'unavailable',
        full: null,
        compact: null,
        delta: null,
        outcome: null,
        reason: 'provider-token-pricing-not-recorded',
      },
      tokens: tokenDelta(fullMetrics.tokens, compactMetrics.tokens),
      spatialDefects: spatialDefectDelta(
        fullMetrics.spatialDefects,
        compactMetrics.spatialDefects,
      ),
      visualScore: visualScoreDelta(
        fullMetrics.visualScoring,
        compactMetrics.visualScoring,
      ),
      checkPasses: numberDelta(
        fullMetrics.checks.status === 'measured' ? fullPass : null,
        compactMetrics.checks.status === 'measured' ? compactPass : null,
        'higher',
        'checks-unavailable',
      ),
    }
  } else {
    missingData.push(`not-attributable-to-profile:${status}`)
  }
  return {
    modelId,
    briefId,
    status,
    comparable,
    profileEffectAttributable: comparable,
    missingData,
    mismatches,
    full: {
      armId: fullArm?.armId ?? null,
      profile: fullRun.capabilities.profile,
      helper: fullRun.helper,
      host: fullRun.host,
      capabilities: fullRun.capabilities,
      failureAttribution: fullAttribution,
      metrics: {
        calls: fullMetrics.calls,
        invalidCalls: fullMetrics.invalidCalls,
        retries: fullMetrics.retries,
        completion: fullMetrics.completion,
        bytes: fullMetrics.bytes,
        tokens: fullMetrics.tokens,
        spatialDefects: fullMetrics.spatialDefects,
        checks: fullMetrics.checks,
        visualScoring: fullMetrics.visualScoring,
        time: fullMetrics.time,
      },
    },
    compact: {
      armId: compactArm?.armId ?? null,
      profile: compactRun.capabilities.profile,
      helper: compactRun.helper,
      host: compactRun.host,
      capabilities: compactRun.capabilities,
      failureAttribution: compactAttribution,
      metrics: {
        calls: compactMetrics.calls,
        invalidCalls: compactMetrics.invalidCalls,
        retries: compactMetrics.retries,
        completion: compactMetrics.completion,
        bytes: compactMetrics.bytes,
        tokens: compactMetrics.tokens,
        spatialDefects: compactMetrics.spatialDefects,
        checks: compactMetrics.checks,
        visualScoring: compactMetrics.visualScoring,
        time: compactMetrics.time,
      },
    },
    failureAttribution: {
      full: fullAttribution,
      compact: compactAttribution,
    },
    renders,
    deltas,
  }
}

function collectOutcomes(pairs) {
  const improvements = []
  const regressions = []
  for (const pair of pairs) {
    if (!pair.comparable || pair.deltas === null) continue
    for (const [metric, delta] of Object.entries(pair.deltas)) {
      if (delta.outcome === 'improvement') {
        improvements.push({
          modelId: pair.modelId,
          briefId: pair.briefId,
          metric,
          full: delta.full,
          compact: delta.compact,
          delta: delta.delta,
          betterWhen: delta.betterWhen,
        })
      } else if (delta.outcome === 'regression') {
        regressions.push({
          modelId: pair.modelId,
          briefId: pair.briefId,
          metric,
          full: delta.full,
          compact: delta.compact,
          delta: delta.delta,
          betterWhen: delta.betterWhen,
        })
      }
    }
  }
  const order = (left, right) =>
    `${left.modelId}|${left.briefId}|${left.metric}`.localeCompare(
      `${right.modelId}|${right.briefId}|${right.metric}`,
    )
  improvements.sort(order)
  regressions.sort(order)
  return { improvements, regressions }
}

function aggregateModelDeltas(pairs, metricKeys) {
  const comparable = pairs.filter((pair) => pair.comparable && pair.deltas !== null)
  const sums = {}
  for (const metric of metricKeys) {
    if (comparable.length === 0) {
      sums[metric] = {
        status: 'unavailable',
        delta: null,
        pairsMeasured: 0,
        pairsTotal: 0,
      }
      continue
    }
    const measured = comparable.filter(
      (pair) => pair.deltas[metric]?.status === 'measured',
    )
    if (measured.length !== comparable.length) {
      sums[metric] = {
        status: 'unavailable',
        delta: null,
        pairsMeasured: measured.length,
        pairsTotal: comparable.length,
      }
    } else {
      sums[metric] = {
        status: 'measured',
        delta: measured.reduce((sum, pair) => sum + pair.deltas[metric].delta, 0),
        pairsMeasured: measured.length,
        pairsTotal: comparable.length,
      }
    }
  }
  return sums
}

function helperIdentitySummary(availableArms, runs, pairs, probes) {
  const byProfile = { full: [], compact: [] }
  const fullKeys = new Map()
  const compactKeys = new Map()
  for (const run of runs) {
    const profile = run.capabilities.profile
    if (!byProfile[profile]) continue
    const identity = {
      buildId: run.helper.buildId,
      profile: run.helper.profile,
      catalogProfile: run.helper.catalogProfile ?? null,
      catalogFingerprint: run.helper.catalogFingerprint,
      schemaFingerprint: run.helper.schemaFingerprint,
      serverName: run.helper.serverName,
      serverVersion: run.helper.serverVersion,
      protocolVersion: run.helper.protocolVersion,
      binarySha256: run.helper.binarySha256 ?? null,
      toolsListWireBytes: run.helper.toolsListWireBytes ?? null,
      verified: run.helper.verified,
    }
    const key = helperKey(identity)
    const map = profile === 'full' ? fullKeys : compactKeys
    if (!map.has(key)) {
      map.set(key, identity)
      byProfile[profile].push(identity)
    }
  }
  const fullIdentities = byProfile.full
  const compactIdentities = byProfile.compact
  const shas = new Set()
  let missingBinary = false
  for (const identity of [...fullIdentities, ...compactIdentities]) {
    if (identity.binarySha256 === null) missingBinary = true
    else shas.add(identity.binarySha256)
  }
  let sharedBinaryAcrossProfiles = null
  if (fullIdentities.length > 0 && compactIdentities.length > 0) {
    sharedBinaryAcrossProfiles = !missingBinary && shas.size === 1
  }
  const hostKeys = new Set()
  for (const arm of availableArms) {
    for (const run of arm.report.runs) hostKeys.add(hostKey(run.host))
  }
  const versionKeys = new Set()
  for (const identity of [...fullIdentities, ...compactIdentities]) {
    versionKeys.add(
      JSON.stringify({
        serverVersion: identity.serverVersion,
        protocolVersion: identity.protocolVersion,
      }),
    )
  }
  const versionAlignedAcrossProfiles =
    fullIdentities.length > 0 && compactIdentities.length > 0
      ? versionKeys.size === 1
      : null
  const issues = []
  for (const pair of pairs) {
    for (const mismatch of pair.mismatches) {
      if (
        mismatch.kind === 'identity-mismatch' ||
        mismatch.kind === 'missing-identity' ||
        mismatch.kind === 'version-drift'
      ) {
        issues.push({
          modelId: pair.modelId,
          briefId: pair.briefId,
          ...mismatch,
        })
      }
    }
  }
  return {
    profiles: byProfile,
    runCount: runs.length,
    allRunsVerified:
      runs.length === 0 ? null : runs.every((run) => run.helper.verified === true),
    binaryEvidencePresent:
      runs.length === 0 ? null : !missingBinary && shas.size > 0,
    sharedBinaryAcrossProfiles,
    hostConsistentAcrossRuns:
      runs.length === 0 ? null : hostKeys.size === 1,
    versionAlignedAcrossProfiles,
    wireBytesByProfile: {
      full: fullIdentities.map((identity) => identity.toolsListWireBytes),
      compact: compactIdentities.map((identity) => identity.toolsListWireBytes),
    },
    issues,
    probes,
  }
}

function modelSummaries({ arms, pairs, fixture }) {
  const summaries = []
  const availableModels = []
  const seenModel = new Set()
  for (const arm of arms) {
    if (arm.status !== 'available') continue
    const id = arm.report.runs[0].model.id
    if (!seenModel.has(id)) {
      seenModel.add(id)
      availableModels.push(id)
    }
  }
  const metricKeys = [
    'completion',
    'invalidCalls',
    'retries',
    'requestBytes',
    'responseBytes',
    'payloadBytes',
    'durationMs',
    'spatialDefects',
    'visualScore',
    'checkPasses',
  ]
  for (const modelId of availableModels) {
    const modelArms = arms.filter(
      (arm) =>
        arm.status === 'available' && arm.report.runs[0].model.id === modelId,
    )
    const modelPairs = pairs.filter((pair) => pair.modelId === modelId)
    const comparablePairs = modelPairs.filter((pair) => pair.comparable)
    const improvements = []
    const regressions = []
    for (const pair of comparablePairs) {
      if (!pair.deltas) continue
      for (const [metric, delta] of Object.entries(pair.deltas)) {
        if (delta.outcome === 'improvement') improvements.push({ briefId: pair.briefId, metric })
        if (delta.outcome === 'regression') regressions.push({ briefId: pair.briefId, metric })
      }
    }
    const unavailableArms = arms
      .filter((arm) => arm.status === 'unavailable' && arm.role !== null)
      .filter((arm) => {
        const modelArm = modelArms[0]
        return modelArm?._requestedModelMatch === arm.requestedModel
      })
    void unavailableArms
    summaries.push({
      modelId,
      model: modelArms[0].report.runs[0].model,
      roles: [...new Set(modelArms.map((arm) => arm.role).filter(Boolean))].sort(),
      status:
        comparablePairs.length === modelPairs.length &&
        modelPairs.length === BRIEF_IDS.length
          ? 'recorded'
          : comparablePairs.length > 0
            ? 'partial'
            : 'not-comparable',
      synthetic: fixture,
      sampleSize: {
        briefsRequested: BRIEF_IDS.length,
        pairsTotal: modelPairs.length,
        pairsComparable: comparablePairs.length,
        fullRuns: modelArms
          .filter((arm) => arm.profile === 'full')
          .reduce((sum, arm) => sum + arm.report.runs.length, 0),
        compactRuns: modelArms
          .filter((arm) => arm.profile === 'compact')
          .reduce((sum, arm) => sum + arm.report.runs.length, 0),
      },
      aggregateDeltas: aggregateModelDeltas(modelPairs, metricKeys),
      improvements,
      regressions,
      arms: modelArms.map((arm) => ({
        armId: arm.armId,
        profile: arm.profile,
        status: arm.status,
        model: arm.report.runs[0].model,
        runCount: arm.report.runs.length,
        helperIdentityConsistent: arm.report.helperIdentity.consistent,
        hostConsistent: arm.hostConsistent,
      })),
    })
  }
  const unavailableGroups = new Map()
  for (const arm of arms) {
    if (arm.status !== 'unavailable') continue
    const key = `${arm.requestedModel}|${arm.role ?? ''}`
    if (!unavailableGroups.has(key)) {
      unavailableGroups.set(key, {
        requestedModel: arm.requestedModel,
        roles: [],
        arms: [],
        unavailable: arm.unavailable,
      })
    }
    const group = unavailableGroups.get(key)
    if (arm.role && !group.roles.includes(arm.role)) group.roles.push(arm.role)
    group.arms.push({
      armId: arm.armId,
      profile: arm.profile,
      status: 'unavailable',
      attemptedRealCalls: arm.unavailable.attemptedRealCalls,
    })
  }
  for (const group of unavailableGroups.values()) {
    summaries.push({
      modelId: null,
      model: null,
      requestedModel: group.requestedModel,
      roles: group.roles.sort(),
      status: 'unavailable',
      synthetic: fixture,
      sampleSize: {
        briefsRequested: BRIEF_IDS.length,
        pairsTotal: 0,
        pairsComparable: 0,
        fullRuns: 0,
        compactRuns: 0,
      },
      aggregateDeltas: null,
      improvements: [],
      regressions: [],
      arms: group.arms,
      unavailable: group.unavailable,
    })
  }
  return summaries
}

export function buildPairedReport(input, { briefsDoc, scoringSheet } = {}) {
  const briefs = briefsDoc ?? loadBenchmarkFixtures().briefs
  const sheet = scoringSheet ?? loadBenchmarkFixtures().scoring
  validateBriefs(briefs)
  validateScoringSheet(sheet, briefs)
  const normalized = normalizePairInput(input, { briefsDoc: briefs, scoringSheet: sheet })
  const arms = normalized.arms
  const availableArms = arms.filter((arm) => arm.status === 'available')
  const unavailableArms = arms.filter((arm) => arm.status === 'unavailable')
  const allRuns = availableArms.flatMap((arm) => arm.report.runs)
  const runMap = new Map()
  for (const arm of availableArms) {
    for (const run of arm.report.runs) {
      const key = `${run.model.id}|${run.briefId}|${run.capabilities.profile}`
      if (runMap.has(key)) fail('duplicate paired run')
      runMap.set(key, { arm, run })
    }
  }
  const modelIds = []
  for (const arm of availableArms) {
    const id = arm.report.runs[0].model.id
    if (!modelIds.includes(id)) modelIds.push(id)
  }
  const pairs = []
  for (const modelId of modelIds) {
    for (const briefId of BRIEF_IDS) {
      const fullEntry = runMap.get(`${modelId}|${briefId}|full`)
      const compactEntry = runMap.get(`${modelId}|${briefId}|compact`)
      if (!fullEntry && !compactEntry) continue
      const pair = buildPair({
        modelId,
        briefId,
        fullArm: fullEntry?.arm ?? null,
        compactArm: compactEntry?.arm ?? null,
        fullRun: fullEntry?.run ?? null,
        compactRun: compactEntry?.run ?? null,
        sheet,
      })
      if (pair) pairs.push(pair)
    }
  }
  const { improvements, regressions } = collectOutcomes(pairs)
  const comparablePairs = pairs.filter((pair) => pair.comparable)
  const pairsRequested = modelIds.length * BRIEF_IDS.length
  const missingPairs = pairs.filter((pair) => pair.status !== 'comparable')
  const missingData = []
  if (normalized.fixture && modelIds.length > 0) {
    // Fixture data never stands in for real Terra runs.
    missingData.push('real-model-runs:not-captured')
  }
  for (const arm of unavailableArms) {
    missingData.push(
      `arm-unavailable:${arm.armId}:${arm.unavailable.code}:${arm.unavailable.reason}`,
    )
  }
  for (const pair of missingPairs) {
    for (const entry of pair.missingData) {
      missingData.push(`pair:${pair.modelId}:${pair.briefId}:${entry}`)
    }
  }
  for (const pair of comparablePairs) {
    for (const entry of pair.missingData) {
      missingData.push(`pair:${pair.modelId}:${pair.briefId}:${entry}`)
    }
  }
  const uniqueMissing = [...new Set(missingData)]
  const attemptsFromUnavailable = unavailableArms.reduce(
    (sum, arm) => sum + arm.unavailable.attemptedRealCalls,
    0,
  )
  let attemptedRealCalls
  if (normalized.fixture) attemptedRealCalls = 0
  else if (normalized.attemptedRealCallsInput !== null) {
    attemptedRealCalls = normalized.attemptedRealCallsInput
  } else if (availableArms.length === 0) {
    attemptedRealCalls = attemptsFromUnavailable
  } else {
    attemptedRealCalls = allRuns.length
  }
  let evidenceStatus
  if (normalized.fixture) evidenceStatus = 'synthetic-fixture'
  else if (comparablePairs.length === 0) evidenceStatus = 'unavailable'
  else if (comparablePairs.length === pairs.length && pairs.length === pairsRequested) {
    evidenceStatus = 'real-evidence'
  } else evidenceStatus = 'partial-real-evidence'
  const summaries = modelSummaries({
    arms,
    pairs,
    fixture: normalized.fixture,
  })
  const realModelCalls = {
    status: normalized.fixture
      ? 'synthetic-fixture'
      : availableArms.length === 0
        ? 'unavailable'
        : 'recorded',
    attemptedRealCalls,
    synthetic: normalized.fixture,
    note: normalized.fixture
      ? 'Deterministic synthetic fixture; never counted as a Terra or stronger-model run.'
      : availableArms.length === 0
        ? 'No real model calls were captured; unavailable arms claim no result.'
        : 'Real run evidence captured from configured model sessions.',
  }
  const report = {
    schemaVersion: 1,
    kind: PAIRED_KINDS.report,
    reportKind: normalized.fixture ? 'deterministic-fixture' : 'paired-model-run',
    synthetic: normalized.fixture,
    fixtureId: normalized.fixtureId,
    source: normalized.fixtureId,
    note: normalized.note,
    evidenceStatus,
    realModelCalls,
    briefs: {
      id: briefs.id,
      source: 'five-prompt-briefs.json',
      count: briefs.briefs.length,
      ids: [...BRIEF_IDS],
    },
    scoring: {
      id: sheet.id,
      source: 'five-prompt-scoring.json',
      criteria: sheet.criteria.map((criterion) => criterion.id),
      requiredReviews: [...sheet.requiredReviews],
    },
    helperIdentity: helperIdentitySummary(
      availableArms,
      allRuns,
      pairs,
      normalized.helperIdentityEvidence,
    ),
    arms: arms.map(armSummary),
    pairs,
    modelSummaries: summaries,
    sampleSize: {
      modelsAvailable: modelIds.length,
      modelsUnavailable: unavailableArms.length,
      armCount: arms.length,
      armsAvailable: availableArms.length,
      armsUnavailable: unavailableArms.length,
      pairsRequested,
      pairsTotal: pairs.length,
      pairsComplete: pairs.filter(
        (pair) => pair.status !== 'missing-arm',
      ).length,
      pairsComparable: comparablePairs.length,
      fullRuns: allRuns.filter((run) => run.capabilities.profile === 'full').length,
      compactRuns: allRuns.filter((run) => run.capabilities.profile === 'compact').length,
      repeatedSamplesPerCell: 1,
      note:
        'One paired run per model x brief x profile; no repeated samples, so deltas are descriptive while comparable.',
    },
    missingData: uniqueMissing,
    summary: {
      pairsTotal: pairs.length,
      pairsComparable: comparablePairs.length,
      pairsNotComparable: missingPairs.length,
      improvements,
      regressions,
      improvementCount: improvements.length,
      regressionCount: regressions.length,
      buildConnectionFailurePairs: pairs.filter(
        (pair) => pair.status === 'build-connection-failure',
      ).length,
      identityMismatchPairs: pairs.filter(
        (pair) => pair.status === 'identity-mismatch',
      ).length,
      versionDriftPairs: pairs.filter((pair) => pair.status === 'version-drift').length,
      missingArmPairs: pairs.filter((pair) => pair.status === 'missing-arm').length,
      claimedWin: null,
      claimPolicy:
        'Deltas list measured improvements and regressions only; synthetic fixtures never count as real model runs and no win is claimed without real paired evidence.',
    },
  }
  return report
}

function formatMaybe(value) {
  return value === null || value === undefined ? 'unavailable' : String(value)
}

export function formatPairedReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `evidence-status: ${report.evidenceStatus}`,
    `attempted-real-calls: ${report.realModelCalls.attemptedRealCalls}`,
    `pairs: ${report.summary.pairsTotal}`,
    `comparable-pairs: ${report.summary.pairsComparable}`,
    `improvements: ${report.summary.improvementCount}`,
    `regressions: ${report.summary.regressionCount}`,
    `build-connection-failure-pairs: ${report.summary.buildConnectionFailurePairs}`,
    `identity-mismatch-pairs: ${report.summary.identityMismatchPairs}`,
    `version-drift-pairs: ${report.summary.versionDriftPairs}`,
    `helper-shared-binary: ${formatMaybe(report.helperIdentity.sharedBinaryAcrossProfiles)}`,
    `helper-version-aligned: ${formatMaybe(report.helperIdentity.versionAlignedAcrossProfiles)}`,
    `claimed-win: ${formatMaybe(report.summary.claimedWin)}`,
  ]
  for (const pair of report.pairs) {
    const deltas = pair.deltas
    const compactDelta = (metric) =>
      deltas?.[metric]?.status === 'measured'
        ? `${deltas[metric].delta} (${deltas[metric].outcome})`
        : 'unavailable'
    lines.push(
      `pair ${pair.modelId} ${pair.briefId}: status=${pair.status} ` +
        `completion=${compactDelta('completion')} ` +
        `invalid-calls=${compactDelta('invalidCalls')} ` +
        `retries=${compactDelta('retries')} ` +
        `request-bytes=${compactDelta('requestBytes')} ` +
        `response-bytes=${compactDelta('responseBytes')} ` +
        `spatial-defects=${compactDelta('spatialDefects')} ` +
        `visual-score=${compactDelta('visualScore')} ` +
        `token-cost=unavailable ` +
        `renders=${pair.renders?.status ?? 'unavailable'}`,
    )
  }
  for (const summary of report.modelSummaries) {
    if (summary.status === 'unavailable') {
      lines.push(
        `model ${summary.requestedModel}: status=unavailable attempted-real-calls=${summary.unavailable.attemptedRealCalls} reason-code=${summary.unavailable.code}`,
      )
    } else {
      lines.push(
        `model ${summary.modelId}: status=${summary.status} comparable=${summary.sampleSize.pairsComparable}/${summary.sampleSize.pairsTotal} improvements=${summary.improvements.length} regressions=${summary.regressions.length}`,
      )
    }
  }
  return lines.join('\n')
}

function probeResultError(message) {
  return {
    ok: false,
    error: message,
  }
}

function validProbeLines(input, label) {
  if (typeof input !== 'string' || input.length === 0) fail(`invalid ${label}`)
  return input.split(/\r?\n/).filter((line) => line.trim().length > 0)
}

/**
 * Probe one helper process directly over stdio: initialize build identity,
 * server version, tools/list tool count and raw tools/list response wire
 * bytes, plus the helper binary SHA-256.
 */
export async function probeHelperIdentity({
  helper,
  helperArgs = [],
  label = 'helper',
  targetCatalogProfile = 'full',
  expectedCatalogFingerprint = null,
  timeoutMs = 5000,
  protocolVersion = '2025-11-25',
  spawnImpl = spawn,
  readFileImpl = readFileSync,
} = {}) {
  if (typeof helper !== 'string' || helper.trim().length === 0) {
    fail('invalid helper path')
  }
  const safeLabel = safeText(label, 'probe label', { max: 120 })
  profileField(targetCatalogProfile, 'target catalog profile')
  if (!Array.isArray(helperArgs) || helperArgs.some((arg) => typeof arg !== 'string')) {
    fail('invalid helper args')
  }
  if (expectedCatalogFingerprint !== null) {
    hexField(expectedCatalogFingerprint, 'expected catalog fingerprint')
  }
  let binarySha256 = null
  if (existsSync(helper)) {
    binarySha256 = createHash('sha256').update(readFileImpl(helper)).digest('hex')
  }
  const child = spawnImpl(helper, helperArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = new Map()
  let rawLines = []
  let buffer = ''
  let stderr = ''
  const result = await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // Process already ended.
      }
      resolve(value)
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: 'probe-timeout' }),
      timeoutMs,
    )
    child.on('error', () => finish({ ok: false, error: 'probe-spawn-failed' }))
    child.on('close', () => {
      if (!settled) finish({ ok: true, responses, rawLines, stderr })
    })
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
    }
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let index = buffer.indexOf('\n')
        while (index !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, '')
          buffer = buffer.slice(index + 1)
          if (line.trim().length > 0) {
            rawLines.push(line)
            try {
              const parsed = JSON.parse(line)
              if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
                responses.set(parsed.id, { line, message: parsed })
              }
              if (parsed?.id === 1) {
                writeFrame(child, {
                  jsonrpc: '2.0',
                  method: 'notifications/initialized',
                  params: {},
                })
                writeFrame(child, {
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/list',
                  params: {},
                })
              }
              if (parsed?.id === 2) {
                finish({ ok: true, responses, rawLines, stderr })
              }
            } catch {
              // Ignore non-JSON diagnostic noise; responses are matched by id.
            }
          }
          index = buffer.indexOf('\n')
        }
      })
    }
    if (child.stdin) {
      child.stdin.on('error', () => {})
      writeFrame(child, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'five-prompt-paired-probe', version: '1' },
        },
      })
    }
  })
  if (!result.ok) return probeResultError(result.error)
  const init = result.responses.get(1)
  const tools = result.responses.get(2)
  if (!init || !tools) return probeResultError('probe-missing-response')
  const initResult = init.message?.result
  const toolsResult = tools.message?.result
  if (!initResult || !toolsResult) return probeResultError('probe-missing-result')
  const serverName = initResult.serverInfo?.name
  const serverVersion = initResult.serverInfo?.version
  const protocol = initResult.protocolVersion
  if (
    typeof serverName !== 'string' ||
    typeof serverVersion !== 'string' ||
    typeof protocol !== 'string'
  ) {
    return probeResultError('probe-invalid-initialize')
  }
  const rawIdentity = initResult._meta?.['modler/buildIdentity']
  if (!rawIdentity || typeof rawIdentity !== 'object') {
    return probeResultError('probe-missing-build-identity')
  }
  const buildId = rawIdentity.buildId
  const helperProfile = rawIdentity.profile
  const catalogFingerprint = rawIdentity.catalogFingerprint
  const catalogProfile = rawIdentity.catalogProfile ?? null
  if (
    typeof buildId !== 'string' ||
    !HEX16.test(buildId) ||
    !['debug', 'release'].includes(helperProfile) ||
    typeof catalogFingerprint !== 'string' ||
    !HEX16.test(catalogFingerprint) ||
    (catalogProfile !== null && !PROFILES.includes(catalogProfile))
  ) {
    return probeResultError('probe-invalid-build-identity')
  }
  const toolList = Array.isArray(toolsResult.tools) ? toolsResult.tools : null
  if (!toolList) return probeResultError('probe-invalid-tools-list')
  const toolNames = toolList
    .map((tool) => (typeof tool?.name === 'string' ? tool.name : null))
    .filter((name) => name !== null)
  const issues = []
  if (catalogProfile === null) issues.push('catalog-profile-missing')
  else if (catalogProfile !== targetCatalogProfile) issues.push('catalog-profile-drift')
  if (
    expectedCatalogFingerprint !== null &&
    catalogFingerprint !== expectedCatalogFingerprint
  ) {
    issues.push('catalog-fingerprint-drift')
  }
  const compatible = issues.length === 0
  return {
    ok: true,
    label: safeLabel,
    targetCatalogProfile,
    status: compatible ? 'match' : 'drift',
    compatible,
    serverName,
    serverVersion,
    protocolVersion: protocol,
    helperBuildIdentity: {
      buildId,
      profile: helperProfile,
      catalogProfile,
      catalogFingerprint,
    },
    expectedCatalogFingerprint,
    toolCount: toolNames.length,
    toolsListWireBytes: Buffer.byteLength(tools.line, 'utf8'),
    binarySha256,
    issues,
    diagnostic: compatible
      ? 'helper initialize identity matches target catalog profile'
      : `helper probe issues: ${issues.join(', ')}`,
  }
}

function writeFrame(child, value) {
  if (!child.stdin || child.stdin.destroyed) return
  try {
    child.stdin.write(`${JSON.stringify(value)}\n`)
  } catch {
    // Child exited before write; close handler reports the failure.
  }
}

export function parseArgs(argv) {
  const options = {
    example: false,
    paired: null,
    checkFixtures: false,
    probe: null,
    out: null,
    label: 'helper',
    catalogProfile: 'full',
    expectedCatalogFingerprint: null,
    helperArgs: [],
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--example') {
      options.example = true
      continue
    }
    if (arg === '--check-fixtures') {
      options.checkFixtures = true
      continue
    }
    if (
      arg === '--paired' ||
      arg === '--out' ||
      arg === '--probe' ||
      arg === '--label' ||
      arg === '--catalog-profile' ||
      arg === '--expected-catalog-fingerprint' ||
      arg === '--helper-arg'
    ) {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--paired') options.paired = value
      if (arg === '--out') options.out = value
      if (arg === '--probe') options.probe = value
      if (arg === '--label') options.label = value
      if (arg === '--catalog-profile') {
        if (!PROFILES.includes(value)) throw new Error('invalid catalog profile')
        options.catalogProfile = value
      }
      if (arg === '--expected-catalog-fingerprint') {
        if (!HEX16.test(value)) throw new Error('invalid expected catalog fingerprint')
        options.expectedCatalogFingerprint = value
      }
      if (arg === '--helper-arg') options.helperArgs.push(value)
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/five-prompt-paired.mjs ' +
  '(--example | --paired <input.json> | --check-fixtures | ' +
  '--probe <helper> [--label <name>] [--catalog-profile full|compact] ' +
  '[--helper-arg <arg>]... [--expected-catalog-fingerprint <hex16>]) ' +
  '[--out <report.json>]'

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

function reportsEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export async function runMain(argv, io = { stdout: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  const modes = [
    options.example,
    options.paired !== null,
    options.checkFixtures,
    options.probe !== null,
  ].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error(
      'choose exactly one of --example, --paired, --check-fixtures or --probe',
    )
  }
  if (options.probe !== null) {
    const probe = await probeHelperIdentity({
      helper: options.probe,
      helperArgs: options.helperArgs,
      label: options.label,
      targetCatalogProfile: options.catalogProfile,
      expectedCatalogFingerprint: options.expectedCatalogFingerprint,
    })
    const text = `${JSON.stringify(probe, null, 2)}\n`
    io.stdout.write(text)
    if (options.out !== null) {
      try {
        await writeFile(options.out, text, 'utf8')
      } catch {
        throw new Error('could not write probe file')
      }
    }
    return probe.ok === true ? 0 : 1
  }
  const fixtures = loadBenchmarkFixtures()
  if (options.checkFixtures) {
    const fixtureInput = await readJsonFile(
      DEFAULT_PAIRED_FIXTURE_PATH,
      'could not read paired fixture file',
    )
    const fixtureReport = buildPairedReport(fixtureInput, {
      briefsDoc: fixtures.briefs,
      scoringSheet: fixtures.scoring,
    })
    const sampleReport = await readJsonFile(
      DEFAULT_PAIRED_SAMPLE_REPORT_PATH,
      'could not read paired sample report',
    )
    const fixtureMatches = reportsEqual(fixtureReport, sampleReport)
    const unavailableInput = await readJsonFile(
      DEFAULT_PAIRED_UNAVAILABLE_INPUT_PATH,
      'could not read paired unavailable input',
    )
    const unavailableReport = buildPairedReport(unavailableInput, {
      briefsDoc: fixtures.briefs,
      scoringSheet: fixtures.scoring,
    })
    const publishedReport = await readJsonFile(
      DEFAULT_PAIRED_REPORT_PATH,
      'could not read paired report',
    )
    const unavailableMatches = reportsEqual(unavailableReport, publishedReport)
    io.stdout.write(
      [
        `fixture-sample: ${fixtureMatches ? 'match' : 'drift'}`,
        `fixture-evidence-status: ${fixtureReport.evidenceStatus}`,
        `fixture-improvements: ${fixtureReport.summary.improvementCount}`,
        `fixture-regressions: ${fixtureReport.summary.regressionCount}`,
        `unavailable-report: ${unavailableMatches ? 'match' : 'drift'}`,
        `unavailable-evidence-status: ${unavailableReport.evidenceStatus}`,
        `unavailable-attempted-real-calls: ${unavailableReport.realModelCalls.attemptedRealCalls}`,
      ].join('\n') + '\n',
    )
    if (!fixtureMatches || !unavailableMatches) return 1
    return 0
  }
  let input
  if (options.example) {
    input = await readJsonFile(
      DEFAULT_PAIRED_FIXTURE_PATH,
      'could not read paired fixture file',
    )
  } else {
    input = await readJsonFile(options.paired, 'could not read paired input file')
  }
  const report = buildPairedReport(input, {
    briefsDoc: fixtures.briefs,
    scoringSheet: fixtures.scoring,
  })
  io.stdout.write(`${formatPairedReport(report)}\n`)
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write paired report file')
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
      `error: ${error instanceof Error ? error.message : 'paired benchmark failed'}`,
    )
    process.exitCode = 1
  }
}
