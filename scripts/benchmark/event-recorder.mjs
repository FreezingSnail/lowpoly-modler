#!/usr/bin/env node
/**
 * Meridian benchmark event recorder (B01).
 *
 * Records only sanitized run metadata at the supported public-client
 * boundary: tool name, base/result revisions, request/response byte
 * counts, a sanitized error code and elapsed/offset times. Payloads,
 * prompts, raw error text, pairing codes and filesystem paths are
 * rejected before they can reach a report.
 *
 *   node scripts/benchmark/event-recorder.mjs --example
 *   node scripts/benchmark/event-recorder.mjs --events events.json --out report.json
 *
 * Unknown values stay null and print as `unavailable`; they are never
 * inferred from revision differences or summed neighbours.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export {
  HOST_VISIBILITY_REPORT_VERSION,
  HOST_VISIBILITY_SCHEMA_VERSION,
  buildHostVisibilityReport,
  formatHostVisibilityReport,
  sanitizeHostVisibilityResult,
} from './host-visibility-schema.mjs'

export const KNOWN_TOOLS = [
  'inspect_scene',
  'apply_edits',
  'render_scene',
  'export_scene',
  'save_project',
  'snapshot_project',
  'new_project',
  'open_project',
  'import_model',
  'insert_component',
  'bake_surface_normals',
  'assign_normal_map',
  'get_modeling_reference',
  'render_preview',
  'inspect_object',
  'review_model',
  'create_part',
  'repeat',
  'assemble',
  'build_assembly',
  'style_parts',
  'specialist_brief',
  'specialist_handoff',
  'specialist_resume',
  'specialist_review',
  'side-channel',
]

/** Event phases keep trusted harness setup separate from agent actions. */
export const EVENT_PHASES = ['harness-setup', 'agent', 'evaluator', 'manual']

/** Side-channel actions that disqualify a native-only run. */
export const SIDE_CHANNELS = [
  'archive-unpack',
  'filesystem-inspection',
  'external-script',
  'python',
  'node-script',
  'external-geometry-verification',
  'unsolicited-export',
  'other-external',
]

/** Tools whose first success marks delivery of the run. */
export const DELIVERY_TOOLS = ['export_scene', 'save_project', 'snapshot_project']

const EVENT_FIELDS = new Set([
  'seq',
  'tool',
  'baseRevision',
  'revision',
  'requestBytes',
  'responseBytes',
  'elapsedMs',
  'offsetMs',
  'errorCode',
  'retryOf',
  'coverage',
  'checks',
  'missingChecks',
  'missingImages',
  'outputBytes',
  'intervention',
  'phase',
  'role',
  'stageId',
  'sideChannel',
  'manualIntervention',
])

const META_FIELDS = new Set([
  'baseRevision',
  'revision',
  'requestBytes',
  'responseBytes',
  'retryOf',
  'coverage',
  'checks',
  'missingChecks',
  'missingImages',
  'outputBytes',
  'intervention',
  'phase',
  'role',
  'stageId',
  'sideChannel',
  'manualIntervention',
])

const ERROR_CODE_PATTERN = /^[a-z][a-z0-9-]*$/
const CHECK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const COVERAGE_VALUES = ['complete', 'partial', 'unavailable']
const CHECK_STATUSES = ['pass', 'partial', 'fail', 'unavailable', 'not-measured']
const INTERVENTION_VALUES = ['user-correction', 'explicit-authorization', 'user-intervention', 'cancel']
const PHASE_VALUES = ['harness-setup', 'agent', 'evaluator', 'manual']
const SIDE_CHANNEL_VALUES = [
  'archive-unpack',
  'filesystem-inspection',
  'external-script',
  'python',
  'node-script',
  'external-geometry-verification',
  'unsolicited-export',
  'other-external',
]
const ROLE_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

function optionalCount(field, value) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`invalid ${field}`)
  }
  return value
}

function optionalTime(field, value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`invalid ${field}`)
  }
  return value
}

function optionalErrorCode(value) {
  if (value === undefined || value === null) return null
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !ERROR_CODE_PATTERN.test(value)
  ) {
    throw new TypeError('invalid error code')
  }
  return value
}

function optionalCoverage(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !COVERAGE_VALUES.includes(value)) {
    throw new TypeError('invalid coverage')
  }
  return value
}

