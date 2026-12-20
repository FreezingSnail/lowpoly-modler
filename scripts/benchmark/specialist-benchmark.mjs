#!/usr/bin/env node
/**
 * Matched specialist-workflow benchmark recorder.
 *
 * Compares three arms on one matched disposable-project brief:
 *   A ordinary compact (single context)
 *   B staged single-context guidance (same compact catalog/tool access)
 *   C same stages across fresh contexts with independent review
 *
 * Deterministic fixtures are always labelled simulated/synthetic and are
 * never presented as live model runs. Missing telemetry stays null and is
 * listed in missingTelemetry instead of being inferred. Child-session usage
 * is counted once: totals sum each session's own usage and parent subtree
 * rollups are validated as cross-checks, never added again.
 *
 *   node scripts/benchmark/specialist-benchmark.mjs --example
 *   node scripts/benchmark/specialist-benchmark.mjs --run <run.json> [--out report.json]
 *   node scripts/benchmark/specialist-benchmark.mjs --dry-run <run.json>
 *   node scripts/benchmark/specialist-benchmark.mjs --check-fixtures
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { sanitizeEvent, summarizeEvents } from './event-recorder.mjs'

const HERE = new URL('./', import.meta.url)
export const DEFAULT_BRIEF_PATH = fileURLToPath(
  new URL('./specialist-benchmark-brief.json', HERE),
)
export const DEFAULT_FIXTURE_PATH = fileURLToPath(
  new URL('./specialist-benchmark-fixture.json', HERE),
)
export const DEFAULT_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-sample-report.json', HERE),
)
export const DEFAULT_UNAVAILABLE_INPUT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-unavailable.json', HERE),
)
export const DEFAULT_UNAVAILABLE_REPORT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-unavailable-report.json', HERE),
)
export const DEFAULT_MODE_C_FIXTURE_PATH = fileURLToPath(
  new URL('./specialist-benchmark-mode-c-fixture.json', HERE),
)
export const DEFAULT_MODE_C_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-mode-c-sample-report.json', HERE),
)
export const DEFAULT_HADAL_SCENARIO_PATH = fileURLToPath(
  new URL('./specialist-benchmark-hadal-scenario.json', HERE),
)
export const DEFAULT_HADAL_FIXTURE_PATH = fileURLToPath(
  new URL('./specialist-benchmark-hadal-fixture.json', HERE),
)
export const DEFAULT_HADAL_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-hadal-simulated-report.json', HERE),
)
export const DEFAULT_HADAL_UNAVAILABLE_INPUT_PATH = fileURLToPath(
  new URL('./specialist-benchmark-hadal-unavailable.json', HERE),
)

export const SPECIALIST_BENCHMARK_KINDS = {
  fixture: 'specialist-benchmark-fixture',
  modelRun: 'specialist-benchmark-model-run',
  report: 'specialist-benchmark-report',
}

export const SPECIALIST_MODE_C_KINDS = {
  fixture: 'specialist-benchmark-mode-c-fixture',
  report: 'specialist-benchmark-mode-c-report',
}

export const SPECIALIST_HADAL_KINDS = {
  scenario: 'specialist-benchmark-hadal-scenario',
  fixture: 'specialist-benchmark-hadal-fixture',
  modelRun: 'specialist-benchmark-hadal-model-run',
  report: 'specialist-benchmark-hadal-report',
}

export const HADAL_APPROVED_FRAMES = [0, 64, 104, 152, 192]
export const HADAL_STAGE_ORDER = [
  'director',
  'blockout',
  'geometry',
  'surface',
  'animation',
  'reviewer',
]

export const MODE_C_FALLBACK_WORKFLOW = 'staged-single-context'
export const MODE_C_EXCLUDED_SECTIONS = [
  'authorSelfAssessment',
  'handoffTranscript',
  'transcript',
  'credentials',
  'tokens',
  'approvals',
  'authorChanges',
  'unrestrictedHostTools',
]
const MODE_C_AUTHORING_ROLES = new Set(['blockout', 'geometry', 'surface', 'animation'])
const MODE_C_REVIEW_STATUSES = new Set([
  'completed',
  'fallback',
  'blocked',
  'cancelled',
  'timed-out',
  'failed',
  'budget-exhausted',
  'stalled-improvement',
  'review-loop-bound',
  'retry-bound-exhausted',
  'review-incomplete',
])

export const SPECIALIST_ARMS = [
  {
    armId: 'A',
    label: 'ordinary-compact',
    contextMode: 'single-context',
    stageSpecific: false,
    independentReview: false,
    catalogMode: 'compact',
    definition:
      'Ordinary compact profile: one generalist compact context completes the whole brief.',
  },
  {
    armId: 'B',
    label: 'staged-single-context',
    contextMode: 'single-context',
    stageSpecific: true,
    independentReview: false,
    catalogMode: 'compact-guidance',
    definition:
      'Guided staged prompts and shared brief/handoff in one context with the same full compact catalog/tool access and same-context review; guidance only, no permission transitions.',
  },
  {
    armId: 'C',
    label: 'staged-isolated-specialists',
    contextMode: 'fresh-contexts',
    stageSpecific: true,
    independentReview: true,
    catalogMode: 'role-filtered',
    definition:
      'Same stages across fresh child contexts with an independent read-only reviewer.',
  },
]

export const ROLE_IDS = [
  'compact',
  'director',
  'blockout',
  'geometry',
  'surface',
  'animation',
  'reviewer',
]

export const VIEW_PRESETS = [
  'front',
  'back',
  'left',
  'right',
  'three-quarter',
  'top',
  'side',
]

const ARM_BY_ID = new Map(SPECIALIST_ARMS.map((definition) => [definition.armId, definition]))
const ROLE_SET = new Set(ROLE_IDS)
const VIEW_SET = new Set(VIEW_PRESETS)
const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CODE_SLUG = /^[a-z][a-z0-9-]{0,63}$/
const UNSAFE_TEXT = /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|sk-[A-Za-z0-9])/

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

function optionalSafeText(value, label, options = {}) {
  if (value === undefined || value === null) return null
  return safeText(value, label, options)
}

function stableId(value, label) {
  if (typeof value !== 'string' || !STABLE_ID.test(value)) fail(`invalid ${label}`)
  return value
}

function optionalCount(value, label, { min = 0 } = {}) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < min) fail(`invalid ${label}`)
  return value
}

function requiredCount(value, label, { min = 0 } = {}) {
  const count = optionalCount(value, label, { min })
  if (count === null) fail(`invalid ${label}`)
  return count
}

function requiredNumber(value, label, { min = 0 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    fail(`invalid ${label}`)
  }
  return value
}

function optionalNumber(value, label, { min = 0 } = {}) {
  if (value === undefined || value === null) return null
  return requiredNumber(value, label, { min })
}

function booleanField(value, label) {
  if (typeof value !== 'boolean') fail(`invalid ${label}`)
  return value
}

function hexField(value, label, length = 16) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const pattern = length === 64 ? HEX64 : HEX16
  if (!pattern.test(value)) fail(`invalid ${label}`)
  return value
}

function roleField(value, label, { allowCompact = true } = {}) {
  if (!ROLE_SET.has(value)) fail(`invalid ${label}`)
  if (!allowCompact && value === 'compact') fail(`invalid ${label}`)
  return value
}

export function sha256Hex(text) {
  if (typeof text !== 'string') fail('invalid prompt')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sortedCounts(counts) {
  const sorted = {}
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key]
  return sorted
}

function loadJsonSync(path, label) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`could not read ${label} file`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`could not read ${label} file`)
  }
}

export function validateSpecialistBrief(doc) {
  assertObject(doc, 'specialist brief')
  if (doc.schemaVersion !== 1) fail('unsupported specialist brief schema')
  safeText(doc.id, 'brief id', { max: 120 })
  safeText(doc.title, 'brief title', { max: 160 })
  const prompt = safeText(doc.prompt, 'brief prompt', { max: 4000 })
  if (doc.promptSha256 !== sha256Hex(prompt)) fail('prompt hash mismatch')
  requiredCount(doc.requestedFinishRevision, 'brief requested finish revision', {
    min: 1,
  })
  const boundary = assertObject(doc.boundary, 'brief boundary')
  for (const field of ['client', 'project', 'isolation', 'capture']) {
    safeText(boundary[field], `brief boundary ${field}`, { max: 300 })
  }
  const project = assertObject(doc.disposableProject, 'disposable project')
  stableId(project.projectName, 'disposable project name')
  booleanField(project.resetBeforeRun, 'disposable project reset')
  booleanField(project.discardAfterRun, 'disposable project discard')
  if (!project.resetBeforeRun || !project.discardAfterRun) {
    fail('brief must require a disposable reset project')
  }
  safeText(project.note, 'disposable project note', { max: 300 })

  const occlusion = assertObject(doc.deliberateOcclusion, 'deliberate occlusion')
  stableId(occlusion.id, 'occlusion id')
  if (typeof occlusion.code !== 'string' || !CODE_SLUG.test(occlusion.code)) {
    fail('invalid occlusion code')
  }
  safeText(occlusion.description, 'occlusion description', { max: 300 })
  stableId(occlusion.subjectId, 'occlusion subject')
  stableId(occlusion.occluderId, 'occlusion occluder')
  safeText(occlusion.viewId, 'occlusion view', { max: 80 })
  stableId(occlusion.introducedAtStage, 'occlusion introduced stage')
  stableId(occlusion.correctedAtStage, 'occlusion corrected stage')

  if (!Array.isArray(doc.viewTargets) || doc.viewTargets.length === 0) {
    fail('invalid view targets')
  }
  const viewIds = new Set()
  for (const rawTarget of doc.viewTargets) {
    const target = assertObject(rawTarget, 'view target')
    const id = safeText(target.id, 'view target id', { max: 80 })
    if (viewIds.has(id)) fail('duplicate view target')
    viewIds.add(id)
    if (!VIEW_SET.has(target.view)) fail('invalid view target preset')
    safeText(target.cameraId, 'view target camera', { max: 80 })
    if (!['perspective', 'orthographic'].includes(target.projection)) {
      fail('invalid view target projection')
    }
    requiredNumber(target.yawDegrees, 'view target yaw', { min: -360 })
    requiredNumber(target.tiltDegrees, 'view target tilt', { min: -360 })
    requiredNumber(target.zoom, 'view target zoom', { min: 0.0001 })
    requiredNumber(target.padding, 'view target padding')
  }
  if (!viewIds.has(occlusion.viewId)) fail('occlusion view not in view targets')

  if (!Array.isArray(doc.stages) || doc.stages.length === 0) {
    fail('invalid brief stages')
  }
  const stageIds = new Set()
  for (const rawStage of doc.stages) {
    const stage = assertObject(rawStage, 'brief stage')
    const id = stableId(stage.id, 'stage id')
    if (stageIds.has(id)) fail('duplicate stage id')
    stageIds.add(id)
    roleField(stage.role, 'stage role', { allowCompact: false })
    safeText(stage.objective, 'stage objective', { max: 300 })
  }
  if (!stageIds.has(occlusion.introducedAtStage)) fail('unknown occlusion stage')
  if (!stageIds.has(occlusion.correctedAtStage)) fail('unknown occlusion stage')
  if (!stageIds.has('reviewer')) fail('brief must include reviewer stage')

  const budget = assertObject(doc.budget, 'brief budget')
  optionalCount(budget.maxCalls, 'brief max calls')
  optionalCount(budget.maxWallMs, 'brief max wall ms')
  optionalCount(budget.maxTokens, 'brief max tokens')
  optionalCount(budget.maxRequestBytes, 'brief max request bytes')
  safeText(budget.note, 'brief budget note', { max: 300 })
  return doc
}

export function loadSpecialistBrief(briefPath = DEFAULT_BRIEF_PATH) {
  const brief = loadJsonSync(briefPath, 'specialist brief')
  return validateSpecialistBrief(brief)
}

function normalizeModel(input, label = 'model') {
  const model = assertObject(input, label)
  const id = safeText(model.id, `${label} id`, { max: 120 })
  const version = optionalSafeText(model.version, `${label} version`, { max: 120 })
  const provider = optionalSafeText(model.provider, `${label} provider`, { max: 120 })
  return {
    id,
    version,
    versionStatus: version === null ? 'unavailable' : 'recorded',
    provider,
  }
}

function normalizeHost(input) {
  const host = assertObject(input, 'host')
  const normalized = {
    name: safeText(host.name, 'host name', { max: 80 }),
    version: safeText(host.version, 'host version', { max: 80 }),
    runtime: optionalSafeText(host.runtime, 'host runtime', { max: 80 }),
    runtimeVersion: optionalSafeText(host.runtimeVersion, 'host runtime version', {
      max: 80,
    }),
    platform: optionalSafeText(host.platform, 'host platform', { max: 80 }),
    architecture: optionalSafeText(host.architecture, 'host architecture', { max: 80 }),
    osVersion: optionalSafeText(host.osVersion, 'host os version', { max: 120 }),
  }
  return normalized
}

function normalizeHelper(input, label = 'helper') {
  const helper = assertObject(input, label)
  if (!['debug', 'release'].includes(helper.profile)) {
    fail(`invalid ${label} profile`)
  }
  if (!['full', 'compact'].includes(helper.catalogProfile)) {
    fail(`invalid ${label} catalog profile`)
  }
  const normalized = {
    serverName: safeText(helper.serverName, `${label} server name`, { max: 80 }),
    serverVersion: safeText(helper.serverVersion, `${label} server version`, {
      max: 80,
    }),
    protocolVersion: safeText(helper.protocolVersion, `${label} protocol version`, {
      max: 80,
    }),
    profile: helper.profile,
    catalogProfile: helper.catalogProfile,
    buildId: hexField(helper.buildId, `${label} build id`),
    catalogFingerprint: hexField(
      helper.catalogFingerprint,
      `${label} catalog fingerprint`,
    ),
    schemaFingerprint:
      helper.schemaFingerprint === undefined || helper.schemaFingerprint === null
        ? null
        : hexField(helper.schemaFingerprint, `${label} schema fingerprint`),
    binarySha256:
      helper.binarySha256 === undefined || helper.binarySha256 === null
        ? null
        : hexField(helper.binarySha256, `${label} binary sha256`, 64),
    identityStatus: null,
    verified: null,
    verifiedWith: null,
    role: null,
    toolsListWireBytes: optionalCount(
      helper.toolsListWireBytes,
      `${label} tools list wire bytes`,
    ),
    toolCount: optionalCount(helper.toolCount, `${label} tool count`),
    commandCount: optionalCount(helper.commandCount, `${label} command count`),
  }
  if (helper.identityStatus !== undefined && helper.identityStatus !== null) {
    if (!['match', 'drift', 'unavailable'].includes(helper.identityStatus)) {
      fail(`invalid ${label} identity status`)
    }
    normalized.identityStatus = helper.identityStatus
  }
  if (helper.verified !== undefined && helper.verified !== null) {
    normalized.verified = booleanField(helper.verified, `${label} verified`)
  }
  if (helper.verifiedWith !== undefined && helper.verifiedWith !== null) {
    normalized.verifiedWith = safeText(helper.verifiedWith, `${label} verified with`, {
      max: 160,
    })
  }
  if (helper.role !== undefined && helper.role !== null) {
    normalized.role = roleField(helper.role, `${label} role`)
  }
  return normalized
}

function normalizeCapabilities(input, label = 'capabilities') {
  const capabilities = assertObject(input, label)
  if (capabilities.profile !== 'compact') fail(`invalid ${label} profile`)
  const catalogRole = roleField(capabilities.catalogRole, `${label} catalog role`)
  const normalized = {
    profile: 'compact',
    catalogRole,
    roleFiltered: catalogRole !== 'compact',
    toolCount: optionalCount(capabilities.toolCount, `${label} tool count`),
    commandCount: optionalCount(capabilities.commandCount, `${label} command count`),
    readOnly: false,
  }
  if (capabilities.readOnly !== undefined && capabilities.readOnly !== null) {
    normalized.readOnly = booleanField(capabilities.readOnly, `${label} read only`)
  } else if (catalogRole === 'reviewer') {
    normalized.readOnly = true
  }
  if (catalogRole === 'reviewer' && normalized.readOnly !== true) {
    fail(`invalid ${label} reviewer read only`)
  }
  return normalized
}

const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'totalTokens',
  'costUsd',
  'durationMs',
]
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens']

function normalizeUsageFields(input, label) {
  const usage = assertObject(input, label)
  for (const key of Object.keys(usage)) {
    if (!USAGE_FIELDS.includes(key)) fail(`unknown ${label} field`)
  }
  const fields = {}
  for (const field of USAGE_FIELDS) {
    if (field === 'costUsd') {
      fields[field] = optionalNumber(usage[field], `${label} ${field}`)
    } else if (field === 'durationMs') {
      fields[field] = optionalNumber(usage[field], `${label} ${field}`)
    } else {
      fields[field] = optionalCount(usage[field], `${label} ${field}`)
    }
  }
  return fields
}

function emptyUsageFields() {
  return {
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    costUsd: null,
    durationMs: null,
  }
}

function usageStatus(fields) {
  const tokensMeasured = TOKEN_FIELDS.every((field) => fields[field] !== null)
  return {
    tokensStatus: tokensMeasured ? 'measured' : 'unavailable',
    costStatus: fields.costUsd !== null ? 'measured' : 'unavailable',
    timeStatus: fields.durationMs !== null ? 'measured' : 'unavailable',
  }
}

function normalizeSessionUsage(input, label) {
  if (input === undefined || input === null) {
    const own = emptyUsageFields()
    return { own, subtree: null, ownStatus: usageStatus(own) }
  }
  const usage = assertObject(input, label)
  for (const key of Object.keys(usage)) {
    if (key !== 'own' && key !== 'subtree') fail(`unknown ${label} field`)
  }
  const own =
    usage.own === undefined || usage.own === null
      ? emptyUsageFields()
      : normalizeUsageFields(usage.own, `${label} own`)
  const subtree =
    usage.subtree === undefined || usage.subtree === null
      ? null
      : normalizeUsageFields(usage.subtree, `${label} subtree`)
  return { own, subtree, ownStatus: usageStatus(own) }
}

function sumField(list, field) {
  if (list.length === 0) return null
  if (list.some((fields) => fields[field] === null)) return null
  return { value: list.reduce((sum, fields) => sum + fields[field], 0) }
}

function aggregateUsageFields(fieldList) {
  const tokensMeasured =
    fieldList.length > 0 &&
    fieldList.every((fields) => TOKEN_FIELDS.every((field) => fields[field] !== null))
  const tokensUnavailable = fieldList.filter((fields) =>
    TOKEN_FIELDS.some((field) => fields[field] === null),
  ).length
  const tokens = tokensMeasured
    ? {
        status: 'measured',
        inputTokens: fieldList.reduce((sum, fields) => sum + fields.inputTokens, 0),
        outputTokens: fieldList.reduce((sum, fields) => sum + fields.outputTokens, 0),
        reasoningTokens: fieldList.reduce(
          (sum, fields) => sum + fields.reasoningTokens,
          0,
        ),
        totalTokens: fieldList.reduce((sum, fields) => sum + fields.totalTokens, 0),
        reason: null,
      }
    : {
        status: 'unavailable',
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        reason: `sessions-unavailable=${tokensUnavailable}`,
      }
  const costMeasured =
    fieldList.length > 0 && fieldList.every((fields) => fields.costUsd !== null)
  const costUnavailable = fieldList.filter((fields) => fields.costUsd === null).length
  const cost = costMeasured
    ? {
        status: 'measured',
        costUsd: fieldList.reduce((sum, fields) => sum + fields.costUsd, 0),
        reason: null,
      }
    : {
        status: 'unavailable',
        costUsd: null,
        reason: `sessions-unavailable=${costUnavailable}`,
      }
  const timeMeasured =
    fieldList.length > 0 && fieldList.every((fields) => fields.durationMs !== null)
  const timeUnavailable = fieldList.filter(
    (fields) => fields.durationMs === null,
  ).length
  const time = timeMeasured
    ? {
        status: 'measured',
        durationMs: fieldList.reduce((sum, fields) => sum + fields.durationMs, 0),
        reason: null,
      }
    : {
        status: 'unavailable',
        durationMs: null,
        reason: `sessions-unavailable=${timeUnavailable}`,
      }
  return { tokens, cost, time }
}

function normalizeEvent(rawEvent, { session, briefStageIds, armId, label }) {
  const event = assertObject(rawEvent, label)
  const rawRole = event.role ?? session.role
  const role = roleField(rawRole, `${label} role`)
  const stageId = event.stageId ?? null
  if (stageId === null || !briefStageIds.has(stageId)) {
    fail(`invalid ${label} stage`)
  }
  let eventId = null
  if (event.eventId !== undefined && event.eventId !== null) {
    eventId = stableId(event.eventId, `${label} event id`)
  }
  const coreInput = { ...event }
  delete coreInput.role
  delete coreInput.stageId
  delete coreInput.eventId
  const clean = sanitizeEvent(coreInput)
  return {
    clean,
    role,
    stageId,
    eventId,
    armId,
  }
}

function summarizeCleanEvents(cleanEvents) {
  return summarizeEvents(cleanEvents)
}

function toolBytesFromSummary(summary) {
  const measured = summary.requestBytes !== null && summary.responseBytes !== null
  return {
    status: measured ? 'measured' : 'unavailable',
    requestBytes: measured ? summary.requestBytes : null,
    responseBytes: measured ? summary.responseBytes : null,
    totalBytes: measured ? summary.requestBytes + summary.responseBytes : null,
  }
}

function toolTimeFromCleanEvents(cleanEvents) {
  if (cleanEvents.length === 0) return null
  if (cleanEvents.some((event) => event.elapsedMs === null)) return null
  return cleanEvents.reduce((sum, event) => sum + event.elapsedMs, 0)
}

function collectUnique(list, keyFn = (value) => JSON.stringify(value)) {
  const seen = new Map()
  for (const value of list) {
    const key = keyFn(value)
    if (!seen.has(key)) seen.set(key, value)
  }
  return [...seen.values()]
}

function armDefinition(armId) {
  const definition = ARM_BY_ID.get(armId)
  if (!definition) fail('invalid arm id')
  return definition
}

function validateArmShape(arm, definition) {
  if (arm.label !== definition.label) fail('arm label mismatch')
  if (arm.contextMode !== definition.contextMode) fail('arm context mode mismatch')
  if (arm.stageSpecific !== definition.stageSpecific) fail('arm stage-specific mismatch')
  if (arm.independentReview !== definition.independentReview) {
    fail('arm independent-review mismatch')
  }
}

function normalizeVisualFindings(rawFindings, { brief, stageIds, armDefinition: definition, armId }) {
  if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
    fail('invalid visual findings')
  }
  const viewIds = new Set(brief.viewTargets.map((target) => target.id))
  const seen = new Set()
  const findings = rawFindings.map((rawFinding, index) => {
    const finding = assertObject(rawFinding, `visual finding ${index}`)
    const findingId = stableId(finding.findingId, 'finding id')
    if (seen.has(findingId)) fail('duplicate finding id')
    seen.add(findingId)
    const stageId = stableId(finding.stageId, 'finding stage')
    if (!stageIds.has(stageId)) fail('unknown finding stage')
    const role = roleField(finding.role, 'finding role')
    if (!CODE_SLUG.test(finding.code)) fail('invalid finding code')
    if (!['info', 'warning', 'error'].includes(finding.severity)) {
      fail('invalid finding severity')
    }
    stableId(finding.subjectId, 'finding subject')
    if (!viewIds.has(finding.viewId)) fail('unknown finding view')
    const revision = requiredCount(finding.revision, 'finding revision')
    if (!['open', 'fixed', 'deferred'].includes(finding.status)) {
      fail('invalid finding status')
    }
    const independent = booleanField(finding.independent, 'finding independent')
    const summary = safeText(finding.summary, 'finding summary', { max: 300 })
    let source = null
    if (finding.source !== undefined && finding.source !== null) {
      if (!['model', 'evaluator', 'host'].includes(finding.source)) {
        fail('invalid finding source')
      }
      source = finding.source
    }
    return {
      findingId,
      stageId,
      role,
      code: finding.code,
      severity: finding.severity,
      subjectId: finding.subjectId,
      viewId: finding.viewId,
      revision,
      status: finding.status,
      independent,
      summary,
      ...(source === null ? {} : { source }),
    }
  })
  const occlusionCode = brief.deliberateOcclusion.code
  const hasFixedOcclusion = findings.some(
    (finding) => finding.code === occlusionCode && finding.status === 'fixed',
  )
  if (definition.independentReview) {
    if (!findings.some((finding) => finding.role === 'reviewer' && finding.independent)) {
      fail('isolated arm requires independent reviewer finding')
    }
  } else if (findings.some((finding) => finding.independent)) {
    fail('non-independent arm cannot claim independent finding')
  }
  return { findings, hasFixedOcclusion }
}

function normalizeInterventions(rawInterventions, { stageIds }) {
  if (rawInterventions === undefined || rawInterventions === null) return []
  if (!Array.isArray(rawInterventions)) fail('invalid interventions')
  const seen = new Set()
  return rawInterventions.map((rawIntervention, index) => {
    const intervention = assertObject(rawIntervention, `intervention ${index}`)
    const interventionId = stableId(intervention.interventionId, 'intervention id')
    if (seen.has(interventionId)) fail('duplicate intervention id')
    seen.add(interventionId)
    const stageId = stableId(intervention.stageId, 'intervention stage')
    if (!stageIds.has(stageId)) fail('unknown intervention stage')
    if (!['host', 'user', 'reviewer', 'recovery'].includes(intervention.kind)) {
      fail('invalid intervention kind')
    }
    const revision = requiredCount(intervention.revision, 'intervention revision')
    const summary = safeText(intervention.summary, 'intervention summary', { max: 300 })
    return { interventionId, stageId, kind: intervention.kind, revision, summary }
  })
}

function normalizeRenders(rawRenders, { brief, briefStagesById, finishRevision, armId }) {
  if (rawRenders === undefined || rawRenders === null) return { items: [], byView: {} }
  if (!Array.isArray(rawRenders)) fail('invalid renders')
  const targetsById = new Map(brief.viewTargets.map((target) => [target.id, target]))
  const seen = new Set()
  const items = rawRenders.map((rawRender, index) => {
    const render = assertObject(rawRender, `render ${index}`)
    const viewId = safeText(render.viewId, 'render view id', { max: 80 })
    const target = targetsById.get(viewId)
    if (!target) fail('unknown render view target')
    const revision = requiredCount(render.revision, 'render revision')
    const sha256 = hexField(render.sha256, 'render sha256', 64)
    const width = requiredCount(render.width, 'render width', { min: 1 })
    const height = requiredCount(render.height, 'render height', { min: 1 })
    const stageId = render.stageId === undefined || render.stageId === null
      ? null
      : stableId(render.stageId, 'render stage')
    if (stageId !== null && !briefStagesById.has(stageId)) {
      fail('unknown render stage')
    }
    let role = null
    if (render.role !== undefined && render.role !== null) {
      role = roleField(render.role, 'render role')
    } else if (stageId !== null) {
      role = briefStagesById.get(stageId).role
    }
    const key = `${viewId}:${revision}`
    if (seen.has(key)) fail('duplicate render view revision')
    seen.add(key)
    return {
      viewId,
      view: target.view,
      cameraId: target.cameraId,
      projection: target.projection,
      yawDegrees: target.yawDegrees,
      tiltDegrees: target.tiltDegrees,
      zoom: target.zoom,
      padding: target.padding,
      stageId,
      role,
      revision,
      sha256,
      width,
      height,
    }
  })
  const byView = {}
  for (const target of brief.viewTargets) {
    const match = items.find(
      (item) => item.viewId === target.id && item.revision === finishRevision,
    )
    byView[target.id] = match
      ? { status: 'matched', render: match }
      : { status: 'missing', render: null }
  }
  const matchedViews = Object.entries(byView)
    .filter(([, value]) => value.status === 'matched')
    .map(([viewId]) => viewId)
  const missingViews = brief.viewTargets
    .map((target) => target.id)
    .filter((viewId) => !matchedViews.includes(viewId))
  return { items, byView, matchedViews, missingViews }
}

function finalizeRenders(brief, rawRenders, finishRevision) {
  const normalized = rawRenders && Array.isArray(rawRenders)
    ? rawRenders
    : []
  const matchedViews = []
  const missingViews = []
  const byView = {}
  for (const target of brief.viewTargets) {
    const match = normalized.find(
      (item) => item.viewId === target.id && item.revision === finishRevision,
    )
    if (match) {
      byView[target.id] = { status: 'matched', render: match }
      matchedViews.push(target.id)
    } else {
      byView[target.id] = { status: 'missing', render: null }
      missingViews.push(target.id)
    }
  }
  let status = 'unavailable'
  if (normalized.length > 0) {
    status = missingViews.length === 0 ? 'complete' : 'partial'
  }
  return {
    status,
    fixedViewTargets: true,
    requiredViews: brief.viewTargets.map((target) => target.id),
    matchedViews,
    missingViews,
    views: byView,
    items: normalized,
  }
}

const LIVE_CAPTURE_METHODS = [
  'live-opencode-session',
  'live-opencode-guided-session',
  'live-opencode-isolated-contexts',
]
const LIVE_RUN_STATUSES = [
  'completed',
  'budget-exceeded',
  'timeout',
  'failed',
  'partial',
]
const LIVE_UNSAFE_TEXT =
  /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9])/

function assertNoUnsafeStrings(value, label) {
  if (typeof value === 'string') {
    if (LIVE_UNSAFE_TEXT.test(value)) fail(`invalid ${label}`)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertNoUnsafeStrings(entry, label)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      assertNoUnsafeStrings(entry, `${label} ${key}`)
    }
  }
}

function normalizeLiveCapture(raw, { fixture, armId, sessionIds }) {
  if (raw === undefined || raw === null) return null
  if (fixture) fail('fixture cannot claim live capture')
  const capture = assertObject(raw, 'live capture')
  const provenance = safeText(capture.provenance, 'live capture provenance', { max: 80 })
  if (provenance !== 'live-model-run') fail('invalid live capture provenance')
  const method = safeText(capture.method, 'live capture method', { max: 80 })
  if (!LIVE_CAPTURE_METHODS.includes(method)) fail('invalid live capture method')
  if (armId === 'C' && method !== 'live-opencode-isolated-contexts') {
    fail('isolated arm requires isolated live capture method')
  }
  if (armId !== 'C' && method === 'live-opencode-isolated-contexts') {
    fail('single-context arm cannot claim isolated live capture')
  }
  if (!Array.isArray(capture.sessionIds) || capture.sessionIds.length === 0) {
    fail('invalid live capture session ids')
  }
  const captureSessionIds = capture.sessionIds.map((entry) =>
    stableId(entry, 'live capture session id'),
  )
  if (new Set(captureSessionIds).size !== captureSessionIds.length) {
    fail('duplicate live capture session id')
  }
  const expected = new Set(sessionIds)
  if (
    captureSessionIds.length !== sessionIds.length ||
    captureSessionIds.some((entry) => !expected.has(entry))
  ) {
    fail('live capture session mismatch')
  }
  const normalized = {
    provenance,
    method,
    sessionIds: captureSessionIds,
  }
  if (capture.runIds !== undefined && capture.runIds !== null) {
    if (!Array.isArray(capture.runIds) || capture.runIds.length === 0) {
      fail('invalid live capture run ids')
    }
    normalized.runIds = capture.runIds.map((entry) => stableId(entry, 'live capture run id'))
  }
  if (capture.reportedRunIds !== undefined && capture.reportedRunIds !== null) {
    if (!Array.isArray(capture.reportedRunIds)) fail('invalid reported run ids')
    normalized.reportedRunIds = capture.reportedRunIds.map((entry) =>
      stableId(entry, 'reported run id'),
    )
  }
  if (capture.checkpointSessionIds !== undefined && capture.checkpointSessionIds !== null) {
    if (!Array.isArray(capture.checkpointSessionIds)) fail('invalid checkpoint session ids')
    normalized.checkpointSessionIds = capture.checkpointSessionIds.map((entry) =>
      stableId(entry, 'checkpoint session id'),
    )
  }
  if (capture.opencodeMode !== undefined && capture.opencodeMode !== null) {
    normalized.opencodeMode = safeText(capture.opencodeMode, 'opencode mode', { max: 40 })
  }
  if (capture.realSessionCount !== undefined && capture.realSessionCount !== null) {
    const count = requiredCount(capture.realSessionCount, 'real session count', { min: 1 })
    if (count !== sessionIds.length) fail('real session count mismatch')
    normalized.realSessionCount = count
  }
  if (capture.sequentialWriter !== undefined && capture.sequentialWriter !== null) {
    normalized.sequentialWriter = booleanField(capture.sequentialWriter, 'sequential writer')
  }
  if (capture.capturedAt !== undefined && capture.capturedAt !== null) {
    normalized.capturedAt = safeText(capture.capturedAt, 'live capture timestamp', { max: 80 })
  }
  assertNoUnsafeStrings(normalized, 'live capture')
  return normalized
}

function normalizeCheckpointSessionIds(rawArm, liveCapture, { armId, normalizedSessions }) {
  const raw = rawArm.checkpointSessionIds ?? liveCapture?.checkpointSessionIds ?? null
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) fail('invalid checkpoint session ids')
  if (raw.length === 0) return []
  if (armId !== 'C') fail('checkpoint sessions require isolated arm')
  const ids = raw.map((entry) => stableId(entry, 'checkpoint session id'))
  if (new Set(ids).size !== ids.length) fail('duplicate checkpoint session id')
  const byId = new Map(normalizedSessions.map((session) => [session.sessionId, session]))
  for (const id of ids) {
    const session = byId.get(id)
    if (!session) fail('unknown checkpoint session')
    if (session.role !== 'reviewer' || !session.independent || !session.capabilities.readOnly) {
      fail('checkpoint session must be an independent read-only reviewer')
    }
    if (session.contextKind !== 'fresh') fail('checkpoint session must be fresh')
  }
  return ids
}

function validateLiveEvaluationReport(live, report, brief) {
  assertObject(live, 'live evaluation')
  if (live.kind !== 'specialist-benchmark-live-evaluation') {
    fail('invalid live evaluation kind')
  }
  if (live.schemaVersion !== 1) fail('invalid live evaluation schema')
  if (live.evidenceProvenance !== 'live-model-run') {
    fail('invalid live evaluation provenance')
  }
  if (live.synthetic === true || live.simulated === true) {
    fail('live evaluation cannot be synthetic')
  }
  assertNoUnsafeStrings(live, 'live evaluation')
  if (!Array.isArray(live.runs) || live.runs.length === 0) {
    fail('invalid live evaluation runs')
  }
  if (!assertObject(live.sampleSize, 'live evaluation sample size')) {
    fail('invalid live evaluation sample size')
  }
  const sample = live.sampleSize
  if (!Array.isArray(sample.sequence) || sample.sequence.some((arm) => !ARM_BY_ID.has(arm))) {
    fail('invalid live evaluation sequence')
  }
  requiredCount(sample.trials, 'live evaluation trials', { min: 1 })
  requiredCount(sample.totalRuns, 'live evaluation total runs', { min: 1 })
  if (sample.totalRuns !== live.runs.length) fail('live evaluation sample size mismatch')
  const armsById = new Map(report.arms.map((arm) => [arm.armId, arm]))
  const runIds = new Set()
  const runsByArm = new Map()
  for (const [index, rawRun] of live.runs.entries()) {
    const run = assertObject(rawRun, `live run ${index}`)
    const runId = stableId(run.runId, 'live run id')
    if (runIds.has(runId)) fail('duplicate live run id')
    runIds.add(runId)
    const armId = armDefinition(run.armId).armId
    const arm = armsById.get(armId)
    if (!arm || arm.status !== 'available') fail('live run missing available arm')
    runsByArm.set(armId, (runsByArm.get(armId) ?? 0) + 1)
    requiredCount(run.replicate, 'live run replicate', { min: 1 })
    if (!LIVE_RUN_STATUSES.includes(run.status)) fail('invalid live run status')
    if (!liveRunsHasRun(arm, runId)) fail('live run missing from arm capture')
    if (!Array.isArray(run.stageRequests)) fail('invalid live stage requests')
    if (!Array.isArray(run.correctionRequests)) fail('invalid live correction requests')
    const writes = assertObject(run.writes, 'live writes')
    requiredCount(writes.attempted, 'live writes attempted')
    requiredCount(writes.successful, 'live writes successful')
    requiredCount(writes.failed, 'live writes failed')
    requiredCount(writes.retries, 'live writes retries')
    const visibility = assertObject(run.targetVisibility, 'live visibility')
    if (!Array.isArray(visibility.checks)) fail('invalid live visibility checks')
    if (!['measured', 'unavailable'].includes(visibility.status)) {
      fail('invalid live visibility status')
    }
    const markings = assertObject(run.retainedMarkings, 'live retained markings')
    booleanField(markings.preserved, 'live retained markings preserved')
    const clip = assertObject(run.clipIntegrity, 'live clip integrity')
    booleanField(clip.preserved, 'live clip integrity preserved')
    const renders = assertObject(run.renders, 'live renders')
    for (const target of brief.viewTargets) {
      const ref = assertObject(renders[target.id], 'live render ref')
      hexField(ref.sha256, 'live render sha', 64)
    }
    const latency = assertObject(run.latency, 'live latency')
    requiredNumber(latency.wallMs, 'live latency wall ms')
    const tokens = assertObject(run.tokens, 'live tokens')
    if (!['measured', 'unavailable'].includes(tokens.status)) fail('invalid live token status')
    if (run.costUsd !== null && run.costUsd !== undefined) {
      requiredNumber(run.costUsd, 'live cost usd')
    }
    if (run.blindedScore !== null && run.blindedScore !== undefined) {
      requiredNumber(run.blindedScore, 'live blinded score', { min: 0 })
    }
    assertNoUnsafeStrings(run, 'live run')
  }
  for (const arm of report.arms) {
    if (arm.status === 'available' && (runsByArm.get(arm.armId) ?? 0) === 0) {
      fail('live evaluation missing arm run')
    }
  }
  const missing = []
  if (live.missingTelemetry !== undefined) {
    if (!Array.isArray(live.missingTelemetry)) fail('invalid live missing telemetry')
    for (const entry of live.missingTelemetry) {
      missing.push(safeText(entry, 'live missing telemetry', { max: 160 }))
    }
  }
  for (const entry of missing) {
    if (!report.missingTelemetry.includes(entry)) fail('live missing telemetry mismatch')
  }
  if (live.blindedEvaluation !== undefined && live.blindedEvaluation !== null) {
    const blinded = assertObject(live.blindedEvaluation, 'live blinded evaluation')
    if (blinded.schemaVersion !== undefined && blinded.schemaVersion !== 1) {
      fail('invalid live blinded schema')
    }
    if (blinded.blinded !== true) fail('live blinded evaluation not blinded')
    if (blinded.sawRunIdentity === true || blinded.sawBuildIdentity === true) {
      fail('live blinded evaluation saw identity')
    }
    if (!['scored', 'partial', 'unavailable'].includes(blinded.status)) {
      fail('invalid live blinded status')
    }
    const units = assertObject(blinded.units ?? {}, 'live blinded units')
    for (const [unitId, unit] of Object.entries(units)) {
      stableId(unitId, 'live blinded unit id')
      assertObject(unit, 'live blinded unit')
    }
    if (live.unitMapping !== undefined && live.unitMapping !== null) {
      const mapping = assertObject(live.unitMapping, 'live unit mapping')
      for (const [runId, unitId] of Object.entries(mapping)) {
        stableId(runId, 'live unit mapping run')
        stableId(unitId, 'live unit mapping unit')
      }
    }
    for (const run of live.runs) {
      if (run.blindedUnitId) {
        stableId(run.blindedUnitId, 'live run blinded unit')
        const unit = units[run.blindedUnitId]
        if (!unit) fail('live run blinded unit missing')
        if (run.blindedScore !== null && run.blindedScore !== unit.score) {
          fail('live blinded score mismatch')
        }
      }
    }
    assertNoUnsafeStrings(blinded, 'live blinded evaluation')
  }
  return live
}

function liveRunsHasRun(arm, runId) {
  if (!arm.liveCapture) return false
  const runIds = arm.liveCapture.reportedRunIds ?? arm.liveCapture.runIds ?? []
  return runIds.includes(runId)
}

function armFromInput(rawArm, { fixture, brief, briefById: _unused, armIndex }) {
  void _unused
  const arm = assertObject(rawArm, `arm ${armIndex}`)
  const armId = typeof arm.armId === 'string' ? arm.armId : arm.id
  const definition = armDefinition(armId)
  const status = arm.status ?? (arm.sessions !== undefined ? 'available' : 'unavailable')
  if (!['available', 'unavailable'].includes(status)) fail('invalid arm status')
  if (status === 'unavailable') {
    if (arm.sessions !== undefined && arm.sessions !== null) {
      fail('unavailable arm cannot include sessions')
    }
    if (arm.label !== undefined && arm.label !== definition.label) {
      fail('arm label mismatch')
    }
    if (arm.unavailable === undefined || arm.unavailable === null) {
      fail('invalid unavailable arm')
    }
    const unavailable = assertObject(arm.unavailable, 'arm unavailable')
    const code = safeText(unavailable.code, 'unavailable code', { max: 80 })
    const reason = safeText(unavailable.reason, 'unavailable reason', { max: 400 })
    const attemptedRealCalls = optionalCount(
      unavailable.attemptedRealCalls,
      'unavailable attempted real calls',
    )
    if (attemptedRealCalls === null) fail('invalid unavailable attempted real calls')
    if (unavailable.claimedResult !== undefined && unavailable.claimedResult !== null) {
      fail('unavailable arm cannot claim a result')
    }
    const requestedModel = safeText(arm.requestedModel, 'requested model', { max: 120 })
    return {
      status: 'unavailable',
      armId,
      definition,
      requestedModel,
      unavailable: {
        code,
        reason,
        attemptedRealCalls,
        claimedResult: null,
      },
    }
  }

  validateArmShape(arm, definition)
  const model = normalizeModel(arm.model, 'arm model')
  const helper = normalizeHelper(arm.helper, 'arm helper')
  const host = normalizeHost(arm.host)
  const capabilities = normalizeCapabilities(arm.capabilities, 'arm capabilities')
  if (capabilities.profile !== 'compact') fail('invalid arm profile')
  if (!Array.isArray(arm.sessions) || arm.sessions.length === 0) {
    fail('invalid sessions')
  }
  const briefStagesById = new Map(brief.stages.map((stage) => [stage.id, stage]))
  const briefStageIds = new Set(briefStagesById.keys())
  const viewIds = new Set(brief.viewTargets.map((target) => target.id))
  void viewIds

  const sessionIds = new Set()
  const eventIds = new Map()
  const normalizedSessions = []
  const rawSessions = arm.sessions.map((rawSession, index) => {
    const session = assertObject(rawSession, `session ${index}`)
    const sessionId = stableId(session.sessionId, 'session id')
    if (sessionIds.has(sessionId)) fail('duplicate session id')
    sessionIds.add(sessionId)
    return session
  })

  for (const [index, sessionRaw] of rawSessions.entries()) {
    const sessionId = sessionRaw.sessionId
    const label = `session ${sessionId}`
    const role = roleField(sessionRaw.role, `${label} role`)
    const contextKind = sessionRaw.contextKind ?? 'single'
    if (!['single', 'fresh'].includes(contextKind)) fail(`invalid ${label} context kind`)
    if (definition.contextMode === 'fresh-contexts' && contextKind !== 'fresh') {
      fail(`${label} must be a fresh context`)
    }
    if (definition.contextMode === 'single-context' && contextKind !== 'single') {
      fail(`${label} must be a single context`)
    }
    const independent =
      sessionRaw.independent === undefined
        ? false
        : booleanField(sessionRaw.independent, `${label} independent`)
    let parentSessionId = null
    if (sessionRaw.parentSessionId !== undefined && sessionRaw.parentSessionId !== null) {
      parentSessionId = stableId(sessionRaw.parentSessionId, `${label} parent`)
    }
    const sessionModel =
      sessionRaw.model === undefined || sessionRaw.model === null
        ? model
        : normalizeModel(sessionRaw.model, `${label} model`)
    const sessionHelper =
      sessionRaw.helper === undefined || sessionRaw.helper === null
        ? helper
        : normalizeHelper(sessionRaw.helper, `${label} helper`)
    const sessionHost =
      sessionRaw.host === undefined || sessionRaw.host === null
        ? host
        : normalizeHost(sessionRaw.host)
    const sessionCapabilities =
      sessionRaw.capabilities === undefined || sessionRaw.capabilities === null
        ? capabilities
        : normalizeCapabilities(sessionRaw.capabilities, `${label} capabilities`)
    if (
      sessionCapabilities.catalogRole !== 'compact' &&
      sessionCapabilities.catalogRole !== role
    ) {
      fail(`${label} catalog role mismatch`)
    }
    const usage = normalizeSessionUsage(sessionRaw.usage, `${label} usage`)
    if (!Array.isArray(sessionRaw.events) || sessionRaw.events.length === 0) {
      fail(`invalid ${label} events`)
    }
    const normalizedEvents = sessionRaw.events.map((rawEvent, eventIndex) => {
      const normalized = normalizeEvent(rawEvent, {
        session: { role },
        briefStageIds,
        armId,
        label: `${label} event ${eventIndex}`,
      })
      if (normalized.eventId !== null) {
        if (eventIds.has(normalized.eventId)) fail('duplicate event id')
        eventIds.set(normalized.eventId, sessionId)
      }
      return normalized
    })
    // Validate optional role-level usage allocations against the session own usage.
    let roleUsage = null
    if (sessionRaw.roleUsage !== undefined && sessionRaw.roleUsage !== null) {
      const rawRoleUsage = assertObject(sessionRaw.roleUsage, `${label} role usage`)
      roleUsage = {}
      const eventRoles = new Set(normalizedEvents.map((event) => event.role))
      for (const key of Object.keys(rawRoleUsage)) {
        const roleKey = roleField(key, `${label} role usage role`)
        if (!eventRoles.has(roleKey)) fail(`${label} role usage role has no events`)
        roleUsage[roleKey] = normalizeUsageFields(
          rawRoleUsage[key],
          `${label} role usage ${roleKey}`,
        )
      }
      for (const field of USAGE_FIELDS) {
        const values = Object.values(roleUsage).map((fields) => fields[field])
        const ownValue = usage.own[field]
        if (ownValue === null) {
          if (values.some((value) => value !== null)) fail(`${label} role usage mismatch`)
        } else {
          if (values.some((value) => value === null)) fail(`${label} role usage mismatch`)
          if (values.reduce((sum, value) => sum + value, 0) !== ownValue) {
            fail(`${label} role usage mismatch`)
          }
        }
      }
    }
    normalizedSessions.push({
      sessionId,
      role,
      contextKind,
      independent,
      parentSessionId,
      model: sessionModel,
      helper: sessionHelper,
      host: sessionHost,
      capabilities: sessionCapabilities,
      usage,
      roleUsage,
      events: normalizedEvents.map((event, eventIndex) => ({
        ...event.clean,
        seq: event.clean.seq ?? eventIndex,
        role: event.role,
        stageId: event.stageId,
        ...(event.eventId === null ? {} : { eventId: event.eventId }),
      })),
      cleanEvents: normalizedEvents.map((event) => event.clean),
      eventMeta: normalizedEvents.map((event) => ({
        role: event.role,
        stageId: event.stageId,
        eventId: event.eventId,
      })),
    })
  }

  for (const session of normalizedSessions) {
    if (session.parentSessionId !== null) {
      if (!sessionIds.has(session.parentSessionId)) fail('unknown parent session')
      if (session.parentSessionId === session.sessionId) fail('session parent cycle')
    }
  }
  // Cycle and descendant validation.
  const byId = new Map(normalizedSessions.map((session) => [session.sessionId, session]))
  function descendantsOf(sessionId, seen = new Set()) {
    if (seen.has(sessionId)) fail('session parent cycle')
    seen.add(sessionId)
    const children = normalizedSessions.filter(
      (session) => session.parentSessionId === sessionId,
    )
    const result = []
    for (const child of children) {
      result.push(child)
      result.push(...descendantsOf(child.sessionId, seen))
    }
    return result
  }
  for (const session of normalizedSessions) {
    session.children = descendantsOf(session.sessionId)
      .filter((descendant) => descendant.parentSessionId === session.sessionId)
      .map((descendant) => descendant.sessionId)
    const descendants = descendantsOf(session.sessionId)
    session.descendants = descendants.map((descendant) => descendant.sessionId)
    if (session.usage.subtree !== null) {
      if (descendants.length === 0) fail('subtree rollup without children')
      const subtreeMembers = [session, ...descendants]
      for (const field of USAGE_FIELDS) {
        const rollup = session.usage.subtree[field]
        if (rollup === null) continue
        if (subtreeMembers.some((member) => member.usage.own[field] === null)) {
          fail('subtree rollup mismatch')
        }
        const computed = subtreeMembers.reduce(
          (sum, member) => sum + member.usage.own[field],
          0,
        )
        if (computed !== rollup) fail('subtree rollup mismatch')
      }
      session.subtreeMatchesComputed = true
    } else {
      session.subtreeMatchesComputed = null
    }
  }

  const liveCapture = normalizeLiveCapture(arm.liveCapture, {
    fixture,
    armId,
    sessionIds: [...sessionIds],
  })
  const checkpointSessionIds = normalizeCheckpointSessionIds(arm, liveCapture, {
    armId,
    normalizedSessions,
  })

  // Arm structural invariants for A/B/C.
  if (definition.armId === 'B' && normalizedSessions.length !== 1) {
    fail('staged single-context arm requires one session')
  }
  if (definition.armId === 'A' && normalizedSessions.length !== 1) {
    fail('ordinary compact arm requires one session')
  }
  if (definition.armId === 'C') {
    if (normalizedSessions.length < 2) fail('isolated arm requires fresh child sessions')
    if (!normalizedSessions.some((session) => session.parentSessionId !== null)) {
      fail('isolated arm requires parent-child sessions')
    }
  }

  // Stages and per-stage revisions.
  if (!Array.isArray(arm.stages) || arm.stages.length !== brief.stages.length) {
    fail('invalid arm stages')
  }
  const stageRoleMap = new Map()
  const stages = arm.stages.map((rawStage, index) => {
    const stage = assertObject(rawStage, `stage ${index}`)
    const expected = brief.stages[index]
    if (stage.stageId !== expected.id) fail('stage order mismatch')
    const sessionId = stableId(stage.sessionId, 'stage session')
    const session = byId.get(sessionId)
    if (!session) fail('unknown stage session')
    const role = roleField(stage.role, 'stage role')
    if (definition.armId === 'A') {
      if (role !== 'compact') fail('ordinary compact stage role mismatch')
    } else {
      if (role !== expected.role) fail('stage role mismatch')
      if (session.role !== expected.role) {
        if (definition.armId === 'B' && session.role === 'director') {
          // B shares one director context; stage roles are carried by prompts/events.
        } else {
          fail('stage session role mismatch')
        }
      }
    }
    if (definition.armId === 'B' && sessionId !== normalizedSessions[0].sessionId) {
      fail('staged single-context stage must share the session')
    }
    if (definition.armId === 'C') {
      if (session.role !== expected.role) fail('isolated stage session role mismatch')
      if (stageRoleMap.has(sessionId)) fail('isolated stage requires fresh session')
    }
    if (definition.armId === 'A' && sessionId !== normalizedSessions[0].sessionId) {
      fail('ordinary compact stage must share the session')
    }
    stageRoleMap.set(sessionId, expected.role)
    const baselineRevision = requiredCount(stage.baselineRevision, 'stage baseline revision')
    const resultRevision = requiredCount(stage.resultRevision, 'stage result revision')
    if (resultRevision < baselineRevision) fail('stage revision moved backwards')
    if (index === 0 && baselineRevision !== 0) {
      fail('first stage baseline revision must be zero')
    }
    if (index > 0) {
      const previous = arm.stages[index - 1]
      if (baselineRevision !== previous.resultRevision) {
        fail('stage baseline revision mismatch')
      }
    }
    return {
      stageId: expected.id,
      briefRole: expected.role,
      role,
      sessionId,
      baselineRevision,
      resultRevision,
      objective: expected.objective,
    }
  })
  const usedSessions = new Set(stages.map((stage) => stage.sessionId))
  for (const id of checkpointSessionIds) usedSessions.add(id)
  for (const session of normalizedSessions) {
    if (!usedSessions.has(session.sessionId)) fail('session has no stage')
  }
  if (definition.armId === 'C') {
    if (new Set(stages.map((stage) => stage.sessionId)).size !== stages.length) {
      fail('isolated arm stages require distinct fresh contexts')
    }
    const reviewerStage = stages.find((stage) => stage.stageId === 'reviewer')
    const reviewerSession = byId.get(reviewerStage.sessionId)
    if (reviewerSession.role !== 'reviewer') fail('reviewer session role mismatch')
    if (!reviewerSession.independent) fail('reviewer session must be independent')
    if (!reviewerSession.capabilities.readOnly) fail('reviewer session must be read-only')
    if (reviewerSession.contextKind !== 'fresh') fail('reviewer session must be fresh')
    if (
      !normalizedSessions.some(
        (session) =>
          session.sessionId !== reviewerSession.sessionId &&
          session.parentSessionId === reviewerSession.parentSessionId,
      )
    ) {
      fail('reviewer session must be a sibling fresh context')
    }
  }

  const finishInput = assertObject(arm.finish, 'arm finish')
  const finishRevision = requiredCount(finishInput.revision, 'finish revision')
  const occlusionCorrected = booleanField(
    finishInput.occlusionCorrected,
    'finish occlusion corrected',
  )
  const paintPreserved = booleanField(finishInput.paintPreserved, 'finish paint preserved')
  const animationPreserved = booleanField(
    finishInput.animationPreserved,
    'finish animation preserved',
  )
  if (stages[stages.length - 1].resultRevision !== finishRevision) {
    fail('finish revision mismatch')
  }

  const { findings, hasFixedOcclusion } = normalizeVisualFindings(
    arm.visualFindings,
    { brief, stageIds: briefStageIds, armDefinition: definition, armId },
  )
  if (occlusionCorrected && !hasFixedOcclusion) {
    fail('occlusion correction lacks fixed finding')
  }
  if (!occlusionCorrected && hasFixedOcclusion) {
    fail('fixed occlusion finding contradicts finish')
  }
  const interventions = normalizeInterventions(arm.interventions, {
    stageIds: briefStageIds,
  })
  const rawRenders = normalizeRenders(arm.renders, {
    brief,
    briefStagesById,
    finishRevision,
    armId,
  })
  const renders = finalizeRenders(brief, rawRenders.items, finishRevision)

  // Per-stage metrics from events.
  const stageSummaries = stages.map((stage) => {
    const stageCleanEvents = []
    for (const session of normalizedSessions) {
      session.cleanEvents.forEach((clean, eventIndex) => {
        if (session.eventMeta[eventIndex].stageId === stage.stageId) {
          stageCleanEvents.push(clean)
        }
      })
    }
    const summary = summarizeCleanEvents(stageCleanEvents)
    const bytes = toolBytesFromSummary(summary)
    return {
      ...stage,
      metrics: {
        calls: summary.calls,
        failures: summary.failures,
        retries: summary.retries,
        successfulRetries: summary.successfulRetries,
        requestBytes: bytes.requestBytes,
        responseBytes: bytes.responseBytes,
        bytesStatus: bytes.status,
      },
    }
  })

  // Per-role aggregation.
  const allRoles = new Set()
  for (const session of normalizedSessions) {
    for (const meta of session.eventMeta) allRoles.add(meta.role)
  }
  for (const stage of stages) allRoles.add(stage.role)
  for (const finding of findings) allRoles.add(finding.role)
  const roles = {}
  for (const role of [...allRoles].sort()) {
    const roleEvents = []
    const roleStageEvents = []
    const roleSessionIds = []
    const roleModels = []
    const roleHelpers = []
    const roleCapabilities = []
    const roleToolsListBytes = new Set()
    const roleUsageFields = []
    for (const session of normalizedSessions) {
      const hasRoleEvent = session.eventMeta.some((meta) => meta.role === role)
      const servesStageRole = stages.some(
        (stage) => stage.role === role && stage.sessionId === session.sessionId,
      )
      if (!hasRoleEvent && !servesStageRole) continue
      if (!roleSessionIds.includes(session.sessionId)) roleSessionIds.push(session.sessionId)
      roleModels.push(session.model)
      roleHelpers.push(session.helper)
      roleCapabilities.push(session.capabilities)
      if (session.helper.toolsListWireBytes !== null) {
        roleToolsListBytes.add(session.helper.toolsListWireBytes)
      }
      session.cleanEvents.forEach((clean, eventIndex) => {
        if (session.eventMeta[eventIndex].role === role) {
          roleEvents.push(clean)
        }
      })
      if (session.roleUsage !== null && session.roleUsage[role] !== undefined) {
        roleUsageFields.push(session.roleUsage[role])
      } else if (session.role === role) {
        roleUsageFields.push(session.usage.own)
      }
    }
    for (const session of normalizedSessions) {
      session.cleanEvents.forEach((clean, eventIndex) => {
        if (session.eventMeta[eventIndex].role === role) {
          roleStageEvents.push(clean)
        }
      })
    }
    const summary = summarizeCleanEvents(roleEvents)
    const bytes = toolBytesFromSummary(summary)
    const roleUsage = aggregateUsageFields(roleUsageFields)
    const roleFindings = findings.filter((finding) => finding.role === role)
    const roleInterventions = interventions.filter((intervention) => {
      const stage = stages.find((entry) => entry.stageId === intervention.stageId)
      return stage !== undefined && stage.role === role
    })
    const roleRenders = renders.items.filter((render) => render.role === role)
    const uniqueModels = collectUnique(roleModels)
    const uniqueHelpers = collectUnique(roleHelpers)
    const uniqueCapabilities = collectUnique(roleCapabilities)
    const toolTimeMs = toolTimeFromCleanEvents(roleEvents)
    roles[role] = {
      role,
      sessionIds: roleSessionIds,
      calls: summary.calls,
      successes: summary.successes,
      failures: summary.failures,
      retries: summary.retries,
      successfulRetries: summary.successfulRetries,
      retryFailures: summary.retryFailures,
      callsByTool: sortedCounts(summary.callsByTool),
      failuresByErrorCode: sortedCounts(summary.failuresByErrorCode),
      toolBytes: bytes,
      toolsListWireBytes:
        roleToolsListBytes.size === 0
          ? null
          : [...roleToolsListBytes].reduce((sum, value) => sum + value, 0),
      toolsListWireBytesStatus: roleToolsListBytes.size === 0 ? 'unavailable' : 'recorded',
      toolTimeMs,
      time: {
        status: roleUsage.time.status,
        durationMs: roleUsage.time.durationMs,
        toolTimeMs,
      },
      tokens: roleUsage.tokens,
      cost: roleUsage.cost,
      model: uniqueModels.length > 0 ? uniqueModels[0] : null,
      helper: uniqueHelpers.length > 0 ? uniqueHelpers[0] : null,
      capabilities: uniqueCapabilities.length > 0 ? uniqueCapabilities[0] : null,
      identities: {
        models: uniqueModels,
        helpers: uniqueHelpers,
        capabilities: uniqueCapabilities,
      },
      visualFindings: roleFindings,
      findingsCount: roleFindings.length,
      interventions: roleInterventions,
      interventionsCount: roleInterventions.length,
      renders: {
        status: roleRenders.length > 0 ? 'recorded' : 'unavailable',
        count: roleRenders.length,
        views: roleRenders.map((render) => render.viewId),
        items: roleRenders,
      },
    }
  }

  const allCleanEvents = normalizedSessions.flatMap((session) => session.cleanEvents)
  const summary = summarizeCleanEvents(allCleanEvents)
  const toolBytes = toolBytesFromSummary(summary)
  const sessionOwnFields = normalizedSessions.map((session) => session.usage.own)
  const aggregated = aggregateUsageFields(sessionOwnFields)

  // Images/renders per role already computed; arm renders summary.
  const finish = {
    requestedRevision: brief.requestedFinishRevision,
    actualRevision: finishRevision,
    matchesRequested: finishRevision === brief.requestedFinishRevision,
    revisionStatus:
      finishRevision === brief.requestedFinishRevision ? 'matched' : 'mismatch',
    occlusionCorrected,
    paintPreserved,
    animationPreserved,
    status:
      finishRevision !== brief.requestedFinishRevision
        ? 'not-met'
        : occlusionCorrected && paintPreserved && animationPreserved
          ? 'met'
          : 'partial',
  }

  const missingTelemetry = []
  if (aggregated.tokens.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:tokens:unavailable`)
  }
  if (aggregated.cost.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:cost:unavailable`)
  }
  if (aggregated.time.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:time:unavailable`)
  }
  if (toolBytes.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:tool-bytes:unavailable`)
  }
  for (const session of normalizedSessions) {
    if (session.helper.toolsListWireBytes === null) {
      missingTelemetry.push(
        `session:${armId}:${session.sessionId}:tools-list-wire-bytes:unavailable`,
      )
    }
    for (const field of USAGE_FIELDS) {
      if (session.usage.own[field] === null) {
        missingTelemetry.push(
          `session:${armId}:${session.sessionId}:${field}:unavailable`,
        )
      }
    }
    if (session.model.version === null) {
      missingTelemetry.push(
        `session:${armId}:${session.sessionId}:model-version:unavailable`,
      )
    }
  }
  for (const role of Object.keys(roles)) {
    const roleEntry = roles[role]
    if (roleEntry.toolBytes.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:tool-bytes:unavailable`)
    }
    if (roleEntry.toolsListWireBytes === null) {
      missingTelemetry.push(`role:${armId}:${role}:tools-list-wire-bytes:unavailable`)
    }
    if (roleEntry.tokens.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:tokens:unavailable`)
    }
    if (roleEntry.cost.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:cost:unavailable`)
    }
    if (roleEntry.time.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:time:unavailable`)
    }
  }
  for (const viewId of renders.missingViews) {
    missingTelemetry.push(`arm:${armId}:render:${viewId}:missing`)
  }

  const sessionSummaries = normalizedSessions.map((session) => {
    const sessionSummary = summarizeCleanEvents(session.cleanEvents)
    const sessionBytes = toolBytesFromSummary(sessionSummary)
    const sessionRoles = [...new Set(session.eventMeta.map((meta) => meta.role))].sort()
    return {
      sessionId: session.sessionId,
      role: session.role,
      roles: sessionRoles,
      contextKind: session.contextKind,
      independent: session.independent,
      parentSessionId: session.parentSessionId,
      childSessionIds: session.children,
      descendantSessionIds: session.descendants,
      model: session.model,
      helper: session.helper,
      host: session.host,
      capabilities: session.capabilities,
      rolesPresent: sessionRoles,
      calls: sessionSummary.calls,
      successes: sessionSummary.successes,
      failures: sessionSummary.failures,
      retries: sessionSummary.retries,
      successfulRetries: sessionSummary.successfulRetries,
      toolBytes: sessionBytes,
      toolsListWireBytes: session.helper.toolsListWireBytes,
      toolTimeMs: toolTimeFromCleanEvents(session.cleanEvents),
      events: session.events,
      usage: {
        own: session.usage.own,
        subtree: session.usage.subtree,
        tokensStatus: session.usage.ownStatus.tokensStatus,
        costStatus: session.usage.ownStatus.costStatus,
        timeStatus: session.usage.ownStatus.timeStatus,
        subtreeMatchesComputed: session.subtreeMatchesComputed,
        roleUsage:
          session.roleUsage === null ? null : structuredClone(session.roleUsage),
      },
    }
  })

  const uniqueModels = collectUnique(
    normalizedSessions.map((session) => session.model),
  )
  const uniqueHelpers = collectUnique(
    normalizedSessions.map((session) => session.helper),
  )
  const uniqueHosts = collectUnique(normalizedSessions.map((session) => session.host))

  return {
    status: 'available',
    armId,
    label: definition.label,
    definition: { ...definition },
    simulated: fixture,
    model: uniqueModels[0] ?? model,
    models: uniqueModels,
    helper: uniqueHelpers[0] ?? helper,
    helpers: uniqueHelpers,
    hosts: uniqueHosts,
    host: uniqueHosts[0] ?? host,
    capabilities: sessionSummaries[0]?.capabilities ?? capabilities,
    sessions: sessionSummaries,
    roles,
    stages: stageSummaries,
    visualFindings: findings,
    interventions,
    toolBytes,
    toolsListWireBytes:
      uniqueHelpers.length === 0
        ? null
        : uniqueHelpers.reduce(
            (sum, entry) =>
              entry.toolsListWireBytes === null ? sum : sum + entry.toolsListWireBytes,
            0,
          ),
    calls: summary.calls,
    failures: summary.failures,
    successes: summary.successes,
    retries: summary.retries,
    successfulRetries: summary.successfulRetries,
    retryFailures: summary.retryFailures,
    callsByTool: sortedCounts(summary.callsByTool),
    failuresByErrorCode: sortedCounts(summary.failuresByErrorCode),
    time: {
      status: aggregated.time.status,
      durationMs: aggregated.time.durationMs,
      reason: aggregated.time.reason,
      toolTimeMs: toolTimeFromCleanEvents(allCleanEvents),
    },
    tokens: aggregated.tokens,
    cost: aggregated.cost,
    usageAggregation: {
      ownSessionsCounted: normalizedSessions.length,
      subtreeRollupsExcludedFromTotals: true,
      duplicateEventsRejected: true,
      sessionIds: normalizedSessions.map((session) => session.sessionId),
    },
    renders,
    finish,
    missingTelemetry: [...new Set(missingTelemetry)],
    ...(liveCapture === null ? {} : { liveCapture }),
    ...(checkpointSessionIds.length === 0 ? {} : { checkpointSessionIds }),
  }
}

function normalizeUnavailableArmSummary(arm, fixture) {
  const missingTelemetry = [
    `arm-unavailable:${arm.armId}:${arm.unavailable.code}`,
  ]
  return {
    status: 'unavailable',
    armId: arm.armId,
    label: arm.definition.label,
    definition: { ...arm.definition },
    simulated: fixture,
    requestedModel: arm.requestedModel,
    model: null,
    models: [],
    helper: null,
    helpers: [],
    hosts: [],
    host: null,
    capabilities: null,
    sessions: [],
    roles: {},
    stages: [],
    visualFindings: [],
    interventions: [],
    toolBytes: {
      status: 'unavailable',
      requestBytes: null,
      responseBytes: null,
      totalBytes: null,
    },
    toolsListWireBytes: null,
    calls: null,
    failures: null,
    successes: null,
    retries: null,
    successfulRetries: null,
    retryFailures: null,
    callsByTool: {},
    failuresByErrorCode: {},
    time: { status: 'unavailable', durationMs: null, reason: 'arm-unavailable', toolTimeMs: null },
    tokens: {
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      reason: 'arm-unavailable',
    },
    cost: { status: 'unavailable', costUsd: null, reason: 'arm-unavailable' },
    usageAggregation: null,
    renders: {
      status: 'unavailable',
      fixedViewTargets: true,
      requiredViews: [],
      matchedViews: [],
      missingViews: [],
      views: {},
      items: [],
    },
    finish: null,
    missingTelemetry,
    unavailable: arm.unavailable,
  }
}

export function validateSpecialistReport(report, briefDoc) {
  const brief = briefDoc ?? loadSpecialistBrief()
  assertObject(report, 'specialist report')
  if (report.schemaVersion !== 1) fail('unsupported specialist report schema')
  if (report.kind !== SPECIALIST_BENCHMARK_KINDS.report) fail('invalid report kind')
  if (typeof report.synthetic !== 'boolean') fail('invalid report synthetic flag')
  if (typeof report.simulated !== 'boolean') fail('invalid report simulated flag')
  if (report.simulated !== report.synthetic) fail('simulated flag mismatch')
  if (!Array.isArray(report.arms) || report.arms.length !== SPECIALIST_ARMS.length) {
    fail('invalid report arms')
  }
  const armIds = report.arms.map((arm) => arm.armId)
  if (armIds.join(',') !== SPECIALIST_ARMS.map((arm) => arm.armId).join(',')) {
    fail('invalid report arm order')
  }
  if (report.brief.id !== brief.id) fail('report brief mismatch')
  if (report.brief.promptSha256 !== sha256Hash(brief.prompt)) {
    fail('report prompt hash mismatch')
  }
  if (report.brief.requestedFinishRevision !== brief.requestedFinishRevision) {
    fail('report finish revision mismatch')
  }
  const missingAll = []
  for (const arm of report.arms) {
    if (!['available', 'unavailable'].includes(arm.status)) fail('invalid arm status')
    if (!Array.isArray(arm.missingTelemetry)) fail('invalid missing telemetry')
    missingAll.push(...arm.missingTelemetry)
    if (arm.status === 'unavailable') {
      if (arm.model !== null || arm.tokens.totalTokens !== null) {
        fail('unavailable arm claims telemetry')
      }
      if (arm.unavailable?.claimedResult !== null) fail('unavailable arm claims result')
      continue
    }
    if (!arm.usageAggregation?.subtreeRollupsExcludedFromTotals) {
      fail('invalid usage aggregation')
    }
    if (!arm.usageAggregation?.duplicateEventsRejected) {
      fail('invalid event aggregation')
    }
    if (!report.synthetic) {
      if (!arm.liveCapture) fail('model run arm missing live capture provenance')
      if (arm.liveCapture.provenance !== 'live-model-run') {
        fail('invalid live capture provenance')
      }
    } else if (arm.liveCapture) {
      fail('fixture cannot claim live capture')
    }
    const sessionIds = new Set(arm.sessions.map((session) => session.sessionId))
    if (sessionIds.size !== arm.sessions.length) fail('duplicate report session')
    if (Array.isArray(arm.checkpointSessionIds)) {
      for (const id of arm.checkpointSessionIds) {
        if (!sessionIds.has(id)) fail('checkpoint session missing')
        const session = arm.sessions.find((entry) => entry.sessionId === id)
        if (session.role !== 'reviewer' || !session.independent || !session.capabilities.readOnly) {
          fail('checkpoint session must be an independent read-only reviewer')
        }
      }
    } else if (arm.checkpointSessionIds !== undefined) {
      fail('invalid checkpoint session ids')
    }
    if (arm.usageAggregation.ownSessionsCounted !== arm.sessions.length) {
      fail('session aggregation mismatch')
    }
    // Totals must equal the sum of own sessions counted exactly once.
    const ownFields = arm.sessions.map((session) => session.usage.own)
    const expected = aggregateUsageFields(ownFields)
    if (arm.tokens.status !== expected.tokens.status) fail('token aggregation mismatch')
    if (arm.tokens.totalTokens !== expected.tokens.totalTokens) {
      fail('token total mismatch')
    }
    if (arm.cost.costUsd !== expected.cost.costUsd) fail('cost aggregation mismatch')
    if (arm.time.durationMs !== expected.time.durationMs) {
      fail('time aggregation mismatch')
    }
    if (arm.stages.length !== brief.stages.length) fail('stage count mismatch')
    if (arm.stages[arm.stages.length - 1].resultRevision !== arm.finish.actualRevision) {
      fail('finish stage revision mismatch')
    }
    if (arm.finish.requestedRevision !== brief.requestedFinishRevision) {
      fail('finish requested revision mismatch')
    }
    if (arm.renders.fixedViewTargets !== true) fail('render view target mismatch')
    for (const target of brief.viewTargets) {
      if (!(target.id in arm.renders.views)) fail('missing render view target')
    }
    const requiredRoles = Object.keys(arm.roles)
    if (requiredRoles.length === 0) fail('missing per-role summary')
    for (const role of requiredRoles) {
      const roleSummary = arm.roles[role]
      if (!ROLE_SET.has(role)) fail('invalid role summary')
      if (!roleSummary.toolBytes || !('status' in roleSummary.toolBytes)) {
        fail('missing role tool bytes')
      }
      if (roleSummary.tokens.status === 'measured') {
        if (roleSummary.tokens.totalTokens === null) fail('missing role token total')
      }
    }
  }
  const missingTelemetry = [...new Set(missingAll)]
  for (const entry of missingTelemetry) {
    if (!report.missingTelemetry.includes(entry)) fail('missing telemetry mismatch')
  }
  const sorted = [...report.missingTelemetry].sort((a, b) => a.localeCompare(b))
  if (report.missingTelemetry.some((entry, index) => entry !== sorted[index])) {
    fail('missing telemetry mismatch')
  }
  if (new Set(report.missingTelemetry).size !== report.missingTelemetry.length) {
    fail('missing telemetry mismatch')
  }
  if (report.liveEvaluation !== undefined && report.liveEvaluation !== null) {
    if (report.synthetic) fail('fixture cannot include live evaluation')
    validateLiveEvaluationReport(report.liveEvaluation, report, brief)
  } else if (!report.synthetic) {
    let hasAvailable = false
    for (const arm of report.arms) {
      if (arm.status === 'available') hasAvailable = true
    }
    if (hasAvailable) fail('model run missing live evaluation')
  }
  return report
}

function sha256Hash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function buildSpecialistReport(input, { briefDoc } = {}) {
  const brief = briefDoc ?? loadSpecialistBrief()
  validateSpecialistBrief(brief)
  assertObject(input, 'specialist input')
  if (input.schemaVersion !== 1) fail('unsupported specialist input schema')
  const fixture = input.kind === SPECIALIST_BENCHMARK_KINDS.fixture
  const modelRun = input.kind === SPECIALIST_BENCHMARK_KINDS.modelRun
  if (!fixture && !modelRun) fail('unsupported specialist kind')
  if (fixture && input.synthetic !== true) fail('fixture run must be marked synthetic')
  if (modelRun && input.synthetic === true) fail('model run cannot be synthetic')
  if (fixture) {
    const attempted = optionalCount(input.attemptedRealCalls, 'attempted real calls')
    if (attempted !== null && attempted !== 0) {
      fail('fixture cannot claim real calls')
    }
  }
  let fixtureId = null
  if (input.fixtureId !== undefined && input.fixtureId !== null) {
    if (modelRun) fail('model run cannot include fixture id')
    fixtureId = safeText(input.fixtureId, 'fixture id', { max: 120 })
  } else if (fixture) {
    fail('missing fixture id')
  }
  if (fixture && input.liveEvaluation !== undefined && input.liveEvaluation !== null) {
    fail('fixture cannot include live evaluation')
  }
  const note = optionalSafeText(input.note, 'specialist note', { max: 800 })
  const briefRef = input.brief
  if (briefRef !== undefined && briefRef !== null) {
    assertObject(briefRef, 'input brief reference')
    if (briefRef.id !== brief.id) fail('brief id mismatch')
    if (
      briefRef.promptSha256 !== undefined &&
      briefRef.promptSha256 !== null &&
      briefRef.promptSha256 !== sha256Hex(brief.prompt)
    ) {
      fail('prompt hash mismatch')
    }
  }
  if (!Array.isArray(input.arms) || input.arms.length !== SPECIALIST_ARMS.length) {
    fail('invalid arms')
  }
  const seenArmIds = new Set()
  const arms = input.arms.map((rawArm, index) => {
    const arm = assertObject(rawArm, `arm ${index}`)
    const armId = typeof arm.armId === 'string' ? arm.armId : arm.id
    const definition = armDefinition(armId)
    if (seenArmIds.has(armId)) fail('duplicate arm id')
    seenArmIds.add(armId)
    const normalized = armFromInput(arm, {
      fixture,
      brief,
      briefById: new Map(brief.stages.map((stage) => [stage.id, stage])),
      armIndex: index,
    })
    if (normalized.status === 'unavailable') {
      return normalizeUnavailableArmSummary(normalized, fixture)
    }
    const armMissing = normalized.missingTelemetry
    return {
      ...normalized,
      armId: definition.armId,
      missingTelemetry: armMissing,
    }
  })
  arms.sort(
    (left, right) =>
      SPECIALIST_ARMS.findIndex((arm) => arm.armId === left.armId) -
      SPECIALIST_ARMS.findIndex((arm) => arm.armId === right.armId),
  )
  const availableArms = arms.filter((arm) => arm.status === 'available')
  const unavailableArms = arms.filter((arm) => arm.status === 'unavailable')
  if (modelRun) {
    for (const arm of availableArms) {
      if (!arm.liveCapture) fail('model run arm missing live capture provenance')
    }
  }
  const missingData = []
  if (fixture) missingData.push('real-model-runs:not-captured')
  else if (availableArms.length === 0) missingData.push('real-model-runs:not-captured')
  for (const arm of unavailableArms) {
    for (const entry of arm.missingTelemetry) missingData.push(entry)
    missingData.push(
      `arm-unavailable:${arm.armId}:${arm.unavailable.code}:${arm.unavailable.reason}`,
    )
  }
  for (const arm of availableArms) {
    for (const entry of arm.missingTelemetry) missingData.push(entry)
  }
  let liveEvaluation = null
  if (input.liveEvaluation !== undefined && input.liveEvaluation !== null) {
    if (!modelRun) fail('live evaluation requires model run')
    const live = assertObject(input.liveEvaluation, 'live evaluation input')
    if (live.kind !== 'specialist-benchmark-live-evaluation') {
      fail('invalid live evaluation kind')
    }
    if (live.schemaVersion !== 1) fail('invalid live evaluation schema')
    if (live.evidenceProvenance !== 'live-model-run') {
      fail('invalid live evaluation provenance')
    }
    if (live.synthetic === true || live.simulated === true) {
      fail('live evaluation cannot be synthetic')
    }
    if (live.missingTelemetry !== undefined) {
      if (!Array.isArray(live.missingTelemetry)) fail('invalid live missing telemetry')
      for (const entry of live.missingTelemetry) {
        const clean = safeText(entry, 'live missing telemetry', { max: 160 })
        if (!missingData.includes(clean)) missingData.push(clean)
      }
    }
    liveEvaluation = structuredClone(live)
  }
  const uniqueMissing = [...new Set(missingData)].sort((a, b) => a.localeCompare(b))
  let attemptedRealCalls
  if (fixture) attemptedRealCalls = 0
  else {
    const provided = optionalCount(input.attemptedRealCalls, 'attempted real calls')
    if (provided !== null) attemptedRealCalls = provided
    else if (availableArms.length === 0) {
      attemptedRealCalls = unavailableArms.reduce(
        (sum, arm) => sum + arm.unavailable.attemptedRealCalls,
        0,
      )
    } else {
      attemptedRealCalls = availableArms.length
    }
  }
  let evidenceStatus
  if (fixture) evidenceStatus = 'synthetic-fixture'
  else if (availableArms.length === 0) evidenceStatus = 'unavailable'
  else if (availableArms.length === arms.length) evidenceStatus = 'real-evidence'
  else evidenceStatus = 'partial-real-evidence'
  const realModelCalls = {
    status: fixture
      ? 'synthetic-fixture'
      : availableArms.length === 0
        ? 'unavailable'
        : 'recorded',
    attemptedRealCalls,
    synthetic: fixture,
    note: fixture
      ? 'Deterministic simulated fixture; never counted as a live model run.'
      : availableArms.length === 0
        ? 'No live A/B/C specialist model sessions were captured; unavailable arms claim no result.'
        : 'Live model evidence captured from configured specialist sessions.',
  }
  const evidence = {
    status: evidenceStatus,
    simulated: fixture,
    provenance: fixture
      ? 'simulated-fixture'
      : availableArms.length === 0
        ? 'unavailable'
        : 'live-model-run',
    source: fixtureId,
    note: fixture
      ? 'All events, tokens, costs, renders and findings are simulated fixture data.'
      : availableArms.length === 0
        ? 'No simulated fixture data is presented as live evidence; no result is claimed.'
        : 'Live specialist run evidence.',
  }
  const report = {
    schemaVersion: 1,
    kind: SPECIALIST_BENCHMARK_KINDS.report,
    reportKind: fixture ? 'deterministic-fixture' : 'model-run',
    synthetic: fixture,
    simulated: fixture,
    fixtureId,
    source: fixtureId,
    note,
    evidenceStatus,
    evidence,
    realModelCalls,
    brief: {
      id: brief.id,
      title: brief.title,
      source: 'specialist-benchmark-brief.json',
      promptSha256: sha256Hex(brief.prompt),
      requestedFinishRevision: brief.requestedFinishRevision,
      disposableProject: structuredClone(brief.disposableProject),
      deliberateOcclusion: structuredClone(brief.deliberateOcclusion),
      viewTargets: structuredClone(brief.viewTargets),
      stages: brief.stages.map((stage) => ({ ...stage })),
      boundary: structuredClone(brief.boundary),
    },
    arms,
    summary: {
      armsTotal: arms.length,
      armsAvailable: availableArms.length,
      armsUnavailable: unavailableArms.length,
      sessionsTotal: availableArms.reduce((sum, arm) => sum + arm.sessions.length, 0),
      stagesTotal: availableArms.reduce((sum, arm) => sum + arm.stages.length, 0),
      visualFindings: availableArms.reduce(
        (sum, arm) => sum + arm.visualFindings.length,
        0,
      ),
      interventions: availableArms.reduce(
        (sum, arm) => sum + arm.interventions.length,
        0,
      ),
      byArm: arms.map((arm) => ({
        armId: arm.armId,
        label: arm.label,
        status: arm.status,
        sessions: arm.sessions.length,
        calls: arm.calls,
        retries: arm.retries,
        tokens:
          arm.tokens.status === 'measured' ? arm.tokens.totalTokens : null,
        costUsd: arm.cost.status === 'measured' ? arm.cost.costUsd : null,
        finish: arm.finish,
        renders: arm.renders.status,
      })),
      missingTelemetryCount: uniqueMissing.length,
      claimedWin: null,
      claimPolicy:
        'Simulated fixture evidence is labelled and never presented as a live model result; no winner is claimed by recording alone.',
    },
    missingTelemetry: uniqueMissing,
    ...(liveEvaluation === null ? {} : { liveEvaluation }),
  }
  return validateSpecialistReport(report, brief)
}

function normalizeModeCModel(input, label) {
  const model = assertObject(input, label)
  const provider = safeText(model.provider, `${label} provider`, { max: 120 })
  const id = safeText(model.model, `${label} model`, { max: 120 })
  return { provider, model: id }
}

function validateModeCModels(input) {
  const models = assertObject(input, 'mode C models')
  for (const key of Object.keys(models)) {
    if (key !== 'default' && key !== 'byRole') fail('invalid mode C models field')
  }
  const defaultChoice = normalizeModeCModel(models.default, 'mode C default model')
  let byRole = null
  if (models.byRole !== undefined && models.byRole !== null) {
    const rawByRole = assertObject(models.byRole, 'mode C role models')
    byRole = {}
    for (const [role, choice] of Object.entries(rawByRole)) {
      roleField(role, 'mode C role model role', { allowCompact: false })
      byRole[role] = normalizeModeCModel(choice, `mode C role model ${role}`)
    }
  }
  return {
    default: defaultChoice,
    byRole,
    resolve(role) {
      return (byRole && byRole[role]) || defaultChoice
    },
  }
}

function validateModeCConfig(input) {
  const config = assertObject(input, 'mode C config')
  if (config.version !== 1) fail('invalid mode C config version')
  if (config.workflow !== 'isolated-specialists') fail('invalid mode C workflow')
  const models = validateModeCModels(config.models)
  const budget = assertObject(config.budget, 'mode C budget')
  for (const key of Object.keys(budget)) {
    if (!['maxCalls', 'maxTokens', 'maxCostUsd', 'maxWallMs'].includes(key)) {
      fail('invalid mode C budget field')
    }
  }
  const maxCalls = requiredCount(budget.maxCalls, 'mode C max calls', { min: 1 })
  const maxTokens = requiredCount(budget.maxTokens, 'mode C max tokens', { min: 1 })
  const maxCostUsd = requiredNumber(budget.maxCostUsd, 'mode C max cost')
  if (maxCostUsd <= 0 || maxCostUsd > 1_000_000) fail('invalid mode C max cost')
  const maxWallMs = requiredCount(budget.maxWallMs, 'mode C max wall ms', { min: 1 })
  if (maxWallMs > 86_400_000) fail('invalid mode C max wall ms')

  if (!Array.isArray(config.stages) || config.stages.length === 0 || config.stages.length > 4) {
    fail('invalid mode C stages')
  }
  const stages = []
  for (const role of config.stages) {
    roleField(role, 'mode C stage role', { allowCompact: false })
    if (!MODE_C_AUTHORING_ROLES.has(role)) fail('invalid mode C stage role')
    if (stages.includes(role)) fail('duplicate mode C stage')
    stages.push(role)
  }
  if (!Array.isArray(config.reviewAfter) || config.reviewAfter.length === 0) {
    fail('invalid mode C review checkpoints')
  }
  const reviewAfter = []
  for (const role of config.reviewAfter) {
    roleField(role, 'mode C review checkpoint role', { allowCompact: false })
    if (!stages.includes(role) || reviewAfter.includes(role)) {
      fail('invalid mode C review checkpoint role')
    }
    reviewAfter.push(role)
  }
  if (!reviewAfter.includes(stages[stages.length - 1])) {
    fail('mode C final stage requires a review checkpoint')
  }
  const maxReviewRounds = requiredCount(config.maxReviewRounds, 'mode C max review rounds', {
    min: 1,
  })
  if (maxReviewRounds < reviewAfter.length || maxReviewRounds > 8) {
    fail('invalid mode C max review rounds')
  }
  const maxRetriesPerFinding = requiredCount(
    config.maxRetriesPerFinding,
    'mode C max retries per finding',
  )
  if (maxRetriesPerFinding > 4) fail('invalid mode C max retries per finding')
  const contextTimeoutMs = requiredCount(config.contextTimeoutMs, 'mode C context timeout', {
    min: 1,
  })
  if (contextTimeoutMs > 3_600_000) fail('invalid mode C context timeout')

  const delegation = assertObject(config.delegation, 'mode C delegation')
  for (const key of Object.keys(delegation)) {
    if (!['supported', 'fallback'].includes(key)) fail('invalid mode C delegation field')
  }
  const supported = booleanField(delegation.supported, 'mode C delegation supported')
  let fallback = null
  if (delegation.fallback !== undefined && delegation.fallback !== null) {
    fallback = safeText(delegation.fallback, 'mode C delegation fallback', { max: 80 })
    if (fallback !== MODE_C_FALLBACK_WORKFLOW) fail('invalid mode C delegation fallback')
  }
  return {
    version: 1,
    workflow: 'isolated-specialists',
    models,
    budget: { maxCalls, maxTokens, maxCostUsd, maxWallMs },
    stages,
    reviewAfter,
    maxReviewRounds,
    maxRetriesPerFinding,
    contextTimeoutMs,
    delegation: { supported, fallback },
  }
}

function normalizeModeCContext(rawContext, { index, brief, config, contextIds }) {
  const context = assertObject(rawContext, `mode C context ${index}`)
  const contextId = stableId(context.contextId, 'mode C context id')
  if (contextIds.has(contextId)) fail('duplicate mode C context id')
  contextIds.add(contextId)
  const role = roleField(context.role, 'mode C context role', { allowCompact: false })
  if (!['director', 'stage', 'review', 'correction'].includes(context.purpose)) {
    fail('invalid mode C context purpose')
  }
  if (context.contextKind !== 'fresh') fail('mode C context must be fresh')
  if (context.freshContext !== true) fail('mode C context must be fresh')
  const independent = booleanField(context.independent, 'mode C context independent')
  if (independent !== (role === 'reviewer')) {
    fail('mode C context independent flag mismatch')
  }
  const readOnly = booleanField(context.readOnly, 'mode C context read only')
  if ((role === 'reviewer') !== readOnly) fail('mode C context read only mismatch')
  const authoring = booleanField(context.authoring, 'mode C context authoring')
  if (authoring !== MODE_C_AUTHORING_ROLES.has(role)) {
    fail('mode C context authoring mismatch')
  }
  if (context.status !== 'completed') fail('mode C context status must be completed')
  const revision = optionalCount(context.revision, 'mode C context revision')
  if (revision === null) fail('invalid mode C context revision')

  if (!Array.isArray(context.allowedTools)) fail('invalid mode C context tools')
  const allowedTools = context.allowedTools.map((tool) =>
    safeText(tool, 'mode C context tool', { max: 80 }),
  )
  if (new Set(allowedTools).size !== allowedTools.length) fail('duplicate mode C context tool')
  if (!Array.isArray(context.allowedCommands)) fail('invalid mode C context commands')
  const allowedCommands = context.allowedCommands.map((command) =>
    safeText(command, 'mode C context command', { max: 80 }),
  )
  if (role === 'reviewer') {
    if (allowedCommands.length !== 0) fail('reviewer context cannot allow commands')
    for (const forbidden of [
      'apply_edits',
      'create_part',
      'style_parts',
      'save_project',
      'export_scene',
      'bake_surface_normals',
      'assign_normal_map',
    ]) {
      if (allowedTools.includes(forbidden)) fail('reviewer context has write tool')
    }
  }
  if (MODE_C_AUTHORING_ROLES.has(role) && !allowedTools.includes('apply_edits')) {
    fail('authoring context missing apply_edits')
  }
  if (role === 'director' && allowedTools.includes('apply_edits')) {
    fail('director context cannot author')
  }
  if (role !== 'director' && allowedTools.includes('export_scene')) {
    fail('only director context can export')
  }

  if (!Array.isArray(context.includedSections)) fail('invalid mode C included sections')
  const includedSections = context.includedSections.map((section) =>
    safeText(section, 'mode C included section', { max: 80 }),
  )
  for (const required of ['boundedBrief', 'approvedViews', 'roleGuidance']) {
    if (!includedSections.includes(required)) {
      fail('mode C context missing bounded section')
    }
  }
  if (includedSections.includes('unrestrictedHostTools')) {
    fail('mode C context cannot include unrestricted host tools')
  }
  if (!Array.isArray(context.excludedSections)) fail('invalid mode C excluded sections')
  const excludedSections = context.excludedSections.map((section) =>
    safeText(section, 'mode C excluded section', { max: 80 }),
  )
  for (const required of MODE_C_EXCLUDED_SECTIONS) {
    if (!excludedSections.includes(required)) fail('mode C context missing exclusion')
  }
  if (context.authorSelfAssessmentIncluded !== false) {
    fail('mode C context cannot include author self-assessment')
  }
  if (context.handoffTranscriptIncluded !== false) {
    fail('mode C context cannot include handoff transcript')
  }

  const approvedViewIds = Array.isArray(context.approvedViewIds)
    ? context.approvedViewIds.map((id) => safeText(id, 'mode C approved view', { max: 128 }))
    : fail('invalid mode C approved views')
  const recheckViewIds = Array.isArray(context.recheckViewIds)
    ? context.recheckViewIds.map((id) => safeText(id, 'mode C recheck view', { max: 128 }))
    : fail('invalid mode C recheck views')
  const routedFindingCodes = Array.isArray(context.routedFindingCodes)
    ? context.routedFindingCodes.map((code) => {
        if (typeof code !== 'string' || !CODE_SLUG.test(code)) {
          fail('invalid mode C routed finding code')
        }
        return code
      })
    : fail('invalid mode C routed findings')
  const verificationCriteria = Array.isArray(context.verificationCriteria)
    ? context.verificationCriteria.map((text) =>
        safeText(text, 'mode C verification criterion', { max: 512 }),
      )
    : fail('invalid mode C verification criteria')
  if (routedFindingCodes.length !== verificationCriteria.length) {
    fail('mode C routed finding criteria mismatch')
  }
  if (context.purpose === 'correction' && routedFindingCodes.length === 0) {
    fail('mode C correction context requires routed findings')
  }
  if (context.purpose === 'review' && recheckViewIds.length === 0) {
    fail('mode C reviewer context requires recheck views')
  }
  const writeLeaseId =
    context.writeLeaseId === undefined || context.writeLeaseId === null
      ? null
      : stableId(context.writeLeaseId, 'mode C write lease id')
  if (authoring && writeLeaseId === null) fail('mode C author context missing lease')
  if (!authoring && writeLeaseId !== null) fail('mode C reader context has write lease')

  const usage = normalizeSessionUsage(context.usage, `mode C context ${contextId} usage`)
  const model = config.models.resolve(role)
  return {
    contextId,
    role,
    purpose: context.purpose,
    contextKind: 'fresh',
    freshContext: true,
    independent,
    readOnly,
    authoring,
    model: { ...model },
    allowedTools,
    allowedCommands,
    includedSections,
    excludedSections,
    approvedViewIds,
    recheckViewIds,
    routedFindingCodes,
    verificationCriteria,
    authorSelfAssessmentIncluded: false,
    handoffTranscriptIncluded: false,
    status: 'completed',
    revision,
    writeLeaseId,
    usage,
    briefViewIds: brief.viewTargets.map((target) => target.id),
  }
}

function normalizeModeCReviewLoop(rawLoop, { contextsById, config, brief }) {
  if (!Array.isArray(rawLoop) || rawLoop.length === 0) {
    fail('invalid mode C review loop')
  }
  const briefViewIds = brief.viewTargets.map((target) => target.id)
  let sharedViews = null
  const reviewerContextIds = new Set()
  let lastRevision = 0
  const rounds = rawLoop.map((rawRound, index) => {
    const round = assertObject(rawRound, `mode C review round ${index}`)
    const roundNumber = requiredCount(round.round, 'mode C review round number', { min: 1 })
    if (roundNumber !== index + 1) fail('mode C review round order mismatch')
    const reviewerContextId = stableId(
      round.reviewerContextId,
      'mode C review reviewer context',
    )
    if (reviewerContextIds.has(reviewerContextId)) {
      fail('mode C review requires fresh reviewer context per round')
    }
    reviewerContextIds.add(reviewerContextId)
    const reviewerContext = contextsById.get(reviewerContextId)
    if (!reviewerContext || reviewerContext.role !== 'reviewer') {
      fail('mode C review reviewer context mismatch')
    }
    const revision = requiredCount(round.revision, 'mode C review revision')
    if (revision < lastRevision) fail('mode C review revision moved backwards')
    lastRevision = revision
    if (!['pass', 'revision-required', 'incomplete'].includes(round.outcome)) {
      fail('invalid mode C review outcome')
    }
    const evidenceComplete = booleanField(
      round.evidenceComplete,
      'mode C review evidence complete',
    )
    if (!Array.isArray(round.views) || round.views.length === 0) {
      fail('invalid mode C review views')
    }
    const views = round.views.map((view) => safeText(view, 'mode C review view', { max: 80 }))
    if (!briefViewIds.every((viewId) => views.includes(viewId))) {
      fail('mode C review missing approved view')
    }
    if (sharedViews === null) sharedViews = views
    else if (views.join(',') !== sharedViews.join(',')) {
      fail('mode C review must recheck the same views')
    }
    if (!Array.isArray(round.findings)) fail('invalid mode C review findings')
    const findings = round.findings.map((rawFinding) => {
      const finding = assertObject(rawFinding, 'mode C review finding')
      if (typeof finding.code !== 'string' || !CODE_SLUG.test(finding.code)) {
        fail('invalid mode C review finding code')
      }
      if (!['info', 'warning', 'blocking'].includes(finding.severity)) {
        fail('invalid mode C review finding severity')
      }
      const ownerRole = roleField(finding.ownerRole, 'mode C review owner role', {
        allowCompact: false,
      })
      if (!MODE_C_AUTHORING_ROLES.has(ownerRole)) {
        fail('invalid mode C review owner role')
      }
      if (!['measured', 'subjective'].includes(finding.basis)) {
        fail('invalid mode C review finding basis')
      }
      if (!Array.isArray(finding.affectedIds) || finding.affectedIds.length === 0) {
        fail('invalid mode C review affected ids')
      }
      const affectedIds = finding.affectedIds.map((id) =>
        stableId(id, 'mode C review affected id'),
      )
      const camera = assertObject(finding.camera, 'mode C review camera')
      const cameraKeys = Object.keys(camera).filter((key) => key !== 'pose')
      if (cameraKeys.length !== 1 || !['view', 'cameraId'].includes(cameraKeys[0])) {
        fail('invalid mode C review camera')
      }
      safeText(finding.verificationCriterion, 'mode C review criterion', { max: 512 })
      return {
        code: finding.code,
        severity: finding.severity,
        ownerRole,
        basis: finding.basis,
        affectedIds,
        camera: structuredClone(camera),
        verificationCriterion: finding.verificationCriterion,
      }
    })
    if (round.outcome === 'pass') {
      if (!evidenceComplete || findings.length !== 0) fail('invalid mode C pass verdict')
    }
    if (round.outcome === 'revision-required' && findings.length === 0) {
      fail('invalid mode C revision required verdict')
    }
    const routedOwnerRoles = []
    for (const finding of findings) {
      if (!routedOwnerRoles.includes(finding.ownerRole)) {
        routedOwnerRoles.push(finding.ownerRole)
      }
    }
    if (!Array.isArray(round.routedOwnerRoles)) fail('invalid mode C routed owner roles')
    const declaredOwners = round.routedOwnerRoles.map((role) =>
      roleField(role, 'mode C routed owner role', { allowCompact: false }),
    )
    if (declaredOwners.join(',') !== routedOwnerRoles.join(',')) {
      fail('mode C routed owner roles mismatch')
    }
    if (round.resolved !== true && round.resolved !== false) {
      fail('invalid mode C review resolved flag')
    }
    return {
      round: roundNumber,
      reviewerContextId,
      revision,
      outcome: round.outcome,
      evidenceComplete,
      views,
      findings,
      routedOwnerRoles,
      resolved: round.resolved,
    }
  })
  return rounds
}

function validateModeCWriteLeases(rawLeases, { contextsById }) {
  if (!Array.isArray(rawLeases)) fail('invalid mode C write leases')
  const activeByContext = new Set()
  const acquired = new Set()
  const released = new Set()
  let active = null
  for (const rawLease of rawLeases) {
    const transition = assertObject(rawLease, 'mode C write lease transition')
    if (!['acquired', 'released'].includes(transition.action)) {
      fail('invalid mode C write lease action')
    }
    const role = roleField(transition.role, 'mode C write lease role', {
      allowCompact: false,
    })
    if (!MODE_C_AUTHORING_ROLES.has(role)) fail('mode C write lease role not authoring')
    const contextId = stableId(transition.contextId, 'mode C write lease context')
    const context = contextsById.get(contextId)
    if (!context || context.role !== role) fail('mode C write lease context mismatch')
    if (transition.action === 'acquired') {
      if (active !== null) fail('mode C write lease overlap')
      if (activeByContext.has(contextId)) fail('mode C write lease reacquired')
      activeByContext.add(contextId)
      acquired.add(contextId)
      active = { contextId, role }
    } else {
      if (!active || active.contextId !== contextId || active.role !== role) {
        fail('mode C write lease release mismatch')
      }
      active = null
      released.add(contextId)
    }
  }
  if (active !== null) fail('mode C write lease left active')
  let authoringContexts = 0
  for (const context of contextsById.values()) {
    if (context.authoring) {
      authoringContexts += 1
      if (!acquired.has(context.contextId) || !released.has(context.contextId)) {
        fail('mode C authoring context missing lease')
      }
    } else if (acquired.has(context.contextId)) {
      fail('mode C reader context acquired write lease')
    }
  }
  if (authoringContexts === 0) fail('mode C run has no authoring context')
  return rawLeases.map((transition) => ({
    action: transition.action,
    role: transition.role,
    contextId: transition.contextId,
  }))
}

function normalizeModeCOrchestration(raw, { config, reviewLoop, contexts, writeLeases }) {
  const orchestration = assertObject(raw, 'mode C orchestration')
  if (!MODE_C_REVIEW_STATUSES.has(orchestration.status)) {
    fail('invalid mode C orchestration status')
  }
  const passed = booleanField(orchestration.passed, 'mode C passed')
  const complete = booleanField(orchestration.complete, 'mode C complete')
  if (passed && orchestration.status !== 'completed') {
    fail('mode C passed must be completed')
  }
  if (passed && !complete) fail('mode C passed must be complete')
  if (passed) {
    const lastRound = reviewLoop[reviewLoop.length - 1]
    if (lastRound.outcome !== 'pass' || !lastRound.evidenceComplete) {
      fail('mode C passed requires fresh review pass')
    }
  }
  const reviewRounds = requiredCount(orchestration.reviewRounds, 'mode C review rounds')
  if (reviewRounds < 1 || reviewRounds > config.maxReviewRounds) {
    fail('mode C review rounds out of bounds')
  }
  if (reviewRounds !== reviewLoop.length && orchestration.status === 'completed') {
    fail('mode C review round count mismatch')
  }
  const resolvedFindingCount = requiredCount(
    orchestration.resolvedFindingCount,
    'mode C resolved findings',
  )
  if (!Array.isArray(orchestration.unresolvedFindings)) {
    fail('invalid mode C unresolved findings')
  }
  const unresolvedFindings = orchestration.unresolvedFindings.map((finding) => {
    const entry = assertObject(finding, 'mode C unresolved finding')
    if (typeof entry.code !== 'string' || !CODE_SLUG.test(entry.code)) {
      fail('invalid mode C unresolved finding code')
    }
    const ownerRole = roleField(entry.ownerRole, 'mode C unresolved owner', {
      allowCompact: false,
    })
    if (!MODE_C_AUTHORING_ROLES.has(ownerRole)) {
      fail('invalid mode C unresolved owner role')
    }
    safeText(entry.verificationCriterion, 'mode C unresolved criterion', { max: 512 })
    return {
      code: entry.code,
      ownerRole,
      verificationCriterion: entry.verificationCriterion,
    }
  })
  if (passed && unresolvedFindings.length !== 0) {
    fail('passed mode C run cannot have unresolved findings')
  }
  if (orchestration.status === 'completed' && !passed) {
    fail('completed mode C run must pass')
  }
  if (
    ['stalled-improvement', 'review-loop-bound', 'budget-exhausted', 'cancelled', 'timed-out', 'failed', 'retry-bound-exhausted', 'review-incomplete'].includes(
      orchestration.status,
    ) &&
    unresolvedFindings.length === 0
  ) {
    fail('stopped mode C run must report unresolved findings honestly')
  }
  if (!Array.isArray(orchestration.budgetExceeded)) {
    fail('invalid mode C budget exceeded list')
  }
  const budgetExceeded = orchestration.budgetExceeded.map((entry) =>
    safeText(entry, 'mode C budget exceeded', { max: 80 }),
  )
  if (orchestration.status === 'budget-exhausted' && budgetExceeded.length === 0) {
    fail('budget-exhausted run must identify the exceeded budget')
  }
  if (orchestration.status !== 'budget-exhausted' && budgetExceeded.length !== 0) {
    fail('non-budget stop cannot claim exhausted budget')
  }
  const fallback =
    orchestration.fallback === undefined || orchestration.fallback === null
      ? null
      : assertObject(orchestration.fallback, 'mode C orchestration fallback')
  if (!config.delegation.supported) {
    if (!['fallback', 'blocked'].includes(orchestration.status)) {
      fail('unsupported delegation must stop or use explicit fallback')
    }
    if (!fallback || fallback.explicit !== true) {
      fail('unsupported delegation requires explicit fallback')
    }
  } else if (fallback !== null) {
    fail('supported delegation cannot report fallback')
  }
  if (fallback !== null) {
    if (fallback.explicit !== true) fail('fallback must be explicit')
    if (typeof fallback.workflow !== 'string') fail('invalid fallback workflow')
    if (fallback.workflow !== MODE_C_FALLBACK_WORKFLOW) {
      fail('invalid fallback workflow')
    }
    if (fallback.reason !== 'delegation-unsupported') fail('invalid fallback reason')
  }
  const singleWriterEnforced = booleanField(
    orchestration.singleWriterEnforced,
    'mode C single writer enforced',
  )
  const parallelReadersAllowed = booleanField(
    orchestration.parallelReadersAllowed,
    'mode C parallel readers allowed',
  )
  if (!singleWriterEnforced || !parallelReadersAllowed) {
    fail('mode C single writer and parallel readers must be enforced')
  }
  if (orchestration.approvalChanged !== false) {
    fail('mode C cannot claim approval change')
  }
  if (orchestration.userApprovalClaimed !== false) {
    fail('mode C cannot claim user approval')
  }

  const scenarios = assertObject(orchestration.stopScenarios, 'mode C stop scenarios')
  const expectedScenarios = [
    'cancellation',
    'stalledImprovement',
    'loopBound',
    'exhaustedBudget',
    'unsupportedDelegation',
  ]
  for (const key of expectedScenarios) {
    if (!(key in scenarios)) fail('mode C stop scenario missing')
  }
  const cancellation = assertObject(scenarios.cancellation, 'mode C cancellation scenario')
  if (cancellation.status !== 'cancelled' || cancellation.passed !== false) {
    fail('mode C cancellation scenario mismatch')
  }
  if (!(cancellation.unresolvedFindings >= 1)) {
    fail('mode C cancellation must keep unresolved findings')
  }
  if (cancellation.writeAccessReleased !== true) {
    fail('mode C cancellation must release write access')
  }
  const stalled = assertObject(scenarios.stalledImprovement, 'mode C stalled scenario')
  if (stalled.status !== 'stalled-improvement' || stalled.passed !== false) {
    fail('mode C stalled scenario mismatch')
  }
  if (!(stalled.unresolvedFindings >= 1)) {
    fail('mode C stalled scenario must keep unresolved findings')
  }
  const loopBound = assertObject(scenarios.loopBound, 'mode C loop bound scenario')
  if (loopBound.status !== 'review-loop-bound' || loopBound.passed !== false) {
    fail('mode C loop bound scenario mismatch')
  }
  if (!(loopBound.reviewRounds <= config.maxReviewRounds)) {
    fail('mode C loop bound scenario exceeds max rounds')
  }
  const exhausted = assertObject(scenarios.exhaustedBudget, 'mode C exhausted budget scenario')
  if (exhausted.status !== 'budget-exhausted' || exhausted.passed !== false) {
    fail('mode C exhausted budget scenario mismatch')
  }
  if (!Array.isArray(exhausted.budgetExceeded) || exhausted.budgetExceeded.length === 0) {
    fail('mode C exhausted budget scenario missing exceeded budget')
  }
  if (!(exhausted.unresolvedFindings >= 1)) {
    fail('mode C exhausted budget must keep unresolved findings')
  }
  const unsupported = assertObject(
    scenarios.unsupportedDelegation,
    'mode C unsupported delegation scenario',
  )
  if (unsupported.status !== 'fallback' || unsupported.passed !== false) {
    fail('mode C unsupported delegation scenario mismatch')
  }
  if (unsupported.explicit !== true) fail('mode C unsupported delegation must be explicit')
  if (unsupported.fallback !== MODE_C_FALLBACK_WORKFLOW) {
    fail('mode C unsupported delegation fallback mismatch')
  }
  if (unsupported.contextsExecuted !== 0) {
    fail('mode C unsupported delegation cannot execute contexts')
  }
  for (const scenario of [cancellation, stalled, loopBound, exhausted, unsupported]) {
    if (scenario.approvalChanged !== false || scenario.userApprovalClaimed !== false) {
      fail('mode C stop scenario cannot claim approval')
    }
  }
  // Routed owner roles must have fresh authoring contexts carrying the
  // finding codes; every review round uses a distinct reviewer context.
  for (const round of reviewLoop) {
    for (const ownerRole of round.routedOwnerRoles) {
      const codes = round.findings
        .filter((finding) => finding.ownerRole === ownerRole)
        .map((finding) => finding.code)
      const routedContext = contexts.find(
        (context) =>
          context.role === ownerRole &&
          codes.every((code) => context.routedFindingCodes.includes(code)),
      )
      if (!routedContext) fail('mode C finding was not routed to owner context')
    }
  }
  if (orchestration.status === 'completed') {
    const lastRound = reviewLoop[reviewLoop.length - 1]
    if (lastRound.outcome !== 'pass' || !lastRound.resolved) {
      fail('mode C completed run requires resolved fresh review pass')
    }
  }

  return {
    status: orchestration.status,
    passed,
    complete,
    reviewRounds,
    resolvedFindingCount,
    unresolvedFindings,
    budgetExceeded,
    fallback: fallback === null ? null : structuredClone(fallback),
    singleWriterEnforced,
    parallelReadersAllowed,
    approvalChanged: false,
    userApprovalClaimed: false,
    stopScenarios: {
      cancellation: {
        status: 'cancelled',
        passed: false,
        unresolvedFindings: cancellation.unresolvedFindings,
        writeAccessReleased: true,
        approvalChanged: false,
        userApprovalClaimed: false,
      },
      stalledImprovement: {
        status: 'stalled-improvement',
        passed: false,
        unresolvedFindings: stalled.unresolvedFindings,
        reviewRounds: stalled.reviewRounds ?? null,
        approvalChanged: false,
        userApprovalClaimed: false,
      },
      loopBound: {
        status: 'review-loop-bound',
        passed: false,
        unresolvedFindings: loopBound.unresolvedFindings,
        reviewRounds: loopBound.reviewRounds ?? null,
        maxReviewRounds: config.maxReviewRounds,
        approvalChanged: false,
        userApprovalClaimed: false,
      },
      exhaustedBudget: {
        status: 'budget-exhausted',
        passed: false,
        unresolvedFindings: exhausted.unresolvedFindings,
        budgetExceeded: exhausted.budgetExceeded.map((entry) =>
          safeText(entry, 'mode C exhausted budget entry', { max: 80 }),
        ),
        approvalChanged: false,
        userApprovalClaimed: false,
      },
      unsupportedDelegation: {
        status: 'fallback',
        passed: false,
        explicit: true,
        fallback: MODE_C_FALLBACK_WORKFLOW,
        contextsExecuted: 0,
        approvalChanged: false,
        userApprovalClaimed: false,
      },
    },
  }
}

export function buildModeCReport(input, { briefDoc } = {}) {
  const brief = briefDoc ?? loadSpecialistBrief()
  validateSpecialistBrief(brief)
  assertObject(input, 'mode C input')
  if (input.schemaVersion !== 1) fail('unsupported mode C input schema')
  if (input.kind !== SPECIALIST_MODE_C_KINDS.fixture) fail('unsupported mode C kind')
  if (input.synthetic !== true) fail('mode C fixture must be marked synthetic')
  const attempted = optionalCount(input.attemptedRealCalls, 'mode C attempted real calls')
  if (attempted !== null && attempted !== 0) fail('mode C fixture cannot claim real calls')
  const fixtureId = safeText(input.fixtureId, 'mode C fixture id', { max: 120 })
  const note = optionalSafeText(input.note, 'mode C note', { max: 800 })
  const briefRef = input.brief
  if (briefRef === undefined || briefRef === null) fail('mode C fixture missing brief')
  assertObject(briefRef, 'mode C input brief')
  if (briefRef.id !== brief.id) fail('brief id mismatch')
  if (briefRef.promptSha256 !== sha256Hex(brief.prompt)) fail('prompt hash mismatch')

  const config = validateModeCConfig(input.config)
  const model = normalizeModel(input.model, 'mode C model')
  const host = normalizeHost(input.host)
  const helper = normalizeHelper(input.helper, 'mode C helper')
  if (!Array.isArray(input.contexts) || input.contexts.length === 0) {
    fail('mode C requires contexts')
  }
  if (input.contexts.length > 32) fail('invalid mode C context count')
  const contextIds = new Set()
  const contexts = input.contexts.map((rawContext, index) =>
    normalizeModeCContext(rawContext, { index, brief, config, contextIds }),
  )
  const contextsById = new Map(contexts.map((context) => [context.contextId, context]))
  const reviewLoop = normalizeModeCReviewLoop(input.reviewLoop, {
    contextsById,
    config,
    brief,
  })
  const writeLeases = validateModeCWriteLeases(input.writeLeases, { contextsById })
  const orchestration = normalizeModeCOrchestration(input.orchestration, {
    config,
    reviewLoop,
    contexts,
    writeLeases,
  })

  const ownFields = contexts.map((context) => context.usage.own)
  const aggregated = aggregateUsageFields(ownFields)
  const missingTelemetry = ['real-model-runs:not-captured']
  if (aggregated.tokens.status !== 'measured') missingTelemetry.push('mode-c:tokens:unavailable')
  if (aggregated.cost.status !== 'measured') missingTelemetry.push('mode-c:cost:unavailable')
  if (aggregated.time.status !== 'measured') missingTelemetry.push('mode-c:time:unavailable')

  const reportContexts = contexts.map((context) => ({
    contextId: context.contextId,
    role: context.role,
    purpose: context.purpose,
    contextKind: context.contextKind,
    freshContext: context.freshContext,
    independent: context.independent,
    readOnly: context.readOnly,
    authoring: context.authoring,
    model: context.model,
    allowedTools: context.allowedTools,
    allowedCommands: context.allowedCommands,
    includedSections: context.includedSections,
    excludedSections: context.excludedSections,
    approvedViewIds: context.approvedViewIds,
    recheckViewIds: context.recheckViewIds,
    routedFindingCodes: context.routedFindingCodes,
    verificationCriteria: context.verificationCriteria,
    authorSelfAssessmentIncluded: false,
    handoffTranscriptIncluded: false,
    status: context.status,
    revision: context.revision,
    writeLeaseId: context.writeLeaseId,
    usage: {
      own: context.usage.own,
      subtree: null,
      tokensStatus: context.usage.ownStatus.tokensStatus,
      costStatus: context.usage.ownStatus.costStatus,
      timeStatus: context.usage.ownStatus.timeStatus,
    },
  }))

  const armC = SPECIALIST_ARMS.find((arm) => arm.armId === 'C')
  const report = {
    schemaVersion: 1,
    kind: SPECIALIST_MODE_C_KINDS.report,
    reportKind: 'deterministic-fixture',
    synthetic: true,
    simulated: true,
    fixtureId,
    source: fixtureId,
    note,
    evidenceStatus: 'synthetic-fixture',
    evidence: {
      status: 'synthetic-fixture',
      simulated: true,
      provenance: 'simulated-fixture',
      source: fixtureId,
      note: 'All mode C contexts, review findings, write leases, budgets and stop scenarios are simulated fixture data; no live model run is claimed.',
    },
    realModelCalls: {
      status: 'synthetic-fixture',
      attemptedRealCalls: attempted ?? 0,
      synthetic: true,
      note: 'Deterministic simulated mode C fixture; never counted as a live model run.',
    },
    brief: {
      id: brief.id,
      title: brief.title,
      source: 'specialist-benchmark-brief.json',
      promptSha256: sha256Hex(brief.prompt),
      requestedFinishRevision: brief.requestedFinishRevision,
      viewTargets: structuredClone(brief.viewTargets),
      stages: brief.stages.map((stage) => ({ ...stage })),
    },
    arm: { ...armC },
    model,
    host,
    helper,
    config: {
      version: config.version,
      workflow: config.workflow,
      models: {
        default: { ...config.models.default },
        byRole: config.models.byRole ? structuredClone(config.models.byRole) : null,
      },
      budget: { ...config.budget },
      stages: [...config.stages],
      reviewAfter: [...config.reviewAfter],
      maxReviewRounds: config.maxReviewRounds,
      maxRetriesPerFinding: config.maxRetriesPerFinding,
      contextTimeoutMs: config.contextTimeoutMs,
      delegation: { ...config.delegation },
    },
    contexts: reportContexts,
    reviewLoop,
    writeLeases,
    orchestration,
    usageAggregation: {
      contextsCounted: contexts.length,
      subtreeRollupsExcludedFromTotals: true,
      duplicateContextsRejected: true,
      contextIds: contexts.map((context) => context.contextId),
    },
    tokens: aggregated.tokens,
    cost: aggregated.cost,
    time: aggregated.time,
    summary: {
      contextsTotal: contexts.length,
      reviewRounds: orchestration.reviewRounds,
      reviewLoopRounds: reviewLoop.length,
      writeLeases: writeLeases.length,
      unresolvedFindings: orchestration.unresolvedFindings.length,
      passed: orchestration.passed,
      status: orchestration.status,
      simulated: true,
      claimedWin: null,
      claimPolicy:
        'Simulated fixture evidence is labelled and never presented as a live model result; no workflow winner is claimed by mode C recording alone.',
    },
    missingTelemetry: [...new Set(missingTelemetry)].sort((a, b) => a.localeCompare(b)),
  }
  return validateModeCReport(report, brief)
}

export function validateModeCReport(report, briefDoc) {
  const brief = briefDoc ?? loadSpecialistBrief()
  assertObject(report, 'mode C report')
  if (report.schemaVersion !== 1) fail('unsupported mode C report schema')
  if (report.kind !== SPECIALIST_MODE_C_KINDS.report) fail('invalid mode C report kind')
  if (report.reportKind !== 'deterministic-fixture') fail('invalid mode C report kind')
  if (report.synthetic !== true || report.simulated !== true) {
    fail('mode C fixture report must be labelled simulated')
  }
  if (report.evidenceStatus !== 'synthetic-fixture') fail('invalid mode C evidence status')
  if (report.evidence.provenance !== 'simulated-fixture') {
    fail('invalid mode C evidence provenance')
  }
  if (report.realModelCalls.synthetic !== true) fail('invalid mode C real model calls')
  if (report.realModelCalls.attemptedRealCalls !== 0) {
    fail('mode C fixture cannot claim real calls')
  }
  if (report.brief.id !== brief.id) fail('mode C report brief mismatch')
  if (report.brief.promptSha256 !== sha256Hex(brief.prompt)) {
    fail('mode C report prompt hash mismatch')
  }
  if (!Array.isArray(report.contexts) || report.contexts.length === 0) {
    fail('mode C report missing contexts')
  }
  if (report.summary?.claimedWin !== null) fail('mode C report cannot claim a winner')
  if (report.summary?.simulated !== true) fail('mode C summary must be labelled simulated')
  if (report.orchestration?.approvalChanged !== false) {
    fail('mode C report cannot claim approval change')
  }
  if (report.orchestration?.userApprovalClaimed !== false) {
    fail('mode C report cannot claim user approval')
  }
  const contextIds = new Set()
  for (const context of report.contexts) {
    if (contextIds.has(context.contextId)) fail('duplicate mode C report context')
    contextIds.add(context.contextId)
    if (context.freshContext !== true || context.contextKind !== 'fresh') {
      fail('mode C report context not fresh')
    }
    if (context.authorSelfAssessmentIncluded !== false) {
      fail('mode C report leaked author self-assessment')
    }
    if (context.handoffTranscriptIncluded !== false) {
      fail('mode C report leaked handoff transcript')
    }
    for (const section of [
      'authorSelfAssessment',
      'handoffTranscript',
      'transcript',
      'credentials',
      'tokens',
      'approvals',
      'authorChanges',
      'unrestrictedHostTools',
    ]) {
      if (!context.excludedSections.includes(section)) {
        fail('mode C report context missing exclusion')
      }
    }
    if (context.role === 'reviewer') {
      if (!context.independent || !context.readOnly) fail('mode C reviewer must be independent')
      if (context.allowedCommands.length !== 0) fail('mode C reviewer cannot write')
    }
    if (context.usage.own === undefined) fail('mode C context missing own usage')
  }
  if (report.usageAggregation?.contextsCounted !== report.contexts.length) {
    fail('mode C context aggregation mismatch')
  }
  if (!report.usageAggregation?.subtreeRollupsExcludedFromTotals) {
    fail('invalid mode C usage aggregation')
  }
  const expected = aggregateUsageFields(report.contexts.map((context) => context.usage.own))
  if (report.tokens.totalTokens !== expected.tokens.totalTokens) {
    fail('mode C token aggregation mismatch')
  }
  if (report.cost.costUsd !== expected.cost.costUsd) fail('mode C cost aggregation mismatch')
  if (report.time.durationMs !== expected.time.durationMs) {
    fail('mode C time aggregation mismatch')
  }
  if (!Array.isArray(report.reviewLoop) || report.reviewLoop.length === 0) {
    fail('mode C report missing review loop')
  }
  const reviewerIds = report.reviewLoop.map((round) => round.reviewerContextId)
  if (new Set(reviewerIds).size !== reviewerIds.length) {
    fail('mode C review loop reused a reviewer context')
  }
  const firstViews = report.reviewLoop[0].views.join(',')
  for (const round of report.reviewLoop) {
    if (round.views.join(',') !== firstViews) {
      fail('mode C review loop changed views')
    }
    for (const finding of round.findings) {
      const ownerContext = report.contexts.find(
        (context) =>
          context.role === finding.ownerRole &&
          context.routedFindingCodes.includes(finding.code),
      )
      if (!ownerContext) fail('mode C finding was not routed to owner')
    }
  }
  if (!Array.isArray(report.writeLeases) || report.writeLeases.length === 0) {
    fail('mode C report missing write leases')
  }
  let active = null
  for (const transition of report.writeLeases) {
    if (transition.action === 'acquired') {
      if (active !== null) fail('mode C report write lease overlap')
      active = transition
    } else if (transition.action === 'released') {
      if (!active || active.contextId !== transition.contextId) {
        fail('mode C report write lease mismatch')
      }
      active = null
    } else {
      fail('invalid mode C report write lease action')
    }
  }
  if (active !== null) fail('mode C report left a write lease active')
  if (report.orchestration?.status === 'completed') {
    const lastRound = report.reviewLoop[report.reviewLoop.length - 1]
    if (lastRound.outcome !== 'pass' || !lastRound.evidenceComplete) {
      fail('mode C completed report requires fresh review pass')
    }
    if (report.orchestration.passed !== true) fail('mode C completed report must pass')
    if (report.orchestration.unresolvedFindings.length !== 0) {
      fail('mode C passed report has unresolved findings')
    }
  }
  const scenarios = report.orchestration?.stopScenarios
  if (!scenarios) fail('mode C report missing stop scenarios')
  for (const key of [
    'cancellation',
    'stalledImprovement',
    'loopBound',
    'exhaustedBudget',
    'unsupportedDelegation',
  ]) {
    if (!(key in scenarios)) fail('mode C report missing stop scenario')
  }
  if (scenarios.unsupportedDelegation.explicit !== true) {
    fail('mode C unsupported delegation fallback not explicit')
  }
  if (report.orchestration.fallback !== null) fail('mode C supported fixture has fallback')
  return report
}

export function formatModeCReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `mode: C isolated-specialists`,
    `synthetic: ${report.synthetic}`,
    `simulated: ${report.simulated}`,
    `evidence-status: ${report.evidenceStatus}`,
    `provenance: ${report.evidence.provenance}`,
    `attempted-real-calls: ${report.realModelCalls.attemptedRealCalls}`,
    `brief: ${report.brief.id}`,
    `status: ${report.orchestration.status}`,
    `passed: ${report.orchestration.passed}`,
    `contexts: ${report.contexts.length}`,
    `review-rounds: ${report.orchestration.reviewRounds}`,
    `write-leases: ${report.writeLeases.length}`,
    `unresolved-findings: ${report.orchestration.unresolvedFindings.length}`,
    `claimed-win: none`,
    `tokens: ${formatTokens(report.tokens)}`,
    `cost: ${formatCost(report.cost)}`,
    `missing-telemetry: ${report.missingTelemetry.length}`,
  ]
  for (const context of report.contexts) {
    lines.push(
      `context ${context.contextId} role=${context.role} purpose=${context.purpose} fresh=${context.freshContext} read-only=${context.readOnly} tokens=${context.usage.own.totalTokens} routed=${context.routedFindingCodes.join('|') || 'none'}`,
    )
  }
  for (const round of report.reviewLoop) {
    lines.push(
      `review-round ${round.round} reviewer=${round.reviewerContextId} revision=${round.revision} outcome=${round.outcome} views=${round.views.join('|')} findings=${round.findings.length}`,
    )
  }
  for (const scenario of [
    ['cancellation', report.orchestration.stopScenarios.cancellation],
    ['stalled-improvement', report.orchestration.stopScenarios.stalledImprovement],
    ['loop-bound', report.orchestration.stopScenarios.loopBound],
    ['exhausted-budget', report.orchestration.stopScenarios.exhaustedBudget],
    ['unsupported-delegation', report.orchestration.stopScenarios.unsupportedDelegation],
  ]) {
    lines.push(`scenario ${scenario[0]}: status=${scenario[1].status} passed=${scenario[1].passed}`)
  }
  return lines.join('\n')
}

function formatMaybe(value) {
  return value === null || value === undefined ? 'unavailable' : String(value)
}

function formatTokens(tokens) {
  if (!tokens || tokens.status !== 'measured') return 'unavailable'
  return (
    `input=${formatMaybe(tokens.inputTokens)} output=${formatMaybe(tokens.outputTokens)} ` +
    `reasoning=${formatMaybe(tokens.reasoningTokens)} total=${formatMaybe(tokens.totalTokens)}`
  )
}

function formatCost(cost) {
  if (!cost || cost.status !== 'measured') return 'unavailable'
  return `usd=${formatMaybe(cost.costUsd)}`
}

export function formatSpecialistReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `simulated: ${report.simulated}`,
    `evidence-status: ${report.evidenceStatus}`,
    `provenance: ${report.evidence.provenance}`,
    `attempted-real-calls: ${report.realModelCalls.attemptedRealCalls}`,
    `brief: ${report.brief.id}`,
    `requested-finish-revision: ${report.brief.requestedFinishRevision}`,
    `arms: ${report.summary.armsTotal}`,
  ]
  for (const arm of report.arms) {
    if (arm.status === 'unavailable') {
      lines.push(
        `arm ${arm.armId} ${arm.label}: status=unavailable requested-model=${arm.requestedModel} ` +
          `attempted-real-calls=${arm.unavailable.attemptedRealCalls} reason-code=${arm.unavailable.code}`,
      )
      continue
    }
    lines.push(
      `arm ${arm.armId} ${arm.label}: sessions=${arm.sessions.length} ` +
        `calls=${arm.calls} retries=${arm.retries} ` +
        `request-bytes=${formatMaybe(arm.toolBytes.requestBytes)} ` +
        `response-bytes=${formatMaybe(arm.toolBytes.responseBytes)} ` +
        `duration-ms=${formatMaybe(arm.time.durationMs)} ` +
        `tokens=${formatTokens(arm.tokens)} cost=${formatCost(arm.cost)} ` +
        `findings=${arm.visualFindings.length} interventions=${arm.interventions.length} ` +
        `finish=${arm.finish.status}(${arm.finish.actualRevision}/${arm.finish.requestedRevision}) ` +
        `renders=${arm.renders.status}`,
    )
    for (const role of Object.keys(arm.roles).sort()) {
      const summary = arm.roles[role]
      lines.push(
        `role ${arm.armId} ${role}: calls=${summary.calls} retries=${summary.retries} ` +
          `tool-bytes=${formatMaybe(summary.toolBytes.totalBytes)} ` +
          `tools-list-bytes=${formatMaybe(summary.toolsListWireBytes)} ` +
          `findings=${summary.findingsCount} interventions=${summary.interventionsCount} ` +
          `time-ms=${formatMaybe(summary.time.durationMs)} ` +
          `tokens=${formatTokens(summary.tokens)} cost=${formatCost(summary.cost)} ` +
          `renders=${summary.renders.count}`,
      )
    }
  }
  lines.push(`missing-telemetry: ${report.missingTelemetry.length}`)
  return lines.join('\n')
}

function hadalCanonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => hadalCanonicalJson(entry)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${hadalCanonicalJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function normalizeHadalBudget(input, label = 'arm budget') {
  const budget = assertObject(input, label)
  for (const key of Object.keys(budget)) {
    if (!['maxCalls', 'maxWallMs', 'maxTokens', 'maxRequestBytes'].includes(key)) {
      fail(`unknown ${label} field`)
    }
  }
  return {
    maxCalls: requiredCount(budget.maxCalls, `${label} max calls`, { min: 1 }),
    maxWallMs: requiredCount(budget.maxWallMs, `${label} max wall ms`, { min: 1 }),
    maxTokens: optionalCount(budget.maxTokens, `${label} max tokens`, { min: 1 }),
    maxRequestBytes: optionalCount(
      budget.maxRequestBytes,
      `${label} max request bytes`,
      { min: 1 },
    ),
  }
}

export function validateHadalScenario(doc) {
  assertObject(doc, 'Hadal scenario')
  if (doc.schemaVersion !== 1) fail('unsupported Hadal scenario schema')
  if (doc.kind !== SPECIALIST_HADAL_KINDS.scenario) {
    fail('invalid Hadal scenario kind')
  }
  if (doc.version !== 1) fail('unsupported Hadal scenario version')
  safeText(doc.id, 'scenario id', { max: 120 })
  safeText(doc.title, 'scenario title', { max: 160 })
  const source = assertObject(doc.source, 'scenario source')
  safeText(source.archiveName, 'scenario source archive name', { max: 160 })
  const archivePath = safeText(source.archivePath, 'scenario source archive path', {
    max: 220,
  })
  if (archivePath.startsWith('/') || archivePath.includes('..')) {
    fail('invalid scenario source archive path')
  }
  hexField(source.sha256, 'scenario source sha256', 64)
  if (source.pin !== 'source-content-separate-from-editor-revision') {
    fail('invalid scenario source pin')
  }
  const reset = assertObject(doc.resetPolicy, 'scenario reset policy')
  for (const flag of [
    'resetBeforeRun',
    'freshDisposableCopy',
    'discardAfterRun',
    'sourceImmutable',
  ]) {
    if (reset[flag] !== true) fail('scenario reset policy must require disposable reset')
  }
  if (reset.freshSessionRevision !== 0) {
    fail('scenario reset policy must start from fresh session revision 0')
  }
  if (reset.editorRevisionAtStart !== reset.freshSessionRevision + 1) {
    fail('scenario reset policy loaded baseline must be revision 1 after fresh revision 0')
  }
  const expectedBaseline = assertObject(
    reset.expectedBaseline,
    'scenario reset expected baseline',
  )
  safeText(expectedBaseline.projectName, 'scenario reset expected project name', {
    max: 160,
  })
  requiredCount(expectedBaseline.partCount, 'scenario reset expected part count', {
    min: 1,
  })
  requiredCount(expectedBaseline.groupCount, 'scenario reset expected group count', {
    min: 1,
  })
  requiredCount(expectedBaseline.clipCount, 'scenario reset expected clip count', {
    min: 1,
  })
  requiredCount(
    expectedBaseline.normalMapCount,
    'scenario reset expected normal map count',
    { min: 1 },
  )
  safeText(reset.note, 'scenario reset note', { max: 300 })
  const requestedFinishRevision = requiredCount(
    doc.requestedFinishRevision,
    'scenario requested finish revision',
    { min: 1 },
  )
  if (requestedFinishRevision <= reset.editorRevisionAtStart) {
    fail('scenario requested finish revision must exceed loaded baseline revision')
  }
  const brief = assertObject(doc.refinementBrief, 'scenario refinement brief')
  safeText(brief.prompt, 'scenario refinement prompt', { max: 2000 })
  if (!Array.isArray(brief.goals) || brief.goals.length === 0) {
    fail('invalid scenario refinement goals')
  }
  const goalIds = new Set()
  for (const rawGoal of brief.goals) {
    const goal = assertObject(rawGoal, 'scenario refinement goal')
    const id = stableId(goal.id, 'scenario refinement goal id')
    if (goalIds.has(id)) fail('duplicate scenario refinement goal id')
    goalIds.add(id)
    safeText(goal.description, 'scenario refinement goal description', { max: 200 })
    if (goal.targetMeters !== undefined) {
      requiredNumber(goal.targetMeters, 'scenario refinement goal target', { min: 0.001 })
    }
  }
  const reference = assertObject(brief.visualReference, 'scenario visual reference')
  safeText(reference.name, 'scenario visual reference name', { max: 80 })
  if (
    reference.notInputShortcut !== true ||
    reference.notExactPixelTarget !== true
  ) {
    fail('scenario visual reference cannot be an input shortcut or pixel target')
  }
  const poses = assertObject(doc.approvedPoses, 'scenario approved poses')
  safeText(poses.viewId, 'scenario approved view id', { max: 80 })
  if (poses.width !== 512 || poses.height !== 512) {
    fail('scenario approved poses must be 512 square')
  }
  if (
    !Array.isArray(poses.frames) ||
    poses.frames.length !== HADAL_APPROVED_FRAMES.length ||
    poses.frames.some((frame, index) => frame !== HADAL_APPROVED_FRAMES[index])
  ) {
    fail('scenario approved poses require frames 0, 64, 104, 152 and 192')
  }
  const motion = assertObject(poses.motionEvaluation, 'scenario motion evaluation')
  if (motion.metric !== 'rail-travel') fail('invalid scenario motion metric')
  if (motion.startFrame !== 0 || motion.endFrame !== 192) {
    fail('scenario motion evaluation requires frames 0-192')
  }
  const protectedProps = assertObject(
    doc.protectedProperties,
    'scenario protected properties',
  )
  if (protectedProps.normalMapCount !== 22) {
    fail('scenario protected properties require 22 normal maps')
  }
  if (expectedBaseline.normalMapCount !== protectedProps.normalMapCount) {
    fail('scenario reset expected baseline normal map count mismatch')
  }
  if (!Array.isArray(protectedProps.properties) || protectedProps.properties.length === 0) {
    fail('invalid scenario protected properties list')
  }
  const protectedIds = new Set()
  for (const rawProperty of protectedProps.properties) {
    const property = assertObject(rawProperty, 'scenario protected property')
    const id = stableId(property.id, 'scenario protected property id')
    if (protectedIds.has(id)) fail('duplicate scenario protected property id')
    protectedIds.add(id)
    safeText(property.label, 'scenario protected property label', { max: 120 })
  }
  for (const requiredId of [
    'normal-maps',
    'loop',
    'hatch-details',
    'cave-composition',
    'rail-mounts',
  ]) {
    if (!protectedIds.has(requiredId)) fail('missing scenario protected property')
  }
  if (!Array.isArray(doc.stages) || doc.stages.length !== HADAL_STAGE_ORDER.length) {
    fail('invalid scenario stages')
  }
  const stageIds = new Set()
  doc.stages.forEach((rawStage, index) => {
    const stage = assertObject(rawStage, `scenario stage ${index}`)
    const id = stableId(stage.id, 'scenario stage id')
    if (stageIds.has(id)) fail('duplicate scenario stage id')
    stageIds.add(id)
    if (id !== HADAL_STAGE_ORDER[index]) fail('scenario stage order mismatch')
    roleField(stage.role, 'scenario stage role')
    const objective = safeText(stage.objective, 'scenario stage objective', { max: 240 })
    return { id, role: stage.role, objective }
  })
  normalizeHadalBudget(doc.budget, 'scenario budget')
  const rubric = assertObject(doc.blindedScoringRubric, 'scenario blinded rubric')
  safeText(rubric.id, 'scenario rubric id', { max: 120 })
  if (
    rubric.blinded !== true ||
    rubric.anonymizedSameViewSets !== true ||
    rubric.hideRunAndBuildIdentity !== true
  ) {
    fail('scenario blinded rubric must hide run and build identity')
  }
  if (
    rubric.verdictScores?.pass !== 1 ||
    rubric.verdictScores?.partial !== 0.5 ||
    rubric.verdictScores?.fail !== 0
  ) {
    fail('invalid scenario verdict scores')
  }
  if (
    !Array.isArray(rubric.requiredFrames) ||
    rubric.requiredFrames.length !== HADAL_APPROVED_FRAMES.length ||
    rubric.requiredFrames.some((frame, index) => frame !== HADAL_APPROVED_FRAMES[index])
  ) {
    fail('scenario rubric required frames mismatch')
  }
  if (
    !Array.isArray(rubric.requiredViews) ||
    rubric.requiredViews.length !== 1 ||
    rubric.requiredViews[0] !== poses.viewId
  ) {
    fail('scenario rubric required views mismatch')
  }
  if (!Array.isArray(rubric.criteria) || rubric.criteria.length !== 5) {
    fail('invalid scenario rubric criteria')
  }
  const criterionIds = new Set()
  for (const rawCriterion of rubric.criteria) {
    const criterion = assertObject(rawCriterion, 'scenario rubric criterion')
    const id = stableId(criterion.id, 'scenario rubric criterion id')
    if (criterionIds.has(id)) fail('duplicate scenario rubric criterion id')
    criterionIds.add(id)
    safeText(criterion.label, 'scenario rubric criterion label', { max: 120 })
    safeText(criterion.description, 'scenario rubric criterion description', {
      max: 260,
    })
  }
  for (const requiredId of [
    'silhouette',
    'separation',
    'finish',
    'animationReadability',
    'preservation',
  ]) {
    if (!criterionIds.has(requiredId)) fail('missing scenario rubric criterion')
  }
  return doc
}

export function loadHadalScenario(scenarioPath = DEFAULT_HADAL_SCENARIO_PATH) {
  const doc = loadJsonSync(scenarioPath, 'Hadal scenario')
  return validateHadalScenario(doc)
}

function sha256FileHex(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

export function checkHadalInputProvisioning({
  scenarioDoc,
  archivePath,
} = {}) {
  const scenario = scenarioDoc ?? loadHadalScenario()
  validateHadalScenario(scenario)
  const path =
    archivePath ??
    fileURLToPath(new URL(`../../${scenario.source.archivePath}`, HERE))
  const expectedSha256 = scenario.source.sha256
  const actualSha256 = sha256FileHex(path)
  if (actualSha256 === null) {
    return {
      scenarioId: scenario.id,
      scenarioVersion: scenario.version,
      archiveName: scenario.source.archiveName,
      status: 'unavailable',
      archiveAvailable: false,
      expectedSha256,
      actualSha256: null,
      digestMatches: null,
      reason: 'archive-absent',
    }
  }
  if (actualSha256 !== expectedSha256) {
    return {
      scenarioId: scenario.id,
      scenarioVersion: scenario.version,
      archiveName: scenario.source.archiveName,
      status: 'altered-source',
      archiveAvailable: true,
      expectedSha256,
      actualSha256,
      digestMatches: false,
      reason: 'source-digest-mismatch',
    }
  }
  return {
    scenarioId: scenario.id,
    scenarioVersion: scenario.version,
    archiveName: scenario.source.archiveName,
    status: 'verified',
    archiveAvailable: true,
    expectedSha256,
    actualSha256,
    digestMatches: true,
    reason: null,
  }
}

function normalizeHadalInputProvisioning(raw, scenario) {
  const input = assertObject(raw, 'input provisioning')
  if (input.status === 'altered-source') fail('source input digest mismatch')
  if (!['verified', 'unavailable'].includes(input.status)) {
    fail('invalid input provisioning status')
  }
  const archiveAvailable = booleanField(
    input.archiveAvailable,
    'input archive available',
  )
  const checkedBy = optionalSafeText(input.checkedBy, 'input checked by', { max: 80 })
  const expectedSha256 = scenario.source.sha256
  if (input.status === 'verified') {
    if (!archiveAvailable) fail('verified input requires available archive')
    const archiveSha256 = hexField(input.archiveSha256, 'input archive sha256', 64)
    if (archiveSha256 !== expectedSha256) fail('source input digest mismatch')
    return {
      status: 'verified',
      archiveName: scenario.source.archiveName,
      archiveAvailable: true,
      expectedSha256,
      archiveSha256,
      digestMatches: true,
      reason: null,
      checkedBy,
    }
  }
  if (archiveAvailable) fail('unavailable input cannot claim archive availability')
  if (input.archiveSha256 !== undefined && input.archiveSha256 !== null) {
    fail('unavailable input cannot claim archive digest')
  }
  const reason = safeText(input.reason, 'input unavailable reason', { max: 160 })
  return {
    status: 'unavailable',
    archiveName: scenario.source.archiveName,
    archiveAvailable: false,
    expectedSha256,
    archiveSha256: null,
    digestMatches: null,
    reason,
    checkedBy,
  }
}

function sameHadalModel(left, right) {
  return (
    left !== null &&
    right !== null &&
    left.id === right.id &&
    left.version === right.version &&
    left.provider === right.provider
  )
}

function hadalHelperBuildKey(helper) {
  return {
    buildId: helper.buildId,
    catalogFingerprint: helper.catalogFingerprint,
    binarySha256: helper.binarySha256,
  }
}

function hadalBudgetEqual(left, right) {
  return hadalCanonicalJson(left) === hadalCanonicalJson(right)
}

function hadalUnavailableArmSummary(rawArm, { fixture, armIndex, defaultCode, defaultReason }) {
  const arm = assertObject(rawArm, `arm ${armIndex}`)
  const armId = typeof arm.armId === 'string' ? arm.armId : arm.id
  const definition = armDefinition(armId)
  if (arm.label !== undefined && arm.label !== definition.label) {
    fail('arm label mismatch')
  }
  if (arm.status !== 'unavailable') fail('invalid arm status')
  const unavailableInput =
    arm.unavailable === undefined || arm.unavailable === null
      ? {}
      : assertObject(arm.unavailable, 'arm unavailable')
  if (
    unavailableInput.claimedResult !== undefined &&
    unavailableInput.claimedResult !== null
  ) {
    fail('unavailable arm cannot claim a result')
  }
  const requestedModel =
    arm.requestedModel === undefined || arm.requestedModel === null
      ? null
      : safeText(arm.requestedModel, 'requested model', { max: 120 })
  const code =
    unavailableInput.code === undefined
      ? defaultCode
      : safeText(unavailableInput.code, 'unavailable code', { max: 80 })
  const reason =
    unavailableInput.reason === undefined
      ? defaultReason
      : safeText(unavailableInput.reason, 'unavailable reason', { max: 360 })
  const attemptedRealCalls =
    optionalCount(unavailableInput.attemptedRealCalls, 'unavailable attempted real calls') ??
    0
  const missingTelemetry = [`arm-unavailable:${armId}:${code}`]
  return {
    status: 'unavailable',
    armId,
    label: definition.label,
    definition: { ...definition },
    simulated: fixture,
    requestedModel,
    model: null,
    models: [],
    helper: null,
    sessions: [],
    roles: {},
    harnessSetup: {
      status: 'unavailable',
      calls: null,
      durationMs: null,
      events: [],
    },
    stages: [],
    renders: {
      status: 'unavailable',
      viewId: null,
      width: null,
      height: null,
      frames: [],
      matchedFrames: [],
      missingFrames: [],
    },
    protectedAudit: null,
    nativeOnlyAudit: {
      passed: null,
      nativeOnlyEligible: false,
      sideChannelEventCount: 0,
      sideChannelEvents: [],
      disqualifications: [],
      counts: {
        archiveUnpack: 0,
        filesystemInspection: 0,
        externalScripting: 0,
        externalGeometryVerification: 0,
        unsolicitedExport: 0,
      },
    },
    blindedScore: {
      status: 'unavailable',
      rubricId: null,
      nativeOnlyEligible: false,
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      verdicts: null,
      scores: null,
      meanScore: null,
      reason: 'arm-unavailable',
    },
    manualInterventions: { count: 0, byKind: {}, events: [] },
    calls: null,
    failures: null,
    retries: null,
    successfulRetries: null,
    retryFailures: null,
    callsByTool: {},
    failuresByErrorCode: {},
    toolBytes: {
      status: 'unavailable',
      requestBytes: null,
      responseBytes: null,
      totalBytes: null,
    },
    time: {
      status: 'unavailable',
      agentDurationMs: null,
      setupDurationMs: null,
      durationMs: null,
      reason: 'arm-unavailable',
    },
    tokens: {
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      reason: 'arm-unavailable',
    },
    cost: { status: 'unavailable', costUsd: null, reason: 'arm-unavailable' },
    finish: null,
    budget: null,
    usageAggregation: null,
    missingTelemetry,
    unavailable: {
      code,
      reason,
      attemptedRealCalls,
      claimedResult: null,
    },
  }
}

const HADAL_OBSERVED_FIELDS = [
  ['measuredFrames', 'count'],
  ['requiredFrames', 'count'],
  ['distinctFrameHashes', 'count'],
  ['maxQuantizedColors', 'count'],
  ['baselineReferenceAvailable', 'boolean'],
  ['meanChangedFromBaseline', 'number'],
  ['meanEdgeContrast', 'number'],
  ['baselineEdgeContrast', 'number'],
  ['meanLuminance', 'number'],
  ['baselineLuminance', 'number'],
  ['meanBrightPixels', 'number'],
  ['baselineBrightPixels', 'number'],
  ['meanCyanPixels', 'number'],
  ['baselineCyanPixels', 'number'],
  ['meanWideColors', 'number'],
  ['baselineWideColors', 'number'],
  ['maxNonLoopFrameDelta', 'number'],
  ['loopFrameDelta', 'number'],
  ['loopClosed', 'boolean'],
  ['visibleRefinement', 'boolean'],
  ['meaningfulRefinement', 'boolean'],
]
const HADAL_OBSERVED_FIELD_NAMES = new Set(HADAL_OBSERVED_FIELDS.map(([field]) => field))

function normalizeHadalObservedMetrics(rawObserved, label = 'blinded observed metrics') {
  const observed = assertObject(rawObserved, label)
  for (const key of Object.keys(observed)) {
    if (!HADAL_OBSERVED_FIELD_NAMES.has(key)) fail(`unknown ${label} field`)
  }
  const normalized = {}
  for (const [field, kind] of HADAL_OBSERVED_FIELDS) {
    const value = observed[field]
    if (kind === 'count') {
      if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label} ${field}`)
      normalized[field] = value
    } else if (kind === 'boolean') {
      normalized[field] = booleanField(value, `${label} ${field}`)
    } else if (value === null) {
      normalized[field] = null
    } else if (value === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`invalid ${label} ${field}`)
    } else {
      normalized[field] = value
    }
  }
  return normalized
}

function hadalArmFromInput(rawArm, { scenario, fixture, armIndex }) {
  const arm = assertObject(rawArm, `arm ${armIndex}`)
  const armId = typeof arm.armId === 'string' ? arm.armId : arm.id
  const definition = armDefinition(armId)
  if (arm.status === 'unavailable') {
    return hadalUnavailableArmSummary(arm, {
      fixture,
      armIndex,
      defaultCode: 'model-access-unavailable',
      defaultReason: 'Arm was explicitly unavailable; no result is claimed.',
    })
  }
  if (arm.status !== undefined && arm.status !== 'available') {
    fail('invalid arm status')
  }
  validateArmShape(arm, definition)
  const model = normalizeModel(arm.model, 'arm model')
  const helper = normalizeHelper(arm.helper, 'arm helper')
  const host = normalizeHost(arm.host)
  const capabilities = normalizeCapabilities(arm.capabilities, 'arm capabilities')
  const budget = normalizeHadalBudget(arm.budget, 'arm budget')
  const briefStageIds = new Set(scenario.stages.map((stage) => stage.id))
  if (!Array.isArray(arm.harnessSetup)) fail('invalid harness setup')
  const setupEvents = arm.harnessSetup.map((rawEvent, index) => {
    const label = `arm ${armId} harness setup ${index}`
    const clean = sanitizeEvent(assertObject(rawEvent, label))
    if (clean.tool === 'side-channel' || clean.sideChannel !== undefined) {
      fail(`${label} cannot record a side-channel action`)
    }
    const phase = clean.phase ?? 'harness-setup'
    if (phase !== 'harness-setup') fail(`${label} must be harness-setup`)
    return { ...clean, seq: clean.seq ?? index, phase }
  })
  const setupSummary = summarizeEvents(setupEvents)
  let setupDurationMs = setupEvents.length === 0 ? null : 0
  let setupTimingComplete = setupEvents.length > 0
  for (const event of setupEvents) {
    if (event.elapsedMs === null) {
      setupTimingComplete = false
    } else {
      setupDurationMs += event.elapsedMs
    }
  }
  if (!setupTimingComplete) setupDurationMs = null

  if (!Array.isArray(arm.sessions) || arm.sessions.length === 0) {
    fail('invalid sessions')
  }
  const sessionIds = new Set()
  const eventIds = new Set()
  const normalizedSessions = []
  for (const [index, rawSession] of arm.sessions.entries()) {
    const session = assertObject(rawSession, `session ${index}`)
    const sessionId = stableId(session.sessionId, 'session id')
    if (sessionIds.has(sessionId)) fail('duplicate session id')
    sessionIds.add(sessionId)
    const label = `session ${sessionId}`
    const role = roleField(session.role, `${label} role`)
    const contextKind = session.contextKind ?? 'single'
    if (!['single', 'fresh'].includes(contextKind)) fail(`invalid ${label} context kind`)
    if (definition.contextMode === 'fresh-contexts' && contextKind !== 'fresh') {
      fail(`${label} must be a fresh context`)
    }
    if (definition.contextMode === 'single-context' && contextKind !== 'single') {
      fail(`${label} must be a single context`)
    }
    const independent =
      session.independent === undefined
        ? false
        : booleanField(session.independent, `${label} independent`)
    let parentSessionId = null
    if (session.parentSessionId !== undefined && session.parentSessionId !== null) {
      parentSessionId = stableId(session.parentSessionId, `${label} parent`)
    }
    const sessionModel =
      session.model === undefined || session.model === null
        ? model
        : normalizeModel(session.model, `${label} model`)
    if (!sameHadalModel(sessionModel, model)) fail(`${label} model mismatch`)
    const sessionHelper =
      session.helper === undefined || session.helper === null
        ? helper
        : normalizeHelper(session.helper, `${label} helper`)
    if (
      hadalCanonicalJson(hadalHelperBuildKey(sessionHelper)) !==
      hadalCanonicalJson(hadalHelperBuildKey(helper))
    ) {
      fail(`${label} helper mismatch`)
    }
    const sessionHost =
      session.host === undefined || session.host === null
        ? host
        : normalizeHost(session.host)
    const sessionCapabilities =
      session.capabilities === undefined || session.capabilities === null
        ? capabilities
        : normalizeCapabilities(session.capabilities, `${label} capabilities`)
    if (
      sessionCapabilities.catalogRole !== 'compact' &&
      sessionCapabilities.catalogRole !== role
    ) {
      fail(`${label} catalog role mismatch`)
    }
    const usage = normalizeSessionUsage(session.usage, `${label} usage`)
    if (!Array.isArray(session.events) || session.events.length === 0) {
      fail(`invalid ${label} events`)
    }
    const normalizedEvents = session.events.map((rawEvent, eventIndex) => {
      const eventLabel = `${label} event ${eventIndex}`
      const normalized = normalizeEvent(rawEvent, {
        session: { role },
        briefStageIds,
        armId,
        label: eventLabel,
      })
      const phase = normalized.clean.phase ?? 'agent'
      if (phase === 'harness-setup') fail(`${eventLabel} cannot be harness setup`)
      if (normalized.eventId !== null) {
        if (eventIds.has(normalized.eventId)) fail('duplicate event id')
        eventIds.add(normalized.eventId)
      }
      return {
        ...normalized,
        phase,
        clean: { ...normalized.clean, phase },
      }
    })
    let roleUsage = null
    if (session.roleUsage !== undefined && session.roleUsage !== null) {
      const rawRoleUsage = assertObject(session.roleUsage, `${label} role usage`)
      roleUsage = {}
      const eventRoles = new Set(normalizedEvents.map((event) => event.role))
      for (const key of Object.keys(rawRoleUsage)) {
        const roleKey = roleField(key, `${label} role usage role`)
        if (!eventRoles.has(roleKey)) fail(`${label} role usage role has no events`)
        roleUsage[roleKey] = normalizeUsageFields(
          rawRoleUsage[roleKey],
          `${label} role usage ${roleKey}`,
        )
      }
      for (const field of USAGE_FIELDS) {
        const values = Object.values(roleUsage).map((fields) => fields[field])
        const ownValue = usage.own[field]
        if (ownValue === null) {
          if (values.some((value) => value !== null)) fail(`${label} role usage mismatch`)
        } else {
          if (values.some((value) => value === null)) fail(`${label} role usage mismatch`)
          if (values.reduce((sum, value) => sum + value, 0) !== ownValue) {
            fail(`${label} role usage mismatch`)
          }
        }
      }
    }
    normalizedSessions.push({
      sessionId,
      role,
      contextKind,
      independent,
      parentSessionId,
      model: sessionModel,
      helper: sessionHelper,
      host: sessionHost,
      capabilities: sessionCapabilities,
      usage,
      roleUsage,
      cleanEvents: normalizedEvents.map((event) => event.clean),
      eventMeta: normalizedEvents.map((event) => ({
        role: event.role,
        stageId: event.stageId,
        eventId: event.eventId,
        phase: event.phase,
      })),
      events: normalizedEvents.map((event, eventIndex) => ({
        ...event.clean,
        seq: event.clean.seq ?? eventIndex,
        role: event.role,
        stageId: event.stageId,
        ...(event.eventId === null ? {} : { eventId: event.eventId }),
      })),
    })
  }
  for (const session of normalizedSessions) {
    if (session.parentSessionId !== null) {
      if (!sessionIds.has(session.parentSessionId)) fail('unknown parent session')
      if (session.parentSessionId === session.sessionId) fail('session parent cycle')
    }
  }
  const byId = new Map(normalizedSessions.map((session) => [session.sessionId, session]))
  function descendantsOf(sessionId, seen = new Set()) {
    if (seen.has(sessionId)) fail('session parent cycle')
    seen.add(sessionId)
    const result = []
    for (const child of normalizedSessions.filter(
      (session) => session.parentSessionId === sessionId,
    )) {
      result.push(child)
      result.push(...descendantsOf(child.sessionId, seen))
    }
    return result
  }
  for (const session of normalizedSessions) {
    session.descendants = descendantsOf(session.sessionId).map((entry) => entry.sessionId)
    if (session.usage.subtree !== null) {
      if (session.descendants.length === 0) fail('subtree rollup without children')
      const members = [
        session,
        ...session.descendants.map((id) => byId.get(id)),
      ]
      for (const field of USAGE_FIELDS) {
        const rollup = session.usage.subtree[field]
        if (rollup === null) continue
        if (members.some((member) => member.usage.own[field] === null)) {
          fail('subtree rollup mismatch')
        }
        const computed = members.reduce(
          (sum, member) => sum + member.usage.own[field],
          0,
        )
        if (computed !== rollup) fail('subtree rollup mismatch')
      }
      session.subtreeMatchesComputed = true
    } else {
      session.subtreeMatchesComputed = null
    }
  }
  const sessionCount = normalizedSessions.length
  if ((definition.armId === 'A' || definition.armId === 'B') && sessionCount !== 1) {
    fail(`${definition.label} requires one session`)
  }
  if (definition.armId === 'C') {
    if (sessionCount < 2) fail('isolated arm requires fresh child sessions')
    if (!normalizedSessions.some((session) => session.parentSessionId !== null)) {
      fail('isolated arm requires parent-child sessions')
    }
  }

  if (!Array.isArray(arm.stages) || arm.stages.length !== scenario.stages.length) {
    fail('invalid arm stages')
  }
  const stageIdSet = new Set()
  const stages = arm.stages.map((rawStage, index) => {
    const stage = assertObject(rawStage, `stage ${index}`)
    const expected = scenario.stages[index]
    if (stage.stageId !== expected.id) fail('stage order mismatch')
    if (stageIdSet.has(stage.stageId)) fail('duplicate stage id')
    stageIdSet.add(stage.stageId)
    const sessionId = stableId(stage.sessionId, 'stage session')
    const session = byId.get(sessionId)
    if (!session) fail('unknown stage session')
    const expectedRole = definition.armId === 'A' ? 'compact' : expected.role
    const role = roleField(stage.role, 'stage role')
    if (role !== expectedRole) fail('stage role mismatch')
    if (definition.armId === 'B' && sessionId !== normalizedSessions[0].sessionId) {
      fail('staged single-context stage must share the session')
    }
    if (definition.armId === 'A' && sessionId !== normalizedSessions[0].sessionId) {
      fail('ordinary compact stage must share the session')
    }
    if (definition.armId === 'C') {
      if (session.role !== expected.role) fail('isolated stage session role mismatch')
    }
    const baselineRevision = requiredCount(stage.baselineRevision, 'stage baseline revision')
    const resultRevision = requiredCount(stage.resultRevision, 'stage result revision')
    if (resultRevision < baselineRevision) fail('stage revision moved backwards')
    if (index === 0 && baselineRevision !== scenario.resetPolicy.editorRevisionAtStart) {
      fail('first stage baseline revision must match loaded baseline revision')
    }
    if (index > 0) {
      const previous = arm.stages[index - 1]
      if (baselineRevision !== previous.resultRevision) {
        fail('stage baseline revision mismatch')
      }
    }
    return {
      stageId: expected.id,
      expectedRole: expected.role,
      role,
      sessionId,
      baselineRevision,
      resultRevision,
    }
  })
  if (definition.armId === 'C') {
    if (new Set(stages.map((stage) => stage.sessionId)).size !== stages.length) {
      fail('isolated arm stages require distinct fresh contexts')
    }
    const reviewerStage = stages.find((stage) => stage.stageId === 'reviewer')
    const reviewer = byId.get(reviewerStage.sessionId)
    if (reviewer.role !== 'reviewer') fail('reviewer session role mismatch')
    if (!reviewer.independent) fail('reviewer session must be independent')
    if (!reviewer.capabilities.readOnly) fail('reviewer session must be read-only')
    if (reviewer.contextKind !== 'fresh') fail('reviewer session must be fresh')
    if (
      !normalizedSessions.some(
        (session) =>
          session.sessionId !== reviewer.sessionId &&
          session.parentSessionId === reviewer.parentSessionId,
      )
    ) {
      fail('reviewer session must be a sibling fresh context')
    }
  }
  const finishInput = assertObject(arm.finish, 'arm finish')
  const actualRevision = requiredCount(finishInput.revision, 'finish revision')
  const finishRunStatus =
    finishInput.status === undefined
      ? 'completed'
      : safeText(finishInput.status, 'finish status', { max: 40 })
  if (!['completed', 'timeout', 'budget-exceeded', 'failed', 'blocked'].includes(finishRunStatus)) {
    fail('invalid finish status')
  }
  if (stages[stages.length - 1].resultRevision !== actualRevision) {
    fail('finish revision mismatch')
  }
  const finish = {
    requestedRevision: scenario.requestedFinishRevision,
    actualRevision,
    matchesRequested: actualRevision === scenario.requestedFinishRevision,
    revisionStatus:
      actualRevision === scenario.requestedFinishRevision ? 'matched' : 'mismatch',
    status: finishRunStatus,
  }

  const approved = scenario.approvedPoses
  const rawRenders = arm.renders === undefined ? [] : arm.renders
  if (!Array.isArray(rawRenders)) fail('invalid renders')
  const seenFrames = new Set()
  const renderItems = rawRenders.map((rawRender, index) => {
    const render = assertObject(rawRender, `render ${index}`)
    const frame = requiredCount(render.frame, 'render frame')
    if (!approved.frames.includes(frame)) fail('unknown render frame')
    if (seenFrames.has(frame)) fail('duplicate render frame')
    seenFrames.add(frame)
    if (render.viewId !== approved.viewId) fail('unknown render view')
    if (render.width !== approved.width) fail('render width mismatch')
    if (render.height !== approved.height) fail('render height mismatch')
    const sha256 = hexField(render.sha256, 'render sha256', 64)
    return { frame, viewId: render.viewId, width: render.width, height: render.height, sha256 }
  })
  renderItems.sort((left, right) => left.frame - right.frame)
  const missingFrames = approved.frames.filter((frame) => !seenFrames.has(frame))
  const renders = {
    status: missingFrames.length === 0 ? 'complete' : 'partial',
    viewId: approved.viewId,
    width: approved.width,
    height: approved.height,
    frames: renderItems,
    matchedFrames: renderItems.map((item) => item.frame),
    missingFrames,
  }

  let railTravel = null
  if (arm.railTravel !== undefined && arm.railTravel !== null) {
    const rawRail = assertObject(arm.railTravel, 'rail travel')
    if (!['measured', 'unavailable'].includes(rawRail.status)) {
      fail('invalid rail travel status')
    }
    const optionalRailStep =
      rawRail.step === undefined
        ? null
        : requiredCount(rawRail.step, 'rail travel step', { min: 1 })
    const optionalEvaluated =
      rawRail.evaluatedFrameCount === undefined
        ? null
        : requiredCount(rawRail.evaluatedFrameCount, 'rail travel evaluated frames', { min: 1 })
    const optionalTargetId =
      rawRail.targetId === undefined
        ? null
        : safeText(rawRail.targetId, 'rail travel target id', { max: 120 })
    const optionalClosure =
      rawRail.endpointClosureM === undefined
        ? null
        : requiredNumber(rawRail.endpointClosureM, 'rail travel endpoint closure', { min: 0 })
    const optionalReason =
      rawRail.reason === undefined
        ? null
        : safeText(rawRail.reason, 'rail travel reason', { max: 120 })
    if (rawRail.status === 'measured') {
      if (
        rawRail.startFrame !== undefined &&
        rawRail.startFrame !== scenario.approvedPoses.motionEvaluation.startFrame
      ) {
        fail('rail travel start frame mismatch')
      }
      if (
        rawRail.endFrame !== undefined &&
        rawRail.endFrame !== scenario.approvedPoses.motionEvaluation.endFrame
      ) {
        fail('rail travel end frame mismatch')
      }
      railTravel = {
        status: 'measured',
        startFrame: scenario.approvedPoses.motionEvaluation.startFrame,
        endFrame: scenario.approvedPoses.motionEvaluation.endFrame,
        maxDisplacementMeters: requiredNumber(
          rawRail.maxDisplacementMeters,
          'rail travel displacement',
          { min: 0 },
        ),
        ...(optionalRailStep === null ? {} : { step: optionalRailStep }),
        ...(optionalEvaluated === null ? {} : { evaluatedFrameCount: optionalEvaluated }),
        ...(optionalTargetId === null ? {} : { targetId: optionalTargetId }),
        ...(optionalClosure === null ? {} : { endpointClosureM: optionalClosure }),
      }
    } else {
      railTravel = {
        status: 'unavailable',
        startFrame: scenario.approvedPoses.motionEvaluation.startFrame,
        endFrame: scenario.approvedPoses.motionEvaluation.endFrame,
        maxDisplacementMeters: null,
        ...(optionalRailStep === null ? {} : { step: optionalRailStep }),
        ...(optionalEvaluated === null ? {} : { evaluatedFrameCount: optionalEvaluated }),
        ...(optionalTargetId === null ? {} : { targetId: optionalTargetId }),
        ...(optionalReason === null ? {} : { reason: optionalReason }),
      }
    }
  }

  const rawProtected = assertObject(arm.protectedAudit, 'protected audit')
  const rawNormalMaps = assertObject(rawProtected.normalMaps, 'protected normal maps')
  const normalExpected = requiredCount(
    rawNormalMaps.expected,
    'protected normal map expected',
  )
  if (normalExpected !== scenario.protectedProperties.normalMapCount) {
    fail('protected normal map count mismatch')
  }
  const normalPreserved = requiredCount(
    rawNormalMaps.preserved,
    'protected normal map preserved',
  )
  if (normalPreserved > normalExpected) {
    fail('protected normal maps preserved exceeds expected')
  }
  const protectedAudit = {
    normalMaps: {
      expected: normalExpected,
      preserved: normalPreserved,
      digestMatch: booleanField(rawNormalMaps.digestMatch, 'normal map digest match'),
    },
    loopPreserved: booleanField(rawProtected.loopPreserved, 'loop preserved'),
    hatchDetailsPreserved: booleanField(
      rawProtected.hatchDetailsPreserved,
      'hatch details preserved',
    ),
    caveCompositionPreserved: booleanField(
      rawProtected.caveCompositionPreserved,
      'cave composition preserved',
    ),
    railMountsPreserved: booleanField(
      rawProtected.railMountsPreserved,
      'rail mounts preserved',
    ),
  }
  protectedAudit.status =
    protectedAudit.normalMaps.digestMatch &&
    normalPreserved === normalExpected &&
    protectedAudit.loopPreserved &&
    protectedAudit.hatchDetailsPreserved &&
    protectedAudit.caveCompositionPreserved &&
    protectedAudit.railMountsPreserved
      ? 'preserved'
      : 'changed'
  if (rawProtected.status !== undefined && rawProtected.status !== protectedAudit.status) {
    fail('protected audit status mismatch')
  }

  let goalVerification = null
  if (arm.goalVerification !== undefined && arm.goalVerification !== null) {
    const rawGoals = assertObject(arm.goalVerification, 'goal verification')
    const rawVessel = assertObject(rawGoals.vesselLength, 'vessel length verification')
    if (!['measured', 'unavailable'].includes(rawVessel.status)) {
      fail('invalid vessel length verification status')
    }
    const vesselStatus = rawVessel.status
    const vesselLength = {
      status: vesselStatus,
      baselineMeters:
        rawVessel.baselineMeters === null || rawVessel.baselineMeters === undefined
          ? null
          : requiredNumber(rawVessel.baselineMeters, 'vessel baseline length', { min: 0 }),
      finalMeters:
        rawVessel.finalMeters === null || rawVessel.finalMeters === undefined
          ? null
          : requiredNumber(rawVessel.finalMeters, 'vessel final length', { min: 0 }),
      targetMeters: requiredNumber(rawVessel.targetMeters, 'vessel target length', { min: 0 }),
      ratio:
        rawVessel.ratio === null || rawVessel.ratio === undefined
          ? null
          : requiredNumber(rawVessel.ratio, 'vessel length ratio', { min: 0 }),
      toleranceMeters: requiredNumber(
        rawVessel.toleranceMeters,
        'vessel length tolerance',
        { min: 0 },
      ),
      withinTolerance: booleanField(
        rawVessel.withinTolerance,
        'vessel length within tolerance',
      ),
      ...(typeof rawVessel.longestAxis === 'string'
        ? { longestAxis: safeText(rawVessel.longestAxis, 'vessel length axis', { max: 8 }) }
        : {}),
      ...(typeof rawVessel.reason === 'string'
        ? { reason: safeText(rawVessel.reason, 'vessel length reason', { max: 120 }) }
        : {}),
    }
    const rawBridge = assertObject(
      rawGoals.bridgeIllumination,
      'bridge illumination verification',
    )
    if (!['measured', 'unavailable'].includes(rawBridge.status)) {
      fail('invalid bridge illumination verification status')
    }
    const bridgeIllumination = {
      status: rawBridge.status,
      detected: booleanField(rawBridge.detected, 'bridge illumination detected'),
      lightingChanged:
        rawBridge.lightingChanged === null || rawBridge.lightingChanged === undefined
          ? null
          : booleanField(rawBridge.lightingChanged, 'lighting changed'),
      materialsChanged:
        rawBridge.materialsChanged === null || rawBridge.materialsChanged === undefined
          ? null
          : booleanField(rawBridge.materialsChanged, 'materials changed'),
      emissiveCountBaseline:
        rawBridge.emissiveCountBaseline === null || rawBridge.emissiveCountBaseline === undefined
          ? null
          : requiredCount(rawBridge.emissiveCountBaseline, 'baseline emissive count'),
      emissiveCountFinal:
        rawBridge.emissiveCountFinal === null || rawBridge.emissiveCountFinal === undefined
          ? null
          : requiredCount(rawBridge.emissiveCountFinal, 'final emissive count'),
      emissiveFaceCountBaseline:
        rawBridge.emissiveFaceCountBaseline === null ||
        rawBridge.emissiveFaceCountBaseline === undefined
          ? null
          : requiredCount(
              rawBridge.emissiveFaceCountBaseline,
              'baseline emissive face count',
            ),
      emissiveFaceCountFinal:
        rawBridge.emissiveFaceCountFinal === null ||
        rawBridge.emissiveFaceCountFinal === undefined
          ? null
          : requiredCount(rawBridge.emissiveFaceCountFinal, 'final emissive face count'),
      emissiveStrengthBaseline:
        rawBridge.emissiveStrengthBaseline === null ||
        rawBridge.emissiveStrengthBaseline === undefined
          ? null
          : requiredNumber(
              rawBridge.emissiveStrengthBaseline,
              'baseline emissive strength',
              { min: 0 },
            ),
      emissiveStrengthFinal:
        rawBridge.emissiveStrengthFinal === null || rawBridge.emissiveStrengthFinal === undefined
          ? null
          : requiredNumber(rawBridge.emissiveStrengthFinal, 'final emissive strength', {
              min: 0,
            }),
      emissiveStrengthMaxBaseline:
        rawBridge.emissiveStrengthMaxBaseline === null ||
        rawBridge.emissiveStrengthMaxBaseline === undefined
          ? null
          : requiredNumber(
              rawBridge.emissiveStrengthMaxBaseline,
              'baseline max emissive strength',
              { min: 0 },
            ),
      emissiveStrengthMaxFinal:
        rawBridge.emissiveStrengthMaxFinal === null ||
        rawBridge.emissiveStrengthMaxFinal === undefined
          ? null
          : requiredNumber(
              rawBridge.emissiveStrengthMaxFinal,
              'final max emissive strength',
              { min: 0 },
            ),
      ...(typeof rawBridge.reason === 'string'
        ? { reason: safeText(rawBridge.reason, 'bridge illumination reason', { max: 120 }) }
        : {}),
    }
    goalVerification = { vesselLength, bridgeIllumination }
  }

  const rawScore = assertObject(arm.blindedScore, 'blinded score')
  const blindedFlag = booleanField(rawScore.blinded, 'blinded scoring')
  if (!blindedFlag) fail('blinded scoring must be blinded')
  const sawRunIdentity = booleanField(rawScore.sawRunIdentity, 'blinded saw run identity')
  const sawBuildIdentity = booleanField(
    rawScore.sawBuildIdentity,
    'blinded saw build identity',
  )
  if (sawRunIdentity || sawBuildIdentity) {
    fail('blinded scoring cannot see run or build identity')
  }
  const rubric = scenario.blindedScoringRubric
  const verdictsInput = assertObject(rawScore.verdicts, 'blinded verdicts')
  const verdicts = {}
  const scores = {}
  let scoreTotal = 0
  for (const criterion of rubric.criteria) {
    if (!(criterion.id in verdictsInput)) fail('missing blinded verdict')
    const verdict = verdictsInput[criterion.id]
    if (!['pass', 'partial', 'fail'].includes(verdict)) fail('invalid blinded verdict')
    verdicts[criterion.id] = verdict
    scores[criterion.id] = rubric.verdictScores[verdict]
    scoreTotal += scores[criterion.id]
  }
  for (const key of Object.keys(verdictsInput)) {
    if (!(key in verdicts)) fail('unknown blinded verdict')
  }
  const computedMean = Math.round((scoreTotal / rubric.criteria.length) * 1e6) / 1e6
  let reconciliation = null
  if (rawScore.reconciliation !== undefined && rawScore.reconciliation !== null) {
    const rawReconciliation = assertObject(rawScore.reconciliation, 'blinded reconciliation')
    if (!Array.isArray(rawReconciliation.conflicts)) {
      fail('invalid blinded reconciliation conflicts')
    }
    const conflicts = rawReconciliation.conflicts.map((entry, index) =>
      safeText(entry, `blinded reconciliation conflict ${index}`, { max: 160 }),
    )
    reconciliation = {
      blindPreservationVerdict: ['pass', 'partial', 'fail'].includes(
        rawReconciliation.blindPreservationVerdict,
      )
        ? rawReconciliation.blindPreservationVerdict
        : 'fail',
      objectivePreservation: ['preserved', 'changed'].includes(
        rawReconciliation.objectivePreservation,
      )
        ? rawReconciliation.objectivePreservation
        : 'changed',
      finishRevisionMatched: booleanField(
        rawReconciliation.finishRevisionMatched,
        'blinded reconciliation finish revision matched',
      ),
      conflicts,
      consistent: conflicts.length === 0,
    }
  }
  let observed = null
  if (rawScore.observed !== undefined && rawScore.observed !== null) {
    observed = normalizeHadalObservedMetrics(rawScore.observed)
  }

  const allCleanEvents = normalizedSessions.flatMap((session) => session.cleanEvents)
  const sideChannelEvents = []
  const sessionEventRecords = []
  normalizedSessions.forEach((session) => {
    session.events.forEach((event, index) => {
      const meta = session.eventMeta[index]
      if (event.sideChannel !== undefined) {
        sideChannelEvents.push({
          seq: event.seq,
          tool: event.tool,
          phase: meta.phase,
          sideChannel: event.sideChannel,
          role: meta.role,
          stageId: meta.stageId,
        })
      }
      if (event.intervention !== undefined || event.manualIntervention === true) {
        sessionEventRecords.push({
          seq: event.seq,
          phase: meta.phase,
          role: meta.role,
          stageId: meta.stageId,
          kind: event.intervention ?? 'manual-intervention',
        })
      }
    })
  })
  for (const event of setupEvents) {
    if (event.intervention !== undefined || event.manualIntervention === true) {
      sessionEventRecords.push({
        seq: event.seq,
        phase: 'harness-setup',
        role: null,
        stageId: null,
        kind: event.intervention ?? 'manual-intervention',
      })
    }
  }
  const manualInterventionCounts = {}
  for (const record of sessionEventRecords) {
    manualInterventionCounts[record.kind] =
      (manualInterventionCounts[record.kind] ?? 0) + 1
  }
  const manualInterventions = {
    count: sessionEventRecords.length,
    byKind: sortedCounts(manualInterventionCounts),
    events: sessionEventRecords,
  }
  const sideChannelCounts = {
    archiveUnpack: 0,
    filesystemInspection: 0,
    externalScripting: 0,
    externalGeometryVerification: 0,
    unsolicitedExport: 0,
  }
  for (const event of sideChannelEvents) {
    if (event.sideChannel === 'archive-unpack') sideChannelCounts.archiveUnpack += 1
    else if (event.sideChannel === 'filesystem-inspection') {
      sideChannelCounts.filesystemInspection += 1
    } else if (
      ['external-script', 'python', 'node-script'].includes(event.sideChannel)
    ) {
      sideChannelCounts.externalScripting += 1
    } else if (event.sideChannel === 'external-geometry-verification') {
      sideChannelCounts.externalGeometryVerification += 1
    } else if (event.sideChannel === 'unsolicited-export') {
      sideChannelCounts.unsolicitedExport += 1
    }
  }
  const nativeOnlyAudit = {
    passed: sideChannelEvents.length === 0,
    nativeOnlyEligible: sideChannelEvents.length === 0,
    sideChannelEventCount: sideChannelEvents.length,
    sideChannelEvents,
    disqualifications: [...new Set(sideChannelEvents.map((event) => event.sideChannel))].sort(),
    counts: sideChannelCounts,
  }
  let blindedScore
  if (!nativeOnlyAudit.passed) {
    blindedScore = {
      status: 'disqualified',
      rubricId: rubric.id,
      nativeOnlyEligible: false,
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      verdicts: null,
      scores: null,
      meanScore: null,
      reason: 'side-channel-events',
      ...(observed === null ? {} : { observed }),
    }
  } else {
    blindedScore = {
      status: 'scored',
      rubricId: rubric.id,
      nativeOnlyEligible: true,
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      verdicts,
      scores,
      meanScore: computedMean,
      reason: null,
      ...(observed === null ? {} : { observed }),
      ...(reconciliation === null ? {} : { reconciliation }),
    }
  }

  const allRoles = new Set()
  for (const session of normalizedSessions) {
    for (const meta of session.eventMeta) allRoles.add(meta.role)
  }
  for (const stage of stages) allRoles.add(stage.role)
  const roles = {}
  for (const role of [...allRoles].sort()) {
    const roleEvents = []
    const roleUsageFields = []
    const roleSessionIds = []
    const roleModels = []
    const roleHelpers = []
    const roleCapabilities = []
    const roleToolsListBytes = new Set()
    for (const session of normalizedSessions) {
      const hasRoleEvent = session.eventMeta.some((meta) => meta.role === role)
      const servesStageRole = stages.some(
        (stage) => stage.role === role && stage.sessionId === session.sessionId,
      )
      if (!hasRoleEvent && !servesStageRole) continue
      if (!roleSessionIds.includes(session.sessionId)) roleSessionIds.push(session.sessionId)
      roleModels.push(session.model)
      roleHelpers.push(session.helper)
      roleCapabilities.push(session.capabilities)
      if (session.helper.toolsListWireBytes !== null) {
        roleToolsListBytes.add(session.helper.toolsListWireBytes)
      }
      session.cleanEvents.forEach((clean, index) => {
        if (session.eventMeta[index].role === role) roleEvents.push(clean)
      })
      if (session.roleUsage !== null && session.roleUsage[role] !== undefined) {
        roleUsageFields.push(session.roleUsage[role])
      } else if (session.role === role) {
        roleUsageFields.push(session.usage.own)
      }
    }
    const summary = summarizeEvents(roleEvents)
    const bytes = toolBytesFromSummary(summary)
    const roleUsage = aggregateUsageFields(roleUsageFields)
    const uniqueModels = collectUnique(roleModels)
    const uniqueHelpers = collectUnique(roleHelpers)
    const uniqueCapabilities = collectUnique(roleCapabilities)
    roles[role] = {
      role,
      sessionIds: roleSessionIds,
      calls: summary.calls,
      successes: summary.successes,
      failures: summary.failures,
      retries: summary.retries,
      successfulRetries: summary.successfulRetries,
      retryFailures: summary.retryFailures,
      callsByTool: sortedCounts(summary.callsByTool),
      failuresByErrorCode: sortedCounts(summary.failuresByErrorCode),
      sideChannelEventCount: summary.sideChannels
        ? Object.values(summary.sideChannels).reduce((sum, count) => sum + count, 0)
        : 0,
      toolBytes: bytes,
      toolsListWireBytes:
        roleToolsListBytes.size === 0
          ? null
          : [...roleToolsListBytes].reduce((sum, value) => sum + value, 0),
      toolTimeMs: toolTimeFromCleanEvents(roleEvents),
      time: {
        status: roleUsage.time.status,
        durationMs: roleUsage.time.durationMs,
        reason: roleUsage.time.reason,
        toolTimeMs: toolTimeFromCleanEvents(roleEvents),
      },
      tokens: roleUsage.tokens,
      cost: roleUsage.cost,
      model: uniqueModels.length > 0 ? uniqueModels[0] : null,
      helper: uniqueHelpers.length > 0 ? uniqueHelpers[0] : null,
      capabilities: uniqueCapabilities.length > 0 ? uniqueCapabilities[0] : null,
      identities: {
        models: uniqueModels,
        helpers: uniqueHelpers,
        capabilities: uniqueCapabilities,
      },
    }
  }
  const summary = summarizeEvents(allCleanEvents)
  const toolBytes = toolBytesFromSummary(summary)
  const aggregated = aggregateUsageFields(
    normalizedSessions.map((session) => session.usage.own),
  )
  const agentDurationMs = aggregated.time.durationMs
  const totalDurationMs =
    agentDurationMs !== null && setupDurationMs !== null
      ? agentDurationMs + setupDurationMs
      : null
  const time = {
    status:
      agentDurationMs !== null && setupDurationMs !== null ? 'measured' : 'unavailable',
    agentDurationMs,
    setupDurationMs,
    durationMs: totalDurationMs,
    reason:
      agentDurationMs !== null && setupDurationMs !== null
        ? null
        : `agent=${aggregated.time.status},setup=${setupDurationMs === null ? 'unavailable' : 'measured'}`,
  }
  const missingTelemetry = []
  if (aggregated.tokens.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:tokens:unavailable`)
  }
  if (aggregated.cost.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:cost:unavailable`)
  }
  if (time.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:time:unavailable`)
  }
  if (setupEvents.length === 0) {
    missingTelemetry.push(`arm:${armId}:harness-setup:not-captured`)
  } else if (setupDurationMs === null) {
    missingTelemetry.push(`arm:${armId}:setup-time:unavailable`)
  }
  if (toolBytes.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:tool-bytes:unavailable`)
  }
  for (const session of normalizedSessions) {
    if (session.helper.toolsListWireBytes === null) {
      missingTelemetry.push(
        `session:${armId}:${session.sessionId}:tools-list-wire-bytes:unavailable`,
      )
    }
    for (const field of USAGE_FIELDS) {
      if (session.usage.own[field] === null) {
        missingTelemetry.push(
          `session:${armId}:${session.sessionId}:${field}:unavailable`,
        )
      }
    }
    if (session.model.version === null) {
      missingTelemetry.push(
        `session:${armId}:${session.sessionId}:model-version:unavailable`,
      )
    }
  }
  for (const role of Object.keys(roles)) {
    const roleEntry = roles[role]
    if (roleEntry.toolBytes.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:tool-bytes:unavailable`)
    }
    if (roleEntry.toolsListWireBytes === null) {
      missingTelemetry.push(`role:${armId}:${role}:tools-list-wire-bytes:unavailable`)
    }
    if (roleEntry.tokens.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:tokens:unavailable`)
    }
    if (roleEntry.cost.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:cost:unavailable`)
    }
    if (roleEntry.time.status !== 'measured') {
      missingTelemetry.push(`role:${armId}:${role}:time:unavailable`)
    }
  }
  for (const frame of missingFrames) {
    missingTelemetry.push(`arm:${armId}:render:frame-${frame}:missing`)
  }
  if (railTravel === null) {
    missingTelemetry.push(`arm:${armId}:rail-travel:not-captured`)
  } else if (railTravel.status !== 'measured') {
    missingTelemetry.push(`arm:${armId}:rail-travel:unavailable`)
  }
  if (goalVerification?.vesselLength?.status === 'unavailable') {
    missingTelemetry.push(`arm:${armId}:vessel-length:unavailable`)
  }
  if (goalVerification?.bridgeIllumination?.status === 'unavailable') {
    missingTelemetry.push(`arm:${armId}:bridge-illumination:unavailable`)
  }
  const sessionSummaries = normalizedSessions.map((session) => {
    const sessionSummary = summarizeEvents(session.cleanEvents)
    const sessionBytes = toolBytesFromSummary(sessionSummary)
    const sessionRoles = [...new Set(session.eventMeta.map((meta) => meta.role))].sort()
    return {
      sessionId: session.sessionId,
      role: session.role,
      roles: sessionRoles,
      contextKind: session.contextKind,
      independent: session.independent,
      parentSessionId: session.parentSessionId,
      descendantSessionIds: session.descendants,
      model: session.model,
      helper: session.helper,
      host: session.host,
      capabilities: session.capabilities,
      calls: sessionSummary.calls,
      successes: sessionSummary.successes,
      failures: sessionSummary.failures,
      retries: sessionSummary.retries,
      successfulRetries: sessionSummary.successfulRetries,
      toolBytes: sessionBytes,
      toolsListWireBytes: session.helper.toolsListWireBytes,
      toolTimeMs: toolTimeFromCleanEvents(session.cleanEvents),
      events: session.events,
      usage: {
        own: session.usage.own,
        subtree: session.usage.subtree,
        tokensStatus: session.usage.ownStatus.tokensStatus,
        costStatus: session.usage.ownStatus.costStatus,
        timeStatus: session.usage.ownStatus.timeStatus,
        subtreeMatchesComputed: session.subtreeMatchesComputed,
        roleUsage:
          session.roleUsage === null ? null : structuredClone(session.roleUsage),
      },
    }
  })
  const uniqueModels = collectUnique(normalizedSessions.map((session) => session.model))
  const uniqueHelpers = collectUnique(normalizedSessions.map((session) => session.helper))
  const uniqueHosts = collectUnique(normalizedSessions.map((session) => session.host))
  return {
    status: 'available',
    armId,
    label: definition.label,
    definition: { ...definition },
    simulated: fixture,
    model: uniqueModels[0] ?? model,
    models: uniqueModels,
    helper: uniqueHelpers[0] ?? helper,
    helpers: uniqueHelpers,
    hosts: uniqueHosts,
    host: uniqueHosts[0] ?? host,
    capabilities: sessionSummaries[0]?.capabilities ?? capabilities,
    budget,
    sessions: sessionSummaries,
    roles,
    stages,
    harnessSetup: {
      status: setupEvents.length > 0 ? 'recorded' : 'unavailable',
      calls: setupSummary.calls,
      durationMs: setupDurationMs,
      events: setupEvents,
      summary: setupSummary,
    },
    calls: summary.calls,
    failures: summary.failures,
    successes: summary.successes,
    retries: summary.retries,
    successfulRetries: summary.successfulRetries,
    retryFailures: summary.retryFailures,
    callsByTool: sortedCounts(summary.callsByTool),
    failuresByErrorCode: sortedCounts(summary.failuresByErrorCode),
    toolBytes,
    toolsListWireBytes:
      uniqueHelpers.length === 0
        ? null
        : uniqueHelpers.reduce(
            (sum, entry) =>
              entry.toolsListWireBytes === null ? sum : sum + entry.toolsListWireBytes,
            0,
          ),
    time,
    tokens: aggregated.tokens,
    cost: aggregated.cost,
    usageAggregation: {
      ownSessionsCounted: normalizedSessions.length,
      subtreeRollupsExcludedFromTotals: true,
      duplicateEventsRejected: true,
      sessionIds: normalizedSessions.map((session) => session.sessionId),
    },
    renders,
    railTravel,
    ...(goalVerification === null ? {} : { goalVerification }),
    protectedAudit,
    nativeOnlyAudit,
    blindedScore,
    manualInterventions,
    finish,
    missingTelemetry: [...new Set(missingTelemetry)],
  }
}

function hadalReportFlags(input, fixture, modelRun) {
  if (fixture && input.synthetic !== true) fail('fixture run must be marked synthetic')
  if (modelRun && input.synthetic === true) fail('model run cannot be synthetic')
  if (fixture) {
    const attempted = optionalCount(input.attemptedRealCalls, 'attempted real calls')
    if (attempted !== null && attempted !== 0) fail('fixture cannot claim real calls')
  }
  let fixtureId = null
  if (input.fixtureId !== undefined && input.fixtureId !== null) {
    if (modelRun) fail('model run cannot include fixture id')
    fixtureId = safeText(input.fixtureId, 'fixture id', { max: 120 })
  } else if (fixture) {
    fail('missing fixture id')
  }
  return fixtureId
}

export function buildHadalReport(input, { scenarioDoc } = {}) {
  const scenario = scenarioDoc ?? loadHadalScenario()
  validateHadalScenario(scenario)
  assertObject(input, 'Hadal input')
  if (input.schemaVersion !== 1) fail('unsupported Hadal input schema')
  const fixture = input.kind === SPECIALIST_HADAL_KINDS.fixture
  const modelRun = input.kind === SPECIALIST_HADAL_KINDS.modelRun
  if (!fixture && !modelRun) fail('unsupported Hadal scenario kind')
  const fixtureId = hadalReportFlags(input, fixture, modelRun)
  const note = optionalSafeText(input.note, 'scenario note', { max: 800 })
  if (input.scenario !== undefined && input.scenario !== null) {
    const ref = assertObject(input.scenario, 'scenario reference')
    if (ref.id !== scenario.id) fail('scenario id mismatch')
    if (ref.version !== scenario.version) fail('scenario version mismatch')
    if (ref.sourceSha256 !== undefined && ref.sourceSha256 !== scenario.source.sha256) {
      fail('scenario source digest mismatch')
    }
  }
  const inputProvisioning = normalizeHadalInputProvisioning(
    input.inputProvisioning,
    scenario,
  )
  if (!Array.isArray(input.arms) || input.arms.length !== SPECIALIST_ARMS.length) {
    fail('invalid arms')
  }
  const armIdsSeen = new Set()
  for (const rawArm of input.arms) {
    const arm = assertObject(rawArm, 'arm')
    const armId = typeof arm.armId === 'string' ? arm.armId : arm.id
    armDefinition(armId)
    if (armIdsSeen.has(armId)) fail('duplicate arm id')
    armIdsSeen.add(armId)
  }
  const arms = []
  if (inputProvisioning.status === 'unavailable') {
    for (const [index, rawArm] of input.arms.entries()) {
      const arm = assertObject(rawArm, `arm ${index}`)
      if (arm.status !== 'unavailable' || (arm.sessions && arm.sessions.length > 0)) {
        fail('unavailable input cannot score arms')
      }
      arms.push(
        hadalUnavailableArmSummary(arm, {
          fixture,
          armIndex: index,
          defaultCode: 'input-provisioning-unavailable',
          defaultReason: `Input archive unavailable: ${inputProvisioning.reason}`,
        }),
      )
    }
  } else {
    for (const [index, rawArm] of input.arms.entries()) {
      arms.push(hadalArmFromInput(rawArm, { scenario, fixture, armIndex: index }))
    }
  }
  arms.sort(
    (left, right) =>
      SPECIALIST_ARMS.findIndex((arm) => arm.armId === left.armId) -
      SPECIALIST_ARMS.findIndex((arm) => arm.armId === right.armId),
  )
  const availableArms = arms.filter((arm) => arm.status === 'available')
  const unavailableArms = arms.filter((arm) => arm.status === 'unavailable')
  if (availableArms.length > 0) {
    const first = availableArms[0]
    for (const arm of availableArms) {
      if (!sameHadalModel(arm.model, first.model)) {
        fail('matched arms require identical model')
      }
      if (
        hadalCanonicalJson(hadalHelperBuildKey(arm.helper)) !==
        hadalCanonicalJson(hadalHelperBuildKey(first.helper))
      ) {
        fail('matched arms require identical helper build')
      }
      if (!hadalBudgetEqual(arm.budget, scenario.budget)) {
        fail('matched arms require equal budgets')
      }
    }
  }
  const globalMissing = []
  if (fixture) globalMissing.push('real-model-runs:not-captured')
  else if (availableArms.length === 0) globalMissing.push('real-model-runs:not-captured')
  if (inputProvisioning.status === 'unavailable') {
    globalMissing.push(
      `input-provisioning:unavailable:${inputProvisioning.reason}`,
    )
  }
  for (const arm of unavailableArms) {
    for (const entry of arm.missingTelemetry) globalMissing.push(entry)
  }
  for (const arm of availableArms) {
    for (const entry of arm.missingTelemetry) globalMissing.push(entry)
  }
  const uniqueMissing = [...new Set(globalMissing)].sort((left, right) =>
    left.localeCompare(right),
  )
  const availableEmpty = availableArms.length === 0
  const evidenceStatus = availableEmpty
    ? 'unavailable'
    : availableArms.length === arms.length
      ? fixture
        ? 'synthetic-fixture'
        : 'real-evidence'
      : 'partial-real-evidence'
  const realModelCalls = {
    status: fixture
      ? 'synthetic-fixture'
      : availableEmpty
        ? 'unavailable'
        : 'recorded',
    attemptedRealCalls: fixture ? 0 : availableEmpty ? 0 : availableArms.length,
    synthetic: fixture,
    note: fixture
      ? 'Deterministic simulated matched Hadal Garden fixture; never counted as a live model run.'
      : availableEmpty
        ? 'No live matched Hadal Garden arms were captured or the input archive is unavailable; no result is claimed.'
        : 'Live matched Hadal Garden model evidence captured from configured sessions.',
  }
  const evidence = {
    status: evidenceStatus,
    simulated: fixture,
    provenance: fixture
      ? 'simulated-fixture'
      : availableEmpty
        ? 'unavailable'
        : 'live-model-run',
    source: fixtureId,
    scenarioId: scenario.id,
    scenarioVersion: scenario.version,
    scenarioSha256: sha256Hex(hadalCanonicalJson(scenario)),
    sourceSha256: scenario.source.sha256,
    note: fixture
      ? 'All events, tokens, renders, scores and checks are simulated fixture data.'
      : availableEmpty
        ? 'No simulated evidence is presented as live evidence; no result is claimed.'
        : 'Live matched Hadal Garden refinement evidence.',
  }
  const report = {
    schemaVersion: 1,
    kind: SPECIALIST_HADAL_KINDS.report,
    reportKind: fixture ? 'deterministic-fixture' : 'model-run',
    synthetic: fixture,
    simulated: fixture,
    matched: true,
    fixtureId,
    source: fixtureId,
    note,
    scenarioVersion: scenario.version,
    scenarioId: scenario.id,
    scenarioSha256: sha256Hex(hadalCanonicalJson(scenario)),
    scenario: structuredClone(scenario),
    inputProvisioning,
    evidenceStatus,
    evidence,
    realModelCalls,
    approvedPoses: structuredClone(scenario.approvedPoses),
    protectedProperties: structuredClone(scenario.protectedProperties),
    resetPolicy: structuredClone(scenario.resetPolicy),
    blindedRubric: structuredClone(scenario.blindedScoringRubric),
    arms,
    summary: {
      armsTotal: arms.length,
      armsAvailable: availableArms.length,
      armsUnavailable: unavailableArms.length,
      armsNativeOnlyEligible: availableArms.filter(
        (arm) => arm.blindedScore.nativeOnlyEligible === true,
      ).length,
      armsDisqualified: availableArms.filter(
        (arm) => arm.blindedScore.status === 'disqualified',
      ).length,
      harnessSetupCalls: availableArms.reduce(
        (sum, arm) => sum + (arm.harnessSetup.calls ?? 0),
        0,
      ),
      agentCalls: availableArms.reduce((sum, arm) => sum + (arm.calls ?? 0), 0),
      manualInterventions: availableArms.reduce(
        (sum, arm) => sum + arm.manualInterventions.count,
        0,
      ),
      sideChannelEvents: availableArms.reduce(
        (sum, arm) => sum + arm.nativeOnlyAudit.sideChannelEventCount,
        0,
      ),
      nativeOnlyEligible: availableArms.some(
        (arm) => arm.blindedScore.nativeOnlyEligible === true,
      ),
      missingTelemetryCount: uniqueMissing.length,
      claimedWin: null,
      claimPolicy:
        'Simulated evidence is labelled and never presented as a live model result; no winner is claimed. Side-channel events disqualify native-only scoring.',
    },
    missingTelemetry: uniqueMissing,
  }
  return validateHadalReport(report, scenario)
}

export function validateHadalReport(report, scenarioDoc) {
  const scenario = scenarioDoc ?? loadHadalScenario()
  validateHadalScenario(scenario)
  assertObject(report, 'Hadal report')
  if (report.schemaVersion !== 1) fail('unsupported Hadal report schema')
  if (report.kind !== SPECIALIST_HADAL_KINDS.report) fail('invalid Hadal report kind')
  if (typeof report.synthetic !== 'boolean') fail('invalid report synthetic flag')
  if (typeof report.simulated !== 'boolean') fail('invalid report simulated flag')
  if (report.simulated !== report.synthetic) fail('simulated flag mismatch')
  if (report.reportKind !== (report.synthetic ? 'deterministic-fixture' : 'model-run')) {
    fail('report kind mismatch')
  }
  if (report.matched !== true) fail('Hadal report must be matched')
  if (report.scenarioVersion !== scenario.version) fail('scenario version mismatch')
  if (report.scenarioId !== scenario.id) fail('scenario id mismatch')
  const scenarioSha = sha256Hex(hadalCanonicalJson(scenario))
  if (report.scenarioSha256 !== scenarioSha) fail('scenario sha mismatch')
  if (hadalCanonicalJson(report.scenario) !== hadalCanonicalJson(scenario)) {
    fail('scenario sha mismatch')
  }
  if (hadalCanonicalJson(report.approvedPoses) !== hadalCanonicalJson(scenario.approvedPoses)) {
    fail('approved poses mismatch')
  }
  if (
    hadalCanonicalJson(report.protectedProperties) !==
    hadalCanonicalJson(scenario.protectedProperties)
  ) {
    fail('protected properties mismatch')
  }
  if (hadalCanonicalJson(report.resetPolicy) !== hadalCanonicalJson(scenario.resetPolicy)) {
    fail('reset policy mismatch')
  }
  if (
    hadalCanonicalJson(report.blindedRubric) !==
    hadalCanonicalJson(scenario.blindedScoringRubric)
  ) {
    fail('blinded rubric mismatch')
  }
  const provisioning = assertObject(report.inputProvisioning, 'report input provisioning')
  if (!['verified', 'unavailable'].includes(provisioning.status)) {
    fail('invalid report input provisioning')
  }
  if (provisioning.expectedSha256 !== scenario.source.sha256) {
    fail('input provisioning digest mismatch')
  }
  if (provisioning.status === 'verified') {
    if (
      provisioning.archiveAvailable !== true ||
      provisioning.digestMatches !== true ||
      provisioning.archiveSha256 !== scenario.source.sha256
    ) {
      fail('source input digest mismatch')
    }
  } else if (
    provisioning.archiveAvailable !== false ||
    provisioning.archiveSha256 !== null ||
    provisioning.digestMatches !== null
  ) {
    fail('invalid unavailable provisioning')
  }
  if (!Array.isArray(report.arms) || report.arms.length !== SPECIALIST_ARMS.length) {
    fail('invalid report arms')
  }
  if (
    report.arms.map((arm) => arm.armId).join(',') !==
    SPECIALIST_ARMS.map((arm) => arm.armId).join(',')
  ) {
    fail('invalid report arm order')
  }
  const availableArms = []
  const missingAll = []
  for (const arm of report.arms) {
    if (!['available', 'unavailable'].includes(arm.status)) fail('invalid arm status')
    if (!Array.isArray(arm.missingTelemetry)) fail('invalid missing telemetry')
    missingAll.push(...arm.missingTelemetry)
    if (arm.status === 'unavailable') {
      if (arm.model !== null || arm.tokens.totalTokens !== null) {
        fail('unavailable arm claims telemetry')
      }
      if (arm.unavailable?.claimedResult !== null) fail('unavailable arm claims result')
      if (arm.blindedScore?.meanScore !== null) fail('unavailable arm claims score')
      if (provisioning.status === 'verified' && report.evidenceStatus === 'unavailable') {
        fail('verified provisioning report has no available arm')
      }
      continue
    }
    if (provisioning.status !== 'verified') {
      fail('unavailable input cannot score arms')
    }
    availableArms.push(arm)
    if (!arm.duplicateEventsRejected && !arm.usageAggregation?.duplicateEventsRejected) {
      fail('invalid event aggregation')
    }
    if (arm.usageAggregation.ownSessionsCounted !== arm.sessions.length) {
      fail('session aggregation mismatch')
    }
    const ownFields = arm.sessions.map((session) => session.usage.own)
    const expected = aggregateUsageFields(ownFields)
    if (arm.tokens.status !== expected.tokens.status) fail('token aggregation mismatch')
    if (arm.tokens.totalTokens !== expected.tokens.totalTokens) {
      fail('token total mismatch')
    }
    if (arm.cost.costUsd !== expected.cost.costUsd) fail('cost aggregation mismatch')
    if (arm.time.agentDurationMs !== expected.time.durationMs) {
      fail('time aggregation mismatch')
    }
    if (arm.harnessSetup.calls !== arm.harnessSetup.summary.calls) {
      fail('harness setup mismatch')
    }
    if (
      arm.harnessSetup.events.length === 0 &&
      arm.harnessSetup.status !== 'unavailable'
    ) {
      fail('harness setup mismatch')
    }
    if (arm.stages.length !== scenario.stages.length) fail('stage count mismatch')
    if (arm.stages[arm.stages.length - 1].resultRevision !== arm.finish.actualRevision) {
      fail('finish stage revision mismatch')
    }
    if (arm.finish.requestedRevision !== scenario.requestedFinishRevision) {
      fail('finish requested revision mismatch')
    }
    if (arm.renders.viewId !== scenario.approvedPoses.viewId) fail('render view mismatch')
    for (const item of arm.renders.frames) {
      if (!HADAL_APPROVED_FRAMES.includes(item.frame)) fail('unknown render frame')
      if (item.width !== scenario.approvedPoses.width) fail('render width mismatch')
      if (item.height !== scenario.approvedPoses.height) fail('render height mismatch')
    }
    const audit = arm.nativeOnlyAudit
    if (!audit || !Array.isArray(audit.sideChannelEvents)) {
      fail('missing native-only audit')
    }
    const passed = audit.sideChannelEvents.length === 0
    if (audit.passed !== passed || audit.nativeOnlyEligible !== passed) {
      fail('native-only audit mismatch')
    }
    if (audit.sideChannelEventCount !== audit.sideChannelEvents.length) {
      fail('native-only audit count mismatch')
    }
    const score = arm.blindedScore
    if (score.observed !== undefined && score.observed !== null) {
      normalizeHadalObservedMetrics(score.observed)
    }
    if (passed) {
      if (score.status !== 'scored' || score.nativeOnlyEligible !== true) {
        fail('native-only audit passed but score missing')
      }
      if (score.meanScore === null || score.verdicts === null) {
        fail('native-only score missing')
      }
      let total = 0
      for (const criterion of scenario.blindedScoringRubric.criteria) {
        const verdict = score.verdicts[criterion.id]
        if (!['pass', 'partial', 'fail'].includes(verdict)) {
          fail('invalid blinded verdict')
        }
        total += scenario.blindedScoringRubric.verdictScores[verdict]
      }
      const expectedMean =
        Math.round((total / scenario.blindedScoringRubric.criteria.length) * 1e6) / 1e6
      if (score.meanScore !== expectedMean) fail('blinded score mismatch')
      if (score.blinded !== true || score.sawRunIdentity !== false || score.sawBuildIdentity !== false) {
        fail('blinded scoring provenance mismatch')
      }
    } else {
      if (
        score.status !== 'disqualified' ||
        score.nativeOnlyEligible !== false ||
        score.meanScore !== null ||
        score.verdicts !== null
      ) {
        fail('disqualified arm cannot claim native-only score')
      }
      if (
        audit.counts.archiveUnpack > 0 &&
        !audit.disqualifications.includes('archive-unpack')
      ) {
        fail('archive unpack must be recorded as disqualification')
      }
    }
    const protectedAudit = arm.protectedAudit
    if (
      protectedAudit?.normalMaps?.expected !==
      scenario.protectedProperties.normalMapCount
    ) {
      fail('protected normal map count mismatch')
    }
    for (const key of [
      'loopPreserved',
      'hatchDetailsPreserved',
      'caveCompositionPreserved',
      'railMountsPreserved',
    ]) {
      if (typeof protectedAudit[key] !== 'boolean') fail('invalid protected audit')
    }
    if (
      arm.manualInterventions.count !==
      Object.values(arm.manualInterventions.byKind).reduce((sum, count) => sum + count, 0)
    ) {
      fail('manual intervention count mismatch')
    }
    for (const role of Object.keys(arm.roles)) {
      if (!ROLE_SET.has(role)) fail('invalid role summary')
      const roleSummary = arm.roles[role]
      if (!roleSummary.toolBytes || !('status' in roleSummary.toolBytes)) {
        fail('missing role tool bytes')
      }
      if (
        roleSummary.tokens.status === 'measured' &&
        roleSummary.tokens.totalTokens === null
      ) {
        fail('missing role token total')
      }
    }
  }
  if (availableArms.length > 0) {
    const first = availableArms[0]
    for (const arm of availableArms) {
      if (!sameHadalModel(arm.model, first.model)) {
        fail('matched arms require identical model')
      }
      if (
        hadalCanonicalJson(hadalHelperBuildKey(arm.helper)) !==
        hadalCanonicalJson(hadalHelperBuildKey(first.helper))
      ) {
        fail('matched arms require identical helper build')
      }
      if (!hadalBudgetEqual(arm.budget, scenario.budget)) {
        fail('matched arms require equal budgets')
      }
      if (!hadalBudgetEqual(arm.budget, first.budget)) {
        fail('matched arms require equal budgets')
      }
    }
  }
  const hasAvailable = availableArms.length > 0
  if (!report.synthetic && provisioning.status === 'verified' && !hasAvailable) {
    fail('verified provisioning report has no available arm')
  }
  if (provisioning.status === 'unavailable' && hasAvailable) {
    fail('unavailable input cannot score arms')
  }
  if (provisioning.status === 'unavailable' && report.evidenceStatus !== 'unavailable') {
    fail('unavailable input evidence status mismatch')
  }
  if (report.evidenceStatus !==
    (!hasAvailable
      ? 'unavailable'
      : availableArms.length === report.arms.length
        ? report.synthetic
          ? 'synthetic-fixture'
          : 'real-evidence'
        : 'partial-real-evidence')) {
    fail('evidence status mismatch')
  }
  if (report.realModelCalls.attemptedRealCalls !==
    (report.synthetic ? 0 : hasAvailable ? availableArms.length : 0)) {
    fail('attempted real calls mismatch')
  }
  if (report.summary?.claimedWin !== null) fail('Hadal report cannot claim a winner')
  const expectedMissing = [...missingAll]
  if (report.synthetic) expectedMissing.push('real-model-runs:not-captured')
  else if (!hasAvailable) expectedMissing.push('real-model-runs:not-captured')
  if (provisioning.status === 'unavailable') {
    expectedMissing.push(`input-provisioning:unavailable:${provisioning.reason}`)
  }
  const uniqueMissing = [...new Set(expectedMissing)].sort((left, right) =>
    left.localeCompare(right),
  )
  if (hadalCanonicalJson(report.missingTelemetry) !== hadalCanonicalJson(uniqueMissing)) {
    fail('missing telemetry mismatch')
  }
  if (
    report.summary?.armsAvailable !== availableArms.length ||
    report.summary?.armsUnavailable !== report.arms.length - availableArms.length ||
    report.summary?.armsTotal !== report.arms.length
  ) {
    fail('summary arm count mismatch')
  }
  if (report.summary?.nativeOnlyEligible !==
    availableArms.some((arm) => arm.blindedScore.nativeOnlyEligible === true)) {
    fail('summary native-only mismatch')
  }
  return report
}

export function formatHadalReport(report) {
  const lines = [
    `scenario: ${report.scenarioId} v${report.scenarioVersion}`,
    `scenario-sha256: ${report.scenarioSha256}`,
    `source-sha256: ${report.inputProvisioning.expectedSha256}`,
    `input-provisioning: ${report.inputProvisioning.status}`,
    `synthetic: ${report.synthetic}`,
    `simulated: ${report.simulated}`,
    `evidence-status: ${report.evidenceStatus}`,
    `matched: ${report.matched}`,
    `claimed-win: ${report.summary.claimedWin === null ? 'none' : 'claimed'}`,
    `arms: total=${report.summary.armsTotal} available=${report.summary.armsAvailable} ` +
      `native-only-eligible=${report.summary.armsNativeOnlyEligible} ` +
      `disqualified=${report.summary.armsDisqualified}`,
    `harness-setup-calls: ${report.summary.harnessSetupCalls}`,
    `agent-calls: ${report.summary.agentCalls}`,
    `manual-interventions: ${report.summary.manualInterventions}`,
    `side-channel-events: ${report.summary.sideChannelEvents}`,
  ]
  for (const arm of report.arms) {
    if (arm.status === 'unavailable') {
      lines.push(`arm:${arm.armId} unavailable=${arm.unavailable.code}`)
      continue
    }
    lines.push(
      `arm:${arm.armId} label=${arm.label} calls=${arm.calls} ` +
        `setup-calls=${arm.harnessSetup.calls} failures=${arm.failures} ` +
        `retries=${arm.retries} tokens=${formatTokens(arm.tokens)} ` +
        `native-only=${arm.blindedScore.nativeOnlyEligible ? 'eligible' : 'disqualified'} ` +
        `score=${formatMaybe(arm.blindedScore.meanScore)}`,
    )
  }
  lines.push(`missing-telemetry: ${report.missingTelemetry.length}`)
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = {
    example: false,
    exampleModeC: false,
    exampleHadal: false,
    modeC: null,
    hadal: null,
    run: null,
    dryRun: null,
    validateReport: null,
    checkFixtures: false,
    checkProvisioning: false,
    out: null,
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
    if (arg === '--example-mode-c') {
      options.exampleModeC = true
      continue
    }
    if (arg === '--example-hadal') {
      options.exampleHadal = true
      continue
    }
    if (arg === '--check-fixtures') {
      options.checkFixtures = true
      continue
    }
    if (arg === '--check-provisioning') {
      options.checkProvisioning = true
      continue
    }
    if (
      arg === '--run' ||
      arg === '--dry-run' ||
      arg === '--validate-report' ||
      arg === '--out' ||
      arg === '--mode-c' ||
      arg === '--hadal'
    ) {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--run') options.run = value
      if (arg === '--dry-run') options.dryRun = value
      if (arg === '--validate-report') options.validateReport = value
      if (arg === '--out') options.out = value
      if (arg === '--mode-c') options.modeC = value
      if (arg === '--hadal') options.hadal = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/specialist-benchmark.mjs ' +
  '(--example | --example-mode-c | --example-hadal | --run <input.json> | ' +
  '--mode-c <input.json> | --hadal <input.json> | --dry-run <input.json> | ' +
  '--validate-report <report.json> | --check-fixtures | --check-provisioning) ' +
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
    options.exampleModeC,
    options.exampleHadal,
    options.run !== null,
    options.modeC !== null,
    options.hadal !== null,
    options.dryRun !== null,
    options.validateReport !== null,
    options.checkFixtures,
    options.checkProvisioning,
  ].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error(
      'choose exactly one of --example, --example-mode-c, --example-hadal, --run, --mode-c, --hadal, --dry-run, --validate-report, --check-fixtures or --check-provisioning',
    )
  }
  const brief = loadSpecialistBrief()
  if (options.checkProvisioning) {
    const scenario = loadHadalScenario()
    const provisioning = checkHadalInputProvisioning({ scenarioDoc: scenario })
    io.stdout.write(
      [
        `scenario: ${scenario.id} v${scenario.version}`,
        `input-provisioning: ${provisioning.status}`,
        `archive: ${provisioning.archiveName}`,
        `archive-available: ${provisioning.archiveAvailable}`,
        `expected-sha256: ${provisioning.expectedSha256}`,
        `actual-sha256: ${provisioning.actualSha256 ?? 'unavailable'}`,
        `reason: ${provisioning.reason ?? 'none'}`,
      ].join('\n') + '\n',
    )
    return provisioning.status === 'verified' ? 0 : 1
  }
  if (options.checkFixtures) {
    const fixtureInput = await readJsonFile(
      DEFAULT_FIXTURE_PATH,
      'could not read specialist fixture file',
    )
    const fixtureReport = buildSpecialistReport(fixtureInput, { briefDoc: brief })
    const sampleReport = await readJsonFile(
      DEFAULT_SAMPLE_REPORT_PATH,
      'could not read specialist sample report',
    )
    const fixtureMatches = reportsEqual(fixtureReport, sampleReport)
    const unavailableInput = await readJsonFile(
      DEFAULT_UNAVAILABLE_INPUT_PATH,
      'could not read specialist unavailable input',
    )
    const unavailableReport = buildSpecialistReport(unavailableInput, {
      briefDoc: brief,
    })
    const publishedUnavailable = await readJsonFile(
      DEFAULT_UNAVAILABLE_REPORT_PATH,
      'could not read specialist unavailable report',
    )
    const unavailableMatches = reportsEqual(unavailableReport, publishedUnavailable)
    const modeCFixtureInput = await readJsonFile(
      DEFAULT_MODE_C_FIXTURE_PATH,
      'could not read specialist mode C fixture file',
    )
    const modeCReport = buildModeCReport(modeCFixtureInput, { briefDoc: brief })
    const modeCSampleReport = await readJsonFile(
      DEFAULT_MODE_C_SAMPLE_REPORT_PATH,
      'could not read specialist mode C sample report',
    )
    const modeCMatches = reportsEqual(modeCReport, modeCSampleReport)
    const hadalScenario = loadHadalScenario()
    const hadalFixtureInput = await readJsonFile(
      DEFAULT_HADAL_FIXTURE_PATH,
      'could not read specialist Hadal fixture file',
    )
    const hadalReport = buildHadalReport(hadalFixtureInput, {
      scenarioDoc: hadalScenario,
    })
    const hadalSampleReport = await readJsonFile(
      DEFAULT_HADAL_SAMPLE_REPORT_PATH,
      'could not read specialist Hadal sample report',
    )
    const hadalMatches = reportsEqual(hadalReport, hadalSampleReport)
    const hadalUnavailableInput = await readJsonFile(
      DEFAULT_HADAL_UNAVAILABLE_INPUT_PATH,
      'could not read specialist Hadal unavailable input',
    )
    const hadalUnavailableReport = buildHadalReport(hadalUnavailableInput, {
      scenarioDoc: hadalScenario,
    })
    const hadalProvisioning = checkHadalInputProvisioning({
      scenarioDoc: hadalScenario,
    })
    io.stdout.write(
      [
        `fixture-sample: ${fixtureMatches ? 'match' : 'drift'}`,
        `fixture-evidence-status: ${fixtureReport.evidenceStatus}`,
        `fixture-simulated: ${fixtureReport.simulated}`,
        `fixture-arms: ${fixtureReport.arms.length}`,
        `fixture-missing-telemetry: ${fixtureReport.missingTelemetry.length}`,
        `unavailable-report: ${unavailableMatches ? 'match' : 'drift'}`,
        `unavailable-evidence-status: ${unavailableReport.evidenceStatus}`,
        `unavailable-attempted-real-calls: ${unavailableReport.realModelCalls.attemptedRealCalls}`,
        `mode-c-fixture-sample: ${modeCMatches ? 'match' : 'drift'}`,
        `mode-c-evidence-status: ${modeCReport.evidenceStatus}`,
        `mode-c-simulated: ${modeCReport.simulated}`,
        `mode-c-claimed-win: ${modeCReport.summary.claimedWin === null ? 'none' : 'claimed'}`,
        `hadal-fixture-sample: ${hadalMatches ? 'match' : 'drift'}`,
        `hadal-evidence-status: ${hadalReport.evidenceStatus}`,
        `hadal-simulated: ${hadalReport.simulated}`,
        `hadal-claimed-win: ${hadalReport.summary.claimedWin === null ? 'none' : 'claimed'}`,
        `hadal-native-only-eligible: ${hadalReport.summary.armsNativeOnlyEligible}/${hadalReport.summary.armsAvailable}`,
        `hadal-unavailable-status: ${hadalUnavailableReport.evidenceStatus}`,
        `hadal-provisioning: ${hadalProvisioning.status}`,
      ].join('\n') + '\n',
    )
    if (
      !fixtureMatches ||
      !unavailableMatches ||
      !modeCMatches ||
      !hadalMatches ||
      hadalUnavailableReport.evidenceStatus !== 'unavailable'
    ) {
      return 1
    }
    return 0
  }
  if (options.validateReport !== null) {
    const report = await readJsonFile(
      options.validateReport,
      'could not read specialist report file',
    )
    if (report.kind === SPECIALIST_HADAL_KINDS.report) {
      const scenario = loadHadalScenario()
      validateHadalReport(report, scenario)
      io.stdout.write(
        [
          'validation: ok',
          `report-kind: ${report.reportKind}`,
          `scenario: ${report.scenarioId} v${report.scenarioVersion}`,
          `synthetic: ${report.synthetic}`,
          `simulated: ${report.simulated}`,
          `evidence-status: ${report.evidenceStatus}`,
          `input-provisioning: ${report.inputProvisioning.status}`,
          `arms-available: ${report.summary.armsAvailable}/${report.summary.armsTotal}`,
          `native-only-eligible: ${report.summary.armsNativeOnlyEligible}/${report.summary.armsAvailable}`,
        ].join('\n') + '\n',
      )
      return 0
    }
    validateSpecialistReport(report, brief)
    const lines = [
      'validation: ok',
      `report-kind: ${report.reportKind}`,
      `synthetic: ${report.synthetic}`,
      `simulated: ${report.simulated}`,
      `evidence-status: ${report.evidenceStatus}`,
      `arms-available: ${report.summary.armsAvailable}/${report.summary.armsTotal}`,
    ]
    if (report.liveEvaluation) {
      lines.push(`live-runs: ${report.liveEvaluation.runs.length}`)
      lines.push(
        `live-sequence: ${report.liveEvaluation.sampleSize.sequence.join(',')}`,
      )
    }
    io.stdout.write(`${lines.join('\n')}\n`)
    return 0
  }
  if (options.exampleHadal || options.hadal !== null) {
    const scenario = loadHadalScenario()
    const inputPath =
      options.hadal !== null ? options.hadal : DEFAULT_HADAL_FIXTURE_PATH
    const input = await readJsonFile(
      inputPath,
      'could not read specialist Hadal input file',
    )
    const report = buildHadalReport(input, { scenarioDoc: scenario })
    io.stdout.write(`${formatHadalReport(report)}\n`)
    if (options.out !== null) {
      try {
        await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      } catch {
        throw new Error('could not write specialist Hadal report file')
      }
    }
    return 0
  }
  if (options.exampleModeC || options.modeC !== null) {
    const inputPath =
      options.modeC !== null ? options.modeC : DEFAULT_MODE_C_FIXTURE_PATH
    const input = await readJsonFile(
      inputPath,
      'could not read specialist mode C input file',
    )
    const report = buildModeCReport(input, { briefDoc: brief })
    io.stdout.write(`${formatModeCReport(report)}\n`)
    if (options.out !== null) {
      try {
        await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      } catch {
        throw new Error('could not write specialist mode C report file')
      }
    }
    return 0
  }
  let inputPath
  if (options.example) {
    inputPath = DEFAULT_FIXTURE_PATH
  } else if (options.run !== null) {
    inputPath = options.run
  } else {
    inputPath = options.dryRun
  }
  const input = await readJsonFile(inputPath, 'could not read specialist input file')
  const report = buildSpecialistReport(input, { briefDoc: brief })
  if (options.dryRun !== null) {
    io.stdout.write(
      [
        'dry-run: ok',
        `report-kind: ${report.reportKind}`,
        `evidence-status: ${report.evidenceStatus}`,
        `simulated: ${report.simulated}`,
        `arms: ${report.summary.armsTotal}`,
        `missing-telemetry: ${report.missingTelemetry.length}`,
      ].join('\n') + '\n',
    )
    return 0
  }
  io.stdout.write(`${formatSpecialistReport(report)}\n`)
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write specialist report file')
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
      `error: ${error instanceof Error ? error.message : 'specialist benchmark failed'}`,
    )
    process.exitCode = 1
  }
}
