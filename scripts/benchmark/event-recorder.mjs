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
])

const META_FIELDS = new Set([
  'baseRevision',
  'revision',
  'requestBytes',
  'responseBytes',
  'retryOf',
])

const ERROR_CODE_PATTERN = /^[a-z][a-z0-9-]*$/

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
  if (typeof input.tool !== 'string' || !KNOWN_TOOLS.includes(input.tool)) {
    throw new TypeError('invalid tool name')
  }
  const clean = {
    seq: optionalCount('seq', input.seq),
    tool: input.tool,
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
  }

  return {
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