function optionalChecks(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError('invalid checks')
  }
  const seen = new Set()
  return value.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('invalid checks')
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'name' && key !== 'status') {
        throw new TypeError('invalid checks')
      }
    }
    const name = entry.name
    if (typeof name !== 'string' || !CHECK_NAME_PATTERN.test(name) || seen.has(name)) {
      throw new TypeError('invalid checks')
    }
    seen.add(name)
    if (typeof entry.status !== 'string' || !CHECK_STATUSES.includes(entry.status)) {
      throw new TypeError('invalid checks')
    }
    return { name, status: entry.status }
  })
}

function optionalNameList(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError('invalid missing list')
  }
  const seen = new Set()
  return value.map((entry) => {
    if (typeof entry !== 'string' || !CHECK_NAME_PATTERN.test(entry) || seen.has(entry)) {
      throw new TypeError('invalid missing list')
    }
    seen.add(entry)
    return entry
  })
}

function optionalIntervention(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !INTERVENTION_VALUES.includes(value)) {
    throw new TypeError('invalid intervention')
  }
  return value
}

function optionalPhase(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !PHASE_VALUES.includes(value)) {
    throw new TypeError('invalid phase')
  }
  return value
}

function optionalSlug(field, value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !ROLE_SLUG_PATTERN.test(value)) {
    throw new TypeError(`invalid ${field}`)
  }
  return value
}

function optionalSideChannel(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !SIDE_CHANNEL_VALUES.includes(value)) {
    throw new TypeError('invalid side channel')
  }
  return value
}

/**
 * Validate one raw event against the allowlist and return a clean copy
 * with exactly the storable fields. Values are never echoed in errors.
 */
export function sanitizeEvent(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('event must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!EVENT_FIELDS.has(key)) {
      throw new TypeError('unknown event field')
    }
  }
  const sideChannel = optionalSideChannel(input.sideChannel)
  const tool = input.tool === undefined && sideChannel !== undefined ? 'side-channel' : input.tool
  if (typeof tool !== 'string' || !KNOWN_TOOLS.includes(tool)) {
    throw new TypeError('invalid tool name')
  }
  if (tool === 'side-channel' && sideChannel === undefined) {
    throw new TypeError('invalid side channel')
  }
  const clean = {
    seq: optionalCount('seq', input.seq),
    tool,
    baseRevision: optionalCount('baseRevision', input.baseRevision),
    revision: optionalCount('revision', input.revision),
    requestBytes: optionalCount('requestBytes', input.requestBytes),
    responseBytes: optionalCount('responseBytes', input.responseBytes),
    elapsedMs: optionalTime('elapsedMs', input.elapsedMs),
    offsetMs: optionalTime('offsetMs', input.offsetMs),
    errorCode: optionalErrorCode(input.errorCode),
  }
  if (input.retryOf !== undefined && input.retryOf !== null) {
    clean.retryOf = optionalCount('retryOf', input.retryOf)
  }
  const coverage = optionalCoverage(input.coverage)
  if (coverage !== undefined) clean.coverage = coverage
  const checks = optionalChecks(input.checks)
  if (checks !== undefined) clean.checks = checks
  const missingChecks = optionalNameList(input.missingChecks)
  if (missingChecks !== undefined) clean.missingChecks = missingChecks
  const missingImages = optionalNameList(input.missingImages)
  if (missingImages !== undefined) clean.missingImages = missingImages
  const outputBytes = optionalCount('outputBytes', input.outputBytes)
  if (outputBytes !== null) clean.outputBytes = outputBytes
  const intervention = optionalIntervention(input.intervention)
  if (intervention !== undefined) clean.intervention = intervention
  const phase = optionalPhase(input.phase)
  if (phase !== undefined) clean.phase = phase
  const role = optionalSlug('role', input.role)
  if (role !== undefined) clean.role = role
  const stageId = optionalSlug('stageId', input.stageId)
  if (stageId !== undefined) clean.stageId = stageId
  if (sideChannel !== undefined) clean.sideChannel = sideChannel
  if (input.manualIntervention !== undefined && input.manualIntervention !== null) {
    if (typeof input.manualIntervention !== 'boolean') {
      throw new TypeError('invalid manual intervention')
    }
    clean.manualIntervention = input.manualIntervention
  }
  return clean
}

function sanitizeHistorical(input) {
  const historical = {
    parts: null,
    groups: null,
    faces: null,
    clipFrames: null,
    clipFps: null,
    latencyMs: null,
    totalCalls: null,
  }
  if (input === undefined || input === null) return historical
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('invalid historical baseline')
  }
  for (const field of Object.keys(historical)) {
    if (input[field] !== undefined) {
      historical[field] = optionalCount(`historical ${field}`, input[field])
    }
  }
  return historical
}

function sortedCounts(counts) {
  const sorted = {}
  for (const key of Object.keys(counts).sort()) {
    sorted[key] = counts[key]
  }
  return sorted
}

