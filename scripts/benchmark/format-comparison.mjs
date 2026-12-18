#!/usr/bin/env node
/**
 * Format-specific paired benchmark comparison (C7):
 * JSON result view versus TOON result view only.
 *
 * It is deliberately separate from the full/compact paired runner and from
 * role/specialist fixtures. The compact profile, guidance, scenario/brief,
 * model, host, helper, scene identity and budget are fixed per pair. Only the
 * model-facing result view and its observed/estimated exposure may differ.
 *
 * Deterministic fixture input is always labelled synthetic/simulated and
 * claims no winner. Real model calls are never made by this script or its
 * tests. Missing telemetry stays null/unavailable; observed, estimated,
 * partial and unavailable metrics are distinguished explicitly.
 *
 *   node scripts/benchmark/format-comparison.mjs --example
 *   node scripts/benchmark/format-comparison.mjs --example --out <report.json>
 *   node scripts/benchmark/format-comparison.mjs --paired <input.json> [--out <report.json>]
 *   node scripts/benchmark/format-comparison.mjs --check-fixtures
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { sanitizeEvent, summarizeEvents } from './event-recorder.mjs'

const HERE = new URL('./', import.meta.url)

export const DEFAULT_FORMAT_COMPARISON_FIXTURE_PATH = fileURLToPath(
  new URL('./format-comparison-fixture.json', HERE),
)
export const DEFAULT_FORMAT_COMPARISON_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./format-comparison-sample-report.json', HERE),
)
export const DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_INPUT_PATH = fileURLToPath(
  new URL('./format-comparison-unavailable.json', HERE),
)
export const DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_REPORT_PATH = fileURLToPath(
  new URL('./format-comparison-unavailable-report.json', HERE),
)

export const FORMAT_COMPARISON_SCHEMA_VERSION = 1
export const FORMAT_COMPARISON_KINDS = {
  fixture: 'format-comparison-paired-fixture',
  modelRun: 'format-comparison-paired-model-run',
  run: 'format-comparison-run',
  report: 'format-comparison-benchmark-report',
}
export const FORMATS = ['json', 'toon']
export const METRIC_STATUSES = ['observed', 'estimated', 'partial', 'unavailable']
export const EXPOSURE_PROVENANCE = [
  'local-model-sink',
  'host-probe',
  'replay-estimate',
  'unavailable',
]
export const USAGE_PROVENANCE = [
  'provider-step-finish',
  'provider-capture',
  'local-replay-estimate',
  'unavailable',
]
export const QUALITY_STATUSES = ['observed', 'partial', 'unavailable']
export const VIEW_STATUSES = ['complete', 'partial', 'unavailable']
export const PROTECTED_STATUSES = ['preserved', 'violated', 'unavailable']

const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VIEW_KEY = /^[a-z][a-z0-9-]{0,31}$/
const ERROR_CODE = /^[a-z][a-z0-9-]{0,63}$/
const UNSAFE_TEXT =
  /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|sk-[A-Za-z0-9]|SECRET|base64)/

function fail(message) {
  throw new TypeError(message)
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function checkKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`invalid ${label} field`)
  }
}

function safeText(
  value,
  label,
  { max = 160, allowEmpty = false, nullable = false } = {},
) {
  if ((value === undefined || value === null) && nullable) return null
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const trimmed = value.trim()
  if (!allowEmpty && trimmed.length === 0) fail(`invalid ${label}`)
  if (value.length > max) fail(`invalid ${label}`)
  if (UNSAFE_TEXT.test(value)) fail(`invalid ${label}`)
  return value
}

function stableId(value, label) {
  if (typeof value !== 'string' || !STABLE_ID.test(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function optionalCount(value, label) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label}`)
  return value
}

function requiredCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label}`)
  return value
}

function optionalNumber(value, label, { min = null, max = null } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`invalid ${label}`)
  }
  if (min !== null && value < min) fail(`invalid ${label}`)
  if (max !== null && value > max) fail(`invalid ${label}`)
  return value
}

function hexField(value, label, length = 16) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const pattern = length === 64 ? HEX64 : HEX16
  if (!pattern.test(value)) fail(`invalid ${label}`)
  return value
}

function booleanField(value, label) {
  if (typeof value !== 'boolean') fail(`invalid ${label}`)
  return value
}

function enumField(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function normalizeErrorCode(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !ERROR_CODE.test(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function uniqueIdList(value, label, { pattern = STABLE_ID, max = 64 } = {}) {
  if (!Array.isArray(value) || value.length > max) fail(`invalid ${label}`)
  const seen = new Set()
  return value.map((entry) => {
    if (typeof entry !== 'string' || !pattern.test(entry) || seen.has(entry)) {
      fail(`invalid ${label}`)
    }
    seen.add(entry)
    return entry
  })
}

function normalizeUnavailable(input, label) {
  const unavailable = assertObject(input, label)
  checkKeys(
    unavailable,
    new Set(['code', 'reason', 'attemptedRealCalls', 'claimedResult']),
    label,
  )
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

function normalizeHistoryCopies(raw) {
  const input = assertObject(raw, 'history copies')
  checkKeys(
    input,
    new Set(['status', 'firstContinuation', 'subsequentTurn', 'compaction', 'total']),
    'history copies',
  )
  const status = enumField(input.status, METRIC_STATUSES, 'history copies status')
  const firstContinuation = optionalCount(
    input.firstContinuation,
    'history first continuation',
  )
  const subsequentTurn = optionalCount(
    input.subsequentTurn,
    'history subsequent turn',
  )
  const compaction = optionalCount(input.compaction, 'history compaction')
  const counts = [firstContinuation, subsequentTurn, compaction]
  const complete = counts.every((value) => value !== null)
  const total = complete ? counts.reduce((sum, value) => sum + value, 0) : null
  if (input.total !== undefined) {
    const suppliedTotal = optionalCount(input.total, 'history total')
    if (suppliedTotal !== total) fail('invalid history copies total')
  }
  if (status === 'observed' || status === 'estimated') {
    if (!complete) fail('invalid history copies')
  } else if (status === 'unavailable') {
    if (counts.some((value) => value !== null)) fail('invalid history copies')
  } else {
    if (complete || counts.every((value) => value === null)) {
      fail('invalid history copies')
    }
  }
  return { status, firstContinuation, subsequentTurn, compaction, total }
}

function normalizeExposure(raw, format) {
  const input = assertObject(raw, 'exposure')
  checkKeys(
    input,
    new Set([
      'requestedFormat',
      'observedFormat',
      'status',
      'provenance',
      'historyCopies',
    ]),
    'exposure',
  )
  const requestedFormat = enumField(input.requestedFormat, FORMATS, 'requested format')
  if (requestedFormat !== format) fail('exposure format mismatch')
  const observedFormat = enumField(
    input.observedFormat,
    ['json', 'toon', 'mixed', 'unknown'],
    'observed format',
  )
  const status = enumField(input.status, METRIC_STATUSES, 'exposure status')
  const provenance = enumField(input.provenance, EXPOSURE_PROVENANCE, 'exposure provenance')
  if (status === 'observed') {
    if (observedFormat === 'unknown') fail('invalid exposure')
    if (provenance !== 'local-model-sink' && provenance !== 'host-probe') {
      fail('invalid exposure')
    }
  } else if (status === 'estimated') {
    if (provenance !== 'replay-estimate') fail('invalid exposure')
  } else if (status === 'partial') {
    if (provenance === 'unavailable') fail('invalid exposure')
  } else if (observedFormat !== 'unknown' || provenance !== 'unavailable') {
    fail('invalid exposure')
  }
  const historyCopies = normalizeHistoryCopies(input.historyCopies)
  return { requestedFormat, observedFormat, status, provenance, historyCopies }
}

const CANONICAL_TOKEN_FIELDS = [
  ['inputTokens', 'input'],
  ['outputTokens', 'output'],
  ['cacheReadTokens', 'cacheRead'],
  ['cacheWriteTokens', 'cacheWrite'],
  ['reasoningTokens', 'reasoning'],
  ['totalTokens', 'total'],
]
const REQUIRED_TOKEN_FIELDS = [
  ['inputTokens', 'input'],
  ['outputTokens', 'output'],
  ['cacheReadTokens', 'cacheRead'],
  ['cacheWriteTokens', 'cacheWrite'],
  ['reasoningTokens', 'reasoning'],
]
const OVERLAP_POLICY =
  'explicit-total-kept-separate-never-summed-with-components'

function emptyTokens() {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    totalTokens: null,
  }
}

function normalizeStepTokens(raw) {
  const result = {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
    total: null,
  }
  if (raw === undefined || raw === null) return result
  const tokens = assertObject(raw, 'step tokens')
  checkKeys(
    tokens,
    new Set([
      'input',
      'output',
      'reasoning',
      'cacheRead',
      'cacheWrite',
      'total',
      'cache',
    ]),
    'step tokens',
  )
  for (const field of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total']) {
    result[field] = optionalCount(tokens[field], `step token ${field}`)
  }
  if (tokens.cache !== undefined && tokens.cache !== null) {
    const cache = assertObject(tokens.cache, 'step token cache')
    checkKeys(cache, new Set(['read', 'write']), 'step token cache')
    if (tokens.cacheRead !== undefined || tokens.cacheWrite !== undefined) {
      fail('ambiguous step cache tokens')
    }
    result.cacheRead = optionalCount(cache.read, 'step token cache read')
    result.cacheWrite = optionalCount(cache.write, 'step token cache write')
  }
  return result
}

function normalizeStep(raw, index) {
  const step = assertObject(raw, `usage step ${index}`)
  checkKeys(
    step,
    new Set(['stepId', 'finish', 'tokens', 'costUsd', 'durationMs']),
    `usage step ${index}`,
  )
  const stepId = stableId(step.stepId, `usage step ${index} id`)
  const finish = enumField(step.finish, ['complete', 'incomplete'], 'step finish')
  return {
    stepId,
    finish,
    tokens: normalizeStepTokens(step.tokens),
    costUsd: optionalNumber(step.costUsd, 'step cost', { min: 0 }),
    durationMs: optionalNumber(step.durationMs, 'step duration', { min: 0 }),
  }
}

function normalizeEstimatedUsage(raw) {
  const input = assertObject(raw, 'estimated usage')
  checkKeys(
    input,
    new Set([
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'reasoningTokens',
      'totalTokens',
      'costUsd',
      'durationMs',
    ]),
    'estimated usage',
  )
  const tokens = emptyTokens()
  for (const [field] of CANONICAL_TOKEN_FIELDS) {
    tokens[field] = optionalCount(input[field], `estimated ${field}`)
  }
  if (tokens.inputTokens === null || tokens.outputTokens === null) {
    fail('invalid estimated usage')
  }
  const costUsd = optionalNumber(input.costUsd, 'estimated cost', { min: 0 })
  const durationMs = optionalNumber(input.durationMs, 'estimated duration', { min: 0 })
  return {
    provenance: 'local-replay-estimate',
    status: 'estimated',
    tokens: {
      ...tokens,
      status: 'estimated',
      basis: 'replay-estimate',
    },
    cost: {
      status: costUsd === null ? 'unavailable' : 'estimated',
      usd: costUsd,
      basis: 'replay-estimate',
    },
    duration: {
      status: durationMs === null ? 'unavailable' : 'estimated',
      ms: durationMs,
      basis: 'replay-estimate',
    },
    steps: {
      total: 0,
      complete: 0,
      incomplete: 0,
      observedTokenFields: Object.keys(tokens).filter((key) => tokens[key] !== null),
      missingTokenFields: Object.keys(tokens).filter((key) => tokens[key] === null),
    },
    counterOverlap: {
      detected: false,
      fields: [],
      policy: OVERLAP_POLICY,
    },
  }
}

function sumCompleteToken(stepList, field) {
  if (stepList.length === 0) return null
  if (stepList.some((step) => step.finish !== 'complete')) return null
  if (stepList.some((step) => step.tokens[field] === null)) return null
  return stepList.reduce((sum, step) => sum + step.tokens[field], 0)
}

function sumCompleteNumber(stepList, field) {
  if (stepList.length === 0) return null
  if (stepList.some((step) => step.finish !== 'complete')) return null
  if (stepList.some((step) => step[field] === null)) return null
  return stepList.reduce((sum, step) => sum + step[field], 0)
}

function normalizeProviderUsage(raw) {
  const input = assertObject(raw, 'provider usage')
  checkKeys(
    input,
    new Set(['provenance', 'status', 'steps', 'estimated']),
    'provider usage',
  )
  const provenance = enumField(input.provenance, USAGE_PROVENANCE, 'usage provenance')
  if (input.status !== undefined && input.status !== null) {
    enumField(input.status, METRIC_STATUSES, 'usage status')
  }
  if (provenance === 'local-replay-estimate') {
    if (input.steps !== undefined && input.steps !== null) {
      if (!Array.isArray(input.steps) || input.steps.length > 0) {
        fail('invalid provider usage')
      }
    }
    return normalizeEstimatedUsage(input.estimated)
  }
  if (provenance === 'unavailable') {
    if (input.estimated !== undefined && input.estimated !== null) {
      fail('invalid provider usage')
    }
    if (input.steps !== undefined && input.steps !== null) {
      if (!Array.isArray(input.steps) || input.steps.length > 0) {
        fail('invalid provider usage')
      }
    }
    return {
      provenance,
      status: 'unavailable',
      tokens: { ...emptyTokens(), status: 'unavailable', basis: null },
      cost: { status: 'unavailable', usd: null, basis: null },
      duration: { status: 'unavailable', ms: null, basis: null },
      steps: {
        total: 0,
        complete: 0,
        incomplete: 0,
        observedTokenFields: [],
        missingTokenFields: REQUIRED_TOKEN_FIELDS.map(([name]) => name),
      },
      counterOverlap: { detected: false, fields: [], policy: OVERLAP_POLICY },
    }
  }
  if (input.estimated !== undefined && input.estimated !== null) {
    fail('invalid provider usage')
  }
  const rawSteps = input.steps
  if (!Array.isArray(rawSteps) || rawSteps.length > 128) {
    fail('invalid usage steps')
  }
  const steps = rawSteps.map((step, index) => normalizeStep(step, index))
  const seenStepIds = new Set()
  for (const step of steps) {
    if (seenStepIds.has(step.stepId)) fail('duplicate usage step')
    seenStepIds.add(step.stepId)
  }
  const completeSteps = steps.filter((step) => step.finish === 'complete').length
  const missingTokenFields = []
  const observedTokenFields = []
  const tokens = emptyTokens()
  for (const [name, field] of CANONICAL_TOKEN_FIELDS) {
    const value = sumCompleteToken(steps, field)
    tokens[name] = value
    if (value !== null) observedTokenFields.push(name)
    else if (name !== 'totalTokens') missingTokenFields.push(name)
  }
  const costUsd = sumCompleteNumber(steps, 'costUsd')
  const durationMs = sumCompleteNumber(steps, 'durationMs')
  const anyObserved = steps.some((step) =>
    [
      step.finish === 'complete',
      ...Object.values(step.tokens).map((value) => value !== null),
      step.costUsd !== null,
      step.durationMs !== null,
    ].some(Boolean),
  )
  const requiredComplete = steps.length > 0 &&
    steps.every((step) => step.finish === 'complete') &&
    REQUIRED_TOKEN_FIELDS.every(([, field]) =>
      steps.every((step) => step.tokens[field] !== null),
    )
  let tokenStatus = 'unavailable'
  if (requiredComplete) tokenStatus = 'observed'
  else if (anyObserved) tokenStatus = 'partial'
  const costStatus =
    costUsd !== null
      ? 'observed'
      : steps.some((step) => step.costUsd !== null)
        ? 'partial'
        : 'unavailable'
  const durationStatus =
    durationMs !== null
      ? 'observed'
      : steps.some((step) => step.durationMs !== null)
        ? 'partial'
        : 'unavailable'
  const overlapFields = []
  const hasTotal = steps.some((step) => step.tokens.total !== null)
  const hasComponents = steps.some((step) =>
    ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'].some(
      (field) => step.tokens[field] !== null,
    ),
  )
  if (hasTotal && hasComponents) {
    overlapFields.push('total', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning')
  }
  return {
    provenance,
    status: tokenStatus,
    tokens: {
      ...tokens,
      status: tokenStatus,
      basis: steps.length > 0 ? 'sum-of-complete-step-finish' : null,
    },
    cost: {
      status: costStatus,
      usd: costUsd,
      basis: steps.length > 0 ? 'sum-of-complete-step-finish' : null,
    },
    duration: {
      status: durationStatus,
      ms: durationMs,
      basis: steps.length > 0 ? 'sum-of-complete-step-finish' : null,
    },
    steps: {
      total: steps.length,
      complete: completeSteps,
      incomplete: steps.length - completeSteps,
      observedTokenFields,
      missingTokenFields,
    },
    counterOverlap: {
      detected: overlapFields.length > 0,
      fields: overlapFields,
      policy: OVERLAP_POLICY,
    },
  }
}

function normalizeViews(raw) {
  const input = assertObject(raw, 'views')
  checkKeys(input, new Set(['status', 'required', 'items']), 'views')
  const status = enumField(input.status, VIEW_STATUSES, 'views status')
  const required = requiredCount(input.required, 'views required')
  if (required < 1) fail('invalid views required')
  if (input.items === undefined || input.items === null) fail('invalid views items')
  const rawItems = assertObject(input.items, 'views items')
  const keys = Object.keys(rawItems)
  if (keys.length > required) fail('invalid views items')
  const items = {}
  for (const key of keys.sort()) {
    if (!VIEW_KEY.test(key)) fail('invalid view key')
    const rawItem = assertObject(rawItems[key], `view ${key}`)
    checkKeys(rawItem, new Set(['width', 'height', 'sha256']), `view ${key}`)
    const width = requiredCount(rawItem.width, `view ${key} width`)
    const height = requiredCount(rawItem.height, `view ${key} height`)
    if (width < 1 || height < 1) fail(`invalid view ${key} dimensions`)
    items[key] = {
      width,
      height,
      sha256: hexField(rawItem.sha256, `view ${key} sha256`, 64),
    }
  }
  const matched = Object.keys(items).length
  if (status === 'complete' && matched !== required) fail('invalid views')
  if (status === 'partial' && (matched === 0 || matched >= required)) {
    fail('invalid views')
  }
  if (status === 'unavailable' && matched !== 0) fail('invalid views')
  return { status, required, matched, items }
}

function normalizeTask(raw) {
  const input = assertObject(raw, 'task')
  checkKeys(
    input,
    new Set([
      'success',
      'errorCode',
      'elapsedMs',
      'wrongIds',
      'protectedState',
      'views',
    ]),
    'task',
  )
  const success = booleanField(input.success, 'task success')
  const errorCode = normalizeErrorCode(input.errorCode, 'task error code')
  const elapsedMs = optionalNumber(input.elapsedMs, 'task elapsed', { min: 0 })
  const wrongIds = uniqueIdList(input.wrongIds ?? [], 'task wrong ids')
  const protectedRaw = assertObject(input.protectedState, 'protected state')
  checkKeys(protectedRaw, new Set(['status', 'violations']), 'protected state')
  const protectedStatus = enumField(
    protectedRaw.status,
    PROTECTED_STATUSES,
    'protected state status',
  )
  const violations = uniqueIdList(protectedRaw.violations ?? [], 'protected violations')
  if (protectedStatus === 'preserved' && violations.length > 0) {
    fail('invalid protected state')
  }
  if (protectedStatus === 'violated' && violations.length === 0) {
    fail('invalid protected state')
  }
  if (protectedStatus === 'unavailable' && violations.length > 0) {
    fail('invalid protected state')
  }
  const views = normalizeViews(input.views)
  return {
    success,
    errorCode,
    elapsedMs,
    wrongIds,
    protectedState: { status: protectedStatus, violations },
    views,
  }
}

function normalizeQuality(raw) {
  const input = assertObject(raw, 'quality')
  checkKeys(
    input,
    new Set(['blinded', 'status', 'score', 'sawRunIdentity', 'sawFormatIdentity']),
    'quality',
  )
  const blinded = booleanField(input.blinded, 'quality blinded')
  const status = enumField(input.status, QUALITY_STATUSES, 'quality status')
  const score = optionalNumber(input.score, 'quality score', { min: 0, max: 1 })
  if (status === 'observed' && score === null) fail('invalid quality score')
  if (status === 'unavailable' && score !== null) fail('invalid quality score')
  const identityLeak =
    input.sawRunIdentity === true || input.sawFormatIdentity === true
  if (
    input.sawRunIdentity !== undefined &&
    input.sawRunIdentity !== null &&
    typeof input.sawRunIdentity !== 'boolean'
  ) {
    fail('invalid quality identity observation')
  }
  if (
    input.sawFormatIdentity !== undefined &&
    input.sawFormatIdentity !== null &&
    typeof input.sawFormatIdentity !== 'boolean'
  ) {
    fail('invalid quality identity observation')
  }
  return { blinded, status, score, identityLeak }
}

function normalizeRun(raw, { fixture, format }) {
  const input = assertObject(raw, 'run document')
  checkKeys(
    input,
    new Set([
      'schemaVersion',
      'kind',
      'synthetic',
      'profile',
      'scenario',
      'guidance',
      'model',
      'host',
      'helper',
      'scene',
      'budget',
      'exposure',
      'providerUsage',
      'events',
      'task',
      'quality',
    ]),
    'run',
  )
  if (input.schemaVersion !== 1) fail('unsupported run schema')
  if (input.kind !== FORMAT_COMPARISON_KINDS.run) fail('run kind mismatch')
  if (fixture && input.synthetic !== true) fail('run must be synthetic')
  if (!fixture && input.synthetic === true) fail('model run cannot be synthetic')
  const profile = enumField(input.profile, ['full', 'compact'], 'run profile')

  const scenarioRaw = assertObject(input.scenario, 'scenario')
  checkKeys(scenarioRaw, new Set(['id', 'briefId', 'promptSha256']), 'scenario')
  const scenario = {
    id: safeText(scenarioRaw.id, 'scenario id', { max: 120 }),
    briefId: safeText(scenarioRaw.briefId, 'brief id', { max: 120 }),
    promptSha256: hexField(scenarioRaw.promptSha256, 'prompt sha256', 64),
  }

  const guidanceRaw = assertObject(input.guidance, 'guidance')
  checkKeys(guidanceRaw, new Set(['id', 'sha256']), 'guidance')
  const guidance = {
    id: safeText(guidanceRaw.id, 'guidance id', { max: 120 }),
    sha256: hexField(guidanceRaw.sha256, 'guidance sha256', 64),
  }

  const modelRaw = assertObject(input.model, 'model')
  checkKeys(modelRaw, new Set(['id', 'version', 'provider']), 'model')
  const model = {
    id: safeText(modelRaw.id, 'model id', { max: 120 }),
    version: safeText(modelRaw.version, 'model version', { max: 120 }),
    provider: safeText(modelRaw.provider, 'model provider', {
      max: 80,
      nullable: true,
    }),
  }

  const hostRaw = assertObject(input.host, 'host')
  checkKeys(
    hostRaw,
    new Set([
      'name',
      'version',
      'runtime',
      'runtimeVersion',
      'platform',
      'architecture',
      'osVersion',
    ]),
    'host',
  )
  const host = {
    name: safeText(hostRaw.name, 'host name', { max: 80 }),
    version: safeText(hostRaw.version, 'host version', { max: 120 }),
    runtime: safeText(hostRaw.runtime, 'host runtime', { max: 80, nullable: true }),
    runtimeVersion: safeText(hostRaw.runtimeVersion, 'host runtime version', {
      max: 120,
      nullable: true,
    }),
    platform: safeText(hostRaw.platform, 'host platform', { max: 80, nullable: true }),
    architecture: safeText(hostRaw.architecture, 'host architecture', {
      max: 80,
      nullable: true,
    }),
    osVersion: safeText(hostRaw.osVersion, 'host os version', {
      max: 120,
      nullable: true,
    }),
  }

  const helperRaw = assertObject(input.helper, 'helper')
  checkKeys(
    helperRaw,
    new Set([
      'serverName',
      'serverVersion',
      'protocolVersion',
      'profile',
      'catalogProfile',
      'buildId',
      'catalogFingerprint',
      'schemaFingerprint',
      'binarySha256',
      'toolsListWireBytes',
      'verified',
    ]),
    'helper',
  )
  const helper = {
    serverName: safeText(helperRaw.serverName, 'helper server name', { max: 80 }),
    serverVersion: safeText(helperRaw.serverVersion, 'helper server version', {
      max: 80,
    }),
    protocolVersion: safeText(helperRaw.protocolVersion, 'helper protocol version', {
      max: 80,
    }),
    profile: enumField(helperRaw.profile, ['debug', 'release'], 'helper profile'),
    catalogProfile: enumField(
      helperRaw.catalogProfile,
      ['full', 'compact'],
      'helper catalog profile',
    ),
    buildId: hexField(helperRaw.buildId, 'helper build id'),
    catalogFingerprint: hexField(
      helperRaw.catalogFingerprint,
      'helper catalog fingerprint',
    ),
    schemaFingerprint: hexField(
      helperRaw.schemaFingerprint,
      'helper schema fingerprint',
    ),
    binarySha256: hexField(helperRaw.binarySha256, 'helper binary sha256', 64),
    toolsListWireBytes: optionalCount(
      helperRaw.toolsListWireBytes,
      'helper tools list wire bytes',
    ),
    verified: booleanField(helperRaw.verified, 'helper verified'),
  }

  const sceneRaw = assertObject(input.scene, 'scene')
  checkKeys(
    sceneRaw,
    new Set(['projectSha256', 'startRevision', 'cameraSha256']),
    'scene',
  )
  const scene = {
    projectSha256: hexField(sceneRaw.projectSha256, 'scene project sha256', 64),
    startRevision: requiredCount(sceneRaw.startRevision, 'scene start revision'),
    cameraSha256: hexField(sceneRaw.cameraSha256, 'scene camera sha256', 64),
  }

  const budgetRaw = assertObject(input.budget, 'budget')
  checkKeys(
    budgetRaw,
    new Set(['maxCalls', 'maxWallMs', 'maxTokens', 'maxRequestBytes']),
    'budget',
  )
  const budget = {}
  for (const field of ['maxCalls', 'maxWallMs', 'maxTokens', 'maxRequestBytes']) {
    const value = requiredCount(budgetRaw[field], `budget ${field}`)
    if (value < 1) fail(`invalid budget ${field}`)
    budget[field] = value
  }

  const exposure = normalizeExposure(input.exposure, format)
  const usage = normalizeProviderUsage(input.providerUsage)
  if (!Array.isArray(input.events) || input.events.length > 256) {
    fail('invalid events')
  }
  const events = input.events.map((event) => sanitizeEvent(event))
  const eventSummary = summarizeEvents(events)
  const task = normalizeTask(input.task)
  const quality = normalizeQuality(input.quality)

  return {
    schemaVersion: 1,
    kind: FORMAT_COMPARISON_KINDS.run,
    synthetic: input.synthetic === true,
    profile,
    scenario,
    guidance,
    model,
    host,
    helper,
    scene,
    budget,
    exposure,
    usage,
    events,
    eventSummary,
    task,
    quality,
  }
}

function normalizeArm(rawArm, { fixture, pairIndex, armIndex }) {
  const input = assertObject(rawArm, `pair ${pairIndex} arm ${armIndex}`)
  checkKeys(
    input,
    new Set(['armId', 'format', 'status', 'requestedModel', 'unavailable', 'document']),
    `pair ${pairIndex} arm ${armIndex}`,
  )
  const armId = stableId(input.armId, `pair ${pairIndex} arm ${armIndex} id`)
  const format = enumField(input.format, FORMATS, 'arm format')
  const status =
    input.status ?? (input.document !== undefined ? 'available' : 'unavailable')
  enumField(status, ['available', 'unavailable'], 'arm status')
  if (status === 'unavailable') {
    if (input.document !== undefined && input.document !== null) {
      fail('unavailable arm cannot include a document')
    }
    const requestedModel = safeText(input.requestedModel, 'requested model', {
      max: 120,
    })
    const unavailable = normalizeUnavailable(input.unavailable, 'unavailable arm')
    return {
      armId,
      format,
      status,
      requestedModel,
      unavailable,
      document: null,
      run: null,
    }
  }
  if (input.unavailable !== undefined && input.unavailable !== null) {
    fail('available arm cannot include unavailable details')
  }
  if (input.requestedModel !== undefined && input.requestedModel !== null) {
    fail('available arm cannot declare requested model')
  }
  const document = normalizeRun(input.document, { fixture, format })
  return {
    armId,
    format,
    status,
    requestedModel: null,
    unavailable: null,
    document: input.document,
    run: document,
  }
}

function normalizePair(rawPair, { fixture, pairIndex }) {
  const input = assertObject(rawPair, `pair ${pairIndex}`)
  checkKeys(input, new Set(['pairId', 'arms']), `pair ${pairIndex}`)
  const pairId = stableId(input.pairId, `pair ${pairIndex} id`)
  if (!Array.isArray(input.arms) || input.arms.length === 0 || input.arms.length > 2) {
    fail('invalid pair arms')
  }
  const arms = {}
  const armList = []
  input.arms.forEach((rawArm, armIndex) => {
    const arm = normalizeArm(rawArm, { fixture, pairIndex, armIndex })
    if (arms[arm.format] !== undefined) fail('duplicate pair format')
    if (armList.length > 0 && armList[0].armId === arm.armId) {
      fail('duplicate pair arm id')
    }
    arms[arm.format] = arm
    armList.push(arm)
  })
  return { pairId, arms }
}

function normalizeInput(input, { fixtureOverride = null } = {}) {
  const raw = assertObject(input, 'format comparison input')
  checkKeys(
    raw,
    new Set([
      'schemaVersion',
      'kind',
      'synthetic',
      'fixtureId',
      'note',
      'attemptedRealCalls',
      'pairs',
    ]),
    'format comparison input',
  )
  if (raw.schemaVersion !== FORMAT_COMPARISON_SCHEMA_VERSION) {
    fail('unsupported format comparison schema')
  }
  const fixture = fixtureOverride ?? raw.kind === FORMAT_COMPARISON_KINDS.fixture
  const modelRun = raw.kind === FORMAT_COMPARISON_KINDS.modelRun
  if (!fixture && !modelRun) fail('unsupported format comparison kind')
  if (fixture && raw.synthetic !== true) fail('fixture input must be marked synthetic')
  if (modelRun && raw.synthetic === true) fail('model input cannot be synthetic')
  let fixtureId = null
  if (raw.fixtureId !== undefined && raw.fixtureId !== null) {
    fixtureId = safeText(raw.fixtureId, 'fixture id', { max: 120 })
  } else if (fixture) {
    fail('missing fixture id')
  }
  let note = null
  if (raw.note !== undefined && raw.note !== null) {
    note = safeText(raw.note, 'input note', { max: 800 })
  }
  const attemptedRealCalls = optionalCount(
    raw.attemptedRealCalls,
    'attempted real calls',
  )
  if (fixture && attemptedRealCalls !== null && attemptedRealCalls !== 0) {
    fail('synthetic fixture cannot claim real calls')
  }
  if (!Array.isArray(raw.pairs) || raw.pairs.length === 0 || raw.pairs.length > 64) {
    fail('invalid comparison pairs')
  }
  const seenPairIds = new Set()
  const pairs = raw.pairs.map((rawPair, index) => {
    const pair = normalizePair(rawPair, { fixture, pairIndex: index })
    if (seenPairIds.has(pair.pairId)) fail('duplicate pair id')
    seenPairIds.add(pair.pairId)
    return pair
  })
  return { fixture, fixtureId, note, attemptedRealCalls, pairs }
}

function armSummary(arm) {
  if (arm.status === 'unavailable') {
    return {
      armId: arm.armId,
      format: arm.format,
      status: 'unavailable',
      requestedModel: arm.requestedModel,
      unavailable: arm.unavailable,
      run: null,
    }
  }
  return {
    armId: arm.armId,
    format: arm.format,
    status: 'available',
    requestedModel: null,
    unavailable: null,
    run: arm.run,
  }
}

function addMismatch(list, kind, code, field, json, toon) {
  list.push({
    kind,
    code,
    field,
    json: json === undefined ? null : json,
    toon: toon === undefined ? null : toon,
  })
}

function collectPairMismatches(jsonRun, toonRun) {
  const mismatches = []
  if (jsonRun.profile !== 'compact') {
    addMismatch(
      mismatches,
      'identity-mismatch',
      'json-profile-not-compact',
      'json.profile',
      jsonRun.profile,
      toonRun.profile,
    )
  }
  if (toonRun.profile !== 'compact') {
    addMismatch(
      mismatches,
      'identity-mismatch',
      'toon-profile-not-compact',
      'toon.profile',
      jsonRun.profile,
      toonRun.profile,
    )
  }
  if (jsonRun.helper.catalogProfile !== 'compact') {
    addMismatch(
      mismatches,
      'identity-mismatch',
      'json-helper-catalog-profile-not-compact',
      'json.helper.catalogProfile',
      jsonRun.helper.catalogProfile,
      toonRun.helper.catalogProfile,
    )
  }
  if (toonRun.helper.catalogProfile !== 'compact') {
    addMismatch(
      mismatches,
      'identity-mismatch',
      'toon-helper-catalog-profile-not-compact',
      'toon.helper.catalogProfile',
      jsonRun.helper.catalogProfile,
      toonRun.helper.catalogProfile,
    )
  }
  for (const field of ['id', 'briefId', 'promptSha256']) {
    if (jsonRun.scenario[field] !== toonRun.scenario[field]) {
      addMismatch(
        mismatches,
        'input-mismatch',
        `scenario-${field}-drift`,
        `scenario.${field}`,
        jsonRun.scenario[field],
        toonRun.scenario[field],
      )
    }
  }
  for (const field of ['id', 'sha256']) {
    if (jsonRun.guidance[field] !== toonRun.guidance[field]) {
      addMismatch(
        mismatches,
        'input-mismatch',
        `guidance-${field}-drift`,
        `guidance.${field}`,
        jsonRun.guidance[field],
        toonRun.guidance[field],
      )
    }
  }
  for (const field of ['id', 'version', 'provider']) {
    if (jsonRun.model[field] !== toonRun.model[field]) {
      addMismatch(
        mismatches,
        field === 'version' ? 'version-drift' : 'identity-mismatch',
        `model-${field}-drift`,
        `model.${field}`,
        jsonRun.model[field],
        toonRun.model[field],
      )
    }
  }
  for (const field of [
    'name',
    'version',
    'runtime',
    'runtimeVersion',
    'platform',
    'architecture',
    'osVersion',
  ]) {
    if (jsonRun.host[field] !== toonRun.host[field]) {
      addMismatch(
        mismatches,
        field === 'version' || field === 'runtimeVersion' || field === 'osVersion'
          ? 'version-drift'
          : 'identity-mismatch',
        `host-${field}-drift`,
        `host.${field}`,
        jsonRun.host[field],
        toonRun.host[field],
      )
    }
  }
  for (const field of [
    'serverName',
    'serverVersion',
    'protocolVersion',
    'profile',
    'catalogProfile',
    'buildId',
    'catalogFingerprint',
    'schemaFingerprint',
    'binarySha256',
  ]) {
    if (jsonRun.helper[field] !== toonRun.helper[field]) {
      addMismatch(
        mismatches,
        field === 'serverVersion' || field === 'protocolVersion'
          ? 'version-drift'
          : 'identity-mismatch',
        `helper-${field}-drift`,
        `helper.${field}`,
        jsonRun.helper[field],
        toonRun.helper[field],
      )
    }
  }
  for (const field of ['projectSha256', 'startRevision', 'cameraSha256']) {
    if (jsonRun.scene[field] !== toonRun.scene[field]) {
      addMismatch(
        mismatches,
        'input-mismatch',
        `scene-${field}-drift`,
        `scene.${field}`,
        jsonRun.scene[field],
        toonRun.scene[field],
      )
    }
  }
  for (const field of ['maxCalls', 'maxWallMs', 'maxTokens', 'maxRequestBytes']) {
    if (jsonRun.budget[field] !== toonRun.budget[field]) {
      addMismatch(
        mismatches,
        'input-mismatch',
        `budget-${field}-drift`,
        `budget.${field}`,
        jsonRun.budget[field],
        toonRun.budget[field],
      )
    }
  }
  if (jsonRun.task.views.required !== toonRun.task.views.required) {
    addMismatch(
      mismatches,
      'input-mismatch',
      'views-required-drift',
      'task.views.required',
      jsonRun.task.views.required,
      toonRun.task.views.required,
    )
  }
  if (
    jsonRun.exposure.status !== 'unavailable' &&
    jsonRun.exposure.observedFormat !== 'json'
  ) {
    addMismatch(
      mismatches,
      'identity-mismatch',
      'json-view-not-observed',
      'json.exposure.observedFormat',
      jsonRun.exposure.observedFormat,
      toonRun.exposure.observedFormat,
    )
  }
  return mismatches
}

function budgetViolations(run) {
  const violations = []
  const { budget, events, task, usage, eventSummary } = run
  if (eventSummary.calls > budget.maxCalls) {
    violations.push({
      code: 'extra-calls',
      field: 'events.calls',
      limit: budget.maxCalls,
      observed: eventSummary.calls,
    })
  }
  if (task.elapsedMs !== null && task.elapsedMs > budget.maxWallMs) {
    violations.push({
      code: 'wall-time-budget-exceeded',
      field: 'task.elapsedMs',
      limit: budget.maxWallMs,
      observed: task.elapsedMs,
    })
  }
  let tokenTotal = usage.tokens.totalTokens
  if (
    tokenTotal === null &&
    usage.tokens.inputTokens !== null &&
    usage.tokens.outputTokens !== null
  ) {
    tokenTotal = usage.tokens.inputTokens + usage.tokens.outputTokens
  }
  if (tokenTotal !== null && tokenTotal > budget.maxTokens) {
    violations.push({
      code: 'token-budget-exceeded',
      field: 'usage.tokens',
      limit: budget.maxTokens,
      observed: tokenTotal,
    })
  }
  let requestBytesOver = 0
  for (const event of events) {
    if (event.requestBytes !== null && event.requestBytes > budget.maxRequestBytes) {
      requestBytesOver += 1
    }
  }
  if (requestBytesOver > 0) {
    violations.push({
      code: 'request-budget-exceeded',
      field: 'events.requestBytes',
      limit: budget.maxRequestBytes,
      observed: requestBytesOver,
    })
  }
  return violations
}

function pairStatusFor({ jsonArm, toonArm, mismatches, violationsByFormat }) {
  if (!jsonArm && !toonArm) return 'missing-arm'
  const jsonAvailable = jsonArm?.status === 'available'
  const toonAvailable = toonArm?.status === 'available'
  if (!jsonAvailable && !toonAvailable) {
    if (jsonArm?.status === 'unavailable' && toonArm?.status === 'unavailable') {
      return 'unavailable'
    }
    return 'missing-arm'
  }
  if (!jsonAvailable || !toonAvailable) return 'missing-arm'
  if (
    (violationsByFormat.json?.length ?? 0) > 0 ||
    (violationsByFormat.toon?.length ?? 0) > 0
  ) {
    return 'budget-exceeded'
  }
  const kinds = new Set(mismatches.map((entry) => entry.kind))
  if (kinds.has('identity-mismatch')) return 'identity-mismatch'
  if (kinds.has('version-drift')) return 'version-drift'
  if (kinds.has('input-mismatch')) return 'input-mismatch'
  return 'comparable'
}

function sideMetric(value, status = 'observed') {
  return {
    value: value === undefined ? null : value,
    status: value === null || value === undefined ? 'unavailable' : status,
  }
}

function tokenSide(run, field) {
  const tokens = run.usage.tokens
  const value = tokens[field]
  if (value === null || value === undefined) {
    if (tokens.status === 'partial') return { value: null, status: 'partial' }
    if (tokens.status === 'estimated' && field !== 'totalTokens') {
      return { value: null, status: 'partial' }
    }
    return { value: null, status: 'unavailable' }
  }
  return { value, status: tokens.status }
}

function combineStatus(left, right) {
  if (left === 'unavailable' || right === 'unavailable') return 'unavailable'
  if (left === 'partial' || right === 'partial') return 'partial'
  if (left === 'estimated' || right === 'estimated') return 'estimated'
  return 'observed'
}

function deltaMetric(jsonSide, toonSide, betterWhen) {
  if (jsonSide.status === 'unavailable' || toonSide.status === 'unavailable') {
    return {
      status: 'unavailable',
      json: jsonSide.value,
      toon: toonSide.value,
      delta: null,
      outcome: null,
      betterWhen,
      jsonStatus: jsonSide.status,
      toonStatus: toonSide.status,
    }
  }
  const status = combineStatus(jsonSide.status, toonSide.status)
  const delta =
    status === 'observed' || status === 'estimated'
      ? toonSide.value - jsonSide.value
      : null
  let outcome = null
  if (delta !== null) {
    outcome = 'unchanged'
    if (delta !== 0) {
      if (betterWhen === 'lower') outcome = delta < 0 ? 'improvement' : 'regression'
      else outcome = delta > 0 ? 'improvement' : 'regression'
    }
  }
  return {
    status,
    json: jsonSide.value,
    toon: toonSide.value,
    delta,
    outcome,
    betterWhen,
    jsonStatus: jsonSide.status,
    toonStatus: toonSide.status,
  }
}

function statusFromValue(runStatus, value) {
  if (value === null || value === undefined) {
    if (runStatus === 'partial') return 'partial'
    return 'unavailable'
  }
  return runStatus
}

function costPerSuccessMetric(run) {
  if (run.task.success !== true) {
    return { value: null, status: 'unavailable', reason: 'no-success' }
  }
  const cost = run.usage.cost
  if (cost.usd === null || cost.status === 'unavailable') {
    return {
      value: null,
      status: cost.status === 'partial' ? 'partial' : 'unavailable',
      reason: 'cost-unavailable',
    }
  }
  return { value: cost.usd, status: cost.status, reason: null }
}

function buildDeltas(jsonRun, toonRun) {
  const jsonSummary = jsonRun.eventSummary
  const toonSummary = toonRun.eventSummary
  const jsonProtected =
    jsonRun.task.protectedState.status === 'unavailable'
      ? null
      : jsonRun.task.protectedState.violations.length
  const toonProtected =
    toonRun.task.protectedState.status === 'unavailable'
      ? null
      : toonRun.task.protectedState.violations.length
  const jsonViewsStatus =
    jsonRun.task.views.status === 'complete'
      ? 'observed'
      : jsonRun.task.views.status === 'partial'
        ? 'partial'
        : 'unavailable'
  const toonViewsStatus =
    toonRun.task.views.status === 'complete'
      ? 'observed'
      : toonRun.task.views.status === 'partial'
        ? 'partial'
        : 'unavailable'
  const jsonCost = costPerSuccessMetric(jsonRun)
  const toonCost = costPerSuccessMetric(toonRun)
  const jsonElapsed = sideMetric(jsonRun.task.elapsedMs)
  const toonElapsed = sideMetric(toonRun.task.elapsedMs)
  const jsonQuality =
    jsonRun.quality.status === 'observed'
      ? sideMetric(jsonRun.quality.score, 'observed')
      : jsonRun.quality.status === 'partial'
        ? sideMetric(jsonRun.quality.score, 'partial')
        : sideMetric(null, 'unavailable')
  const toonQuality =
    toonRun.quality.status === 'observed'
      ? sideMetric(toonRun.quality.score, 'observed')
      : toonRun.quality.status === 'partial'
        ? sideMetric(toonRun.quality.score, 'partial')
        : sideMetric(null, 'unavailable')
  return {
    success: deltaMetric(
      sideMetric(jsonRun.task.success ? 1 : 0),
      sideMetric(toonRun.task.success ? 1 : 0),
      'higher',
    ),
    wrongIds: deltaMetric(
      sideMetric(jsonRun.task.wrongIds.length),
      sideMetric(toonRun.task.wrongIds.length),
      'lower',
    ),
    protectedViolations: deltaMetric(
      { value: jsonProtected, status: jsonProtected === null ? 'unavailable' : 'observed' },
      { value: toonProtected, status: toonProtected === null ? 'unavailable' : 'observed' },
      'lower',
    ),
    matchedViews: deltaMetric(
      { value: jsonRun.task.views.matched, status: jsonViewsStatus },
      { value: toonRun.task.views.matched, status: toonViewsStatus },
      'higher',
    ),
    taskFailures: deltaMetric(
      sideMetric(jsonSummary.failures),
      sideMetric(toonSummary.failures),
      'lower',
    ),
    retries: deltaMetric(
      sideMetric(jsonSummary.retries),
      sideMetric(toonSummary.retries),
      'lower',
    ),
    elapsedMs: deltaMetric(jsonElapsed, toonElapsed, 'lower'),
    inputTokens: deltaMetric(
      tokenSide(jsonRun, 'inputTokens'),
      tokenSide(toonRun, 'inputTokens'),
      'lower',
    ),
    outputTokens: deltaMetric(
      tokenSide(jsonRun, 'outputTokens'),
      tokenSide(toonRun, 'outputTokens'),
      'lower',
    ),
    cacheReadTokens: deltaMetric(
      tokenSide(jsonRun, 'cacheReadTokens'),
      tokenSide(toonRun, 'cacheReadTokens'),
      'lower',
    ),
    cacheWriteTokens: deltaMetric(
      tokenSide(jsonRun, 'cacheWriteTokens'),
      tokenSide(toonRun, 'cacheWriteTokens'),
      'lower',
    ),
    reasoningTokens: deltaMetric(
      tokenSide(jsonRun, 'reasoningTokens'),
      tokenSide(toonRun, 'reasoningTokens'),
      'lower',
    ),
    totalTokens: deltaMetric(
      tokenSide(jsonRun, 'totalTokens'),
      tokenSide(toonRun, 'totalTokens'),
      'lower',
    ),
    blindedScore: deltaMetric(jsonQuality, toonQuality, 'higher'),
    costPerSuccess: deltaMetric(
      { value: jsonCost.value, status: jsonCost.status },
      { value: toonCost.value, status: toonCost.status },
      'lower',
    ),
  }
}

function compareMatchedViews(jsonRun, toonRun) {
  const jsonViews = jsonRun.task.views
  const toonViews = toonRun.task.views
  const required = Math.max(jsonViews.required, toonViews.required)
  const keys = [
    ...new Set([
      ...Object.keys(jsonViews.items),
      ...Object.keys(toonViews.items),
    ]),
  ].sort()
  const views = {}
  let matched = 0
  for (const key of keys) {
    const json = jsonViews.items[key] ?? null
    const toon = toonViews.items[key] ?? null
    let status = 'missing-both'
    let dimensionsMatch = null
    let hashesMatch = null
    if (json !== null && toon !== null) {
      dimensionsMatch = json.width === toon.width && json.height === toon.height
      hashesMatch = json.sha256 === toon.sha256
      status = dimensionsMatch ? 'matched' : 'dimension-mismatch'
    } else if (json !== null) {
      status = 'missing-toon'
    } else if (toon !== null) {
      status = 'missing-json'
    }
    if (status === 'matched') matched += 1
    views[key] = { json, toon, status, dimensionsMatch, hashesMatch }
  }
  let status = 'unavailable'
  if (required > 0 && matched === required) status = 'complete'
  else if (jsonViews.matched > 0 || toonViews.matched > 0) status = 'partial'
  return {
    status,
    matched,
    required,
    views,
    note:
      'Matched standardized review views; dimensions must match and hashes identify render artifacts without implying identical edits.',
  }
}

function evaluatePair({ status, comparable, jsonRun, toonRun, deltas, matchedViews, synthetic }) {
  const evaluation = {
    eligibility: { status: 'not-comparable', reasons: [status] },
    directionalPreference: null,
    winner: null,
    claimStatus: 'invalid-pair-no-winner',
  }
  if (!comparable) return evaluation
  const reasons = []
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }
  for (const [label, run] of [
    ['json', jsonRun],
    ['toon', toonRun],
  ]) {
    if (run.task.success !== true) add('task-failure')
    if (run.task.wrongIds.length > 0) {
      add('wrong-ids')
      add('incorrect-edit')
      add('fidelity-failure')
    }
    if (run.task.protectedState.status === 'unavailable') {
      add('protected-state-unavailable')
    } else if (run.task.protectedState.status !== 'preserved') {
      add('protected-state-violation')
      add('fidelity-failure')
    }
    if (run.quality.blinded !== true || run.quality.identityLeak) {
      add('unblinded-quality')
    }
    if (run.quality.status !== 'observed') {
      add(`blinded-quality-${run.quality.status}`)
    }
    if (run.exposure.status !== 'observed') {
      add(`exposure-${run.exposure.status}`)
    }
    if (run.exposure.observedFormat !== label) {
      add(`${label}-view-not-observed`)
    }
    const inputTokens = tokenSide(run, 'inputTokens')
    if (inputTokens.status !== 'observed') {
      add(`input-tokens-${inputTokens.status}`)
    }
  }
  if (matchedViews.status !== 'complete') {
    add(
      matchedViews.status === 'unavailable'
        ? 'matched-views-unavailable'
        : 'matched-views-incomplete',
    )
  }
  if (
    jsonRun.quality.status === 'observed' &&
    toonRun.quality.status === 'observed' &&
    typeof jsonRun.quality.score === 'number' &&
    typeof toonRun.quality.score === 'number' &&
    toonRun.quality.score < jsonRun.quality.score
  ) {
    add('blinded-score-regression')
  }
  const jsonUsageStatus = jsonRun.usage.tokens.status
  const toonUsageStatus = toonRun.usage.tokens.status
  if (jsonUsageStatus !== 'observed') add(`json-usage-${jsonUsageStatus}`)
  if (toonUsageStatus !== 'observed') add(`toon-usage-${toonUsageStatus}`)
  let directionalPreference = null
  if (reasons.length === 0) {
    const delta = deltas.inputTokens.delta
    if (delta === null) {
      add('input-token-delta-unavailable')
    } else if (delta < 0) {
      directionalPreference = 'toon'
    } else if (delta > 0) {
      directionalPreference = 'json'
    }
  }
  const eligible = reasons.length === 0
  let winner = null
  if (!synthetic && eligible) winner = directionalPreference
  let claimStatus
  if (!eligible) claimStatus = 'invalid-pair-no-winner'
  else if (synthetic) claimStatus = 'simulated-no-claim'
  else if (winner === null) claimStatus = 'no-measured-preference'
  else claimStatus = 'real-paired-evidence'
  return {
    eligibility: {
      status: eligible ? 'eligible' : 'rejected',
      reasons,
    },
    directionalPreference,
    winner,
    claimStatus,
  }
}

function availabilitySummary(arm) {
  return {
    armId: arm.armId,
    format: arm.format,
    status: arm.status,
    requestedModel: arm.requestedModel,
    unavailable: arm.unavailable,
    run: null,
  }
}

function buildPairReport(pair, { sheetFixture }) {
  const jsonArm = pair.arms.json ?? null
  const toonArm = pair.arms.toon ?? null
  const jsonRun = jsonArm?.status === 'available' ? jsonArm.run : null
  const toonRun = toonArm?.status === 'available' ? toonArm.run : null
  const missingData = []
  const mismatches = []

  if (!jsonArm) {
    missingData.push('json-arm-missing')
    mismatches.push({
      kind: 'missing-arm',
      code: 'json-arm-missing',
      field: 'json',
      json: null,
      toon: toonArm ? 'present' : null,
    })
  }
  if (!toonArm) {
    missingData.push('toon-arm-missing')
    mismatches.push({
      kind: 'missing-arm',
      code: 'toon-arm-missing',
      field: 'toon',
      json: jsonArm ? 'present' : null,
      toon: null,
    })
  }
  const unavailableCodes = []
  for (const [label, arm] of [
    ['json', jsonArm],
    ['toon', toonArm],
  ]) {
    if (arm?.status === 'unavailable') {
      missingData.push(`${label}-arm-unavailable:${arm.unavailable.code}`)
      unavailableCodes.push(`${label}:${arm.unavailable.code}`)
    }
  }
  if (jsonRun && toonRun) {
    mismatches.push(...collectPairMismatches(jsonRun, toonRun))
  }
  const violationsByFormat = {
    json: jsonRun ? budgetViolations(jsonRun) : [],
    toon: toonRun ? budgetViolations(toonRun) : [],
  }
  for (const [label, list] of Object.entries(violationsByFormat)) {
    for (const violation of list) {
      missingData.push(`${label}:${violation.code}`)
      mismatches.push({
        kind: 'budget-exceeded',
        code: violation.code,
        field: `${label}.${violation.field}`,
        json: label === 'json' ? `limit=${violation.limit};observed=${violation.observed}` : null,
        toon: label === 'toon' ? `limit=${violation.limit};observed=${violation.observed}` : null,
      })
    }
  }
  const status = pairStatusFor({
    jsonArm,
    toonArm,
    mismatches,
    violationsByFormat,
  })
  const comparable = status === 'comparable'
  let deltas = null
  let matchedViews = null
  let evaluation
  if (comparable) {
    deltas = buildDeltas(jsonRun, toonRun)
    matchedViews = compareMatchedViews(jsonRun, toonRun)
    evaluation = evaluatePair({
      status,
      comparable,
      jsonRun,
      toonRun,
      deltas,
      matchedViews,
      synthetic: sheetFixture,
    })
    for (const [label, run] of [
      ['json', jsonRun],
      ['toon', toonRun],
    ]) {
      if (run.exposure.status !== 'observed') {
        missingData.push(`${label}:exposure:${run.exposure.status}`)
      }
      if (run.usage.tokens.status !== 'observed') {
        missingData.push(`${label}:tokens:${run.usage.tokens.status}`)
      }
      if (run.quality.status !== 'observed') {
        missingData.push(`${label}:blinded-quality:${run.quality.status}`)
      }
      if (run.task.views.status !== 'complete') {
        missingData.push(`${label}:matched-views:${run.task.views.status}`)
      }
    }
  } else {
    evaluation = {
      eligibility: { status: 'not-comparable', reasons: [status] },
      directionalPreference: null,
      winner: null,
      claimStatus: 'invalid-pair-no-winner',
    }
    missingData.push(`not-comparable:${status}`)
    for (const mismatch of mismatches) {
      missingData.push(`mismatch:${mismatch.code}`)
    }
  }
  const modelId = jsonRun?.model.id ?? toonRun?.model.id ?? null
  const briefId = jsonRun?.scenario.briefId ?? toonRun?.scenario.briefId ?? null
  const scenarioId = jsonRun?.scenario.id ?? toonRun?.scenario.id ?? null
  return {
    pairId: pair.pairId,
    modelId,
    briefId,
    scenarioId,
    status,
    comparable,
    missingData: [...new Set(missingData)],
    mismatches,
    budgetViolations: violationsByFormat,
    json: jsonArm ? armSummary(jsonArm) : null,
    toon: toonArm ? armSummary(toonArm) : null,
    deltas,
    matchedViews,
    evaluation,
  }
}

function collectOutcomes(pairs) {
  const improvements = []
  const regressions = []
  for (const pair of pairs) {
    if (!pair.comparable || pair.deltas === null) continue
    for (const [metric, delta] of Object.entries(pair.deltas)) {
      if (delta.outcome !== 'improvement' && delta.outcome !== 'regression') continue
      const entry = {
        pairId: pair.pairId,
        modelId: pair.modelId,
        briefId: pair.briefId,
        metric,
        json: delta.json,
        toon: delta.toon,
        delta: delta.delta,
        betterWhen: delta.betterWhen,
      }
      if (delta.outcome === 'improvement') improvements.push(entry)
      else regressions.push(entry)
    }
  }
  const order = (left, right) => `${left.pairId}|${left.metric}`.localeCompare(`${right.pairId}|${right.metric}`)
  improvements.sort(order)
  regressions.sort(order)
  return { improvements, regressions }
}

export function buildFormatComparisonReport(input, options = {}) {
  const normalized = normalizeInput(input, options)
  const fixture = normalized.fixture
  const pairs = normalized.pairs.map((pair) =>
    buildPairReport(pair, { sheetFixture: fixture }),
  )
  const { improvements, regressions } = collectOutcomes(pairs)
  const comparablePairs = pairs.filter((pair) => pair.comparable)
  const rejectedPairs = pairs.filter(
    (pair) => pair.evaluation.eligibility.status === 'rejected',
  )
  const notComparablePairs = pairs.filter((pair) => !pair.comparable)
  const directionalPreferences = { json: 0, toon: 0, none: 0 }
  for (const pair of pairs) {
    const preference = pair.evaluation.directionalPreference
    directionalPreferences[preference ?? 'none'] += 1
  }
  const missingData = pairs.flatMap((pair) =>
    pair.missingData.map((entry) => `pair:${pair.pairId}:${entry}`),
  )
  if (fixture) missingData.push('real-model-runs:not-captured')
  const availableRuns = pairs.flatMap((pair) => {
    const runs = []
    if (pair.json?.run) runs.push(pair.json.run)
    if (pair.toon?.run) runs.push(pair.toon.run)
    return runs
  })
  const unavailableArms = []
  for (const pair of pairs) {
    if (pair.json?.status === 'unavailable') unavailableArms.push(pair.json)
    if (pair.toon?.status === 'unavailable') unavailableArms.push(pair.toon)
  }
  let attemptedRealCalls
  if (fixture) attemptedRealCalls = 0
  else if (normalized.attemptedRealCalls !== null) {
    attemptedRealCalls = normalized.attemptedRealCalls
  } else if (availableRuns.length === 0) {
    attemptedRealCalls = unavailableArms.reduce(
      (sum, arm) => sum + arm.unavailable.attemptedRealCalls,
      0,
    )
  } else {
    attemptedRealCalls = availableRuns.length
  }
  let evidenceStatus
  if (fixture) evidenceStatus = 'simulated-fixture'
  else if (comparablePairs.length === 0) evidenceStatus = 'unavailable'
  else if (comparablePairs.length === pairs.length) evidenceStatus = 'real-evidence'
  else evidenceStatus = 'partial-real-evidence'
  let claimedWinner = null
  if (!fixture && pairs.length > 0 && comparablePairs.length === pairs.length && rejectedPairs.length === 0) {
    const preferences = new Set(
      pairs.map((pair) => pair.evaluation.directionalPreference),
    )
    if (preferences.size === 1) {
      const only = [...preferences][0]
      if (only === 'json' || only === 'toon') claimedWinner = only
    }
  }
  const realModelCalls = {
    status: fixture
      ? 'synthetic-fixture'
      : availableRuns.length === 0
        ? 'unavailable'
        : 'recorded',
    attemptedRealCalls,
    synthetic: fixture,
    note: fixture
      ? 'Deterministic simulated fixture; no provider calls occur and no winner is claimed.'
      : availableRuns.length === 0
        ? 'No real model calls were captured; unavailable arms claim no result.'
        : 'Real paired run evidence captured from configured model sessions.',
  }
  return {
    schemaVersion: 1,
    kind: FORMAT_COMPARISON_KINDS.report,
    reportKind: fixture ? 'simulated-fixture' : 'paired-model-run',
    synthetic: fixture,
    simulated: fixture,
    fixtureId: normalized.fixtureId,
    source: normalized.fixtureId,
    note: normalized.note,
    evidenceStatus,
    fixedProfile: 'compact',
    comparisonScope: {
      dimension: 'result-view',
      arms: ['json', 'toon'],
      fixed: [
        'profile=compact',
        'guidance',
        'scenario/brief',
        'model',
        'host',
        'helper',
        'scene',
        'budget',
      ],
      note:
        'Only the model-facing result view and its observed exposure may differ within a pair.',
    },
    realModelCalls,
    claimedWinner,
    winnerClaim: {
      winner: claimedWinner,
      status: fixture
        ? 'none-simulated-fixture'
        : claimedWinner === null
          ? 'none-insufficient-or-invalid-evidence'
          : 'real-paired-evidence',
      policy:
        'Simulated fixture reports never claim a winner. Invalid, mismatched, budget-violating or fidelity-failing pairs cannot produce a winner.',
    },
    pairs,
    missingData: [...new Set(missingData)],
    summary: {
      pairsTotal: pairs.length,
      pairsComparable: comparablePairs.length,
      pairsRejected: rejectedPairs.length,
      pairsNotComparable: notComparablePairs.length,
      invalidPairs: pairs.length - comparablePairs.length,
      fidelityFailurePairs: pairs.filter((pair) =>
        pair.evaluation.eligibility.reasons.some(
          (reason) =>
            reason === 'fidelity-failure' ||
            reason === 'incorrect-edit' ||
            reason === 'wrong-ids' ||
            reason === 'protected-state-violation',
        ),
      ).length,
      directionalPreferences,
      improvements,
      regressions,
      improvementCount: improvements.length,
      regressionCount: regressions.length,
      claimedWinner,
      claimPolicy:
        'Deltas list measured improvements and regressions only; simulated fixture runs and invalid or fidelity-failing pairs never produce a winner.',
    },
    sampleSize: {
      pairCount: pairs.length,
      availableRuns: availableRuns.length,
      unavailableArms: unavailableArms.length,
      comparablePairs: comparablePairs.length,
      repeatedSamplesPerCell: 1,
      note:
        'One paired JSON/TOON run per pair and scenario; repeated real trials are required before promotion.',
    },
  }
}

function formatMaybe(value) {
  return value === null || value === undefined ? 'unknown' : String(value)
}

function formatMetricLine(label, delta) {
  if (!delta) {
    return `${label}: json=unknown toon=unknown delta=unknown status=unavailable outcome=unavailable`
  }
  const side = (value) => formatMaybe(value)
  return (
    `${label}: json=${side(delta.json)} toon=${side(delta.toon)} ` +
    `delta=${formatMaybe(delta.delta)} status=${delta.status} ` +
    `outcome=${formatMaybe(delta.outcome)}`
  )
}

export function formatFormatComparisonReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `simulated: ${report.simulated}`,
    `evidence-status: ${report.evidenceStatus}`,
    `attempted-real-calls: ${report.realModelCalls.attemptedRealCalls}`,
    `fixed-profile: ${report.fixedProfile}`,
    `pairs: ${report.summary.pairsTotal}`,
    `comparable-pairs: ${report.summary.pairsComparable}`,
    `rejected-pairs: ${report.summary.pairsRejected}`,
    `not-comparable-pairs: ${report.summary.pairsNotComparable}`,
    `improvements: ${report.summary.improvementCount}`,
    `regressions: ${report.summary.regressionCount}`,
    `claimed-winner: ${report.summary.claimedWinner === null ? 'none' : report.summary.claimedWinner}`,
  ]
  for (const pair of report.pairs) {
    const evaluation = pair.evaluation
    lines.push(
      `pair ${pair.pairId}: status=${pair.status} comparable=${pair.comparable} ` +
        `eligibility=${evaluation.eligibility.status} ` +
        `preference=${evaluation.directionalPreference ?? 'none'} ` +
        `winner=${evaluation.winner ?? 'none'} claim=${evaluation.claimStatus}`,
    )
    if (evaluation.eligibility.reasons.length > 0) {
      lines.push(`  rejection-reasons: ${evaluation.eligibility.reasons.join(', ')}`)
    }
    const deltas = pair.deltas
    lines.push(`  ${formatMetricLine('input-tokens', deltas?.inputTokens)}`)
    lines.push(`  ${formatMetricLine('output-tokens', deltas?.outputTokens)}`)
    lines.push(`  ${formatMetricLine('cache-read-tokens', deltas?.cacheReadTokens)}`)
    lines.push(`  ${formatMetricLine('cache-write-tokens', deltas?.cacheWriteTokens)}`)
    lines.push(`  ${formatMetricLine('success', deltas?.success)}`)
    lines.push(`  ${formatMetricLine('wrong-ids', deltas?.wrongIds)}`)
    lines.push(`  ${formatMetricLine('protected-violations', deltas?.protectedViolations)}`)
    lines.push(`  ${formatMetricLine('matched-views', deltas?.matchedViews)}`)
    lines.push(`  ${formatMetricLine('task-failures', deltas?.taskFailures)}`)
    lines.push(`  ${formatMetricLine('retries', deltas?.retries)}`)
    lines.push(`  ${formatMetricLine('elapsed-ms', deltas?.elapsedMs)}`)
    lines.push(`  ${formatMetricLine('blinded-score', deltas?.blindedScore)}`)
    lines.push(`  ${formatMetricLine('cost-per-success', deltas?.costPerSuccess)}`)
  }
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = { example: false, paired: null, checkFixtures: false, out: null, help: false }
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
    if (arg === '--paired' || arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--paired') options.paired = value
      if (arg === '--out') options.out = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/format-comparison.mjs ' +
  '(--example | --paired <input.json> | --check-fixtures) [--out <report.json>]'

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
  const modes = [options.example, options.paired !== null, options.checkFixtures].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error('choose exactly one of --example, --paired or --check-fixtures')
  }
  if (options.checkFixtures) {
    const fixtureInput = await readJsonFile(
      DEFAULT_FORMAT_COMPARISON_FIXTURE_PATH,
      'could not read format comparison fixture',
    )
    const fixtureReport = buildFormatComparisonReport(fixtureInput)
    const sampleReport = await readJsonFile(
      DEFAULT_FORMAT_COMPARISON_SAMPLE_REPORT_PATH,
      'could not read format comparison sample report',
    )
    const unavailableInput = await readJsonFile(
      DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_INPUT_PATH,
      'could not read format comparison unavailable input',
    )
    const unavailableReport = buildFormatComparisonReport(unavailableInput)
    const unavailableSample = await readJsonFile(
      DEFAULT_FORMAT_COMPARISON_UNAVAILABLE_REPORT_PATH,
      'could not read format comparison unavailable report',
    )
    const fixtureMatches = reportsEqual(fixtureReport, sampleReport)
    const unavailableMatches = reportsEqual(unavailableReport, unavailableSample)
    io.stdout.write(
      [
        `fixture-sample: ${fixtureMatches ? 'match' : 'drift'}`,
        `fixture-evidence-status: ${fixtureReport.evidenceStatus}`,
        `fixture-claimed-winner: ${fixtureReport.summary.claimedWinner ?? 'none'}`,
        `fixture-rejected-pairs: ${fixtureReport.summary.pairsRejected}`,
        `unavailable-report: ${unavailableMatches ? 'match' : 'drift'}`,
        `unavailable-evidence-status: ${unavailableReport.evidenceStatus}`,
        `unavailable-claimed-winner: ${unavailableReport.summary.claimedWinner ?? 'none'}`,
      ].join('\n') + '\n',
    )
    if (!fixtureMatches || !unavailableMatches) return 1
    return 0
  }
  const inputPath = options.example
    ? DEFAULT_FORMAT_COMPARISON_FIXTURE_PATH
    : options.paired
  const input = await readJsonFile(inputPath, 'could not read format comparison input')
  const report = buildFormatComparisonReport(input)
  io.stdout.write(`${formatFormatComparisonReport(report)}\n`)
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write format comparison report')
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
      `error: ${error instanceof Error ? error.message : 'format comparison failed'}`,
    )
    process.exitCode = 1
  }
}
