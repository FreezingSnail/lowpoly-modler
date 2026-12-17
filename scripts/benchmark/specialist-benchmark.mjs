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

export const SPECIALIST_BENCHMARK_KINDS = {
  fixture: 'specialist-benchmark-fixture',
  modelRun: 'specialist-benchmark-model-run',
  report: 'specialist-benchmark-report',
}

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
    const sessionIds = new Set(arm.sessions.map((session) => session.sessionId))
    if (sessionIds.size !== arm.sessions.length) fail('duplicate report session')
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
    fixtureId = safeText(input.fixtureId, 'fixture id', { max: 120 })
  } else if (fixture) {
    fail('missing fixture id')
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
  }
  return validateSpecialistReport(report, brief)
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

export function parseArgs(argv) {
  const options = {
    example: false,
    run: null,
    dryRun: null,
    checkFixtures: false,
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
    if (arg === '--check-fixtures') {
      options.checkFixtures = true
      continue
    }
    if (arg === '--run' || arg === '--dry-run' || arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--run') options.run = value
      if (arg === '--dry-run') options.dryRun = value
      if (arg === '--out') options.out = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/specialist-benchmark.mjs ' +
  '(--example | --run <input.json> | --dry-run <input.json> | --check-fixtures) ' +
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
    options.run !== null,
    options.dryRun !== null,
    options.checkFixtures,
  ].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error(
      'choose exactly one of --example, --run, --dry-run or --check-fixtures',
    )
  }
  const brief = loadSpecialistBrief()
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
      ].join('\n') + '\n',
    )
    if (!fixtureMatches || !unavailableMatches) return 1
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