/**
 * Comparable metrics for one recorded run. A metric is null whenever
 * any value it needs was not recorded.
 */
export function summarizeEvents(events) {
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array')
  }
  const sanitized = events.map((event) => sanitizeEvent(event))
  const callsByTool = {}
  const failuresByErrorCode = {}
  let failures = 0
  let firstRenderMs = null
  let deliveryMs = null
  let sawRender = false
  let sawDelivery = false
  let retries = 0
  let successfulRetries = 0
  let durationMs = null
  let requestBytes = 0
  let responseBytes = 0
  let bytesComplete = sanitized.length > 0
  let offsetsComplete = sanitized.length > 0
  let coverageCounts = null
  let checkCounts = null
  let missingChecksSeen = null
  let missingImagesSeen = null
  let outputBytesTotal = 0
  let outputBytesRecorded = 0
  let interventions = null
  let phaseCounts = null
  let phaseUnrecorded = 0
  let sideChannelCounts = null
  let manualInterventions = null
  let manualInterventionRecorded = false

  for (const event of sanitized) {
    callsByTool[event.tool] = (callsByTool[event.tool] ?? 0) + 1
    if (event.requestBytes === null || event.responseBytes === null) {
      bytesComplete = false
    } else {
      requestBytes += event.requestBytes
      responseBytes += event.responseBytes
    }
    if (event.offsetMs === null) {
      offsetsComplete = false
    } else {
      durationMs = Math.max(durationMs ?? 0, event.offsetMs)
    }
    if (Number.isSafeInteger(event.retryOf)) {
      retries += 1
      if (event.errorCode === null) successfulRetries += 1
    }
    if (event.errorCode !== null) {
      failures += 1
      failuresByErrorCode[event.errorCode] =
        (failuresByErrorCode[event.errorCode] ?? 0) + 1
    } else if (event.tool === 'render_scene' && !sawRender) {
      sawRender = true
      firstRenderMs = event.offsetMs
    }
    if (
      event.errorCode === null &&
      DELIVERY_TOOLS.includes(event.tool) &&
      !sawDelivery
    ) {
      sawDelivery = true
      deliveryMs = event.offsetMs
    }
    if (event.coverage !== undefined) {
      coverageCounts ??= { complete: 0, partial: 0, unavailable: 0 }
      coverageCounts[event.coverage] += 1
    }
    if (event.checks !== undefined) {
      checkCounts ??= { pass: 0, partial: 0, fail: 0, unavailable: 0, notMeasured: 0 }
      for (const check of event.checks) {
        if (check.status === 'not-measured') {
          checkCounts.notMeasured += 1
          missingChecksSeen ??= new Set()
          if (!missingChecksSeen.has(check.name)) missingChecksSeen.add(check.name)
        } else {
          checkCounts[check.status] += 1
          if (check.status === 'unavailable') {
            missingChecksSeen ??= new Set()
            if (!missingChecksSeen.has(check.name)) missingChecksSeen.add(check.name)
          }
        }
      }
    }
    if (event.missingChecks !== undefined) {
      missingChecksSeen ??= new Set()
      for (const name of event.missingChecks) {
        missingChecksSeen.add(name)
      }
    }
    if (event.missingImages !== undefined) {
      missingImagesSeen ??= new Set()
      for (const name of event.missingImages) {
        missingImagesSeen.add(name)
      }
    }
    if (event.outputBytes !== undefined) {
      outputBytesRecorded += 1
      outputBytesTotal += event.outputBytes
    }
    if (event.intervention !== undefined) {
      interventions ??= {}
      interventions[event.intervention] = (interventions[event.intervention] ?? 0) + 1
    }
    if (event.phase !== undefined) {
      phaseCounts ??= { 'harness-setup': 0, agent: 0, evaluator: 0, manual: 0 }
      phaseCounts[event.phase] += 1
    } else {
      phaseUnrecorded += 1
    }
    if (event.sideChannel !== undefined) {
      sideChannelCounts ??= {}
      sideChannelCounts[event.sideChannel] =
        (sideChannelCounts[event.sideChannel] ?? 0) + 1
    }
    if (event.manualIntervention !== undefined) {
      manualInterventionRecorded = true
      if (event.manualIntervention === true) {
        manualInterventions = (manualInterventions ?? 0) + 1
      }
    }
  }

  const summary = {
    calls: sanitized.length,
    failures,
    invalidCalls: failures,
    successes: sanitized.length - failures,
    retries,
    successfulRetries,
    retryFailures: retries - successfulRetries,
    completed: sawDelivery,
    callsByTool: sortedCounts(callsByTool),
    failuresByErrorCode: sortedCounts(failuresByErrorCode),
    requestBytes: bytesComplete ? requestBytes : null,
    responseBytes: bytesComplete ? responseBytes : null,
    firstRenderMs,
    deliveryMs,
    durationMs: offsetsComplete ? durationMs : null,
  }
  if (coverageCounts !== null) summary.coverage = coverageCounts
  if (checkCounts !== null) summary.checks = checkCounts
  if (missingChecksSeen !== null) {
    const names = [...missingChecksSeen].sort()
    summary.missingChecks = { count: names.length, names }
  }
  if (missingImagesSeen !== null) {
    const names = [...missingImagesSeen].sort()
    summary.missingImages = { count: names.length, names }
  }
  if (outputBytesRecorded > 0) {
    summary.outputBytes =
      outputBytesRecorded === sanitized.length ? outputBytesTotal : null
  }
  if (interventions !== null) {
    summary.interventions = sortedCounts(interventions)
  }
  if (phaseCounts !== null) {
    summary.phases = {
      'harness-setup': phaseCounts?.['harness-setup'] ?? 0,
      agent: phaseCounts?.agent ?? 0,
      evaluator: phaseCounts?.evaluator ?? 0,
      manual: phaseCounts?.manual ?? 0,
      unrecorded: phaseUnrecorded,
    }
  }
  if (sideChannelCounts !== null) {
    summary.sideChannels = sortedCounts(sideChannelCounts)
  }
  if (manualInterventionRecorded) {
    summary.manualInterventions = manualInterventions ?? 0
  }
  return summary
}

