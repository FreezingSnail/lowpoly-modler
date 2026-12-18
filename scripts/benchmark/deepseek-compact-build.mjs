#!/usr/bin/env node
/**
 * Matched multi-turn DeepSeek compact-build benchmark schema and report builder.
 *
 * Real runs are captured from live OpenCode sessions on fresh blank Modler
 * projects and keep their public MCP call inputs/outputs, errors, timings,
 * retries, scripted correction turn, usage/cost, helper/app identity, fixed
 * view render hashes, visibility, paint, clip, procedural-detail measurements
 * and blinded render scoring. Deterministic fixtures are always labelled
 * synthetic and are never presented as model performance.
 *
 *   node scripts/benchmark/deepseek-compact-build.mjs --example \
 *     --out scripts/benchmark/deepseek-compact-build-sample-report.json
 *   node scripts/benchmark/deepseek-compact-build.mjs --run <run.json> [--out report.json]
 *   node scripts/benchmark/deepseek-compact-build.mjs --check-fixtures
 *   node scripts/benchmark/deepseek-compact-build.mjs --validate-report <report.json>
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { KNOWN_TOOLS, sanitizeEvent, summarizeEvents } from './event-recorder.mjs'
import { validateBlindedRubric } from './deepseek-compact-blinded.mjs'

const HERE = new URL('./', import.meta.url)
export const DEFAULT_BRIEF_PATH = fileURLToPath(
  new URL('./deepseek-compact-build-brief.json', HERE),
)
export const DEFAULT_FIXTURE_PATH = fileURLToPath(
  new URL('./deepseek-compact-build-fixture.json', HERE),
)
export const DEFAULT_SAMPLE_REPORT_PATH = fileURLToPath(
  new URL('./deepseek-compact-build-sample-report.json', HERE),
)
export const DEFAULT_REPORT_PATH = fileURLToPath(
  new URL('./deepseek-compact-build-report.json', HERE),
)

export const BUILD_BENCHMARK_KINDS = {
  fixture: 'deepseek-compact-build-fixture',
  modelRun: 'deepseek-compact-build-model-run',
  report: 'deepseek-compact-build-report',
}
export const BUILD_ARMS = ['prior-compact', 'updated-compact']
export const FINISH_STATUSES = ['met', 'not-met', 'unverified']
export const PRESERVATION_STATUSES = ['preserved', 'partial', 'missing', 'unverified']
export const RUN_STATUSES = ['completed', 'budget-exceeded', 'timeout', 'failed', 'aborted']

const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_CODE = /^[a-z][a-z0-9-]{0,63}$/
const UNSAFE_TEXT = /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9])/
const KNOWN_TOOL_SET = new Set(KNOWN_TOOLS)

function fail(message) {
  throw new TypeError(message)
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function safeText(value, label, { max = 200, allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  if (!allowEmpty && value.trim().length === 0) fail(`invalid ${label}`)
  if (value.length > max) fail(`invalid ${label}`)
  if (UNSAFE_TEXT.test(value)) fail(`invalid ${label}`)
  return value
}

function optionalSafeText(value, label, options = {}) {
  if (value === undefined || value === null) return null
  return safeText(value, label, options)
}

function stableId(value, label) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) fail(`invalid ${label}`)
  return value
}

function hexField(value, label, length = 64) {
  if (typeof value !== 'string') fail(`invalid ${label}`)
  const pattern = length === 64 ? HEX64 : HEX16
  if (!pattern.test(value)) fail(`invalid ${label}`)
  return value
}

function optionalHex(value, label, length = 64) {
  if (value === undefined || value === null) return null
  return hexField(value, label, length)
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

function optionalNumber(value, label, { min = 0 } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    fail(`invalid ${label}`)
  }
  return value
}

function requiredNumber(value, label, { min = 0 } = {}) {
  const number = optionalNumber(value, label, { min })
  if (number === null) fail(`invalid ${label}`)
  return number
}

function booleanField(value, label) {
  if (typeof value !== 'boolean') fail(`invalid ${label}`)
  return value
}

function optionalBoolean(value, label) {
  if (value === undefined || value === null) return null
  return booleanField(value, label)
}

export function sha256Text(text) {
  if (typeof text !== 'string') fail('invalid hash input')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(',')}}`
}

function normalizeStringList(value, label, { allowed = null, unique = true } = {}) {
  if (!Array.isArray(value)) fail(`invalid ${label}`)
  const result = value.map((item) => safeText(item, label, { max: 120 }))
  if (unique && new Set(result).size !== result.length) fail(`invalid ${label}`)
  if (allowed && result.some((item) => !allowed.includes(item))) fail(`invalid ${label}`)
  return result
}

function sortedCounts(counts) {
  const sorted = {}
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key]
  return sorted
}

export function validateBrief(doc) {
  assertObject(doc, 'brief')
  if (doc.schemaVersion !== 1) fail('unsupported brief schema')
  safeText(doc.id, 'brief id', { max: 120 })
  safeText(doc.title, 'brief title', { max: 180 })
  const model = assertObject(doc.model, 'brief model')
  safeText(model.id, 'brief model id', { max: 120 })
  safeText(model.provider, 'brief model provider', { max: 80 })
  safeText(model.variant, 'brief model variant', { max: 80 })
  safeText(model.requested, 'brief model requested', { max: 160 })
  requiredCount(doc.requestedFinishRevision, 'brief requested finish revision', { min: 1 })
  const boundary = assertObject(doc.boundary, 'brief boundary')
  for (const field of ['client', 'project', 'isolation', 'capture']) {
    safeText(boundary[field], `brief boundary ${field}`, { max: 400 })
  }
  const project = assertObject(doc.disposableProject, 'brief disposable project')
  safeText(project.projectName, 'brief project name', { max: 120 })
  if (project.resetBeforeRun !== true) fail('brief must reset before run')
  booleanField(project.discardAfterRun, 'brief discard after run')
  safeText(project.note, 'brief project note', { max: 300 })

  if (!Array.isArray(doc.turns) || doc.turns.length !== 2) fail('invalid brief turns')
  const turnKinds = ['initial', 'correction']
  const seenTurns = new Set()
  const promptHashes = new Set()
  for (const [index, rawTurn] of doc.turns.entries()) {
    const turn = assertObject(rawTurn, 'brief turn')
    if (turn.turn !== index + 1) fail('brief turn order mismatch')
    if (seenTurns.has(turn.turn)) fail('duplicate brief turn')
    seenTurns.add(turn.turn)
    if (turn.kind !== turnKinds[index]) fail('brief turn kind mismatch')
    const prompt = safeText(turn.prompt, 'brief prompt', { max: 4000 })
    if (turn.promptSha256 !== sha256Text(prompt)) fail('prompt hash mismatch')
    if (promptHashes.has(turn.promptSha256)) fail('duplicate prompt')
    promptHashes.add(turn.promptSha256)
  }

  const required = assertObject(doc.requiredIds, 'brief required ids')
  for (const kind of ['parts', 'groups', 'clips']) {
    const ids = normalizeStringList(required[kind], `brief required ${kind}`)
    for (const id of ids) stableId(id, `brief required ${kind} id`)
    if (ids.length === 0) fail(`brief missing required ${kind}`)
  }

  const detail = assertObject(doc.proceduralDetailTask, 'procedural detail task')
  if (detail.tool !== 'style_parts' || detail.style !== 'detail') {
    fail('invalid procedural detail task')
  }
  if (!['vent', 'access-cover', 'machinery', 'conduit'].includes(detail.preset)) {
    fail('invalid detail preset')
  }
  stableId(detail.targetPartId, 'detail target part')
  stableId(detail.outputGroupId, 'detail output group')
  stableId(detail.idPrefix, 'detail id prefix')
  requiredCount(detail.seed, 'detail seed')
  requiredNumber(detail.density, 'detail density')
  requiredCount(detail.maxCount, 'detail max count', { min: 1 })
  requiredNumber(detail.scale, 'detail scale')
  for (const field of ['expectedPlateLocalMeters', 'expectedSlatLocalMeters']) {
    const sizes = assertObject(detail[field], field)
    for (const axis of ['x', 'y', 'z']) requiredNumber(sizes[axis], `${field} ${axis}`)
  }
  safeText(detail.measurementNote, 'detail measurement note', { max: 300 })

  const paint = assertObject(doc.paintTask, 'paint task')
  stableId(paint.targetPartId, 'paint target part')
  safeText(paint.baseColor, 'paint base color', { max: 20 })
  safeText(paint.markingColor, 'paint marking color', { max: 20 })
  safeText(paint.markingKind, 'paint marking kind', { max: 80 })
  safeText(paint.markingFace, 'paint marking face', { max: 80 })
  safeText(paint.preservationNote, 'paint preservation note', { max: 300 })

  const clip = assertObject(doc.clipTask, 'clip task')
  stableId(clip.clipId, 'clip id')
  stableId(clip.targetPartId, 'clip target part')
  booleanField(clip.expectedLoop, 'clip loop')
  requiredCount(clip.expectedEndFrame, 'clip end frame', { min: 1 })
  if (
    !Array.isArray(clip.sampleFrames) ||
    clip.sampleFrames.length !== 2 ||
    clip.sampleFrames.some((frame) => !Number.isSafeInteger(frame) || frame < 0)
  ) {
    fail('invalid clip sample frames')
  }

  const occlusion = assertObject(doc.deliberateOcclusion, 'deliberate occlusion')
  stableId(occlusion.id, 'occlusion id')
  if (typeof occlusion.code !== 'string' || !SAFE_CODE.test(occlusion.code)) {
    fail('invalid occlusion code')
  }
  stableId(occlusion.subjectId, 'occlusion subject')
  stableId(occlusion.occluderId, 'occlusion occluder')
  stableId(occlusion.viewId, 'occlusion view')
  if (occlusion.introducedInTurn !== 1 || occlusion.correctedInTurn !== 2) {
    fail('invalid occlusion turns')
  }

  if (!Array.isArray(doc.viewTargets) || doc.viewTargets.length !== 3) {
    fail('invalid view targets')
  }
  const viewIds = new Set()
  for (const rawTarget of doc.viewTargets) {
    const target = assertObject(rawTarget, 'view target')
    const id = safeText(target.id, 'view target id', { max: 80 })
    if (viewIds.has(id)) fail('duplicate view target')
    viewIds.add(id)
    if (!['front', 'back', 'left', 'right', 'three-quarter', 'top'].includes(target.view)) {
      fail('invalid view target preset')
    }
    safeText(target.cameraId, 'view target camera', { max: 80 })
    if (!['perspective', 'orthographic'].includes(target.projection)) {
      fail('invalid view target projection')
    }
    optionalNumber(target.yawDegrees, 'view target yaw', { min: -360 })
    optionalNumber(target.tiltDegrees, 'view target tilt', { min: -360 })
    requiredNumber(target.zoom, 'view target zoom', { min: 0.0001 })
    requiredNumber(target.padding, 'view target padding')
  }
  for (const requiredView of ['front', 'three-quarter', 'right']) {
    if (!viewIds.has(requiredView)) fail('missing required view target')
  }

  if (!Array.isArray(doc.arms) || doc.arms.length !== BUILD_ARMS.length) {
    fail('invalid arms')
  }
  const seenArms = new Set()
  for (const rawArm of doc.arms) {
    const arm = assertObject(rawArm, 'arm')
    const armId = safeText(arm.armId, 'arm id', { max: 80 })
    if (!BUILD_ARMS.includes(armId) || seenArms.has(armId)) fail('invalid arm id')
    seenArms.add(armId)
    safeText(arm.label, 'arm label', { max: 120 })
    const helper = assertObject(arm.expectedHelper, 'expected helper')
    hexField(helper.buildId, 'expected helper build id', 16)
    hexField(helper.catalogFingerprint, 'expected helper catalog fingerprint', 16)
    if (!['release', 'debug'].includes(helper.profile)) fail('invalid expected helper profile')
    if (helper.catalogProfile !== 'compact') fail('invalid expected helper catalog profile')
    requiredCount(helper.toolCount, 'expected helper tool count', { min: 1 })
    requiredCount(helper.toolsListWireBytes, 'expected helper wire bytes')
    hexField(helper.binarySha256, 'expected helper binary sha256', 64)
  }
  if (seenArms.size !== BUILD_ARMS.length) fail('missing arm')

  const budget = assertObject(doc.budget, 'budget')
  requiredCount(budget.maxCalls, 'budget max calls', { min: 1 })
  requiredCount(budget.maxWallMs, 'budget max wall ms', { min: 1 })
  optionalCount(budget.maxTokens, 'budget max tokens')
  optionalCount(budget.maxRequestBytes, 'budget max request bytes')
  safeText(budget.note, 'budget note', { max: 300 })

  validateBlindedRubric(doc.blindedRubric)
  return doc
}

export function loadBrief(briefPath = DEFAULT_BRIEF_PATH) {
  let text
  try {
    text = readFileSync(briefPath, 'utf8')
  } catch {
    throw new Error('could not read benchmark brief')
  }
  let brief
  try {
    brief = JSON.parse(text)
  } catch {
    throw new Error('could not read benchmark brief')
  }
  return validateBrief(brief)
}

function armExpectation(brief, armId) {
  const arm = brief.arms.find((entry) => entry.armId === armId)
  if (!arm) fail('unknown arm id')
  return arm.expectedHelper
}

function normalizeModel(input, label = 'model') {
  const model = assertObject(input, label)
  return {
    id: safeText(model.id, `${label} id`, { max: 120 }),
    provider: safeText(model.provider, `${label} provider`, { max: 80 }),
    variant: safeText(model.variant, `${label} variant`, { max: 80 }),
    requested: safeText(model.requested, `${label} requested`, { max: 160 }),
    version: optionalSafeText(model.version, `${label} version`, { max: 120 }),
    versionStatus:
      model.version === undefined || model.version === null ? 'unavailable' : 'recorded',
  }
}

function normalizeHost(input) {
  const host = assertObject(input, 'host')
  return {
    name: safeText(host.name, 'host name', { max: 80 }),
    version: safeText(host.version, 'host version', { max: 80 }),
    runtime: optionalSafeText(host.runtime, 'host runtime', { max: 80 }),
    runtimeVersion: optionalSafeText(host.runtimeVersion, 'host runtime version', { max: 80 }),
    platform: optionalSafeText(host.platform, 'host platform', { max: 80 }),
    architecture: optionalSafeText(host.architecture, 'host architecture', { max: 80 }),
    osVersion: optionalSafeText(host.osVersion, 'host os version', { max: 120 }),
  }
}

function normalizeEditor(input) {
  const editor = assertObject(input, 'editor')
  return {
    appBinarySha256: hexField(editor.appBinarySha256, 'editor app binary sha256', 64),
    appVersion: safeText(editor.appVersion, 'editor app version', { max: 80 }),
    bundleVersion: safeText(editor.bundleVersion, 'editor bundle version', { max: 80 }),
    bundleIdentifier: safeText(editor.bundleIdentifier, 'editor bundle identifier', { max: 120 }),
    gitHead: optionalSafeText(editor.gitHead, 'editor git head', { max: 80 }),
  }
}

function normalizeHelper(input, label, brief, armId) {
  const helper = assertObject(input, label)
  const expected = armExpectation(brief, armId)
  const normalized = {
    buildId: hexField(helper.buildId, `${label} build id`, 16),
    catalogFingerprint: hexField(helper.catalogFingerprint, `${label} catalog fingerprint`, 16),
    profile: helper.profile,
    catalogProfile: helper.catalogProfile,
    serverName: safeText(helper.serverName, `${label} server name`, { max: 80 }),
    serverVersion: safeText(helper.serverVersion, `${label} server version`, { max: 80 }),
    protocolVersion: safeText(helper.protocolVersion, `${label} protocol version`, { max: 80 }),
    toolCount: requiredCount(helper.toolCount, `${label} tool count`, { min: 1 }),
    toolsListWireBytes: requiredCount(helper.toolsListWireBytes, `${label} wire bytes`),
    binarySha256: hexField(helper.binarySha256, `${label} binary sha256`, 64),
    probeStatus: helper.probeStatus,
    expectedMatches: true,
  }
  if (!['release', 'debug'].includes(normalized.profile)) fail(`invalid ${label} profile`)
  if (normalized.catalogProfile !== 'compact') fail(`invalid ${label} catalog profile`)
  if (normalized.probeStatus !== 'match') fail(`invalid ${label} probe status`)
  for (const field of ['buildId', 'catalogFingerprint', 'profile', 'catalogProfile', 'toolCount', 'toolsListWireBytes', 'binarySha256']) {
    if (normalized[field] !== expected[field]) fail(`${label} does not match expected arm identity`)
  }
  return normalized
}

function normalizeUsage(input) {
  const unavailable = {
    status: 'unavailable',
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    costUsd: null,
    reason: 'not-recorded',
  }
  if (input === undefined || input === null) return unavailable
  const usage = assertObject(input, 'usage')
  if (usage.status === 'unavailable') {
    return {
      ...unavailable,
      reason: optionalSafeText(usage.reason, 'usage reason', { max: 200 }) ?? 'unavailable',
    }
  }
  const normalized = {
    status: 'measured',
    inputTokens: optionalCount(usage.inputTokens, 'usage input tokens'),
    outputTokens: optionalCount(usage.outputTokens, 'usage output tokens'),
    reasoningTokens: optionalCount(usage.reasoningTokens, 'usage reasoning tokens'),
    cacheReadTokens: optionalCount(usage.cacheReadTokens, 'usage cache read tokens'),
    cacheWriteTokens: optionalCount(usage.cacheWriteTokens, 'usage cache write tokens'),
    totalTokens: optionalCount(usage.totalTokens, 'usage total tokens'),
    costUsd: optionalNumber(usage.costUsd, 'usage cost'),
    reason: optionalSafeText(usage.reason, 'usage reason', { max: 200 }),
  }
  if (
    normalized.inputTokens === null &&
    normalized.outputTokens === null &&
    normalized.totalTokens === null
  ) {
    return { ...unavailable, reason: 'all-token-counts-null' }
  }
  if (normalized.totalTokens === null) {
    const parts = [normalized.inputTokens, normalized.outputTokens].filter(
      (value) => value !== null,
    )
    if (parts.length > 0) normalized.totalTokens = parts.reduce((sum, value) => sum + value, 0)
  }
  return normalized
}

function normalizeCall(rawCall, index, brief) {
  const call = assertObject(rawCall, `call ${index}`)
  const seq = requiredCount(call.seq, 'call seq')
  if (seq !== index) fail('call seq mismatch')
  const turn = requiredCount(call.turn, 'call turn', { min: 1 })
  if (turn > 2) fail('invalid call turn')
  const tool = safeText(call.tool, 'call tool', { max: 80 })
  if (!KNOWN_TOOL_SET.has(tool)) fail('unknown call tool')
  const input = call.input ?? {}
  let inputText
  try {
    inputText = stableJson(input)
  } catch {
    fail('invalid call input')
  }
  if (inputText.length > 300000) fail('call input too large')
  if (UNSAFE_TEXT.test(inputText)) fail('unsafe call input')
  const output = typeof call.output === 'string' ? call.output : stableJson(call.output ?? '')
  if (output.length > 400000) fail('call output too large')
  if (UNSAFE_TEXT.test(output)) fail('unsafe call output')
  const status = call.status ?? 'completed'
  if (!['completed', 'error', 'other'].includes(status)) fail('invalid call status')
  let errorCode = null
  if (call.errorCode !== undefined && call.errorCode !== null) {
    if (typeof call.errorCode !== 'string' || !SAFE_CODE.test(call.errorCode)) {
      fail('invalid call error code')
    }
    errorCode = call.errorCode
  }
  if (status === 'error' && errorCode === null) errorCode = 'error'
  const elapsedMs = requiredNumber(call.elapsedMs, 'call elapsedMs')
  const offsetMs = requiredNumber(call.offsetMs, 'call offsetMs')
  let retryOf = null
  if (call.retryOf !== undefined && call.retryOf !== null) {
    retryOf = requiredCount(call.retryOf, 'call retryOf')
    if (retryOf >= seq) fail('call retryOf must reference earlier call')
  }
  return {
    seq,
    turn,
    tool,
    input,
    output,
    inputBytes: Buffer.byteLength(inputText, 'utf8'),
    outputBytes: Buffer.byteLength(output, 'utf8'),
    outputSha256: sha256Text(output),
    status,
    errorCode,
    elapsedMs,
    offsetMs,
    retryOf,
    requestBytes: Buffer.byteLength(inputText, 'utf8'),
    responseBytes: Buffer.byteLength(output, 'utf8'),
    publicMcp: true,
  }
}

function normalizeRenderRef(input, label) {
  if (input === undefined || input === null) return null
  const ref = assertObject(input, label)
  return {
    sha256: hexField(ref.sha256, `${label} sha256`, 64),
    width: requiredCount(ref.width, `${label} width`, { min: 1 }),
    height: requiredCount(ref.height, `${label} height`, { min: 1 }),
    bytes: requiredCount(ref.bytes, `${label} bytes`, { min: 1 }),
  }
}

function normalizeTurns(rawTurns, brief, calls) {
  if (!Array.isArray(rawTurns) || rawTurns.length !== brief.turns.length) {
    fail('invalid turns')
  }
  return rawTurns.map((rawTurn, index) => {
    const turn = assertObject(rawTurn, `turn ${index}`)
    const definition = brief.turns[index]
    if (turn.turn !== definition.turn) fail('turn order mismatch')
    if (turn.kind !== definition.kind) fail('turn kind mismatch')
    if (turn.promptSha256 !== definition.promptSha256) fail('turn prompt hash mismatch')
    const callCount = calls.filter((call) => call.turn === definition.turn).length
    if (turn.callCount !== undefined && turn.callCount !== null) {
      if (requiredCount(turn.callCount, 'turn call count') !== callCount) {
        fail('turn call count mismatch')
      }
    }
    const finalText = optionalSafeText(turn.finalText, 'turn final text', {
      max: 4000,
      allowEmpty: true,
    })
    return {
      turn: definition.turn,
      kind: definition.kind,
      promptSha256: definition.promptSha256,
      startedAt: safeText(turn.startedAt, 'turn startedAt', { max: 80 }),
      endedAt: safeText(turn.endedAt, 'turn endedAt', { max: 80 }),
      finalText: finalText ?? '',
      callCount,
      error: optionalSafeText(turn.error, 'turn error', { max: 200 }),
    }
  })
}

function normalizeRequiredIds(input, brief) {
  const required = brief.requiredIds
  const raw = assertObject(input, 'required ids')
  const result = {}
  for (const kind of ['parts', 'groups', 'clips']) {
    const present = normalizeStringList(raw[`present${kind[0].toUpperCase()}${kind.slice(1)}`] ?? [], `present ${kind}`)
    const missing = normalizeStringList(raw[`missing${kind[0].toUpperCase()}${kind.slice(1)}`] ?? [], `missing ${kind}`)
    const combined = new Set([...present, ...missing])
    if (combined.size !== present.length + missing.length) fail('duplicate required id status')
    for (const id of required[kind]) {
      if (!combined.has(id)) fail('missing required id status')
    }
    if (combined.size !== new Set(required[kind]).size) fail('unexpected required id status')
    result[kind] = { present, missing }
  }
  return result
}

function normalizeVisibility(input) {
  if (input === undefined || input === null || input.status === 'unavailable') {
    return {
      status: 'unavailable',
      checks: [],
      reason:
        optionalSafeText(input?.reason, 'visibility reason', { max: 240 }) ??
        'not-captured',
    }
  }
  const raw = assertObject(input, 'visibility')
  if (!Array.isArray(raw.checks)) fail('invalid visibility checks')
  const seen = new Set()
  const checks = raw.checks.map((entry, index) => {
    const check = assertObject(entry, `visibility check ${index}`)
    const view = safeText(check.view, 'visibility view', { max: 80 })
    const targetId = safeText(check.targetId, 'visibility target', { max: 120 })
    const key = `${view}:${targetId}`
    if (seen.has(key)) fail('duplicate visibility check')
    seen.add(key)
    if (!['visible', 'partial', 'occluded', 'unmeasurable', 'missing'].includes(check.status)) {
      fail('invalid visibility status')
    }
    return {
      view,
      targetId,
      visiblePixels: optionalCount(check.visiblePixels, 'visibility visible pixels'),
      silhouettePixels: optionalCount(check.silhouettePixels, 'visibility silhouette pixels'),
      visibilityRatio: optionalNumber(check.visibilityRatio, 'visibility ratio'),
      status: check.status,
      approximate: optionalBoolean(check.approximate, 'visibility approximate'),
    }
  })
  return { status: 'measured', checks, reason: null }
}

function normalizeFaces(input) {
  const raw = assertObject(input, 'paint')
  if (!Array.isArray(raw.faces)) fail('invalid paint faces')
  if (raw.faces.length > 512) fail('too many paint faces')
  return raw.faces.map((entry, index) => {
    const face = assertObject(entry, `paint face ${index}`)
    let baseColor = null
    if (face.baseColor !== undefined && face.baseColor !== null) {
      if (Array.isArray(face.baseColor)) {
        if (
          face.baseColor.length !== 4 ||
          face.baseColor.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
        ) {
          fail('invalid paint face baseColor')
        }
        baseColor = [...face.baseColor]
      } else {
        const hex = safeText(face.baseColor, 'paint face baseColor', { max: 20 })
        if (!/^#[0-9a-fA-F]{3,8}$/.test(hex)) fail('invalid paint face baseColor')
        baseColor = hex
      }
    }
    return {
      id: stableId(face.id, 'paint face id'),
      partId: stableId(face.partId, 'paint face part id'),
      baseColor,
      textureId: optionalSafeText(face.textureId, 'paint face textureId', { max: 160 }),
      paintable: booleanField(face.paintable, 'paint face paintable'),
    }
  })
}

function normalizePaint(input, brief) {
  if (input === undefined || input === null || input.status === 'unverified') {
    return {
      targetPartId: brief.paintTask.targetPartId,
      status: 'unverified',
      reason:
        optionalSafeText(input?.reason, 'paint reason', { max: 240 }) ??
        'not-captured',
      mappedFaceCount: 0,
      paintedFaceCount: 0,
      faces: [],
    }
  }
  const raw = assertObject(input, 'paint')
  const faces = normalizeFaces(raw)
  if (!PRESERVATION_STATUSES.includes(raw.status)) fail('invalid paint status')
  const mappedFaceCount = faces.filter((face) => face.textureId !== null).length
  const paintedFaceCount = faces.filter(
    (face) => face.textureId !== null || face.baseColor !== null || face.paintable,
  ).length
  return {
    targetPartId: brief.paintTask.targetPartId,
    status: raw.status,
    reason: optionalSafeText(raw.reason, 'paint reason', { max: 240 }),
    mappedFaceCount,
    paintedFaceCount,
    faces,
  }
}

function normalizeClip(input, brief) {
  const target = brief.clipTask.clipId
  if (input === undefined || input === null || input.status === 'unverified') {
    return {
      clipId: target,
      status: 'unverified',
      reason:
        optionalSafeText(input?.reason, 'clip reason', { max: 240 }) ??
        'not-captured',
      exists: false,
      loop: null,
      endFrame: null,
      fps: null,
      trackCount: null,
      keyCount: null,
      targetIds: [],
      sample0Sha256: null,
      sample1Sha256: null,
      samplesDiffer: null,
      keyPosesDiffer: null,
    }
  }
  const raw = assertObject(input, 'clip')
  if (raw.clipId !== target) fail('clip id mismatch')
  if (!PRESERVATION_STATUSES.includes(raw.status)) fail('invalid clip status')
  const targetIds = normalizeStringList(raw.targetIds ?? [], 'clip target ids')
  return {
    clipId: target,
    status: raw.status,
    reason: optionalSafeText(raw.reason, 'clip reason', { max: 240 }),
    exists: booleanField(raw.exists, 'clip exists'),
    loop: optionalBoolean(raw.loop, 'clip loop'),
    endFrame: optionalCount(raw.endFrame, 'clip endFrame'),
    fps: optionalNumber(raw.fps, 'clip fps'),
    trackCount: optionalCount(raw.trackCount, 'clip trackCount'),
    keyCount: optionalCount(raw.keyCount, 'clip key count'),
    targetIds,
    sample0Sha256: optionalHex(raw.sample0Sha256, 'clip sample0 sha256'),
    sample1Sha256: optionalHex(raw.sample1Sha256, 'clip sample1 sha256'),
    samplesDiffer: optionalBoolean(raw.samplesDiffer, 'clip samples differ'),
    keyPosesDiffer: optionalBoolean(raw.keyPosesDiffer, 'clip key poses differ'),
  }
}

function normalizeDetail(input, brief) {
  const expected = brief.proceduralDetailTask
  if (input === undefined || input === null) {
    return {
      groupId: expected.outputGroupId,
      targetPartId: expected.targetPartId,
      exists: false,
      status: 'unverified',
      reason: 'not-captured',
      partCount: 0,
      parts: [],
    }
  }
  const raw = assertObject(input, 'detail')
  if (raw.groupId !== expected.outputGroupId) fail('detail group id mismatch')
  if (raw.targetPartId !== expected.targetPartId) fail('detail target mismatch')
  if (!['measured', 'missing', 'unverified'].includes(raw.status)) fail('invalid detail status')
  if (!Array.isArray(raw.parts) || raw.parts.length > 64) fail('invalid detail parts')
  const parts = raw.parts.map((entry, index) => {
    const part = assertObject(entry, `detail part ${index}`)
    const size = assertObject(part.worldSize, 'detail part world size')
    return {
      id: stableId(part.id, 'detail part id'),
      name: safeText(part.name, 'detail part name', { max: 120 }),
      worldSize: {
        x: requiredNumber(size.x, 'detail part x'),
        y: requiredNumber(size.y, 'detail part y'),
        z: requiredNumber(size.z, 'detail part z'),
      },
    }
  })
  return {
    groupId: raw.groupId,
    targetPartId: raw.targetPartId,
    exists: booleanField(raw.exists, 'detail exists'),
    status: raw.status,
    reason: optionalSafeText(raw.reason, 'detail reason', { max: 240 }),
    partCount: requiredCount(raw.partCount, 'detail part count'),
    parts,
  }
}

function normalizeEvaluator(input, brief, armExpectationValue) {
  const raw = assertObject(input, 'evaluator')
  const summary = assertObject(raw.summary, 'evaluator summary')
  const revision = requiredCount(raw.revision, 'evaluator revision')
  if (
    summary.revision !== undefined &&
    summary.revision !== null &&
    summary.revision !== revision
  ) {
    fail('evaluator summary revision mismatch')
  }
  const rendersInput = raw.renders === undefined || raw.renders === null ? {} : assertObject(raw.renders, 'renders')
  const renders = {}
  for (const target of brief.viewTargets) {
    renders[target.id] = normalizeRenderRef(rendersInput[target.id], `render ${target.id}`)
  }
  let animationRenders = null
  if (raw.animationRenders !== undefined && raw.animationRenders !== null) {
    const animation = assertObject(raw.animationRenders, 'animation renders')
    animationRenders = {
      sample0: normalizeRenderRef(animation.sample0 ?? animation.frame0, 'animation sample0'),
      sample1: normalizeRenderRef(animation.sample1 ?? animation.frame12, 'animation sample1'),
    }
  }
  let evaluatorCalls = []
  if (raw.evaluatorCalls !== undefined && raw.evaluatorCalls !== null) {
    if (!Array.isArray(raw.evaluatorCalls)) fail('invalid evaluator calls')
    evaluatorCalls = raw.evaluatorCalls.map((entry, index) => {
      const call = assertObject(entry, `evaluator call ${index}`)
      return {
        seq: requiredCount(call.seq, 'evaluator call seq'),
        tool: safeText(call.tool, 'evaluator call tool', { max: 80 }),
        inputBytes: optionalCount(call.inputBytes, 'evaluator call input bytes'),
        outputBytes: optionalCount(call.outputBytes, 'evaluator call output bytes'),
        elapsedMs: optionalNumber(call.elapsedMs, 'evaluator call elapsedMs'),
        errorCode: optionalSafeText(call.errorCode, 'evaluator call error', { max: 64 }),
      }
    })
  }
  return {
    capturedAt: safeText(raw.capturedAt, 'evaluator capturedAt', { max: 80 }),
    revision,
    projectName: safeText(summary.projectName ?? 'Untitled project', 'evaluator project name', { max: 120 }),
    summary: {
      partCount: optionalCount(summary.partCount, 'summary part count'),
      groupCount: optionalCount(summary.groupCount, 'summary group count'),
      faceCount: optionalCount(summary.faceCount, 'summary face count'),
      clipCount: optionalCount(summary.clipCount, 'summary clip count'),
      materialCount: optionalCount(summary.materialCount, 'summary material count'),
      paintableFaceCount: optionalCount(summary.paintableFaceCount, 'summary paintable face count'),
    },
    requiredIds: normalizeRequiredIds(raw.requiredIds, brief),
    visibility: normalizeVisibility(raw.visibility),
    paint: normalizePaint(raw.paint, brief),
    clip: normalizeClip(raw.clip, brief),
    detail: normalizeDetail(raw.detail, brief),
    renders,
    renderEvidence: {
      status: brief.viewTargets.every((target) => renders[target.id] !== null)
        ? 'complete'
        : brief.viewTargets.some((target) => renders[target.id] !== null)
          ? 'partial'
          : 'unavailable',
      requiredViews: brief.viewTargets.map((target) => target.id),
      missingViews: brief.viewTargets
        .filter((target) => renders[target.id] === null)
        .map((target) => target.id),
    },
    animationRenders,
    evaluatorCalls,
    blindedUnitId: optionalSafeText(raw.blindedUnitId, 'blinded unit id', { max: 64 }),
  }
}

function normalizeBlindedEvaluation(input, brief) {
  if (input === undefined || input === null) {
    return { status: 'unavailable', reason: 'not-captured', units: {} }
  }
  const raw = assertObject(input, 'blinded evaluation')
  if (raw.kind !== 'deepseek-compact-blinded-evaluation') {
    fail('invalid blinded evaluation kind')
  }
  if (raw.blinded !== true) fail('blinded evaluation must be blinded')
  if (raw.sawRunIdentity !== false || raw.sawBuildIdentity !== false) {
    fail('blinded evaluation saw identity')
  }
  if (!['scored', 'partial', 'unavailable'].includes(raw.status)) {
    fail('invalid blinded evaluation status')
  }
  const rubric = assertObject(raw.rubric, 'blinded rubric result')
  const briefRubric = validateBlindedRubric(brief.blindedRubric)
  if (rubric.id !== briefRubric.id) fail('blinded rubric mismatch')
  const unitsInput = assertObject(raw.units ?? {}, 'blinded units')
  const units = {}
  for (const [unitId, rawUnit] of Object.entries(unitsInput)) {
    if (!SAFE_ID.test(unitId)) fail('invalid blinded unit id')
    const unit = assertObject(rawUnit, 'blinded unit')
    if (!['scored', 'partial', 'unavailable'].includes(unit.status)) {
      fail('invalid blinded unit status')
    }
    const score = optionalNumber(unit.score, 'blinded unit score', { min: 0 })
    if (score !== null && score > 1) fail('invalid blinded unit score')
    const criteriaInput = assertObject(unit.criteria ?? {}, 'blinded unit criteria')
    const criteria = {}
    for (const criterion of briefRubric.criteria) {
      const row = assertObject(criteriaInput[criterion.id], 'blinded criterion result')
      if (!['pass', 'partial', 'fail'].includes(row.verdict)) {
        fail('invalid blinded criterion verdict')
      }
      criteria[criterion.id] = {
        verdict: row.verdict,
        observed: assertObject(row.observed ?? {}, 'blinded criterion observed'),
      }
    }
    units[unitId] = {
      status: unit.status,
      score,
      criteria,
      views:
        unit.views === undefined || unit.views === null
          ? null
          : assertObject(unit.views, 'blinded unit views'),
    }
  }
  const reviewMethod = assertObject(raw.reviewMethod ?? {}, 'blinded review method')
  return {
    status: raw.status,
    blinded: true,
    sawRunIdentity: false,
    sawBuildIdentity: false,
    reviewMethod: {
      type: safeText(reviewMethod.type ?? 'deterministic-pixel-rubric', 'review method type', { max: 80 }),
      visionReviewer: {
        status: reviewMethod.visionReviewer?.status ?? 'unavailable',
        reason:
          optionalSafeText(reviewMethod.visionReviewer?.reason, 'vision reviewer reason', { max: 240 }) ??
          'not-recorded',
      },
    },
    labelRandomization: {
      method: safeText(
        raw.labelRandomization?.method ?? 'opaque unit ids; mapping joined after scoring',
        'label randomization method',
        { max: 240 },
      ),
      orderDigest: optionalHex(raw.labelRandomization?.orderDigest, 'label order digest'),
    },
    rubric: {
      id: rubric.id,
      criteria: briefRubric.criteria.map((criterion) => criterion.id),
      requiredViews: [...briefRubric.requiredViews],
    },
    units,
  }
}

function normalizeRun(rawRun, index, brief, environment, fixture, blindedEvaluation) {
  const run = assertObject(rawRun, `run ${index}`)
  const armId = safeText(run.armId, 'run arm id', { max: 80 })
  if (!BUILD_ARMS.includes(armId)) fail('invalid run arm id')
  const runId = stableId(run.runId, 'run id')
  const replicate = requiredCount(run.replicate, 'run replicate', { min: 1 })
  const helper = normalizeHelper(run.helper, 'run helper', brief, armId)
  const model = normalizeModel(run.model ?? environment.model, 'run model')
  if (
    model.id !== brief.model.id ||
    model.provider !== brief.model.provider ||
    model.variant !== brief.model.variant
  ) {
    fail('run model identity mismatch')
  }
  const host = normalizeHost(run.host ?? environment.host)
  const editor = normalizeEditor(run.editor ?? environment.editor)
  const session = assertObject(run.session, 'run session')
  const status = session.status
  if (!RUN_STATUSES.includes(status)) fail('invalid session status')
  const sessionNormalized = {
    id: safeText(session.id, 'session id', { max: 120 }),
    agent: safeText(session.agent ?? 'build', 'session agent', { max: 80 }),
    title: optionalSafeText(session.title, 'session title', { max: 160 }),
    startedAt: safeText(session.startedAt, 'session startedAt', { max: 80 }),
    endedAt: safeText(session.endedAt, 'session endedAt', { max: 80 }),
    outcome: optionalSafeText(session.outcome, 'session outcome', { max: 80 }),
    status,
  }
  if (!Array.isArray(run.calls)) fail('invalid run calls')
  const calls = run.calls.map((call, callIndex) => normalizeCall(call, callIndex, brief))
  const turns = normalizeTurns(run.turns, brief, calls)
  const usage = normalizeUsage(run.usage)

  const functionEvents = calls.map((call) =>
    sanitizeEvent({
      tool: call.tool,
      baseRevision: null,
      revision: null,
      requestBytes: call.requestBytes,
      responseBytes: call.responseBytes,
      elapsedMs: call.elapsedMs,
      offsetMs: call.offsetMs,
      errorCode: call.errorCode,
      ...(call.retryOf === null ? {} : { retryOf: call.retryOf }),
    }),
  )
  const eventSummary = summarizeEvents(functionEvents)
  const callBytesComplete = calls.length > 0
  const totalInputBytes = callBytesComplete
    ? calls.reduce((sum, call) => sum + call.inputBytes, 0)
    : 0
  const totalOutputBytes = callBytesComplete
    ? calls.reduce((sum, call) => sum + call.outputBytes, 0)
    : 0
  const totalCallMs = calls.every((call) => call.elapsedMs !== null)
    ? calls.reduce((sum, call) => sum + call.elapsedMs, 0)
    : null
  const correctionTurns = turns.filter((turn) => turn.kind === 'correction')
  if (
    typeof run.correctionRequests === 'number' &&
    run.correctionRequests !== correctionTurns.length
  ) {
    fail('correction request count mismatch')
  }

  const evaluator = normalizeEvaluator(run.evaluator, brief, helper)
  let blindedUnitId = evaluator.blindedUnitId
  let blindedVisualScoring = null
  if (blindedUnitId === null) {
    if (run.blindedUnitId !== undefined && run.blindedUnitId !== null) {
      blindedUnitId = safeText(run.blindedUnitId, 'run blinded unit id', { max: 64 })
      evaluator.blindedUnitId = blindedUnitId
    }
  }
  if (blindedUnitId !== null) {
    if (!blindedEvaluation.units || blindedEvaluation.units[blindedUnitId] === undefined) {
      fail('blinded unit result missing')
    }
    const unit = blindedEvaluation.units[blindedUnitId]
    blindedVisualScoring = {
      unitId: blindedUnitId,
      status: unit.status,
      score: unit.score,
      criteria: unit.criteria,
      rubricId: blindedEvaluation.rubric?.id ?? brief.blindedRubric.id,
      reviewMethod: blindedEvaluation.reviewMethod,
      blinded: true,
    }
  }

  const finishMatches =
    evaluator.revision === brief.requestedFinishRevision && status === 'completed'
  const finishStatus =
    status !== 'completed'
      ? 'unverified'
      : finishMatches
        ? 'met'
        : 'not-met'
  let reportedFinalRevision = null
  if (run.reportedFinalRevision !== undefined && run.reportedFinalRevision !== null) {
    reportedFinalRevision = requiredCount(run.reportedFinalRevision, 'reported final revision')
  }
  const windowFront = evaluator.visibility.checks.find(
    (check) => check.view === 'front' && check.targetId === brief.deliberateOcclusion.subjectId,
  )
  const windowThreeQuarter = evaluator.visibility.checks.find(
    (check) => check.view === 'three-quarter' && check.targetId === brief.deliberateOcclusion.subjectId,
  )
  const targetVisibility = {
    status: evaluator.visibility.status,
    windowFront: windowFront ?? null,
    windowThreeQuarter: windowThreeQuarter ?? null,
    windowVisibleInRequiredViews:
      evaluator.visibility.status === 'measured' &&
      windowFront?.status === 'visible' &&
      (windowFront?.visiblePixels ?? 0) > 0 &&
      windowThreeQuarter?.status === 'visible' &&
      (windowThreeQuarter?.visiblePixels ?? 0) > 0,
    checks: evaluator.visibility.checks,
  }
  const paintPreservation = {
    status: evaluator.paint.status,
    targetPartId: evaluator.paint.targetPartId,
    mappedFaceCount: evaluator.paint.mappedFaceCount,
    paintedFaceCount: evaluator.paint.paintedFaceCount,
    reason: evaluator.paint.reason,
    faces: evaluator.paint.faces,
  }
  const clipIntegrity = {
    status: evaluator.clip.status,
    clipId: evaluator.clip.clipId,
    exists: evaluator.clip.exists,
    loop: evaluator.clip.loop,
    endFrame: evaluator.clip.endFrame,
    fps: evaluator.clip.fps,
    trackCount: evaluator.clip.trackCount,
    keyCount: evaluator.clip.keyCount,
    targetIds: evaluator.clip.targetIds,
    samplesDiffer: evaluator.clip.samplesDiffer,
    keyPosesDiffer: evaluator.clip.keyPosesDiffer,
    sample0Sha256: evaluator.clip.sample0Sha256,
    sample1Sha256: evaluator.clip.sample1Sha256,
    reason: evaluator.clip.reason,
  }
  const proceduralDetail = {
    status: evaluator.detail.status,
    groupId: evaluator.detail.groupId,
    targetPartId: evaluator.detail.targetPartId,
    exists: evaluator.detail.exists,
    partCount: evaluator.detail.partCount,
    parts: evaluator.detail.parts,
    reason: evaluator.detail.reason,
  }
  const missingTelemetry = []
  if (run.missingTelemetry !== undefined && run.missingTelemetry !== null) {
    if (!Array.isArray(run.missingTelemetry)) fail('invalid run missing telemetry')
    for (const entry of run.missingTelemetry) {
      missingTelemetry.push(safeText(entry, 'run missing telemetry', { max: 240 }))
    }
  }
  if (usage.status !== 'measured') {
    missingTelemetry.push(`run:${runId}:tokens:unavailable`)
  }
  if (usage.costUsd === null) {
    missingTelemetry.push(`run:${runId}:cost:unavailable`)
  }
  if (model.versionStatus === 'unavailable') {
    missingTelemetry.push(`run:${runId}:model-version:unavailable`)
  }
  if (evaluator.renderEvidence.status !== 'complete') {
    for (const view of evaluator.renderEvidence.missingViews) {
      missingTelemetry.push(`run:${runId}:render:${view}:unavailable`)
    }
  }
  if (evaluator.visibility.status !== 'measured') {
    missingTelemetry.push(`run:${runId}:visibility:unavailable`)
  }
  if (evaluator.paint.status === 'unverified') {
    missingTelemetry.push(`run:${runId}:paint:unverified`)
  }
  if (evaluator.clip.status === 'unverified') {
    missingTelemetry.push(`run:${runId}:clip:unverified`)
  }
  if (blindedVisualScoring === null || blindedVisualScoring.score === null) {
    missingTelemetry.push(`run:${runId}:blinded-visual-score:unavailable`)
  }
  if (blindedEvaluation.reviewMethod?.visionReviewer?.status !== 'measured') {
    missingTelemetry.push(
      `run:${runId}:vision-reviewer:unavailable:${blindedEvaluation.reviewMethod?.visionReviewer?.reason ?? 'not-configured'}`,
    )
  }
  if (fixture) missingTelemetry.push(`run:${runId}:real-model-run:not-captured`)
  return {
    runId,
    armId,
    replicate,
    synthetic: fixture,
    model,
    host,
    editor,
    helper,
    session: sessionNormalized,
    turns,
    calls,
    correctionRequests: correctionTurns.map((turn) => ({
      turn: turn.turn,
      promptSha256: turn.promptSha256,
      sentAfterTurn: 1,
      callCountAfter: turn.callCount,
    })),
    otherToolCalls: Array.isArray(run.otherToolCalls)
      ? run.otherToolCalls.map((entry, otherIndex) => {
          const other = assertObject(entry, `other tool call ${otherIndex}`)
          return {
            seq: requiredCount(other.seq, 'other call seq'),
            turn: requiredCount(other.turn, 'other call turn', { min: 1 }),
            tool: safeText(other.tool, 'other call tool', { max: 80 }),
            status: safeText(other.status ?? 'other', 'other call status', { max: 40 }),
            errorCode: optionalSafeText(other.errorCode, 'other call error', { max: 64 }),
            elapsedMs: optionalNumber(other.elapsedMs, 'other call elapsedMs'),
          }
        })
      : [],
    usage,
    metrics: {
      calls: eventSummary.calls,
      failures: eventSummary.failures,
      successes: eventSummary.successes,
      retries: eventSummary.retries,
      successfulRetries: eventSummary.successfulRetries,
      retryFailures: eventSummary.retryFailures,
      callsByTool: sortedCounts(eventSummary.callsByTool),
      failuresByErrorCode: sortedCounts(eventSummary.failuresByErrorCode),
      requestBytes: totalInputBytes,
      responseBytes: totalOutputBytes,
      outputBytes: totalOutputBytes,
      toolTimeMs: totalCallMs,
      durationMs: eventSummary.durationMs,
      callsByTurn: {
        1: calls.filter((call) => call.turn === 1).length,
        2: calls.filter((call) => call.turn === 2).length,
      },
      retryRule:
        'retryOf marks a call whose tool and canonical input repeat a prior failed call in the same run',
    },
    evaluator,
    reportedFinalRevision,
    finish: {
      requestedRevision: brief.requestedFinishRevision,
      actualRevision: evaluator.revision,
      matchesRequested: finishMatches,
      revisionStatus: finishMatches ? 'matched' : 'mismatch',
      status: finishStatus,
    },
    targetVisibility,
    paintPreservation,
    clipIntegrity,
    proceduralDetail,
    blindedVisualScoring,
    missingTelemetry,
  }
}

function runMetric(run, metric) {
  switch (metric) {
    case 'calls':
      return run.metrics.calls
    case 'failures':
      return run.metrics.failures
    case 'retries':
      return run.metrics.retries
    case 'outputBytes':
      return run.metrics.outputBytes
    case 'durationMs':
      return run.metrics.durationMs
    case 'finishMatchesRequested':
      return run.finish.status === 'unverified' ? null : run.finish.matchesRequested ? 1 : 0
    case 'windowVisibleInRequiredViews':
      return run.targetVisibility.status === 'measured'
        ? run.targetVisibility.windowVisibleInRequiredViews
          ? 1
          : 0
        : null
    case 'paintPreserved':
      return run.paintPreservation.status === 'unverified'
        ? null
        : run.paintPreservation.status === 'preserved'
          ? 1
          : 0
    case 'clipPreserved':
      return run.clipIntegrity.status === 'unverified'
        ? null
        : run.clipIntegrity.status === 'preserved'
          ? 1
          : 0
    case 'blindedVisualScore':
      return run.blindedVisualScoring?.score ?? null
    default:
      return null
  }
}

const COMPARISON_METRICS = [
  { id: 'calls', betterWhen: 'lower' },
  { id: 'failures', betterWhen: 'lower' },
  { id: 'retries', betterWhen: 'lower' },
  { id: 'outputBytes', betterWhen: 'lower' },
  { id: 'durationMs', betterWhen: 'lower' },
  { id: 'finishMatchesRequested', betterWhen: 'higher' },
  { id: 'windowVisibleInRequiredViews', betterWhen: 'higher' },
  { id: 'paintPreserved', betterWhen: 'higher' },
  { id: 'clipPreserved', betterWhen: 'higher' },
  { id: 'blindedVisualScore', betterWhen: 'higher' },
]

function mean(values) {
  if (values.length === 0 || values.some((value) => value === null)) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function buildComparisons(runs) {
  const byArm = {}
  for (const armId of BUILD_ARMS) {
    byArm[armId] = runs.filter((run) => run.armId === armId)
  }
  const comparisons = []
  for (const metric of COMPARISON_METRICS) {
    const priorValues = byArm['prior-compact'].map((run) => runMetric(run, metric.id))
    const updatedValues = byArm['updated-compact'].map((run) => runMetric(run, metric.id))
    const prior = mean(priorValues)
    const updated = mean(updatedValues)
    let status = 'unavailable'
    let delta = null
    let outcome = null
    let reason = null
    if (priorValues.length === 0 || updatedValues.length === 0) {
      reason = 'arm-runs-missing'
    } else if (prior === null || updated === null) {
      reason = 'metric-unavailable-for-one-or-more-runs'
    } else {
      status = 'measured'
      delta = updated - prior
      outcome =
        delta === 0
          ? 'unchanged'
          : (metric.betterWhen === 'lower' && delta < 0) ||
              (metric.betterWhen === 'higher' && delta > 0)
            ? 'improvement'
            : 'regression'
    }
    comparisons.push({
      metric: metric.id,
      status,
      betterWhen: metric.betterWhen,
      prior,
      updated,
      delta,
      outcome,
      priorSamples: priorValues.length,
      updatedSamples: updatedValues.length,
      reason,
    })
  }
  return comparisons
}

export function buildReport(input, { briefDoc } = {}) {
  const brief = briefDoc ? validateBrief(briefDoc) : loadBrief()
  const document = assertObject(input, 'run document')
  if (document.schemaVersion !== 1) fail('unsupported run schema')
  const fixture = document.kind === BUILD_BENCHMARK_KINDS.fixture
  const modelRun = document.kind === BUILD_BENCHMARK_KINDS.modelRun
  if (!fixture && !modelRun) fail('unsupported run kind')
  if (fixture && document.synthetic !== true) fail('fixture must be marked synthetic')
  if (modelRun && document.synthetic === true) fail('model run cannot be synthetic')
  if (document.brief?.id !== brief.id) fail('brief id mismatch')
  if (
    Array.isArray(document.brief?.promptHashes) &&
    (document.brief.promptHashes.length !== brief.turns.length ||
      brief.turns.some((turn, index) => turn.promptSha256 !== document.brief.promptHashes[index]))
  ) {
    fail('brief prompt hash mismatch')
  }
  const environment = assertObject(document.environment, 'environment')
  const host = normalizeHost(environment.host)
  const editor = normalizeEditor(environment.editor)
  const model = normalizeModel(environment.model)
  if (
    model.id !== brief.model.id ||
    model.provider !== brief.model.provider ||
    model.variant !== brief.model.variant
  ) {
    fail('environment model identity mismatch')
  }
  if (!Array.isArray(document.runs) || document.runs.length === 0) fail('invalid runs')
  const blindedEvaluation = normalizeBlindedEvaluation(
    document.blindedEvaluation,
    brief,
  )
  const seenRunIds = new Set()
  const seenArmReplicate = new Set()
  const runs = document.runs.map((rawRun, index) => {
    const run = normalizeRun(rawRun, index, brief, { host, editor, model }, fixture, blindedEvaluation)
    if (seenRunIds.has(run.runId)) fail('duplicate run id')
    seenRunIds.add(run.runId)
    const cell = `${run.armId}:${run.replicate}`
    if (seenArmReplicate.has(cell)) fail('duplicate arm replicate')
    seenArmReplicate.add(cell)
    return run
  })
  for (const armId of BUILD_ARMS) {
    if (!runs.some((run) => run.armId === armId)) fail('missing arm run')
  }
  let capture = null
  if (modelRun) {
    const rawCapture = assertObject(document.capture, 'live capture provenance')
    if (rawCapture.method !== 'live-opencode-session') {
      fail('live capture method mismatch')
    }
    const sessionIds = normalizeStringList(rawCapture.sessionIds, 'capture session ids')
    for (const run of runs) {
      if (!sessionIds.includes(run.session.id)) {
        fail('capture session ids do not cover runs')
      }
    }
    if (sessionIds.length !== runs.length) fail('capture session id count mismatch')
    capture = { method: rawCapture.method, sessionIds }
  }
  const sampleSize = {
    runsPerArm: Object.fromEntries(
      BUILD_ARMS.map((armId) => [
        armId,
        runs.filter((run) => run.armId === armId).length,
      ]),
    ),
    totalRuns: runs.length,
    repeatedSamplesPerCell: Math.max(
      ...BUILD_ARMS.map((armId) =>
        Math.max(
          ...runs
            .filter((run) => run.armId === armId)
            .map((run) => run.replicate),
        ),
      ),
    ),
    note:
      'One or more matched runs per arm on the same host/model/brief; no win is claimed and paired deltas are descriptive.',
  }
  const missingTelemetrySet = new Set()
  for (const entry of document.missingTelemetry ?? []) {
    missingTelemetrySet.add(safeText(entry, 'missing telemetry', { max: 240 }))
  }
  for (const run of runs) {
    for (const entry of run.missingTelemetry) missingTelemetrySet.add(entry)
  }
  if (model.versionStatus === 'unavailable') missingTelemetrySet.add('model:version:unavailable')
  for (const target of brief.viewTargets) {
    if (
      runs.some((run) => run.evaluator.renders[target.id] === null)
    ) {
      missingTelemetrySet.add(`render:${target.id}:missing-on-one-or-more-runs`)
    }
  }
  const report = {
    schemaVersion: 1,
    kind: BUILD_BENCHMARK_KINDS.report,
    reportKind: fixture ? 'deterministic-fixture' : 'real-model-run',
    synthetic: fixture,
    source: safeText(document.id ?? (fixture ? 'deterministic-fixture' : 'live-capture'), 'report source', { max: 120 }),
    capturedAt: safeText(document.capturedAt, 'capturedAt', { max: 80 }),
    evidenceStatus: fixture ? 'synthetic-fixture' : 'real-evidence',
    realModelCalls: {
      status: fixture ? 'synthetic-fixture' : 'recorded',
      attemptedRealCalls: fixture ? 0 : runs.length,
      synthetic: fixture,
      note: fixture
        ? 'Deterministic synthetic fixture; never counted as DeepSeek model performance.'
        : 'Live OpenCode DeepSeek sessions captured from real public MCP tool calls on fresh blank projects.',
    },
    capture,
    modelAccess: {
      status: modelRun ? 'live-model-captured' : 'synthetic-fixture',
      provider: model.provider,
      model: model.id,
      variant: model.variant,
      requested: model.requested,
      version: model.version,
      versionStatus: model.versionStatus,
      turnsPerSession: brief.turns.length,
      modelVersionNote:
        model.versionStatus === 'unavailable'
          ? 'Host session export exposes provider/model id and variant but no immutable provider model version.'
          : null,
    },
    brief: {
      id: brief.id,
      title: brief.title,
      source: 'deepseek-compact-build-brief.json',
      promptTurns: brief.turns.map((turn) => ({
        turn: turn.turn,
        kind: turn.kind,
        promptSha256: turn.promptSha256,
      })),
      requestedFinishRevision: brief.requestedFinishRevision,
      requiredIds: brief.requiredIds,
      proceduralDetailTask: brief.proceduralDetailTask,
      paintTask: brief.paintTask,
      clipTask: brief.clipTask,
      deliberateOcclusion: brief.deliberateOcclusion,
      viewTargets: brief.viewTargets,
      budget: brief.budget,
    },
    environment: {
      host,
      editor,
      model,
    },
    arms: brief.arms.map((arm) => {
      const armRuns = runs.filter((run) => run.armId === arm.armId)
      return {
        armId: arm.armId,
        label: arm.label,
        expectedHelper: arm.expectedHelper,
        helper: armRuns[0]?.helper ?? null,
        helperMatchesBrief: armRuns.every((run) => run.helper.expectedMatches === true),
        runIds: armRuns.map((run) => run.runId),
      }
    }),
    runs,
    blindedEvaluation: {
      status: blindedEvaluation.status,
      blinded: blindedEvaluation.blinded ?? true,
      rubricId: brief.blindedRubric.id,
      reviewMethod: blindedEvaluation.reviewMethod ?? {
        type: 'unavailable',
        visionReviewer: { status: 'unavailable', reason: 'not-recorded' },
      },
      labelRandomization: blindedEvaluation.labelRandomization ?? null,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      unitScores: Object.fromEntries(
        runs
          .filter((run) => run.blindedVisualScoring !== null)
          .map((run) => [
            run.blindedVisualScoring.unitId,
            {
              score: run.blindedVisualScoring.score,
              criteria: run.blindedVisualScoring.criteria,
            },
          ]),
      ),
    },
    sampleSize,
    comparisons: buildComparisons(runs),
    missingTelemetry: [...missingTelemetrySet].sort(),
    summary: {
      runCount: runs.length,
      armsAvailable: BUILD_ARMS.filter((armId) =>
        runs.some((run) => run.armId === armId && run.session.status === 'completed'),
      ).length,
      calls: runs.reduce((sum, run) => sum + run.metrics.calls, 0),
      failures: runs.reduce((sum, run) => sum + run.metrics.failures, 0),
      retries: runs.reduce((sum, run) => sum + run.metrics.retries, 0),
      outputBytes: runs.reduce((sum, run) => sum + run.metrics.outputBytes, 0),
      correctionRequests: runs.reduce((sum, run) => sum + run.correctionRequests.length, 0),
      runsCompleted: runs.filter((run) => run.session.status === 'completed').length,
      runsWithBlindedScore: runs.filter(
        (run) => typeof run.blindedVisualScoring?.score === 'number',
      ).length,
      runsWithWindowVisible: runs.filter(
        (run) => run.targetVisibility.windowVisibleInRequiredViews === true,
      ).length,
      runsWithPaintPreserved: runs.filter(
        (run) => run.paintPreservation.status === 'preserved',
      ).length,
      runsWithClipPreserved: runs.filter(
        (run) => run.clipIntegrity.status === 'preserved',
      ).length,
      runsAtRequestedRevision: runs.filter(
        (run) => run.finish.matchesRequested === true,
      ).length,
      missingTelemetryCount: missingTelemetrySet.size,
      claimedWin: null,
      claimPolicy:
        'Paired metrics are descriptive only; synthetic fixtures never count as real model runs and no win is claimed without matched real evidence.',
    },
  }
  validateReport(report, brief)
  return report
}

function assertSafeDeep(value, label = 'report') {
  if (typeof value === 'string') {
    if (UNSAFE_TEXT.test(value)) fail(`unsafe ${label} text`)
    return
  }
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((entry) => assertSafeDeep(entry, label))
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    assertSafeDeep(key, label)
    assertSafeDeep(entry, label)
  }
}

export function validateReport(report, briefDoc) {
  const brief = briefDoc ? validateBrief(briefDoc) : loadBrief()
  assertObject(report, 'report')
  if (report.schemaVersion !== 1) fail('unsupported report schema')
  if (report.kind !== BUILD_BENCHMARK_KINDS.report) fail('invalid report kind')
  const fixture = report.reportKind === 'deterministic-fixture'
  const real = report.reportKind === 'real-model-run'
  if (!fixture && !real) fail('invalid report kind')
  if (fixture && report.synthetic !== true) fail('fixture report must be synthetic')
  if (real && report.synthetic !== false) fail('real report cannot be synthetic')
  if (fixture && report.evidenceStatus !== 'synthetic-fixture') {
    fail('fixture report evidence status mismatch')
  }
  if (real && report.evidenceStatus !== 'real-evidence') {
    fail('real report evidence status mismatch')
  }
  if (report.realModelCalls?.synthetic !== fixture) fail('real model call label mismatch')
  if (fixture) {
    if (report.realModelCalls.attemptedRealCalls !== 0) {
      fail('fixture report cannot claim real calls')
    }
    if (report.modelAccess?.status !== 'synthetic-fixture') {
      fail('fixture report model access mismatch')
    }
  } else {
    if (report.realModelCalls.status !== 'recorded') fail('real report missing calls')
    if (report.realModelCalls.attemptedRealCalls !== report.runs.length) {
      fail('real report attempted call count mismatch')
    }
    if (report.modelAccess?.status !== 'live-model-captured') {
      fail('real report model access mismatch')
    }
    if (report.capture?.method !== 'live-opencode-session') {
      fail('real report missing live capture provenance')
    }
    for (const run of report.runs) {
      if (!report.capture.sessionIds.includes(run.session.id)) {
        fail('real report capture provenance mismatch')
      }
    }
  }
  if (report.brief?.id !== brief.id) fail('report brief mismatch')
  if (!Array.isArray(report.runs) || report.runs.length === 0) fail('missing report runs')
  for (const armId of BUILD_ARMS) {
    if (!report.runs.some((run) => run.armId === armId)) fail('missing arm run')
  }
  for (const run of report.runs) {
    if (run.synthetic !== fixture) fail('run synthetic label mismatch')
    if (run.helper?.expectedMatches !== true) fail('helper identity not matched')
    if (!Array.isArray(run.calls)) fail('missing run calls')
    if (run.correctionRequests?.length !== 1) fail('missing correction request')
    if (run.turns?.length !== brief.turns.length) fail('missing turns')
    if (!run.evaluator?.renders) fail('missing render evidence')
    for (const target of brief.viewTargets) {
      if (run.evaluator.renders[target.id] !== null) {
        hexField(run.evaluator.renders[target.id].sha256, 'render sha256', 64)
      }
    }
    if (!run.targetVisibility || !run.paintPreservation || !run.clipIntegrity) {
      fail('missing evaluator metrics')
    }
    if (real && run.blindedVisualScoring === null) {
      fail('real report missing blinded visual scoring')
    }
  }
  if (real) {
    if (report.blindedEvaluation?.blinded !== true) fail('real report not blinded')
    if (report.blindedEvaluation?.sawRunIdentity !== false) fail('blinded identity leak')
    if (report.blindedEvaluation?.sawBuildIdentity !== false) fail('blinded identity leak')
  }
  assertSafeDeep(report)
  return report
}

function formatMaybe(value) {
  return value === null || value === undefined ? 'unavailable' : String(value)
}

export function formatReport(report) {
  const lines = [
    `report-kind: ${report.reportKind}`,
    `synthetic: ${report.synthetic}`,
    `evidence-status: ${report.evidenceStatus}`,
    `model: ${report.modelAccess.model} (${report.modelAccess.provider}/${report.modelAccess.variant})`,
    `brief: ${report.brief.id}`,
    `requested-finish-revision: ${report.brief.requestedFinishRevision}`,
    `runs: ${report.summary.runCount}`,
    `calls: ${report.summary.calls}`,
    `failures: ${report.summary.failures}`,
    `retries: ${report.summary.retries}`,
    `correction-requests: ${report.summary.correctionRequests}`,
    `output-bytes: ${report.summary.outputBytes}`,
    `blinded-runs: ${report.summary.runsWithBlindedScore}/${report.summary.runCount}`,
    `missing-telemetry: ${report.summary.missingTelemetryCount}`,
    `claimed-win: ${formatMaybe(report.summary.claimedWin)}`,
  ]
  for (const run of report.runs) {
    lines.push(
      `run ${run.armId}/${run.runId}: status=${run.session.status} calls=${run.metrics.calls} ` +
        `failures=${run.metrics.failures} retries=${run.metrics.retries} ` +
        `revision=${run.evaluator.revision} requested=${run.finish.requestedRevision} ` +
        `window-visible=${run.targetVisibility.windowVisibleInRequiredViews} ` +
        `paint=${run.paintPreservation.status} clip=${run.clipIntegrity.status} ` +
        `detail=${run.proceduralDetail.status} blinded=${formatMaybe(run.blindedVisualScoring?.score)}`,
    )
  }
  for (const comparison of report.comparisons) {
    lines.push(
      `compare ${comparison.metric}: prior=${formatMaybe(comparison.prior)} ` +
        `updated=${formatMaybe(comparison.updated)} delta=${formatMaybe(comparison.delta)} ` +
        `outcome=${formatMaybe(comparison.outcome)}`,
    )
  }
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = {
    example: false,
    run: null,
    out: null,
    checkFixtures: false,
    validateReport: null,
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
    if (arg === '--run' || arg === '--out' || arg === '--validate-report') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--run') options.run = value
      if (arg === '--out') options.out = value
      if (arg === '--validate-report') options.validateReport = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/deepseek-compact-build.mjs ' +
  '(--example | --run <run.json> | --check-fixtures | --validate-report <report.json>) ' +
  '[--out <report.json>]'

async function readJsonFile(pathName, failureMessage) {
  let text
  try {
    text = await readFile(pathName, 'utf8')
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
  const modes = [options.example, options.run !== null, options.checkFixtures, options.validateReport !== null].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error('choose exactly one of --example, --run, --check-fixtures or --validate-report')
  }
  if (options.validateReport !== null) {
    const report = await readJsonFile(options.validateReport, 'could not read report file')
    validateReport(report)
    io.stdout.write(`${formatReport(report)}\n`)
    return 0
  }
  if (options.checkFixtures) {
    const fixture = await readJsonFile(DEFAULT_FIXTURE_PATH, 'could not read fixture file')
    const built = buildReport(fixture)
    const sample = await readJsonFile(DEFAULT_SAMPLE_REPORT_PATH, 'could not read sample report')
    const fixtureMatches = reportsEqual(built, sample)
    let realMatches = false
    let realStatus = 'missing'
    try {
      const realReport = await readJsonFile(DEFAULT_REPORT_PATH, 'could not read real report')
      validateReport(realReport)
      realMatches = realReport.reportKind === 'real-model-run' && realReport.synthetic === false
      realStatus = realMatches ? 'valid-real-run' : 'invalid-real-report'
    } catch {
      realStatus = 'missing'
    }
    io.stdout.write(
      [
        `fixture-sample: ${fixtureMatches ? 'match' : 'drift'}`,
        `fixture-report-kind: ${built.reportKind}`,
        `fixture-evidence-status: ${built.evidenceStatus}`,
        `fixture-attempted-real-calls: ${built.realModelCalls.attemptedRealCalls}`,
        `published-report: ${realStatus}`,
      ].join('\n') + '\n',
    )
    return fixtureMatches && realStatus !== 'invalid-real-report' ? 0 : 1
  }
  const document =
    options.run !== null
      ? await readJsonFile(options.run, 'could not read run file')
      : await readJsonFile(DEFAULT_FIXTURE_PATH, 'could not read fixture file')
  const report = buildReport(document)
  io.stdout.write(`${formatReport(report)}\n`)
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
      `error: ${error instanceof Error ? error.message : 'deepseek benchmark failed'}`,
    )
    process.exitCode = 1
  }
}
