#!/usr/bin/env node
/**
 * Five-prompt MCP benchmark: fixed briefs, consistent scoring and a
 * versioned full-profile baseline.
 *
 * Deterministic fixture data is always labelled `deterministic-fixture`
 * and is never presented as a model run. Real model runs use the same
 * schema with `kind: "five-prompt-model-run"`; missing telemetry is
 * recorded explicitly as unavailable/null instead of inferred.
 *
 *   node scripts/benchmark/five-prompt-benchmark.mjs --example \
 *     --out scripts/benchmark/five-prompt-sample-report.json
 *   node scripts/benchmark/five-prompt-benchmark.mjs --run <run.json>
 *   node scripts/benchmark/five-prompt-benchmark.mjs --check-fixtures
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { buildReport as buildEventReport } from './event-recorder.mjs'

const HERE = new URL('./', import.meta.url)
export const DEFAULT_BRIEFS_PATH = fileURLToPath(
  new URL('./five-prompt-briefs.json', HERE),
)
export const DEFAULT_SCORING_PATH = fileURLToPath(
  new URL('./five-prompt-scoring.json', HERE),
)
export const DEFAULT_FIXTURE_RUN_PATH = fileURLToPath(
  new URL('./five-prompt-fixture-run.json', HERE),
)
export const DEFAULT_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./five-prompt-sample-report.json', HERE),
)
export const DEFAULT_BASELINE_PATH = fileURLToPath(
  new URL('./five-prompt-baseline-v1.json', HERE),
)

export const BRIEF_IDS = [
  'chair',
  'lighthouse',
  'vehicle',
  'mechanical-assembly',
  'diorama',
]
export const VERDICTS = ['pass', 'partial', 'fail']
export const SPATIAL_DEFECT_KINDS = [
  'floating',
  'unsupported',
  'interpenetration',
  'clipping',
  'off-base',
  'disconnected',
  'missing-part',
  'occluded',
  'scale-outlier',
  'symmetry-defect',
]
export const CHECK_STATUSES = [
  'pass',
  'partial',
  'fail',
  'unavailable',
  'not-measured',
]
export const REPORT_KINDS = {
  fixture: 'deterministic-fixture',
  model: 'model-run',
}

const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const PART_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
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

function optionalCount(value, label) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${label}`)
  return value
}

function stringArray(value, label, { allowed = null, unique = false } = {}) {
  if (!Array.isArray(value)) fail(`invalid ${label}`)
  const result = value.map((item) => safeText(item, label, { max: 80 }))
  if (allowed && result.some((item) => !allowed.includes(item))) {
    fail(`invalid ${label}`)
  }
  if (unique && new Set(result).size !== result.length) fail(`invalid ${label}`)
  return result
}

export function sha256Hex(text) {
  if (typeof text !== 'string') fail('invalid prompt')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function loadBenchmarkFixtures({
  briefsPath = DEFAULT_BRIEFS_PATH,
  scoringPath = DEFAULT_SCORING_PATH,
  fixtureRunPath = DEFAULT_FIXTURE_RUN_PATH,
} = {}) {
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
  const briefs = read(briefsPath)
  const scoring = read(scoringPath)
  validateBriefs(briefs)
  validateScoringSheet(scoring, briefs)
  const fixtureRun = fixtureRunPath ? read(fixtureRunPath) : null
  return { briefs, scoring, fixtureRun }
}

export function validateBriefs(doc) {
  assertObject(doc, 'briefs document')
  if (doc.schemaVersion !== 1) fail('unsupported briefs schema')
  safeText(doc.id, 'briefs id')
  const boundary = assertObject(doc.boundary, 'brief boundary')
  for (const field of ['client', 'project', 'isolation', 'capture']) {
    safeText(boundary[field], `brief boundary ${field}`, { max: 300 })
  }
  const budget = assertObject(doc.budget, 'brief budget')
  for (const field of ['maxCalls', 'maxWallMs', 'maxTokens', 'maxRequestBytes']) {
    optionalCount(budget[field], `brief budget ${field}`)
  }
  safeText(budget.note, 'brief budget note', { max: 300 })
  if (!Array.isArray(doc.briefs) || doc.briefs.length !== BRIEF_IDS.length) {
    fail('invalid brief list')
  }
  const seen = new Set()
  const prompts = new Set()
  for (const brief of doc.briefs) {
    assertObject(brief, 'brief')
    const id = safeText(brief.id, 'brief id', { max: 64 })
    if (!BRIEF_IDS.includes(id) || seen.has(id)) fail('invalid brief id')
    seen.add(id)
    safeText(brief.title, 'brief title', { max: 120 })
    const prompt = safeText(brief.prompt, 'brief prompt', { max: 4000 })
    if (prompts.has(prompt)) fail('duplicate brief prompt')
    prompts.add(prompt)
    if (brief.promptSha256 !== sha256Hex(prompt)) fail('prompt hash mismatch')
  }
  if (seen.size !== BRIEF_IDS.length) fail('missing brief')
  return doc
}

export function validateScoringSheet(sheet, briefsDoc) {
  assertObject(sheet, 'scoring sheet')
  if (sheet.schemaVersion !== 1) fail('unsupported scoring schema')
  safeText(sheet.id, 'scoring id')
  if (sheet.briefs !== 'five-prompt-briefs.json') fail('invalid scoring briefs link')
  safeText(sheet.note, 'scoring note', { max: 400 })
  if (
    !Array.isArray(sheet.verdicts) ||
    sheet.verdicts.length !== VERDICTS.length ||
    sheet.verdicts.some((verdict, index) => verdict !== VERDICTS[index])
  ) {
    fail('invalid scoring verdicts')
  }
  const verdictScores = assertObject(sheet.verdictScores, 'verdict scores')
  for (const verdict of VERDICTS) {
    const value = verdictScores[verdict]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      fail('invalid verdict scores')
    }
  }
  if (!Array.isArray(sheet.criteria) || sheet.criteria.length === 0) {
    fail('invalid scoring criteria')
  }
  const criterionIds = new Set()
  for (const criterion of sheet.criteria) {
    assertObject(criterion, 'criterion')
    const id = safeText(criterion.id, 'criterion id', { max: 80 })
    if (criterionIds.has(id)) fail('duplicate criterion')
    criterionIds.add(id)
    safeText(criterion.label, 'criterion label', { max: 120 })
    safeText(criterion.description, 'criterion description', { max: 300 })
    const required = stringArray(criterion.evidenceRequired, 'criterion evidence')
    if (required.length === 0) fail('missing criterion evidence')
  }
  const requiredReviews = stringArray(sheet.requiredReviews, 'required reviews', {
    unique: true,
  })
  if (requiredReviews.length === 0) fail('missing required reviews')
  for (const criterion of sheet.criteria) {
    for (const review of criterion.evidenceRequired) {
      if (!requiredReviews.includes(review)) fail('unknown review requirement')
    }
  }
  if (!Array.isArray(sheet.spatialDefects) || sheet.spatialDefects.length === 0) {
    fail('invalid spatial defects')
  }
  const defectIds = []
  for (const defect of sheet.spatialDefects) {
    assertObject(defect, 'spatial defect')
    const id = safeText(defect.id, 'spatial defect id', { max: 80 })
    if (defectIds.includes(id)) fail('duplicate spatial defect')
    defectIds.push(id)
    safeText(defect.label, 'spatial defect label', { max: 120 })
    safeText(defect.description, 'spatial defect description', { max: 300 })
    if (!['low', 'medium', 'high'].includes(defect.severity)) {
      fail('invalid spatial defect severity')
    }
  }
  if (
    defectIds.length !== SPATIAL_DEFECT_KINDS.length ||
    SPATIAL_DEFECT_KINDS.some((id) => !defectIds.includes(id))
  ) {
    fail('spatial defect taxonomy mismatch')
  }
  const checks = assertObject(sheet.checks, 'scoring checks')
  const checkKeys = Object.keys(checks)
  if (
    checkKeys.length !== BRIEF_IDS.length ||
    BRIEF_IDS.some((id) => !checkKeys.includes(id))
  ) {
    fail('scoring checks mismatch')
  }
  for (const briefId of BRIEF_IDS) {
    const list = checks[briefId]
    if (!Array.isArray(list) || list.length === 0) fail('invalid brief checks')
    const checkIds = new Set()
    for (const check of list) {
      assertObject(check, 'brief check')
      const id = safeText(check.id, 'check id', { max: 80 })
      if (checkIds.has(id)) fail('duplicate brief check')
      checkIds.add(id)
      safeText(check.label, 'check label', { max: 120 })
      safeText(check.expected, 'check expected', { max: 200 })
    }
  }
  if (briefsDoc) validateBriefs(briefsDoc)
  return sheet
}

function normalizeModel(input) {
  const model = assertObject(input, 'model')
  const id = safeText(model.id, 'model id', { max: 120 })
  let version = null
  let versionStatus = 'unavailable'
  if (model.version !== undefined && model.version !== null) {
    version = safeText(model.version, 'model version', { max: 120 })
    versionStatus = 'recorded'
  }
  const normalized = { id, version, versionStatus }
  if (model.provider !== undefined && model.provider !== null) {
    normalized.provider = safeText(model.provider, 'model provider', { max: 80 })
  }
  if (model.role !== undefined && model.role !== null) {
    normalized.role = safeText(model.role, 'model role', { max: 80 })
  }
  return normalized
}

function normalizeHost(input) {
  const host = assertObject(input, 'host')
  const name = safeText(host.name, 'host name', { max: 80 })
  let version = null
  let versionStatus = 'unavailable'
  if (host.version !== undefined && host.version !== null) {
    version = safeText(host.version, 'host version', { max: 120 })
    versionStatus = 'recorded'
  }
  const normalized = { name, version, versionStatus }
  for (const field of ['runtime', 'runtimeVersion', 'platform', 'architecture', 'osVersion']) {
    if (host[field] !== undefined && host[field] !== null) {
      normalized[field] = safeText(host[field], `host ${field}`, { max: 120 })
    }
  }
  return normalized
}

function normalizeHelper(input) {
  const helper = assertObject(input, 'helper')
  const tools = stringArray(helper.tools, 'helper tools', { unique: true })
  if (tools.length === 0) fail('missing helper tools')
  const normalized = {
    serverName: safeText(helper.serverName, 'helper server name', { max: 80 }),
    serverVersion: safeText(helper.serverVersion, 'helper server version', { max: 80 }),
    protocolVersion: safeText(helper.protocolVersion, 'helper protocol version', { max: 80 }),
    profile: helper.profile,
    buildId: helper.buildId,
    catalogFingerprint: helper.catalogFingerprint,
    schemaFingerprint: helper.schemaFingerprint,
    identityStatus: helper.identityStatus,
    schemaStatus: helper.schemaStatus,
    verified: helper.verified,
    tools,
    commandCount: helper.commandCount,
  }
  if (!['release', 'debug'].includes(normalized.profile)) fail('invalid helper profile')
  if (
    typeof normalized.buildId !== 'string' ||
    !HEX16.test(normalized.buildId) ||
    typeof normalized.catalogFingerprint !== 'string' ||
    !HEX16.test(normalized.catalogFingerprint) ||
    typeof normalized.schemaFingerprint !== 'string' ||
    !HEX16.test(normalized.schemaFingerprint)
  ) {
    fail('invalid helper fingerprint')
  }
  if (!['match', 'drift', 'missing'].includes(normalized.identityStatus)) {
    fail('invalid helper identity status')
  }
  if (!['match', 'drift', 'missing'].includes(normalized.schemaStatus)) {
    fail('invalid helper schema status')
  }
  if (typeof normalized.verified !== 'boolean') fail('invalid helper verification')
  if (!Number.isSafeInteger(normalized.commandCount) || normalized.commandCount < 1) {
    fail('invalid helper command count')
  }
  if (helper.verifiedWith !== undefined && helper.verifiedWith !== null) {
    normalized.verifiedWith = safeText(helper.verifiedWith, 'helper verified with', {
      max: 160,
    })
  }
  if (helper.catalogProfile !== undefined && helper.catalogProfile !== null) {
    if (!['full', 'compact'].includes(helper.catalogProfile)) {
      fail('invalid helper catalog profile')
    }
    normalized.catalogProfile = helper.catalogProfile
  }
  if (helper.binarySha256 !== undefined && helper.binarySha256 !== null) {
    if (typeof helper.binarySha256 !== 'string' || !HEX64.test(helper.binarySha256)) {
      fail('invalid helper binary sha256')
    }
    normalized.binarySha256 = helper.binarySha256
  }
  if (helper.toolsListWireBytes !== undefined && helper.toolsListWireBytes !== null) {
    if (!Number.isSafeInteger(helper.toolsListWireBytes) || helper.toolsListWireBytes < 0) {
      fail('invalid helper tools list wire bytes')
    }
    normalized.toolsListWireBytes = helper.toolsListWireBytes
  }
  return normalized
}

function normalizeCapabilities(input, helper) {
  if (input === undefined || input === null) {
    return {
      profile: 'full',
      status: 'derived-from-helper',
      toolCount: helper.tools.length,
      tools: [...helper.tools],
      commandCount: helper.commandCount,
      schemaFingerprint: helper.schemaFingerprint,
    }
  }
  const capabilities = assertObject(input, 'capabilities')
  if (!['full', 'compact'].includes(capabilities.profile)) {
    fail('invalid capability profile')
  }
  const tools = stringArray(capabilities.tools ?? helper.tools, 'capability tools', {
    unique: true,
  })
  if (tools.length === 0) fail('missing capability tools')
  const commandCount = capabilities.commandCount ?? helper.commandCount
  if (!Number.isSafeInteger(commandCount) || commandCount < 1) {
    fail('invalid capability command count')
  }
  const schemaFingerprint = capabilities.schemaFingerprint ?? helper.schemaFingerprint
  if (typeof schemaFingerprint !== 'string' || !HEX16.test(schemaFingerprint)) {
    fail('invalid capability schema fingerprint')
  }
  if (capabilities.toolCount !== undefined && capabilities.toolCount !== tools.length) {
    fail('capability tool count mismatch')
  }
  return {
    profile: capabilities.profile,
    status: 'recorded',
    toolCount: tools.length,
    tools,
    commandCount,
    schemaFingerprint,
  }
}

function normalizeVision(input) {
  if (input === undefined || input === null) {
    return { available: null, status: 'unavailable', reason: 'not-recorded' }
  }
  if (typeof input === 'boolean') {
    return { available: input, status: 'recorded', reason: null }
  }
  const vision = assertObject(input, 'vision')
  let available = null
  let status = 'unavailable'
  if (typeof vision.available === 'boolean') {
    available = vision.available
    status = 'recorded'
  } else if (vision.available !== null && vision.available !== undefined) {
    fail('invalid vision availability')
  }
  let reason = null
  if (vision.reason !== undefined && vision.reason !== null) {
    reason = safeText(vision.reason, 'vision reason', { max: 160 })
  }
  if (available === null && reason === null) reason = 'not-recorded'
  return { available, status, reason }
}

function normalizeBudget(input) {
  if (input === undefined || input === null) {
    return {
      status: 'unavailable',
      maxCalls: null,
      maxWallMs: null,
      maxTokens: null,
      maxRequestBytes: null,
      note: null,
    }
  }
  const budget = assertObject(input, 'run budget')
  const normalized = {
    status: 'recorded',
    maxCalls: optionalCount(budget.maxCalls, 'budget maxCalls'),
    maxWallMs: optionalCount(budget.maxWallMs, 'budget maxWallMs'),
    maxTokens: optionalCount(budget.maxTokens, 'budget maxTokens'),
    maxRequestBytes: optionalCount(budget.maxRequestBytes, 'budget maxRequestBytes'),
    note: null,
  }
  if (budget.note !== undefined && budget.note !== null) {
    normalized.note = safeText(budget.note, 'budget note', { max: 240 })
  }
  if (
    normalized.maxCalls === null &&
    normalized.maxWallMs === null &&
    normalized.maxTokens === null &&
    normalized.maxRequestBytes === null
  ) {
    normalized.status = 'unavailable'
  }
  return normalized
}

function normalizeInitialState(input) {
  const unavailable = {
    status: 'unavailable',
    projectMode: null,
    projectName: null,
    revision: null,
    partCount: null,
    groupCount: null,
    clipCount: null,
  }
  if (input === undefined || input === null) return unavailable
  if (
    typeof input === 'object' &&
    !Array.isArray(input) &&
    input.status === 'unavailable'
  ) {
    return unavailable
  }
  const state = assertObject(input, 'initial state')
  const normalized = {
    status: 'recorded',
    projectMode: safeText(state.projectMode, 'initial project mode', { max: 80 }),
    projectName: null,
    revision: optionalCount(state.revision, 'initial revision'),
    partCount: optionalCount(state.partCount, 'initial part count'),
    groupCount: optionalCount(state.groupCount, 'initial group count'),
    clipCount: optionalCount(state.clipCount, 'initial clip count'),
  }
  if (state.projectName !== undefined && state.projectName !== null) {
    normalized.projectName = safeText(state.projectName, 'initial project name', {
      max: 120,
    })
  }
  return normalized
}

function normalizeTokens(input) {
  const unavailable = {
    status: 'unavailable',
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    reason: 'not-recorded',
  }
  if (input === undefined || input === null) return unavailable
  const tokens = assertObject(input, 'token usage')
  let reason = null
  if (tokens.reason !== undefined && tokens.reason !== null) {
    reason = safeText(tokens.reason, 'token reason', { max: 160 })
  }
  if (tokens.status === 'unavailable') {
    return { ...unavailable, reason: reason ?? 'unavailable' }
  }
  const read = (names, label) => {
    let value
    for (const name of names) {
      if (tokens[name] !== undefined && tokens[name] !== null) {
        if (value !== undefined) fail(`invalid token ${label}`)
        value = tokens[name]
      }
    }
    if (value === undefined) return null
    if (!Number.isSafeInteger(value) || value < 0) fail(`invalid token ${label}`)
    return value
  }
  const inputTokens = read(['inputTokens', 'input'], 'input')
  const outputTokens = read(['outputTokens', 'output'], 'output')
  const reasoningTokens = read(['reasoningTokens', 'reasoning'], 'reasoning')
  const totalTokens = read(['totalTokens', 'total'], 'total')
  if (
    inputTokens === null &&
    outputTokens === null &&
    reasoningTokens === null &&
    totalTokens === null
  ) {
    return { ...unavailable, reason: reason ?? 'all-token-counts-null' }
  }
  return {
    status: 'measured',
    inputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    reason,
  }
}

const DEFECT_KEYS = new Set(['kind', 'partIds', 'severity', 'source'])

export function summarizeSpatialDefects(input, sheet) {
  validateScoringSheet(sheet)
  const severityByKind = Object.fromEntries(
    sheet.spatialDefects.map((defect) => [defect.id, defect.severity]),
  )
  const unavailable = (reason) => ({
    status: 'unavailable',
    count: null,
    byKind: {},
    items: [],
    reason,
  })
  if (input === undefined || input === null) return unavailable('not-recorded')
  if (typeof input === 'object' && !Array.isArray(input) && input.status === 'unavailable') {
    const reason =
      input.reason === undefined || input.reason === null
        ? 'unavailable'
        : safeText(input.reason, 'defect reason', { max: 160 })
    return unavailable(reason)
  }
  if (!Array.isArray(input)) fail('invalid spatial defects')
  const items = input.map((defect) => {
    assertObject(defect, 'spatial defect')
    for (const key of Object.keys(defect)) {
      if (!DEFECT_KEYS.has(key)) fail('unknown spatial defect field')
    }
    const kind = safeText(defect.kind, 'spatial defect kind', { max: 80 })
    if (!SPATIAL_DEFECT_KINDS.includes(kind)) fail('unknown spatial defect kind')
    const partIds =
      defect.partIds === undefined || defect.partIds === null
        ? []
        : defect.partIds.map((partId) => {
            if (typeof partId !== 'string' || !PART_ID.test(partId)) {
              fail('invalid defect part id')
            }
            return partId
          })
    if (new Set(partIds).size !== partIds.length) fail('duplicate defect part id')
    const severity = defect.severity ?? severityByKind[kind]
    if (!['low', 'medium', 'high'].includes(severity)) {
      fail('invalid spatial defect severity')
    }
    const source = defect.source ?? 'measurement'
    if (!['measurement', 'inspection', 'review', 'fixture'].includes(source)) {
      fail('invalid spatial defect source')
    }
    return { kind, partIds, severity, source }
  })
  const byKind = {}
  for (const item of items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1
  const sortedByKind = {}
  for (const key of Object.keys(byKind).sort()) sortedByKind[key] = byKind[key]
  return {
    status: 'measured',
    count: items.length,
    byKind: sortedByKind,
    items,
    reason: null,
  }
}

export function scoreChecks(sheet, briefId, results) {
  validateScoringSheet(sheet)
  const definitions = sheet.checks[briefId]
  if (!definitions) fail('unknown brief checks')
  let provided = null
  if (results !== undefined && results !== null) {
    if (
      typeof results === 'object' &&
      !Array.isArray(results) &&
      results.status === 'unavailable'
    ) {
      provided = {}
    } else {
      provided = assertObject(results, 'check results')
      for (const [id, status] of Object.entries(provided)) {
        if (!definitions.some((check) => check.id === id)) fail('unknown check id')
        if (!CHECK_STATUSES.includes(status)) fail('invalid check status')
      }
    }
  }
  const checks = definitions.map((definition) => ({
    id: definition.id,
    label: definition.label,
    status: provided?.[definition.id] ?? 'not-measured',
  }))
  const counts = {
    pass: 0,
    partial: 0,
    fail: 0,
    unavailable: 0,
    notMeasured: 0,
  }
  for (const check of checks) {
    if (check.status === 'not-measured') counts.notMeasured += 1
    else counts[check.status] += 1
  }
  let status = 'unavailable'
  if (counts.notMeasured === 0) status = 'measured'
  else if (counts.notMeasured < checks.length) status = 'partial'
  return { status, counts, checks }
}

function sanitizeEvidenceRef(value, label) {
  if (value === undefined || value === null) return null
  const ref = assertObject(value, label)
  for (const key of Object.keys(ref)) {
    if (!['sha256', 'width', 'height'].includes(key)) {
      fail('unknown evidence field')
    }
  }
  if (typeof ref.sha256 !== 'string' || !HEX64.test(ref.sha256)) {
    fail('invalid evidence hash')
  }
  const normalized = { sha256: ref.sha256 }
  for (const field of ['width', 'height']) {
    if (ref[field] !== undefined && ref[field] !== null) {
      if (!Number.isSafeInteger(ref[field]) || ref[field] < 1 || ref[field] > 4096) {
        fail('invalid evidence dimensions')
      }
      normalized[field] = ref[field]
    }
  }
  return normalized
}

export function scoreVisualReview(sheet, review) {
  validateScoringSheet(sheet)
  const criterionIds = sheet.criteria.map((criterion) => criterion.id)
  const emptyEvidence = Object.fromEntries(
    sheet.requiredReviews.map((reviewId) => [reviewId, null]),
  )
  const unrecorded = (missingEvidence = []) => ({
    status: 'unrecorded',
    verdicts: Object.fromEntries(criterionIds.map((id) => [id, null])),
    evidence: { ...emptyEvidence },
    counts: { pass: 0, partial: 0, fail: 0 },
    score: null,
    unrecordedCriteria: [...criterionIds],
    missingEvidence,
  })
  if (review === undefined || review === null) return unrecorded([])
  const input = assertObject(review, 'visual review')
  if (input.status === 'unrecorded') return unrecorded([])
  if (
    input.status !== undefined &&
    !['scored', 'partial', 'unrecorded'].includes(input.status)
  ) {
    fail('invalid visual review status')
  }
  let verdictsIn = {}
  if (input.verdicts !== undefined && input.verdicts !== null) {
    verdictsIn = assertObject(input.verdicts, 'visual verdicts')
    for (const [id, verdict] of Object.entries(verdictsIn)) {
      if (!criterionIds.includes(id)) fail('unknown criterion id')
      if (verdict !== null && verdict !== undefined && !VERDICTS.includes(verdict)) {
        fail('invalid visual verdict')
      }
    }
  }
  let evidenceIn = {}
  if (input.evidence !== undefined && input.evidence !== null) {
    evidenceIn = assertObject(input.evidence, 'visual evidence')
    for (const [reviewId, ref] of Object.entries(evidenceIn)) {
      if (!sheet.requiredReviews.includes(reviewId)) fail('unknown evidence review')
      evidenceIn[reviewId] = sanitizeEvidenceRef(ref, 'evidence reference')
    }
  }
  const evidence = {}
  for (const reviewId of sheet.requiredReviews) {
    evidence[reviewId] = evidenceIn[reviewId] ?? null
  }
  const verdicts = {}
  const missingEvidence = []
  const unrecordedCriteria = []
  const counts = { pass: 0, partial: 0, fail: 0 }
  let scoreSum = 0
  let scored = 0
  for (const criterion of sheet.criteria) {
    const rawVerdict = verdictsIn[criterion.id]
    const missing = []
    for (const reviewId of criterion.evidenceRequired) {
      if (evidence[reviewId] === null) {
        missing.push({ criterionId: criterion.id, reviewId })
      }
    }
    if (rawVerdict === undefined || rawVerdict === null) {
      verdicts[criterion.id] = null
      unrecordedCriteria.push(criterion.id)
      for (const entry of missing) missingEvidence.push(entry)
      continue
    }
    if (missing.length > 0) {
      verdicts[criterion.id] = null
      unrecordedCriteria.push(criterion.id)
      for (const entry of missing) missingEvidence.push(entry)
      continue
    }
    verdicts[criterion.id] = rawVerdict
    counts[rawVerdict] += 1
    scoreSum += sheet.verdictScores[rawVerdict]
    scored += 1
  }
  let status = 'unrecorded'
  if (scored === sheet.criteria.length) status = 'scored'
  else if (scored > 0) status = 'partial'
  return {
    status,
    verdicts,
    evidence,
    counts,
    score: scored > 0 ? scoreSum / scored : null,
    unrecordedCriteria,
    missingEvidence,
  }
}

function helperIdentityOf(helper) {
  const identity = {
    buildId: helper.buildId,
    profile: helper.profile,
    catalogFingerprint: helper.catalogFingerprint,
    schemaFingerprint: helper.schemaFingerprint,
    verified: helper.verified,
  }
  if (helper.catalogProfile !== undefined) {
    identity.catalogProfile = helper.catalogProfile
  }
  if (helper.binarySha256 !== undefined) {
    identity.binarySha256 = helper.binarySha256
  }
  if (helper.toolsListWireBytes !== undefined) {
    identity.toolsListWireBytes = helper.toolsListWireBytes
  }
  return identity
}

function summarizeRunForBaseline(run) {
  return {
    briefId: run.briefId,
    calls: run.metrics.calls,
    invalidCalls: run.metrics.invalidCalls,
    retries: run.metrics.retries,
    completed: run.metrics.completion.completed,
    requestBytes: run.metrics.bytes.requestBytes,
    responseBytes: run.metrics.bytes.responseBytes,
    durationMs: run.metrics.time.durationMs,
    checkCounts: run.metrics.checks.counts,
    spatialDefectCount: run.metrics.spatialDefects.count,
    visualStatus: run.metrics.visualScoring.status,
    tokensStatus: run.metrics.tokens.status,
  }
}

export function summaryForBaseline(report) {
  assertObject(report, 'report')
  if (report.kind !== 'five-prompt-benchmark-report') fail('invalid report kind')
  const briefs = {}
  for (const run of report.runs) {
    briefs[run.briefId] = summarizeRunForBaseline(run)
  }
  return {
    calls: report.summary.calls,
    invalidCalls: report.summary.invalidCalls,
    retries: report.summary.retries,
    completedRuns: report.summary.completedRuns,
    totalRuns: report.summary.totalRuns,
    requestBytes: report.summary.bytes.requestBytes,
    responseBytes: report.summary.bytes.responseBytes,
    durationMs: report.summary.time.durationMs,
    spatialDefectCount: report.summary.spatialDefects.count,
    tokensStatus: report.summary.tokens.status,
    briefs,
  }
}

export function buildBenchmarkReport(input, { briefsDoc, scoringSheet } = {}) {
  assertObject(input, 'run document')
  const briefs = briefsDoc ?? loadBenchmarkFixtures().briefs
  const sheet = scoringSheet ?? loadBenchmarkFixtures().scoring
  validateBriefs(briefs)
  validateScoringSheet(sheet, briefs)
  if (input.schemaVersion !== 1) fail('unsupported run schema')
  const fixture = input.kind === 'five-prompt-fixture-run'
  const modelRun = input.kind === 'five-prompt-model-run'
  if (!fixture && !modelRun) fail('unsupported run kind')
  if (fixture && input.synthetic !== true) {
    fail('fixture run must be marked synthetic')
  }
  if (modelRun && input.synthetic === true) {
    fail('model run cannot be synthetic')
  }
  const environment = input.environment ?? {}
  assertObject(environment, 'environment')
  if (!Array.isArray(input.runs) || input.runs.length === 0) {
    fail('invalid runs')
  }
  const briefsById = Object.fromEntries(briefs.briefs.map((brief) => [brief.id, brief]))
  const seenBriefs = new Set()
  const helpers = []
  const runs = input.runs.map((rawRun) => {
    assertObject(rawRun, 'run')
    const brief = briefsById[rawRun.briefId]
    if (!brief) fail('unknown brief id')
    if (seenBriefs.has(rawRun.briefId)) fail('duplicate brief run')
    seenBriefs.add(rawRun.briefId)
    const promptSha256 = sha256Hex(brief.prompt)
    if (
      rawRun.promptSha256 !== undefined &&
      rawRun.promptSha256 !== null &&
      rawRun.promptSha256 !== promptSha256
    ) {
      fail('prompt hash mismatch')
    }
    const model = normalizeModel(rawRun.model)
    const host = normalizeHost(rawRun.host ?? environment.host)
    const helper = normalizeHelper(rawRun.helper ?? environment.helper)
    const capabilities = normalizeCapabilities(
      rawRun.capabilities ?? environment.capabilities,
      helper,
    )
    helpers.push(helperIdentityOf(helper))
    const vision = normalizeVision(rawRun.vision)
    const budget = normalizeBudget(rawRun.budget)
    const initialState = normalizeInitialState(rawRun.initialState)
    if (!Array.isArray(rawRun.events)) fail('invalid events')
    const eventReport = buildEventReport(rawRun.events)
    const summary = eventReport.summary
    const tokens = normalizeTokens(rawRun.tokens)
    const spatialDefects = summarizeSpatialDefects(rawRun.spatialDefects, sheet)
    const checks = scoreChecks(sheet, rawRun.briefId, rawRun.checkResults)
    const visualScoring = scoreVisualReview(sheet, rawRun.visualReview)
    const bytesAvailable =
      summary.requestBytes !== null && summary.responseBytes !== null
    return {
      briefId: brief.id,
      title: brief.title,
      promptSha256,
      runKind: fixture ? REPORT_KINDS.fixture : REPORT_KINDS.model,
      synthetic: fixture,
      model,
      host,
      capabilities,
      helper,
      vision,
      budget,
      initialState,
      events: eventReport.events,
      metrics: {
        calls: summary.calls,
        invalidCalls: summary.invalidCalls,
        failures: summary.failures,
        successes: summary.successes,
        retries: summary.retries,
        successfulRetries: summary.successfulRetries,
        retryFailures: summary.retryFailures,
        completion: {
          completed: summary.completed,
          deliveryMs: summary.deliveryMs,
        },
        bytes: {
          status: bytesAvailable ? 'measured' : 'unavailable',
          requestBytes: summary.requestBytes,
          responseBytes: summary.responseBytes,
        },
        time: {
          firstRenderMs: summary.firstRenderMs,
          deliveryMs: summary.deliveryMs,
          durationMs: summary.durationMs,
        },
        tokens,
        spatialDefects,
        checks,
        visualScoring,
      },
    }
  })
  const uniqueHelpers = new Map()
  for (const identity of helpers) {
    const key = JSON.stringify(identity)
    if (!uniqueHelpers.has(key)) uniqueHelpers.set(key, identity)
  }
  const completedRuns = runs.filter((run) => run.metrics.completion.completed).length
  const bytesComplete = runs.every(
    (run) => run.metrics.bytes.status === 'measured',
  )
  const durationComplete = runs.every(
    (run) => run.metrics.time.durationMs !== null,
  )
  const allTokensMeasured = runs.every(
    (run) => run.metrics.tokens.status === 'measured',
  )
  const tokensUnavailable = runs.filter(
    (run) => run.metrics.tokens.status !== 'measured',
  ).length
  const spatialAvailable = runs.every(
    (run) => run.metrics.spatialDefects.status === 'measured',
  )
  const aggregateTokens = allTokensMeasured
    ? {
        status: 'measured',
        inputTokens: runs.every((run) => run.metrics.tokens.inputTokens !== null)
          ? runs.reduce((sum, run) => sum + run.metrics.tokens.inputTokens, 0)
          : null,
        outputTokens: runs.every((run) => run.metrics.tokens.outputTokens !== null)
          ? runs.reduce((sum, run) => sum + run.metrics.tokens.outputTokens, 0)
          : null,
        reasoningTokens: runs.every(
          (run) => run.metrics.tokens.reasoningTokens !== null,
        )
          ? runs.reduce((sum, run) => sum + run.metrics.tokens.reasoningTokens, 0)
          : null,
        totalTokens: runs.every((run) => run.metrics.tokens.totalTokens !== null)
          ? runs.reduce((sum, run) => sum + run.metrics.tokens.totalTokens, 0)
          : null,
      }
    : {
        status: 'unavailable',
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        reason: `runs-unavailable=${tokensUnavailable}`,
      }
  const source =
    input.fixtureId !== undefined && input.fixtureId !== null
      ? safeText(input.fixtureId, 'fixture id', { max: 120 })
      : null
  return {
    schemaVersion: 1,
    kind: 'five-prompt-benchmark-report',
    reportKind: fixture ? REPORT_KINDS.fixture : REPORT_KINDS.model,
    synthetic: fixture,
    source,
    briefs: {
      id: briefs.id,
      source: 'five-prompt-briefs.json',
      count: briefs.briefs.length,
    },
    scoring: {
      id: sheet.id,
      source: 'five-prompt-scoring.json',
      verdicts: [...sheet.verdicts],
      criteria: sheet.criteria.map((criterion) => criterion.id),
      requiredReviews: [...sheet.requiredReviews],
      spatialDefectKinds: [...SPATIAL_DEFECT_KINDS],
    },
    helperIdentity: {
      consistent: uniqueHelpers.size === 1,
      identities: [...uniqueHelpers.values()],
    },
    runs,
    summary: {
      calls: runs.reduce((sum, run) => sum + run.metrics.calls, 0),
      invalidCalls: runs.reduce((sum, run) => sum + run.metrics.invalidCalls, 0),
      failures: runs.reduce((sum, run) => sum + run.metrics.failures, 0),
      retries: runs.reduce((sum, run) => sum + run.metrics.retries, 0),
      completedRuns,
      totalRuns: runs.length,
      allCompleted: completedRuns === runs.length,
      bytes: {
        status: bytesComplete ? 'measured' : 'unavailable',
        requestBytes: bytesComplete
          ? runs.reduce((sum, run) => sum + run.metrics.bytes.requestBytes, 0)
          : null,
        responseBytes: bytesComplete
          ? runs.reduce((sum, run) => sum + run.metrics.bytes.responseBytes, 0)
          : null,
      },
      time: {
        status: durationComplete ? 'measured' : 'unavailable',
        durationMs: durationComplete
          ? runs.reduce((sum, run) => sum + run.metrics.time.durationMs, 0)
          : null,
      },
      tokens: aggregateTokens,
      spatialDefects: {
        status: spatialAvailable ? 'measured' : 'unavailable',
        count: spatialAvailable
          ? runs.reduce((sum, run) => sum + run.metrics.spatialDefects.count, 0)
          : null,
        runsUnavailable: runs.filter(
          (run) => run.metrics.spatialDefects.status !== 'measured',
        ).length,
      },
      visualScoring: {
        scoredRuns: runs.filter(
          (run) => run.metrics.visualScoring.status === 'scored',
        ).length,
        unrecordedRuns: runs.filter(
          (run) => run.metrics.visualScoring.status === 'unrecorded',
        ).length,
        partialRuns: runs.filter(
          (run) => run.metrics.visualScoring.status === 'partial',
        ).length,
      },
    },
  }
}

function formatValue(value) {
  if (value === null || value === undefined) return 'unavailable'
  return String(value)
}

function formatTokens(tokens) {
  if (!tokens || tokens.status !== 'measured') return 'unavailable'
  return (
    `input=${formatValue(tokens.inputTokens)} output=${formatValue(tokens.outputTokens)} ` +
    `reasoning=${formatValue(tokens.reasoningTokens)} total=${formatValue(tokens.totalTokens)}`
  )
}

export function formatBenchmarkReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `briefs: ${report.briefs.count}`,
    `runs: ${report.summary.totalRuns}`,
    `completed-runs: ${report.summary.completedRuns}/${report.summary.totalRuns}`,
    `calls: ${report.summary.calls}`,
    `invalid-calls: ${report.summary.invalidCalls}`,
    `retries: ${report.summary.retries}`,
    `request-bytes: ${formatValue(report.summary.bytes.requestBytes)}`,
    `response-bytes: ${formatValue(report.summary.bytes.responseBytes)}`,
    `duration-ms: ${formatValue(report.summary.time.durationMs)}`,
    `tokens: ${formatTokens(report.summary.tokens)}`,
    `spatial-defects: ${formatValue(report.summary.spatialDefects.count)}`,
    `helper-consistent: ${report.helperIdentity.consistent}`,
  ]
  const identity = report.helperIdentity.identities[0]
  if (identity) {
    lines.push(
      `helper-build-id: ${identity.buildId}`,
      `helper-profile: ${identity.profile}`,
      `helper-catalog-fingerprint: ${identity.catalogFingerprint}`,
      `helper-schema-fingerprint: ${identity.schemaFingerprint}`,
      `helper-verified: ${identity.verified}`,
    )
  }
  for (const run of report.runs) {
    lines.push(
      `brief ${run.briefId}: calls=${run.metrics.calls} invalid-calls=${run.metrics.invalidCalls} ` +
        `retries=${run.metrics.retries} completed=${run.metrics.completion.completed} ` +
        `request-bytes=${formatValue(run.metrics.bytes.requestBytes)} ` +
        `response-bytes=${formatValue(run.metrics.bytes.responseBytes)} ` +
        `duration-ms=${formatValue(run.metrics.time.durationMs)} ` +
        `tokens=${run.metrics.tokens.status === 'measured' ? formatTokens(run.metrics.tokens) : 'unavailable'} ` +
        `spatial-defects=${formatValue(run.metrics.spatialDefects.count)} ` +
        `visual=${run.metrics.visualScoring.status}`,
    )
  }
  return lines.join('\n')
}

function collectMetricMismatches(expected, actual, prefix) {
  const mismatches = []
  const keys = Object.keys(expected)
  for (const key of keys) {
    const left = expected[key]
    const right = actual?.[key]
    const path = prefix ? `${prefix}.${key}` : key
    if (left !== null && typeof left === 'object' && !Array.isArray(left)) {
      mismatches.push(...collectMetricMismatches(left, right, path))
    } else if (left !== right) {
      mismatches.push(path)
    }
  }
  return mismatches
}

function baselineHelperMatches(report, baseline) {
  const expected = baseline.verifiedFullHelper
  const identity = report.helperIdentity?.identities ?? []
  if (identity.length !== 1 || report.helperIdentity.consistent !== true) {
    return ['helperIdentity.consistent']
  }
  const actual = identity[0]
  const fields = {
    buildId: expected.buildId,
    profile: expected.profile,
    catalogFingerprint: expected.catalogFingerprint,
    schemaFingerprint: expected.schemaFingerprint,
    verified: true,
  }
  return collectMetricMismatches(fields, actual, 'helperIdentity')
}

export function verifyBaselineDocument(baseline) {
  assertObject(baseline, 'baseline')
  if (baseline.schemaVersion !== 1) fail('unsupported baseline schema')
  if (baseline.baselineVersion !== 1) fail('unsupported baseline version')
  safeText(baseline.id, 'baseline id', { max: 120 })
  const helper = assertObject(baseline.verifiedFullHelper, 'verified helper')
  for (const field of ['buildId', 'catalogFingerprint', 'schemaFingerprint']) {
    if (typeof helper[field] !== 'string' || !HEX16.test(helper[field])) {
      fail('invalid baseline helper fingerprint')
    }
  }
  if (!['release', 'debug'].includes(helper.profile)) fail('invalid baseline profile')
  if (helper.verified !== true) fail('baseline helper must be verified')
  if (!['match'].includes(helper.identityStatus)) fail('baseline helper identity not match')
  if (!['match'].includes(helper.schemaStatus)) fail('baseline helper schema not match')
  if (!Array.isArray(helper.tools) || helper.tools.length === 0) fail('invalid baseline tools')
  const fixture = assertObject(baseline.fixtureBaseline, 'fixture baseline')
  if (fixture.synthetic !== true || fixture.kind !== REPORT_KINDS.fixture) {
    fail('fixture baseline must be deterministic and synthetic')
  }
  assertObject(fixture.summary, 'fixture summary')
  assertObject(fixture.briefs, 'fixture briefs')
  for (const briefId of BRIEF_IDS) {
    assertObject(fixture.briefs[briefId], 'fixture brief baseline')
  }
  const models = assertObject(baseline.modelBaselines, 'model baselines')
  for (const role of ['terra', 'stronger-comparison']) {
    const entry = assertObject(models[role], 'model baseline entry')
    if (!['available', 'unavailable'].includes(entry.status)) {
      fail('invalid model baseline status')
    }
    if (entry.status === 'unavailable') {
      const unavailable = assertObject(entry.unavailable, 'unavailable access')
      safeText(unavailable.reason, 'unavailable reason', { max: 240 })
      safeText(unavailable.code, 'unavailable code', { max: 80 })
    } else {
      assertObject(entry.summary, 'model baseline summary')
    }
  }
  return baseline
}

export function compareReportToBaseline(report, baseline) {
  assertObject(report, 'report')
  verifyBaselineDocument(baseline)
  if (report.kind !== 'five-prompt-benchmark-report') fail('invalid report kind')
  const helperMismatches = baselineHelperMatches(report, baseline)
  if (helperMismatches.length > 0) {
    return {
      status: 'helper-mismatch',
      matches: false,
      mismatches: helperMismatches,
      comparedAgainst: null,
      note: 'Helper identity differs from the verified baseline helper.',
    }
  }
  if (report.reportKind === REPORT_KINDS.fixture) {
    const actual = summaryForBaseline(report)
    const expected = baseline.fixtureBaseline
    const expectedMetrics = {
      calls: expected.summary.calls,
      invalidCalls: expected.summary.invalidCalls,
      retries: expected.summary.retries,
      completedRuns: expected.summary.completedRuns,
      totalRuns: expected.summary.totalRuns,
      requestBytes: expected.summary.requestBytes,
      responseBytes: expected.summary.responseBytes,
      durationMs: expected.summary.durationMs,
      spatialDefectCount: expected.summary.spatialDefectCount,
      tokensStatus: expected.summary.tokensStatus,
      briefs: expected.briefs,
    }
    const mismatches = collectMetricMismatches(expectedMetrics, actual, '')
    return {
      status: mismatches.length === 0 ? 'match' : 'fixture-drift',
      matches: mismatches.length === 0,
      mismatches,
      comparedAgainst: 'fixtureBaseline',
      note:
        mismatches.length === 0
          ? 'Deterministic fixture matches the versioned baseline; this is not a model comparison.'
          : 'Deterministic fixture differs from the versioned baseline.',
    }
  }
  const baselineModels = Object.values(baseline.modelBaselines)
  const run = report.runs[0]
  const modelKey = run.model.id
  const matching = baselineModels.find(
    (entry) =>
      entry.status === 'available' && entry.model?.id === modelKey,
  )
  if (!matching) {
    return {
      status: 'baseline-unavailable',
      matches: null,
      mismatches: [],
      comparedAgainst: null,
      note:
        'No captured actual model-run baseline exists for this model; record an available model run instead of inferring a comparison.',
    }
  }
  const actual = summaryForBaseline(report)
  const mismatches = collectMetricMismatches(matching.summary, actual, '')
  return {
    status: mismatches.length === 0 ? 'match' : 'model-drift',
    matches: mismatches.length === 0,
    mismatches,
    comparedAgainst: matching.role,
    note:
      mismatches.length === 0
        ? 'Model run matches the captured versioned baseline.'
        : 'Model run differs from the captured versioned baseline.',
  }
}

export function parseArgs(argv) {
  const options = {
    example: false,
    run: null,
    checkFixtures: false,
    out: null,
    baseline: null,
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
    if (arg === '--run' || arg === '--out' || arg === '--baseline') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--run') options.run = value
      if (arg === '--out') options.out = value
      if (arg === '--baseline') options.baseline = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/five-prompt-benchmark.mjs ' +
  '(--example | --run <run.json> | --check-fixtures) ' +
  '[--out <report.json>] [--baseline <baseline.json>]'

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
  const modes = [options.example, options.run !== null, options.checkFixtures].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error('choose exactly one of --example, --run or --check-fixtures')
  }
  const fixtures = loadBenchmarkFixtures()
  if (options.checkFixtures) {
    const baseline =
      options.baseline !== null
        ? await readJsonFile(options.baseline, 'could not read baseline file')
        : await readJsonFile(DEFAULT_BASELINE_PATH, 'could not read baseline file')
    verifyBaselineDocument(baseline)
    const sample =
      options.run !== null
        ? await readJsonFile(options.run, 'could not read run file')
        : await readJsonFile(DEFAULT_SAMPLE_REPORT_PATH, 'could not read sample report')
    const comparison = compareReportToBaseline(sample, baseline)
    io.stdout.write(
      [
        `briefs: ${fixtures.briefs.briefs.length}`,
        `scoring-criteria: ${fixtures.scoring.criteria.length}`,
        `baseline-version: ${baseline.baselineVersion}`,
        `baseline-helper-build-id: ${baseline.verifiedFullHelper.buildId}`,
        `fixture-baseline: ${comparison.status}`,
        `matches: ${comparison.matches}`,
      ].join('\n') + '\n',
    )
    if (comparison.matches !== true) return 1
    return 0
  }
  const runPath =
    options.run ?? DEFAULT_FIXTURE_RUN_PATH
  const input =
    options.run !== null
      ? await readJsonFile(runPath, 'could not read run file')
      : fixtures.fixtureRun
  const report = buildBenchmarkReport(input, {
    briefsDoc: fixtures.briefs,
    scoringSheet: fixtures.scoring,
  })
  if (options.baseline !== null) {
    const baseline = await readJsonFile(options.baseline, 'could not read baseline file')
    const comparison = compareReportToBaseline(report, baseline)
    const lines = [
      `${formatBenchmarkReport(report)}\n`,
      `baseline-status: ${comparison.status}`,
      `baseline-matches: ${comparison.matches}`,
      `baseline-note: ${comparison.note}`,
    ]
    io.stdout.write(`${lines.join('\n')}\n`)
  } else {
    io.stdout.write(`${formatBenchmarkReport(report)}\n`)
  }
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write report file')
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
      `error: ${error instanceof Error ? error.message : 'benchmark report failed'}`,
    )
    process.exitCode = 1
  }
}