/** Build the portable report object written by `--out`. */
export function buildReport(events, historical) {
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array')
  }
  const sanitized = events.map((event, index) => {
    const clean = sanitizeEvent(event)
    return { ...clean, seq: clean.seq ?? index }
  })
  return {
    schemaVersion: 1,
    events: sanitized,
    summary: summarizeEvents(sanitized),
    historical: sanitizeHistorical(historical),
  }
}

function formatValue(value) {
  return value === null || value === undefined ? 'unavailable' : String(value)
}

function formatCounts(counts) {
  const entries = Object.entries(counts)
  if (entries.length === 0) return 'unavailable'
  return entries.map(([key, count]) => `${key}=${count}`).join(', ')
}

/** Human-readable comparable metrics; unknown values print `unavailable`. */
export function formatReport(report) {
  const { summary, historical } = report
  return [
    `calls: ${summary.calls}`,
    `failures: ${summary.failures}`,
    `invalid-calls: ${formatValue(summary.invalidCalls)}`,
    `retries: ${formatValue(summary.retries)}`,
    `completed: ${formatValue(summary.completed)}`,
    `successes: ${summary.successes}`,
    `calls-by-tool: ${formatCounts(summary.callsByTool)}`,
    `failures-by-error-code: ${formatCounts(summary.failuresByErrorCode)}`,
    `request-bytes: ${formatValue(summary.requestBytes)}`,
    `response-bytes: ${formatValue(summary.responseBytes)}`,
    ...(summary.outputBytes !== undefined
      ? [`output-bytes: ${formatValue(summary.outputBytes)}`]
      : []),
    ...(summary.coverage !== undefined
      ? [`coverage: ${formatCounts(summary.coverage)}`]
      : []),
    ...(summary.checks !== undefined
      ? [`checks: ${formatCounts(summary.checks)}`]
      : []),
    ...(summary.missingChecks !== undefined
      ? [
          `missing-checks: ${summary.missingChecks.count}` +
            (summary.missingChecks.names.length > 0
              ? ` (${summary.missingChecks.names.join(', ')})`
              : ''),
        ]
      : []),
    ...(summary.missingImages !== undefined
      ? [
          `missing-images: ${summary.missingImages.count}` +
            (summary.missingImages.names.length > 0
              ? ` (${summary.missingImages.names.join(', ')})`
              : ''),
        ]
      : []),
    ...(summary.interventions !== undefined
      ? [`interventions: ${formatCounts(summary.interventions)}`]
      : []),
    ...(summary.phases !== undefined
      ? [`phases: ${formatCounts(summary.phases)}`]
      : []),
    ...(summary.sideChannels !== undefined
      ? [`side-channels: ${formatCounts(summary.sideChannels)}`]
      : []),
    ...(summary.manualInterventions !== undefined
      ? [`manual-interventions: ${formatValue(summary.manualInterventions)}`]
      : []),
    `first-render-ms: ${formatValue(summary.firstRenderMs)}`,
    `delivery-ms: ${formatValue(summary.deliveryMs)}`,
    `duration-ms: ${formatValue(summary.durationMs)}`,
    `historical-parts: ${formatValue(historical.parts)}`,
    `historical-groups: ${formatValue(historical.groups)}`,
    `historical-faces: ${formatValue(historical.faces)}`,
    `historical-clip-frames: ${formatValue(historical.clipFrames)}`,
    `historical-clip-fps: ${formatValue(historical.clipFps)}`,
    `historical-latency-ms: ${formatValue(historical.latencyMs)}`,
    `historical-total-calls: ${formatValue(historical.totalCalls)}`,
  ].join('\n')
}

function optionalMeta(clean) {
  const out = {}
  for (const key of [
    'coverage',
    'checks',
    'missingChecks',
    'missingImages',
    'outputBytes',
    'intervention',
    'phase',
    'role',
    'stageId',
    'sideChannel',
    'manualIntervention',
  ]) {
    if (clean[key] !== undefined) out[key] = clean[key]
  }
  return out
}

/**
 * Live recorder for a public-client session. `now` is injectable so
 * tests and fixture replays stay deterministic. Callers who already
 * know byte counts pass them in; the recorder never inspects payloads.
 */
export function createEventRecorder({ now = Date.now } = {}) {
  if (typeof now !== 'function') {
    throw new TypeError('now must be a function')
  }
  const startedAt = now()
  const stored = []

  function record(input) {
    const clean = sanitizeEvent(input)
    const event = {
      ...clean,
      seq: stored.length,
      offsetMs: clean.offsetMs ?? Math.max(0, now() - startedAt),
    }
    stored.push(event)
    return { ...event }
  }

  async function recordTimed(tool, fn, meta = {}) {
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new TypeError('meta must be an object')
    }
    for (const key of Object.keys(meta)) {
      if (!META_FIELDS.has(key)) {
        throw new TypeError('unknown event field')
      }
    }
    const cleanMeta = sanitizeEvent({ tool, ...meta })
    const retry = cleanMeta.retryOf === undefined ? {} : { retryOf: cleanMeta.retryOf }
    const started = now()
    try {
      const result = await fn()
      record({
        tool: cleanMeta.tool,
        baseRevision: cleanMeta.baseRevision,
        revision: cleanMeta.revision,
        requestBytes: cleanMeta.requestBytes,
        responseBytes: cleanMeta.responseBytes,
        elapsedMs: Math.max(0, now() - started),
        ...retry,
        ...optionalMeta(cleanMeta),
      })
      return result
    } catch (error) {
      const code =
        typeof error?.code === 'string' &&
        error.code.length <= 64 &&
        ERROR_CODE_PATTERN.test(error.code)
          ? error.code
          : 'error'
      record({
        tool: cleanMeta.tool,
        baseRevision: cleanMeta.baseRevision,
        revision: cleanMeta.revision,
        requestBytes: cleanMeta.requestBytes,
        responseBytes: cleanMeta.responseBytes,
        elapsedMs: Math.max(0, now() - started),
        errorCode: code,
        ...retry,
        ...optionalMeta(cleanMeta),
      })
      throw error
    }
  }

  return {
    record,
    recordTimed,
    events: () => stored.map((event) => ({ ...event })),
    summary: () => summarizeEvents(stored),
    report: (historical) => buildReport(stored, historical),
  }
}

export function parseArgs(argv) {
  const options = { example: false, events: null, scoring: null, out: null, help: false }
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
    if (arg === '--events' || arg === '--scoring' || arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--events') options.events = value
      if (arg === '--scoring') options.scoring = value
      if (arg === '--out') options.out = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/event-recorder.mjs (--example | --events <events.json>) ' +
  '[--scoring <scoring-sheet.json>] [--out <report.json>]'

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
  if (!options.example && options.events === null) {
    throw new Error('--example or --events is required')
  }
  const here = new URL('./', import.meta.url)
  const scoringPath =
    options.scoring ?? fileURLToPath(new URL('./meridian-scoring-sheet.json', here))
  const eventsPath =
    options.events ?? fileURLToPath(new URL('./example-events.json', here))

  const scoring = await readJsonFile(scoringPath, 'could not read scoring sheet')
  const events = await readJsonFile(eventsPath, 'could not read events file')
  if (!Array.isArray(events)) {
    throw new Error('events file must contain an array of events')
  }
  const report = buildReport(events, scoring?.historicalBaseline)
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
    console.error(`error: ${error instanceof Error ? error.message : 'benchmark recorder failed'}`)
    process.exitCode = 1
  }
}
